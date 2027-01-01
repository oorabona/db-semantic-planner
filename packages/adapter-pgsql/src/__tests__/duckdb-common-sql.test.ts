/**
 * Which SQL of the compiler is common to several databases?
 *
 * Each query below is compiled for PostgreSQL through the public API, and its
 * SQL runs unchanged on DuckDB in memory. DuckDB is a judge here, not a
 * supported database. It is close to PostgreSQL, so a query that runs on it is
 * not proven neutral; a query that fails on it is proven not to be.
 *
 * A query stands in one of three lists: same rows as PostgreSQL, other rows, or
 * refused. The test fails when DuckDB's answer changes; then check the query on
 * PostgreSQL and move it if needed. This test does not connect to PostgreSQL:
 * its rows were read on PostgreSQL 18 when the lists were written. Rows are
 * written as the DuckDB client returns them: `bigint` for a count, text for
 * JSON, a UTC `Date` for a timestamp.
 */

import {
	and,
	caseWhen,
	cast,
	createOrm,
	eq,
	exists,
	exprRef,
	fn,
	gt,
	inArray,
	inSubquery,
	isNull,
	like,
	literal,
	not,
	op,
	or,
	ref,
	rowNumber,
	schema,
	subquery,
} from '@dbsp/core';
import {
	type DuckDBConnection,
	DuckDBInstance,
	type DuckDBValue,
	listValue,
} from '@duckdb/node-api';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../index.js';

const db = schema({
	departments: { id: 'integer', name: 'string' },
	employees: {
		id: 'integer',
		name: 'string',
		salary: 'integer',
		active: 'boolean',
		hiredAt: 'timestamp',
		meta: 'json',
		departmentId: ref('departments', {
			as: 'department',
			inverse: 'employees',
		}),
		managerId: ref('employees', {
			roles: { parent: 'manager', children: 'reports' },
			nullable: true,
		}),
	},
	tasks: {
		id: 'integer',
		title: 'string',
		employeeId: ref('employees', { as: 'employee', inverse: 'tasks' }),
	},
});
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const SETUP = `
CREATE TABLE departments (id integer PRIMARY KEY, name text NOT NULL);
CREATE TABLE employees (
	id integer PRIMARY KEY, name text NOT NULL, salary integer, active boolean,
	"hiredAt" timestamp, meta json, "departmentId" integer, "managerId" integer
);
CREATE TABLE tasks (id integer PRIMARY KEY, title text, "employeeId" integer);
INSERT INTO departments VALUES (1, 'Sales'), (2, 'Ops');
INSERT INTO employees VALUES
	(1, 'Ann', 10, true, '2026-01-01', '{"a":1}', 1, NULL),
	(2, 'Bob', 20, false, '2026-01-02', NULL, 1, 1),
	(3, 'Cid', 30, true, '2026-01-03', NULL, 2, 1),
	(4, 'ada', 5, true, '2026-01-04', '{"a":2}', 2, 2);
INSERT INTO tasks VALUES (1, 't1', 1), (2, 't2', 1), (3, 't3', 2);
`;

type Row = Record<string, unknown>;
type Query = {
	readonly dump: () => {
		readonly sql: string;
		readonly params: readonly unknown[];
	};
};
type Case = {
	readonly name: string;
	readonly query: () => Query;
	/** The query sorts its rows; without it, rows compare in any order. */
	readonly ordered?: true;
	/** Reads what a write left; its rows are then the ones compared. */
	readonly after?: string;
};

const ann = {
	id: 1,
	name: 'Ann',
	salary: 10,
	active: true,
	hiredAt: new Date('2026-01-01T00:00:00Z'),
	meta: '{"a":1}',
	departmentId: 1,
	managerId: null,
};
const bob = {
	id: 2,
	name: 'Bob',
	salary: 20,
	active: false,
	hiredAt: new Date('2026-01-02T00:00:00Z'),
	meta: null,
	departmentId: 1,
	managerId: 1,
};
const cid = {
	id: 3,
	name: 'Cid',
	salary: 30,
	active: true,
	hiredAt: new Date('2026-01-03T00:00:00Z'),
	meta: null,
	departmentId: 2,
	managerId: 1,
};
const ada = {
	id: 4,
	name: 'ada',
	salary: 5,
	active: true,
	hiredAt: new Date('2026-01-04T00:00:00Z'),
	meta: '{"a":2}',
	departmentId: 2,
	managerId: 2,
};
const managerColumns = (row: Row): Row =>
	Object.fromEntries(
		Object.entries(row).map(([name, value]) => [`manager.${name}`, value]),
	);
