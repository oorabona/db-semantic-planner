/**
 * `count()`, `sum()`, `avg()`, `min()` and `max()` as expressions on real
 * PostgreSQL (#1920). Each case holds the whole SQL, its parameters and the
 * rows. The data has duplicates and nulls so that each variant (`count()`,
 * `count(field)`, `DISTINCT`, `FILTER`) gives a different number, and the
 * builder's method or `fn()` beside a helper shows where they agree.
 */

import {
	avg,
	cast,
	count,
	createOrm,
	distinct,
	eq,
	fn,
	InvalidOperationError,
	max,
	min,
	ref,
	schema,
	star,
	sum,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

const SCHEMA = 'aggregate_helpers_e2e';

const order = {
	id: { type: 'integer', primaryKey: true },
	customer_id: 'integer',
	total: 'decimal',
	price: { type: 'decimal', js: 'number' },
	quantity: 'integer',
	status: { type: 'text', nullable: true },
	note: { type: 'text', nullable: true },
} as const;

const definition = schema({
	teams: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		team_id: ref('teams', { as: 'team', inverse: 'members' }),
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		author_id: ref('users', { as: 'author', inverse: 'posts' }),
		title: 'text',
	},
	orders: order,
	empty_orders: order,
});

const ORDER_COLUMNS =
	'id int primary key, customer_id int not null, total numeric not null, price numeric not null, quantity int not null, status text, note text';

const SETUP = `
DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
CREATE SCHEMA ${SCHEMA};
CREATE TABLE ${SCHEMA}.teams (id int primary key, name text not null);
CREATE TABLE ${SCHEMA}.users (id int primary key, name text not null, team_id int not null references ${SCHEMA}.teams(id));
CREATE TABLE ${SCHEMA}.posts (id int primary key, author_id int not null references ${SCHEMA}.users(id), title text not null);
CREATE TABLE ${SCHEMA}.orders (${ORDER_COLUMNS});
CREATE TABLE ${SCHEMA}.empty_orders (${ORDER_COLUMNS});
INSERT INTO ${SCHEMA}.teams VALUES (1, 'red'), (2, 'blue');
INSERT INTO ${SCHEMA}.users VALUES (1, 'ann', 2), (2, 'bob', 1), (3, 'cy', 1);
INSERT INTO ${SCHEMA}.posts VALUES (1, 1, 'p1'), (2, 1, 'p2'), (3, 2, 'p3');
INSERT INTO ${SCHEMA}.orders VALUES
	(1, 1, 10.50, 10.50, 2, 'paid', 'a'),
	(2, 1, 10.50, 10.50, 3, 'paid', NULL),
	(3, 2, 4.25, 4.25, 5, 'open', 'b'),
	(4, 3, 20.00, 20.00, 1, NULL, NULL),
	(5, 2, 4.25, 4.25, 5, 'paid', 'c');
`;

type Db = ReturnType<typeof orm>;

function orm(pool: Awaited<ReturnType<typeof getTestPool>>) {
	return createOrm({
		schema: definition,
		adapter: createPgAdapter(pool),
	}).withSchema(SCHEMA);
}

type Case = {
	readonly label: string;
	readonly query: (db: Db) => {
		dump(): { sql: string; params: readonly unknown[] };
		all(): Promise<readonly unknown[]>;
	};
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly rows: readonly unknown[];
};

const ORDERS = `FROM ${SCHEMA}.orders`;
const POSTS_AUTHOR = `FROM ${SCHEMA}.posts JOIN ${SCHEMA}.users AS author ON posts.author_id = author.id`;

