/**
 * A constant the adapter writes from a string value reads the same whatever the
 * session's `standard_conforming_strings` is.
 */
import {
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL,
} from '@dbsp/adapter-pgsql';
import {
	caseWhen,
	createOrm,
	eq,
	literal,
	nqlRaw,
	param,
	schema,
	sql,
} from '@dbsp/core';
import type { ModelIR } from '@dbsp/types';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
} from './testkit/index.js';

const SCHEMA = 'string_constant_backslash_e2e';
const db = schema({
	employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
});

beforeAll(async () => {
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE employees (id integer PRIMARY KEY, name text);
		 INSERT INTO employees VALUES (1, 'Ada')`,
	);
});

afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

describe.each(['off', 'on'])('standard_conforming_strings = %s', (setting) => {
	let pool: pg.Pool;
	const orm = () =>
		createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
		});

	beforeAll(async () => {
		pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			// The constant must not rely on `\'` standing for a quote either.
			options: `-c standard_conforming_strings=${setting} -c backslash_quote=off`,
		});
		const { rows } = await pool.query('SHOW standard_conforming_strings');
		expect(rows).toEqual([{ standard_conforming_strings: setting }]);
	});

	afterAll(async () => {
		await pool.end();
	});

	it.each([
		['a letter after a backslash', 'a\\tb'],
		['a quote after a backslash', "a\\'b"],
		['punctuation after a backslash and a quote', "a\\'; b, c -- d"],
		['a trailing backslash', 'a\\'],
		['a quote without a backslash', "a'b"],
	])('keeps %s', async (_, value) => {
		const constant = `'${value.replaceAll("'", "''")}'`;

		expect(
			await orm()
				.select('employees')
				.columns([
					literal(value).as('inlined'),
					caseWhen(eq('id', 1), literal(value))
						.else(literal('other'))
						.as('chosen'),
					param(value).as('bound'),
				])
				.all(),
		).toEqual([{ inlined: value, chosen: value, bound: value }]);

		expect(
			await orm()
				.nql`${nqlRaw(`employees | select ${constant} as inlined, case when id = 1 then ${constant} else 'other' end as chosen`)}`.all(),
		).toEqual([{ inlined: value, chosen: value }]);

		const alone = orm()
			.nql`${nqlRaw(`employees | select ${constant} as inlined`)}`;
		expect(alone.dump().params).toEqual([]);
		expect(await alone.all()).toEqual([{ inlined: value }]);
	});

	it('leaves a constant without a backslash as an ordinary constant', () => {
		expect(
			orm()
				.select('employees')
				.columns([literal("a'b").as('inlined')])
				.dump().sql,
		).toBe(`SELECT 'a''b' AS inlined FROM ${SCHEMA}.employees`);
	});

	it('preserves a backslash in the stored result of a sql() fragment', async () => {
		await orm()
			.update('employees')
			.set({ name: sql(`concat('C:\\temp', '${setting}')`) })
			.where(eq('id', 1))
			.execute();

		expect(await orm().select('employees').columns(['name']).all()).toEqual([
			{ name: setting === 'off' ? 'C:\\tempoff' : 'C:\\tempon' },
		]);
	});

	it('writes comments and enum labels as declared', async () => {
		const table = `papers_${setting}`;
		const status = `status_${setting}`;
		const model = {
			tables: new Map([
				[
					table,
					{
						name: table,
						columns: [
							{
								name: 'id',
								type: 'integer',
								nullable: false,
								comment: 'C:\\new',
							},
						],
						foreignKeys: [],
						indexes: [],
						comment: 'C:\\temp',
					},
				],
			]),
			relations: new Map(),
			enums: new Map([[status, { name: status, values: ['a\\tb', "it's"] }]]),
		} as unknown as ModelIR;
		for (const statement of generateDDL(
			createPgPhysicalModel({ mode: 'logical', model, schema: SCHEMA }),
		))
			await pool.query(statement);

		const { rows } = await pool.query(
			`SELECT obj_description($1::regclass, 'pg_class') AS "table",
			        col_description($1::regclass, 1) AS "column",
			        enum_range(NULL::${SCHEMA}.${status})::text[] AS labels`,
			[`${SCHEMA}.${table}`],
		);
		expect(rows).toEqual([
			{ table: 'C:\\temp', column: 'C:\\new', labels: ['a\\tb', "it's"] },
		]);
	});
});
