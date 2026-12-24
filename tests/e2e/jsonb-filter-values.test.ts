/**
 * #1916: a filter on a json or jsonb column compares JSON documents, by the
 * rule that writes follow.
 */

import {
	and,
	any,
	caseWhen,
	cast,
	createOrm,
	eq,
	exprRef,
	inArray,
	isDistinctFrom,
	literal,
	neq,
	not,
	param,
	ref,
	schema,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeTestDb, getTestAdapter, getTestPool } from './testkit/index.js';

const SCHEMA = 'jsonb_filter_values';

const db = schema({
	docs: {
		id: { type: 'integer', primaryKey: true },
		body: { type: 'jsonb', nullable: true },
		boxed: {
			type: 'jsonb',
			dbType: `${SCHEMA}.json_box`,
			nullable: true,
		},
		labels: { type: 'string', dbType: 'text[]', nullable: true },
	},
	notes: {
		id: { type: 'integer', primaryKey: true },
		docId: ref('docs', { as: 'doc', inverse: 'notes' }),
		body: { type: 'jsonb', nullable: true },
	},
} as const);

describe('#1916 filters on JSON columns', () => {
	let orm: ReturnType<typeof makeOrm>;
	const makeOrm = async () =>
		createOrm({ schema: db, adapter: await getTestAdapter() }).withSchema(
			SCHEMA,
		);

	beforeAll(async () => {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		await pool.query(`CREATE SCHEMA ${SCHEMA}`);
		await pool.query(`CREATE DOMAIN ${SCHEMA}.json_box AS jsonb`);
		await pool.query(`CREATE TABLE ${SCHEMA}.docs (
			id integer PRIMARY KEY, body jsonb,
			boxed ${SCHEMA}.json_box, labels text[])`);
		await pool.query(`CREATE TABLE ${SCHEMA}.notes (
			id integer PRIMARY KEY,
			doc_id integer REFERENCES ${SCHEMA}.docs, body jsonb)`);
		await pool.query(`INSERT INTO ${SCHEMA}.docs (id, body, boxed, labels) VALUES
			(1, '[1, 2]', '[1, 2]', '{a,b}'),
			(2, '{"a": [1, 2]}', '{"a": 1}', NULL),
			(3, '"x"', NULL, NULL),
			(4, '[]', NULL, NULL),
			(5, '"[1,2]"', NULL, NULL),
			(6, '[null, "q\\"\\\\"]', NULL, NULL),
			(7, NULL, NULL, NULL)`);
		await pool.query(
			`INSERT INTO ${SCHEMA}.notes VALUES (1, 1, '[1, 2]'), (2, 2, '[3]')`,
		);
		orm = makeOrm();
	});

	afterAll(async () => {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		await closeTestDb();
	});

	type Where = Parameters<
		ReturnType<Awaited<typeof orm>['select']>['where']
	>[0];
	const ids = async (where: Where) =>
		(
			(await (
				await orm
			)
				.select('docs')
				.columns(['id'])
				.where(where)
				.orderBy('id')
				.all()) as { id: number }[]
		).map((row) => row.id);

	it.each<[string, Where, number[]]>([
		['eq', eq('body', [1, 2]), [1]],
		['eq with an empty array', eq('body', []), [4]],
		['eq with nested escapes', eq('body', [null, 'q"\\']), [6]],
		['eq with param()', eq('body', param([1, 2])), [1]],
		['eq on a reference', eq(exprRef('body'), [1, 2]), [1]],
		['eq on a cast', eq(cast(exprRef('body'), 'jsonb'), [1, 2]), [1]],
		['neq', neq('body', [1, 2]), [2, 3, 4, 5, 6]],
		['isDistinctFrom', isDistinctFrom('body', [1, 2]), [2, 3, 4, 5, 6, 7]],
		['inArray', inArray('body', [[1, 2], []]), [1, 4]],
		['not inArray', not(inArray('body', [[1, 2]])), [2, 3, 4, 5, 6]],
		['any', any('body', [[1, 2], { a: [1, 2] }]), [1, 2]],
		['a domain over jsonb', eq('boxed', [1, 2]), [1]],
		['a domain in a list', inArray('boxed', [[1, 2]]), [1]],
		['a related row', eq('notes.body', [3]), [2]],
		[
			'jsonContains',
			{ kind: 'jsonContains', field: 'body', value: [2] } as Where,
			[1],
		],
		[
			'between',
			{
				kind: 'range',
				operator: 'between',
				field: 'body',
				value: { lower: [1, 2], upper: [1, 2] },
			} as Where,
			[1],
		],
	])(
		'compares an array as one document: %s',
		async (_name, where, expected) => {
			expect(await ids(where)).toEqual(expected);
		},
	);

	it.each<[string, Where, number[]]>([
		['array text', eq('body', '[1,2]'), [1]],
		['object text', eq('body', '{"a":[1,2]}'), [2]],
		['string text', eq('body', '"x"'), [3]],
		['text in a list', inArray('body', ['[1,2]', '"x"']), [1, 3]],
		['an object', eq('body', { a: [1, 2] }), [2]],
	])('keeps the meaning of %s', async (_name, where, expected) => {
		expect(await ids(where)).toEqual(expected);
	});

	it('keeps an array of a PostgreSQL array column as an array', async () => {
		expect(await ids(eq('labels', ['a', 'b']))).toEqual([1]);
	});

	it('publishes the document that it binds', async () => {
		const query = (await orm)
			.select('docs')
			.columns(['id'])
			.where(and(eq('body', [1, 2]), inArray('body', [[1, 2], { a: 1 }])));
		const { sql, params } = query.dump();
		expect(sql).toBe(
			`SELECT docs.id FROM ${SCHEMA}.docs WHERE docs.body = $1 AND docs.body = ANY ($2)`,
		);
		expect(params).toEqual(['[1,2]', ['[1,2]', { a: 1 }]]);
	});

	it('applies in CASE, UPDATE and NQL', async () => {
		const scoped = await orm;
		expect(
			await scoped
				.select('docs')
				.columns([
					'id',
					caseWhen(eq('body', [1, 2]), literal('y'))
						.else(literal('n'))
						.as('hit'),
				])
				.where(inArray('id', [1, 2]))
				.orderBy('id')
				.all(),
		).toEqual([
			{ id: 1, hit: 'y' },
			{ id: 2, hit: 'n' },
		]);
		expect(
			await scoped
				.update('docs')
				.set({ labels: ['a', 'b'] as unknown as string })
				.where(eq('body', [1, 2]))
				.returning(['id'])
				.execute(),
		).toEqual([{ id: 1 }]);
		const value = [1, 2];
		expect(
			await scoped.nql`docs | where body = ${value} | select id`.all(),
		).toEqual([{ id: 1 }]);
		expect(
			await scoped.nql`docs | where body in (${[value]}) | select id`.all(),
		).toEqual([{ id: 1 }]);
		expect(
			await scoped.nql`docs | where body @> ${[2]} | select id`.all(),
		).toEqual([{ id: 1 }]);
		expect(
			await scoped.nql`docs | where json_extract(body, 'a') = ${value} | select id`.all(),
		).toEqual([{ id: 2 }]);
		expect(
			await scoped.nql`docs | select id, body | bind d
d | where body = ${value} | select id`.all(),
		).toEqual([{ id: 1 }]);
	});

	it.each<[string, () => Where]>([
		['eq', () => eq('body', new Set([1]))],
		['inArray', () => inArray('body', [new Set([1])])],
	])('refuses a Set, which has no JSON form: %s', async (_name, where) => {
		await expect(ids(where())).rejects.toThrow(
			"column 'body' requires JSON data. Set has no JSON representation.",
		);
	});
});
