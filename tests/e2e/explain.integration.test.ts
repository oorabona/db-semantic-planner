/**
 * EXPLAIN Integration Tests
 *
 * Validates that generated SQL can be analyzed by PostgreSQL's EXPLAIN
 * and produces valid execution plans.
 *
 * `runExplain` sends the SQL without its parameters, so the tests that use it
 * cover queries without parameters. The `explain()` tests send both.
 */

import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	type Adapter,
	type CompiledQuery,
	cast,
	createOrm,
	eq,
	exprRef,
	fn,
	literal,
	param,
	schema,
} from '@dbsp/core';
import { projectionlessCompiledQuery } from '@dbsp/types/adapter-sdk';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	closeTestDb,
	createPimdamSchema,
	dropPimdamSchema,
	getTestAdapter,
	getTestPool,
	pimdamModel,
	seedAcmeTenant,
} from './testkit/index.js';
import { sql } from './testkit/sql.js';

describe('EXPLAIN Integration', () => {
	beforeAll(async () => {
		await dropPimdamSchema('acme');
		await createPimdamSchema('acme');
		await seedAcmeTenant();
	});

	afterAll(async () => {
		await dropPimdamSchema('acme');
		await closeTestDb();
	});

	/**
	 * Helper to run EXPLAIN on a SQL string (no parameters)
	 */
	const runExplain = async (sqlStr: string): Promise<string> => {
		const pool = await getTestPool();
		const explainSql = `EXPLAIN (FORMAT JSON) ${sqlStr}`;

		const result = await sql.raw(explainSql).execute(pool);

		return JSON.stringify(result.rows[0]!['QUERY PLAN'], null, 2);
	};

	describe('Basic queries (no parameters)', () => {
		it('should produce valid EXPLAIN output for simple select', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('products')
				.columns(['id', 'sku'])
				.dump();

			// This query has no parameters
			expect(dump.params).toHaveLength(0);

			const explainOutput = await runExplain(dump.sql);

			// EXPLAIN should return valid JSON with query plan
			expect(explainOutput).toBeDefined();
			expect(explainOutput.length).toBeGreaterThan(0);

			const plan = JSON.parse(explainOutput);
			expect(plan).toBeInstanceOf(Array);
			expect(plan[0]).toHaveProperty('Plan');
		});

		it('should produce valid EXPLAIN for categories query', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('categories')
				.columns(['id', 'name'])
				.dump();

			expect(dump.params).toHaveLength(0);

			const explainOutput = await runExplain(dump.sql);
			const plan = JSON.parse(explainOutput);
			expect(plan[0]).toHaveProperty('Plan');
		});

		it('should produce valid EXPLAIN for assets query', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('assets')
				.columns(['id', 'kind', 'mime'])
				.dump();

			expect(dump.params).toHaveLength(0);

			const explainOutput = await runExplain(dump.sql);
			const plan = JSON.parse(explainOutput);
			expect(plan[0]).toHaveProperty('Plan');
		});
	});

	describe('SQL structure validation', () => {
		it('should generate SELECT with correct schema prefix', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('products')
				.columns(['id', 'sku', 'title'])
				.dump();

			// Verify schema prefix in SQL
			expect(dump.sql).toContain('acme');
			expect(dump.sql.toLowerCase()).toContain('select');
			expect(dump.sql.toLowerCase()).toContain('from');
		});

		it('should generate valid SQL for all entity types', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const entities = [
				'products',
				'categories',
				'assets',
				'productImages',
				'variants',
			] as const;

			for (const entity of entities) {
				const dump = orm
					.withSchema('acme')
					.select(entity)
					.columns(['id'])
					.dump();

				expect(dump.sql).toContain('acme');
				expect(dump.sql.toLowerCase()).toContain('select');
			}
		});

		it('should include parameters array even when empty', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('products')
				.columns(['id'])
				.dump();

			expect(dump.params).toBeInstanceOf(Array);
		});
	});

	describe('Plan characteristics', () => {
		it('should use Seq Scan on small tables', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('products')
				.columns(['id', 'sku'])
				.dump();

			const explainOutput = await runExplain(dump.sql);

			// Small tables typically use Seq Scan
			expect(explainOutput).toContain('Seq Scan');
		});

		it('should estimate reasonable row counts', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('products')
				.columns(['id', 'sku'])
				.dump();

			const explainOutput = await runExplain(dump.sql);
			const plan = JSON.parse(explainOutput);

			// Plan should have row estimates
			expect(plan[0].Plan).toHaveProperty('Plan Rows');
			expect(plan[0].Plan['Plan Rows']).toBeGreaterThan(0);
		});

		it('should show correct relation name in plan', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm
				.withSchema('acme')
				.select('products')
				.columns(['id'])
				.dump();

			const explainOutput = await runExplain(dump.sql);

			// Plan should reference the products table
			expect(explainOutput).toContain('products');
		});
	});

	describe('Dump metadata', () => {
		it('should include tenant in meta', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm.withSchema('acme').select('products').dump();

			expect(dump.meta?.schema).toBe('acme');
		});

		it('should include compiledAt timestamp', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm.withSchema('acme').select('products').dump();

			expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
		});

		it('should have plan with decisions', async () => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const dump = orm.withSchema('acme').select('products').dump();

			expect(dump.plan).toBeDefined();
			if (dump.plan === undefined) throw new Error('Expected a query plan');
			expect(dump.plan.decisions).toBeInstanceOf(Array);
		});
	});
});

