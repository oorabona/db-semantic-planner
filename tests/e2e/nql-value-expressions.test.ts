/**
 * NQL value positions on real PostgreSQL (#1815): an arithmetic expression,
 * a function call, a unary minus or a CASE written where NQL expects a value
 * is compiled into the statement, or refused before anything is sent. It is
 * never bound as data.
 */

import {
	createOrm,
	exprRef,
	fn,
	literal,
	namedArg,
	ref,
	schema,
	star,
} from '@dbsp/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

const SCHEMA = 'nql_value_expressions_e2e';

const definition = schema({
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		level: 'integer',
		salary: 'integer',
		meta: 'jsonb',
	},
});

async function rows() {
	const pool = await getTestPool();
	const result = await pool.query(
		`SELECT id, name, level, salary, meta FROM ${SCHEMA}.employees ORDER BY id`,
	);
	return result.rows;
}

async function orm() {
	const adapter = createPgAdapter(await getTestPool());
	return createOrm({ schema: definition, adapter }).withSchema(SCHEMA);
}

const SEED = [
	{ id: 1, name: 'ann', level: 5, salary: 100, meta: {} },
	{ id: 2, name: 'bob', level: 7, salary: 200, meta: {} },
];

// Every group below creates this schema again, so it goes after the last one.
afterAll(async () => {
	try {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
	} finally {
		await closeTestDb();
	}
});

