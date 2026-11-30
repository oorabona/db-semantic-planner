import { createOrm, eq, exprRef, ref, schema } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
});
