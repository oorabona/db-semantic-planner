/**
 * @module agg-joined-col.test
 * Tests for AGG-JOINED-COL: aggregate shortcuts handle dotted column refs
 * on JOINed tables correctly.
 *
 * Bug: count('callee_calls.id') produced COUNT("symbols"."callee_calls.id")
 *      because buildAggregate() passed the dotted string to columnRef() as-is.
 *
 * Fix: buildAggregate() now splits on '.' — producing COUNT("callee_calls"."id").
 *
 * Scenarios:
 *   SC-01: count() with dotted column ref → COUNT("rel"."col")
 *   SC-02: min() with dotted column ref → MIN("rel"."col")
 *   SC-03: HAVING with dotted aggregate → HAVING COUNT(...) > $1
 *   SC-06: fn('count', ref('rel.col')) still works (INV-01)
 */

import {
	cast,
	count,
	createOrm,
	distinct,
	ExpressionRef,
	eq,
	exprRef,
	fn,
	gt,
	max,
	min,
	ref,
	schema,
	sum,
} from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ── helpers ──────────────────────────────────────────────────────────────────

const db = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		file_id: ref('files', { as: 'file', inverse: 'symbols' }),
	},
	files: {
		id: { type: 'integer', primaryKey: true },
		path: { type: 'text' },
	},
	calls: {
		id: { type: 'integer', primaryKey: true },
		callee_id: ref('symbols', { as: 'callee', inverse: 'callee_calls' }),
	},
} as const);
const orm = createOrm({
	schema: db,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
});

// ── SC-01: count() with dotted column ref ─────────────────────────────────

describe('SC-01: count(dotted.col) produces COUNT("rel"."col")', () => {
	it('count("callee_calls.id") emits COUNT(callee_calls.id) NOT COUNT("symbols"."callee_calls.id")', () => {
		const { sql, params } = orm
			.select('symbols')
			.columns(['id'])
			.join('callee_calls')
			.count('callee_calls.id', 'call_count')
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.id, count(callee_calls.id) AS call_count FROM symbols JOIN calls AS callee_calls ON symbols.id = callee_calls.callee_id',
			params: [],
		});
	});
});

// ── SC-02: min() with dotted column ref ──────────────────────────────────

describe('SC-02: min(dotted.col) produces MIN("rel"."col")', () => {
	it('min("file.path") emits MIN(file.path) NOT MIN("symbols"."file.path")', () => {
		const { sql, params } = orm
			.select('symbols')
			.columns(['id'])
			.join('file')
			.min('file.path', 'min_path')
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.id, min(file.path) AS min_path FROM symbols JOIN files AS file ON symbols.file_id = file.id',
			params: [],
		});
	});
});

// ── SC-03: HAVING with dotted aggregate ──────────────────────────────────

describe('SC-03: HAVING with dotted aggregate col', () => {
	it('having decision with dotted function field contains HAVING COUNT(callee_calls.id) > $1', () => {
		const { sql, params } = orm
			.select('symbols')
			.columns(['id'])
			.join('callee_calls')
			.groupBy(['id'])
			.count('callee_calls.id', 'call_count')
			.having(gt('call_count', 10))
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.id, count(callee_calls.id) AS call_count FROM symbols JOIN calls AS callee_calls ON symbols.id = callee_calls.callee_id GROUP BY symbols.id HAVING count(callee_calls.id) > $1',
			params: [10],
		});
	});
});

// ── SC-06: fn('count', ref('rel.col')) still works (INV-01) ───────────────

describe('SC-06: fn("count", ref("rel.col")) still works (invariant)', () => {
	it('fn("count", exprRef("callee_calls.id")) emits count(callee_calls.id)', () => {
		const { sql, params } = orm
			.select('symbols')
			.join('callee_calls')
			.columns([fn('count', exprRef('callee_calls.id')).as('cnt')])
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT count(callee_calls.id) AS cnt FROM symbols JOIN calls AS callee_calls ON symbols.id = callee_calls.callee_id',
			params: [],
		});
	});
});

// ── #1920: the aggregate helpers as expressions ──────────────────────────