describe('NQL value expressions (#1815)', () => {
	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`
			DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
			CREATE SCHEMA ${SCHEMA};
			CREATE TABLE ${SCHEMA}.employees (
				id integer PRIMARY KEY,
				name text,
				level integer,
				salary integer,
				meta jsonb
			);
			INSERT INTO ${SCHEMA}.employees VALUES
				(1, 'ann', 5, 100, '{}'),
				(2, 'bob', 7, 200, '{}');
		`);
	});

	it('sends arithmetic assigned to a jsonb column as SQL, so PostgreSQL refuses it and the row stays intact', async () => {
		const db = await orm();
		const program = db.nql`update employees set meta = level + 1 where id = 1 | select id, meta`;
		const dump = program.dump();
		expect(dump.sql).toBe(
			'UPDATE nql_value_expressions_e2e.employees SET meta = employees.level + 1 WHERE employees.id = $1 RETURNING employees.id AS id, employees.meta AS meta',
		);
		expect(dump.params).toEqual([1]);
		await expect(program.all()).rejects.toMatchObject({
			code: '42804',
			message:
				'column "meta" is of type jsonb but expression is of type integer',
		});
		expect(await rows()).toEqual(SEED);
	});

	it('runs arithmetic, a function call and a unary minus in UPDATE SET', async () => {
		const db = await orm();
		const program = db.nql`update employees set salary = salary - 5, name = upper(name), level = -level where id = 2 | select id, name, level, salary`;
		const dump = program.dump();
		expect(dump.sql).toBe(
			'UPDATE nql_value_expressions_e2e.employees SET salary = employees.salary - 5,name = upper(employees.name),level = $1 * employees.level WHERE employees.id = $2 RETURNING employees.id AS id, employees.name AS name, employees.level AS level, employees.salary AS salary',
		);
		expect(dump.params).toEqual([-1, 2]);
		expect(await program.all()).toEqual([
			{ id: 2, name: 'BOB', level: -7, salary: 195 },
		]);
		expect(await rows()).toEqual([
			SEED[0],
			{ ...SEED[1], name: 'BOB', level: -7, salary: 195 },
		]);
	});

	it('runs a function call in INSERT and arithmetic in the condition of an upsert', async () => {
		const db = await orm();
		const insert = db.nql`insert into employees set id = 3, name = upper('cy'), level = 3, salary = 30 | select id, name`;
		expect(insert.dump().sql).toBe(
			"INSERT INTO nql_value_expressions_e2e.employees (id, name, level, salary) VALUES ($1, upper('cy'), $2, $3) RETURNING employees.id AS id, employees.name AS name",
		);
		expect(await insert.all()).toEqual([{ id: 3, name: 'CY' }]);

		const upsert = db.nql`upsert into employees on id set id = 1, name = upper('ann'), level = 4, salary = 11 where salary > level + 1 | select id, name, salary`;
		expect(upsert.dump().sql).toBe(
			"INSERT INTO nql_value_expressions_e2e.employees (id, name, level, salary) VALUES ($1, upper('ann'), $2, $3) ON CONFLICT (id) DO UPDATE SET id = $4, name = upper('ann'), level = $5, salary = $6 WHERE employees.salary > (employees.level + 1) RETURNING employees.id AS id, employees.name AS name, employees.salary AS salary",
		);
		expect(await upsert.all()).toEqual([{ id: 1, name: 'ANN', salary: 11 }]);
		expect(await rows()).toEqual([
			{ ...SEED[0], name: 'ANN', level: 4, salary: 11 },
			SEED[1],
			{ id: 3, name: 'CY', level: 3, salary: 30, meta: null },
		]);
	});

	it('compares a column with an expression in WHERE', async () => {
		const db = await orm();
		const arithmetic = db.nql`employees | where salary > level + 100 | select id`;
		expect(arithmetic.dump().sql).toBe(
			'SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.salary > (employees.level + 100)',
		);
		expect(await arithmetic.all()).toEqual([{ id: 2 }]);

		const call = db.nql`employees | where name = lower('ANN') | select id`;
		expect(call.dump().sql).toBe(
			"SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.name = lower('ANN')",
		);
		expect(await call.all()).toEqual([{ id: 1 }]);

		// ann: 100 > 98 holds only if the minus sign reaches PostgreSQL.
		const negated = db.nql`employees | where salary > -level + 103 | select id | order by id`;
		expect(negated.dump().sql).toBe(
			'SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.salary > (($1 * employees.level) + 103) ORDER BY employees.id ASC',
		);
		expect(await negated.all()).toEqual([{ id: 1 }, { id: 2 }]);
	});

	it('compares with a CASE, an aggregate with an expression, and a JSON function with an expression', async () => {
		const db = await orm();
		const pool = await getTestPool();
		await pool.query(
			`UPDATE ${SCHEMA}.employees SET meta = '{"tag":"ANN"}' WHERE id = 1`,
		);
		const banded = db.nql`employees | where salary > case when level > 6 then 250 else 50 end | select id`;
		expect(banded.dump().sql).toBe(
			'SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.salary > CASE WHEN employees.level > $1 THEN 250 ELSE 50 END',
		);
		expect(await banded.all()).toEqual([{ id: 1 }]);

		const grouped = db.nql`employees | group by level | where count(*) > level - 6 | select level`;
		expect(grouped.dump().sql).toBe(
			'SELECT employees.level FROM nql_value_expressions_e2e.employees GROUP BY employees.level HAVING count(*) > (employees.level - 6)',
		);
		expect(await grouped.all()).toEqual([{ level: 5 }]);

		const tagged = db.nql`employees | where json_extract_text(meta, 'tag') = upper(name) | select id`;
		expect(await tagged.all()).toEqual([{ id: 1 }]);
	});

	it('leaves the row alone when the upsert condition is false', async () => {
		const db = await orm();
		const upsert = db.nql`upsert into employees on id set id = 2, name = 'z', level = 1, salary = 1 where salary > level + 195 | select id`;
		expect(upsert.dump().params).toEqual([2, 'z', 1, 1, 2, 'z', 1, 1]);
		expect(await upsert.all()).toEqual([]);
		expect(await rows()).toEqual(SEED);
	});

	it('compares a JSON key and a CASE condition with an expression', async () => {
		const db = await orm();
		const pool = await getTestPool();
		await pool.query(
			`UPDATE ${SCHEMA}.employees SET meta = '{"tag":"ANN"}' WHERE id = 1`,
		);
		const json = db.nql`employees | where meta->>'tag' = upper(name) | select id`;
		expect(await json.all()).toEqual([{ id: 1 }]);

		const labelled = db.nql`employees | select id, case when salary > level + 100 then 'high' else 'low' end as band | order by id`;
		expect(labelled.dump().sql).toBe(
			"SELECT employees.id, CASE WHEN employees.salary > (employees.level + 100) THEN 'high' ELSE 'low' END AS band FROM nql_value_expressions_e2e.employees ORDER BY employees.id ASC",
		);
		expect(await labelled.all()).toEqual([
			{ id: 1, band: 'low' },
			{ id: 2, band: 'high' },
		]);
	});

	it('refuses an expression in an IN list before sending anything, and writes nothing', async () => {
		const db = await orm();
		expect(() =>
			db.nql`employees | where salary in (level + 95, 7) | select id`.dump(),
		).toThrow(
			"NQL compilation failed: The arithmetic expression 'level + 95' cannot be used as a value in an IN list: the list is bound as data. Write the comparisons instead (salary = level + 95 or ...), or use literals and named parameters in the list.",
		);
		const pool = await getTestPool();
		const sent: string[] = [];
		const watched = new Proxy(pool, {
			get(target, key, receiver) {
				const value = Reflect.get(target, key, receiver);
				if (key === 'query' || key === 'connect') {
					return (...args: unknown[]) => {
						sent.push(String(key));
						return (value as (...a: unknown[]) => unknown).apply(target, args);
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const watchedDb = createOrm({
			schema: definition,
			adapter: createPgAdapter(watched),
		}).withSchema(SCHEMA);
		await expect(
			watchedDb.nql`update employees set salary = 1 where salary in (level + 95, 7)`.run(),
		).rejects.toThrow(/cannot be used as a value in an IN list/);
		expect(sent).toEqual([]);
		expect(await rows()).toEqual(SEED);
	});

	it('runs a CASE in UPDATE SET and an expression as a simple CASE operand', async () => {
		const db = await orm();
		const update = db.nql`update employees set name = case when salary > level + 100 then 'high' else 'low' end where id = 2 | select id, name`;
		expect(update.dump().sql).toBe(
			"UPDATE nql_value_expressions_e2e.employees SET name = CASE WHEN employees.salary > (employees.level + 100) THEN 'high' ELSE 'low' END WHERE employees.id = $1 RETURNING employees.id AS id, employees.name AS name",
		);
		expect(await update.all()).toEqual([{ id: 2, name: 'high' }]);

		const simple = db.nql`employees | select id, case salary when level + 95 then 'match' else 'no' end as m | order by id`;
		expect(await simple.all()).toEqual([
			{ id: 1, m: 'match' },
			{ id: 2, m: 'no' },
		]);
		expect(await rows()).toEqual([SEED[0], { ...SEED[1], name: 'high' }]);
	});

	// Only bob has a level above 6.
	it('reads a binding with in () in the condition of a CASE written as a value (#1845)', async () => {
		const db = await orm();
		const nql = (text: string) =>
			db.nql([
				`employees | where level > 6 | select id | bind b\n${text}`,
			] as unknown as TemplateStringsArray);
		const selected = nql(
			"employees | select id, case when id in (b) then 'in' else 'out' end as t | order by id",
		);
		expect(selected.dump().sql).toBe(
			"WITH b AS (SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.level > $1) SELECT employees.id, CASE WHEN employees.id = ANY (SELECT b_subq_0.id FROM b AS b_subq_0) THEN 'in' ELSE 'out' END AS t FROM nql_value_expressions_e2e.employees ORDER BY employees.id ASC",
		);
		expect(await selected.all()).toEqual([
			{ id: 1, t: 'out' },
			{ id: 2, t: 'in' },
		]);
		const compared = nql(
			'employees | where level > case when id in (b) then 6 else 100 end | select id',
		);
		expect(compared.dump().sql).toBe(
			'WITH b AS (SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.level > $1) SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.level > CASE WHEN employees.id = ANY (SELECT b_subq_0.id FROM b AS b_subq_0) THEN 6 ELSE 100 END',
		);
		expect(await compared.all()).toEqual([{ id: 2 }]);
		const updated = nql(
			'update employees set level = case when id in (b) then 1 else 0 end where id = 2 | select id, level',
		);
		expect(updated.dump().sql).toBe(
			'WITH b AS (SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.level > $1) UPDATE nql_value_expressions_e2e.employees SET level = CASE WHEN employees.id = ANY (SELECT b_subq_0.id FROM b AS b_subq_0) THEN 1 ELSE 0 END WHERE employees.id = $2 RETURNING employees.id AS id, employees.level AS level',
		);
		expect(await updated.all()).toEqual([{ id: 2, level: 1 }]);
		expect(await rows()).toEqual([SEED[0], { ...SEED[1], level: 1 }]);
	});

	it('binds an interpolated value and a string operand as data inside arithmetic', async () => {
		const db = await orm();
		const interpolated = db.nql`update employees set salary = salary + ${7} where id = 1 | select salary`;
		expect(interpolated.dump().sql).toBe(
			'UPDATE nql_value_expressions_e2e.employees SET salary = employees.salary + $1 WHERE employees.id = $2 RETURNING employees.salary AS salary',
		);
		expect(await interpolated.all()).toEqual([{ salary: 107 }]);

		// A string is a value, never the column of that name.
		const text = db.nql`update employees set salary = salary + '5' where id = 2 | select salary`;
		expect(await text.all()).toEqual([{ salary: 205 }]);
		const leading = db.nql`update employees set salary = '5' + salary where id = 2 | select salary`;
		expect(leading.dump().sql).toBe(
			"UPDATE nql_value_expressions_e2e.employees SET salary = '5' + employees.salary WHERE employees.id = $1 RETURNING employees.salary AS salary",
		);
		expect(await leading.all()).toEqual([{ salary: 210 }]);
		await expect(
			db.nql`update employees set salary = salary + 'bonus' where id = 2 | select salary`.all(),
		).rejects.toMatchObject({ code: '22P02' });
		expect(await rows()).toEqual([
			{ ...SEED[0], salary: 107 },
			{ ...SEED[1], salary: 210 },
		]);
	});
});

describe('a number inside an NQL expression is a constant PostgreSQL types (#1837)', () => {
	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`
			DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
			CREATE SCHEMA ${SCHEMA};
			CREATE TABLE ${SCHEMA}.employees (
				id integer PRIMARY KEY,
				name text,
				level integer,
				salary integer,
				meta jsonb
			);
			INSERT INTO ${SCHEMA}.employees VALUES (1, 'ann', NULL, 100, '{}');
		`);
	});

	it.each([
		// Two parameters: `operator is not unique: unknown + unknown`.
		['1 + 2', '1 + 2', 3],
		['(1 + 2) * salary', '(1 + 2) * employees.salary', 300],
		['salary + -1', 'employees.salary + -1', 99],
		['-5', '-5', -5],
		['-(-5)', '5', 5],
		// A parameter beside an integer column is an integer.
		['salary * 1.1', 'employees.salary * 1.1', '110.0'],
		['salary + 3000000000', 'employees.salary + 3000000000', 3000000100n],
		['coalesce(level, 0.5)', 'COALESCE(employees.level, 0.5)', '0.5'],
		// A parameter of round() is a double: 2.5 rounded to 2.
		['round(2.5)', 'round(2.5)', '3'],
		['round(-2.5)', 'round(-2.5)', '-3'],
		// The point makes the constant numeric: 100 / 7 is 14.
		['round(salary / 7.0, 2)', 'round(employees.salary / 7.0, 2)', '14.29'],
		['round(salary / -7.0, 2)', 'round(employees.salary / -7.0, 2)', '-14.29'],
		['salary / 7', 'employees.salary / 7', 14],
		['5.0', '5.0', '5.0'],
		['-7.0', '-7.0', '-7.0'],
		['007.50', '7.50', '7.50'],
		// The scale of a constant is part of its value.
		['salary * 1.50', 'employees.salary * 1.50', '150.00'],
		['round(7.0, 2)', 'round(7.0, 2)', '7.00'],
		// The point counts beyond the integers JavaScript can hold too.
		[
			'round(salary / 9007199254740993.0, 20)',
			'round(employees.salary / 9007199254740993.0, 20)',
			'0.00000000000001110223',
		],
		['salary / 9007199254740993', 'employees.salary / 9007199254740993', 0n],
		[
			'case when salary > 1.0 * 5 then 7.0 else 0 end',
			'CASE WHEN employees.salary > (1.0 * 5) THEN 7.0 ELSE 0 END',
			'7.0',
		],
	])('selects %s', async (written, constant, value) => {
		const db = await orm();
		const query = db.nql([
			`employees | select ${written} as n`,
		] as unknown as TemplateStringsArray);
		expect(query.dump()).toMatchObject({
			sql: `SELECT ${constant} AS n FROM ${SCHEMA}.employees`,
			params: [],
		});
		expect(await query.all()).toEqual([{ n: value }]);
	});

	it('takes a decimal as the default of lag', async () => {
		const db = await orm();
		const query = db.nql`employees | select lag(salary, 1, 0.5) over (order by id) as n`;
		expect(query.dump()).toMatchObject({
			sql: `SELECT lag(employees.salary, $1, 0.5) OVER (ORDER BY employees.id ASC) AS n FROM ${SCHEMA}.employees`,
			params: [1],
		});
		expect(await query.all()).toEqual([{ n: '0.5' }]);
	});

	it.each([
		[
			'lag(salary, 1, -7.0) over (order by id)',
			'lag(employees.salary, $1, -7.0) OVER (ORDER BY employees.id ASC)',
			'-7.0',
		],
		[
			'coalesce(lead(salary, 1, 0.50) over (order by id), 0)',
			'COALESCE(lead(employees.salary, $1, 0.50) OVER (ORDER BY employees.id ASC), 0)',
			'0.50',
		],
		[
			'coalesce(lead(salary, 1, 0) over (order by id), 99)',
			'COALESCE(lead(employees.salary, $1, 0) OVER (ORDER BY employees.id ASC), 99)',
			0,
		],
	])('takes the default in %s as written', async (written, constant, value) => {
		const db = await orm();
		const query = db.nql([
			`employees | select ${written} as n`,
		] as unknown as TemplateStringsArray);
		expect(query.dump()).toMatchObject({
			sql: `SELECT ${constant} AS n FROM ${SCHEMA}.employees`,
			params: [1],
		});
		expect(await query.all()).toEqual([{ n: value }]);
	});

	it.each([
		[
			'coalesce(name, 0)',
			"coalesce(name, '0')",
			{
				sql: `SELECT COALESCE(employees.name, 0) AS n FROM ${SCHEMA}.employees`,
				params: [],
			},
			{
				code: '42804',
				message: 'COALESCE types text and integer cannot be matched',
			},
		],
		[
			'lag(name, 1, 0) over (order by id)',
			"lag(name, 1, '0') over (order by id)",
			{
				sql: `SELECT lag(employees.name, $1, 0) OVER (ORDER BY employees.id ASC) AS n FROM ${SCHEMA}.employees`,
				params: [1],
			},
			{
				code: '42883',
				message: 'function lag(text, unknown, integer) does not exist',
			},
		],
	])(
		'takes the digits of %s quoted beside text',
		async (bare, quoted, statement, refusal) => {
			await (await getTestPool()).query(
				`UPDATE ${SCHEMA}.employees SET name = NULL`,
			);
			const db = await orm();
			const query = (text: string) =>
				db.nql([
					`employees | select ${text} as n`,
				] as unknown as TemplateStringsArray);
			expect(query(bare).dump()).toMatchObject(statement);
			await expect(query(bare).all()).rejects.toMatchObject(refusal);
			expect(await query(quoted).all()).toEqual([{ n: '0' }]);
		},
	);

	it('types an interpolated number from the other operand', async () => {
		const db = await orm();
		const seven = 7;
		const integer = db.nql`employees | select salary / ${seven} as n`;
		expect(integer.dump()).toMatchObject({
			sql: `SELECT employees.salary / $1 AS n FROM ${SCHEMA}.employees`,
			params: [7],
		});
		expect(await integer.all()).toEqual([{ n: 14 }]);
		const factor = 1.5;
		const refused = db.nql`employees | select salary * ${factor} as n`;
		expect(refused.dump()).toMatchObject({
			sql: `SELECT employees.salary * $1 AS n FROM ${SCHEMA}.employees`,
			params: [1.5],
		});
		await expect(refused.all()).rejects.toMatchObject({
			code: '22P02',
			message: 'invalid input syntax for type integer: "1.5"',
		});
		const numeric = db.nql`employees | select salary * (0.0 + ${factor}) as n`;
		expect(numeric.dump()).toMatchObject({
			sql: `SELECT employees.salary * (0.0 + $1) AS n FROM ${SCHEMA}.employees`,
			params: [1.5],
		});
		expect(await numeric.all()).toEqual([{ n: '150.0' }]);
	});

	it('assigns and compares with a decimal in arithmetic', async () => {
		const db = await orm();
		const update = db.nql`update employees set salary = salary * 1.5 where salary > 10 * 2.5 | select salary`;
		expect(update.dump()).toMatchObject({
			sql: `UPDATE ${SCHEMA}.employees SET salary = employees.salary * 1.5 WHERE employees.salary > (10 * 2.5) RETURNING employees.salary AS salary`,
			params: [],
		});
		expect(await update.all()).toEqual([{ salary: 150 }]);
	});
});

