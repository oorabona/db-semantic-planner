/**
 * #1916, #1964: a filter on a declared jsonb column compares JSON documents, by the
 * rule that writes follow. A native json column has no equality: only the value
 * bound for it is checked.
 */

import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	and,
	any,
	batchValues,
	caseWhen,
	cast,
	createOrm,
	eq,
	existsSubquery,
	exprRef,
	fn,
	gt,
	inArray,
	inSubquery,
	isDistinctFrom,
	literal,
	max,
	neq,
	not,
	op,
	param,
	ref,
	schema,
	type WhereIntent,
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
		cells: { type: 'jsonb', dbType: 'jsonb[]', nullable: true },
		listed: {
			type: 'jsonb',
			dbType: `${SCHEMA}.json_list`,
			nullable: true,
		},
		qualified: { type: 'jsonb', dbType: 'pg_catalog.jsonb', nullable: true },
		native: { type: 'json', nullable: true },
		labels: { type: 'string', dbType: 'text[]', nullable: true },
	},
	notes: {
		id: { type: 'integer', primaryKey: true },
		docId: ref('docs', { as: 'doc', inverse: 'notes' }),
		body: { type: 'jsonb', nullable: true },
		// The root table declares this name as an array of text.
		labels: { type: 'jsonb', nullable: true },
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
		await pool.query(`CREATE DOMAIN ${SCHEMA}.json_list AS jsonb[]`);
		await pool.query(`CREATE TABLE ${SCHEMA}.docs (
			id integer PRIMARY KEY, body jsonb,
			boxed ${SCHEMA}.json_box, labels text[],
			cells jsonb[], listed ${SCHEMA}.json_list,
			native json, qualified jsonb)`);
		await pool.query(`CREATE TABLE ${SCHEMA}.notes (
			id integer PRIMARY KEY,
			doc_id integer REFERENCES ${SCHEMA}.docs, body jsonb, labels jsonb)`);
		await pool.query(`INSERT INTO ${SCHEMA}.docs (id, body, boxed, labels) VALUES
			(1, '[1, 2]', '[1, 2]', '{a,b}'),
			(2, '{"a": [1, 2]}', '{"a": 1}', NULL),
			(3, '"x"', NULL, NULL),
			(4, '[]', NULL, NULL),
			(5, '"[1,2]"', NULL, NULL),
			(6, '[null, "q\\"\\\\"]', NULL, NULL),
			(7, NULL, NULL, NULL)`);
		await pool.query(
			`UPDATE ${SCHEMA}.docs SET cells = '{1,2}', listed = '{1,2}' WHERE id = 1`,
		);
		await pool.query(
			`INSERT INTO ${SCHEMA}.notes VALUES (1, 1, '[1, 2]', '[1]'), (2, 2, '[3]', '[2]')`,
		);
		orm = makeOrm();
	});

	afterAll(async () => {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		await closeTestDb();
	});

	type Where = WhereIntent;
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
		['a domain in a list', inArray('boxed', [[1, 2]]), [1]],
		['a related row', eq('notes.body', [3]), [2]],
		['a related name of another type', eq('notes.labels', [2]), [2]],
		['any on a domain', any('boxed', [[1, 2]]), [1]],
		['not inArray with NULL', not(inArray('body', [[1, 2], null])), []],
		['gt', gt('body', [1]), [1, 2, 6]],
		['a cast value', eq('body', cast(param([1, 2]), 'jsonb')), [1]],
		['a cast empty array', eq('body', cast(param([]), 'jsonb')), [4]],
		['a cast object', eq('body', cast(param({ a: [1, 2] }), 'jsonb')), [2]],
		['a cast text', eq('body', cast(param('[1,2]'), 'jsonb')), [1]],
		[
			'a cast value in op()',
			op('=', exprRef('body'), cast(param([1, 2]), 'jsonb')) as never,
			[1],
		],
		[
			'an IN intent that is negated',
			{
				kind: 'in',
				field: 'body',
				values: [[1, 2], []],
				not: true,
			} as unknown as Where,
			[2, 3, 5, 6],
		],
		[
			'jsonContains reversed',
			{
				kind: 'jsonContains',
				field: 'body',
				value: [1, 2, 3],
				reversed: true,
			} as Where,
			[1, 4],
		],
		[
			'an empty JSON path',
			{
				kind: 'comparison',
				field: 'body',
				operator: 'eq',
				value: [1, 2],
				jsonPath: [],
			} as unknown as Where,
			[1],
		],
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
				value: { lower: [1], upper: [1, 2] },
			} as Where,
			[1, 6],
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
		['text on a domain', eq('boxed', '[1,2]'), [1]],
	])('keeps the meaning of %s', async (_name, where, expected) => {
		expect(await ids(where)).toEqual(expected);
	});

	it('keeps an array of a PostgreSQL array column as an array', async () => {
		expect(await ids(eq('labels', ['a', 'b']))).toEqual([1]);
		expect(await ids(eq('cells', [1, 2]))).toEqual([1]);
		expect(await ids(eq('listed', [1, 2]))).toEqual([1]);
	});

	it('finds the arrays of a list on a PostgreSQL array column', async () => {
		const pool = await getTestPool();
		await pool.query(
			`INSERT INTO ${SCHEMA}.docs (id, labels, cells) VALUES (30, '{c}', '{3}'), (31, '{}', '{}'), (32, '{a,NULL}', NULL)`,
		);
		try {
			const scoped = await orm;
			// Arrays of different lengths cannot be the rows of one array.
			const lists = [['a', 'b'], ['c']];
			for (const where of [
				inArray('labels', lists),
				any('labels', lists),
				{ labels: { $in: lists } } as unknown as Where,
			]) {
				const { sql, params } = scoped.select('docs').where(where).dump();
				expect(sql).toBe(
					`SELECT docs.* FROM ${SCHEMA}.docs WHERE docs.labels IN ($1, $2)`,
				);
				expect(params).toEqual([['a', 'b'], ['c']]);
				expect(await ids(where)).toEqual([1, 30]);
			}
			expect(await ids(not(inArray('labels', lists)))).toEqual([31, 32]);
			expect(await ids(inArray('labels', [[]]))).toEqual([31]);
			expect(await ids(inArray('labels', []))).toEqual([]);
			expect(await ids(any('labels', []))).toEqual([]);
			expect(await ids(inArray('labels', ['{a,b}']))).toEqual([1]);
			for (const where of [
				any('cells', [[1, 2], [3]]),
				inArray('cells', [[1, 2], [3]]),
			])
				expect(await ids(where)).toEqual([1, 30]);
			// The parameters of the list follow the one that comes before it.
			const bound = scoped.nql`docs | select id, labels | bind d
d | where id > ${0} and labels in (${['a', 'b']}, ${['c']}) | select id | order by id`;
			const dumped = bound.dump();
			expect(dumped.sql).toBe(
				`WITH d AS (SELECT docs.id, docs.labels FROM ${SCHEMA}.docs) SELECT d.id FROM d WHERE d.id > $1 AND d.labels IN ($2, $3) ORDER BY d.id ASC`,
			);
			expect(dumped.params).toEqual([0, ['a', 'b'], ['c']]);
			expect(await bound.all()).toEqual([{ id: 1 }, { id: 30 }]);
			const whole = scoped.nql`docs | where labels = any(${lists}) | select id | order by id`;
			expect(whole.dump().sql).toBe(
				`SELECT docs.id FROM ${SCHEMA}.docs WHERE docs.labels IN ($1, $2) ORDER BY docs.id ASC`,
			);
			expect(await whole.all()).toEqual([{ id: 1 }, { id: 30 }]);
			const one = scoped.nql`docs | where labels in (${[['a', 'b']]}) | select id`;
			expect(one.dump().params).toEqual([['a', 'b']]);
			expect(await one.all()).toEqual([{ id: 1 }]);

			// A flat list has the text of two arrays, and 'a' is not one.
			const flat = scoped.nql`docs | where labels in (${['a', 'b']}) | select id`;
			expect(flat.dump().params).toEqual(['a', 'b']);
			await expect(flat.all()).rejects.toMatchObject({ code: '22P02' });
			// The rows of a binding before a write are read back with their types.
			const stored = scoped.nql`docs | select id, labels | bind saved
update docs set body = ${'1'} where id = ${-1} | select id | bind updated
saved | where labels in (${lists}) | select id | order by id`;
			expect(await stored.all()).toEqual([{ id: 1 }, { id: 30 }]);
			const guarded = scoped.nql`docs | select id, labels | bind saved
update docs set body = ${'1'} where id = ${-1} | select id | bind updated
saved | where labels = ${['a', null]} | select id`;
			expect(guarded.dump().sql).toBe(
				"WITH saved(id, labels) AS (SELECT NULL::integer AS id, NULL::text[] AS labels WHERE false) SELECT saved.id FROM saved WHERE saved.labels = CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END",
			);

			const negated = {
				kind: 'in',
				field: 'labels',
				values: lists,
				not: true,
			} as unknown as Where;
			expect(scoped.select('docs').where(negated).dump().sql).toBe(
				`SELECT docs.* FROM ${SCHEMA}.docs WHERE docs.labels NOT IN ($1, $2)`,
			);
			expect(await ids(negated)).toEqual([31, 32]);
			// Nothing is in an empty list, a NULL column included.
			for (const none of [any('labels', []), inArray('labels', [])]) {
				const { sql, params } = scoped.select('docs').where(none).dump();
				expect(sql).toBe(`SELECT docs.* FROM ${SCHEMA}.docs WHERE false`);
				expect(params).toEqual([]);
				expect(await ids(not(none))).toEqual([1, 2, 3, 4, 5, 6, 7, 30, 31, 32]);
			}
			expect(await ids(any('labels', [['c'], null] as never))).toEqual([30]);
			// A single param() is the whole list, here of arrays written as text.
			const texts = [param(['{a,b}', '{c}'])];
			for (const where of [
				inArray('labels', texts as never),
				{ labels: { $in: texts } } as unknown as Where,
			]) {
				const query = scoped.select('docs').where(where);
				expect(query.dump().params).toEqual(['{a,b}', '{c}']);
				expect(await ids(where)).toEqual([1, 30]);
			}
			// With a NULL in the list, an array that no element equals is neither
			// in the list nor out of it.
			expect(await ids(not(any('labels', [['c'], null] as never)))).toEqual([]);
			expect(await ids(not(inArray('labels', [['c'], null] as never)))).toEqual(
				[],
			);
			expect(await ids(inArray('labels', [['c'], null] as never))).toEqual([
				30,
			]);

			const withNull = scoped
				.select('docs')
				.where(inArray('labels', [['a', null], ['c']]))
				.dump();
			expect(withNull.params).toEqual([['a', null], ['c']]);
			expect(withNull.sql).toBe(
				`SELECT docs.* FROM ${SCHEMA}.docs WHERE docs.labels IN (CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('in list: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END, $2)`,
			);
			expect(await ids(inArray('labels', [['a', null], ['c']]))).toEqual([
				30, 32,
			]);
			expect(
				scoped
					.select('docs')
					.where(any('labels', [['a', null], ['c']]))
					.dump(),
			).toMatchObject({ sql: withNull.sql, params: withNull.params });

			// The schema that builds a nested query says that its column is an array.
			const other = createOrm({
				schema: schema({
					docs: { id: { type: 'integer', primaryKey: true }, labels: 'text' },
				}),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			for (const list of [inArray('labels', lists), any('labels', lists)]) {
				const nested = other
					.select('docs')
					.columns(['id'])
					.where(
						inSubquery('id', scoped.select('docs').columns(['id']).where(list)),
					)
					.orderBy('id');
				expect(nested.dump().params).toEqual(lists);
				expect(await nested.all()).toEqual([{ id: 1 }, { id: 30 }]);
			}

			const catalog = createOrm({
				schema: schema({
					docs: {
						id: { type: 'integer', primaryKey: true },
						labels: { type: 'text', dbType: 'pg_catalog._text' },
					},
				}),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			expect(
				await catalog
					.select('docs')
					.columns(['id'])
					.where(inArray('labels', lists as never))
					.orderBy('id')
					.all(),
			).toEqual([{ id: 1 }, { id: 30 }]);
			const computed = scoped
				.withCte('c')
				.as(
					scoped
						.select('docs')
						.columns(['id', cast(ref('labels'), 'text[]').as('v')]),
				)
				.query((cte) =>
					cte
						.select('c')
						.columns(['id'])
						.where(inArray('v', lists))
						.orderBy('id'),
				);
			expect(await computed.all()).toEqual([{ id: 1 }, { id: 30 }]);
			const highest = scoped
				.select('docs')
				.columns([max('labels').as('top')])
				.having(any('top', [['z'], ['c']]));
			expect(highest.dump().sql).toBe(
				`SELECT max(docs.labels) AS top FROM ${SCHEMA}.docs HAVING max(docs.labels) IN ($1, $2)`,
			);
			expect(await highest.all()).toEqual([{ top: ['c'] }]);

			// Every parameter is checked, not only the first one.
			const client = await pool.connect();
			try {
				await client.query('BEGIN');
				await client.query('SET LOCAL array_nulls = off');
				const off = createOrm({
					schema: db,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				await expect(
					off
						.select('docs')
						.where(inArray('labels', [['z'], ['a', null]]))
						.all(),
				).rejects.toMatchObject({
					code: '22P02',
					message:
						'invalid input syntax for type integer: "in list: SQL NULL cells were bound as text; array_nulls must be on; array length 2"',
				});
			} finally {
				await client.query('ROLLBACK');
				client.release();
			}

			// The FILTER of an aggregate that is not compiled binds no parameter.
			const top = scoped
				.select('docs')
				.columns([max('labels').filter(eq('id', 1)).as('top')])
				.having(any('top', []));
			expect(top.dump().params).toEqual([1]);
			expect(await top.all()).toEqual([]);
		} finally {
			await pool.query(`DELETE FROM ${SCHEMA}.docs WHERE id IN (30, 31, 32)`);
		}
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

	it('tells SQL NULL from the JSON null', async () => {
		const pool = await getTestPool();
		await pool.query(
			`INSERT INTO ${SCHEMA}.docs (id, body) VALUES (30, 'null')`,
		);
		try {
			expect(await ids(eq('body', 'null'))).toEqual([30]);
			expect(await ids(isDistinctFrom('body', null))).toEqual([
				1, 2, 3, 4, 5, 6, 30,
			]);
		} finally {
			await pool.query(`DELETE FROM ${SCHEMA}.docs WHERE id = 30`);
		}
	});

	it('binds a document for a native json column', async () => {
		const { sql, params } = (await orm)
			.select('docs')
			.columns(['id'])
			.where(eq('native', [1, 2]))
			.dump();
		expect(sql).toBe(
			`SELECT docs.id FROM ${SCHEMA}.docs WHERE docs.native = $1`,
		);
		expect(params).toEqual(['[1,2]']);
	});

	it('leaves an array compared with extracted text as it is', async () => {
		const value = [1, 2];
		const { params } = (await orm)
			.nql`docs | where json_extract_text(body, 'a') = ${value} | select id`.dump();
		expect(params).toEqual(['a', [1, 2]]);
	});

	it('names the column of an array that JSON cannot hold', async () => {
		await expect(ids(eq('body', [1n]))).rejects.toThrow(
			"Invalid filter: column 'body': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text",
		);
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
		expect(
			await scoped.nql`docs | select id, body as document | bind d
d | where document = ${value} | select id`.all(),
		).toEqual([{ id: 1 }]);
	});

	it('matches like on the text of a JSON value in NQL (#2000)', async () => {
		const scoped = await orm;
		const arrow = scoped.nql`docs | where body->>'a' like '[1%' | select id`;
		expect(arrow.dump().sql).toBe(
			`SELECT docs.id FROM ${SCHEMA}.docs WHERE docs.body ->> $1 LIKE $2`,
		);
		expect(arrow.dump().params).toEqual(['a', '[1%']);
		expect(await arrow.all()).toEqual([{ id: 2 }]);
		expect(
			await scoped.nql`docs | where json_extract_text(body, 'a') like '%2]' | select id`.all(),
		).toEqual([{ id: 2 }]);
		expect(() =>
			scoped.nql`docs | where body->'a' like '[1%' | select id`.dump(),
		).toThrow(
			'like matches text, and -> gives a JSON value. Extract the text with ->> or json_extract_text().',
		);
	});

	it('matches like along two keys and with an interpolated pattern (#2000)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`INSERT INTO ${SCHEMA}.docs (id, body) VALUES (40, '{"a": {"b": "xyz"}}'), (41, '{"a": {"b": "abc"}}')`,
		);
		try {
			const scoped = await orm;
			const nested = scoped.nql`docs | where body->'a'->>'b' like 'x%' | select id`;
			expect(nested.dump().sql).toBe(
				`SELECT docs.id FROM ${SCHEMA}.docs WHERE (docs.body -> $1) ->> $2 LIKE $3`,
			);
			expect(nested.dump().params).toEqual(['a', 'b', 'x%']);
			expect(await nested.all()).toEqual([{ id: 40 }]);
			const pattern = 'a%';
			const bound = scoped.nql`docs | where body->'a'->>'b' like ${pattern} | select id`;
			expect(bound.dump().params).toEqual(['a', 'b', 'a%']);
			expect(await bound.all()).toEqual([{ id: 41 }]);
			const key = 'a';
			const keyed = scoped.nql`docs | where json_extract_text(body, ${key}, 'b') like 'x%' | select id`;
			expect(keyed.dump().sql).toBe(
				`SELECT docs.id FROM ${SCHEMA}.docs WHERE (docs.body -> $1) ->> $2 LIKE $3`,
			);
			expect(keyed.dump().params).toEqual(['a', 'b', 'x%']);
			expect(await keyed.all()).toEqual([{ id: 40 }]);
			expect(() =>
				scoped.nql`docs | where json_extract(body, 'a') like '[1%' | select id`.dump(),
			).toThrow(
				'like matches text, and json_extract() gives a JSON value. Extract the text with ->> or json_extract_text().',
			);
		} finally {
			await pool.query(`DELETE FROM ${SCHEMA}.docs WHERE id IN (40, 41)`);
		}
	});

	it('reads a related column that the root table does not have', async () => {
		const rows = await (await orm)
			.select('notes')
			.columns(['id'])
			.where(inArray('doc.boxed', [[1, 2]]))
			.all();
		expect(rows).toEqual([{ id: 1 }]);
	});

	it('deletes the rows of one document', async () => {
		const pool = await getTestPool();
		await pool.query(
			`INSERT INTO ${SCHEMA}.docs (id, body) VALUES (20, '[7]'), (21, '7')`,
		);
		try {
			const deleted = await (await orm)
				.delete('docs')
				.where(inArray('body', [[7]]))
				.returning(['id'])
				.execute();
			expect(deleted).toEqual([{ id: 20 }]);
		} finally {
			await pool.query(`DELETE FROM ${SCHEMA}.docs WHERE id IN (20, 21)`);
		}
	});

	it('stores a cast array as one document', async () => {
		const pool = await getTestPool();
		try {
			expect(
				await (await orm)
					.insert('docs')
					.values({ id: 40, body: cast(param([]), 'jsonb') as never })
					.returning(['id', 'body'])
					.execute(),
			).toEqual([{ id: 40, body: [] }]);
		} finally {
			await pool.query(`DELETE FROM ${SCHEMA}.docs WHERE id = 40`);
		}
	});

	it('selects a cast array as one document', async () => {
		expect(
			await (await orm)
				.select('docs')
				.columns(['id', cast(param([1, 2]), 'jsonb').as('value')])
				.where(eq('id', 1))
				.all(),
		).toEqual([{ id: 1, value: [1, 2] }]);
	});

	it('keeps an array cast to an SQL array', async () => {
		const { params } = (await orm)
			.select('docs')
			.where(eq('cells', cast(param([1, 2]), 'jsonb[]')))
			.dump();
		expect(params).toEqual([[1, 2]]);
	});

	it.each<[string, Where, unknown[]]>([
		['eq', eq('doc', [1, 2]), [{ doc: [1, 2] }]],
		['eq with an empty array', eq('doc', []), [{ doc: [] }]],
		['inArray', inArray('doc', [[1, 2], [9]]), [{ doc: [1, 2] }]],
	])('compares a column of batchValues(): %s', async (_name, where, rows) => {
		for (const type of ['jsonb', 'pg_catalog.jsonb'])
			expect(
				await (await orm)
					.from(batchValues([[[1, 2], [], {}]], ['doc'], [type]))
					.where(where)
					.all(),
			).toEqual(rows);
	});

	it('compares a computed output with a document', async () => {
		const scoped = await orm;
		const value = [1, 2];
		const rows = [{ id: 2 }];
		expect(
			await scoped.nql`docs | select id, json_extract(body, 'a') as doc | bind d
d | where doc = ${value} | select id`.all(),
		).toEqual(rows);
		expect(
			await scoped.nql`docs | select id, json_path(body, 'a') as doc | bind d
d | where doc in (${value}, ${[]}) | select id`.all(),
		).toEqual(rows);
		expect(
			await scoped.nql`docs | select id, json_extract(body, 'a') as doc | bind d
d | bind e
e | select id, doc as renamed | bind f
f | where renamed = ${value} | select id`.all(),
		).toEqual(rows);
		expect(
			await scoped
				.withCte('d')
				.as(
					scoped
						.select('docs')
						.columns(['id', cast(exprRef('body'), 'jsonb').as('doc')]),
				)
				.query((from) =>
					from.select('d').columns(['id']).where(eq('doc', value)),
				)
				.all(),
		).toEqual([{ id: 1 }]);
	});

	it('binds a document for a json column of batchValues() and a json cast', async () => {
		const scoped = await orm;
		expect(
			scoped
				.from(batchValues([[[1, 2]]], ['doc'], ['json']))
				.where(eq('doc', []))
				.dump().params,
		).toEqual([['[1,2]'], '[]']);
		expect(
			scoped
				.withCte('d')
				.as(
					scoped
						.select('docs')
						.columns(['id', cast(exprRef('body'), 'json').as('doc')]),
				)
				.query((from) => from.select('d').columns(['id']).where(eq('doc', [])))
				.dump().params,
		).toEqual(['[]']);
		expect(
			scoped
				.select('docs')
				.where(eq('native', cast(param([]), 'json')))
				.dump().params,
		).toEqual(['[]']);
	});

	it('compares the columns of a joined batchValues()', async () => {
		const joined = async (doc: unknown) =>
			(await orm)
				.select('docs')
				.columns(['id'])
				.join(
					batchValues(
						[
							[1, 4],
							[[1, 2], []],
						],
						['id', 'doc'],
						['integer', 'jsonb'],
						{ alias: 'b' },
					),
					{ on: and(eq('docs.id', exprRef('b.id')), eq('b.doc', doc)) },
				)
				.all();
		expect(await joined([])).toEqual([{ id: 4 }]);
		expect(await joined(cast(param([]), 'jsonb'))).toEqual([{ id: 4 }]);
		expect(await joined(cast(param([1, 2]), 'jsonb'))).toEqual([{ id: 1 }]);
	});

	it('compares an output that both parts of recursive() cast', async () => {
		const scoped = await orm;
		const known = <const C extends string>(column: C) =>
			cast(exprRef(column), 'jsonb').as('doc');
		// Returns jsonb, which the compiler does not know.
		const opaque = <const C extends string>(column: C) =>
			fn('jsonb_strip_nulls', exprRef(column)).as('doc');
		const walk = (base: typeof known, step: typeof known) =>
			scoped
				.recursive('walk', {
					base: scoped
						.select('docs')
						.columns([
							'id',
							base('body'),
							cast(literal(1), 'integer').as('depth'),
						])
						.where(inArray('id', [1, 4])),
					step: scoped
						.select('walk' as never)
						.columns([
							'id',
							step('doc'),
							op('+', exprRef('depth'), literal(1)).as('depth'),
						]),
					maxDepth: 2,
				})
				.columns(['id', 'depth'])
				.where(eq('doc', []))
				.orderBy('depth');
		expect(await walk(known, known).all()).toEqual([
			{ id: 4, depth: 1 },
			{ id: 4, depth: 2 },
		]);
		// A part of unknown type leaves the output unknown.
		for (const query of [walk(known, opaque), walk(opaque, known)]) {
			expect(query.dump().params).toEqual([[1, 4], 2, []]);
			// PostgreSQL accepts the query and reads the array as `{}`.
			expect(await query.all()).toEqual([]);
		}
	});

	it('compares an extraction that a flat projection relays', async () => {
		const scoped = await orm;
		const value: unknown[] = [1, 2];
		expect(
			await scoped.nql`docs | select id, json_extract(body, 'a') as body | bind docs
notes | select id, doc.body as document | flat | bind enriched
enriched | where document = ${value} | select id`.all(),
		).toEqual([{ id: 2 }]);
		// The relayed column stays an SQL array: its NULL cells are checked.
		const cells: unknown[] = [1, null];
		const relayed = scoped.nql`docs | select id, cells | bind docs
notes | select id, doc.cells as document | flat | bind enriched
enriched | where document = ${cells} | select id`.dump();
		expect(relayed.params).toEqual([[1, null]]);
		expect(relayed.sql).toBe(
			`WITH docs AS (SELECT docs.id, docs.cells FROM ${SCHEMA}.docs), enriched AS (SELECT notes.id, doc.cells AS document FROM ${SCHEMA}.notes JOIN docs AS doc ON notes.doc_id = doc.id) SELECT enriched.id FROM enriched WHERE enriched.document = CASE WHEN CASE WHEN NOT ((CAST($1 AS jsonb[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS jsonb[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END`,
		);
	});

	it('keeps an output cast to an SQL array', async () => {
		const scoped = await orm;
		expect(
			scoped
				.withCte('d')
				.as(
					scoped
						.select('docs')
						.columns(['id', cast(exprRef('cells'), 'jsonb[]').as('doc')]),
				)
				.query((from) =>
					from
						.select('d')
						.columns(['id'])
						.where(eq('doc', [1, 2])),
				)
				.dump().params,
		).toEqual([[1, 2]]);
	});

	it('names the type of a cast whose array JSON cannot hold', async () => {
		await expect(ids(eq('body', cast(param([1n]), 'jsonb')))).rejects.toThrow(
			"Invalid cast: type 'jsonb': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text",
		);
		await expect(ids(eq(cast(exprRef('body'), 'jsonb'), [1n]))).rejects.toThrow(
			"Invalid filter: type 'jsonb': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text",
		);
		await expect(
			ids(eq(cast(exprRef('body'), 'jsonb'), new Set([1]))),
		).rejects.toThrow(
			"Invalid filter: type 'jsonb' requires JSON data. Set has no JSON representation. Pass [...value] as JSON data.",
		);
		const nothing = Object.assign([1], { toJSON: () => undefined });
		await expect(
			ids(eq('native', cast(param(nothing), 'json'))),
		).rejects.toThrow(
			"Invalid cast: type 'json': the array cannot be serialised as JSON (JSON.stringify did not return text); pass JSON text",
		);
	});

	it('leaves an extracted text output as it is', async () => {
		const { params } = (await orm)
			.nql`docs | select id, json_extract_text(body, 'a') as doc | bind d
d | where doc = ${[1, 2]} | select id`.dump();
		expect(params).toEqual(['a', [1, 2]]);
		const path = (await orm)
			.nql`docs | select id, json_path_text(body, 'a') as doc | bind d
d | where doc = ${[1, 2]} | select id`.dump();
		expect(path.params.at(-1)).toEqual([1, 2]);
	});

	it.each([
		['does not declare', undefined],
		['declares as an array of text', { type: 'string', dbType: 'text[]' }],
	] as const)(
		'prefers the inner model for a column that the outer one %s',
		async (_name, labels) => {
			const outer = schema({
				docs: { id: { type: 'integer', primaryKey: true } },
				notes: {
					id: { type: 'integer', primaryKey: true },
					...(labels && { labels }),
				},
			} as const);
			const outerOrm = createOrm({
				schema: outer,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const notes = (await orm).select('notes');
			const read = (label: unknown[]) =>
				outerOrm
					.select('docs')
					.columns(['id'])
					.where(
						and(eq('id', 1), existsSubquery(notes.where(eq('labels', label)))),
					);
			expect(read([]).dump().params).toEqual([1, '[]']);
			expect(await read([1]).all()).toEqual([{ id: 1 }]);
			expect(await read([9]).all()).toEqual([]);
		},
	);

	it('keeps an array of text that the outer model declares as JSON', async () => {
		const outer = schema({
			docs: { id: { type: 'integer', primaryKey: true }, labels: 'jsonb' },
		} as const);
		const query = createOrm({ schema: outer, adapter: await getTestAdapter() })
			.withSchema(SCHEMA)
			.select('docs')
			.columns(['id'])
			.where(
				and(
					eq('id', 1),
					existsSubquery(
						(await orm).select('docs').where(eq('labels', ['a', 'b'])),
					),
				),
			);
		expect(query.dump().params).toEqual([1, ['a', 'b']]);
		expect(await query.all()).toEqual([{ id: 1 }]);
	});

	it('uses the model of the inner query in existsSubquery()', async () => {
		const outer = schema({
			docs: { id: { type: 'integer', primaryKey: true }, body: 'jsonb' },
		});
		const outerOrm = createOrm({
			schema: outer,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const notes = (await orm).select('notes');
		const read = (body: unknown, label: unknown) =>
			outerOrm
				.select('docs')
				.columns(['id'])
				.where(
					and(
						eq('body', [1, 2]),
						existsSubquery(notes.where(eq('body', body))),
						existsSubquery(notes.where(inArray('labels', [label]))),
					),
				);
		const { sql, params } = read([1, 2], [1]).dump();
		expect(sql).toBe(
			`SELECT docs.id FROM ${SCHEMA}.docs WHERE docs.body = $1 AND EXISTS (SELECT 1 FROM ${SCHEMA}.notes AS notes_sq WHERE notes_sq.body = $2) AND EXISTS (SELECT 1 FROM ${SCHEMA}.notes AS notes_sq_1 WHERE notes_sq_1.labels = ANY ($3))`,
		);
		expect(params).toEqual(['[1,2]', '[1,2]', ['[1]']]);
		expect(await read([1, 2], [1]).all()).toEqual([{ id: 1 }]);
		expect(await read([9], [1]).all()).toEqual([]);
		expect(await read([1, 2], [9]).all()).toEqual([]);
	});

	it('leaves the array of op() and a lone param() in a list', async () => {
		const scoped = await orm;
		const path = op('#>', exprRef('body'), param(['a']));
		expect(
			await scoped
				.select('docs')
				.columns(['id', path.as('found')])
				.where(eq('id', 2))
				.all(),
		).toEqual([{ id: 2, found: [1, 2] }]);
		expect(
			scoped
				.select('docs')
				.where(inArray('body', [param([1, 2])]))
				.dump().params,
		).toEqual([[1, 2]]);
	});

	it.each<[string, Where, unknown]>([
		['a nested array', eq('body', [[1, 2]]), '[[1,2]]'],
		['a type named with its schema', eq('qualified', [1, 2]), '[1,2]'],
		[
			'an array with toJSON',
			eq('body', Object.assign([1], { toJSON: () => ({ a: 1 }) })),
			'{"a":1}',
		],
	])('binds one document for %s', async (_name, where, expected) => {
		const { params } = (await orm).select('docs').where(where).dump();
		expect(params).toEqual([expected]);
	});

	it('refuses an array whose toJSON returns nothing', async () => {
		const value = Object.assign([1], { toJSON: () => undefined });
		await expect(ids(eq('body', value))).rejects.toThrow(
			/^Invalid filter: column 'body': the array cannot be serialised as JSON /,
		);
	});

	it('checks the elements of an SQL array with an empty JSON path', async () => {
		const where = {
			kind: 'comparison',
			field: 'labels',
			operator: 'eq',
			value: [null],
		};
		const dump = async (condition: object) => {
			const { sql, params } = (await orm)
				.select('docs')
				.where(condition as Where)
				.dump();
			return { sql, params };
		};
		expect(await dump({ ...where, jsonPath: [] })).toEqual(await dump(where));
	});

	it('refuses a Set for a domain', async () => {
		await expect(ids(eq('boxed', new Set([1])))).rejects.toThrow(
			"column 'boxed' requires JSON data. Set has no JSON representation.",
		);
	});

	it.each<[string, string, () => Where]>([
		['Set', 'eq', () => eq('body', new Set([1]))],
		['Set', 'inArray', () => inArray('body', [new Set([1])])],
		['Set', 'any', () => any('body', [new Set([1])])],
		['Map', 'eq', () => eq('body', new Map())],
		['Map', 'inArray', () => inArray('body', [new Map()])],
	])('refuses a %s, which has no JSON form: %s', async (kind, _name, where) => {
		await expect(ids(where())).rejects.toThrow(
			`column 'body' requires JSON data. ${kind} has no JSON representation.`,
		);
	});
});
