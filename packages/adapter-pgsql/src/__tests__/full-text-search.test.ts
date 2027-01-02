/**
 * Full-Text Search Integration Tests (FR-5)
 *
 * Tests fullTextSearch() and textScore() helpers from @dbsp/core using the
 * compile-only adapter with the full intent pipeline.
 *
 * Every compiled query goes through a model-carrying ORM (`createOrm` with
 * `createPgCompileOnlyAdapter({ model })`) and `.dump()`.
 */

import {
	and,
	boolFn,
	caseWhen,
	cast,
	createHookManager,
	createOrm,
	ExpressionRef,
	eq,
	exists,
	exprRef,
	fn,
	fullTextSearch,
	InvalidOperationError,
	inSubquery,
	literal,
	NotYetSupportedError,
	namedArg,
	not,
	op,
	or,
	outerRef,
	param,
	rangeContainedBy,
	rangeContains,
	rangeOverlaps,
	ref,
	schema,
	sql,
	star,
	subquery,
	textScore,
} from '@dbsp/core';
import type { CompiledNqlQuery, QueryIntent, WhereIntent } from '@dbsp/types';
import { issueValue, NQL_EXPRESSION_IDENTITY } from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const symbolsDb = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		symbol_id: 'integer',
		name: 'text',
		doc: 'text',
	},
});
const symbolsOrm = createOrm({
	schema: symbolsDb,
	adapter: createPgCompileOnlyAdapter({ model: symbolsDb.model }),
});

// ---------------------------------------------------------------------------
// textScore()
// ---------------------------------------------------------------------------

describe('textScore', () => {
	it('accepts a custom key field', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.columns([textScore('symbol_id').as('s')])
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT paradedb.score(symbol_id) AS s FROM symbols',
			params: [],
		});
	});

	it('can be used in ORDER BY (DESC)', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.orderBy(textScore(), 'desc')
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.* FROM symbols ORDER BY paradedb.score(id) DESC',
			params: [],
		});
	});

	it('can be used in ORDER BY (ASC)', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.orderBy(textScore(), 'asc')
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.* FROM symbols ORDER BY paradedb.score(id) ASC',
			params: [],
		});
	});
});

// ---------------------------------------------------------------------------
// fullTextSearch()
// ---------------------------------------------------------------------------

describe('fullTextSearch', () => {
	it('keeps a search operator alongside an ordinary AND child', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.where(and(eq('id', 1), op('@@@', exprRef('symbols.name'), param('x'))))
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.* FROM symbols WHERE symbols.id = $1 AND symbols.name @@@ $2',
			params: [1, 'x'],
		});
	});

	it('keeps predicate expressions and grouping in nested AND and OR arrays', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.where(
				and([
					op('>', exprRef('id'), param(1)),
					or([
						eq('name', 'exact'),
						boolFn('starts_with', 'name', param('pre')),
					]),
				]),
			)
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.* FROM symbols WHERE symbols.id > $1 AND (symbols.name = $2 OR starts_with(symbols.name, $3))',
			params: [1, 'exact', 'pre'],
		});
	});

	it('keeps scalar and composed predicates in a variadic OR', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.where(
				or(
					op('=', exprRef('id'), param(1)),
					op(
						'AND',
						op('>', exprRef('id'), param(10)),
						op('=', exprRef('name'), param('exact')),
					),
				),
			)
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.* FROM symbols WHERE symbols.id = $1 OR symbols.id > $2 AND symbols.name = $3',
			params: [1, 10, 'exact'],
		});
	});

	it('keeps a comparison predicate under NOT', () => {
		const { sql, params } = symbolsOrm
			.select('symbols')
			.where(not(op('>', exprRef('id'), param(10))))
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT symbols.* FROM symbols WHERE NOT (symbols.id > $1)',
			params: [10],
		});
	});

	it('tableAlias is required — the provided alias is used as LHS of @@@', () => {
		// Bug 3 fix: tableAlias no longer defaults to 't0'.
		// The root table in a standard query has no alias, so the caller must pass
		// the actual table name (or explicit alias) for the @@@ operator.
		const expr = fullTextSearch({
			query: 'hello',
			tableAlias: 'symbols',
			fields: [{ name: 'name', boost: 1.0 }],
		});
		expect(expr.intent).toEqual({
			kind: 'operation',
			name: 'textSearch',
			row: { kind: 'ref', column: 'symbols.*' },
			fields: [
				{ name: 'name', boost: 1, words: { kind: 'param', value: 'hello' } },
			],
		});
	});

	it('resolves tableAlias as a whole-row binding, never a same-named column', () => {
		const model = schema({
			documents: {
				id: { type: 'integer', primaryKey: true },
				doc: 'text',
			},
		}).model;
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({
				model,
				dbCasing: 'snake_case',
			}),
		});

		const query = orm
			.select('documents')
			.where(
				fullTextSearch({
					query: 'database',
					tableAlias: 'documents',
					fields: [{ name: 'doc', boost: 1 }],
				}),
			)
			.dump();

		// Before the whole-row path this attempted declaredColumn(documents,
		// documents), which is absent from this physical model and throws.
		expect(normalizeSQL(query.sql)).toContain('documents.* @@@');
	});
});

// ---------------------------------------------------------------------------
// fullTextSearch + textScore combined
// ---------------------------------------------------------------------------

describe('fullTextSearch + textScore combined', () => {
	const fts = (query: string, fields: { name: string; boost: number }[]) =>
		fullTextSearch({ query, fields, tableAlias: 'symbols' });
	const orderedSearch = (
		query: string,
		fields: { name: string; boost: number }[],
	) =>
		symbolsOrm
			.select('symbols')
			.columns([star(), textScore().as('score')])
			.where(fts(query, fields))
			.orderBy(textScore(), 'desc');

	it('produces correct SELECT + WHERE + ORDER BY with exact SQL structure', () => {
		const { sql, params } = orderedSearch('typescript', [
			{ name: 'name', boost: 3.0 },
			{ name: 'doc', boost: 1.0 },
		]).dump();
		expect({ sql, params }).toEqual({
			sql: "SELECT *, paradedb.score(id) AS score FROM symbols WHERE symbols.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(3, paradedb.parse(field => 'name', query_string => $1)), paradedb.boost(1, paradedb.parse(field => 'doc', query_string => $2))]) ORDER BY paradedb.score(id) DESC",
			params: ['typescript', 'typescript'],
		});
	});

	it('produces correct 5-field query matching the spec target SQL structure', () => {
		const { sql, params } = orderedSearch('hello', [
			{ name: 'name_searchable', boost: 3.0 },
			{ name: 'name', boost: 1.0 },
			{ name: 'signature', boost: 1.5 },
			{ name: 'doc_searchable', boost: 1.0 },
			{ name: 'llm_description', boost: 2.0 },
		])
			.limit(50)
			.dump();
		expect({ sql, params }).toEqual({
			sql: "SELECT *, paradedb.score(id) AS score FROM symbols WHERE symbols.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(3, paradedb.parse(field => 'name_searchable', query_string => $1)), paradedb.boost(1, paradedb.parse(field => 'name', query_string => $2)), paradedb.boost(1.5, paradedb.parse(field => 'signature', query_string => $3)), paradedb.boost(1, paradedb.parse(field => 'doc_searchable', query_string => $4)), paradedb.boost(2, paradedb.parse(field => 'llm_description', query_string => $5))]) ORDER BY paradedb.score(id) DESC LIMIT 50",
			params: ['hello', 'hello', 'hello', 'hello', 'hello'],
		});
	});
});