const DEPARTMENTS = 'SELECT id, name FROM departments';

const SAME_ROWS: readonly (Case & { readonly rows: readonly Row[] })[] = [
	{
		name: 'every column',
		query: () => orm.select('employees'),
		rows: [ann, bob, cid, ada],
	},
	{
		name: 'chosen columns',
		query: () => orm.select('departments').columns(['name']),
		rows: [{ name: 'Sales' }, { name: 'Ops' }],
	},
	{
		name: 'text equality',
		query: () => orm.select('employees').where(eq('name', 'Ann')),
		rows: [ann],
	},
	{
		name: 'Boolean equality',
		query: () => orm.select('employees').where(eq('active', true)),
		rows: [ann, cid, ada],
	},
	{
		name: 'AND, OR, NOT',
		query: () =>
			orm
				.select('employees')
				.where(
					and(
						gt('salary', 7),
						or(eq('name', 'Bob'), not(eq('departmentId', 1))),
					),
				),
		rows: [bob, cid],
	},
	{
		name: 'IS NULL',
		query: () => orm.select('employees').where(isNull('managerId')),
		rows: [ann],
	},
	{
		name: 'LIKE is case-sensitive',
		query: () => orm.select('employees').where(like('name', 'a%')),
		rows: [ada],
	},
	{
		name: 'LIKE without case',
		query: () =>
			orm
				.select('employees')
				.where(like('name', 'a%', { caseInsensitive: true })),
		rows: [ann, ada],
	},
	{
		name: 'IN a list',
		query: () => orm.select('employees').where(inArray('id', [1, 2])),
		rows: [ann, bob],
	},
	{
		name: 'IN a subquery',
		query: () =>
			orm
				.select('employees')
				.where(inSubquery('id', subquery('tasks').select('employeeId'))),
		rows: [ann, bob],
	},
	{
		name: 'EXISTS over a relation',
		query: () => orm.select('employees').where(exists('tasks')),
		rows: [ann, bob],
	},
	{
		name: 'filter on a related column',
		query: () => orm.select('employees').where(eq('department.name', 'Sales')),
		rows: [ann, bob],
	},
	{
		name: 'ORDER BY, LIMIT, OFFSET',
		query: () =>
			orm.select('employees').orderBy('salary', 'desc').limit(2).offset(1),
		ordered: true,
		rows: [bob, ann],
	},
	{
		name: 'ascending order of a nullable column',
		query: () =>
			orm
				.select('employees')
				.columns(['id'])
				.orderBy('managerId')
				.orderBy('id'),
		ordered: true,
		rows: [{ id: 2 }, { id: 3 }, { id: 4 }, { id: 1 }],
	},
	{
		name: 'descending order with the place of nulls given',
		query: () =>
			orm
				.select('employees')
				.columns(['id'])
				.orderBy('managerId', 'desc', { nulls: 'first' })
				.orderBy('id'),
		ordered: true,
		rows: [{ id: 1 }, { id: 4 }, { id: 2 }, { id: 3 }],
	},
	{
		name: 'DISTINCT',
		query: () => orm.select('employees').columns(['departmentId']).distinct(),
		rows: [{ departmentId: 1 }, { departmentId: 2 }],
	},
	{
		name: 'DISTINCT ON',
		query: () =>
			orm
				.select('employees')
				.distinctOn('departmentId')
				.orderBy('departmentId')
				.orderBy('id', 'desc'),
		ordered: true,
		rows: [bob, ada],
	},
	{
		name: 'flat join',
		query: () => orm.select('employees').join('manager'),
		rows: [bob, cid, ada],
	},
	{
		name: 'relation included by an inner join',
		query: () =>
			orm
				.select('employees')
				.columns(['id'])
				.include('manager', { join: 'inner' }),
		rows: [
			{ id: 2, ...managerColumns(ann), __dbsp_presence_manager: 1 },
			{ id: 3, ...managerColumns(ann), __dbsp_presence_manager: 1 },
			{ id: 4, ...managerColumns(bob), __dbsp_presence_manager: 2 },
		],
	},
	{
		name: 'left join in NQL',
		query: () => orm.nql`employees | select name, tasks.title | flat`,
		rows: [
			{ name: 'Ann', 'tasks.title': 't1' },
			{ name: 'Ann', 'tasks.title': 't2' },
			{ name: 'Bob', 'tasks.title': 't3' },
			{ name: 'Cid', 'tasks.title': null },
			{ name: 'ada', 'tasks.title': null },
		],
	},
	{
		name: 'ordered UNION',
		query: () =>
			orm
				.select('departments')
				.columns(['id'])
				.where(eq('id', 2))
				.union(orm.select('tasks').columns(['employeeId']))
				.orderBy('id'),
		ordered: true,
		rows: [{ id: 1 }, { id: 2 }],
	},
	{
		name: 'aggregates',
		query: () =>
			orm.nql`employees | select count(*) as n, sum(salary) as s, avg(salary) as a, max(salary) as m`,
		rows: [{ n: 4n, s: 65n, a: 16.25, m: 30 }],
	},
	{
		name: 'GROUP BY',
		query: () =>
			orm.nql`employees | group by departmentId | select departmentId, count(*) as n`,
		rows: [
			{ departmentId: 1, n: 2n },
			{ departmentId: 2, n: 2n },
		],
	},
	{
		name: 'window function',
		query: () =>
			orm
				.select('employees')
				.columns([
					'id',
					rowNumber()
						.partitionBy('departmentId')
						.orderBy('salary', 'desc')
						.as('rn'),
				]),
		rows: [
			{ id: 1, rn: 2n },
			{ id: 2, rn: 1n },
			{ id: 3, rn: 1n },
			{ id: 4, rn: 2n },
		],
	},
	{
		name: 'CASE',
		query: () =>
			orm
				.select('employees')
				.columns([
					'id',
					caseWhen(gt('salary', 15), literal('hi'))
						.else(literal('lo'))
						.as('level'),
				]),
		rows: [
			{ id: 1, level: 'lo' },
			{ id: 2, level: 'hi' },
			{ id: 3, level: 'hi' },
			{ id: 4, level: 'lo' },
		],
	},
	{
		name: 'function, operators and cast',
		query: () =>
			orm
				.select('employees')
				.columns([
					fn('lower', exprRef('name')).as('lower'),
					op('||', exprRef('name'), literal('!')).as('joined'),
					op('%', exprRef('salary'), literal(7)).as('rest'),
					cast(exprRef('salary'), 'text').as('text'),
				]),
		rows: [
			{ lower: 'ann', joined: 'Ann!', rest: 3, text: '10' },
			{ lower: 'bob', joined: 'Bob!', rest: 6, text: '20' },
			{ lower: 'cid', joined: 'Cid!', rest: 2, text: '30' },
			{ lower: 'ada', joined: 'ada!', rest: 5, text: '5' },
		],
	},
	{
		name: 'text of a JSON member',
		query: () => orm.nql`employees | where meta->>'a' = '1' | select id`,
		rows: [{ id: 1 }],
	},
	{
		name: 'recursive query',
		query: () =>
			orm
				.recursive('walk', {
					base: orm
						.select('employees')
						.where(eq('id', 1))
						.columns(['id', literal(0).as('depth')]),
					step: orm
						.select('employees')
						.join('walk', {
							on: eq('managerId', exprRef('walk.id')),
							as: 'walk',
						})
						.columns([
							'id',
							op('+', exprRef('walk.depth'), literal(1)).as('depth'),
						]),
					maxDepth: 3,
				})
				.columns(['id', 'depth']),
		rows: [
			{ id: 1, depth: 0 },
			{ id: 2, depth: 1 },
			{ id: 3, depth: 1 },
			{ id: 4, depth: 2 },
		],
	},
	{
		name: 'INSERT of several rows',
		query: () =>
			orm.insert('departments').values([
				{ id: 3, name: 'X' },
				{ id: 4, name: 'Y' },
			]),
		after: DEPARTMENTS,
		rows: [
			{ id: 1, name: 'Sales' },
			{ id: 2, name: 'Ops' },
			{ id: 3, name: 'X' },
			{ id: 4, name: 'Y' },
		],
	},
	{
		name: 'INSERT of a Boolean, a date, JSON and a null',
		query: () =>
			orm.insert('employees').values({
				id: 5,
				name: 'Dan',
				salary: 40,
				active: false,
				hiredAt: new Date('2026-01-04T00:00:00Z'),
				meta: { a: 2 },
				departmentId: 2,
				managerId: null,
			}),
		after: 'SELECT * FROM employees WHERE id = 5',
		rows: [
			{
				id: 5,
				name: 'Dan',
				salary: 40,
				active: false,
				hiredAt: new Date('2026-01-04T00:00:00Z'),
				meta: '{"a":2}',
				departmentId: 2,
				managerId: null,
			},
		],
	},
	{
		name: 'UPDATE',
		query: () =>
			orm.update('departments').set({ name: 'X' }).where(eq('id', 1)),
		after: DEPARTMENTS,
		rows: [
			{ id: 1, name: 'X' },
			{ id: 2, name: 'Ops' },
		],
	},
	{
		name: 'UPDATE with RETURNING',
		query: () =>
			orm
				.update('employees')
				.set({ salary: op('+', exprRef('salary'), literal(1)) })
				.where(eq('id', 1))
				.returning(['id', 'salary']),
		rows: [{ id: 1, salary: 11 }],
	},
	{
		name: 'DELETE',
		query: () => orm.delete('tasks').where(eq('id', 3)),
		after: 'SELECT id FROM tasks',
		rows: [{ id: 1 }, { id: 2 }],
	},
	{
		name: 'upsert that updates',
		query: () =>
			orm
				.upsert('departments')
				.values({ id: 1, name: 'X' })
				.onConflict(['id'])
				.doUpdate({ name: 'Z' }),
		after: DEPARTMENTS,
		rows: [
			{ id: 1, name: 'Z' },
			{ id: 2, name: 'Ops' },
		],
	},
	{
		name: 'upsert that does nothing',
		query: () =>
			orm
				.upsert('departments')
				.values([
					{ id: 1, name: 'X' },
					{ id: 3, name: 'Y' },
				])
				.onConflict(['id'])
				.doNothing(),
		after: DEPARTMENTS,
		rows: [
			{ id: 1, name: 'Sales' },
			{ id: 2, name: 'Ops' },
			{ id: 3, name: 'Y' },
		],
	},
];

