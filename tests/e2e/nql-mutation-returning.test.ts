/**
 * The select that ends an NQL mutation on real PostgreSQL (#1823): it returns
 * columns of the written rows. Any other item is refused before the write is
 * sent, and the bind form computes it from the returned rows instead.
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

const BIND =
	"Bind the rows and read them instead: '| select <columns> | bind written', then";

function expressionRefusal(named: string, read: string): string {
	return `The select after a mutation can only return columns, and ${named} is an expression. Return the columns it reads (any one column if it reads none) and bind the rows, then compute it from the binding: '| select <columns> | bind written', then 'written | select ${read}'.`;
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
			expressionRefusal("'n'", '<expression> as "n"'),
		],
		[
			'update employees set level = level + 1 where id = 1 | select level * 2',
			expressionRefusal('item 1', '<expression>'),
		],
		[
			"insert into employees set id = 3, name = 'cy', level = 1 | select id, 'new' as tag",
			expressionRefusal("'tag'", '<expression> as "tag"'),
		],
		[
			"upsert into employees on id set id = 1, name = 'x', level = 1 | select count(*) as c",
			expressionRefusal("'c'", '<expression> as "c"'),
		],
		[
			`update employees set name = 'B' where id = 1 | select upper(name) as "display, name"`,
			expressionRefusal("'display, name'", '<expression> as "display, name"'),
		],
		[
			"update employees set name = 'B' where id = 1 | select id, posts.*",
			"The select after a mutation can only return columns of the written table, not 'posts.*'. Return the columns you need from the written rows, then read the relation in a separate query.",
		],
		[
			`update employees set name = 'B' where id = 1 | select id | bind first
update employees set level = 9 where id = 2 | select upper(name) as n`,
			expressionRefusal("'n'", '<expression> as "n"'),
		],
		[
			'update employees set level = 1 where id > 0 | select distinct level',
			`The select after a mutation cannot be distinct: it returns every written row. ${BIND} 'written | select distinct ...'.`,
		],
		[
			"update employees set name = 'B' where id = 1 | select id | select name",
			`A mutation can end with one select only. ${BIND} 'written | select ...'.`,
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

	it('returns columns of the written rows', async () => {
		const { db } = await watchedOrm();
		const program = db.nql`update employees set name = 'B' where id = 1 | select id, name as n`;
		expect(program.dump().sql).toBe(
			'UPDATE nql_mutation_returning_e2e.employees SET name = $1 WHERE employees.id = $2 RETURNING employees.id AS id, employees.name AS n',
		);
		expect(await program.all()).toEqual([{ id: 1, n: 'B' }]);
		expect(await rows()).toEqual([{ ...SEED[0], name: 'B' }, SEED[1]]);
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