describe('NQL number literals keep the value written (#1628)', () => {
	const T = `${SCHEMA}.readings`;
	const readings = schema({
		readings: {
			id: { type: 'integer', primaryKey: true },
			amount: 'bigint',
			price: 'decimal',
			qty: { type: 'integer', nullable: true },
			span: { type: 'string', dbType: 'int8range', nullable: true },
			meta: { type: 'json', nullable: true },
			note: { type: 'string', nullable: true },
			parentId: {
				type: 'integer',
				nullable: true,
				references: { table: 'readings', as: 'parent', reverse: 'children' },
			},
		},
	});

	async function readingsOrm() {
		const adapter = createPgAdapter(await getTestPool());
		return createOrm({ schema: readings, adapter }).withSchema(SCHEMA);
	}

	/** The stored values as PostgreSQL prints them. */
	async function stored() {
		const pool = await getTestPool();
		const result = await pool.query(
			`SELECT id, amount::text, price::text, meta::text FROM ${T} ORDER BY id`,
		);
		return result.rows;
	}

	const ROW_1 = {
		id: 1,
		amount: '9007199254740993',
		price: '0.1234567890123456789',
		meta: '{"7": "seven", "007": "padded", "code": 9007199254740993, "9007199254740993": "own", "9007199254740993.10": "scaled"}',
	};
	const ROW_2 = {
		id: 2,
		amount: '9007199254740992',
		price: '0.12345678901234568',
		meta: '{"code": 9007199254740992}',
	};
	const ROW_3 = {
		id: 3,
		amount: '-9007199254740993',
		price: '-0.1234567890123456789',
		meta: null,
	};
	const ROW_4 = {
		id: 4,
		amount: '-9007199254740992',
		price: '-0.12345678901234568',
		meta: '"9007199254740993"',
	};

	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`
			DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
			CREATE SCHEMA ${SCHEMA};
			CREATE TABLE ${T} (
				id integer PRIMARY KEY,
				amount bigint,
				price numeric,
				qty integer,
				span int8range,
				meta jsonb,
				note text,
				parent_id integer
			);
			INSERT INTO ${T} (id, amount, price, qty, span, meta) VALUES
				(1, 9007199254740993, 0.1234567890123456789, null, '[9007199254740993,9007199254740994)',
					'{"7": "seven", "007": "padded", "9007199254740993": "own", "9007199254740993.10": "scaled", "code": 9007199254740993}'),
				(2, 9007199254740992, 0.12345678901234568, 7, '[9007199254740992,9007199254740993)',
					'{"code": 9007199254740992}'),
				(3, -9007199254740993, -0.1234567890123456789, 7, null, null),
				(4, -9007199254740992, -0.12345678901234568, 7, null, '"9007199254740993"');
		`);
	});

	it.each([
		['amount = 9007199254740993', 'amount = $1', ['9007199254740993'], [1]],
		['amount = 9007199254740993.0', 'amount = $1', ['9007199254740993'], [1]],
		['amount = 009007199254740993', 'amount = $1', ['9007199254740993'], [1]],
		[
			'amount in (9007199254740993, 5)',
			'amount = ANY ($1)',
			[['9007199254740993', 5]],
			[1],
		],
		[
			'amount between 9007199254740993 and 9007199254740994',
			'amount BETWEEN $1 AND $2',
			['9007199254740993', '9007199254740994'],
			[1],
		],
		['amount > 9007199254740992', 'amount > $1', ['9007199254740992'], [1]],
		['amount > 9007199254740993', 'amount > $1', ['9007199254740993'], []],
		['amount = -9007199254740993', 'amount = $1', ['-9007199254740993'], [3]],
		[
			'price = 0.1234567890123456789',
			'price = $1',
			['0.1234567890123456789'],
			[1],
		],
		[
			'price in (0.1234567890123456789)',
			'price = ANY ($1)',
			[['0.1234567890123456789']],
			[1],
		],
		[
			'price between 0.1234567890123456789 and 0.12345678901234567899',
			'price BETWEEN $1 AND $2',
			['0.1234567890123456789', '0.12345678901234567899'],
			[1],
		],
		[
			'price > 0.1234567890123456789',
			'price > $1',
			['0.1234567890123456789'],
			[2],
		],
		[
			'price > -0.1234567890123456789',
			'price > $1',
			['-0.1234567890123456789'],
			[1, 2],
		],
	])('filters on %s', async (condition, where, params, ids) => {
		const db = await readingsOrm();
		const query = db.nql([
			`readings | where ${condition} | order by id | select id`,
		] as unknown as TemplateStringsArray);
		expect(query.dump().sql).toBe(
			`SELECT readings.id FROM ${T} WHERE readings.${where} ORDER BY readings.id ASC`,
		);
		expect(query.dump().params).toEqual(params);
		expect(await query.all()).toEqual(ids.map((id) => ({ id })));
	});

	it('binds the written number in HAVING', async () => {
		const db = await readingsOrm();
		const query = db.nql`readings | group by id | where count(*) > 9007199254740993 | select id`;
		expect(query.dump().sql).toBe(
			`SELECT readings.id FROM ${T} GROUP BY readings.id HAVING count(*) > $1`,
		);
		expect(query.dump().params).toEqual(['9007199254740993']);
		expect(await query.all()).toEqual([]);
	});

	it('finds the range that holds the number and keeps range bounds as written', async () => {
		const db = await readingsOrm();
		const contains = db.nql`readings | where span contains 9007199254740993 | select id`;
		expect(contains.dump().params).toEqual(['9007199254740993']);
		expect(await contains.all()).toEqual([{ id: 1 }]);

		const overlaps = db.nql`readings | where span overlaps [1.50,2.50) | select id`;
		expect(overlaps.dump().params).toEqual(['[1.50,2.50)']);
	});

	it('inserts, updates and deletes with the written values, neighbours untouched', async () => {
		const db = await readingsOrm();
		const insert = db.nql`insert into readings set id = 5, amount = 9007199254740995, price = 0.1234567890123456788`;
		expect(insert.dump()).toMatchObject({
			sql: `INSERT INTO ${T} (id, amount, price) VALUES ($1, $2, $3)`,
			params: [5, '9007199254740995', '0.1234567890123456788'],
		});
		await insert.run();
		expect(await stored()).toEqual([
			ROW_1,
			ROW_2,
			ROW_3,
			ROW_4,
			{
				id: 5,
				amount: '9007199254740995',
				price: '0.1234567890123456788',
				meta: null,
			},
		]);

		const update = db.nql`update readings set price = 0.9876543210987654321 where amount = 9007199254740993`;
		expect(update.dump()).toMatchObject({
			sql: `UPDATE ${T} SET price = $1 WHERE readings.amount = $2`,
			params: ['0.9876543210987654321', '9007199254740993'],
		});
		await update.run();
		expect(await stored()).toEqual([
			{ ...ROW_1, price: '0.9876543210987654321' },
			ROW_2,
			ROW_3,
			ROW_4,
			{
				id: 5,
				amount: '9007199254740995',
				price: '0.1234567890123456788',
				meta: null,
			},
		]);

		const remove = db.nql`delete from readings where amount = 9007199254740993`;
		expect(remove.dump()).toMatchObject({
			sql: `DELETE FROM ${T} WHERE readings.amount = $1`,
			params: ['9007199254740993'],
		});
		await remove.run();
		expect((await stored()).map((row) => row.id)).toEqual([2, 3, 4, 5]);
	});

	it('upserts the written value on both branches', async () => {
		const db = await readingsOrm();
		const inserted = db.nql`upsert into readings on id set id = 6, amount = 9007199254740995`;
		expect(inserted.dump().params).toEqual([
			6,
			'9007199254740995',
			6,
			'9007199254740995',
		]);
		await inserted.run();
		await db.nql`upsert into readings on id set id = 2, amount = 9007199254740997`.run();
		expect(await stored()).toEqual([
			ROW_1,
			{ ...ROW_2, amount: '9007199254740997' },
			ROW_3,
			ROW_4,
			{ id: 6, amount: '9007199254740995', price: null, meta: null },
		]);
	});

	it('stores and finds a JSON number, not the text of the same digits', async () => {
		const db = await readingsOrm();
		const update = db.nql`update readings set meta = 9007199254740993 where id = 3`;
		expect(update.dump()).toMatchObject({
			sql: `UPDATE ${T} SET meta = $1 WHERE readings.id = $2`,
			params: ['9007199254740993', 3],
		});
		await update.run();
		expect((await stored())[2]).toEqual({ ...ROW_3, meta: '9007199254740993' });
		const query = db.nql`readings | where meta @> 9007199254740993 | select id`;
		expect(query.dump().sql).toBe(
			`SELECT readings.id FROM ${T} WHERE readings.meta @> $1`,
		);
		expect(query.dump().params).toEqual(['9007199254740993']);
		expect(await query.all()).toEqual([{ id: 3 }]);
	});

	it('writes the number as a constant in filtered and assigned arithmetic', async () => {
		const db = await readingsOrm();
		const filter = db.nql`readings | where amount = id * 9007199254740993 | select id`;
		expect(filter.dump().sql).toBe(
			`SELECT readings.id FROM ${T} WHERE readings.amount = (readings.id * 9007199254740993)`,
		);
		expect(filter.dump().params).toEqual([]);
		expect(await filter.all()).toEqual([{ id: 1 }]);

		const update = db.nql`update readings set amount = id * 9007199254740993 where id = 2`;
		expect(update.dump().sql).toBe(
			`UPDATE ${T} SET amount = readings.id * 9007199254740993 WHERE readings.id = $1`,
		);
		expect(update.dump().params).toEqual([2]);
		await update.run();
		expect((await stored())[1]).toEqual({
			...ROW_2,
			amount: '18014398509481986',
		});
	});

	it('filters on and assigns a function of the number and a CASE that returns it', async () => {
		const db = await readingsOrm();
		const byFunction = db.nql`readings | where price = round(0.1234567890123456789, 19) | select id`;
		expect(byFunction.dump()).toMatchObject({
			sql: `SELECT readings.id FROM ${T} WHERE readings.price = round(0.1234567890123456789, 19)`,
			params: [],
		});
		expect(await byFunction.all()).toEqual([{ id: 1 }]);

		const byCase = db.nql`readings | where amount = case when id = 1 then 9007199254740993 else id end | select id`;
		expect(byCase.dump()).toMatchObject({
			sql: `SELECT readings.id FROM ${T} WHERE readings.amount = CASE WHEN readings.id = $1 THEN 9007199254740993 ELSE readings.id END`,
			params: [1],
		});
		expect(await byCase.all()).toEqual([{ id: 1 }]);

		const setFunction = db.nql`update readings set price = round(0.1234567890123456788, 19) where id = 3`;
		expect(setFunction.dump()).toMatchObject({
			sql: `UPDATE ${T} SET price = round(0.1234567890123456788, 19) WHERE readings.id = $1`,
			params: [3],
		});
		await setFunction.run();

		const setCase = db.nql`update readings set amount = case when id = 3 then 9007199254740995 else id end where id = 3`;
		expect(setCase.dump()).toMatchObject({
			sql: `UPDATE ${T} SET amount = CASE WHEN readings.id = $1 THEN 9007199254740995 ELSE readings.id END WHERE readings.id = $2`,
			params: [3, 3],
		});
		await setCase.run();
		expect(await stored()).toEqual([
			ROW_1,
			ROW_2,
			{ ...ROW_3, amount: '9007199254740995', price: '0.1234567890123456788' },
			ROW_4,
		]);
	});

	it('selects the number as a constant PostgreSQL types from its digits', async () => {
		const db = await readingsOrm();
		const query = db.nql`readings | where id = 1 | select 9007199254740993 as w, 0.1234567890123456789 as d, -9007199254740993 as nw, -0.1234567890123456789 as nd, 99999999999999999999 as big, -9223372036854775808 as low`;
		expect(query.dump().sql).toBe(
			`SELECT 9007199254740993 AS w, 0.1234567890123456789 AS d, -9007199254740993 AS nw, -0.1234567890123456789 AS nd, 99999999999999999999 AS big, -9223372036854775808 AS low FROM ${T} WHERE readings.id = $1`,
		);
		expect(query.dump().params).toEqual([1]);
		expect(await query.all()).toEqual([
			{
				w: 9007199254740993n,
				d: '0.1234567890123456789',
				nw: -9007199254740993n,
				nd: '-0.1234567890123456789',
				big: '99999999999999999999',
				low: -9223372036854775808n,
			},
		]);

		const union = db.nql`readings | where id = 1 | select 9007199254740993 as n | union all (readings | where id = 1 | select 9007199254740995 as n)`;
		expect(union.dump()).toMatchObject({
			sql: `SELECT 9007199254740993 AS n FROM ${T} WHERE readings.id = $1 UNION ALL SELECT 9007199254740995 AS n FROM ${T} WHERE readings.id = $2`,
			params: [1, 1],
		});
		expect(await union.all()).toEqual([
			{ n: 9007199254740993n },
			{ n: 9007199254740995n },
		]);
	});

	it('computes with the number beside an integer column', async () => {
		const db = await readingsOrm();
		const query = db.nql`readings | where id in (1, 2) | order by id | select id + 9007199254740993 as sum, id - -9007199254740993 as difference, id + 0.1234567890123456789 as decimal, coalesce(qty, 9007199254740993) as whole, coalesce(qty, 0.1234567890123456789) as fraction`;
		expect(query.dump().sql).toBe(
			`SELECT readings.id + 9007199254740993 AS sum, readings.id - -9007199254740993 AS difference, readings.id + 0.1234567890123456789 AS decimal, COALESCE(readings.qty, 9007199254740993) AS whole, COALESCE(readings.qty, 0.1234567890123456789) AS fraction FROM ${T} WHERE readings.id = ANY ($1) ORDER BY readings.id ASC`,
		);
		expect(await query.all()).toEqual([
			{
				sum: 9007199254740994n,
				difference: 9007199254740994n,
				decimal: '1.1234567890123456789',
				whole: 9007199254740993n,
				fraction: '0.1234567890123456789',
			},
			{
				sum: 9007199254740995n,
				difference: 9007199254740995n,
				decimal: '2.1234567890123456789',
				whole: 7n,
				fraction: '7',
			},
		]);
	});

	it('returns and compares the number in CASE', async () => {
		const db = await readingsOrm();
		const results = db.nql`readings | where id in (1, 2) | order by id | select case when id = 1 then 9007199254740993 else 0 end as whole, case when id = 1 then 0.1234567890123456789 else 0 end as fraction, coalesce(case when id = 1 then 9007199254740993 end, 0) as nested, coalesce(case when id = 1 then 0.1234567890123456789 end, 0) as nestedFraction`;
		expect(results.dump().sql).toBe(
			`SELECT CASE WHEN readings.id = $1 THEN 9007199254740993 ELSE 0 END AS whole, CASE WHEN readings.id = $2 THEN 0.1234567890123456789 ELSE 0 END AS fraction, COALESCE(CASE WHEN readings.id = $3 THEN 9007199254740993 END, 0) AS nested, COALESCE(CASE WHEN readings.id = $4 THEN 0.1234567890123456789 END, 0) AS "nestedFraction" FROM ${T} WHERE readings.id = ANY ($5) ORDER BY readings.id ASC`,
		);
		expect(await results.all()).toEqual([
			{
				whole: 9007199254740993n,
				fraction: '0.1234567890123456789',
				nested: 9007199254740993n,
				nestedFraction: '0.1234567890123456789',
			},
			{ whole: 0n, fraction: '0', nested: 0n, nestedFraction: '0' },
		]);

		const otherwise = db.nql`readings | where id = 2 | select case when id = 1 then 0 else 9007199254740993 end as whole, coalesce(case when id = 1 then null else 0.1234567890123456789 end, 0) as nested`;
		expect(otherwise.dump()).toMatchObject({
			sql: `SELECT CASE WHEN readings.id = $1 THEN 0 ELSE 9007199254740993 END AS whole, COALESCE(CASE WHEN readings.id = $2 THEN NULL ELSE 0.1234567890123456789 END, 0) AS nested FROM ${T} WHERE readings.id = $3`,
			params: [1, 1, 2],
		});
		expect(await otherwise.all()).toEqual([
			{ whole: 9007199254740993n, nested: '0.1234567890123456789' },
		]);

		const when = db.nql`readings | where id in (1, 2) | order by id | select case amount when 9007199254740993 then 1 else 0 end as whole, case price when 0.1234567890123456789 then 1 else 0 end as fraction`;
		expect(when.dump().params).toEqual([
			'9007199254740993',
			'0.1234567890123456789',
			[1, 2],
		]);
		expect(await when.all()).toEqual([
			{ whole: 1, fraction: 1 },
			{ whole: 0, fraction: 0 },
		]);
	});

	it('uses the number as the default of lag and lead', async () => {
		const db = await readingsOrm();
		const query = db.nql`readings | order by id | select lag(qty, 1, 9007199254740993) over (order by id) as before, lag(price, 1, -0.1234567890123456788) over (order by id) as price, coalesce(lead(qty, 1, 9007199254740993) over (order by id), 0) as after, coalesce(lead(qty, 1, 0.1234567890123456789) over (order by id), 0) as afterFraction`;
		expect(query.dump().sql).toBe(
			`SELECT lag(readings.qty, $1, 9007199254740993) OVER (ORDER BY readings.id ASC) AS before, lag(readings.price, $2, -0.1234567890123456788) OVER (ORDER BY readings.id ASC) AS price, COALESCE(lead(readings.qty, $3, 9007199254740993) OVER (ORDER BY readings.id ASC), 0) AS after, COALESCE(lead(readings.qty, $4, 0.1234567890123456789) OVER (ORDER BY readings.id ASC), 0) AS "afterFraction" FROM ${T} ORDER BY readings.id ASC`,
		);
		expect(query.dump().params).toEqual([1, 1, 1, 1]);
		const rows = await query.all();
		expect(rows[0]).toEqual({
			before: 9007199254740993n,
			price: '-0.1234567890123456788',
			after: 7n,
			afterFraction: '7',
		});
		expect(rows[3]).toEqual({
			before: 7n,
			price: '-0.1234567890123456789',
			after: 9007199254740993n,
			afterFraction: '0.1234567890123456789',
		});
	});

	it('keeps the places of the parameters around the constant', async () => {
		const db = await readingsOrm();
		const query = db.nql`readings | where id = ${1} | select coalesce(${null}, case when id = ${1} then 9007199254740993 else id end, ${5}) as n, id + ${10} as after`;
		expect(query.dump().sql).toBe(
			`SELECT COALESCE($1, CASE WHEN readings.id = $2 THEN 9007199254740993 ELSE readings.id END, $3) AS n, readings.id + $4 AS after FROM ${T} WHERE readings.id = $5`,
		);
		expect(query.dump().params).toEqual([null, 1, 5, 10, 1]);
		expect(await query.all()).toEqual([{ n: 9007199254740993n, after: 11 }]);
	});

	it('writes an exact number as a constant in lower(), which PostgreSQL refuses, and takes it quoted', async () => {
		const db = await readingsOrm();
		const whole = db.nql`readings | select lower(9007199254740993) as n`;
		expect(whole.dump()).toMatchObject({
			sql: `SELECT lower(9007199254740993) AS n FROM ${T}`,
			params: [],
		});
		await expect(whole.all()).rejects.toMatchObject({
			code: '42883',
			message: 'function lower(bigint) does not exist',
		});
		const decimal = db.nql`readings | select lower(0.1234567890123456789) as n`;
		expect(decimal.dump()).toMatchObject({
			sql: `SELECT lower(0.1234567890123456789) AS n FROM ${T}`,
			params: [],
		});
		await expect(decimal.all()).rejects.toMatchObject({
			code: '42883',
			message: 'function lower(numeric) does not exist',
		});
		expect(
			await db.nql`readings | where id = 1 | select lower('9007199254740993') as n`.all(),
		).toEqual([{ n: '9007199254740993' }]);
		const small = db.nql`readings | where id = 1 | select lower(42) as n`;
		expect(small.dump()).toMatchObject({
			sql: `SELECT lower(42) AS n FROM ${T} WHERE readings.id = $1`,
			params: [1],
		});
		await expect(small.all()).rejects.toMatchObject({
			code: '42883',
			message: 'function lower(integer) does not exist',
		});
	});

	it('names a JSON key by the text of the number and compares an extracted value with it', async () => {
		const db = await readingsOrm();
		const keys = db.nql`readings | where id = 1 | select meta->>007 as small, meta->>9007199254740993 as big`;
		expect(keys.dump()).toMatchObject({
			sql: `SELECT readings.meta ->> $1 AS small, readings.meta ->> $2 AS big FROM ${T} WHERE readings.id = $3`,
			params: ['7', '9007199254740993', 1],
		});
		expect(await keys.all()).toEqual([{ small: 'seven', big: 'own' }]);

		const json = db.nql`readings | where id = 1 | select meta->9007199254740993 as n`;
		expect(json.dump()).toMatchObject({
			sql: `SELECT readings.meta -> $1 AS n FROM ${T} WHERE readings.id = $2`,
			params: ['9007199254740993', 1],
		});
		expect(await json.all()).toEqual([{ n: 'own' }]);

		// A written scale is part of the text, so these are two keys.
		const scaled = db.nql`readings | where id = 1 | select meta->>9007199254740993.10 as long, meta->>9007199254740993.1 as short`;
		expect(scaled.dump().params).toEqual([
			'9007199254740993.10',
			'9007199254740993.1',
			1,
		]);
		expect(await scaled.all()).toEqual([{ long: 'scaled', short: null }]);

		const value = db.nql`readings | where meta->>'code' = 9007199254740993 | select id`;
		expect(value.dump().sql).toBe(
			`SELECT readings.id FROM ${T} WHERE (readings.meta ->> $1) = $2`,
		);
		expect(value.dump().params).toEqual(['code', '9007199254740993']);
		expect(await value.all()).toEqual([{ id: 1 }]);

		const called = db.nql`readings | where json_extract_text(meta, 'code') = 9007199254740993 | select id`;
		expect(called.dump()).toMatchObject({
			sql: `SELECT readings.id FROM ${T} WHERE (readings.meta ->> $1) = $2`,
			params: ['code', '9007199254740993'],
		});
		expect(await called.all()).toEqual([{ id: 1 }]);
	});

	it.each([
		['5', '5', 5],
		['10.5', '10.5', 10.5],
		['0.1', '0.1', 0.1],
		['0.0000001', '0.0000001', 0.0000001],
		['1.50', '1.50', 1.5],
		['007', '7', 7],
	])(
		'binds %s as a JavaScript number and writes its digits in an expression',
		async (written, constant, value) => {
			const db = await readingsOrm();
			const query = db.nql([
				`readings | where price = ${written} | select ${written} as n, price * ${written} as m`,
			] as unknown as TemplateStringsArray);
			expect(query.dump().sql).toBe(
				`SELECT ${constant} AS n, readings.price * ${constant} AS m FROM ${T} WHERE readings.price = $1`,
			);
			expect(query.dump().params).toEqual([value]);
		},
	);

	// The second object holds no valid number: it is data all the same.
	it.each([{ exactNumber: '9007199254740993' }, { exactNumber: '1.' }])(
		'keeps the object $exactNumber the caller interpolates a bound value',
		async (document) => {
			const db = await readingsOrm();
			const filter = db.nql`readings | where meta @> ${document} | select id`;
			expect(filter.dump().sql).toBe(
				`SELECT readings.id FROM ${T} WHERE readings.meta @> $1`,
			);
			expect(filter.dump().params).toEqual([document]);
			expect(await filter.all()).toEqual([]);
			const direct = db.nql`readings | select coalesce(${document}, ${null}) as n`;
			expect(direct.dump()).toMatchObject({
				sql: `SELECT COALESCE($1, $2) AS n FROM ${T}`,
				params: [document, null],
			});
			const argument = db.nql`readings | select coalesce(${{ kind: 'literal', value: document }}, ${null}) as n`;
			expect(argument.dump().sql).toBe(
				`SELECT COALESCE($1, $2) AS n FROM ${T}`,
			);
			expect(argument.dump().params).toEqual([
				{ kind: 'literal', value: document },
				null,
			]);
		},
	);

	it.each([
		'readings | limit 1.9',
		'readings | offset 1.9',
		'readings | select id, children.id | limit children 1.9',
		'insert into readings from readings limit 1.9',
		'upsert into readings on id from readings limit 1.9',
		'readings | select id[1.9]',
	])('refuses the count in %s', async (text) => {
		const db = await readingsOrm();
		expect(() =>
			db.nql([text] as unknown as TemplateStringsArray).dump(),
		).toThrow(/must be a whole number from 0 to 9007199254740991, got 1\.9/);
		expect(await stored()).toEqual([ROW_1, ROW_2, ROW_3, ROW_4]);
	});

	it('refuses an offset of lag and lead that is not a safe whole number', async () => {
		const db = await readingsOrm();
		for (const call of [
			'lag(id, 1.00000000000000001)',
			'lead(id, 1.00000000000000001)',
			'lag(id, 9007199254740993)',
			'lead(id, -1)',
		]) {
			expect(() =>
				db
					.nql([
						`readings | select ${call} over (order by id) as n`,
					] as unknown as TemplateStringsArray)
					.dump(),
			).toThrow(/lag\/lead offset must resolve to a non-negative safe integer/);
		}
		// An offset of 0 reads the current row.
		expect(
			db.nql`readings | select lag(id, 0) over (order by id) as n`.dump(),
		).toMatchObject({
			sql: `SELECT lag(readings.id, $1) OVER (ORDER BY readings.id ASC) AS n FROM ${T}`,
			params: [0],
		});
		expect(db.nql`readings | limit 1.0 | select id`.dump().sql).toBe(
			`SELECT readings.id FROM ${T} LIMIT 1`,
		);
	});
});