/** DuckDB runs the SQL and gives other rows than PostgreSQL. */
const OTHER_ROWS: readonly (Case & {
	readonly reason: string;
	readonly postgresql: readonly Row[];
	readonly duckdb: readonly Row[];
})[] = [
	{
		name: 'division of two integers',
		reason: 'PostgreSQL drops the fraction, DuckDB keeps it',
		query: () => orm.nql`employees | select id, salary / 4 as q`,
		postgresql: [
			{ id: 1, q: 2 },
			{ id: 2, q: 5 },
			{ id: 3, q: 7 },
			{ id: 4, q: 1 },
		],
		duckdb: [
			{ id: 1, q: 2.5 },
			{ id: 2, q: 5 },
			{ id: 3, q: 7.5 },
			{ id: 4, q: 1.25 },
		],
	},
	{
		name: 'descending order of a nullable column',
		reason: 'without NULLS, PostgreSQL puts nulls first, DuckDB last',
		query: () =>
			orm
				.select('employees')
				.columns(['id'])
				.orderBy('managerId', 'desc')
				.orderBy('id'),
		ordered: true,
		postgresql: [{ id: 1 }, { id: 4 }, { id: 2 }, { id: 3 }],
		duckdb: [{ id: 4 }, { id: 2 }, { id: 3 }, { id: 1 }],
	},
	{
		name: 'numeric quotient cast to an integer',
		reason:
			'PostgreSQL rounds the numeric 2.5 to 3; DuckDB divides into a double and rounds it to 2',
		query: () =>
			orm
				.select('employees')
				.columns([
					'id',
					cast(
						op('/', cast(exprRef('salary'), 'numeric'), literal(4)),
						'integer',
					).as('q'),
				]),
		postgresql: [
			{ id: 1, q: 3 },
			{ id: 2, q: 5 },
			{ id: 3, q: 8 },
			{ id: 4, q: 1 },
		],
		duckdb: [
			{ id: 1, q: 2 },
			{ id: 2, q: 5 },
			{ id: 3, q: 8 },
			{ id: 4, q: 1 },
		],
	},
];