describe('explain() on the builders', () => {
	const SCHEMA = 'explain_e2e';
	const staff = schema({
		employees: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
			tags: { type: 'text', array: true },
		},
		counted: { n: 'integer' },
		slow: { n: 'integer' },
		pending: { id: 'integer' },
	});
	const ormOver = (adapter: Adapter) =>
		createOrm({ schema: staff, adapter }).withSchema(SCHEMA);
	const callsMade = async () => {
		const { rows } = await (await getTestPool()).query(
			`SELECT CASE WHEN is_called THEN last_value ELSE 0 END::int AS n FROM ${SCHEMA}.calls`,
		);
		return rows[0].n as number;
	};

	/** The last statement a read gives the driver, without an EXPLAIN prefix. */
	const submitted = async (read: () => Promise<unknown>) => {
		const query = vi.spyOn(pg.Client.prototype, 'query');
		try {
			await read();
			const calls = query.mock.calls as unknown as [
				{ text: string; values: unknown[] },
			][];
			const [{ text, values }] = calls.at(-1) ?? [{ text: '', values: [] }];
			return { text: text.replace(/^EXPLAIN \([^)]*\) /, ''), values };
		} finally {
			query.mockRestore();
		}
	};

	beforeAll(async () => {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
			CREATE SCHEMA ${SCHEMA};
			CREATE TABLE ${SCHEMA}.employees (id int PRIMARY KEY, name text NOT NULL, tags text[] NOT NULL);
			INSERT INTO ${SCHEMA}.employees VALUES (1, 'Ada', '{a}'), (2, 'Grace', '{b}');
			CREATE SEQUENCE ${SCHEMA}.calls;
			CREATE VIEW ${SCHEMA}.counted AS SELECT nextval('${SCHEMA}.calls')::int AS n;
			CREATE VIEW ${SCHEMA}.slow AS SELECT 1 AS n FROM pg_sleep(3)`);
	});

	afterAll(async () => {
		try {
			await (await getTestPool()).query(
				`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`,
			);
		} finally {
			await closeTestDb();
		}
	});

	it('returns the text PostgreSQL prints, with the parameters of the read', async () => {
		const pool = await getTestPool();
		const orm = ormOver(await getTestAdapter());
		const read = orm.select('employees').where(eq('name', 'Ada'));
		const direct = await pool.query(
			`EXPLAIN SELECT * FROM ${SCHEMA}.employees WHERE name = 'Ada'`,
		);
		const expected = direct.rows
			.map((row) => row['QUERY PLAN'] as string)
			.join('\n');

		const plan = await read.explain();

		expect(direct.rows.length).toBeGreaterThan(1);
		expect(plan).toBe(expected);
		await expect(read.explain({ format: 'text' })).resolves.toBe(expected);
		const sent = await submitted(() => read.explain());
		expect(sent).toEqual(await submitted(() => read.all()));
		expect(sent.values).toEqual(['Ada']);
	});

	it.each([
		{ parser: 'the default JSON parser', types: undefined, json: [1] },
		{
			json: { wrapped: '[1]' },
			parser: 'a parser that wraps every value',
			types: {
				getTypeParser: (() => (value: string) => ({
					wrapped: value,
				})) as unknown as typeof pg.types.getTypeParser,
			},
		},
		{
			json: '[1]',
			parser: 'a parser that keeps JSON as text',
			types: {
				getTypeParser: ((oid: number, format?: 'text') =>
					oid === 114
						? (value: string) => value
						: pg.types.getTypeParser(
								oid,
								format,
							)) as typeof pg.types.getTypeParser,
			},
		},
	])('returns the JSON plan as data with $parser', async ({ types, json }) => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			...(types && { types }),
		});
		try {
			const orm = ormOver(createPgAdapter(pool));
			const plan = (await orm
				.select('employees')
				.where(eq('id', 1))
				.explain({ format: 'json' })) as { Plan: Record<string, unknown> }[];
			const direct = await (await getTestPool()).query(
				`EXPLAIN (FORMAT JSON) SELECT * FROM ${SCHEMA}.employees WHERE id = 1`,
			);

			expect(plan[0]?.Plan['Relation Name']).toBe('employees');
			expect(plan).toEqual(direct.rows[0]['QUERY PLAN']);
			const text = await orm.select('employees').explain();
			expect(text).toMatch(/^Seq Scan on \w*\.?employees /);
			// The application's parser still reads its own queries.
			const own = await pool.query(`SELECT '[1]'::json AS value`);
			expect(own.rows).toEqual([{ value: json }]);
		} finally {
			await pool.end();
		}
	});

	it('runs the read only with analyze: true', async () => {
		const orm = ormOver(await getTestAdapter());
		const start = await callsMade();

		await orm.select('counted').explain();
		await orm.select('counted').explain({ format: 'json' });
		await orm.transaction((tx) => tx.select('counted').explain());
		await orm.select('counted').explain({ analyze: false });
		// JavaScript callers can pass any truthy value.
		await orm.select('counted').explain({ analyze: 'false' as never });
		expect(await callsMade()).toBe(start);

		let calls = start;
		const text = (read: { explain(o: { analyze: true }): Promise<string> }) =>
			read.explain({ analyze: true });
		for (const plan of [
			() => text(orm.select('counted')),
			() => orm.transaction((tx) => text(tx.select('counted'))),
		]) {
			expect(await plan()).toMatch(/\(actual time=\S+ rows=1(\.00)? loops=1\)/);
			expect(await callsMade()).toBe(++calls);
		}
		const json = (read: {
			explain(o: { analyze: true; format: 'json' }): Promise<unknown>;
		}) => read.explain({ analyze: true, format: 'json' });
		for (const plan of [
			() => json(orm.select('counted')),
			() => orm.transaction((tx) => json(tx.select('counted'))),
		]) {
			expect(await plan()).toMatchObject([{ Plan: { 'Actual Rows': 1 } }]);
			expect(await callsMade()).toBe(++calls);
		}
	});

	it('explains an array read whose SQL is completed at execution', async () => {
		const orm = ormOver(await getTestAdapter());
		// Only the exact cells select the row.
		const read = orm
			.select('employees')
			.columns(['id'])
			.where(
				fn('array_cat', exprRef('tags'), param(['x', null])).eq(
					cast(literal('{a,x,NULL}'), 'text[]'),
				),
			);

		await expect(read.all()).resolves.toEqual([{ id: 1 }]);
		await expect(read.explain()).resolves.toContain('employees');
		await expect(
			read.explain({ analyze: true, format: 'json' }),
		).resolves.toMatchObject([{ Plan: { 'Actual Rows': 1 } }]);
		const sent = await submitted(() => read.all());
		expect(sent.values).toEqual([['x', null]]);
		await expect(submitted(() => read.explain())).resolves.toEqual(sent);
	});

	it('explains on a client of the application, with its prepared statements', async () => {
		const wrap = (value: string) => ({ wrapped: value });
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			types: {
				getTypeParser: ((oid: number, format?: 'text') =>
					oid === 25 || oid === 114
						? wrap
						: pg.types.getTypeParser(
								oid,
								format,
							)) as typeof pg.types.getTypeParser,
			},
		});
		const client = await pool.connect();
		try {
			await client.query(`CREATE TEMP TABLE employees (id int, name text, tags text[]);
				INSERT INTO employees VALUES (1, 'Ada', '{}');
				SET plan_cache_mode = force_generic_plan`);
			const orm = createOrm({
				schema: staff,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				}),
			});
			const read = orm
				.select('employees')
				.columns(['name'])
				.where(eq('name', 'Ada'));
			const rows = [{ name: { wrapped: 'Ada' } }];

			// A statement is prepared from its second use.
			await read.all();
			await expect(read.all()).resolves.toEqual(rows);
			const prepared = await client.query(
				'SELECT generic_plans::int AS n FROM pg_prepared_statements',
			);
			expect(prepared.rows).toEqual([{ n: 1 }]);
			// A generic plan would show $1.
			await expect(read.explain()).resolves.toContain("(name = 'Ada'::text)");
			await expect(read.explain({ format: 'json' })).resolves.toMatchObject([
				{ Plan: { 'Relation Name': 'employees' } },
			]);
			await expect(read.all()).resolves.toEqual(rows);
			const own = await client.query(`SELECT '[1]'::json AS value`);
			expect(own.rows).toEqual([{ value: { wrapped: '[1]' } }]);
		} finally {
			client.release(true);
			await pool.end();
		}
	});

	it('refuses an unknown format given to the adapter itself', async () => {
		const adapter = await getTestAdapter();
		const compiled = projectionlessCompiledQuery(
			{ sql: `SELECT n FROM ${SCHEMA}.counted`, parameters: [] },
			'The test reads only its plan.',
		);
		const query = vi.spyOn(pg.Client.prototype, 'query');
		try {
			await expect(
				adapter.explain?.(compiled, { format: 'yaml' as never }),
			).rejects.toThrow('the format is unknown');
			expect(query).not.toHaveBeenCalled();
			await adapter.explain?.(compiled);
			expect(query).toHaveBeenCalled();
		} finally {
			query.mockRestore();
		}
	});

	it('keeps the check all() makes on the cells of an array', async () => {
		const orm = ormOver(await getTestAdapter());
		const run = (
			terminal: (read: {
				all(): Promise<unknown>;
				explain(options: { analyze: true }): Promise<unknown>;
			}) => Promise<unknown>,
		) =>
			orm.transaction(async (tx) => {
				await tx.sql('SET LOCAL array_nulls = off').execute();
				return terminal(
					tx
						.select('employees')
						.columns([
							fn('array_cat', exprRef('tags'), param(['x', null])).as('all'),
						]),
				);
			});
		const refusal = {
			code: '22P02',
			message: expect.stringContaining('array_cat: SQL NULL'),
		};
		await expect(run((read) => read.all())).rejects.toMatchObject(refusal);
		await expect(
			run((read) => read.explain({ analyze: true })),
		).rejects.toMatchObject(refusal);
	});

	it('explains the statement and parameters that all() sends', async () => {
		const adapter = await getTestAdapter();
		const orm = ormOver(adapter);
		const execute = vi.spyOn(adapter.constructor.prototype, 'execute');
		const explain = vi.spyOn(adapter.constructor.prototype, 'explain');
		const named = (name: string) =>
			orm.select('employees').columns(['id']).where(eq('name', name));
		const sent = ([query]: unknown[]) => {
			const { sql, parameters } = query as CompiledQuery;
			return { sql, parameters };
		};
		try {
			const reads = {
				select: named('Ada'),
				aggregate: orm.select('employees').where(eq('name', 'Ada')).count(),
				setOperation: named('Ada').union(named('Grace')),
				tableRef: orm.from(orm.tables.employees),
				nql: orm.nql`employees | where name = ${'Ada'} | select id`,
				nqlBinding: orm.nql`employees | where name = ${'Ada'} | select id, name | bind found
found | select id`,
				nqlWith: orm.nql`with found as (employees | where name = ${'Ada'} | select id, name)
found | select id`,
				nqlSetOperation: orm.nql`employees | where name = ${'Ada'} | select id | union (employees | where name = ${'Grace'} | select id)`,
			};
			for (const [name, read] of Object.entries(reads)) {
				execute.mockClear();
				explain.mockClear();
				await read.all();
				const plan = await read.explain();
				expect(plan, name).toContain('employees');
				expect(execute, name).toHaveBeenCalledTimes(1);
				expect(explain, name).toHaveBeenCalledTimes(1);
				expect(sent(explain.mock.calls[0] ?? []), name).toEqual(
					sent(execute.mock.calls[0] ?? []),
				);
			}
		} finally {
			execute.mockRestore();
			explain.mockRestore();
		}
	});

	it('uses the connection and the scope of an open transaction', async () => {
		const orm = ormOver(await getTestAdapter());
		const ended = await orm.transaction(async (tx) => {
			await tx.sql(`CREATE TABLE ${SCHEMA}.pending (id int)`).execute();
			await expect(tx.select('pending').explain()).resolves.toContain(
				'pending',
			);
			await tx.transaction(async () => {
				await expect(tx.select('employees').explain()).rejects.toThrow(
					'owned by another transaction adapter',
				);
			});
			await tx.sql(`DROP TABLE ${SCHEMA}.pending`).execute();
			return tx;
		});
		await expect(ended.select('employees').explain()).rejects.toThrow(
			'This PostgreSQL transaction adapter belongs to a transaction that has ended.',
		);
	});

	it('fails an analyzed read in progress when its transaction is aborted', async () => {
		const pool = await getTestPool();
		const orm = ormOver(await getTestAdapter());
		const abort = new AbortController();
		let outcome: Promise<unknown> | undefined;
		let backend: number | undefined;
		const transaction = orm.transaction(
			async (tx) => {
				const [own] = await tx
					.sql<{ pid: number }>('SELECT pg_backend_pid() AS pid')
					.all();
				backend = own?.pid;
				const plan = tx.select('slow').explain({ analyze: true });
				outcome = plan.then(
					() => 'explained',
					() => 'failed',
				);
				return plan;
			},
			{ signal: abort.signal },
		);
		const settled = transaction.then(
			() => 'committed',
			(error: Error) => error.message,
		);
		try {
			await expect
				.poll(
					async () =>
						(
							await pool.query(
								`SELECT count(*)::int AS n FROM pg_stat_activity
								WHERE state = 'active' AND pid = $1
								AND query LIKE 'EXPLAIN %${SCHEMA}.slow%'`,
								[backend],
							)
						).rows[0].n,
					{ timeout: 10_000 },
				)
				.toBe(1);
		} finally {
			abort.abort();
			await settled;
		}
		await expect(settled).resolves.toContain(
			'transaction aborted via AbortSignal',
		);
		// A read sent on another connection would finish and return its plan.
		await expect(outcome).resolves.toBe('failed');
	});

	it('keeps the row locks an analyzed read takes until the transaction ends', async () => {
		const pool = await getTestPool();
		const orm = ormOver(await getTestAdapter());
		const lockRow = () =>
			pool.query(
				`SELECT id FROM ${SCHEMA}.employees WHERE id = 1 FOR UPDATE NOWAIT`,
			);
		await orm.transaction(async (tx) => {
			await tx
				.select('employees')
				.where(eq('id', 1))
				.forUpdate()
				.explain({ analyze: true });
			await expect(lockRow()).rejects.toThrow(/could not obtain lock/);
		});
		await expect(lockRow()).resolves.toMatchObject({ rows: [{ id: 1 }] });
	});
});