describe('a column compared with or assigned from a column of its row (#1844)', () => {
	const S = SCHEMA;
	const columns = schema({
		departments: {
			id: { type: 'integer', primaryKey: true },
			budget: 'integer',
		},
		employees: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			nickname: 'text',
			salary: 'integer',
			bonus: 'integer',
			data: 'jsonb',
			department_id: ref('departments', { as: 'department', inverse: 'staff' }),
		},
	});
	const program = async (text: string) =>
		createOrm({
			schema: columns,
			adapter: createPgAdapter(await getTestPool()),
		})
			.withSchema(S)
			.nql<{ id: number }>([text] as unknown as TemplateStringsArray);

	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`
			DROP SCHEMA IF EXISTS ${S} CASCADE;
			CREATE SCHEMA ${S};
			CREATE TABLE ${S}.departments (id integer PRIMARY KEY, budget integer);
			CREATE TABLE ${S}.employees (
				id integer PRIMARY KEY, name text, nickname text, salary integer,
				bonus integer, data jsonb,
				department_id integer REFERENCES ${S}.departments
			);
			INSERT INTO ${S}.departments VALUES (1, 20), (2, 5);
			INSERT INTO ${S}.employees VALUES
				(1, 'ann', 'ann', 10, 7, '{"nick": "ann"}', 1),
				(2, 'bob', 'nickname', 7, 9, '{"nick": "rob"}', 1),
				(3, 'cy', NULL, 8, 8, '{}', 2),
				(4, 'nickname', 'dee', 9, NULL, '{}', 2);
		`);
	});

	it.each([
		['salary > bonus', 'employees.salary > employees.bonus', [], [1]],
		['salary > employees.bonus', 'employees.salary > employees.bonus', [], [1]],
		['salary > "bonus"', 'employees.salary > employees.bonus', [], [1]],
		['name = nickname', 'employees.name = employees.nickname', [], [1]],
		["name = 'nickname'", 'employees.name = $1', ['nickname'], [4]],
		['salary in (bonus)', 'employees.salary = employees.bonus', [], [3]],
		[
			'department_id in (bonus, id)',
			'employees.department_id = employees.bonus OR employees.department_id = employees.id',
			[],
			[1],
		],
		["name like 'nickname'", 'employees.name LIKE $1', ['nickname'], [4]],
		["data ? 'nick'", 'employees.data ? $1', ['nick'], [1, 2]],
		["json_exists(data, 'nick')", 'employees.data ? $1', ['nick'], [1, 2]],
		[
			"json_extract_text(data, 'nick') = 'ann'",
			'(employees.data ->> $1) = $2',
			['nick', 'ann'],
			[1],
		],
		[
			'salary in (bonus, 7)',
			'employees.salary = ANY ($1) OR employees.salary = employees.bonus',
			[[7]],
			[2, 3],
		],
		[
			'salary not in (bonus, 7)',
			'NOT (employees.salary = ANY ($1) OR employees.salary = employees.bonus)',
			[[7]],
			[1],
		],
		[
			"data->>'nick' = name",
			'(employees.data ->> $1) = employees.name',
			['nick'],
			[1],
		],
		[
			"json_extract_text(data, 'nick') = name",
			'(employees.data ->> $1) = employees.name',
			['nick'],
			[1],
		],
		[
			'department.budget < salary',
			`EXISTS (SELECT 1 FROM ${S}.departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.budget < employees.salary)`,
			[],
			[3, 4],
		],
	])('reads the column in %s', async (where, sql, params, ids) => {
		const query = await program(
			`employees | where ${where} | select id | order by id`,
		);
		expect(query.dump()).toMatchObject({
			sql: `SELECT employees.id FROM ${S}.employees WHERE ${sql} ORDER BY employees.id ASC`,
			params,
		});
		expect((await query.all()).map(({ id }) => id)).toEqual(ids);
	});

	it('reads the column of the related row in a quantifier, and of the row around it', async () => {
		const staff = (condition: string) =>
			program(`departments | where some(staff, ${condition}) | select id`);
		expect(await (await staff('salary > bonus')).all()).toEqual([{ id: 1 }]);
		expect(await (await staff('salary > departments.budget')).all()).toEqual([
			{ id: 2 },
		]);
	});

	it('reads the column of a named query', async () => {
		const query = await program(
			`employees | select id, salary as pay, bonus | bind paid
paid | where pay > bonus | select id`,
		);
		expect(await query.all()).toEqual([{ id: 1 }]);
	});

	it('reads the column in a condition of a case', async () => {
		const query = await program(
			'employees | select id, case when salary > bonus then 1 when salary in (bonus) then 2 else 3 end as x | order by id',
		);
		expect(await query.all()).toEqual([
			{ id: 1, x: 1 },
			{ id: 2, x: 3 },
			{ id: 3, x: 2 },
			{ id: 4, x: 3 },
		]);
	});

	it('assigns a column to another in an update', async () => {
		const query = await program(
			'update employees set salary = bonus where id = 2 | select id, salary',
		);
		expect(query.dump()).toMatchObject({
			sql: `UPDATE ${S}.employees SET salary = employees.bonus WHERE employees.id = $1 RETURNING employees.id AS id, employees.salary AS salary`,
			params: [2],
		});
		expect(await query.all()).toEqual([{ id: 2, salary: 9 }]);
	});

	it.each([
		['employees | where id in (bonus) | select id', [{ id: 1 }]],
		[
			'employees | where id not in (bonus) | select id | order by id',
			[{ id: 2 }, { id: 3 }, { id: 4 }],
		],
		['departments | where some(staff, id in (bonus)) | select id', [{ id: 1 }]],
		[
			'departments | where some(staff, id in (bonus | select id)) | select id',
			[{ id: 1 }],
		],
		// The left column is the outer row's: employee 1 works in department 1.
		[
			'departments | where every(staff, departments.id in (bonus)) | select id',
			[{ id: 1 }],
		],
		[
			'departments | where id in (employees | where id in (bonus) | select department_id) | select id',
			[{ id: 1 }],
		],
		[
			'employees | group by department_id | select department_id, count() as n | where department_id in (bonus)',
			[{ department_id: 1, n: 2n }],
		],
		[
			'with a as (employees | where id not in (bonus) and id < 4 | select id), b as (employees | where id in (a) and id > 2 | select id as key) employees | where id in (b) or id in (bonus) | select id | order by id',
			[{ id: 1 }, { id: 3 }],
		],
		[
			'employees | where id < 3 | select id, case when id in (bonus) then 1 end as x | order by id',
			[
				{ id: 1, x: 1 },
				{ id: 2, x: null },
			],
		],
		[
			'employees | select id | bind ids\nids | where id in (bonus) | select id',
			[{ id: 1 }],
		],
		[
			'update employees set salary = case when id in (bonus) then 0 else 1 end where id = 1 | select id, salary',
			[{ id: 1, salary: 0 }],
		],
		// Anywhere else, the word is a column, and in single quotes it is a text.
		['employees | where salary > bonus | select id', [{ id: 1 }]],
		[
			'employees | where salary in (bonus, 7) | select id | order by id',
			[{ id: 2 }, { id: 3 }],
		],
		["employees | where name in ('bonus') | select id", []],
	])(
		'finds the named query and the column of one name: %s',
		async (text, rows) => {
			const query = await program(
				`employees | where salary > 9 | select id | bind bonus\n${text}`,
			);
			expect(await query.all()).toEqual(rows);
		},
	);

	it('reads in a list the query that a with clause names', async () => {
		const query = await program(
			'with bonus as (employees | where salary > 9 | select id) employees | where id in (bonus) | select id',
		);
		expect(await query.all()).toEqual([{ id: 1 }]);
	});

	it('reads a name as a column in a quantifier with an alias', async () => {
		const query = await program(
			`employees | where salary > 9 | select id | bind budget
departments | where some(staff as s, s.id in (budget)) | select id`,
		);
		expect(query.dump().sql).toBe(
			`WITH budget AS (SELECT employees.id FROM ${S}.employees WHERE employees.salary > $1) SELECT departments.id FROM ${S}.departments WHERE EXISTS (SELECT 1 FROM ${S}.employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND employees_exists_0.id = departments.budget)`,
		);
		expect(await query.all()).toEqual([]);
	});

	it('reads in a subquery a column of the row an alias names', async () => {
		const query = await program(
			'departments | where some(staff as s, s.id in (departments | where budget > s.bonus | select id)) | select id',
		);
		// Without the correlation, employee 3 would also keep department 2.
		const pool = await getTestPool();
		await pool.query(`INSERT INTO ${S}.departments VALUES (3, 1)`);
		expect(await query.all()).toEqual([{ id: 1 }]);
	});

	// In these positions the word was sent as a text, without an error.
	it.each([
		[
			'employees | where name like name | select id',
			'LIKE pattern',
			" For the text, write 'name'.",
		],
		[
			'employees | where name like nickname | select id',
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'employees | where name like "nickname" | select id',
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'employees | where not name like nickname | select id',
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'departments | where some(staff, name like name) | select id',
			'LIKE pattern',
			" For the text, write 'name'.",
		],
		[
			'departments | where some(staff as s, s.name like nickname) | select id',
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'departments | where some(staff as s, s.name like s.nickname) | select id',
			'LIKE pattern',
			'',
		],
		[
			"employees | where data->>'nick' like nickname | select id",
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			"employees | where json_extract_text(data, 'nick') like nickname | select id",
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'employees | select case when name like nickname then 1 else 0 end as x',
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'update employees set salary = 0 where name like nickname',
			'LIKE pattern',
			" For the text, write 'nickname'.",
		],
		[
			'delete from employees where data ? nick',
			'? operator key',
			" For the text, write 'nick'.",
		],
		[
			'employees | where data ? nick | select id',
			'? operator key',
			" For the text, write 'nick'.",
		],
		[
			'employees | where data ? "nick" | select id',
			'? operator key',
			" For the text, write 'nick'.",
		],
		[
			'departments | where some(staff, data ? nick) | select id',
			'? operator key',
			" For the text, write 'nick'.",
		],
		[
			'employees | where json_exists(data, nick) | select id',
			'json_exists() key',
			" For the text, write 'nick'.",
		],
		[
			"employees | where json_extract(data, nick) = 'ann' | select id",
			'json_extract() path argument',
			" For the text, write 'nick'.",
		],
		[
			"employees | where json_extract_text(data, nick) = 'ann' | select id",
			'json_extract_text() path argument',
			" For the text, write 'nick'.",
		],
		[
			'employees | select json_extract(data, nick) as x',
			'json_extract() path argument',
			" For the text, write 'nick'.",
		],
		[
			'employees | select json_extract_text(data, nick) as x',
			'json_extract_text() path argument',
			" For the text, write 'nick'.",
		],
		[
			'employees | select json_path(data, nick) as x',
			'json_path() path argument',
			" For the text, write 'nick'.",
		],
		[
			'employees | select json_path_text(data, nick) as x',
			'json_path_text() path argument',
			" For the text, write 'nick'.",
		],
	])('refuses a name where a text goes: %s', async (text, position, advice) => {
		const query = await program(text);
		await expect(async () => query.all()).rejects.toThrow(
			new Error(
				`NQL compilation failed: ${position} must be a string literal or a named parameter, and a word without single quotes is a name.${advice}`,
			),
		);
		const pool = await getTestPool();
		const { rows } = await pool.query(
			`SELECT id, salary FROM ${S}.employees ORDER BY id`,
		);
		expect(rows).toEqual([
			{ id: 1, salary: 10 },
			{ id: 2, salary: 7 },
			{ id: 3, salary: 8 },
			{ id: 4, salary: 9 },
		]);
	});

	it('reads the column in a simple case and in a condition on groups', async () => {
		const simple = await program(
			'employees | where id > 2 | select id, case salary when bonus then 1 else 2 end as x | order by id',
		);
		expect(await simple.all()).toEqual([
			{ id: 3, x: 1 },
			{ id: 4, x: 2 },
		]);
		const groups = await program(
			'employees | group by department_id | select department_id, count() as n | where count() > department_id',
		);
		expect(await groups.all()).toEqual([{ department_id: 1, n: 2n }]);
	});

	it.each([
		[
			'insert into employees set id = 5, salary = bonus',
			"Invalid insert: values() cannot read column 'bonus'; an INSERT row has no columns in scope. Use a value, param(), literal() or an uncorrelated subquery",
		],
		[
			`update employees set salary = 9 where id = 1 | bind raised
employees | where id in (raised) | select id`,
			"NQL compilation failed: statement 1 of 2 binds 'raised' but returns no rows. Add '| select <columns>' before '| bind raised'.",
		],
		[
			'upsert into employees on id set id = 1, salary = bonus',
			"Invalid upsert: values() cannot read column 'bonus'; an INSERT row has no columns in scope. Use a value, param(), literal() or an uncorrelated subquery",
		],
		[
			'with a as (employees | where id in (later) | select id), later as (employees | select id) a | select id',
			"NQL compilation failed: Column 'later' does not exist on table 'employees'. Available columns: id, name, nickname, salary, bonus, data, department_id",
		],
		[
			'departments | where some(staff as s, s.id in (departments | where id = s.budget | select id)) | select id',
			"NQL compilation failed: Column 'budget' does not exist on table 'employees'. Available columns: id, name, nickname, salary, bonus, data, department_id",
		],
		[
			`employees | select salary | bind pay | union (employees | select salary)
employees | select id`,
			"NQL compilation failed: statement 1 of 2 binds 'pay' to a set operation, which later statements cannot read.",
		],
		[
			`employees | select id | bind ids
ids | where id > bonus | select id`,
			"NQL compilation failed: Column 'bonus' is not projected by NQL binding 'ids'. Available columns: id",
		],
		[
			'employees | where data <@ data | select id',
			"NQL compilation failed: Column 'data' cannot be the value of '<@', which is bound as data. Use a literal or a named parameter.",
		],
		[
			'employees | where json_contained_by(data, data) | select id',
			"NQL compilation failed: Column 'data' cannot be the value of json_contained_by(), which is bound as data. Use a literal or a named parameter.",
		],
		[
			'employees | select id, lead(salary, 1, bonus) over (order by id) as x',
			"NQL compilation failed: The column 'bonus' cannot be used as a value here: this position binds its value as data. Use a literal or a named parameter.",
		],
		[
			'employees | where data @> data | select id',
			"NQL compilation failed: Column 'data' cannot be the value of '@>', which is bound as data. Use a literal or a named parameter.",
		],
		[
			'employees | where json_contains(data, data) | select id',
			"NQL compilation failed: Column 'data' cannot be the value of json_contains(), which is bound as data. Use a literal or a named parameter.",
		],
		[
			'employees | select id, lag(salary, 1, bonus) over (order by id) as x',
			"NQL compilation failed: The column 'bonus' cannot be used as a value here: this position binds its value as data. Use a literal or a named parameter.",
		],
		[
			'employees | where salary > wage | select id',
			"NQL compilation failed: Column 'wage' does not exist on table 'employees'. Available columns: id, name, nickname, salary, bonus, data, department_id",
		],
		[
			'employees | group by lower(name) | select count(*) as n',
			"NQL compilation failed: group by takes a column, and 'lower(name)' is a function call. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			"employees | group by data->>'nick' | select count(*) as n",
			"NQL compilation failed: group by takes a column, and this is a JSON access expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | group by case when id = 1 then 1 else 0 end | select count(*) as n',
			"NQL compilation failed: group by takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id, rank() over (order by salary + bonus) as r',
			"NQL compilation failed: order by of a window takes a column, and 'salary + bonus' is an arithmetic expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id, sum(salary) over (partition by lower(name)) as r',
			"NQL compilation failed: partition by of a window takes a column, and 'lower(name)' is a function call. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select count(distinct salary * 2) as n',
			"NQL compilation failed: count(distinct ...) takes a column, and 'salary * 2' is an arithmetic expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id | order by coalesce(bonus, 0) desc, lower(name)',
			"NQL compilation failed: order by takes a column, and 'coalesce(bonus, 0)' is a function call. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			"employees | select id | order by data->>'nick' desc",
			"NQL compilation failed: order by takes a column, and this is a JSON access expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id | order by case when salary > bonus then 0 else 1 end',
			"NQL compilation failed: order by takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id | order by id + 9007199254740993',
			"NQL compilation failed: order by takes a column, and 'id + 9007199254740993' is an arithmetic expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id | order by rank() over (order by id)',
			"NQL compilation failed: order by takes a column, and this is a window expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			"employees | select count(distinct data->>'nick') as n",
			"NQL compilation failed: count(distinct ...) takes a column, and this is a JSON access expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id, sum(case when id = 1 then 1 else 0 end) over (order by id) as r',
			"NQL compilation failed: The argument of sum() over (...) takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			"employees | select id, rank() over (partition by data->>'nick' order by id) as r",
			"NQL compilation failed: partition by of a window takes a column, and this is a JSON access expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id, rank() over (order by case when id = 1 then 1 else 0 end) as r',
			"NQL compilation failed: order by of a window takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select id | order by -salary',
			"NQL compilation failed: order by takes a column, and '- salary' is a unary expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			`employees | select id | bind b
b | select id | order by case when id in (b) then 1 else 0 end`,
			"NQL compilation failed: order by takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			`employees | select id | bind b
b | group by case when id in (b) then 1 else 0 end | select count(*) as n`,
			"NQL compilation failed: group by takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			"employees | order by json_extract_text(data, 'nick') | select id",
			"NQL compilation failed: order by takes a column, and 'json_extract_text(data, 'nick')' is a function call. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			`employees | select id | bind b
employees | select id | order by case when wage in (b) then 1 else 0 end`,
			"NQL compilation failed: order by takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			`employees | select id | bind b
employees | group by case when wage in (b) then 1 else 0 end | select count(*) as n`,
			"NQL compilation failed: group by takes a column, and this is a CASE expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'employees | select sum(wage * 2) as n',
			"NQL compilation failed: Column 'wage' does not exist on table 'employees'. Available columns: id, name, nickname, salary, bonus, data, department_id",
		],
	])('refuses %s with its message', async (text, message) => {
		const query = program(text).then((written) => written.dump());
		await expect(query).rejects.toThrow(expect.objectContaining({ message }));
	});

	// #2009, #1109: an expression inside an aggregate and in order by.
	const scoped = async () =>
		createOrm({
			schema: columns,
			adapter: createPgAdapter(await getTestPool()),
		}).withSchema(S);

	it('aggregates an expression (#2009)', async () => {
		const db = await scoped();
		const query = db.nql`employees | select sum(salary * ${2}) as s, sum(coalesce(bonus, 0)) as b, sum(case when bonus > 7 then 1 else 0 end) as c`;
		expect(query.dump().sql).toBe(
			'SELECT sum(employees.salary * $1) AS s, sum(COALESCE(employees.bonus, 0)) AS b, sum(CASE WHEN employees.bonus > $2 THEN 1 ELSE 0 END) AS c FROM nql_value_expressions_e2e.employees',
		);
		expect(query.dump().params).toEqual([2, 7]);
		expect(await query.all()).toEqual([{ s: 68n, b: 24n, c: 2n }]);
	});

	it('refuses a group by expression that holds an interpolated value (#2009)', async () => {
		const db = await scoped();
		expect(() =>
			db.nql`employees | select id | order by coalesce(bonus, ${10})`.dump(),
		).toThrow(
			expect.objectContaining({
				message:
					"NQL compilation failed: order by takes a column, and this is a function call. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'. If an interpolation was intended as NQL structure, wrap a trusted fragment with nqlRaw().",
			}),
		);
		expect(() =>
			db.nql`employees | group by id + ${1} | select count(*) as n`.dump(),
		).toThrow(
			expect.objectContaining({
				message:
					"NQL compilation failed: group by takes a column, and this is an arithmetic expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'. If an interpolation was intended as NQL structure, wrap a trusted fragment with nqlRaw().",
			}),
		);
	});

	it('compares with coalesce in a condition (#1109)', async () => {
		const query = await program(
			'employees | where salary > coalesce(bonus, 8) | select id | order by id',
		);
		expect(query.dump().sql).toBe(
			'SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.salary > COALESCE(employees.bonus, 8) ORDER BY employees.id ASC',
		);
		expect(await query.all()).toEqual([{ id: 1 }, { id: 4 }]);
	});

	it('calls coalesce through fn() (#1109)', async () => {
		const query = (await scoped())
			.select('employees')
			.columns([fn('coalesce', exprRef('bonus'), literal(0)).as('b')])
			.orderBy('id', 'asc');
		expect(query.dump().sql).toBe(
			'SELECT COALESCE(bonus, 0) AS b FROM nql_value_expressions_e2e.employees ORDER BY employees.id ASC',
		);
		expect(await query.all()).toEqual([{ b: 7 }, { b: 9 }, { b: 8 }, { b: 0 }]);
	});

	it.each([
		[
			fn('Coalesce', exprRef('bonus'), literal(0)),
			'SELECT "Coalesce"(bonus, 0) AS b FROM nql_value_expressions_e2e.employees',
		],
		[
			fn('s.coalesce', exprRef('bonus'), literal(0)),
			'SELECT s."coalesce"(bonus, 0) AS b FROM nql_value_expressions_e2e.employees',
		],
		[
			fn('coalesce', namedArg('value', exprRef('bonus'))),
			'SELECT "coalesce"(value => bonus) AS b FROM nql_value_expressions_e2e.employees',
		],
		[
			fn('coalesce'),
			'SELECT "coalesce"() AS b FROM nql_value_expressions_e2e.employees',
		],
		[
			fn('coalesce', star()),
			'SELECT "coalesce"(*) AS b FROM nql_value_expressions_e2e.employees',
		],
		[
			fn('coalesce', exprRef('bonus'), namedArg('fallback', literal(0))),
			'SELECT "coalesce"(bonus, fallback => 0) AS b FROM nql_value_expressions_e2e.employees',
		],
	])(
		'keeps a function call that is not the coalesce of SQL (#1109)',
		async (call, sql) => {
			const query = (await scoped())
				.select('employees')
				.columns([call.as('b')]);
			expect(query.dump().sql).toBe(sql);
		},
	);
});