/** DuckDB refuses the SQL; `error` is a part of its message. */
const REFUSED: readonly (Case & { readonly error: string })[] = [
	{
		name: 'to-one relation included as JSON',
		query: () => orm.select('employees').include('department'),
		error: 'Catalog Error: Scalar Function with name json_agg does not exist!',
	},
	{
		name: 'to-many relation included as JSON',
		query: () => orm.select('departments').include('employees'),
		error: 'Catalog Error: Scalar Function with name json_agg does not exist!',
	},
	{
		name: 'to-many relation included with a limit',
		query: () => orm.select('departments').include('employees', { limit: 1 }),
		error:
			'Catalog Error: Scalar Function with name jsonb_build_object does not exist!',
	},
	{
		name: 'related column in NQL',
		query: () => orm.nql`employees | select name, department.name`,
		error: 'Catalog Error: Scalar Function with name json_agg does not exist!',
	},
	{
		name: 'recursive relation included as JSON',
		query: () =>
			orm
				.select('employees')
				.include('reports', { recursive: true, direction: 'descendants' }),
		error:
			'Catalog Error: Scalar Function with name array_remove does not exist!',
	},
	{
		name: 'FOR UPDATE',
		query: () => orm.select('employees').forUpdate(),
		error: 'Parser Error: syntax error at or near "FOR"',
	},
	{
		name: 'UPDATE of several rows from arrays',
		query: () =>
			orm.update('employees').batchSet('id', [
				{ id: 1, salary: 7 },
				{ id: 2, salary: 8 },
			]),
		error: 'Catalog Error: Type with name int4 does not exist!',
	},
];