const CASES: readonly Case[] = [
	{
		label: 'count per group',
		query: (db) =>
			db
				.select('orders')
				.columns(['customer_id', count().as('n')])
				.groupBy(['customer_id'])
				.orderBy('customer_id'),
		sql: `SELECT orders.customer_id, count(*) AS n ${ORDERS} GROUP BY orders.customer_id ORDER BY orders.customer_id ASC`,
		params: [],
		rows: [
			{ customer_id: 1, n: 2n },
			{ customer_id: 2, n: 2n },
			{ customer_id: 3, n: 1n },
		],
	},
	{
		label: 'count per group with fn(), the same SQL and values',
		query: (db) =>
			db
				.select('orders')
				.columns(['customer_id', fn('count', star()).as('n')])
				.groupBy(['customer_id'])
				.orderBy('customer_id'),
		sql: `SELECT orders.customer_id, count(*) AS n ${ORDERS} GROUP BY orders.customer_id ORDER BY orders.customer_id ASC`,
		params: [],
		rows: [
			{ customer_id: 1, n: 2n },
			{ customer_id: 2, n: 2n },
			{ customer_id: 3, n: 1n },
		],
	},
	{
		label: 'count distinct qualifies its column',
		query: (db) =>
			db.select('orders').columns([count(distinct('customer_id')).as('c')]),
		sql: `SELECT count(DISTINCT orders.customer_id) AS c ${ORDERS}`,
		params: [],
		rows: [{ c: 3n }],
	},
	{
		label: 'count distinct with fn() leaves its column bare',
		query: (db) =>
			db
				.select('orders')
				.columns([fn('count', distinct('customer_id')).as('c')]),
		sql: `SELECT count(DISTINCT customer_id) AS c ${ORDERS}`,
		params: [],
		rows: [{ c: 3n }],
	},
	{
		label: 'sum read as a number',
		query: (db) =>
			db.select('orders').columns([sum('total').as('s', { js: 'number' })]),
		sql: `SELECT sum(orders.total) AS s ${ORDERS}`,
		params: [],
		rows: [{ s: 49.5 }],
	},
	{
		label: 'sum read as a number with fn()',
		query: (db) =>
			db
				.select('orders')
				.columns([fn('sum', ref('total')).as('s', { js: 'number' })]),
		sql: `SELECT sum(total) AS s ${ORDERS}`,
		params: [],
		rows: [{ s: 49.5 }],
	},
	{
		label: 'filtered count',
		query: (db) =>
			db
				.select('orders')
				.columns([count().filter(eq('status', 'paid')).as('paid')]),
		sql: `SELECT count(*) FILTER (WHERE orders.status = $1) AS paid ${ORDERS}`,
		params: ['paid'],
		rows: [{ paid: 3n }],
	},
	{
		label: 'filtered count named first',
		query: (db) =>
			db
				.select('orders')
				.columns([count().as('paid').filter(eq('status', 'paid'))]),
		sql: `SELECT count(*) FILTER (WHERE orders.status = $1) AS paid ${ORDERS}`,
		params: ['paid'],
		rows: [{ paid: 3n }],
	},
	{
		label: 'filtered count with fn()',
		query: (db) =>
			db
				.select('orders')
				.columns([fn('count', star()).filter(eq('status', 'paid')).as('paid')]),
		sql: `SELECT count(*) FILTER (WHERE orders.status = $1) AS paid ${ORDERS}`,
		params: ['paid'],
		rows: [{ paid: 3n }],
	},
	{
		label: 'each variant gives its own number',
		query: (db) =>
			db
				.select('orders')
				.columns([
					count().as('rows'),
					count('note').as('notes'),
					count(distinct('total')).as('totals'),
					sum(distinct('total')).as('distinctSum'),
					avg(distinct('quantity')).as('distinctAvg'),
					sum('total').as('sum'),
					avg('quantity').as('avg'),
				]),
		sql: `SELECT count(*) AS rows, count(orders.note) AS notes, count(DISTINCT orders.total) AS totals, sum(DISTINCT orders.total) AS "distinctSum", avg(DISTINCT orders.quantity) AS "distinctAvg", sum(orders.total) AS sum, avg(orders.quantity) AS avg ${ORDERS}`,
		params: [],
		rows: [
			{
				rows: 5n,
				notes: 3n,
				totals: 3n,
				distinctSum: '34.75',
				distinctAvg: '2.7500000000000000',
				sum: '49.50',
				avg: '3.2000000000000000',
			},
		],
	},
	{
		label: 'min and max read as the builder reads them',
		query: (db) =>
			db
				.select('orders')
				.columns([
					min('total').as('lo'),
					max('total').as('hi'),
					min('price').as('plo'),
					min('status').as('s'),
				]),
		sql: `SELECT min(orders.total) AS lo, max(orders.total) AS hi, min(orders.price) AS plo, min(orders.status) AS s ${ORDERS}`,
		params: [],
		rows: [{ lo: '4.25', hi: '20.00', plo: '4.25', s: 'open' }],
	},
	{
		label: "the builder's min of a column read as a number",
		query: (db) => db.select('orders').min('price', 'plo'),
		sql: `SELECT min(orders.price) AS plo ${ORDERS}`,
		params: [],
		rows: [{ plo: '4.25' }],
	},
	{
		label: 'an explicit js on count, min and avg',
		query: (db) =>
			db
				.select('orders')
				.columns([
					count().as('n', { js: 'number' }),
					min('total').as('m', { js: 'number' }),
					avg('quantity').as('a', { js: 'string' }),
				]),
		sql: `SELECT count(*) AS n, min(orders.total) AS m, avg(orders.quantity) AS a ${ORDERS}`,
		params: [],
		rows: [{ n: 5, m: 4.25, a: '3.2000000000000000' }],
	},
	{
		label: 'an empty table',
		query: (db) =>
			db
				.select('empty_orders')
				.columns([
					count().as('n'),
					sum('total').as('s'),
					avg('total').as('a'),
					min('total').as('lo'),
					max('total').as('hi'),
				]),
		sql: `SELECT count(*) AS n, sum(empty_orders.total) AS s, avg(empty_orders.total) AS a, min(empty_orders.total) AS lo, max(empty_orders.total) AS hi FROM ${SCHEMA}.empty_orders`,
		params: [],
		rows: [{ n: 0n, s: null, a: null, lo: null, hi: null }],
	},
	{
		label: 'a column of the root after a join where both tables have it',
		query: (db) =>
			db
				.select('posts')
				.join('author')
				.columns([count('id').as('n')]),
		sql: `SELECT count(posts.id) AS n ${POSTS_AUTHOR}`,
		params: [],
		rows: [{ n: 3n }],
	},
	{
		label: "the builder's count of the same column after the join",
		query: (db) => db.select('posts').join('author').count('id', 'n'),
		sql: `SELECT count(posts.id) AS n ${POSTS_AUTHOR}`,
		params: [],
		rows: [{ n: 3n }],
	},
	{
		label: 'a relation column',
		query: (db) =>
			db
				.select('posts')
				.join('author')
				.columns([min('author.name').as('m')]),
		sql: `SELECT min(author.name) AS m ${POSTS_AUTHOR}`,
		params: [],
		rows: [{ m: 'ann' }],
	},
	{
		label: 'a column reference of the joined table',
		query: (db) =>
			db
				.select('posts')
				.join('author')
				.columns([min(db.tables.users.name).as('m')]),
		sql: `SELECT min(author.name) AS m ${POSTS_AUTHOR}`,
		params: [],
		rows: [{ m: 'ann' }],
	},
	{
		label: 'two hops through the emitted range alias',
		query: (db) =>
			db
				.select('posts')
				.join('author.team')
				.columns([min('author_team.name').as('m')]),
		sql: `SELECT min(author_team.name) AS m ${POSTS_AUTHOR} JOIN ${SCHEMA}.teams AS author_team ON author.team_id = author_team.id`,
		params: [],
		rows: [{ m: 'blue' }],
	},
	{
		label: "count('*')",
		query: (db) => db.select('orders').columns([count('*').as('n')]),
		sql: `SELECT count(*) AS n ${ORDERS}`,
		params: [],
		rows: [{ n: 5n }],
	},
	{
		label: 'having',
		query: (db) =>
			db
				.select('orders')
				.columns(['customer_id'])
				.groupBy(['customer_id'])
				.having(count().gt(1))
				.orderBy('customer_id'),
		sql: `SELECT orders.customer_id ${ORDERS} GROUP BY orders.customer_id HAVING count(*) > $1 ORDER BY orders.customer_id ASC`,
		params: [1],
		rows: [{ customer_id: 1 }, { customer_id: 2 }],
	},
	{
		label: 'having with a filtered count',
		query: (db) =>
			db
				.select('orders')
				.columns(['customer_id'])
				.groupBy(['customer_id'])
				.having(count().filter(eq('status', 'paid')).gt(1)),
		sql: `SELECT orders.customer_id ${ORDERS} GROUP BY orders.customer_id HAVING count(*) FILTER (WHERE orders.status = $1) > $2`,
		params: ['paid', 1],
		rows: [{ customer_id: 1 }],
	},
	{
		label: 'orderBy',
		query: (db) =>
			db
				.select('orders')
				.columns(['customer_id'])
				.groupBy(['customer_id'])
				.orderBy(sum('total'), 'desc'),
		sql: `SELECT orders.customer_id ${ORDERS} GROUP BY orders.customer_id ORDER BY sum(orders.total) DESC`,
		params: [],
		rows: [{ customer_id: 1 }, { customer_id: 3 }, { customer_id: 2 }],
	},
	{
		label: 'orderBy with a filtered sum',
		query: (db) =>
			db
				.select('orders')
				.columns(['customer_id'])
				.groupBy(['customer_id'])
				.orderBy(sum('total').filter(eq('status', 'paid')), 'desc'),
		sql: `SELECT orders.customer_id ${ORDERS} GROUP BY orders.customer_id ORDER BY sum(orders.total) FILTER (WHERE orders.status = $1) DESC`,
		params: ['paid'],
		rows: [{ customer_id: 3 }, { customer_id: 1 }, { customer_id: 2 }],
	},
	{
		label: 'cast of a filtered count',
		query: (db) =>
			db
				.select('orders')
				.columns([
					cast(count().filter(eq('status', 'paid')), 'integer').as('paid'),
				]),
		sql: `SELECT CAST(count(*) FILTER (WHERE orders.status = $1) AS integer) AS paid ${ORDERS}`,
		params: ['paid'],
		rows: [{ paid: 3 }],
	},
	{
		label: 'an unaliased count',
		query: (db) => db.select('orders').columns([count()]),
		sql: `SELECT count(*) ${ORDERS}`,
		params: [],
		rows: [{ count: 5n }],
	},
	{
		label: "the builder's unaliased count",
		query: (db) => db.select('orders').count(),
		sql: `SELECT count(*) ${ORDERS}`,
		params: [],
		rows: [{ count: 5n }],
	},
];

