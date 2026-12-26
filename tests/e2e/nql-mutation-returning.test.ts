/**
 * The select that ends an NQL mutation on real PostgreSQL (#1823): it returns
 * columns of the written rows. Any other item is refused before the write is
 * sent; a read of the bound rows computes the expressions these tests use.
 */

import { createOrm, schema } from '@dbsp/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

const SCHEMA = 'nql_mutation_returning_e2e';

const definition = schema({
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		level: 'integer',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		employeeId: { type: 'integer', references: 'employees.id' },
		title: 'text',
	},
});

const SEED = [
	{ id: 1, name: 'ann', level: 5 },
	{ id: 2, name: 'bob', level: 7 },
];

async function rows() {
	const pool = await getTestPool();
	const result = await pool.query(
		`SELECT id, name, level FROM ${SCHEMA}.employees ORDER BY id`,
	);
	return result.rows;
}

/** An ORM whose pool records every query and connection it is asked for. */
async function watchedOrm() {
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
	const db = createOrm({
		schema: definition,
		adapter: createPgAdapter(watched),
	}).withSchema(SCHEMA);
	return { db, sent };
}

function expressionRefusal(named: string): string {
	return `The select after a mutation can only return columns, and ${named} is an expression. Return the columns it reads (any one column if it reads none), bind the rows with '| bind <name>' and read them in a following '<name> | select ...'.`;
}