let instance: DuckDBInstance;
let connection: DuckDBConnection;

beforeAll(async () => {
	instance = await DuckDBInstance.create(':memory:');
	connection = await instance.connect();
	await connection.run(SETUP);
});
afterAll(() => {
	connection?.closeSync();
	instance?.closeSync();
});
beforeEach(async () => {
	await connection.run('BEGIN');
});
afterEach(async () => {
	await connection.run('ROLLBACK');
});

/** Gives a parameter the form the DuckDB client takes, as `pg` does for its own. */
function bind(value: unknown): DuckDBValue {
	if (Array.isArray(value)) return listValue(value.map(bind));
	if (value instanceof Date) return value.toISOString();
	if (typeof value === 'object' && value !== null) return JSON.stringify(value);
	return value as DuckDBValue;
}

async function run({ query, after }: Case): Promise<Row[]> {
	const { sql, params } = query().dump();
	const result = await connection.runAndReadAll(sql, params.map(bind));
	if (!after) return result.getRowObjectsJS();
	return (await connection.runAndReadAll(after)).getRowObjectsJS();
}

function comparable({ ordered }: Case, rows: readonly Row[]): readonly Row[] {
	if (ordered) return rows;
	const key = (row: Row) =>
		JSON.stringify(Object.entries(row).sort(), (_, value) =>
			typeof value === 'bigint' ? String(value) : value,
		);
	return [...rows].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

it.each(SAME_ROWS)('same rows as PostgreSQL: $name', async (entry) => {
	expect(comparable(entry, await run(entry))).toEqual(
		comparable(entry, entry.rows),
	);
});

it.each(OTHER_ROWS)('other rows than PostgreSQL: $name', async (entry) => {
	expect(comparable(entry, await run(entry)), entry.reason).toEqual(
		comparable(entry, entry.duckdb),
	);
});

it.each(REFUSED)('refused by DuckDB: $name', async (entry) => {
	await expect(run(entry)).rejects.toThrow(entry.error);
});
