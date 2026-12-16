import {
	caseWhen,
	createHookManager,
	createOrm,
	eq,
	exprRef,
	gte,
	literal,
	type QueryHookContext,
	ref,
	schema,
} from '@dbsp/core';
import { observeCompileCache } from '@dbsp/core/internal';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestAdapter,
	getTestPool,
	sql,
} from './testkit/index.js';

const SCHEMA = 'bigint_js_read_type_e2e';
const WRITTEN_BIGINT = 9_007_199_254_740_993n;
const OVERFLOW_NUMBER = 9_007_199_254_740_992n;

const bigintReadSchema = schema({
	accounts: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	readings: {
		id: { type: 'integer', primaryKey: true },
		accountId: ref('accounts'),
		observedAt: { type: 'bigint', js: 'bigint' },
		safeMetric: { type: 'bigint', js: 'number' },
	},
});

async function createFixtures(): Promise<void> {
	const pool = await getTestPool();
	await sql`
		CREATE TABLE ${sql.ref(SCHEMA)}.accounts (
			id integer PRIMARY KEY,
			name text NOT NULL
		)
	`.execute(pool);
	await sql`
		CREATE TABLE ${sql.ref(SCHEMA)}.readings (
			id integer PRIMARY KEY,
			account_id integer NOT NULL REFERENCES ${sql.ref(SCHEMA)}.accounts(id),
			observed_at bigint NOT NULL,
			safe_metric bigint NOT NULL
		)
	`.execute(pool);
	await sql`
		INSERT INTO ${sql.ref(SCHEMA)}.accounts (id, name)
		VALUES (${1}, ${'primary'}), (${2}, ${'overflow-holder'})
	`.execute(pool);
	// reading 1 is account 1's only reading: safe_metric fits in a JS number, so the
	// success round-trip (which includes ALL of account 1's readings) never hits an
	// overflow. The overflow reading 2 lives under account 2 so the include cannot pull
	// it; the separate overflow test selects it directly by id.
	await sql`
		INSERT INTO ${sql.ref(SCHEMA)}.readings
			(id, account_id, observed_at, safe_metric)
		VALUES
			(${1}, ${1}, ${WRITTEN_BIGINT.toString()}, ${42}),
			(${2}, ${2}, ${WRITTEN_BIGINT.toString()}, ${OVERFLOW_NUMBER.toString()})
	`.execute(pool);
}