// ============================================================================
// ADR 0011 delivery 6: query, tableAlias and keyField leaves
// ============================================================================

describe('fullTextSearch and textScore leaves (ADR 0011 delivery 6)', () => {
	const d6Db = schema({
		users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			status: 'text',
			score: 'integer',
			user_id: ref('users', { as: 'author' }),
		},
	});
	const orm = createOrm({
		schema: d6Db,
		adapter: createPgCompileOnlyAdapter({ model: d6Db.model }),
	});
	const posts = orm.tables.posts;
	const one = [{ name: 'title', boost: 2 }];
	const two = [
		{ name: 'title', boost: 2 },
		{ name: 'status', boost: 1.5 },
	];
	const search = (query: unknown, fields = one) =>
		orm
			.select('posts')
			.columns(['id'])
			.where(fullTextSearch({ query, fields, tableAlias: 'posts' }))
			.dump();
	const parse = (field: string, q: string) =>
		`paradedb.parse(field => '${field}', query_string => ${q})`;
	const sqlOne = (q: string) =>
		`SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, ${parse('title', q)})])`;

	it('AC1 fts expression query: compiled as every field query_string, never bound', () => {
		const ref1 = search(exprRef('status'));
		expect([ref1.sql, ref1.params]).toEqual([sqlOne('posts.status'), []]);
		const lit = search(literal('x'));
		expect([lit.sql, lit.params]).toEqual([sqlOne("'x'"), []]);
		const sub = search(subquery('users').max('name'));
		expect([sub.sql, sub.params]).toEqual([
			sqlOne('(SELECT max(users.name) FROM users)'),
			[],
		]);
		const both = search(exprRef('status'), two);
		expect([both.sql, both.params]).toEqual([
			`SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, ${parse('title', 'posts.status')}), paradedb.boost(1.5, ${parse('status', 'posts.status')})])`,
			[],
		]);
	});

	it('AC2 fts param and plain query: bound once per field, null and undefined as given', () => {
		const p = search(param('x'));
		expect([p.sql, p.params]).toEqual([sqlOne('$1'), ['x']]);
		const plain = search('x', two);
		expect([plain.sql, plain.params]).toEqual([
			`SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, ${parse('title', '$1')}), paradedb.boost(1.5, ${parse('status', '$2')})])`,
			['x', 'x'],
		]);
		expect(search(null).params).toEqual([null]);
		const undef = search(undefined);
		expect(undef.params).toHaveLength(1);
		expect(undef.params[0]).toBeUndefined();
	});

	it('AC3 textScore ColumnRef: the qualified key column; strings unchanged', () => {
		const withRef = orm
			.select('posts')
			.columns(['id', textScore(posts.id).as('s')])
			.dump();
		expect([withRef.sql, withRef.params]).toEqual([
			'SELECT posts.id, paradedb.score(posts.id) AS s FROM posts',
			[],
		]);
		for (const score of [textScore(), textScore('id')]) {
			expect(
				orm
					.select('posts')
					.columns(['id', score.as('s')])
					.dump().sql,
			).toBe('SELECT posts.id, paradedb.score(id) AS s FROM posts');
		}
	});

	it('RF1 fts tableAlias non-string: refused by kind when the helper is called', () => {
		const message = (kind: string) =>
			`Invalid fullTextSearch: tableAlias must be the name of a table or alias in the FROM clause; got ${kind}`;
		for (const [alias, kind] of [
			[posts.title, 'a ColumnRef'],
			[exprRef('posts'), 'an expression'],
			[2, 'a number'],
			[null, 'null'],
			[undefined, 'undefined'],
		] as const) {
			const run = () =>
				fullTextSearch({ query: 'x', fields: one, tableAlias: alias as never });
			expect(run).toThrow(InvalidOperationError);
			expect(run).toThrow(message(kind));
		}
	});

	it('RF2 fts query refusals: sql(), unfinished caseWhen, builders, relation refs and outerRef()', () => {
		const run = (query: unknown) => () =>
			fullTextSearch({ query, fields: one, tableAlias: 'posts' });
		expect(run(sql('1'))).toThrow(
			'Invalid fullTextSearch: sql() is only accepted in set(), values(), doUpdate() and batchSet().set(); use literal(), param() or an expression here',
		);
		expect(run(caseWhen(eq('score', 1), literal('a')))).toThrow(
			'Invalid fullTextSearch: caseWhen() is unfinished; complete it with .else(value) before using it as a value',
		);
		const notYet = (query: unknown, construct: string, issue: number) => {
			let caught: unknown;
			try {
				run(query)();
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(NotYetSupportedError);
			const e = caught as NotYetSupportedError;
			expect([e.construct, e.position, e.issue]).toEqual([
				construct,
				'expression argument',
				issue,
			]);
		};
		expect(
			run(
				orm
					.select('posts')
					.columns(['id'])
					.union(orm.select('posts').columns(['id'])),
			),
		).toThrow(
			`Invalid fullTextSearch: this builder is not a subquery; use orm.select(...), subquery(table) or a SubqueryExpression`,
		);
		notYet(posts.author.name, 'a relation-reached ColumnRef', 1052);
		notYet(outerRef('id'), 'outerRef()', 1029);
	});

	it('RF2b fts query builder: a select builder is a scalar subquery (ADR 0011 delivery 5)', () => {
		const where = (query: unknown) =>
			orm
				.select('posts')
				.columns(['id'])
				.where(fullTextSearch({ query, fields: one, tableAlias: 'posts' }))
				.dump();
		const one_col = where(orm.select('posts').columns(['title']).limit(1));
		expect([one_col.sql, one_col.params]).toEqual([
			"SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'title', query_string => (SELECT posts_1.title FROM posts AS posts_1 LIMIT 1)))])",
			[],
		]);
		expect(() => where(orm.select('posts'))).toThrow(
			'scalar subquery body projects 5 columns; a scalar subquery yields one value.',
		);
	});

	it('RF10 textScore refusals: plain values and relation ColumnRefs', () => {
		const refusal = (kind: string) =>
			`Invalid textScore: ${kind} is not an expression argument; use literal(null), param(value) or an expression`;
		expect(() => textScore(null as never)).toThrow(refusal('null'));
		expect(() => textScore({} as never)).toThrow(refusal('a plain object'));
		let caught: unknown;
		try {
			textScore(posts.author.id);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(NotYetSupportedError);
		const e = caught as NotYetSupportedError;
		expect([e.construct, e.position, e.issue]).toEqual([
			'a relation-reached ColumnRef',
			'expression argument',
			1052,
		]);
	});
});

describe('the left operand of @@@ (#1084)', () => {
	const db = schema({
		posts: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			matched: { type: 'boolean', nullable: true },
		},
	});
	const o = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const P = o.tables.posts;
	const out = (
		d:
			| { sql: string; params: readonly unknown[] }
			| { sql: string; parameters: readonly unknown[] },
	) => [d.sql, 'params' in d ? d.params : d.parameters];

	it.each([
		['ColumnRef', () => P.title],
		['qualified exprRef', () => exprRef('posts.title')],
	] as const)(
		'compiles a qualified column on the left of @@@ as the column: %s',
		(_name, left) => {
			expect(
				out(
					o
						.select('posts')
						.where(op('@@@', left(), param('x')))
						.dump(),
				),
			).toEqual(['SELECT posts.* FROM posts WHERE posts.title @@@ $1', ['x']]);
		},
	);
	it('compiles a column on the left of @@@ in a projection', () => {
		expect(
			out(
				o
					.select('posts')
					.columns(['id', op('@@@', P.title, param('x')).as('m')])
					.dump(),
			),
		).toEqual(['SELECT posts.id, posts.title @@@ $1 AS m FROM posts', ['x']]);
	});
	describe('across a join', () => {
		const joined = schema({
			users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				title: 'text',
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
				editorId: ref('users', { as: 'editor', inverse: 'edited' }),
			},
		});
		const j = createOrm({
			schema: joined,
			adapter: createPgCompileOnlyAdapter({ model: joined.model }),
		});
		const fromJoin = () =>
			j.select('users').join('posts', {
				as: 'p',
				on: eq('users.id', exprRef('p.authorId')),
			});
		it('gives a bare range name `.*` in a projection and leaves a name that is no range bare', () => {
			expect(
				o
					.select('posts')
					.columns(['id', op('@@@', exprRef('posts'), param('x')).as('m')])
					.dump().sql,
			).toBe('SELECT posts.id, posts.* @@@ $1 AS m FROM posts');
			expect(
				o
					.withCte('title')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						o
							.select('posts')
							.columns(['id', op('@@@', exprRef('title'), param('x')).as('m')]),
					)
					.dump().sql,
			).toBe(
				'WITH title AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.id, title @@@ $2 AS m FROM posts',
			);
			expect(
				fromJoin()
					// @ts-expect-error a column of a joined table is written with its qualifier
					.columns(['id', op('@@@', exprRef('title'), param('x')).as('m')])
					.dump().sql,
			).toBe(
				'SELECT users.id, title @@@ $1 AS m FROM users JOIN posts AS p ON users.id = p."authorId"',
			);
		});
		it('refuses a table name that two joined ranges bind, as WHERE does', () => {
			const twice = () =>
				j
					.select('posts')
					.join('users', { as: 'u', on: eq('posts.authorId', exprRef('u.id')) })
					.join('users', {
						as: 'v',
						on: eq('posts.editorId', exprRef('v.id')),
					});
			for (const name of ['users.*', 'users'])
				expect(() =>
					twice()
						.columns([
							'id',
							op('@@@', exprRef(name as never), param('x')).as('m'),
						])
						.dump(),
				).toThrow("Qualifier 'users' is ambiguous between 'u', 'v'.");
			expect(
				twice()
					.columns(['id', op('@@@', exprRef('u.*'), param('x')).as('m')])
					.dump().sql,
			).toBe(
				'SELECT posts.id, u.* @@@ $1 AS m FROM posts JOIN users AS u ON posts."authorId" = u.id JOIN users AS v ON posts."editorId" = v.id',
			);
			// A range's exact name wins over the candidate count (a self-join root).
			const self = schema({
				users: {
					id: { type: 'integer', primaryKey: true },
					bossId: { type: 'integer', nullable: true },
				},
			});
			const so = createOrm({
				schema: self,
				adapter: createPgCompileOnlyAdapter({ model: self.model }),
			});
			expect(
				so
					.select('users')
					.join('users', { as: 'u', on: eq('users.bossId', exprRef('u.id')) })
					.join('users', { as: 'v', on: eq('u.bossId', exprRef('v.id')) })
					.columns(['id', op('@@@', exprRef('users.*'), param('x')).as('m')])
					.dump().sql,
			).toBe(
				'SELECT users.id, users.* @@@ $1 AS m FROM users JOIN users AS u ON users."bossId" = u.id JOIN users AS v ON u."bossId" = v.id',
			);
		});
		it('compiles a joined column on the left of @@@ in ORDER BY', () => {
			expect(
				out(
					fromJoin()
						.columns(['id'])
						.orderBy(op('@@@', exprRef('p.title'), param('x')))
						.dump(),
				),
			).toEqual([
				'SELECT users.id FROM users JOIN posts AS p ON users.id = p."authorId" ORDER BY p.title @@@ $1 ASC',
				['x'],
			]);
		});
	});
	it.each([
		[
			'upsert-do-update-where',
			() =>
				o
					.upsert('posts')
					.values({ id: 1, title: 't' })
					.onConflict(['id'])
					.doUpdate({ matched: true }, op('@@@', P.title, param('x')))
					.dump(),
			[
				'INSERT INTO posts (id, title) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET matched = $3 WHERE posts.title @@@ $4',
				[1, 't', true, 'x'],
			],
		],
		[
			'batch-set-value',
			() =>
				o
					.update('posts')
					.batchSet('id', [{ id: 1, title: 'a' }])
					.set({ matched: op('@@@', P.title, param('x')) })
					.dump(),
			[
				'UPDATE posts SET title = t.title,matched = posts.title @@@ $3 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS title) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id',
				[[1], ['a'], 'x'],
			],
		],
	] as const)(
		'compiles a column on the left of @@@ in a mutation position: %s',
		(_name, run, expected) => {
			expect(out(run())).toEqual(expected);
		},
	);
	it('refuses an explicit qualifier.* that names no range the query reads', () => {
		const refusal = "Qualifier 'title' is not visible in this query.";
		expect(() =>
			o
				.select('posts')
				.columns(['id', op('@@@', exprRef('title.*'), param('x')).as('m')])
				.dump(),
		).toThrow(refusal);
		expect(() =>
			o
				.select('posts')
				.columns(['id'])
				.orderBy(op('@@@', exprRef('title.*'), param('x')))
				.dump(),
		).toThrow(refusal);
		expect(() =>
			o
				.select('posts')
				.columns([
					'id',
					fullTextSearch({
						query: 'x',
						fields: [{ name: 'title', boost: 1 }],
						tableAlias: 'title',
					}).as('m'),
				])
				.dump(),
		).toThrow(refusal);
		// A visible CTE that no range reads is not a range either.
		expect(() =>
			o
				.withCte('title')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(
					o
						.select('posts')
						.columns(['id', op('@@@', exprRef('title.*'), param('x')).as('m')]),
				)
				.dump(),
		).toThrow(refusal);
	});
	it('names an enclosing range as qualifier.* inside a correlated body (#1166)', () => {
		const nested = schema({
			users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				users: 'text',
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
			},
		});
		const n = createOrm({
			schema: nested,
			adapter: createPgCompileOnlyAdapter({ model: nested.model }),
		});
		const correlated = (operand: string) =>
			n
				.select('users')
				.columns([
					'id',
					n
						.select('posts')
						.where(eq('authorId', outerRef('id')))
						.columns([op('@@@', exprRef(operand as never), param('x')).as('m')])
						.limit(1)
						.asExpr('m'),
				])
				.dump().sql;
		for (const operand of ['users', 'users.*'])
			expect(correlated(operand)).toBe(
				'SELECT users.id, (SELECT users.* @@@ $1 AS m FROM posts WHERE posts."authorId" = users.id LIMIT 1) AS m FROM users',
			);
		expect(
			n
				.select('users')
				.columns([
					'id',
					n
						.select('posts')
						.columns([
							fullTextSearch({
								query: 'x',
								fields: [{ name: 'name', boost: 1 }],
								tableAlias: 'users',
							}).as('m'),
						])
						.limit(1)
						.asExpr('z'),
				])
				.dump().sql,
		).toBe(
			"SELECT users.id, (SELECT users.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'name', query_string => $1))]) AS m FROM posts LIMIT 1) AS z FROM users",
		);
		expect(
			n
				.select('users')
				.columns([
					'id',
					n
						.select('posts')
						.columns(['id'])
						.orderBy(op('@@@', exprRef('users'), param('x')))
						.limit(1)
						.asExpr('z'),
				])
				.dump().sql,
		).toBe(
			'SELECT users.id, (SELECT posts.id FROM posts ORDER BY users.* @@@ $1 ASC LIMIT 1) AS z FROM users',
		);
	});
	it('compiles a column on the left of @@@ in an upsert update value', () => {
		expect(
			out(
				o
					.upsert('posts')
					.values({ id: 1, title: 't' })
					.onConflict(['id'])
					.doUpdate({ matched: op('@@@', P.title, param('x')) })
					.dump(),
			),
		).toEqual([
			'INSERT INTO posts (id, title) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET matched = posts.title @@@ $3',
			[1, 't', 'x'],
		]);
	});
	it('compiles a column on the left of @@@ in a mutation WHERE', () => {
		expect(
			out(
				o
					.delete('posts')
					.where(op('@@@', P.title, param('x')))
					.dump(),
			),
		).toEqual(['DELETE FROM posts WHERE posts.title @@@ $1', ['x']]);
	});
	it('compiles a column on the left of @@@ in a mutation value', () => {
		expect(
			out(
				o
					.update('posts')
					.set({ matched: op('@@@', P.title, param('x')) })
					.where(eq('id', 1))
					.dump(),
			),
		).toEqual([
			'UPDATE posts SET matched = posts.title @@@ $1 WHERE posts.id = $2',
			['x', 1],
		]);
	});
	it('keeps the INSERT target refusal and fixes subquery values', () => {
		expect(() =>
			o
				.insert('posts')
				.values({ id: 1, matched: op('@@@', P.title, param('x')) })
				.dump(),
		).toThrow('an INSERT row has no columns in scope');
		const d = o
			.insert('posts')
			.values({
				id: 1,
				matched: o
					.select('posts')
					.columns([op('@@@', P.title, param('x')).as('m')])
					.limit(1)
					.asExpr('m'),
			})
			.dump();
		expect(out(d)).toEqual([
			'INSERT INTO posts (id, matched) VALUES ($1, (SELECT posts_1.title @@@ $2 AS m FROM posts AS posts_1 LIMIT 1))',
			[1, 'x'],
		]);
	});
	it.each([
		[
			'where',
			() =>
				o
					.select('posts')
					.where(op('@@@', exprRef('posts.*'), param('x')))
					.dump(),
			'SELECT posts.* FROM posts WHERE posts.* @@@ $1',
		],
		[
			'projection',
			() =>
				o
					.select('posts')
					.columns(['id', op('@@@', exprRef('posts.*'), param('x')).as('m')])
					.dump(),
			'SELECT posts.id, posts.* @@@ $1 AS m FROM posts',
		],
	] as const)('reads qualifier.* as the whole row: %s', (_name, run, sql) => {
		expect(out(run())).toEqual([sql, ['x']]);
	});
	it.each([
		[
			'fullTextSearch',
			() =>
				o
					.select('posts')
					.where(
						fullTextSearch({
							query: 'x',
							fields: [{ name: 'title', boost: 1 }],
							tableAlias: 'posts',
						}),
					)
					.dump().sql,
			"SELECT posts.* FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'title', query_string => $1))])",
		],
		[
			'bare exprRef in WHERE',
			() =>
				o
					.select('posts')
					.where(op('@@@', exprRef('posts'), param('x')))
					.dump().sql,
			'SELECT posts.* FROM posts WHERE posts.* @@@ $1',
		],
		[
			'bare exprRef in a projection',
			() =>
				o
					.select('posts')
					.columns(['id', op('@@@', exprRef('posts'), param('x')).as('m')])
					.dump().sql,
			'SELECT posts.id, posts.* @@@ $1 AS m FROM posts',
		],
	] as const)(
		'keeps the whole-row reference for a bare table name: %s',
		(_name, run, sql) => {
			expect(run()).toBe(sql);
		},
	);
});