type Refused = {
	readonly label: string;
	readonly query: (db: Db) => { dump(): unknown; all(): Promise<unknown> };
	readonly refused: Error;
};

const PLANNING_REFUSALS: readonly Refused[] = [
	{
		label: 'js on an operand of having',
		query: (db) =>
			db
				.select('orders')
				.groupBy(['customer_id'])
				.having(count().as('n', { js: 'number' }).gt(1)),
		refused: new InvalidOperationError(
			'js option',
			"'n' is used inside another expression, a filter or an ordering, where it is not an output; set `js` on the expression that is selected",
		),
	},
	{
		label: 'js on an operand of orderBy',
		query: (db) =>
			db
				.select('orders')
				.groupBy(['customer_id'])
				.orderBy(count().as('n', { js: 'number' }), 'desc'),
		refused: new InvalidOperationError(
			'js option',
			"'n' is used inside another expression, a filter or an ordering, where it is not an output; set `js` on the expression that is selected",
		),
	},
	{
		label: 'a column the table does not declare',
		query: (db) => db.select('orders').columns([sum('nope').as('s')]),
		refused: new Error(
			"Declared column 'orders.nope' is absent from the physical model.",
		),
	},
];

const DISTINCT_STAR = new InvalidOperationError(
	'count',
	"count(distinct('*')) is not valid SQL: PostgreSQL has no DISTINCT over every column; name a column",
);