describe('#310 bigint js read type e2e', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		await createFixtures();
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it('round-trips an opted-in bigint top-level and inside a to-many include', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);

		const topLevel = (await orm
			.select('readings')
			.where(eq('id', 1))
			.columns(['id', 'observedAt'])
			.execute()) as Array<{ id: number; observedAt: bigint }>;

		expect(topLevel).toHaveLength(1);
		expect(topLevel[0]?.observedAt).toBe(WRITTEN_BIGINT);

		const included = (await orm
			.select('accounts')
			.where(eq('id', 1))
			.include('readings')
			.columns(['id', 'name'])
			.execute()) as Array<{
			id: number;
			name: string;
			readings: Array<{ id: number; observedAt: bigint; safeMetric: number }>;
		}>;

		expect(included).toHaveLength(1);
		expect(
			included[0]?.readings.map((reading) => reading.observedAt),
		).toContain(WRITTEN_BIGINT);
	});

	it('decodes an opted-in bigint on a compiled read hit', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const read = (scope: typeof orm, id: number) =>
			scope
				.select('readings')
				.columns(['id', 'observedAt'])
				.where(eq('id', id));
		expect(await read(orm, 1).all()).toEqual([
			{ id: 1, observedAt: WRITTEN_BIGINT },
		]);
		expect(await read(orm, 999).all()).toEqual([]);
		const counts = observeCompileCache();
		const hits = counts.hits;
		const rollback = new Error('test rollback');
		await expect(
			orm.transaction(async (tx) => {
				await tx.raw(
					`UPDATE ${SCHEMA}.readings SET observed_at = $1 WHERE id = $2`,
					[WRITTEN_BIGINT + 1n, 1],
				);
				expect(await read(tx, 1).all()).toEqual([
					{ id: 1, observedAt: WRITTEN_BIGINT + 1n },
				]);
				throw rollback;
			}),
		).rejects.toBe(rollback);
		await orm.withPinnedConnection(async (pinned) => {
			expect(await read(pinned, 1).all()).toEqual([
				{ id: 1, observedAt: WRITTEN_BIGINT },
			]);
		});
		expect(counts.hits - hits).toBe(2);
	});

	it('keeps the bigint read type of a column referenced through chained CTEs', async () => {
		const adapter = await getTestAdapter();
		const raw = {
			kind: 'simpleCte' as const,
			name: 'raw',
			query: {
				type: 'select' as const,
				from: 'readings',
				select: { type: 'fields' as const, fields: ['id', 'observedAt'] },
				where: eq('id', 1),
			},
		};
		const read = async (
			columns: readonly Record<string, unknown>[],
			outer: string,
		) => {
			const compiled = adapter.compileCteQuery(
				{
					kind: 'cteQuery',
					ctes: [
						raw,
						{
							kind: 'simpleCte',
							name: 'x',
							query: {
								type: 'select',
								from: 'raw',
								select: { type: 'expressions', columns },
							} as never,
						},
					],
					query: {
						type: 'select',
						from: 'x',
						select: { type: 'fields', fields: [outer] },
					},
				},
				{ model: bigintReadSchema.model, schemaName: SCHEMA },
			);
			return { sql: compiled.sql, rows: await adapter.execute(compiled) };
		};

		const aliased = await read(
			[{ kind: 'ref', column: 'raw.observedAt', as: 'value' }],
			'value',
		);
		expect(aliased.sql).toBe(
			`WITH raw AS (SELECT readings.id, readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1), x AS (SELECT raw.observed_at AS value FROM raw) SELECT x.value FROM x`,
		);
		expect(aliased.rows).toEqual([{ value: WRITTEN_BIGINT }]);

		const unaliased = await read(
			[
				{ kind: 'column', column: 'id' },
				{ kind: 'ref', column: 'raw.observedAt' },
			],
			'observedAt',
		);
		expect(unaliased.sql).toBe(
			`WITH raw AS (SELECT readings.id, readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1), x AS (SELECT raw.id, raw.observed_at FROM raw) SELECT x.observed_at FROM x`,
		);
		expect(unaliased.rows).toEqual([{ observedAt: WRITTEN_BIGINT }]);
	});

	it('reads a column through a join alias with the read type of the aliased table (#1233)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		// `accounts` is the alias of the readings table here; the accounts table
		// itself is joined as `a`.
		const query = orm
			.select('readings')
			.columns(['id', exprRef('accounts.observedAt').as('observed')])
			.join('readings', {
				as: 'accounts',
				on: eq('readings.id', exprRef('accounts.id')),
			})
			.join('accounts', {
				as: 'a',
				on: eq('readings.accountId', exprRef('a.id')),
			})
			.where(eq('readings.id', 1));
		expect(query.dump().sql).toBe(
			`SELECT readings.id, accounts.observed_at AS observed FROM ${SCHEMA}.readings JOIN ${SCHEMA}.readings AS accounts ON readings.id = accounts.id JOIN ${SCHEMA}.accounts AS a ON readings.account_id = a.id WHERE readings.id = $1`,
		);
		expect(await query.execute()).toEqual([
			{ id: 1, observed: WRITTEN_BIGINT },
		]);
	});

	it('converts through UNION when every branch has the same js read type, and returns the driver value when they differ (#352)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const agree = orm
			.select('readings')
			.columns(['observedAt'])
			.where(eq('id', 1))
			.union(orm.select('readings').columns(['observedAt']).where(eq('id', 2)));
		expect(agree.dump().sql).toBe(
			`SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $2`,
		);
		expect(await agree.all()).toEqual([{ observedAt: WRITTEN_BIGINT }]);

		const disagree = orm
			.select('readings')
			.columns(['observedAt'])
			.where(eq('id', 1))
			.unionAll(
				// The branches select different columns on purpose.
				orm
					.select('readings')
					.columns(['safeMetric'])
					.where(eq('id', 1)) as never,
			);
		expect(disagree.dump().sql).toBe(
			`SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT readings.safe_metric FROM ${SCHEMA}.readings WHERE readings.id = $2`,
		);
		const rows = (await disagree.all()) as { observedAt: unknown }[];
		expect(rows.map((row) => row.observedAt).sort()).toEqual([
			'42',
			WRITTEN_BIGINT.toString(),
		]);
	});

	it('converts through WITH RECURSIVE when anchor and step agree on the js read type (#352)', async () => {
		const adapter = await getTestAdapter();
		// The step reads the CTE, which the schema does not declare.
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		) as any;
		const chain = orm
			.recursive('chain', {
				base: orm
					.select('readings')
					.columns(['id', 'observedAt'])
					.where(eq('id', 1)),
				step: orm
					.select('chain')
					.columns(['id', 'observedAt'])
					.where(eq('id', 0)),
			})
			.columns(['observedAt']);
		expect(chain.dump().sql).toBe(
			`WITH RECURSIVE chain AS (SELECT readings.id, readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT chain.id, chain.observed_at FROM chain WHERE chain.id = $2) SELECT chain.observed_at FROM chain`,
		);
		expect(await chain.all()).toEqual([{ observedAt: WRITTEN_BIGINT }]);
	});

	it('throws when js:number would lose bigint precision', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);

		await expect(
			orm
				.select('readings')
				.where(eq('id', 2))
				.columns(['safeMetric'])
				.execute(),
		).rejects.toThrow(RangeError);
	});
	it('commits writes before and after a caught stream conversion error (#1434)', async () => {
		const pool = await getTestPool();
		const orm = createOrm({
			schema: bigintReadSchema,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const accounts = sql.ref(`${SCHEMA}.accounts`);
		const selectAccounts = sql`
			SELECT id, name FROM ${accounts}
			WHERE id IN (${41}, ${42}) ORDER BY id
		`;
		await sql`
			INSERT INTO ${accounts} (id, name)
			VALUES (${41}, ${'initial'}), (${42}, ${'initial'})
		`.execute(pool);

		const verificationPool = new pg.Pool({ ...pool.options, max: 1 });
		try {
			await orm.transaction(async (tx) => {
				await tx
					.update('accounts')
					.where(eq('id', 41))
					.set({ name: 'before' })
					.execute();

				const rows = tx
					.select('readings')
					.columns(['id', 'safeMetric'])
					.orderBy('id')
					.stream({ chunkSize: 1 });
				await expect(rows.next()).resolves.toEqual({
					done: false,
					value: { id: 1, safeMetric: 42 },
				});
				expect(await tx.raw('SELECT name FROM pg_cursors')).toHaveLength(1);
				await expect(rows.next()).rejects.toThrow(RangeError);
				expect(await tx.raw('SELECT name FROM pg_cursors')).toEqual([]);
				await expect(rows.next()).resolves.toEqual({
					done: true,
					value: undefined,
				});

				await tx
					.update('accounts')
					.where(eq('id', 42))
					.set({ name: 'after' })
					.execute();

				expect((await selectAccounts.execute(pool)).rows).toEqual([
					{ id: 41, name: 'initial' },
					{ id: 42, name: 'initial' },
				]);
			});

			expect((await selectAccounts.execute(verificationPool)).rows).toEqual([
				{ id: 41, name: 'before' },
				{ id: 42, name: 'after' },
			]);
		} finally {
			await verificationPool.end();
			await sql`DELETE FROM ${accounts} WHERE id IN (${41}, ${42})`.execute(
				pool,
			);
		}
	});

	it('keeps a bigint read type on an ordered, capped set operation (#271)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const arm = (id: number) =>
			orm.select('readings').where(eq('id', id)).columns(['id', 'observedAt']);
		const rows = (await arm(1)
			.unionAll(arm(2))
			.orderBy('id', 'desc')
			.limit(2)
			.all()) as Array<{ id: number; observedAt: bigint }>;
		expect(rows).toEqual([
			{ id: 2, observedAt: WRITTEN_BIGINT },
			{ id: 1, observedAt: WRITTEN_BIGINT },
		]);
	});

	describe('first() row limits (#1279)', () => {
		const selectSql =
			'SELECT readings.id, readings.observed_at FROM bigint_js_read_type_e2e.readings WHERE readings.id >= $1 ORDER BY readings.id ASC';
		const setSql =
			'SELECT readings.id, readings.observed_at FROM bigint_js_read_type_e2e.readings WHERE readings.id = $1 UNION ALL SELECT readings.id, readings.observed_at FROM bigint_js_read_type_e2e.readings WHERE readings.id = $2 ORDER BY id DESC';
		const row1 = { id: 1, observedAt: 9_007_199_254_740_993n };
		const row2 = { id: 2, observedAt: 9_007_199_254_740_993n };
		class BoundReadLimit {
			readonly value = 6;
			get kind(): 'param' {
				return 'param';
			}
		}

		async function firstReads(hooks?: ReturnType<typeof createHookManager>) {
			const adapter = createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			});
			const execute = vi.spyOn(adapter, 'execute');
			const orm = createOrm({
				schema: bigintReadSchema,
				adapter,
				...(hooks !== undefined && { hooks }),
			});
			const base = orm.select('readings').columns(['id', 'observedAt']);
			return {
				execute,
				select: base.where(gte('id', 1)).orderBy('id'),
				set: base
					.where(eq('id', 1))
					.unionAll(base.where(eq('id', 2)))
					.orderBy('id', 'desc'),
			};
		}

		it.each([
			{
				kind: 'select',
				sql: selectSql,
				params: [1],
				first: row1,
				second: row2,
			},
			{ kind: 'set', sql: setSql, params: [1, 2], first: row2, second: row1 },
		] as const)(
			'caps a $kind read and respects offset and limit zero',
			async (testCase) => {
				const { execute, ...reads } = await firstReads();
				const builder = reads[testCase.kind];
				await expect(builder.first()).resolves.toEqual(testCase.first);
				await expect(builder.limit(6).offset(1).first()).resolves.toEqual(
					testCase.second,
				);
				await expect(builder.limit(0).first()).resolves.toBeUndefined();
				expect(execute).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({
						sql: `${testCase.sql} LIMIT 1`,
						parameters: testCase.params,
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						sql: `${testCase.sql} LIMIT 1 OFFSET 1`,
						parameters: testCase.params,
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					3,
					expect.objectContaining({
						sql: `${testCase.sql} LIMIT 0`,
						parameters: testCase.params,
					}),
				);
			},
		);

		it.each([
			{
				kind: 'numeric',
				limit: 6,
				sql: `${selectSql} LIMIT 1 OFFSET 1`,
				params: [1],
			},
			{
				kind: 'bound',
				limit: new BoundReadLimit(),
				sql: `${selectSql} LIMIT $2 OFFSET 1`,
				params: [1, 1],
			},
		] as const)(
			'caps an effective $kind limit with beforeQuery alone',
			async (testCase) => {
				const readTypes: string[] = [];
				const hooks = createHookManager().beforeQuery((ctx) => {
					readTypes.push(ctx.resultType);
					return ctx.fixed
						? ctx
						: {
								...ctx,
								intent: {
									...ctx.intent,
									limit: testCase.limit,
									offset: 1,
								},
							};
				});
				const { execute, select, set } = await firstReads(hooks);
				await expect(select.first()).resolves.toEqual(row2);
				await expect(set.offset(1).first()).resolves.toEqual(row1);
				expect(readTypes).toEqual(['first', 'first']);
				expect(execute).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({
						sql: testCase.sql,
						parameters: testCase.params,
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						sql: `${setSql} LIMIT 1 OFFSET 1`,
						parameters: [1, 2],
					}),
				);
			},
		);

		it('preserves an opaque bound LIMIT from beforeQuery', async () => {
			const hooks = createHookManager().beforeQuery((ctx) => ({
				...ctx,
				intent: { ...ctx.intent, limit: { kind: 'param', value: '0' } },
			}));
			const { execute, select } = await firstReads(hooks);
			await expect(select.first()).resolves.toBeUndefined();
			expect(execute).toHaveBeenCalledWith(
				expect.objectContaining({
					sql: `${selectSql} LIMIT $2`,
					parameters: [1, '0'],
				}),
			);
		});

		it.each(['observer', 'transformer'] as const)(
			'keeps the full rows for an afterQuery %s',
			async (kind) => {
				const observed: { resultType: string; rows: unknown }[] = [];
				const record = (ctx: QueryHookContext, rows: unknown) => {
					observed.push({ resultType: ctx.resultType, rows });
				};
				const manager = createHookManager();
				const hooks =
					kind === 'observer'
						? manager.observeAfterQuery(record)
						: manager.afterQuery((ctx, rows) => {
								record(ctx, rows);
								return Array.isArray(rows)
									? ([...rows].reverse() as typeof rows)
									: rows;
							});
				const { execute, select, set } = await firstReads(hooks);
				const results = [await select.first(), await set.first()];
				expect(observed).toEqual([
					{ resultType: 'first', rows: [row1, row2] },
					{ resultType: 'first', rows: [row2, row1] },
				]);
				expect(results).toEqual(
					kind === 'observer' ? [row1, row2] : [row2, row1],
				);
				expect(execute).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({
						sql: selectSql,
						parameters: [1],
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						sql: setSql,
						parameters: [1, 2],
					}),
				);
			},
		);
	});
});