describe('a text search, a score and a range at every position of a statement (#1692)', () => {
	const definition = {
		users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			body: 'text',
			hit: { type: 'boolean', nullable: true },
			span: { type: 'text', dbType: 'daterange' },
			startsOn: 'date',
			endsOn: 'date',
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
		},
	} as const;
	const db = schema(definition);
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({
			model: db.model,
			dbCasing: 'snake_case',
		}),
	});
	/** One text search, one score and one range, each reading a column. */
	const search = (query: unknown = exprRef('endsOn')) =>
		fullTextSearch({
			query,
			tableAlias: 'posts',
			fields: [
				{ name: 'body', boost: 2 },
				{ name: 'title', boost: 1.5 },
			],
		});
	const score = () => textScore('authorId');
	const range = () =>
		rangeOverlaps('span', [exprRef('startsOn'), '2024-02-01']);
	const all = () => and(search('ada'), score().gt(0), range());

	it.each<
		[
			string,
			() => { sql: string; params: readonly unknown[] },
			string,
			unknown[],
		]
	>([
		[
			'where, under not() and or()',
			() =>
				orm
					.select('posts')
					.columns(['id'])
					.where(or(not(search('ada')), score().gt(0), range()))
					.dump(),
			"SELECT posts.id FROM posts WHERE NOT (posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))])) OR paradedb.score(posts.author_id) > $3 OR posts.span && daterange(posts.starts_on, $4)",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'select list',
			() =>
				orm
					.select('posts')
					.columns(['id', search().as('a'), score().as('b'), range().as('c')])
					.dump(),
			"SELECT posts.id, posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => ends_on))]) AS a, paradedb.score(author_id) AS b, span && daterange(starts_on, $1) AS c FROM posts",
			['2024-02-01'],
		],
		[
			'order by',
			() =>
				orm
					.select('posts')
					.columns(['id'])
					.orderBy(search())
					.orderBy(score(), 'desc')
					.orderBy(range())
					.dump(),
			"SELECT posts.id FROM posts ORDER BY posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => ends_on))]) ASC, paradedb.score(author_id) DESC, span && daterange(starts_on, $1) ASC",
			['2024-02-01'],
		],
		[
			'CASE condition and results',
			() =>
				orm
					.select('posts')
					.columns([
						'id',
						caseWhen(all(), score()).else(cast(search(), 'integer')).as('c'),
					])
					.dump(),
			"SELECT posts.id, CASE WHEN posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4) THEN paradedb.score(author_id) ELSE CAST(posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => ends_on))]) AS integer) END AS c FROM posts",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'FILTER of an aggregate',
			() =>
				orm
					.select('posts')
					.columns([fn('count', star()).filter(all()).as('n')])
					.dump(),
			"SELECT count(*) FILTER (WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)) AS n FROM posts",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'HAVING',
			() =>
				orm
					.select('posts')
					.columns(['authorId'])
					.groupBy(['authorId'])
					.count('*', 'n')
					.having(all())
					.dump(),
			"SELECT posts.author_id, count(*) AS n FROM posts GROUP BY posts.author_id HAVING posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'argument of a function and of cast()',
			() =>
				orm
					.select('posts')
					.columns([
						'id',
						fn('coalesce', cast(range(), 'text'), cast(score(), 'text')).as(
							'c',
						),
					])
					.dump(),
			'SELECT posts.id, COALESCE(CAST(span && daterange(starts_on, $1) AS text), CAST(paradedb.score(author_id) AS text)) AS c FROM posts',
			['2024-02-01'],
		],
		[
			'ON of a join',
			() =>
				orm
					.select('posts')
					.columns(['id'])
					.join('users', {
						as: 'u',
						on: and(eq('posts.authorId', exprRef('u.id')), all()),
					})
					.dump(),
			"SELECT posts.id FROM posts JOIN users AS u ON posts.author_id = u.id AND posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'where beside an include',
			() =>
				orm
					.select('posts')
					.include('author')
					.columns(['id'])
					.where(all())
					.dump(),
			"SELECT posts.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.author_id), '[]'::json) AS author_json FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'exists() over a relation',
			() =>
				orm
					.select('users')
					.columns(['id'])
					.where(exists('posts', { where: all() }))
					.dump(),
			"SELECT users.id FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts_exists_0.author_id) > $3 AND posts_exists_0.span && daterange(posts_exists_0.starts_on, $4))",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'correlated scalar subquery',
			() =>
				orm
					.select('users')
					.columns([
						'id',
						orm
							.select('posts')
							.columns([score().as('s')])
							.where(and(eq('authorId', outerRef('id')), all()))
							.orderBy(score(), 'desc')
							.limit(1)
							.asExpr('best'),
					])
					.dump(),
			"SELECT users.id, (SELECT paradedb.score(author_id) AS s FROM posts WHERE posts.author_id = users.id AND posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4) ORDER BY paradedb.score(author_id) DESC LIMIT 1) AS best FROM users",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'inSubquery()',
			() =>
				orm
					.select('users')
					.columns(['id'])
					.where(
						inSubquery(
							'id',
							orm.select('posts').columns(['authorId']).where(all()),
						),
					)
					.dump(),
			"SELECT users.id FROM users WHERE users.id = ANY (SELECT posts_subq_0.author_id FROM posts AS posts_subq_0 WHERE posts_subq_0.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts_subq_0.author_id) > $3 AND posts_subq_0.span && daterange(posts_subq_0.starts_on, $4))",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'CTE',
			() =>
				orm
					.withCte('best')
					.as(
						orm
							.select('posts')
							.columns(['id', score().as('s')])
							.where(all()),
					)
					.query(orm.select('best' as never))
					.dump(),
			"WITH best AS (SELECT posts.id, paradedb.score(author_id) AS s FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)) SELECT best.* FROM best",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'both sides of a set operation',
			() =>
				orm
					.select('posts')
					.columns(['id', score().as('s')])
					.where(all())
					.unionAll(orm.select('posts').columns(['id', search().as('s')]))
					.dump(),
			"SELECT posts.id, paradedb.score(author_id) AS s FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4) UNION ALL SELECT posts.id, posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => ends_on))]) AS s FROM posts",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'value and where of an update',
			() => orm.update('posts').set({ hit: search() }).where(all()).dump(),
			"UPDATE posts SET hit = posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => posts.ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => posts.ends_on))]) WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'where of a delete',
			() => orm.delete('posts').where(all()).dump(),
			"DELETE FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $2))]) AND paradedb.score(posts.author_id) > $3 AND posts.span && daterange(posts.starts_on, $4)",
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'value and condition of an upsert',
			() =>
				orm
					.upsert('posts')
					.values({ id: 1, body: 'b' })
					.onConflict(['id'])
					.doUpdate({ hit: range() }, all())
					.dump(),
			"INSERT INTO posts (id, body) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET hit = posts.span && daterange(posts.starts_on, $3) WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $4)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => $5))]) AND paradedb.score(posts.author_id) > $6 AND posts.span && daterange(posts.starts_on, $7)",
			[1, 'b', '2024-02-01', 'ada', 'ada', 0, '2024-02-01'],
		],
		[
			'value of a batch update',
			() =>
				orm
					.update('posts')
					.batchSet('id', [{ id: 1, body: 'b' }])
					.set({ hit: search() })
					.dump(),
			"UPDATE posts SET body = t.body,hit = posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => posts.ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => posts.ends_on))]) FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS body) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id",
			[[1], ['b']],
		],
		[
			'subquery as an inserted value',
			() =>
				orm
					.insert('posts')
					.values({
						id: 1,
						hit: orm
							.select('posts')
							.columns([search().as('m')])
							.limit(1)
							.asExpr('m'),
					})
					.dump(),
			"INSERT INTO posts (id, hit) VALUES ($1, (SELECT posts_1.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => ends_on)), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => ends_on))]) AS m FROM posts AS posts_1 LIMIT 1))",
			[1],
		],
		[
			'subquery as the words, once per field',
			() =>
				orm
					.select('posts')
					.columns(['id', search(subquery('posts').max('body')).as('m')])
					.where(search(subquery('posts').max('body')))
					.dump(),
			"SELECT posts.id, posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => (SELECT max(posts_3.body) FROM posts AS posts_3))), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => (SELECT max(posts_4.body) FROM posts AS posts_4)))]) AS m FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => (SELECT max(posts_1.body) FROM posts AS posts_1))), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => (SELECT max(posts_2.body) FROM posts AS posts_2)))])",
			[],
		],
		[
			'default filter of a table',
			() =>
				(() => {
					const filtered = schema(definition, undefined, {
						defaultFilters: { posts: all() },
					});
					return createOrm({
						schema: filtered,
						adapter: createPgCompileOnlyAdapter({ model: filtered.model }),
					});
				})()
					.select('posts')
					.columns(['id'])
					.dump(),
			'SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => \'body\', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => \'title\', query_string => $2))]) AND paradedb.score(posts."authorId") > $3 AND posts.span && daterange(posts."startsOn", $4)',
			['ada', 'ada', 0, '2024-02-01'],
		],
		[
			'words that a default filter reaches',
			() =>
				(() => {
					const filtered = schema(definition, undefined, {
						defaultFilters: { users: eq('id', 7) },
					});
					return createOrm({
						schema: filtered,
						adapter: createPgCompileOnlyAdapter({ model: filtered.model }),
					});
				})()
					.select('posts')
					.columns(['id', search(subquery('users').max('name')).as('m')])
					.dump(),
			"SELECT posts.id, posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => (SELECT max(users.name) FROM users WHERE users.id = $1))), paradedb.boost(1.5, paradedb.parse(field => 'title', query_string => (SELECT max(users_1.name) FROM users AS users_1 WHERE users_1.id = $2)))]) AS m FROM posts",
			[7, 7],
		],
	])('compiles every operation in %s', (_position, run, sql, params) => {
		const query = run();
		expect({ sql: query.sql, params: query.params }).toEqual({ sql, params });
	});

	it('records why a recursive role with an operation runs from each starting row', () => {
		const tree = schema({
			posts: {
				id: { type: 'integer', primaryKey: true },
				parentId: ref('posts', {
					nullable: true,
					roles: {
						parent: 'parent',
						children: 'children',
						ancestors: 'above',
						descendants: 'below',
					},
				}),
			},
		});
		const query = createOrm({
			schema: tree,
			adapter: createPgCompileOnlyAdapter({ model: tree.model }),
		})
			.select('posts')
			.columns(['id'])
			.where(exists('above', { where: textScore().gt(0) }))
			.dump();
		expect({ sql: query.sql, params: query.params }).toEqual({
			sql: 'SELECT posts.id FROM posts WHERE EXISTS (WITH RECURSIVE posts_exists_0_walk(link, key, hit) AS (SELECT posts."parentId", posts.id, false UNION SELECT posts_exists_0."parentId", posts_exists_0.id, paradedb.score(posts_exists_0.id) > $1 FROM posts_exists_0_walk JOIN posts AS posts_exists_0 ON posts_exists_0.id = posts_exists_0_walk.link WHERE posts_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM posts_exists_0_walk WHERE posts_exists_0_walk.hit AND posts_exists_0_walk.key IS DISTINCT FROM posts.id)',
			params: [0],
		});
		expect(query.plan?.decisions.map(({ reasoning }) => reasoning)).toContain(
			"Relation 'above' is recursive: the condition holds a function call, so a recursive query runs from each starting row",
		);
	});

	it.each([
		[
			'the lower bound of a range',
			rangeOverlaps('span', [fn('max', exprRef('startsOn')), '2024-02-01']),
		],
		[
			'the upper bound of a range',
			rangeOverlaps('span', ['2024-01-01', fn('max', exprRef('startsOn'))]),
		],
		['the key of a score', textScore(fn('max', exprRef('id')))],
		['the words of a search', search(fn('max', exprRef('body')))],
	])(
		'finds an aggregate in %s: a joined include is refused',
		(_operand, operation) => {
			expect(() =>
				orm
					.select('posts')
					.include('author', { join: 'left' })
					.columns([operation.as('m')])
					.dump(),
			).toThrow(
				"Include include[0](author) cannot use 'join' with aggregation, groupBy or DISTINCT because its data would be dropped.",
			);
		},
	);

	it('accepts a score without an aggregate beside a joined include', () => {
		const query = orm
			.select('posts')
			.include('author', { join: 'left' })
			.columns([textScore(exprRef('posts.id')).as('m')])
			.dump();
		expect({ sql: query.sql, params: query.params }).toEqual({
			sql: 'SELECT paradedb.score(posts.id) AS m, author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts LEFT JOIN users AS author ON posts.author_id = author.id',
			params: [],
		});
	});

	it.each([
		['the key of a score', textScore(star())],
		[
			'the lower bound of a range',
			rangeOverlaps(literal('[1,2)'), [star(), 2], 'int4range'),
		],
		[
			'the upper bound of a range',
			rangeOverlaps(literal('[1,2)'), [1, star()], 'int4range'),
		],
	])(
		'refuses a star as %s in a statement without a row',
		(_operand, operation) => {
			expect(() => orm.selectExpression(operation.as('s'))).toThrow(
				"selectExpression() cannot read column '*'",
			);
		},
	);

	it('compiles the words of each field of a hand-written search', () => {
		const words = new ExpressionRef({
			kind: 'operation',
			name: 'textSearch',
			row: { kind: 'ref', column: 'posts.*' },
			fields: [
				{ name: 'body', boost: 2, words: param('ada').intent },
				{ name: 'title', boost: 1, words: param('grace').intent },
			],
		});
		const query = orm
			.select('posts')
			.columns(['id', words.as('m')])
			.where(words.eq(true))
			.dump();
		expect({ sql: query.sql, params: query.params }).toEqual({
			sql: "SELECT posts.id, posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1)), paradedb.boost(1, paradedb.parse(field => 'title', query_string => $2))]) AS m FROM posts WHERE (posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $3)), paradedb.boost(1, paradedb.parse(field => 'title', query_string => $4))])) = $5",
			params: ['ada', 'grace', 'ada', 'grace', true],
		});
	});

	it('looks inside an operation for what a default filter cannot hold', () => {
		expect(() =>
			schema(definition, undefined, {
				defaultFilters: {
					posts: and(search(subquery('users').max('name'))),
				},
			}),
		).toThrow("Default filter for table 'posts': forbidden operand 'subquery'");
	});

	it('keeps the fields and the weights given when the helper is called', () => {
		const fields = [{ name: 'body', boost: 2 }];
		const query = orm
			.select('posts')
			.columns(['id'])
			.where(fullTextSearch({ query: 'ada', tableAlias: 'posts', fields }));
		fields[0]!.name = 'other';
		fields[0]!.boost = 9;
		fields.push({ name: 'added', boost: 1 });
		const { sql: text, params } = query.dump();
		expect({ text, params }).toEqual({
			text: "SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'body', query_string => $1))])",
			params: ['ada'],
		});
	});

	it('quotes a field name and refuses a range type that is no name', () => {
		const query = orm
			.select('posts')
			.columns(['id'])
			.where(
				fullTextSearch({
					query: 'ada',
					tableAlias: 'posts',
					fields: [{ name: "a'b", boost: 2 }],
				}),
			)
			.dump();
		expect({ sql: query.sql, params: query.params }).toEqual({
			sql: "SELECT posts.id FROM posts WHERE posts.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'a''b', query_string => $1))])",
			params: ['ada'],
		});
		expect(() => rangeOverlaps('span', [1, 2], 'x y' as never)).toThrow(
			'Invalid function name: x y',
		);
	});

	it('compiles a column as the upper bound of a range', () => {
		const query = orm
			.select('posts')
			.columns(['id'])
			.where(rangeOverlaps('span', [1, exprRef('endsOn')], 'int4range'))
			.dump();
		expect({ sql: query.sql, params: query.params }).toEqual({
			sql: 'SELECT posts.id FROM posts WHERE posts.span && int4range($1, posts.ends_on)',
			params: [1],
		});
	});

	it('refuses a search of the row that an INSERT writes', () => {
		expect(() =>
			orm
				.insert('posts')
				.values({ id: 1, hit: search('ada') })
				.dump(),
		).toThrow('an INSERT row has no columns in scope');
	});

	it('refuses a search without a field and a field that is missing from the array', () => {
		const searched = (fields: { name: string; boost: number }[]) => () =>
			orm
				.select('posts')
				.where(fullTextSearch({ query: 'ada', tableAlias: 'posts', fields }))
				.dump();
		expect(searched([])).toThrow(
			"Operation 'textSearch' has no field to search.",
		);
		const sparse = new Array<{ name: string; boost: number }>(2);
		sparse[1] = { name: 'body', boost: 1 };
		expect(searched(sparse)).toThrow(
			"Operation 'textSearch' has no field at index 0.",
		);
	});

	it('keeps the rule of named arguments in a default filter', () => {
		const filtered = (posts: WhereIntent) => {
			const model = schema(definition, undefined, {
				defaultFilters: { posts },
			});
			const query = createOrm({
				schema: model,
				adapter: createPgCompileOnlyAdapter({ model: model.model }),
			})
				.select('posts')
				.columns(['id'])
				.dump();
			return [query.sql, query.params];
		};
		expect(filtered(textScore(namedArg('key', exprRef('id'))).gt(0))).toEqual([
			'SELECT posts.id FROM posts WHERE paradedb.score(key => posts.id) > $1',
			[0],
		]);
		expect(
			filtered(
				and(
					rangeOverlaps('span', [
						namedArg('low', exprRef('startsOn')),
						namedArg('high', exprRef('endsOn')),
					]),
				),
			),
		).toEqual([
			'SELECT posts.id FROM posts WHERE posts.span && daterange(low => posts."startsOn", high => posts."endsOn")',
			[],
		]);
		expect(() => filtered(and(search(namedArg('q', literal('ada')))))).toThrow(
			"forbidden operand 'namedArg' outside a function argument",
		);
	});

	it('compiles an operation as a result of a CASE inside a typed function', () => {
		const branch = caseWhen(eq('id', 1), textScore()).else(literal(0));
		const query = orm
			.select('posts')
			.columns([
				new ExpressionRef({
					kind: 'function',
					name: 'coalesce',
					args: [issueValue(branch.intent, NQL_EXPRESSION_IDENTITY)],
				} as never).as('m'),
			])
			.dump();
		expect({ sql: query.sql, params: query.params }).toEqual({
			sql: 'SELECT COALESCE(CASE WHEN posts.id = $1 THEN paradedb.score(id) ELSE 0 END) AS m FROM posts',
			params: [1],
		});
	});

	it('keeps a binding that only an operand reads when a final CTE has its name', () => {
		const read = (from: string): QueryIntent => ({
			type: 'select',
			from,
			select: { type: 'fields', fields: ['id'] },
		});
		const bundle: CompiledNqlQuery = {
			bindings: new Map<string, QueryIntent>([
				['picked', read('posts')],
				[
					'observed',
					{
						...read('posts'),
						where: textScore(
							new ExpressionRef({ kind: 'subquery', query: read('picked') }),
						).gt(0),
					},
				],
				['written', read('users')],
			]),
			mutationBindings: new Map([
				[
					'written',
					{
						type: 'insert_from',
						table: 'users',
						source: 'observed',
						columns: ['id'],
						returning: ['id'],
					},
				],
			]),
			cteQuery: {
				kind: 'cteQuery',
				ctes: [{ kind: 'simpleCte', name: 'picked', query: read('users') }],
				query: read('picked'),
			},
		};
		const compiled = createPgCompileOnlyAdapter({ model: db.model }).compile(
			bundle,
		);
		expect([compiled.sql, compiled.parameters]).toEqual([
			'WITH __dbsp_write_source_1 AS (SELECT posts.id FROM posts), observed AS (SELECT posts.id FROM posts WHERE paradedb.score((SELECT __dbsp_write_source_1.id FROM __dbsp_write_source_1)) > $1), written AS (INSERT INTO users (id) SELECT observed.id AS id FROM observed RETURNING users.id AS id), picked AS (SELECT users.id FROM users) SELECT picked.id FROM picked',
			[0],
		]);
	});

	it.each([
		['rangeOverlaps', rangeOverlaps],
		['rangeContains', rangeContains],
		['rangeContainedBy', rangeContainedBy],
	] as const)(
		'shows a hook the whole operations and nothing else, with %s',
		async (_name, helper) => {
			const seen: unknown[] = [];
			const adapter = createPgCompileOnlyAdapter({ model: db.model });
			const hooked = createOrm({
				schema: db,
				adapter: Object.defineProperties(adapter, {
					connectionAvailability: { value: { status: 'available' } },
					execute: { value: async () => [] },
				}),
				hooks: createHookManager().beforeQuery(({ intent }) => {
					if (intent.select?.type !== 'expressions')
						throw new Error('Expected expression columns');
					for (const column of intent.select.columns) {
						if (column.kind === 'customOp') seen.push(column.right);
						else if (column.kind === 'operation') seen.push(column);
					}
					if (intent.where?.kind === 'expression') seen.push(intent.where.expr);
					return undefined;
				}),
			});
			await hooked
				.select('posts')
				.columns([
					fullTextSearch({
						query: 'ada',
						tableAlias: 'posts',
						fields: [{ name: 'body', boost: 2 }],
					}).as('a'),
					textScore().as('b'),
					helper('span', [1, exprRef('endsOn')], 'int4range').as('c'),
				])
				.where(
					fullTextSearch({
						query: 'grace',
						tableAlias: 'posts',
						fields: [{ name: 'title', boost: 1 }],
					}),
				)
				.all();
			expect(seen).toStrictEqual([
				{
					kind: 'operation',
					name: 'textSearch',
					row: { kind: 'ref', column: 'posts.*' },
					fields: [
						{ name: 'body', boost: 2, words: { kind: 'param', value: 'ada' } },
					],
					as: 'a',
				},
				{
					kind: 'operation',
					name: 'textScore',
					keyField: { kind: 'ref', column: 'id' },
					as: 'b',
				},
				{
					kind: 'operation',
					name: 'range',
					rangeType: 'int4range',
					lower: { kind: 'param', value: 1 },
					upper: { kind: 'ref', column: 'endsOn' },
				},
				{
					kind: 'operation',
					name: 'textSearch',
					row: { kind: 'ref', column: 'posts.*' },
					fields: [
						{
							name: 'title',
							boost: 1,
							words: { kind: 'param', value: 'grace' },
						},
					],
				},
			]);
		},
	);

	it.each([
		[{ name: 'textSearch', fields: [] }, "Operation 'textSearch' has no row."],
		[
			{ name: 'textSearch', row: { kind: 'ref', column: 'posts.*' } },
			"Operation 'textSearch' has no fields.",
		],
		[
			{
				name: 'textSearch',
				row: { kind: 'ref', column: 'posts.*' },
				fields: [{ name: 'body', boost: 1 }],
			},
			"Operation 'textSearch' has no words for a field.",
		],
		[
			{
				name: 'textSearch',
				row: { kind: 'ref', column: 'posts.*' },
				fields: [{ boost: 1, words: literal('ada').intent }],
			},
			"Operation 'textSearch' has no name for a field.",
		],
		[
			{
				name: 'textSearch',
				row: { kind: 'ref', column: 'posts.*' },
				fields: [{ name: 'body', words: literal('ada').intent }],
			},
			"Operation 'textSearch' has no boost for a field.",
		],
		[
			{
				name: 'textSearch',
				row: { kind: 'ref', column: 'posts.*', js: 'number' },
				fields: [{ name: 'body', boost: 1, words: literal('ada').intent }],
			},
			'Invalid js option:',
		],
		[
			{ name: 'range', rangeType: 'int4range', upper: literal(2).intent },
			"Operation 'range' has no lower.",
		],
		[
			{
				name: 'range',
				rangeType: 'int4range',
				lower: literal(1).intent,
				upper: null,
			},
			"Operation 'range' has no upper.",
		],
		[{ name: 'textScore' }, "Operation 'textScore' has no keyField."],
		[
			{ name: 'range', rangeType: 'int4range', lower: literal(1).intent },
			"Operation 'range' has no upper.",
		],
		[
			{ name: 'range', lower: literal(1).intent, upper: literal(2).intent },
			"Operation 'range' has no rangeType.",
		],
		[{ name: 'soundsLike' }, "Unsupported operation 'soundsLike'"],
	])('refuses a hand-written operation %j', (operation, message) => {
		const expression = new ExpressionRef({
			kind: 'operation',
			...operation,
		} as never);
		expect(() => orm.select('posts').where(expression.eq(true)).dump()).toThrow(
			message,
		);
		expect(() =>
			orm
				.select('posts')
				.columns([expression.as('m')])
				.dump(),
		).toThrow(message);
	});
});
