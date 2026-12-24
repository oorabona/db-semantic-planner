/**
 * NQL value positions on real PostgreSQL (#1815): an arithmetic expression,
 * a function call, a unary minus or a CASE written where NQL expects a value
 * is compiled into the statement, or refused before anything is sent. It is
 * never bound as data.
 */

import { createOrm, schema } from '@dbsp/core';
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

	afterAll(async () => {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		await closeTestDb();
	});

	it('sends arithmetic assigned to a jsonb column as SQL, so PostgreSQL refuses it and the row stays intact', async () => {
		const db = await orm();
		const program = db.nql`update employees set meta = level + 1 where id = 1 | select id, meta`;
		const dump = program.dump();
		expect(dump.sql).toBe(
			'UPDATE nql_value_expressions_e2e.employees SET meta = employees.level + $1 WHERE employees.id = $2 RETURNING employees.id AS id, employees.meta AS meta',
		);
		expect(dump.params).toEqual([1, 1]);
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
			'UPDATE nql_value_expressions_e2e.employees SET salary = employees.salary - $1,name = upper(employees.name),level = $2 * employees.level WHERE employees.id = $3 RETURNING employees.id AS id, employees.name AS name, employees.level AS level, employees.salary AS salary',
		);
		expect(dump.params).toEqual([5, -1, 2]);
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
			"INSERT INTO nql_value_expressions_e2e.employees (id, name, level, salary) VALUES ($1, upper('ann'), $2, $3) ON CONFLICT (id) DO UPDATE SET id = $4, name = upper('ann'), level = $5, salary = $6 WHERE employees.salary > (employees.level + $7) RETURNING employees.id AS id, employees.name AS name, employees.salary AS salary",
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
			'SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.salary > (employees.level + $1)',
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
			'SELECT employees.id FROM nql_value_expressions_e2e.employees WHERE employees.salary > (($1 * employees.level) + $2) ORDER BY employees.id ASC',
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
			'SELECT employees.level FROM nql_value_expressions_e2e.employees GROUP BY employees.level HAVING count(*) > (employees.level - $1)',
		);
		expect(await grouped.all()).toEqual([{ level: 5 }]);

		const tagged = db.nql`employees | where json_extract_text(meta, 'tag') = upper(name) | select id`;
		expect(await tagged.all()).toEqual([{ id: 1 }]);
	});

	it('leaves the row alone when the upsert condition is false', async () => {
		const db = await orm();
		const upsert = db.nql`upsert into employees on id set id = 2, name = 'z', level = 1, salary = 1 where salary > level + 195 | select id`;
		expect(upsert.dump().params).toEqual([2, 'z', 1, 1, 2, 'z', 1, 1, 195]);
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
			"SELECT employees.id, CASE WHEN employees.salary > (employees.level + $1) THEN 'high' ELSE 'low' END AS band FROM nql_value_expressions_e2e.employees ORDER BY employees.id ASC",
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
			"UPDATE nql_value_expressions_e2e.employees SET name = CASE WHEN employees.salary > (employees.level + $1) THEN 'high' ELSE 'low' END WHERE employees.id = $2 RETURNING employees.id AS id, employees.name AS name",
		);
		expect(await update.all()).toEqual([{ id: 2, name: 'high' }]);

		const simple = db.nql`employees | select id, case salary when level + 95 then 'match' else 'no' end as m | order by id`;
		expect(await simple.all()).toEqual([
			{ id: 1, m: 'match' },
			{ id: 2, m: 'no' },
		]);
		expect(await rows()).toEqual([SEED[0], { ...SEED[1], name: 'high' }]);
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