// Characterisation: the rows a query over a local relation returns today
// (#1237). A name with an issue number pins a defect that issue fixes.
describe('characterisation: values read through local relations (#1237)', () => {
	const LOCAL = 'local_relation_reads_e2e';
	const localSchema = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			amount: { type: 'bigint', js: 'bigint' },
			observedAt: { type: 'bigint', js: 'bigint' },
		},
		authors: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			lower: { type: 'bigint', js: 'bigint' },
		},
		articles: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			authorId: ref('authors', { as: 'author' }),
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'authored' }),
			amount: { type: 'bigint', js: 'bigint' },
		},
	});
	const local = async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			model: localSchema.model,
			schemaName: LOCAL,
		});
		return {
			adapter,
			orm: createOrm({
				schema: localSchema,
				adapter,
				suppressDxWarnings: true,
			}) as any,
		};
	};

	beforeAll(async () => {
		await dropSchema(LOCAL);
		await createSchema(LOCAL);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${LOCAL}.users (id int PRIMARY KEY, name text, amount bigint, "observedAt" bigint);
			INSERT INTO ${LOCAL}.users VALUES (1, 'ADA', ${WRITTEN_BIGINT}, ${WRITTEN_BIGINT});
			CREATE TABLE ${LOCAL}.authors (id int PRIMARY KEY, name text, lower bigint);
			INSERT INTO ${LOCAL}.authors VALUES (1, 'ADA', 7);
			CREATE TABLE ${LOCAL}.articles (id int PRIMARY KEY, title text, "authorId" int);
			INSERT INTO ${LOCAL}.articles VALUES (10, 't', 1);
			CREATE TABLE ${LOCAL}.posts (id int PRIMARY KEY, "authorId" int, amount bigint);
			INSERT INTO ${LOCAL}.posts VALUES (10, 1, 39), (11, 1, 42);
		`);
	});

	afterAll(async () => {
		await dropSchema(LOCAL);
		await closeTestDb();
	});

	it("returns a body's unaliased expression in a star include payload", async () => {
		const { orm } = await local();
		expect(
			await orm.nql`with authors as (authors | select id, lower(name))
articles | select title, author.*`.all(),
		).toEqual([{ title: 't', author: { id: 1, lower: 'ada' } }]);
	});

	it("returns a body's unaliased expression in an include payload as text", async () => {
		const { orm } = await local();
		expect(
			await orm.nql`with authors as (authors | select id, lower(name))
articles | select title, author.lower`.all(),
		).toEqual([{ title: 't', author: { lower: 'ada' } }]);
	});

	it('returns a relayed json_agg cell read as a relation column as an array', async () => {
		const { orm } = await local();
		expect(
			await orm.nql`users | select id | bind u
u | select id, authored.amount as amount | bind users
posts | select id, authorId | bind b
b | select author.amount as seen`.all(),
		).toEqual([{ seen: [39, 42] }, { seen: [39, 42] }]);
	});

	it('returns a relation column read through a binding root as a string (#1237)', async () => {
		const { orm } = await local();
		expect(
			(
				await orm.nql`posts | select id, authorId | bind b
b | select id, author.amount`.all()
			).sort((l: { id: number }, r: { id: number }) => l.id - r.id),
		).toEqual([
			{ id: 10, 'author.amount': '9007199254740993' },
			{ id: 11, 'author.amount': '9007199254740993' },
		]);
	});

	it('returns an aliased joined bigint read through a CTE body as a string (#1223)', async () => {
		const { orm } = await local();
		expect(
			await orm
				.withCte('raw')
				.as(orm.select('posts').columns(['id', 'authorId']))
				.withCte('x')
				.as((q: typeof orm) =>
					q
						.select('raw')
						.columns(['id', exprRef('u.amount').as('total')])
						.join('users', {
							as: 'u',
							on: eq('raw.authorId', exprRef('u.id')),
						}),
				)
				.query((q: typeof orm) => q.select('x').columns(['total']))
				.execute(),
		).toEqual([{ total: '9007199254740993' }, { total: '9007199254740993' }]);
	});

	it("returns a recursive CTE's typed column after a star over unnamed targets as a string (#1237)", async () => {
		const { adapter } = await local();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'c',
						query: {
							type: 'select',
							from: 'users',
							select: {
								type: 'expressions',
								columns: [
									{
										kind: 'function',
										name: 'lower',
										args: [{ kind: 'column', column: 'name' }],
									},
									{
										kind: 'function',
										name: 'upper',
										args: [{ kind: 'column', column: 'name' }],
									},
								],
							},
						},
					},
					{
						kind: 'rawCte',
						name: 'walk',
						unionAll: true,
						base: {
							type: 'select',
							from: 'c',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'column', column: '*' },
									{ kind: 'ref', column: 'u.amount', as: 'total' },
								],
							},
							joins: [
								{
									table: 'users',
									alias: 'u',
									type: 'inner',
									on: eq('u.id', 1),
								},
							],
						},
						step: {
							type: 'select',
							from: 'walk',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'ref', column: 'walk.lower' },
									{ kind: 'ref', column: 'walk.upper' },
									{ kind: 'ref', column: 'walk.total' },
								],
							},
							where: {
								kind: 'comparison',
								field: 'total',
								operator: 'eq',
								value: 0,
							},
						},
					},
				],
				query: {
					type: 'select',
					from: 'walk',
					select: { type: 'fields', fields: ['total'] },
				},
			} as never,
			{ model: localSchema.model, schemaName: LOCAL },
		);
		expect(await adapter.execute(compiled)).toEqual([
			{ total: '9007199254740993' },
		]);
	});

	it("returns a typed body's bigint beside a declared table's star as a string (#1237)", async () => {
		const { adapter, orm } = await local();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'x',
						query: orm
							.select('users')
							.columns(['id', exprRef('users.amount').as('total')])
							.buildIntent(),
					},
					{
						kind: 'rawCte',
						name: 'walk',
						unionAll: true,
						base: {
							type: 'select',
							from: 'articles',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'column', column: '*' },
									{ kind: 'ref', column: 'read.total' },
								],
							},
							joins: [
								{
									table: 'x',
									alias: 'read',
									type: 'inner',
									on: eq('articles.authorId', exprRef('read.id')),
								},
							],
						},
						step: {
							type: 'select',
							from: 'walk',
							select: { type: 'all' },
							where: {
								kind: 'comparison',
								field: 'id',
								operator: 'eq',
								value: 0,
							},
						},
					},
				],
				query: {
					type: 'select',
					from: 'walk',
					select: { type: 'fields', fields: ['id', 'total'] },
				},
			} as never,
			{ model: localSchema.model, schemaName: LOCAL },
		);
		expect(await adapter.execute(compiled)).toEqual([
			{ id: 10, total: '9007199254740993' },
		]);
	});

	it('returns a top-level CASE whose name repeats a typed column under that key (#1261)', async () => {
		const { orm } = await local();
		expect(
			await orm
				.select('users')
				.columns([
					'observedAt',
					caseWhen(eq('id', 1), literal(0)).else('observedAt'),
				])
				.execute(),
		).toEqual([{ observedAt: 0n }]);
	});
});