const CALL_REFUSALS: readonly {
	readonly label: string;
	readonly call: () => unknown;
	readonly refused: Error;
}[] = [
	{
		label: 'an empty field',
		call: () => count(''),
		refused: new InvalidOperationError(
			'count',
			'field is empty; write count() for count(*)',
		),
	},
	{
		label: 'an empty distinct field',
		call: () => sum(distinct('')),
		refused: new InvalidOperationError(
			'sum',
			'field is empty; name the column to aggregate',
		),
	},
	{
		label: "distinct('*')",
		call: () => count(distinct('*')),
		refused: DISTINCT_STAR,
	},
	{
		label: "sum('*')",
		call: () => sum('*'),
		refused: new InvalidOperationError(
			'sum',
			"sum('*') names no column; name the column to aggregate",
		),
	},
	{
		label: 'count(star())',
		// @ts-expect-error count() takes no star(): count(*) is written count().
		call: () => count(star()),
		refused: new InvalidOperationError('count', 'count(*) is written count()'),
	},
];

describe('count(), sum(), avg(), min() and max() as expressions (#1920)', () => {
	let db: Db;
	let sent: string[];

	beforeAll(async () => {
		const pool = await getTestPool();
		await pool.query(SETUP);
		sent = [];
		const watched = new Proxy(pool, {
			get(target, key, receiver) {
				const value = Reflect.get(target, key, receiver);
				if (key === 'query')
					return (...args: unknown[]) => {
						const first = args[0];
						sent.push(
							typeof first === 'string'
								? first
								: String((first as { text?: unknown }).text),
						);
						return (value as (...a: unknown[]) => unknown).apply(target, args);
					};
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		db = orm(watched);
	});

	afterAll(async () => {
		try {
			const pool = await getTestPool();
			await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		} finally {
			await closeTestDb();
		}
	});

	it.each(CASES)('$label', async (c) => {
		const dump = c.query(db).dump();
		expect(dump.sql).toEqual(c.sql);
		expect(dump.params).toEqual(c.params);
		expect(await c.query(db).all()).toEqual(c.rows);
	});

	it.each(PLANNING_REFUSALS)('refuses $label before any query', async (c) => {
		sent.length = 0;
		expect(() => c.query(db).dump()).toThrow(c.refused);
		await expect(c.query(db).all()).rejects.toThrow(c.refused);
		expect(sent).toEqual([]);
	});

	it.each(CALL_REFUSALS)('refuses $label when the helper is called', (c) => {
		expect(c.call).toThrow(c.refused);
	});

	it("refuses distinct('*') in having, at the call", () => {
		expect(() =>
			db.select('orders').having(count(distinct('*')).gt(1)),
		).toThrow(DISTINCT_STAR);
	});
});
