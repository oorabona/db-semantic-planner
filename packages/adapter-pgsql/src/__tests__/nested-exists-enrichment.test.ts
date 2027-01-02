/**
 * Tests for nested exists enrichment — exists() whose where clause itself contains
 * another exists().  Three defects addressed:
 *
 * (1) Nested exists emitted twice: the filter-strategy loop appended an extra
 *     top-level AND EXISTS for the inner relation because no matching stub was found
 *     in the top-level stubs array.  Fixed by skipping append when the target is
 *     a known nested-exists relation.
 *
 * (2) Fail-closed for undeclared nested relations: enrichExistsStubsInConditions
 *     previously convention-compiled an undeclared inner relation; now throws.
 *
 * (3) outerRef rejection on the direct compile-where path (the WHERE lowering /
 *     handleExistsSubqueryIntent).  The decisions path already rejected this; the direct
 *     path now matches.
 */

import {
	and,
	createOrm,
	eq,
	exists,
	existsSubquery,
	or,
	outerRef,
	plan,
	ref,
	SubqueryExpression,
	schema,
} from '@dbsp/core';
import { selectIncludeStrategy } from '@dbsp/core/internal';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Schema: users → posts (hasMany via posts.author_id)
//                posts → comments (hasMany via comments.post_id)
// ---------------------------------------------------------------------------
const testSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		active: { type: 'boolean' },
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: { type: 'text' },
		published: { type: 'boolean' },
		author_id: ref('users', { as: 'author', inverse: 'posts' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		body: { type: 'text' },
		post_id: ref('posts', { as: 'post', inverse: 'comments' }),
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Defect 1 — nested exists emitted exactly once (not twice)
// ---------------------------------------------------------------------------

describe('nested exists — correct EXISTS count and structure', () => {
	it('exists(posts, { where: exists(comments, { where: eq(body,x) }) }) → exactly 2 EXISTS, correct correlations', () => {
		const orm = buildOrm();
		const { sql, params } = (orm as any)
			.select('users')
			.where(
				exists('posts', {
					where: exists('comments', { where: eq('body', 'x') }),
				}),
			)
			.dump();
		const normalized = ws(sql);

		// Count the number of EXISTS occurrences — must be exactly 2.
		const existsMatches = normalized.match(/\bEXISTS\b/g);
		expect(
			existsMatches?.length,
			`Expected exactly 2 EXISTS, got: ${normalized}`,
		).toBe(2);

		// Outer correlation: users.id = posts_exists_N.author_id
		expect(normalized).toMatch(/users\.id\s*=\s*posts_exists_\d+\.author_id/);

		// Inner correlation: posts_exists_N.id = comments_exists_M.post_id
		expect(normalized).toMatch(
			/posts_exists_\d+\.id\s*=\s*comments_exists_\d+\.post_id/,
		);

		// Inner filter: comments alias has body = $1
		expect(normalized).toMatch(/comments_exists_\d+\.body\s*=\s*\$1/);

		// Must NOT have a third AND EXISTS at the root — that would be the double-emit.
		// The SQL structure is: WHERE EXISTS (posts ... AND EXISTS (comments ...))
		// with exactly one top-level WHERE clause, no extra root-level AND EXISTS.
		// Use the FIRST WHERE occurrence to check the root predicate starts with EXISTS.
		const firstWhereMatch = normalized.match(/WHERE\s+(EXISTS\b)/i);
		expect(
			firstWhereMatch,
			`Expected outermost WHERE to start with EXISTS, got: ${normalized}`,
		).not.toBeNull();

		expect(params).toEqual(['x']);
	});

	it('nested exists under OR — no extra top-level AND EXISTS', () => {
		const orm = buildOrm();
		const { sql, params } = (orm as any)
			.select('users')
			.where(
				or(
					eq('active', true),
					exists('posts', {
						where: exists('comments', { where: eq('body', 'hello') }),
					}),
				),
			)
			.dump();
		const normalized = ws(sql);

		// Exactly 2 EXISTS in the output.
		const existsMatches = normalized.match(/\bEXISTS\b/g);
		expect(
			existsMatches?.length,
			`Expected exactly 2 EXISTS, got: ${normalized}`,
		).toBe(2);

		// The top-level boolean operator is OR, not AND.
		expect(normalized).toMatch(/WHERE.*active.*OR.*EXISTS/i);

		// Must NOT have a third bare AND EXISTS appended at root level.
		// Pattern: "... OR EXISTS (...) AND EXISTS (...)" would indicate double-emit.
		expect(normalized).not.toMatch(
			/OR\s+EXISTS\s*\(.*\)\s+AND\s+EXISTS\s*\(/is,
		);

		expect(params).toEqual([true, 'hello']);
	});

	it('nested exists under AND — both filters present, no duplication', () => {
		const orm = buildOrm();
		const { sql, params } = (orm as any)
			.select('users')
			.where(
				and(
					eq('active', true),
					exists('posts', {
						where: exists('comments', { where: eq('body', 'hi') }),
					}),
				),
			)
			.dump();
		const normalized = ws(sql);

		const existsMatches = normalized.match(/\bEXISTS\b/g);
		expect(
			existsMatches?.length,
			`Expected exactly 2 EXISTS, got: ${normalized}`,
		).toBe(2);

		// The outer exists is AND-ed with the active filter (either order is fine).
		expect(normalized).toMatch(/active/i);
		expect(normalized).toMatch(/EXISTS/i);
		expect(params).toEqual([true, 'hi']);
	});
});

// ---------------------------------------------------------------------------
// Defect 2 — fail-closed: undeclared inner relation must throw
// ---------------------------------------------------------------------------

describe('nested exists — fail-closed for undeclared inner relation', () => {
	it('exists(posts, { where: exists(undeclaredRelation) }) → throws clear error', () => {
		const orm = buildOrm();
		expect(() => {
			(orm as any)
				.select('users')
				.where(
					exists('posts', {
						where: (exists as any)('unknownRelation', {}),
					}),
				)
				.dump();
		}).toThrow(
			"exists('unknownRelation'): 'unknownRelation' is not a relation of table 'posts'.",
		);
	});

	it('top-level exists with undeclared relation still throws (regression guard)', () => {
		const orm = buildOrm();
		expect(() => {
			(orm as any)
				.select('users')
				.where((exists as any)('noSuchTable', {}))
				.dump();
		}).toThrow(
			"exists('noSuchTable'): 'noSuchTable' is not a relation of table 'users'.",
		);
	});
});

// ---------------------------------------------------------------------------
// Defect 3 — existsSubquery + outerRef on the direct the WHERE lowering path
// ---------------------------------------------------------------------------

describe('existsSubquery + outerRef on the ORM path', () => {
	it('existsSubquery + outerRef on ORM path keeps outer qualifier', () => {
		const orm = buildOrm();
		const correlated = existsSubquery(
			new SubqueryExpression({
				type: 'select',
				from: 'posts',
				where: eq('author_id', outerRef('id') as any),
			}),
		);
		const result = (orm as any).select('users').where(correlated).dump();
		expect(result.sql).toBe(
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.author_id = users.id)',
		);
		expect(result.params).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Regression guard — single-level exists must compile unchanged
// ---------------------------------------------------------------------------

describe('regression: single-level exists unchanged', () => {
	it('exists(posts) at top level — correct SQL (regression lock)', () => {
		const orm = buildOrm();
		const { sql, params } = (orm as any)
			.select('users')
			.where(exists('posts', { where: eq('published', true) }))
			.dump();
		expect(ws(sql)).toEqual(
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1)',
		);
		expect(params).toEqual([true]);
	});

	it('or(eq, exists(posts)) — exists stays in OR branch', () => {
		const orm = buildOrm();
		const { sql, params } = (orm as any)
			.select('users')
			.where(or(eq('name', 'Alice'), exists('posts')))
			.dump();
		expect(ws(sql)).toEqual(
			'SELECT users.* FROM users WHERE users.name = $1 OR EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id)',
		);
		expect(params).toEqual(['Alice']);
	});
});

// ---------------------------------------------------------------------------
// Defect 1 identity drift — relation alias != resolved table name
// ---------------------------------------------------------------------------

describe('nested exists — relation alias != table name (identity drift)', () => {
	// posts.author_id = ref('users', { as: 'author', inverse: 'posts' })
	// From posts: relation name 'author', resolved target = 'users'.
	// filter-strategy context.target = 'users', context.relation = 'author'.
	// collectNestedExistsTargets must store 'users' (resolved), not 'author' (alias).
	it('exists(posts, { where: exists(author) }) — no duplicate EXISTS (alias != table)', () => {
		const orm = buildOrm();
		// 'author' is the relation alias on posts → users (belongsTo).
		const { sql, params } = (orm as any)
			.select('users')
			.where(
				exists('posts', {
					where: (exists as any)('author', { where: eq('name', 'Bob') }),
				}),
			)
			.dump();
		const normalized = ws(sql);

		// Exactly 2 EXISTS — outer (posts) + inner (author → users).
		const existsMatches = normalized.match(/\bEXISTS\b/g);
		expect(
			existsMatches?.length,
			`Expected exactly 2 EXISTS, got: ${normalized}`,
		).toBe(2);

		// Inner existence resolved to users table, not appended as a third EXISTS.
		expect(normalized).toContain('users');
		expect(params).toEqual(['Bob']);
	});

	it('nested exists alias under OR — no spurious top-level AND EXISTS', () => {
		const orm = buildOrm();
		const { sql, params } = (orm as any)
			.select('users')
			.where(
				or(
					eq('active', true),
					exists('posts', {
						where: (exists as any)('author', { where: eq('name', 'Carol') }),
					}),
				),
			)
			.dump();
		const normalized = ws(sql);

		const existsMatches = normalized.match(/\bEXISTS\b/g);
		expect(
			existsMatches?.length,
			`Expected exactly 2 EXISTS, got: ${normalized}`,
		).toBe(2);

		// Top-level boolean is OR — not contaminated by a spurious AND EXISTS.
		expect(normalized).toMatch(/WHERE.*OR.*EXISTS/i);
		expect(params).toEqual([true, 'Carol']);
	});
});

// ---------------------------------------------------------------------------
// Defect 2 — nested string[] relationFilter inside exists (array form of relation)
// ---------------------------------------------------------------------------

describe('nested exists — string[] relationFilter inside outer exists', () => {
	// Simulate what NQL produces: a nested relationFilter with relation as string[]
	// (even single-element arrays).  enrichExistsStubsInConditions must walk each
	// hop from the correct source table, not coerce the array to a mis-resolved string.

	it('exists(posts) wrapping inner relationFilter(["comments"]) — no error, exactly 2 EXISTS', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const planReport = plan(
			{
				type: 'select',
				from: 'users',
				where: {
					kind: 'exists',
					relation: 'posts',
					where: {
						kind: 'relationFilter',
						// Single-element string[] — NQL's canonical form for a single hop.
						relation: ['comments'] as unknown as string,
						where: {
							kind: 'comparison',
							field: 'body',
							operator: 'eq',
							value: 'hi',
						},
						mode: 'some',
					},
				},
			},
			testSchema.model,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);
		const { sql, parameters } = adapter.compile(planReport, {
			model: testSchema.model,
		});
		const normalized = ws(sql);

		const existsMatches = normalized.match(/\bEXISTS\b/g);
		expect(
			existsMatches?.length,
			`Expected exactly 2 EXISTS, got: ${normalized}`,
		).toBe(2);

		// Inner EXISTS targets comments table.
		expect(normalized).toMatch(/FROM\s+"?comments"?\s+AS/i);
		// Inner filter present.
		expect(normalized).toMatch(/body\s*=\s*\$1/i);
		expect(parameters).toContain('hi');
	});

	it('exists(posts) wrapping inner relationFilter(["comments"], mode=every) — no throw', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const planReport = plan(
			{
				type: 'select',
				from: 'users',
				where: {
					kind: 'exists',
					relation: 'posts',
					where: {
						kind: 'relationFilter',
						relation: ['comments'] as unknown as string,
						where: {
							kind: 'comparison',
							field: 'body',
							operator: 'eq',
							value: 'bad',
						},
						mode: 'every',
					},
				},
			},
			testSchema.model,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);
		// mode='every' produces a NOT-wrapped inner condition — must not throw.
		expect(() =>
			adapter.compile(planReport, { model: testSchema.model }),
		).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// Defect 3 — scalar subquery modifier guard on direct the WHERE lowering path
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Bounded refinement 1 — scalar-direct rejects limit/orderBy; decisions-path
//   scalar still allows them (regression guard for propagation).
// ---------------------------------------------------------------------------

describe('unissued scalar subquery shapes', () => {
	it.each([{ limit: 1 }, { orderBy: [{ field: 'id', direction: 'asc' }] }])(
		'binds a builder-shaped operand as data when its payload is %j',
		(modifier) => {
			const orm = buildOrm();
			const data = {
				...modifier,
				buildIntent: () => {
					throw new Error('application method was called');
				},
			};
			const { sql, params } = orm.select('users').where(eq('id', data)).dump();
			expect(sql).toBe('SELECT users.* FROM users WHERE users.id = $1');
			expect(params).toEqual([data]);
		},
	);
});

// ---------------------------------------------------------------------------
// Bounded refinement 2 — nested multi-hop fail-closed: undeclared hop throws
// ---------------------------------------------------------------------------

describe('nested multi-hop fail-closed for undeclared hops', () => {
	it('exists(posts) wrapping relationFilter([comments,undeclared]) throws at undeclared hop', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const planReport = () =>
			plan(
				{
					type: 'select',
					from: 'users',
					where: {
						kind: 'exists',
						relation: 'posts',
						where: {
							kind: 'relationFilter',
							relation: ['comments', 'undeclared'] as unknown as string,
							where: {
								kind: 'comparison',
								field: 'body',
								operator: 'eq',
								value: 'x',
							},
							mode: 'some',
						},
					},
				},
				testSchema.model,
				{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
			);
		expect(() =>
			adapter.compile(planReport(), { model: testSchema.model }),
		).toThrow(
			"some('comments.undeclared'): 'undeclared' is not a relation of table 'comments'. Its only relation is 'post' (post_id -> posts).",
		);
	});

	it('exists(posts) wrapping relationFilter([undeclared]) throws on first hop', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const planReport = () =>
			plan(
				{
					type: 'select',
					from: 'users',
					where: {
						kind: 'exists',
						relation: 'posts',
						where: {
							kind: 'relationFilter',
							relation: ['undeclared'] as unknown as string,
							where: {
								kind: 'comparison',
								field: 'col',
								operator: 'eq',
								value: 1,
							},
							mode: 'some',
						},
					},
				},
				testSchema.model,
				{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
			);
		expect(() =>
			adapter.compile(planReport(), { model: testSchema.model }),
		).toThrow(
			"some('undeclared'): 'undeclared' is not a relation of table 'posts'.",
		);
	});

	it('exists(posts) wrapping inner relationFilter(["comments"]) — fully-declared does not throw (regression)', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const planReport = plan(
			{
				type: 'select',
				from: 'users',
				where: {
					kind: 'exists',
					relation: 'posts',
					where: {
						kind: 'relationFilter',
						relation: ['comments'] as unknown as string,
						where: {
							kind: 'comparison',
							field: 'body',
							operator: 'eq',
							value: 'ok',
						},
						mode: 'some',
					},
				},
			},
			testSchema.model,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);
		expect(() =>
			adapter.compile(planReport, { model: testSchema.model }),
		).not.toThrow();
		const { sql } = adapter.compile(planReport, { model: testSchema.model });
		expect(ws(sql)).toMatch(/EXISTS.*EXISTS/i);
	});
});

// ---------------------------------------------------------------------------
// scalar-direct projection validation inherits all scalar checks
// ---------------------------------------------------------------------------