describe('count(), sum(), avg(), min() and max() as expressions (#1920)', () => {
	const fileJoin =
		'FROM symbols JOIN files AS file ON symbols.file_id = file.id';
	const cases: readonly {
		readonly label: string;
		readonly query: () => { dump(): { sql: string; params: unknown } };
		readonly sql: string;
		readonly params: readonly unknown[];
	}[] = [
		{
			label: 'a root column that the joined table also has',
			query: () =>
				orm
					.select('symbols')
					.join('file')
					.columns([count('id').as('n')]),
			sql: `SELECT count(symbols.id) AS n ${fileJoin}`,
			params: [],
		},
		{
			label: "the builder's count of that column",
			query: () => orm.select('symbols').join('file').count('id', 'n'),
			sql: `SELECT count(symbols.id) AS n ${fileJoin}`,
			params: [],
		},
		{
			label: 'fn() leaves that column bare',
			query: () =>
				orm
					.select('symbols')
					.join('file')
					.columns([fn('count', exprRef('id')).as('n')]),
			sql: `SELECT count(id) AS n ${fileJoin}`,
			params: [],
		},
		{
			label: 'a ColumnRef of the joined table',
			query: () =>
				orm
					.select('symbols')
					.join('file')
					.columns([min(orm.tables.files.path).as('m')]),
			sql: `SELECT min(file.path) AS m ${fileJoin}`,
			params: [],
		},
		{
			label: 'a ColumnRef reached through the relation',
			query: () =>
				orm
					.select('symbols')
					.join('file')
					.columns([max(orm.tables.symbols.file.path).as('m')]),
			sql: `SELECT max(file.path) AS m ${fileJoin}`,
			params: [],
		},
		{
			label: 'an explicit join alias',
			query: () =>
				orm
					.select('symbols')
					.join('file', { as: 'f' })
					.columns([min('f.path').as('m')]),
			sql: 'SELECT min(f.path) AS m FROM symbols JOIN files AS f ON symbols.file_id = f.id',
			params: [],
		},
		{
			label: 'two hops through the emitted range alias',
			query: () =>
				orm
					.select('calls')
					.join('callee.file')
					.columns([min('callee_file.path').as('m')]),
			sql: 'SELECT min(callee_file.path) AS m FROM calls JOIN symbols AS callee ON calls.callee_id = callee.id JOIN files AS callee_file ON callee.file_id = callee_file.id',
			params: [],
		},
		{
			label: 'DISTINCT and an alias in having, orderBy and cast',
			query: () =>
				orm
					.select('symbols')
					.columns([
						'file_id',
						cast(count(distinct('id')).as('ids'), 'integer').as('c'),
					])
					.groupBy(['file_id'])
					.having(count(distinct('id')).as('ids').gt(1))
					.orderBy(sum(distinct('id')).as('total'), 'desc'),
			sql: 'SELECT symbols.file_id, CAST(count(DISTINCT symbols.id) AS integer) AS c FROM symbols GROUP BY symbols.file_id HAVING count(DISTINCT symbols.id) > $1 ORDER BY sum(DISTINCT symbols.id) DESC',
			params: [1],
		},
	];

	it.each(cases)('$label', (c) => {
		const { sql, params } = c.query().dump();
		expect({ sql, params }).toEqual({ sql: c.sql, params: c.params });
	});

	it('keeps the alias of a named aggregate equal to an unnamed one, for ORDER BY', () => {
		for (const columns of [
			[count(), count().as('count')],
			[count().as('count'), count()],
		]) {
			const { sql, params } = orm
				.select('symbols')
				.columns(columns)
				.orderBy('count')
				.dump();
			expect({ sql, params }).toEqual({
				sql: 'SELECT count(*) AS count FROM symbols ORDER BY count ASC',
				params: [],
			});
		}
	});

	it('orders by the alias of an aggregate read through js', () => {
		const { sql, params } = orm
			.select('symbols')
			.columns([count().as('n', { js: 'number' })])
			.orderBy('n', 'desc')
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT count(*) AS n FROM symbols ORDER BY n DESC',
			params: [],
		});
	});

	it('applies the default filter of the related table inside a FILTER, unless disabled', () => {
		const filtered = createOrm({
			schema: schema(
				{
					users: { id: { type: 'integer', primaryKey: true } },
					posts: {
						id: { type: 'integer', primaryKey: true },
						title: 'text',
						hidden: 'boolean',
						authorId: ref('users', { as: 'author', inverse: 'posts' }),
					},
				},
				undefined,
				{ defaultFilters: { posts: eq('hidden', false) } },
			),
			adapter: createPgCompileOnlyAdapter(),
		});
		const column = () => count().filter(eq('posts.title', 'x')).as('n');
		const active = filtered.select('users').columns([column()]).dump();
		expect({ sql: active.sql, params: active.params }).toEqual({
			sql: 'SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0."authorId" AND posts_exists_0.hidden = $2 AND posts_exists_0.title = $1)) AS n FROM users',
			params: ['x', false],
		});
		const disabled = filtered
			.withoutDefaultFilters()
			.select('users')
			.columns([column()])
			.dump();
		expect({ sql: disabled.sql, params: disabled.params }).toEqual({
			sql: 'SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0."authorId" AND posts_exists_0.title = $1)) AS n FROM users',
			params: ['x'],
		});
	});

	it('refuses an aggregate operand whose extra arguments would be dropped', () => {
		const intent = {
			kind: 'aggregate',
			function: 'string_agg',
			field: 'path',
			extraArgs: [', '],
		} as const;
		expect(() =>
			orm
				.select('files')
				.orderBy(new ExpressionRef(intent as never), 'asc')
				.dump(),
		).toThrow(
			'string_agg() with extra arguments is not supported as an operand; its arguments would be dropped.',
		);
	});
});