describe('the select that ends an NQL mutation (#1823)', () => {
	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`
			DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
			CREATE SCHEMA ${SCHEMA};
			CREATE TABLE ${SCHEMA}.employees (
				id integer PRIMARY KEY,
				name text,
				level integer
			);
			CREATE TABLE ${SCHEMA}.posts (
				id integer PRIMARY KEY,
				employee_id integer REFERENCES ${SCHEMA}.employees (id),
				title text
			);
			INSERT INTO ${SCHEMA}.employees VALUES (1, 'ann', 5), (2, 'bob', 7);
		`);
	});

	afterAll(async () => {
		try {
			const pool = await getTestPool();
			await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		} finally {
			await closeTestDb();
		}
	});

	const refused: ReadonlyArray<readonly [string, string]> = [
		[
			"update employees set name = 'B' where id = 1 | select id, upper(name) as n",
			expressionRefusal("'n'"),
		],
		[
			'update employees set level = level + 1 where id = 1 | select level * 2',
			expressionRefusal('item 1'),
		],
		[
			"insert into employees set id = 3, name = 'cy', level = 1 | select id, 'new' as tag",
			expressionRefusal("'tag'"),
		],
		[
			"upsert into employees on id set id = 1, name = 'x', level = 1 | select count(*) as c",
			expressionRefusal("'c'"),
		],
		[
			`update employees set name = 'B' where id = 1 | select upper(name) as "display, name"`,
			expressionRefusal("'display, name'"),
		],
		[
			"update employees set name = 'B' where id = 1 | select id, posts.*",
			"The select after a mutation can only return columns of the written table, not 'posts.*'. Read the relation in a separate query, before the mutation if the mutation deletes its rows.",
		],
		[
			`update employees set name = 'B' where id = 1 | select id | bind first
update employees set level = 9 where id = 2 | select upper(name) as n`,
			expressionRefusal("'n'"),
		],
		[
			"update employees set name = 'b' where id = 1 | select posts.id",
			"The select after a mutation can only return columns of the written table, not 'posts.id'. Write the bare column name, or read the other table or the relation in a separate query.",
		],
		[
			"update employees set name = 'b' where id = 1 | select posts.id as n",
			"The select after a mutation can only return columns of the written table, not 'posts.id'. Write the bare column name, or read the other table or the relation in a separate query.",
		],
		[
			"update employees set name = 'b' where id = 1 | select employees.posts.id",
			"The select after a mutation can only return columns of the written table, not 'employees.posts.id'. Write the bare column name, or read the other table or the relation in a separate query.",
		],
		[
			'update employees set name = \'b\' where id = 1 | select employees."*"',
			"The table 'employees' has no column '*'. Write 'select *' to return every column of the written rows.",
		],
		[
			"update employees set name = 'b' where id = 1 | select name[2]",
			"The select after a mutation can only return columns of the written table, not 'name[2]'. Write the bare column name, or read the other table or the relation in a separate query.",
		],
		[
			"update employees set name = 'b' where id = 1 | select employees[2].name",
			"The select after a mutation can only return columns of the written table, not 'employees[2].name'. Write the bare column name, or read the other table or the relation in a separate query.",
		],
		[
			'update employees set name = \'b\' where id = 1 | select "employees.name" as n',
			"Column 'employees.name' does not exist on table 'employees'. Available columns: id, name, level",
		],
		[
			'update employees set level = 1 where id > 0 | select distinct level',
			"The select after a mutation cannot be distinct: it returns every written row. Bind its rows with '| bind <name>' and read them in a following '<name> | select distinct ...'.",
		],
	];

	it.each(refused)(
		'refuses %s before the write is sent',
		async (text, message) => {
			const { db, sent } = await watchedOrm();
			const program = () => db.nql([text] as unknown as TemplateStringsArray);
			const refusal = new Error(`NQL compilation failed: ${message}`);
			expect(() => program().dump()).toThrow(refusal);
			await expect(program().all()).rejects.toThrow(refusal);
			expect(sent).toEqual([]);
			expect(await rows()).toEqual(SEED);
		},
	);

	it('replaces an earlier select with a later one, as a read does', async () => {
		const { db } = await watchedOrm();
		const read = db.nql`employees | where id = 1 | select id | select name`;
		expect(await read.all()).toEqual([{ name: 'ann' }]);
		const write = db.nql`update employees set level = 9 where id = 1 | select id | select name`;
		expect(write.dump().sql).toBe(
			'UPDATE nql_mutation_returning_e2e.employees SET level = $1 WHERE employees.id = $2 RETURNING employees.name AS name',
		);
		expect(await write.all()).toEqual([{ name: 'ann' }]);
		expect(await rows()).toEqual([{ ...SEED[0], level: 9 }, SEED[1]]);
	});

	it('returns columns of the written rows', async () => {
		const { db } = await watchedOrm();
		const program = db.nql`update employees set name = 'B' where id = 1 | select id, name as n`;
		expect(program.dump().sql).toBe(
			'UPDATE nql_mutation_returning_e2e.employees SET name = $1 WHERE employees.id = $2 RETURNING employees.id AS id, employees.name AS n',
		);
		expect(await program.all()).toEqual([{ id: 1, n: 'B' }]);
		expect(await rows()).toEqual([{ ...SEED[0], name: 'B' }, SEED[1]]);
	});

	it('returns a column qualified with the written table (#1858)', async () => {
		const { db } = await watchedOrm();
		const program = db.nql`update employees set name = 'b' where id = 1 | select employees.id, employees.name as n`;
		expect(program.dump().sql).toBe(
			'UPDATE nql_mutation_returning_e2e.employees SET name = $1 WHERE employees.id = $2 RETURNING employees.id AS id, employees.name AS n',
		);
		expect(await program.all()).toEqual([{ id: 1, n: 'b' }]);
		expect(await rows()).toEqual([{ ...SEED[0], name: 'b' }, SEED[1]]);
	});

	it('takes only the last select as the returned columns (#1858)', async () => {
		const { db } = await watchedOrm();
		for (const replaced of ['employees[2].name', '"employees.name"'])
			expect(
				db
					.nql([
						`update employees set name = 'b' where id = 1 | select ${replaced} | select id`,
					] as unknown as TemplateStringsArray)
					.dump().sql,
			).toBe(
				'UPDATE nql_mutation_returning_e2e.employees SET name = $1 WHERE employees.id = $2 RETURNING employees.id AS id',
			);
	});

	it('writes the table when a binding has its name (#2045)', async () => {
		const { db } = await watchedOrm();
		// A subquery of the condition reads the binding, as PostgreSQL reads the
		// CTE: only bob has a level above 5, and both rows have one above 0.
		const updated = db.nql`employees | where level > 5 | select id | bind employees
update employees set name = 'z' where level > 0 and id in (employees) | select id, name`;
		expect(await updated.all()).toEqual([{ id: 2, name: 'z' }]);
		expect(await rows()).toEqual([SEED[0], { ...SEED[1], name: 'z' }]);
		const deleted = db.nql`employees | where level > 5 | select id | bind employees
delete from employees where name = 'ann' | select id`;
		expect(deleted.dump().sql).toBe(
			'WITH employees AS (SELECT employees.id FROM nql_mutation_returning_e2e.employees WHERE employees.level > $1) DELETE FROM nql_mutation_returning_e2e.employees WHERE employees.name = $2 RETURNING employees.id AS id',
		);
		expect(await deleted.all()).toEqual([{ id: 1 }]);
		expect(await rows()).toEqual([{ ...SEED[1], name: 'z' }]);
	});

	it('inserts, upserts and filters the table when a binding has its name (#2045)', async () => {
		const { db } = await watchedOrm();
		const bound = 'employees | where level > 5 | select id | bind employees\n';
		const run = (text: string) =>
			db.nql<{ id: number; name: string }>([
				bound + text,
			] as unknown as TemplateStringsArray);
		const inserted = run(
			"insert into employees set id = 3, name = 'cy', level = 1 | select id, name",
		);
		expect(inserted.dump().sql).toBe(
			'WITH employees AS (SELECT employees.id FROM nql_mutation_returning_e2e.employees WHERE employees.level > $1) INSERT INTO nql_mutation_returning_e2e.employees (id, name, level) VALUES ($2, $3, $4) RETURNING employees.id AS id, employees.name AS name',
		);
		expect(await inserted.all()).toEqual([{ id: 3, name: 'cy' }]);
		const upserted = run(
			"upsert into employees on id set id = 1, name = 'z', level = 5 | select id, name",
		);
		expect(await upserted.all()).toEqual([{ id: 1, name: 'z' }]);
		// After the subquery, which reads the binding, level is the table's.
		const updated = run(
			"update employees set name = 'y' where id in (employees | select id) and level > 6 | select id, name",
		);
		expect(updated.dump().sql).toBe(
			'WITH employees AS (SELECT employees.id FROM nql_mutation_returning_e2e.employees WHERE employees.level > $1) UPDATE nql_mutation_returning_e2e.employees SET name = $2 WHERE employees.id = ANY (SELECT employees_subq_0.id FROM employees AS employees_subq_0) AND employees.level > $3 RETURNING employees.id AS id, employees.name AS name',
		);
		expect(await updated.all()).toEqual([{ id: 2, name: 'y' }]);
		expect(await rows()).toEqual([
			{ ...SEED[0], name: 'z' },
			{ ...SEED[1], name: 'y' },
			{ id: 3, name: 'cy', level: 1 },
		]);
		// The binding names the key projected_id: the conflict key, the condition of
		// the update and the returned columns are the table's.
		const renamed = (text: string) =>
			db.nql<{ id: number }>([
				`employees | where level > 5 | select id as projected_id, name | bind employees\n${text}`,
			] as unknown as TemplateStringsArray);
		const guarded = renamed(
			"upsert into employees on id set id = 1, name = 'x', level = 5 where level > 9 | select id",
		);
		expect(guarded.dump().sql).toBe(
			'WITH employees AS (SELECT employees.id AS projected_id, employees.name FROM nql_mutation_returning_e2e.employees WHERE employees.level > $1) INSERT INTO nql_mutation_returning_e2e.employees (id, name, level) VALUES ($2, $3, $4) ON CONFLICT (id) DO UPDATE SET id = $5, name = $6, level = $7 WHERE employees.level > $8 RETURNING employees.id AS id',
		);
		expect(guarded.dump().params).toEqual([5, 1, 'x', 5, 1, 'x', 5, 9]);
		expect(await guarded.all()).toEqual([]);
		expect(() =>
			renamed(
				"update employees set name = 'x' where id = 1 | select projected_id",
			).dump(),
		).toThrow(
			"NQL compilation failed: Column 'projected_id' does not exist on table 'employees'. Available columns: id, name, level",
		);
		// A relation path is read on the table, not refused as a path over a binding.
		expect(() =>
			run("delete from employees where posts.title = 'x' | select id").dump(),
		).toThrow(
			"condition 'posts.title': 'posts' is not a relation of table 'employees'. Table 'employees' has no relation.",
		);
	});

	it('computes an expression from the bound rows of the mutation', async () => {
		const { db } = await watchedOrm();
		const program = db.nql`update employees set name = 'b' where id = 1 | select id, name | bind written
written | select id, upper(name) as n`;
		expect(await program.all()).toEqual([{ id: 1, n: 'B' }]);
		expect(await rows()).toEqual([{ ...SEED[0], name: 'b' }, SEED[1]]);
	});

	it('reads the distinct values of the bound rows of the mutation', async () => {
		const { db } = await watchedOrm();
		const program = db.nql`update employees set level = 1 where id > 0 | select level | bind written
written | select distinct level`;
		expect(await program.all()).toEqual([{ level: 1 }]);
		expect(await rows()).toEqual([
			{ ...SEED[0], level: 1 },
			{ ...SEED[1], level: 1 },
		]);
	});
});
