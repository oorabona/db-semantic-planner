/**
 * CTE with unnest() builder tests — BATCH-001 Block 5
 *
 * Verifies the compileCteQuery strategy:
 *   WITH "cteName" AS (
 *     SELECT t."col1", t."col2", (t.ordinality - 1) AS "idx"
 *     FROM unnest(CAST($1 AS type[]), CAST($2 AS type[])) WITH ORDINALITY AS t("col1", "col2", ordinality)
 *   )
 *   SELECT ... FROM "outerTable" WHERE ...
 */

import {
	and,
	caseWhen,
	cast,
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	InvalidOperationError,
	inSubquery,
	isNull,
	literal,
	NotYetSupportedError,
	param,
	type QueryIntent,
	ref,
	SubqueryExpression,
	schema,
	subquery,
	type WhereIntent,
} from '@dbsp/core';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { stringMutationOrm } from '../test-compat/issue-441.js';

const batchSchema = schema({
	calls: {
		id: { type: 'integer', primaryKey: true },
		callee_id: 'integer',
		kind: 'text',
	},
	symbols: {
		id: { type: 'integer', primaryKey: true },
		active: { type: 'boolean' },
	},
} as const);

function makeOrm() {
	return stringMutationOrm(
		createOrm({
			schema: batchSchema,
			adapter: createPgCompileOnlyAdapter(),
		}),
	);
}

// ---------------------------------------------------------------------------
// SC-14: CTE with unnest + WITH ORDINALITY index
// ---------------------------------------------------------------------------
describe('SC-14: CTE with unnest and an index', () => {
	it('generates a zero-based ordinal from the typed arrays', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('lookups')
			.fromUnnest(
				{
					parent_file_id: [1, 2, 3],
					parent_name: ['Foo', 'Bar', 'Baz'],
				},
				{ parent_file_id: 'int4', parent_name: 'text' },
			)
			.withIndex('idx')
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('WITH');
		expect(result.sql).toContain('lookups');
		expect(result.sql).toContain('unnest');
		expect(result.sql).toContain('pg_catalog.generate_series');
		expect(result.sql).toContain('idx');
	});

	it('uses CAST($N AS type[]) for each column', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('lookups')
			.fromUnnest(
				{
					parent_file_id: [1, 2, 3],
					parent_name: ['Foo', 'Bar', 'Baz'],
				},
				{ parent_file_id: 'int4', parent_name: 'text' },
			)
			.withIndex('idx')
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('CAST($1 AS int4[])');
		expect(result.sql).toContain('CAST($2 AS text[])');
	});

	it('parameter arrays are correct', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('lookups')
			.fromUnnest(
				{
					parent_file_id: [1, 2, 3],
					parent_name: ['Foo', 'Bar', 'Baz'],
				},
				{ parent_file_id: 'int4', parent_name: 'text' },
			)
			.withIndex('idx')
			.query(orm.select('symbols'))
			.dump();

		expect(result.params[0]).toEqual([1, 2, 3]);
		expect(result.params[1]).toEqual(['Foo', 'Bar', 'Baz']);
	});

	it('keeps wrapper-shaped unnest elements opaque', () => {
		const orm = makeOrm();
		const paramShaped = { kind: 'param', value: 7 };
		const literalShaped = { kind: 'literal', value: 'x' };
		const result = orm
			.withCte('lookups')
			.fromUnnest(
				{ payload: [paramShaped, literalShaped] },
				{ payload: 'jsonb' },
			)
			.query(orm.select('symbols'))
			.dump();

		expect(result.params[0]).toEqual([paramShaped, literalShaped]);
		expect(result.params[0]).not.toEqual([7, 'x']);
	});

	it('index column uses (ordinality - 1) expression', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('lookups')
			.fromUnnest({ id: [10, 20] }, { id: 'int4' })
			.withIndex('idx')
			.query(orm.select('symbols'))
			.dump();

		// ordinality - 1 expression should appear
		expect(result.sql).toContain('ordinality');
		expect(result.sql).toContain('1');
		expect(result.sql).toContain('idx');
	});
});

describe('SC-14c: an unnest CTE after a parameterised CTE (ADR 0012)', () => {
	it('AC9 unnest-cte-after-cte: numbers the unnest after the earlier CTE and keeps the outer constant', () => {
		const adapter = createPgCompileOnlyAdapter();
		const orm = createOrm({ model: batchSchema.model, adapter }) as any;

		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'active_symbols',
						query: orm
							.select('symbols')
							.where(eq('active', true))
							.buildIntent(),
					},
					{
						kind: 'unnestCte',
						name: 'lookups',
						columns: { callee_id: [1, 2] },
						types: { callee_id: 'int4' },
					},
				],
				query: orm
					.select('calls')
					.columns([
						'id',
						fn('concat', literal('Price: $1'), exprRef('kind')).as('label'),
					])
					.where(eq('kind', 'call'))
					.buildIntent(),
			},
			{ model: batchSchema.model },
		);

		expect(compiled.sql).toBe(
			"WITH active_symbols AS (SELECT symbols.* FROM symbols WHERE symbols.active = $1), lookups AS (SELECT t.callee_id AS callee_id FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS callee_id) AS t) SELECT calls.id, concat('Price: $1', kind) AS label FROM calls WHERE calls.kind = $3",
		);
		expect(compiled.parameters).toEqual([true, [1, 2], 'call']);
	});
});

describe('SC-14d: a column read through chained simple CTEs under snake_case (#1210)', () => {
	it('reads each hop at the label the previous CTE projects', () => {
		const chain = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author' }),
			},
		});
		const adapter = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
		const orm = createOrm({ schema: chain, adapter }) as any;
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'raw',
						query: orm
							.select('posts')
							.columns(['id', 'authorId'])
							.buildIntent(),
					},
					{
						kind: 'simpleCte',
						name: 'deduped',
						query: orm
							.select('raw')
							.columns(['authorId'])
							.distinctOn('authorId')
							.buildIntent(),
					},
					{
						kind: 'simpleCte',
						name: 'picked',
						query: orm.select('deduped').columns(['authorId']).buildIntent(),
					},
				],
				query: orm.select('picked').columns(['authorId']).buildIntent(),
			},
			{ model: chain.model },
		);
		expect(compiled.sql).toBe(
			'WITH raw AS (SELECT posts.id, posts.author_id FROM posts), deduped AS (SELECT DISTINCT ON (author_id) raw.author_id FROM raw), picked AS (SELECT deduped.author_id FROM deduped) SELECT picked.author_id FROM picked',
		);
	});
});

describe('SC-14e: an exprRef in a body over a CTE', () => {
	const refs = schema({
		users: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author' }),
		},
	});
	const adapter = createPgCompileOnlyAdapter();
	const orm = createOrm({ schema: refs, adapter }) as any;
	const compile = (columns: unknown[], outer: string[]) =>
		adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'raw',
						query: orm
							.select('posts')
							.columns(['id', 'authorId'])
							.buildIntent(),
					},
					{
						kind: 'simpleCte',
						name: 'x',
						query: orm
							.select('raw')
							.columns(columns)
							.join('users', {
								as: 'u',
								on: eq('raw.authorId', exprRef('u.id')),
							})
							.buildIntent(),
					},
				],
				query: orm.select('x').columns(outer).buildIntent(),
			},
			{ model: refs.model },
		);

	it('reads a ref to a source column like the column, with or without an alias', () => {
		expect(compile(['id', exprRef('raw.authorId')], ['authorId']).sql).toBe(
			'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts), x AS (SELECT raw.id, raw."authorId" FROM raw JOIN users AS u ON raw."authorId" = u.id) SELECT x."authorId" FROM x',
		);
		expect(compile(['id', exprRef('authorId')], ['authorId']).sql).toBe(
			'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts), x AS (SELECT raw.id, "authorId" FROM raw JOIN users AS u ON raw."authorId" = u.id) SELECT x."authorId" FROM x',
		);
		expect(compile([exprRef('authorId').as('author')], ['author']).sql).toBe(
			'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts), x AS (SELECT "authorId" AS author FROM raw JOIN users AS u ON raw."authorId" = u.id) SELECT x.author FROM x',
		);
	});

	it('reads the joined range that emits each target', () => {
		expect(compile(['id', exprRef('u.score')], ['score']).sql).toBe(
			'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts), x AS (SELECT raw.id, u.score FROM raw JOIN users AS u ON raw."authorId" = u.id) SELECT x.score FROM x',
		);
		// `raw` also has `id`, but `u.id` is the position emitted by `x`.
		expect(compile(['authorId', exprRef('u.id')], ['id']).sql).toBe(
			'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts), x AS (SELECT raw."authorId", u.id FROM raw JOIN users AS u ON raw."authorId" = u.id) SELECT x.id FROM x',
		);
	});
});

// ---------------------------------------------------------------------------
// SC-14b: a scalar body on a CTE is a nested select (#1040)
// ---------------------------------------------------------------------------
describe('SC-14b: a scalar body on a CTE is a nested select (#1040)', () => {
	const tables = {
		users: {
			id: { type: 'integer', primaryKey: true },
			deletedAt: { type: 'timestamp', nullable: true },
		},
		items: {
			id: { type: 'integer', primaryKey: true },
			deletedAt: { type: 'timestamp', nullable: true },
			user_id: ref('users', { as: 'owner', inverse: 'items' }),
		},
	} as const;
	const ormOf = (defaultFilters?: Record<string, WhereIntent>) => {
		const db = schema(
			tables,
			undefined,
			defaultFilters ? { defaultFilters } : undefined,
		);
		return createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
			suppressDxWarnings: true,
		});
	};
	type Orm = ReturnType<typeof ormOf>;
	// "filtered" filters the outer root only, so the CTE body's subtree stays
	// unfiltered unless a test filters it on purpose.
	const configs = [
		['plain', ormOf()],
		['filtered', ormOf({ users: isNull('deletedAt') })],
	] as const;
	const rootFilter = (name: string) =>
		name === 'filtered' ? ' WHERE users."deletedAt" IS NULL' : '';
	const count = (from: string): QueryIntent => ({
		type: 'select',
		from,
		select: {
			type: 'aggregate',
			aggregates: [{ function: 'count', field: '*' }],
		},
	});
	/** A body on the CTE projecting one more body. */
	const onCte = (inner: QueryIntent, extra: Partial<QueryIntent> = {}) =>
		new SubqueryExpression({
			type: 'select',
			from: 'recent_items',
			select: {
				type: 'expressions',
				columns: [{ kind: 'subquery', query: inner, as: 'n' }],
			},
			limit: 1,
			...extra,
		} as QueryIntent);
	const dump = (o: Orm, body: SubqueryExpression) => {
		const d = o
			.withCte('recent_items')
			.fromUnnest({ id: [1, 2] }, { id: 'int4' })
			.query(o.select('users').columns(['id', body.asExpr('v')]))
			.dump();
		return { sql: d.sql, params: d.params };
	};
	const notYet = (
		run: () => unknown,
		construct: string,
		issue: number,
		position = 'scalar subquery body',
	) => {
		let error: unknown;
		try {
			run();
		} catch (e) {
			error = e;
		}
		expect(error).toBeInstanceOf(NotYetSupportedError);
		expect(error).toMatchObject({
			construct,
			position,
			issue,
			message: `${construct} in a ${position} is not supported yet (#${issue}).`,
		});
	};

	it.each(configs)(
		'R7 local-subtree: a model-table body below the CTE body is a nested select (%s)',
		(name, o) => {
			expect(dump(o, onCte(count('items')))).toEqual({
				sql: `WITH recent_items AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id, (SELECT (SELECT count(*) FROM items) AS n FROM recent_items LIMIT 1) AS v FROM users${rootFilter(name)}`,
				params: [[1, 2]],
			});
		},
	);
	it.each(configs)('R7 local-join-refused (%s)', (_name, o) => {
		notYet(
			() =>
				dump(
					o,
					onCte(count('items'), {
						joins: [{ type: 'inner', relation: 'owner' }],
					} as Partial<QueryIntent>),
				),
			'join',
			1039,
		);
	});
	it.each(configs)('R7 local-descendant-join-refused (%s)', (_name, o) => {
		notYet(
			() =>
				dump(
					o,
					onCte({
						...count('items'),
						joins: [{ type: 'inner', relation: 'owner' }],
					} as QueryIntent),
				),
			'join',
			1039,
		);
	});
	it.each(configs)(
		'R7 local-descendant-nested-include-refused (%s)',
		(_name, o) => {
			expect(() =>
				dump(o, onCte({ ...count('items'), include: [{ relation: 'owner' }] })),
			).toThrow(
				"include('owner') in a scalar subquery body hydrates nested objects; a scalar subquery yields one value.",
			);
		},
	);
	it.each(configs)(
		'R7 local-descendant-flat-include-refused (%s)',
		(_name, o) => {
			notYet(
				() =>
					dump(
						o,
						onCte({
							...count('items'),
							include: [{ relation: 'owner', strategy: 'flat' }],
						}),
					),
				"flat include('owner')",
				1030,
			);
		},
	);
	it.each(configs)(
		'R7 local-descendant-batch-values-refused (%s)',
		(_name, o) => {
			notYet(
				() =>
					dump(
						o,
						onCte({
							...count('bv'),
							batchValuesSource: { alias: 'bv', columns: ['id'] },
						} as unknown as QueryIntent),
					),
				'batchValuesSource',
				1031,
			);
		},
	);
	it.each(configs)('R7 local-nested-include-refused (%s)', (_name, o) => {
		expect(() =>
			dump(o, onCte(count('items'), { include: [{ relation: 'owner' }] })),
		).toThrow(
			"include('owner') in a scalar subquery body hydrates nested objects; a scalar subquery yields one value.",
		);
	});
	it.each(configs)('R7 local-flat-include-refused (%s)', (_name, o) => {
		notYet(
			() =>
				dump(
					o,
					onCte(count('items'), {
						include: [{ relation: 'owner', strategy: 'flat' }],
					}),
				),
			"flat include('owner')",
			1030,
		);
	});
	it('AC7 local-filtered-descendant: a descendant scanning a filtered table carries its filter', () => {
		expect(dump(ormOf(), onCte(count('items'))).sql).toBe(
			'WITH recent_items AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id, (SELECT (SELECT count(*) FROM items) AS n FROM recent_items LIMIT 1) AS v FROM users',
		);
		expect(
			dump(ormOf({ items: isNull('deletedAt') }), onCte(count('items'))),
		).toEqual({
			sql: 'WITH recent_items AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id, (SELECT (SELECT count(*) FROM items WHERE items."deletedAt" IS NULL) AS n FROM recent_items LIMIT 1) AS v FROM users',
			params: [[1, 2]],
		});
	});
	it('AC7 local-policy-descendant-filtered: an issued policy on a filtered table keeps its filter below a CTE body', () => {
		const o = ormOf({ items: isNull('deletedAt') });
		const issued = (
			o.select('items').columns([]).count('id', 'n') as unknown as {
				buildSubqueryIntent(): QueryIntent;
			}
		).buildSubqueryIntent();
		expect(dump(o, onCte(issued))).toEqual({
			sql: 'WITH recent_items AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id, (SELECT (SELECT count(items.id) AS n FROM items WHERE items."deletedAt" IS NULL) AS n FROM recent_items LIMIT 1) AS v FROM users',
			params: [[1, 2]],
		});
	});
	it.each(configs)('AC7 local-policy-descendant (%s)', (name, o) => {
		const issued = (
			o.select('items').columns([]).count('id', 'n') as unknown as {
				buildSubqueryIntent(): QueryIntent;
			}
		).buildSubqueryIntent();
		expect(dump(o, onCte(issued)).sql).toBe(
			`WITH recent_items AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id, (SELECT (SELECT count(items.id) AS n FROM items) AS n FROM recent_items LIMIT 1) AS v FROM users${rootFilter(name)}`,
		);
	});
});

// ---------------------------------------------------------------------------
// SC-15: CTE joined with outer query
// ---------------------------------------------------------------------------
describe('SC-15: CTE joined with outer query', () => {
	it('includes both CTE and outer SELECT in SQL', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('lookups')
			.fromUnnest({ id: [1, 2, 3] }, { id: 'int4' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('WITH');
		expect(result.sql).toContain('lookups');
		expect(result.sql).toContain('symbols');
	});

	it('outer query parameters are offset after CTE parameters', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('lookups')
			.fromUnnest({ id: [1, 2, 3] }, { id: 'int4' })
			.query(orm.select('symbols').where(eq('active', true)))
			.dump();

		// $1 is the CTE array, $2 is the WHERE parameter
		expect(result.params[0]).toEqual([1, 2, 3]);
		expect(result.params[1]).toBe(true);
		expect(result.sql).toContain('$1');
		expect(result.sql).toContain('$2');
	});

	it('works with direct adapter compileCteQuery', () => {
		const adapter = createPgCompileOnlyAdapter({ model: batchSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'unnestCte',
					name: 'data',
					columns: { id: [1, 2], name: ['a', 'b'] },
					types: { id: 'int4', name: 'text' },
				},
			],
			query: {
				type: 'select',
				from: 'symbols',
			},
		});

		expect(result.sql).toContain('WITH');
		expect(result.sql).toContain('data');
		expect(result.sql).toContain('symbols');
		expect(result.parameters[0]).toEqual([1, 2]);
		expect(result.parameters[1]).toEqual(['a', 'b']);
	});

	it('emits camel-case CTE declarations and references verbatim', () => {
		const orm = stringMutationOrm(
			createOrm({
				schema: batchSchema,
				adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
			}),
		);
		const cteOrm = orm as any;
		const result = cteOrm
			.withCte('activeUsers')
			.fromUnnest({ id: [1, 2] }, { id: 'int4' })
			.query(cteOrm.select('activeUsers'))
			.dump();

		expect(result.sql).toContain('WITH "activeUsers" AS');
		expect(result.sql).toContain('SELECT "activeUsers".* FROM "activeUsers"');
	});

	it('uses a camelCase CTE as a manual JOIN source verbatim', () => {
		const orm = stringMutationOrm(
			createOrm({
				schema: batchSchema,
				adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
			}),
		);
		const cteOrm = orm as any;
		const result = cteOrm
			.withCte('activeUsers')
			.fromUnnest({ id: [1, 2] }, { id: 'int4' })
			.query(
				cteOrm
					.select('symbols')
					.join('activeUsers', {
						as: 'activeJoin',
						on: eq('symbols.id', exprRef('activeJoin.id')),
					})
					.columns(['id']),
			)
			.dump();

		expect(result.sql).toContain('JOIN "activeUsers" AS "activeJoin"');
		expect(result.sql).toContain('symbols.id = "activeJoin".id');
	});
});

// ---------------------------------------------------------------------------
// SC-16: CTE without index (no WITH ORDINALITY)
// ---------------------------------------------------------------------------
describe('SC-16: CTE without index (no WITH ORDINALITY)', () => {
	it('generates unnest without ordinality when no withIndex()', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('data')
			.fromUnnest(
				{ id: [1, 2], name: ['a', 'b'] },
				{ id: 'int4', name: 'text' },
			)
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('unnest');
		expect(result.sql).toContain('data');
		// No ORDINALITY in the SQL
		expect(result.sql).not.toContain('ORDINALITY');
		expect(result.params[0]).toEqual([1, 2]);
		expect(result.params[1]).toEqual(['a', 'b']);
	});

	it('single column CTE works', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('ids')
			.fromUnnest({ id: [10, 20, 30] }, { id: 'int4' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('ids');
		expect(result.sql).toContain('unnest');
		expect(result.params[0]).toEqual([10, 20, 30]);
	});
});

// ---------------------------------------------------------------------------
// Additional: type inference
// ---------------------------------------------------------------------------
describe('type inference in CTE columns', () => {
	it('integer arrays use int4[] type', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('nums')
			.fromUnnest({ n: [1, 2, 3] }, { n: 'int4' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('CAST($1 AS int4[])');
	});

	it('string arrays use text[] type', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('strs')
			.fromUnnest({ s: ['a', 'b'] }, { s: 'text' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('CAST($1 AS text[])');
	});

	it('boolean arrays use bool[] type', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('flags')
			.fromUnnest({ flag: [true, false] }, { flag: 'bool' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('CAST($1 AS bool[])');
	});

	it('float arrays use float8[] type', () => {
		const orm = makeOrm();
		const result = orm
			.withCte('scores')
			.fromUnnest({ score: [1.5, 2.7] }, { score: 'float8' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('CAST($1 AS float8[])');
	});
});

// ---------------------------------------------------------------------------
// Error cases
// ---------------------------------------------------------------------------
describe('error cases', () => {
	it('throws when calling query() without fromUnnest()', () => {
		const orm = makeOrm();
		expect(() => {
			orm.withCte('data').query(orm.select('symbols'));
		}).toThrow(InvalidOperationError);
	});

	it('throws on array length mismatch in fromUnnest', () => {
		const orm = makeOrm();
		expect(() => {
			orm
				.withCte('data')
				.fromUnnest(
					{ id: [1, 2, 3], name: ['a', 'b'] },
					{ id: 'int4', name: 'text' },
				); // length mismatch
		}).toThrow(InvalidOperationError);
	});

	it('allows empty arrays (zero rows)', () => {
		const orm = makeOrm();
		// Empty arrays are valid — results in zero rows from CTE
		const result = orm
			.withCte('empty')
			.fromUnnest({ id: [], name: [] }, { id: 'text', name: 'text' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('empty');
		expect(result.params[0]).toEqual([]);
	});

	it('single-column mismatch check skipped (only 1 array)', () => {
		const orm = makeOrm();
		// Single column — no mismatch possible
		const result = orm
			.withCte('single')
			.fromUnnest({ id: [1, 2, 3] }, { id: 'int4' })
			.query(orm.select('symbols'))
			.dump();

		expect(result.sql).toContain('single');
	});
});

// ---------------------------------------------------------------------------
// Gap 5: CTE outer query with JOINs
// ---------------------------------------------------------------------------

const joinSchema = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		file_id: ref('files', { as: 'file', inverse: 'symbols' }),
	},
	files: {
		id: { type: 'integer', primaryKey: true },
		path: { type: 'text' },
	},
} as const);

describe('Gap 5: CTE outer query with JOINs', () => {
	it('CTE outer query with relation JOIN produces correct SQL', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: joinSchema.model,
		});
		const orm = createOrm({ model: joinSchema.model, adapter });

		const result = (orm as any)
			.withCte('lookups')
			.fromUnnest({ file_id: [1, 2, 3] }, { file_id: 'int4' })
			.query(orm.select('symbols').join('file'))
			.dump();

		// WITH clause present
		expect(result.sql).toContain('WITH');
		expect(result.sql).toContain('lookups');
		// Outer query has a JOIN to files
		expect(result.sql).toContain('files');
		expect(result.sql).toMatch(/JOIN/i);
		// CTE param is the first parameter
		expect(result.params[0]).toEqual([1, 2, 3]);
	});

	it('CTE outer query WITH JOIN and WHERE produces correct SQL and param ordering', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: joinSchema.model,
		});
		const orm = createOrm({ model: joinSchema.model, adapter });

		const result = (orm as any)
			.withCte('batch')
			.fromUnnest({ file_id: [10, 20] }, { file_id: 'int4' })
			.query(orm.select('symbols').join('file').where(eq('id', 99)))
			.dump();

		// CTE array param
		expect(result.params[0]).toEqual([10, 20]);
		// WHERE param offset after CTE param
		expect(result.params[1]).toBe(99);
		// SQL has both the JOIN and the WHERE $2
		expect(result.sql).toMatch(/JOIN/i);
		expect(result.sql).toContain('$2');
	});
});

// ---------------------------------------------------------------------------
// Gap 1: batchSet().where() guard propagation
// ---------------------------------------------------------------------------
describe('Gap 1: batchSet().where() guard propagation', () => {
	it('batchSet with .where() guard includes AND condition with correct param numbering', () => {
		const orm = makeOrm();

		// batchSet produces: UPDATE ... FROM unnest($1, $2) WHERE match condition
		// .where() adds an extra AND guard — its param must be $3 (after the two unnest arrays)
		const result = orm
			.update('calls')
			.batchSet('id', [{ id: 1, callee_id: 42 }])
			.where(eq('kind', 'function'))
			.dump();

		// The unnest WHERE match is always present
		expect(result.sql).toContain('calls.id OPERATOR(pg_catalog.=) t.id');
		// The .where() guard must appear joined with AND
		expect(result.sql).toContain('AND');
		// Guard param $1 is bound first; unnest arrays follow as $2 and $3
		expect(result.sql).toContain('$1');
		expect(result.sql).toContain('$2');
		expect(result.sql).toContain('$3');
		// Parameters: $1 = 'function' guard, $2 = id array, $3 = callee_id array
		expect(result.params[0]).toBe('function');
		expect(result.params[1]).toEqual([1]);
		expect(result.params[2]).toEqual([42]);
	});

	it('batchSet().where() guard does not appear without .where() call', () => {
		const orm = makeOrm();

		const result = orm
			.update('calls')
			.batchSet('id', [{ id: 1, callee_id: 42 }])
			.dump();

		// Only the match condition — no AND guard
		expect(result.sql).toContain('calls.id OPERATOR(pg_catalog.=) t.id');
		expect(result.params).toHaveLength(2);
		// No $3
		expect(result.sql).not.toContain('$3');
	});
});

describe('SC-14c: a body on a local source reads its own range and its source (#1040)', () => {
	const cols = {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		score: { type: 'integer' },
	} as const;
	const tables = {
		users: cols,
		posts: {
			...cols,
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
		},
	};
	const plainDb = schema(tables);
	const filteredDb = schema(tables, undefined, {
		defaultFilters: { posts: eq('score', 0) },
	});
	const collisionDb = schema({
		users: { id: { type: 'integer', primaryKey: true } },
		recent_1: {
			id: { type: 'integer', primaryKey: true },
			score: { type: 'integer' },
		},
	});
	const o = createOrm({
		schema: plainDb,
		adapter: createPgCompileOnlyAdapter({ model: plainDb.model }),
		suppressDxWarnings: true,
	});
	const of = createOrm({
		schema: filteredDb,
		adapter: createPgCompileOnlyAdapter({ model: filteredDb.model }),
		suppressDxWarnings: true,
	});
	const oc = createOrm({
		schema: collisionDb,
		adapter: createPgCompileOnlyAdapter({ model: collisionDb.model }),
		suppressDxWarnings: true,
	}).withSchema('t1');
	type Out = { sql?: string; params?: readonly unknown[]; error?: string };
	const result = (
		build: () => { dump(): { sql: string; params: readonly unknown[] } },
		withParams: boolean,
	): Out => {
		try {
			const d = build().dump();
			return withParams ? { sql: d.sql, params: d.params } : { sql: d.sql };
		} catch (e) {
			return { error: (e as Error).message };
		}
	};
	const star = (from: string) =>
		new SubqueryExpression({
			type: 'select',
			from,
			limit: 1,
		} as QueryIntent).asExpr('v');
	const recent = (ids: number[] = [1]) =>
		o.withCte('recent').fromUnnest({ id: ids }, { id: 'int4' });
	const cases: [
		string,
		() => { dump(): { sql: string; params: readonly unknown[] } },
		Out,
	][] = [
		[
			'AC4 self-alias bare (B5)',
			() =>
				recent().query(
					o
						.select('recent' as 'users')
						.columns([
							'id',
							subquery('recent').where(gt('id', 1)).count().asExpr('n'),
						]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT count(*) FROM recent AS recent_1 WHERE recent_1.id > $2) AS n FROM recent',
				params: [[1], 1],
			},
		],
		[
			'AC4 self-alias qualified (B6)',
			() =>
				recent().query(
					o
						.select('recent' as 'users')
						.columns([
							'id',
							subquery('recent').where(gt('recent.id', 1)).count().asExpr('n'),
						]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT count(*) FROM recent AS recent_1 WHERE recent_1.id > $2) AS n FROM recent',
				params: [[1], 1],
			},
		],
		[
			'AC4 order-by (C5)',
			() =>
				recent([1, 2]).query(
					o.select('recent' as 'users').columns([
						'id',
						o
							.select('recent' as 'users')
							.columns(['id'])
							.where(gt('id', 0))
							.orderBy('id', 'desc')
							.limit(1)
							.asExpr('top'),
					]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT recent_1.id FROM recent AS recent_1 WHERE recent_1.id > $2 ORDER BY recent_1.id DESC LIMIT 1) AS top FROM recent',
				params: [[1, 2], 0],
			},
		],
		[
			'AC4 expression-ref projection (E4)',
			() =>
				recent().query(
					o.select('recent' as 'users').columns([
						'id',
						o
							.select('recent' as 'users')
							.columns([exprRef('recent.id').as('v')])
							.where(gt('id', 0))
							.limit(1)
							.asExpr('v'),
					]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT recent_1.id AS v FROM recent AS recent_1 WHERE recent_1.id > $2 LIMIT 1) AS v FROM recent',
				params: [[1], 0],
			},
		],
		[
			'AC4 expression-ref order-by (E5)',
			() =>
				recent().query(
					o.select('recent' as 'users').columns([
						'id',
						o
							.select('recent' as 'users')
							.columns(['id'])
							.orderBy(exprRef('recent.id'), 'desc')
							.limit(1)
							.asExpr('v'),
					]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT recent_1.id FROM recent AS recent_1 ORDER BY recent_1.id DESC LIMIT 1) AS v FROM recent',
				params: [[1]],
			},
		],
		[
			'AC4 self-star (R4S4)',
			() =>
				recent([1, 2]).query(
					o.select('recent' as 'users').columns([
						'id',
						new SubqueryExpression({
							type: 'select',
							from: 'recent',
							where: gt('id', 1),
							limit: 1,
						} as QueryIntent).asExpr('v'),
					]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT recent_1.* FROM recent AS recent_1 WHERE recent_1.id > $2 LIMIT 1) AS v FROM recent',
				params: [[1, 2], 1],
			},
		],
		[
			'AC4 self-group-having',
			() =>
				recent([1, 2]).query(
					o.select('recent' as 'users').columns([
						'id',
						new SubqueryExpression({
							type: 'select',
							from: 'recent',
							select: { type: 'fields', fields: ['id'] },
							groupBy: ['recent.id'],
							having: gt('recent.id', 0),
							limit: 1,
						} as QueryIntent).asExpr('v'),
					]),
				),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT recent_1.id FROM recent AS recent_1 GROUP BY recent_1.id HAVING recent_1.id > $2 LIMIT 1) AS v FROM recent',
				params: [[1, 2], 0],
			},
		],
		[
			'AC4 alias-collision (G2)',
			() =>
				oc
					.withCte('recent')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						oc.select('recent' as 'users').columns([
							subquery('recent')
								.where(
									existsSubquery(
										new SubqueryExpression({
											type: 'select',
											from: 'recent_1',
										}),
									),
								)
								.count()
								.asExpr('n'),
						]),
					),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT (SELECT count(*) FROM recent AS recent_2 WHERE EXISTS (SELECT 1 FROM t1.recent_1 AS recent_1_sq)) AS n FROM recent',
			},
		],
		[
			'AC11 shadow-relations kept (C1)',
			() =>
				o
					.withCte('posts')
					.fromUnnest(
						{ id: [1], authorId: [1] },
						{ id: 'int4', authorId: 'int4' },
					)
					.query(
						o
							.select('users')
							.columns([
								subquery('posts').where(exists('author')).count().asExpr('n'),
							]),
					),
			{
				sql: 'WITH posts AS (SELECT t.id AS id, t."authorId" AS "authorId" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "authorId") AS t) SELECT (SELECT count(*) FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts."authorId" = users_exists_0.id)) AS n FROM users',
				params: [[1], [1]],
			},
		],
		[
			'AC11 shadow-relations refused (C2)',
			() =>
				o
					.withCte('posts')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						o
							.select('users')
							.columns([
								subquery('posts').where(exists('author')).count().asExpr('n'),
							]),
					),
			{
				error:
					"Local relation 'posts' does not project expression column 'authorId'.",
			},
		],
		[
			'AC7 policy-shadow (C3)',
			() =>
				of
					.withCte('posts')
					.fromUnnest({ id: [1], score: [5] }, { id: 'int4', score: 'int4' })
					.query(
						of
							.select('users')
							.columns([
								of.select('posts').columns(['id']).limit(1).asExpr('v'),
							]),
					),
			{
				sql: 'WITH posts AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t) SELECT (SELECT posts.id FROM posts LIMIT 1) AS v FROM users',
				params: [[1], [5]],
			},
		],
		[
			'AC7 policy-shadow (C4)',
			() =>
				of
					.withCte('posts')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						of
							.select('users')
							.columns([
								of.select('posts').columns(['id']).limit(1).asExpr('v'),
							]),
					),
			{
				sql: 'WITH posts AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT (SELECT posts.id FROM posts LIMIT 1) AS v FROM users',
				params: [[1]],
			},
		],
		[
			'AC7 descendant-shadow existsSubquery (D2)',
			() =>
				of
					.withCte('posts')
					.fromUnnest({ id: [1], score: [5] }, { id: 'int4', score: 'int4' })
					.query(
						of.select('users').columns([
							of
								.select('posts')
								.where(
									existsSubquery(
										new SubqueryExpression({ type: 'select', from: 'posts' }),
									),
								)
								.count('*', 'n')
								.asExpr('n'),
						]),
					),
			{
				sql: 'WITH posts AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t) SELECT (SELECT count(*) AS n FROM posts WHERE EXISTS (SELECT 1 FROM posts AS posts_sq)) AS n FROM users',
				params: [[1], [5]],
			},
		],
		[
			'AC7 descendant-shadow inSubquery (D3)',
			() =>
				of
					.withCte('posts')
					.fromUnnest({ id: [1], score: [5] }, { id: 'int4', score: 'int4' })
					.query(
						of.select('users').columns([
							of
								.select('posts')
								.where(inSubquery('id', subquery('posts').select('id')))
								.count('*', 'n')
								.asExpr('n'),
						]),
					),
			{
				sql: 'WITH posts AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t) SELECT (SELECT count(*) AS n FROM posts WHERE posts.id = ANY (SELECT posts_subq_0.id FROM posts AS posts_subq_0)) AS n FROM users',
				params: [[1], [5]],
			},
		],
		[
			'AC7 descendant-shadow root (D4)',
			() =>
				of
					.withCte('posts')
					.fromUnnest({ id: [1], score: [5] }, { id: 'int4', score: 'int4' })
					.query(of.select('users').where(existsSubquery(of.select('posts')))),
			{
				sql: 'WITH posts AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t) SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq)',
				params: [[1], [5]],
			},
		],
		[
			'AC5 one (A5)',
			() =>
				recent([1, 2]).query(o.select('posts').columns(['id', star('recent')])),
			{
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.id, (SELECT recent.* FROM recent LIMIT 1) AS v FROM posts',
			},
		],
		[
			'AC5 local-star (A6)',
			() =>
				o
					.withCte('recent')
					.fromUnnest({ id: [1], name: ['a'] }, { id: 'int4', name: 'text' })
					.query(o.select('posts').columns(['id', star('recent')])),
			{
				sql: 'WITH recent AS (SELECT t.id AS id, t.name AS name FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS name) AS t) SELECT posts.id, (SELECT recent.* FROM recent LIMIT 1) AS v FROM posts',
			},
		],
		[
			'AC5 counted (K2)',
			() =>
				o
					.withCte('recent')
					.fromUnnest({ id: [1], name: ['a'] }, { id: 'int4', name: 'text' })
					.query(
						o.select('posts').columns([
							new SubqueryExpression({
								type: 'select',
								from: 'recent',
								select: { type: 'fields', fields: ['id', 'name'] },
								limit: 1,
							} as QueryIntent).asExpr('v'),
						]),
					),
			{
				error:
					'scalar subquery body projects 2 columns; a scalar subquery yields one value.',
			},
		],
	];
	it.each(cases)('%s', (_name, build, want) => {
		expect(result(build, want.params !== undefined)).toEqual(want);
	});
});

describe('fromUnnest() binds array cells of a declared jsonb column as JSON text (#1130)', () => {
	const unnest = (meta: unknown[]) => {
		const orm = makeOrm();
		return orm
			.withCte('lookups')
			.fromUnnest(
				{ k: Array.from(meta, (_, i) => i + 1), meta },
				{ k: 'int4', meta: 'jsonb' },
			)
			.query(orm.select('symbols'));
	};

	it('serialises array cells of a declared jsonb column', () => {
		const meta = [[1, 2], []];
		const builder = unnest(meta);
		const first = builder.dump();
		expect(first.sql).toBe(
			'WITH lookups AS (SELECT t.k AS k, t.meta AS meta FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS k, pg_catalog.unnest(CAST($2 AS jsonb[])) AS meta) AS t) SELECT symbols.* FROM symbols',
		);
		expect(first.params[1]).toEqual(['[1,2]', '[]']);
		const second = builder.dump();
		expect(second.sql).toBe(first.sql);
		expect(second.params[1]).toEqual(['[1,2]', '[]']);
		expect(meta).toEqual([[1, 2], []]);
		expect(unnest([null, { a: 1 }, [1, 2]]).dump().params[1]).toEqual([
			null,
			{ a: 1 },
			'[1,2]',
		]);
		expect(unnest(['"a"', [1, 2]]).dump().params[1]).toEqual(['"a"', '[1,2]']);
		const paramShaped = { kind: 'param', value: [1, 2] };
		expect(unnest([paramShaped, [3]]).dump().params[1]).toEqual([
			paramShaped,
			'[3]',
		]);
		expect(unnest([{ a: 1 }, '[1,2]', [3]]).dump().params[1]).toEqual([
			{ a: 1 },
			'[1,2]',
			'[3]',
		]);
	});

	it('copies the cells by index, whatever the column array overrides', () => {
		const meta = Object.assign([[1, 2], []], {
			map: () => {
				throw new Error('map called');
			},
		});
		expect(unnest(meta).dump().params[1]).toEqual(['[1,2]', '[]']);
		expect([...meta]).toEqual([[1, 2], []]);
	});

	it('refuses an array JSON cannot serialise', () => {
		expect(() => unnest([[1n]]).dump()).toThrow(
			"Invalid fromUnnest: column 'meta': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text",
		);
	});
});

// ---------------------------------------------------------------------------
// A query body CTE (#1190): withCte(name).as(query), chained CTEs
// ---------------------------------------------------------------------------

describe('a query body CTE (#1190)', () => {
	const tables = {
		users: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			authorId: ref('users', { as: 'author' }),
		},
	} as const;
	const postsOnly = schema(tables, undefined, {
		defaultFilters: { posts: eq('score', 0) },
	});
	const both = schema(tables, undefined, {
		defaultFilters: { posts: eq('score', 0), users: eq('score', 1) },
	});
	const ormOf = (model: typeof postsOnly, dbCasing?: 'snake_case') =>
		createOrm({
			schema: model,
			adapter: createPgCompileOnlyAdapter({
				model: model.model,
				...(dbCasing !== undefined && { dbCasing }),
			}),
			suppressDxWarnings: true,
		});
	const orm = ormOf(postsOnly);
	const orm2 = ormOf(both);
	const refusal = (operation: string, reason: string) =>
		expect.objectContaining({
			name: 'InvalidOperationError',
			operation,
			reason,
		});
	const thrown = (run: () => unknown): unknown => {
		try {
			run();
		} catch (error) {
			return error;
		}
		throw new Error('expected a refusal');
	};
	const dumped = (builder: {
		dump(): { sql: string; params: readonly unknown[] };
	}) => {
		const { sql, params } = builder.dump();
		return { sql, params };
	};
	const chain = (o: typeof orm) =>
		o
			.withCte('raw')
			.as(o.select('posts').columns(['id', 'authorId']).orderBy('id').limit(5))
			.withCte('deduped')
			.as((db) =>
				db.select('raw').columns(['authorId']).distinctOn('authorId'),
			);

	it('chains bodies that read earlier CTEs and counts one in a scalar', () => {
		const outer = (o: typeof orm) =>
			chain(o).query((db) =>
				db
					.select('deduped')
					.columns(['authorId', subquery('raw').count().asExpr('n')]),
			);
		expect(dumped(outer(orm))).toEqual({
			sql: 'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts WHERE posts.score = $1 ORDER BY posts.id ASC LIMIT 5), deduped AS (SELECT DISTINCT ON ("authorId") raw."authorId" FROM raw) SELECT deduped."authorId", (SELECT count(*) FROM raw) AS n FROM deduped',
			params: [0],
		});
		expect(dumped(outer(ormOf(postsOnly, 'snake_case')))).toEqual({
			sql: 'WITH raw AS (SELECT posts.id, posts.author_id FROM posts WHERE posts.score = $1 ORDER BY posts.id ASC LIMIT 5), deduped AS (SELECT DISTINCT ON (author_id) raw.author_id FROM raw) SELECT deduped.author_id, (SELECT count(*) FROM raw) AS n FROM deduped',
			params: [0],
		});
	});

	it('counts an earlier CTE in a body', () => {
		const built = orm2
			.withCte('raw')
			.as(orm2.select('posts').columns(['id']))
			.withCte('d')
			.as((db) =>
				db.select('users').columns(['id', subquery('raw').count().asExpr('n')]),
			)
			.query((db) => db.select('d'));
		expect(dumped(built)).toEqual({
			sql: 'WITH raw AS (SELECT posts.id FROM posts WHERE posts.score = $1), d AS (SELECT users.id, (SELECT count(*) FROM raw) AS n FROM users WHERE users.score = $2) SELECT d.* FROM d',
			params: [0, 1],
		});
	});

	it('joins a CTE in the outer query', () => {
		const built = chain(orm).query((db) =>
			db.select('deduped').join('raw', {
				as: 'r',
				on: eq('deduped.authorId', exprRef('r.authorId')),
			}),
		);
		expect(dumped(built)).toEqual({
			sql: 'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts WHERE posts.score = $1 ORDER BY posts.id ASC LIMIT 5), deduped AS (SELECT DISTINCT ON ("authorId") raw."authorId" FROM raw) SELECT deduped.* FROM deduped JOIN raw AS r ON deduped."authorId" = r."authorId"',
			params: [0],
		});
	});

	it('mixes an unnest CTE and a query body', () => {
		const built = orm
			.withCte('ids')
			.fromUnnest({ id: [1, 2] }, { id: 'int4' })
			.withCte('picked')
			.as(
				orm
					.select('posts')
					.columns(['id'])
					.join('ids', { as: 'i', on: eq('posts.id', exprRef('i.id')) }),
			)
			.query((db) => db.select('picked'));
		expect(dumped(built)).toEqual({
			sql: 'WITH ids AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t), picked AS (SELECT posts.id FROM posts JOIN ids AS i ON posts.id = i.id WHERE posts.score = $2) SELECT picked.* FROM picked',
			params: [[1, 2], 0],
		});
	});

	it('takes a body from orm.from(tableRef)', () => {
		const built = orm
			.withCte('raw')
			.as(orm.from(orm.tables.posts).columns(['id']))
			.query((db) => db.select('raw'));
		expect(dumped(built)).toEqual({
			sql: 'WITH raw AS (SELECT posts.id FROM posts WHERE posts.score = $1) SELECT raw.* FROM raw',
			params: [0],
		});
	});

	it("keeps each body's filter policy", () => {
		const bodies = orm
			.withCte('a')
			.as(orm.withoutDefaultFilters().select('posts').columns(['id']))
			.withCte('b')
			.as(
				orm
					.select('posts')
					.columns(['id', subquery('posts').count().asExpr('n')]),
			)
			.query((db) => db.select('b'));
		expect(dumped(bodies)).toEqual({
			sql: 'WITH a AS (SELECT posts.id FROM posts), b AS (SELECT posts.id, (SELECT count(*) FROM posts AS posts_1 WHERE posts_1.score = $1) AS n FROM posts WHERE posts.score = $2) SELECT b.* FROM b',
			params: [0, 0],
		});
		const outer = orm2
			.withCte('raw')
			.as(orm2.select('posts').columns(['id']))
			.query(
				orm2
					.withoutDefaultFilters()
					.select('raw' as never)
					.columns(['id', subquery('users').count().asExpr('n')]),
			);
		expect(dumped(outer)).toEqual({
			sql: 'WITH raw AS (SELECT posts.id FROM posts WHERE posts.score = $1) SELECT raw.id, (SELECT count(*) FROM users) AS n FROM raw',
			params: [0],
		});
	});

	it("requires an issued body to match the chain's schema scope", () => {
		const scoped = orm.withSchema('tenant_1');
		expect(() =>
			orm
				.withCte('a')
				.as(scoped.select('posts').columns(['id']))
				.query((db) => db.select('a'))
				.dump(),
		).toThrow(/schema scope/);
		expect(() =>
			scoped
				.withCte('a')
				.as(orm.select('posts').columns(['id']))
				.query((db) => db.select('a'))
				.dump(),
		).toThrow(/schema scope/);
		expect(
			dumped(
				scoped
					.withCte('a')
					.as(scoped.select('posts').columns(['id']))
					.query((db) => db.select('a')),
			),
		).toEqual({
			sql: 'WITH a AS (SELECT posts.id FROM tenant_1.posts WHERE posts.score = $1) SELECT a.* FROM a',
			params: [0],
		});
	});

	it("reads a later CTE's name in an earlier body as the table", () => {
		const built = orm2
			.withCte('a')
			.as(orm2.select('users').columns(['id']))
			.withCte('users')
			.fromUnnest({ id: [9] }, { id: 'int4' })
			.query((db) => db.select('users'));
		expect(dumped(built)).toEqual({
			sql: 'WITH a AS (SELECT users.id FROM users WHERE users.score = $1), users AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS t) SELECT users.* FROM users',
			params: [1, [9]],
		});
	});

	it('exposes the CTEs in call order in the intent', () => {
		const { intent } = orm
			.withCte('ids')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.withCte('picked')
			.as(orm.select('posts').columns(['id']))
			.query((db) => db.select('picked'))
			.dump();
		expect(intent.ctes.map((cte) => [cte.kind, cte.name])).toEqual([
			['unnestCte', 'ids'],
			['simpleCte', 'picked'],
		]);
	});

	it('returns the intent it compiles', () => {
		const adapter = createPgCompileOnlyAdapter({ model: postsOnly.model });
		const compiledIntents: unknown[] = [];
		const compile = adapter.compileCteQuery.bind(adapter);
		adapter.compileCteQuery = ((intent, options) => {
			compiledIntents.push(intent);
			return compile(intent, options);
		}) as typeof adapter.compileCteQuery;
		const o = createOrm({
			schema: postsOnly,
			adapter,
			suppressDxWarnings: true,
		});
		const query = o
			.withCte('raw')
			.as(o.select('posts').columns(['id']))
			.query((db) => db.select('raw'));
		let builds = 0;
		const build = query.buildIntent.bind(query);
		query.buildIntent = () => {
			builds++;
			return build();
		};
		const { intent } = query.dump();
		expect(compiledIntents).toEqual([intent]);
		expect(compiledIntents[0]).toBe(intent);
		expect(builds).toBe(1);
	});

	it("keeps each handle's declarations", () => {
		const base = orm.withCte('a').as(orm.select('posts').columns(['id']));
		const first = base.query((db) => db.select('a'));
		const next = base.withCte('b').as(orm.select('users').columns(['id']));
		const names = (query: {
			dump(): { intent: { ctes: readonly { name: string }[] } };
		}) => query.dump().intent.ctes.map((cte) => cte.name);
		expect(names(first)).toEqual(['a']);
		expect(names(base.query((db) => db.select('a')))).toEqual(['a']);
		expect(names(next.query((db) => db.select('b')))).toEqual(['a', 'b']);

		const u = orm.withCte('u').fromUnnest({ id: [1] }, { id: 'int4' });
		const q1 = u.query((db) => db.select('u'));
		u.fromUnnest({ id: [2] }, { id: 'int4' });
		const q2 = u.query((db) => db.select('u'));
		expect(q1.dump().params).toEqual([[1]]);
		expect(q2.dump().params).toEqual([[2]]);

		const p = orm.withCte('p').fromUnnest({ id: [1] }, { id: 'int4' });
		const n = p.withCte('n').as(orm.select('posts').columns(['id']));
		p.fromUnnest({ id: [2] }, { id: 'int4' });
		expect(n.query((db) => db.select('n')).dump().params).toEqual([[1], 0]);
	});

	it('runs callbacks once and plans at dump', () => {
		let bodyCalls = 0;
		let outerCalls = 0;
		const query = orm
			.withCte('a')
			.as((db) => {
				bodyCalls++;
				return db.select('posts').columns(['id']);
			})
			.query((db) => {
				outerCalls++;
				return db.select('a');
			});
		expect([bodyCalls, outerCalls]).toEqual([1, 1]);
		query.dump();
		query.dump();
		expect([bodyCalls, outerCalls]).toEqual([1, 1]);
		const planned = orm
			.withCte('g')
			.as(orm.select('posts').groupBy(['id']).forUpdate())
			.query((db) => db.select('g'));
		expect(() => planned.dump()).toThrow(
			'FOR UPDATE/SHARE is incompatible with GROUP BY',
		);
	});

	it('filters a scalar body under a root on the CTE (#1121), plain and callback forms', () => {
		const expected = {
			sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT recent.id, (SELECT count(*) FROM posts WHERE posts.score = $2 AND posts.score > $3) AS n FROM recent',
			params: [[1, 2], 0, -1],
		};
		const scalar = subquery('posts').where(gt('score', -1)).count().asExpr('n');
		expect(
			dumped(
				orm
					.withCte('recent')
					.fromUnnest({ id: [1, 2] }, { id: 'int4' })
					.query(orm.select('recent' as never).columns(['id', scalar])),
			),
		).toEqual(expected);
		expect(
			dumped(
				orm
					.withCte('recent')
					.fromUnnest({ id: [1, 2] }, { id: 'int4' })
					.query((db) => db.select('recent').columns(['id', scalar])),
			),
		).toEqual(expected);
	});

	it('refuses a duplicate CTE name', () => {
		expect(
			thrown(() => orm.withCte('raw').as(orm.select('posts')).withCte('raw')),
		).toEqual(refusal('withCte', "CTE 'raw' is already defined in this WITH"));
		expect(
			thrown(() =>
				orm
					.withCte('ids')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.withCte('ids'),
			),
		).toEqual(refusal('withCte', "CTE 'ids' is already defined in this WITH"));
	});

	it('refuses a second source on one CTE', () => {
		const second = refusal('withCte', "CTE 'x' already has a source");
		expect(
			thrown(() =>
				orm
					.withCte('x')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.as(orm.select('posts')),
			),
		).toEqual(second);
		expect(
			thrown(() =>
				orm
					.withCte('x')
					.as(orm.select('posts'))
					.fromUnnest({ id: [1] }, { id: 'int4' }),
			),
		).toEqual(second);
		expect(
			thrown(() =>
				orm.withCte('x').as(orm.select('posts')).as(orm.select('users')),
			),
		).toEqual(second);
		expect(
			dumped(
				orm
					.withCte('a')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.fromUnnest({ id: [2] }, { id: 'int4' })
					.query((db) => db.select('a')),
			),
		).toEqual({
			sql: 'WITH a AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT a.* FROM a',
			params: [[2]],
		});
	});

	it('refuses a CTE with no source', () => {
		const none = refusal(
			'withCte',
			"CTE 'b' requires a source — call .fromUnnest() or .as() first",
		);
		expect(thrown(() => orm.withCte('b').withCte('c'))).toEqual(none);
		expect(thrown(() => orm.withCte('b').query(orm.select('posts')))).toEqual(
			none,
		);
	});

	it('refuses a body that is not a select builder', () => {
		const kinds: [string, () => unknown][] = [
			['subquery', () => subquery('posts')],
			['set operation', () => orm.select('posts').union(orm.select('posts'))],
			[
				'withCte chain',
				() =>
					orm
						.withCte('z')
						.fromUnnest({ id: [1] }, { id: 'int4' })
						.query(orm.select('posts')),
			],
			[
				'recursive',
				() =>
					orm.recursive('r', {
						base: orm.select('posts').columns(['id']),
						step: orm.select('r' as never).columns(['id']),
					}),
			],
			['nql', () => orm.nql`posts`],
			['mutation', () => orm.insert('posts')],
			['batchValues', () => orm.from(orm.batchValues([[1]], ['id'], ['int4']))],
		];
		const reason = refusal(
			'withCte',
			'withCte().as() takes a query builder from orm.select() or orm.from(<table>)',
		);
		for (const [, make] of kinds) {
			expect(thrown(() => orm.withCte('x').as(make() as never))).toEqual(
				reason,
			);
			expect(thrown(() => orm.withCte('x').as(() => make() as never))).toEqual(
				reason,
			);
		}
	});

	it('refuses a callback that sets its own link meanwhile', () => {
		const link = orm.withCte('work');
		expect(
			thrown(() =>
				link.as((db) => {
					link.fromUnnest({ id: [1] }, { id: 'int4' });
					return db.select('posts');
				}),
			),
		).toEqual(refusal('withCte', "CTE 'work' already has a source"));
		const other = orm.withCte('work');
		expect(
			thrown(() =>
				other.as((db) => {
					other.withIndex('idx');
					return db.select('posts');
				}),
			),
		).toEqual(
			refusal('withCte', 'withIndex() applies only to a CTE from fromUnnest()'),
		);
	});

	it('refuses an index on a query body CTE', () => {
		const reason = refusal(
			'withCte',
			'withIndex() applies only to a CTE from fromUnnest()',
		);
		const indexed = orm.withCte('x').withIndex('i');
		expect(thrown(() => indexed.as(orm.select('posts')))).toEqual(reason);
		expect(
			thrown(() => orm.withCte('x').as(orm.select('posts')).withIndex('i')),
		).toEqual(reason);
		expect(
			dumped(
				orm
					.withCte('a')
					.withIndex('i')
					.fromUnnest({ v: [5] }, { v: 'int4' })
					.query((db) => db.select('a')),
			),
		).toEqual({
			sql: 'WITH a AS (SELECT t.v AS v, t.ordinality - 1 AS i FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS v, pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS int4[])))) AS ordinality) AS t) SELECT a.* FROM a',
			params: [[5]],
		});
	});

	it('refuses a body with nested relation output', () => {
		expect(() =>
			orm
				.withCte('a')
				.as(orm.select('posts').include('author'))
				.query((db) => db.select('a'))
				.dump(),
		).toThrow(
			new Error(
				"Relational bodies with nested relation output are not supported; use | flat in every branch. A relation with includeStrategy hint 'json_agg' or 'cte' cannot be flattened; change that hint or select from the joined table.",
			),
		);
	});

	it('refuses a query builder as a FROM source', () => {
		const reason = refusal(
			'from',
			'from() takes a table or a batchValues reference; to read a query as a source, name it with withCte(name).as(orm.select(…))',
		);
		expect(thrown(() => orm.from(orm.select('posts') as never))).toEqual(
			reason,
		);
		expect(thrown(() => orm.from(subquery('posts') as never))).toEqual(reason);
	});

	it('refuses a query builder as a join source', () => {
		const reason = refusal(
			'join',
			'join() takes a relation, a table, a CTE name or a batchValues reference; to join a query, name it with withCte(name).as(orm.select(…)) and join it by name with an on condition',
		);
		const on = eq('users.id', exprRef('p.authorId'));
		for (const source of [orm.select('posts'), subquery('posts')]) {
			expect(
				thrown(() =>
					orm.select('users').join(source as never, { as: 'p', on }),
				),
			).toEqual(reason);
			expect(thrown(() => orm.select('users').join(source as never))).toEqual(
				reason,
			);
		}
	});

	it('refuses a query body CTE named like a declared table', () => {
		expect(thrown(() => orm.withCte('posts').as(orm.select('users')))).toEqual(
			refusal(
				'withCte',
				"CTE 'posts' has the name of a declared table; name a query body CTE differently",
			),
		);
		expect(
			dumped(
				orm
					.withCte('posts')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query((db) => db.select('posts')),
			),
		).toEqual({
			sql: 'WITH posts AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.* FROM posts',
			params: [[1]],
		});
	});

	it('refuses a root read of a table whose emitted name a query body CTE takes', () => {
		const items = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			postItems: {
				id: { type: 'integer', primaryKey: true },
				userId: 'integer',
			},
		});
		const snake = createOrm({
			schema: items,
			adapter: createPgCompileOnlyAdapter({
				model: items.model,
				dbCasing: 'snake_case',
			}),
			suppressDxWarnings: true,
		});
		const capture = new Error(
			"Declared table 'postItems' emits as 'post_items', which is shadowed by bind or CTE 'post_items' in scope.",
		);
		const named = (o: typeof snake) =>
			o.withCte('post_items').as(o.select('users').columns(['id']));
		const joined = (o: typeof snake) =>
			named(o).query((db) =>
				db.select('users').join('postItems', {
					as: 'p',
					on: eq('users.id', exprRef('p.userId')),
				}),
			);
		for (const o of [snake, snake.withSchema('probe')])
			expect(() =>
				named(o)
					.query((db) => db.select('postItems'))
					.dump(),
			).toThrow(capture);
		expect(() => joined(snake).dump()).toThrow(capture);
		expect(joined(snake.withSchema('probe')).dump().sql).toBe(
			'WITH post_items AS (SELECT users.id FROM probe.users) SELECT users.* FROM probe.users JOIN probe.post_items AS p ON users.id = p.user_id',
		);
	});

	it('refuses a plain body rooted on a CTE name', () => {
		expect(
			thrown(() =>
				orm
					.withCte('raw')
					.as(orm.select('posts'))
					.withCte('x')
					.as(orm.select('raw' as never)),
			),
		).toEqual(
			refusal(
				'withCte',
				'a plain body must read a model table; read a CTE through the callback (db) => db.select(name)',
			),
		);
	});

	it('refuses a body from another ORM', () => {
		const foreignSchema = schema(
			{
				posts: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
				things: { id: { type: 'integer', primaryKey: true } },
			},
			undefined,
			{ defaultFilters: { posts: eq('score', 99) } },
		);
		const foreign = createOrm({
			schema: foreignSchema,
			adapter: createPgCompileOnlyAdapter({ model: foreignSchema.model }),
			suppressDxWarnings: true,
		});
		const reason = refusal(
			'withCte',
			"withCte() takes builders from an ORM on the chain's schema() model",
		);
		expect(thrown(() => orm.withCte('a').as(foreign.select('posts')))).toEqual(
			reason,
		);
		expect(
			thrown(() => orm.withCte('a').as(() => foreign.select('posts') as never)),
		).toEqual(reason);
		expect(
			thrown(() =>
				orm
					.withCte('a')
					.as(orm.select('posts'))
					.query(() => foreign.select('posts') as never),
			),
		).toEqual(reason);
		const sameModel = createOrm({
			schema: postsOnly,
			adapter: createPgCompileOnlyAdapter({ model: postsOnly.model }),
			suppressDxWarnings: true,
		});
		const equalModel = ormOf(
			schema(tables, undefined, {
				defaultFilters: { posts: eq('score', 0) },
			}),
		);
		const newChain = () =>
			orm.withCte('a').as(orm.select('posts').columns(['id']));
		const equalCloser = equalModel.select('posts').columns(['id']);
		expect.soft(thrown(() => newChain().query(equalCloser))).toEqual(reason);
		expect
			.soft(thrown(() => newChain().query(() => equalCloser)))
			.toEqual(reason);
		const sharedCloser = sameModel.select('posts').columns(['id']);
		const expected = {
			sql: 'WITH a AS (SELECT posts.id FROM posts WHERE posts.score = $1) SELECT posts.id FROM posts WHERE posts.score = $2',
			params: [0, 0],
		};
		expect(dumped(newChain().query(sharedCloser))).toEqual(expected);
		expect(dumped(newChain().query(() => sharedCloser))).toEqual(expected);
		expect(
			dumped(
				orm
					.withCte('a')
					.as(sameModel.select('posts').columns(['id']))
					.query((db) => db.select('a')),
			),
		).toEqual({
			sql: 'WITH a AS (SELECT posts.id FROM posts WHERE posts.score = $1) SELECT a.* FROM a',
			params: [0],
		});
		expect(
			thrown(() =>
				orm
					.withCte('u')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(foreign.select('posts') as never),
			),
		).toEqual(reason);
	});

	it('refuses a query callback that returns another builder kind', () => {
		const reason = refusal(
			'withCte',
			'withCte().query() callback must return a query builder from orm.select() or orm.from(<table>)',
		);
		const kinds: (() => unknown)[] = [
			() => subquery('posts'),
			() => orm.select('posts').union(orm.select('posts')),
			() =>
				orm
					.withCte('z')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(orm.select('posts')),
			() =>
				orm.recursive('r', {
					base: orm.select('posts').columns(['id']),
					step: orm.select('r' as never).columns(['id']),
				}),
			() => orm.nql`posts`,
			() => orm.insert('posts'),
			() => orm.from(orm.batchValues([[1]], ['id'], ['int4'])),
		];
		for (const make of kinds)
			expect(
				thrown(() =>
					orm
						.withCte('a')
						.as(orm.select('posts'))
						.query(() => make() as never),
				),
			).toEqual(reason);
		expect(
			dumped(
				orm
					.withCte('u')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(orm.from(orm.batchValues([[7]], ['id'], ['int4'])) as never),
			),
		).toEqual({
			sql: 'WITH u AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS batch',
			params: [[1], [7]],
		});
	});

	it('does not read a bound value shaped like a locked query as a lock', () => {
		const built = orm
			.withCte('raw')
			.as(orm.select('posts').columns(['id']))
			.query(
				orm.select('raw' as never).where(
					eq('id', {
						type: 'select',
						from: 'raw',
						lock: { strength: 'update' },
					} as never),
				),
			);
		expect(() => built.buildIntent()).not.toThrow();
	});

	it('refuses a lock on a SELECT that reads a CTE', () => {
		const reason = refusal(
			'withCte',
			'a lock on a CTE read does not lock its source rows; put the lock in the body that reads the table',
		);
		const work = () =>
			orm.withCte('work').as(orm.select('posts').columns(['id']));
		const scalar = () =>
			orm
				.select('work' as never)
				.columns(['id'])
				.limit(1)
				.forUpdate();
		const historic = orm
			.withCte('x')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query(orm.select('x' as never).forUpdate());
		for (const run of [
			() =>
				work()
					.query((db) => db.select('work').forUpdate())
					.dump(),
			() =>
				work()
					.withCte('b')
					.as((db) => db.select('work').forUpdate())
					.query((db) => db.select('b'))
					.dump(),
			() => historic.dump(),
			() => historic.buildIntent(),
			() =>
				work()
					.query(orm.select('users').columns(['id', scalar().asExpr('job')]))
					.dump(),
			() =>
				work()
					.query(orm.select('users').where(eq('id', scalar())))
					.dump(),
			() =>
				work()
					.query(orm.select('users').orderBy(scalar() as never))
					.dump(),
		])
			expect(thrown(run)).toEqual(reason);
		expect(
			dumped(
				orm
					.withCte('w')
					.as(orm.select('posts').columns(['id']).forUpdate())
					.query((db) => db.select('w')),
			),
		).toEqual({
			sql: 'WITH w AS (SELECT posts.id FROM posts WHERE posts.score = $1 FOR UPDATE) SELECT w.* FROM w',
			params: [0],
		});
		expect(
			dumped(
				orm2
					.withCte('a')
					.as(orm2.select('users').columns(['id']).forUpdate())
					.withCte('users')
					.fromUnnest({ id: [9] }, { id: 'int4' })
					.query((db) => db.select('a')),
			),
		).toEqual({
			sql: 'WITH a AS (SELECT users.id FROM users WHERE users.score = $1 FOR UPDATE), users AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS t) SELECT a.* FROM a',
			params: [1, [9]],
		});
	});
});

describe('a chain ending with an insert (#1212)', () => {
	const tables = {
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
			authorId: 'integer',
		},
		notes: {
			id: { type: 'integer', primaryKey: true },
			postId: 'integer',
			title: 'text',
			body: 'text',
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
			authorId: 'integer',
			postId: 'integer',
		},
	} as const;
	const plain = schema(tables);
	const filtered = schema(tables, undefined, {
		defaultFilters: { posts: eq('score', 0) },
	});
	const ormOf = (model: typeof plain, dbCasing?: 'snake_case') =>
		createOrm({
			schema: model,
			adapter: createPgCompileOnlyAdapter({
				model: model.model,
				...(dbCasing !== undefined && { dbCasing }),
			}),
			suppressDxWarnings: true,
		});
	const orm = ormOf(plain);
	const fOrm = ormOf(filtered);
	const C = ['id', 'score', 'title'];
	const sqlOf = (builder: {
		dump(): { sql: string; params: readonly unknown[] };
	}) => {
		const { sql, params } = builder.dump();
		return { sql, parameters: params };
	};
	const refusal = (operation: string, reason: string) =>
		expect.objectContaining({
			name: 'InvalidOperationError',
			operation,
			reason,
		});
	const thrown = (run: () => unknown): unknown => {
		try {
			run();
		} catch (error) {
			return error;
		}
		throw new Error('expected a refusal');
	};
	const recent = (o: typeof orm) =>
		o
			.withCte('recent')
			.as(
				o.select('posts').columns(['id', 'score', 'title']).where(gt('id', 5)),
			);

	it('inserts the rows of a CTE', () => {
		expect(
			sqlOf(
				recent(orm).query((db) =>
					db.insert('archive').from('recent', { columns: C }),
				),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, score, title) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.id > $1) SELECT recent.id, recent.score, recent.title FROM recent',
			parameters: [5],
		});
		expect(
			sqlOf(
				recent(fOrm).query((db) =>
					db.insert('archive').from('recent', { columns: C }),
				),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, score, title) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.score = $1 AND posts.id > $2) SELECT recent.id, recent.score, recent.title FROM recent',
			parameters: [0, 5],
		});
		// A subquery in a body keeps its table's default filter, as the read does.
		expect(
			sqlOf(
				fOrm
					.withCte('r')
					.as(
						fOrm
							.select('notes')
							.columns(['id', 'title'])
							.where(
								existsSubquery(
									new SubqueryExpression({ type: 'select', from: 'posts' }),
								),
							),
					)
					.query((db) =>
						db.insert('archive').from('r', { columns: ['id', 'title'] }),
					),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, title) WITH r AS (SELECT notes.id, notes.title FROM notes WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = $1)) SELECT r.id, r.title FROM r',
			parameters: [0],
		});
		// Two CTEs: the second body's parameters follow the first's.
		expect(
			sqlOf(
				recent(orm)
					.withCte('b')
					.as((db) => db.select('recent').where(gt('id', 1)))
					.query((db) => db.insert('archive').from('b', { columns: C })),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, score, title) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.id > $1), b AS (SELECT recent.* FROM recent WHERE recent.id > $2) SELECT b.id, b.score, b.title FROM b',
			parameters: [5, 1],
		});
	});

	it('upserts the rows of a CTE', () => {
		const all = (o: typeof orm) =>
			o
				.withCte('recent')
				.as(o.select('posts').columns(['id', 'score', 'title']));
		expect(
			sqlOf(
				all(orm).query((db) =>
					db
						.upsert('archive')
						.from('recent', { columns: C })
						.where(eq('title', 't'))
						.onConflict(['id'])
						.doUpdate({ score: 9 })
						.returning(['id']),
				),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, score, title) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts) SELECT recent.id, recent.score, recent.title FROM recent WHERE recent.title = $1 ON CONFLICT (id) DO UPDATE SET score = $2 RETURNING archive.id AS id',
			parameters: ['t', 9],
		});
		expect(
			sqlOf(
				recent(fOrm).query((db) =>
					db
						.upsert('archive')
						.from('recent', { columns: C })
						.where(eq('title', 't'))
						.onConflict(['id'])
						.doUpdate({ score: 9 }),
				),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, score, title) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.score = $1 AND posts.id > $2) SELECT recent.id, recent.score, recent.title FROM recent WHERE recent.title = $3 ON CONFLICT (id) DO UPDATE SET score = $4',
			parameters: [0, 5, 't', 9],
		});
		const prefix =
			'INSERT INTO archive (id, score, title) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts) SELECT recent.id, recent.score, recent.title FROM recent ';
		const ending = (
			close: (
				builder: ReturnType<typeof orm.upsert<'archive'>>,
			) => ReturnType<typeof orm.upsert<'archive'>>,
		) =>
			all(orm)
				.query((db) =>
					close(db.upsert('archive') as never).from(
						'recent' as never,
						{ columns: C } as never,
					),
				)
				.dump().sql;
		expect(ending((b) => b.onConflict(['id']).doNothing())).toBe(
			`${prefix}ON CONFLICT (id) DO NOTHING`,
		);
		expect(
			ending((b) =>
				b.onConflictConstraint('pk_archive').doUpdate({ score: 9 }),
			),
		).toBe(
			`${prefix}ON CONFLICT ON CONSTRAINT pk_archive DO UPDATE SET score = $1`,
		);
		expect(ending((b) => b.onConflict(['id']).doUpdate())).toBe(
			`${prefix}ON CONFLICT (id) DO UPDATE SET score = excluded.score, title = excluded.title`,
		);
	});

	it('checks the bind limit on the whole upsert', () => {
		// Each comparison of the body binds 1 parameter, the conflict set 1.
		const where = (comparisons: number) => ({
			kind: 'or' as const,
			conditions: Array.from({ length: comparisons }, () => ({
				kind: 'comparison' as const,
				field: 'id',
				operator: 'eq' as const,
				value: 7,
			})),
		});
		const upsert = (comparisons: number) =>
			orm
				.withCte('recent')
				.as(orm.select('posts').columns(['id']).where(where(comparisons)))
				.query((db) =>
					db
						.upsert('archive')
						.from('recent', { columns: ['id'] })
						.onConflict(['id'])
						.doUpdate({ score: 9 }),
				)
				.dump();
		const fits = upsert(65534);
		expect(fits.params).toHaveLength(65535);
		expect(
			fits.sql.endsWith('ON CONFLICT (id) DO UPDATE SET score = $65535'),
		).toBe(true);
		expect(thrown(() => upsert(65535))).toEqual(
			refusal(
				'upsert',
				'upsert: batch requires 65536 parameters, exceeding PostgreSQL limit 65535',
			),
		);
	}, 30_000);

	it('reads the listed columns of a CTE', () => {
		expect(
			recent(orm)
				.query((db) =>
					db.insert('archive').from('recent', { columns: ['score', 'id'] }),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (score, id) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.id > $1) SELECT recent.score, recent.id FROM recent',
		);
		expect(
			sqlOf(
				orm
					.withCte('a')
					.fromUnnest(
						{ id: [1], authorId: [8] },
						{ id: 'int4', authorId: 'int4' },
					)
					.query((db) =>
						db.insert('archive').from('a', { columns: ['id', 'authorId'] }),
					),
			),
		).toEqual({
			sql: 'INSERT INTO archive (id, "authorId") WITH a AS (SELECT t.id AS id, t."authorId" AS "authorId" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "authorId") AS t) SELECT a.id, a."authorId" FROM a',
			parameters: [[1], [8]],
		});
		expect(
			orm
				.withCte('c')
				.as(orm.select('posts'))
				.query((db) =>
					db.insert('archive').from('c', { columns: ['id', 'title'] }),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id, title) WITH c AS (SELECT posts.* FROM posts) SELECT c.id, c.title FROM c',
		);
		expect(
			orm
				.withCte('a')
				.fromUnnest({ id: [1], title: ['x'] }, { id: 'int4', title: 'text' })
				.withCte('c')
				.as((db) =>
					db
						.select('a')
						.join('notes', { as: 'n', on: eq('a.id', exprRef('n.postId')) })
						.columns(['id', exprRef('n.postId').as('postId')]),
				)
				.query((db) =>
					db.insert('archive').from('c', { columns: ['id', 'postId'] }),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id, "postId") WITH a AS (SELECT t.id AS id, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS title) AS t), c AS (SELECT a.id, n."postId" AS "postId" FROM a JOIN notes AS n ON a.id = n."postId") SELECT c.id, c."postId" FROM c',
		);
	});

	it('reads physical labels under snake_case', () => {
		const snake = ormOf(plain, 'snake_case');
		expect(
			snake
				.withCte('a')
				.fromUnnest(
					{ id: [1], authorId: [8] },
					{ id: 'int4', authorId: 'int4' },
				)
				.query((db) =>
					db.insert('archive').from('a', { columns: ['id', 'authorId'] }),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id, author_id) WITH a AS (SELECT t.id AS id, t."authorId" AS "authorId" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "authorId") AS t) SELECT a.id, a."authorId" FROM a',
		);
		expect(
			snake
				.withCte('c')
				.as(snake.select('posts'))
				.query((db) =>
					db.insert('archive').from('c', { columns: ['id', 'authorId'] }),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id, author_id) WITH c AS (SELECT posts.* FROM posts) SELECT c.id, c.author_id FROM c',
		);
	});

	it('exposes the chain in the intent', () => {
		const built = recent(orm).query((db) =>
			db.insert('archive').from('recent', { columns: C }),
		);
		const intent = built.dump().intent as unknown as {
			type: string;
			columns: string[];
			ctes: { kind: string; name: string }[];
			select: { from: string; select: unknown };
		};
		expect(intent.type).toBe('insert_select');
		expect(intent.columns).toEqual(C);
		expect(intent.ctes.map((cte) => [cte.kind, cte.name])).toEqual([
			['simpleCte', 'recent'],
		]);
		expect(intent.select.from).toBe('recent');
		expect(intent.select.select).toEqual({ type: 'fields', fields: C });

		// Each terminal issues the chain anew; the callback runs once.
		const ids = [1, 2];
		let calls = 0;
		const mixed = orm
			.withCte('seed')
			.fromUnnest({ id: ids, score: [5, 6] }, { id: 'int4', score: 'int4' })
			.withCte('recent')
			.as((db) => db.select('posts').columns(['id']))
			.query((db) => {
				calls += 1;
				return db.insert('archive').from('recent', { columns: ['id'] });
			});
		type Cte = {
			name: string;
			query?: unknown;
			columns?: Record<string, readonly unknown[]>;
		};
		const named = (dump: { intent: unknown }, name: string) =>
			(dump.intent as { ctes: Cte[] }).ctes.find(
				(cte) => cte.name === name,
			) as Cte;
		const first = mixed.dump();
		ids[0] = 9;
		const second = mixed.dump();
		expect(calls).toBe(1);
		expect(named(first, 'recent').query).not.toBe(
			named(second, 'recent').query,
		);
		const firstIds = named(first, 'seed').columns?.id;
		expect(firstIds).not.toBe(ids);
		expect(firstIds).toBe(named(second, 'seed').columns?.id);
		expect(Object.isFrozen(firstIds)).toBe(true);
		expect(first.params[0]).toEqual([1, 2]);
		expect(second.params[0]).toEqual([1, 2]);
		ids.push(3);
		expect(mixed.dump().params[0]).toEqual([1, 2]);

		// A builder captured in a call that returns a read compiles on its own.
		let captured: unknown;
		recent(orm).query((db) => {
			captured = db.insert('archive').from('recent', { columns: ['id'] });
			return db.select('recent');
		});
		expect((captured as { dump(): { sql: string } }).dump().sql).toBe(
			'INSERT INTO archive (id) WITH recent AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.id > $1) SELECT recent.id FROM recent',
		);
	});

	it('types the closing builder', () => {
		// Type-level only: these lines are checked by `pnpm typecheck`, not run.
		if (false as boolean) {
			const r = recent(orm).query((db) =>
				db.insert('archive').from('recent', { columns: ['id'] }),
			);
			expectTypeOf(r.dump().params).toEqualTypeOf<readonly unknown[]>();
			// @ts-expect-error a mutation builder has no all()
			r.all;
			expectTypeOf(r.returning(['id']).execute).returns.toEqualTypeOf<
				Promise<{ readonly id: number }[]>
			>();
			const u = recent(orm).query((db) =>
				db
					.upsert('archive')
					.onConflict(['id'])
					.doNothing()
					.returning(['id'])
					.from('recent', { columns: ['id'] }),
			);
			expectTypeOf(u.execute).returns.toEqualTypeOf<
				Promise<{ readonly id: number }[]>
			>();
			const name = 'dyn' as string;
			orm
				.withCte(name)
				.as(orm.select('posts'))
				.query((db) => db.insert('archive').from(name, { columns: ['id'] }));
			recent(orm).as((db) => {
				// @ts-expect-error a body scope has no insert
				db.insert('archive');
				return db.select('posts');
			});
			recent(orm).query((db) => {
				// @ts-expect-error not a CTE of the chain
				db.insert('archive').from('missing', { columns: ['id'] });
				// @ts-expect-error a CTE source lists its columns
				db.insert('archive').from('recent');
				// @ts-expect-error not a table of the model
				db.insert('unknown');
				db.insert('archive').from('recent', { columns: ['id'] });
				return db.select('recent');
			});
			// @ts-expect-error outside a chain, a CTE name is not a source
			orm.insert('archive').from('recent', { columns: ['id'] });
		}
	});

	it('refuses a source that is not a CTE of the chain', () => {
		const message =
			'from() takes orm.batchValues(...) or a CTE name of its withCte() chain; a table or a query is not an insert source: name a query with withCte(name).as(query)';
		expect(
			thrown(() =>
				recent(orm).query((db) =>
					db.insert('archive').from('posts' as never, { columns: ['id'] }),
				),
			),
		).toEqual(refusal('insert', message));
		expect(
			thrown(() =>
				orm
					.insert('archive')
					.from('recent' as never, { columns: ['id'] } as never),
			),
		).toEqual(refusal('insert', message));
		expect(
			thrown(() =>
				recent(orm).query((db) => db.upsert('archive').from('recent' as never)),
			),
		).toEqual(
			refusal(
				'upsert',
				"from('recent') reads a CTE: list the columns to insert with from('recent', { columns })",
			),
		);
		expect(
			thrown(() =>
				recent(orm).query((db) =>
					db.insert('archive').from('recent', { columns: [] }),
				),
			),
		).toEqual(
			refusal('insert', 'from() columns must name at least one column'),
		);
		expect(
			thrown(() =>
				recent(orm).query((db) =>
					db.insert('archive').from('recent', { columns: ['id', 'id'] }),
				),
			),
		).toEqual(refusal('insert', "from() columns name 'id' twice"));
		// An untyped caller's non-array column is refused, not spread into rows.
		for (const id of [5, 'abc'])
			expect(
				thrown(() =>
					orm
						.withCte('a')
						.fromUnnest({ id } as never)
						.query((db) => db.insert('archive').from('a', { columns: ['id'] }))
						.dump(),
				),
			).toEqual(
				refusal(
					'insert',
					"insert_select CTE 'a' has a column that is not an array",
				),
			);
	});

	it('refuses a callback result that does not end the chain', () => {
		const closing = refusal(
			'withCte',
			'withCte().query() callback must return a query builder, or db.insert()/db.upsert() reading a CTE of the chain with from(name)',
		);
		expect(
			thrown(() =>
				recent(orm).query(
					(db) => db.insert('archive').values({ id: 1 }) as never,
				),
			),
		).toEqual(closing);
		expect(
			thrown(() =>
				recent(orm).query(
					(db) =>
						db
							.insert('archive')
							.from(orm.batchValues([[1]], ['id'], ['integer'])) as never,
				),
			),
		).toEqual(closing);
		let other: unknown;
		orm
			.withCte('recent')
			.as(orm.select('posts').columns(['id']))
			.query((db) => {
				other = db.insert('archive').from('recent', { columns: ['id'] });
				return db.select('recent');
			});
		expect(thrown(() => recent(orm).query(() => other as never))).toEqual(
			closing,
		);
		const link = recent(orm);
		let first: unknown;
		link.query((db) => {
			first = db.insert('archive').from('recent', { columns: ['id'] });
			return db.select('recent');
		});
		expect(thrown(() => link.query(() => first as never))).toEqual(closing);
	});

	it('validates listed write columns against the emitted CTE targets', () => {
		expect(() =>
			recent(orm)
				.query((db) =>
					db.insert('archive').from('recent', { columns: ['id', 'authorId'] }),
				)
				.dump(),
		).toThrow(
			"Local relation 'recent' does not project expression column 'authorId'.",
		);
		const a = orm
			.withCte('a')
			.fromUnnest({ id: [1], title: ['x'] }, { id: 'int4', title: 'text' });
		expect(
			a
				.withCte('c')
				.as((db) =>
					db
						.select('a')
						.join('notes', { as: 'n', on: eq('a.id', exprRef('n.postId')) })
						.columns(['id', exprRef('n.postId')]),
				)
				.query((db) =>
					db.insert('archive').from('c', { columns: ['id', 'postId'] }),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id, "postId") WITH a AS (SELECT t.id AS id, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS title) AS t), c AS (SELECT a.id, n."postId" FROM a JOIN notes AS n ON a.id = n."postId") SELECT c.id, c."postId" FROM c',
		);
		expect(() =>
			a
				.withCte('c')
				.as((db) =>
					db.select('a').columns(['id', fn('lower', exprRef('a.title'))]),
				)
				.query((db) =>
					db.insert('archive').from('c', { columns: ['id', 'lower' as 'id'] }),
				)
				.dump(),
		).toThrow("Local relation 'c' does not project expression column 'lower'.");
		expect(
			a
				.withCte('c')
				.as((db) => db.select('a').columns(['id', 'title', 'title']))
				.query((db) => db.insert('archive').from('c', { columns: ['id'] }))
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id) WITH a AS (SELECT t.id AS id, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS title) AS t), c AS (SELECT a.id, a.title FROM a) SELECT c.id FROM c',
		);
		expect(() =>
			orm
				.withCte('c')
				.as(orm.select('notes'))
				.query((db) =>
					db.insert('archive').from('c', { columns: ['id', 'body'] }),
				)
				.dump(),
		).toThrow(
			"Declared column 'archive.body' is missing from the physical inventory.",
		);
	});

	it('refuses a lock on a CTE read', () => {
		expect(
			thrown(() =>
				orm
					.withCte('c')
					.as(orm.select('posts').columns(['id']))
					.query((db) =>
						db
							.insert('archive')
							.from('c', { columns: ['id'] })
							.where(
								eq('id', db.select('c').columns(['id']).limit(1).forUpdate()),
							),
					)
					.dump(),
			),
		).toEqual(
			refusal(
				'withCte',
				'a lock on a CTE read does not lock its source rows; put the lock in the body that reads the table',
			),
		);
		expect(
			orm
				.withCte('a')
				.as(orm.select('posts').columns(['id']).forUpdate())
				.withCte('posts')
				.fromUnnest({ id: [9] }, { id: 'int4' })
				.query((db) => db.insert('archive').from('a', { columns: ['id'] }))
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id) WITH a AS (SELECT posts.id FROM posts FOR UPDATE), posts AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT a.id FROM a',
		);
	});

	it('keeps the chain out of the conflict clause', () => {
		expect(() =>
			recent(orm)
				.query((db) =>
					db
						.upsert('archive')
						.from('recent', { columns: C })
						.onConflict(['id'])
						.doUpdate(
							{ score: 9 },
							existsSubquery(
								new SubqueryExpression({ type: 'select', from: 'recent' }),
							),
						),
				)
				.dump(),
		).toThrow("Declared table 'recent' is absent from the physical model.");
		expect(
			orm
				.withCte('posts')
				.fromUnnest(
					{ id: [1], score: [2], title: ['a'] },
					{ id: 'int4', score: 'int4', title: 'text' },
				)
				.query((db) =>
					db
						.upsert('archive')
						.from('posts', { columns: C })
						.onConflict(['id'])
						.doUpdate(
							{ score: 9 },
							existsSubquery(
								new SubqueryExpression({ type: 'select', from: 'posts' }),
							),
						),
				)
				.dump().sql,
		).toBe(
			'INSERT INTO archive (id, score, title) WITH posts AS (SELECT t.id AS id, t.score AS score, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score, pg_catalog.unnest(CAST($3 AS text[])) AS title) AS t) SELECT posts.id, posts.score, posts.title FROM posts ON CONFLICT (id) DO UPDATE SET score = $4 WHERE EXISTS (SELECT 1 FROM posts AS posts_sq)',
		);
	});
});

// ---------------------------------------------------------------------------
// Characterisation: what a query over a CTE returns today (#1237). Each test
// pins the current output; a name with an issue number pins a defect that
// issue fixes, so the fix flips it deliberately.
// ---------------------------------------------------------------------------
describe('characterisation: reads of a CTE body (#1237)', () => {
	const db = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			amount: { type: 'bigint', js: 'bigint' },
		},
		posts: { id: { type: 'integer', primaryKey: true }, authorId: 'integer' },
		notes: {
			id: { type: 'integer', primaryKey: true },
			postId: 'integer',
			title: 'text',
		},
		readings: { id: { type: 'integer', primaryKey: true }, userId: 'integer' },
		seed: { id: { type: 'integer', primaryKey: true }, title: 'text' },
		sink: { id: { type: 'integer', primaryKey: true }, lower: 'text' },
		categories: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			parentId: { type: 'integer', nullable: true },
			depth: 'integer',
		},
	});
	const adapter = createPgCompileOnlyAdapter();
	const orm = createOrm({ schema: db, adapter, suppressDxWarnings: true });
	const unnestA = () =>
		orm
			.withCte('a')
			.fromUnnest({ id: [1], title: ['x'] }, { id: 'int4', title: 'text' });
	const lowerName = () => fn('lower', exprRef('users.name'));
	const lowerBody = (q: typeof orm) =>
		q.select('users').columns(['id', lowerName()]);

	it('reads an unaliased joined column under its emitted name (#1239)', () => {
		expect(
			unnestA()
				.withCte('c')
				.as((q) =>
					q
						.select('a')
						.join('notes', { as: 'n', on: eq('a.id', exprRef('n.postId')) })
						.columns(['id', exprRef('n.postId')]),
				)
				.query((q) => q.select('c').columns(['id', 'postId']))
				.dump().sql,
		).toBe(
			'WITH a AS (SELECT t.id AS id, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS title) AS t), c AS (SELECT a.id, n."postId" FROM a JOIN notes AS n ON a.id = n."postId") SELECT c.id, c."postId" FROM c',
		);
	});

	it('refuses an unaliased expression over a CTE read by its name (#1239)', () => {
		expect(() =>
			unnestA()
				.withCte('c')
				.as((q) =>
					q.select('a').columns(['id', fn('lower', exprRef('a.title'))]),
				)
				.query((q) => q.select('c').columns(['id', 'lower']))
				.dump(),
		).toThrow("Local relation 'c' does not project expression column 'lower'.");
	});

	it('deduplicates the same emitted field over a CTE (#1239)', () => {
		expect(
			unnestA()
				.withCte('c')
				.as((q) => q.select('a').columns(['id', 'id']))
				.query((q) => q.select('c'))
				.dump().sql,
		).toBe(
			'WITH a AS (SELECT t.id AS id, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS title) AS t), c AS (SELECT a.id FROM a) SELECT c.* FROM c',
		);
	});

	it('reads an unaliased joined declared column by its emitted name (#1223)', () => {
		expect(
			orm
				.withCte('raw')
				.as(orm.select('readings').columns(['id', 'userId']))
				.withCte('x')
				.as((q) =>
					q
						.select('raw')
						.columns(['id', exprRef('u.amount')])
						.join('users', { as: 'u', on: eq('raw.userId', exprRef('u.id')) }),
				)
				.query((q) => q.select('x').columns(['amount']))
				.dump().sql,
		).toBe(
			'WITH raw AS (SELECT readings.id, readings."userId" FROM readings), x AS (SELECT raw.id, u.amount FROM raw JOIN users AS u ON raw."userId" = u.id) SELECT x.amount FROM x',
		);
	});

	it('reads an aliased joined declared column with its read type (#1223)', () => {
		const compiled = adapter.compileCteQuery(
			orm
				.withCte('raw')
				.as(orm.select('readings').columns(['id', 'userId']))
				.withCte('x')
				.as((q) =>
					q
						.select('raw')
						.columns(['id', exprRef('u.amount').as('total')])
						.join('users', { as: 'u', on: eq('raw.userId', exprRef('u.id')) }),
				)
				.query((q) => q.select('x').columns(['total']))
				.buildIntent(),
			{ model: db.model },
		);
		expect(compiled.sql).toBe(
			'WITH raw AS (SELECT readings.id, readings."userId" FROM readings), x AS (SELECT raw.id, u.amount AS total FROM raw JOIN users AS u ON raw."userId" = u.id) SELECT x.total FROM x',
		);
		expect([...(compiled.columnMetadata ?? [])]).toEqual([
			[
				'total',
				{
					table: 'users',
					column: 'amount',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('refuses an unnamed cast read by the name the database gives it (#1237)', () => {
		expect(() =>
			orm
				.withCte('body')
				.as(
					orm
						.select('seed')
						.columns([
							fn('lower', exprRef('seed.title')),
							cast(param(1), 'integer'),
						]),
				)
				.query((q) => q.select('body').columns(['int4']))
				.dump(),
		).toThrow(
			"Local relation 'body' does not project expression column 'int4'.",
		);
	});

	it('refuses a CASE over a table read by its ELSE column (#1237)', () => {
		expect(() =>
			orm
				.withCte('c')
				.as(
					orm
						.select('seed')
						.columns([
							caseWhen(eq('seed.title', 'x'), literal('Y')).else('title'),
						]),
				)
				.query((q) => q.select('c').columns(['title']))
				.dump(),
		).toThrow("Local relation 'c' does not project expression column 'title'.");
	});

	it('requires an alias before reading a CASE over a CTE', () => {
		expect(() =>
			orm
				.withCte('raw')
				.as(orm.select('seed').columns(['id', 'title']))
				.withCte('c')
				.as((q) =>
					q
						.select('raw')
						.columns([
							caseWhen(eq('raw.title', 'x'), literal('Y')).else('title'),
						]),
				)
				.query((q) => q.select('c').columns(['title']))
				.dump(),
		).toThrow("Local relation 'c' does not project expression column 'title'.");
	});

	it('requires an alias before reading an expression through a star relay', () => {
		expect(() =>
			orm
				.withCte('b')
				.as(lowerBody(orm))
				.withCte('relay')
				.as((q) => q.select('b'))
				.query((q) => q.select('relay').columns(['lower']))
				.dump(),
		).toThrow(
			"Local relation 'relay' does not project expression column 'lower'.",
		);
	});

	it('requires an alias before a join predicate reads a CTE expression', () => {
		expect(() =>
			orm
				.withCte('b')
				.as(lowerBody(orm))
				.query((q) =>
					q
						.select('posts')
						.join('b', {
							as: 'x',
							on: and(
								eq('posts.authorId', exprRef('x.id')),
								eq('x.lower', 'ada'),
							),
						})
						.where(eq('x.lower', 'bob'))
						.columns(['id', exprRef('x.lower')]),
				)
				.dump(),
		).toThrow("Local relation 'x' does not project expression column 'lower'.");
	});

	it('reads a body with no named target by star but requires an alias for its name', () => {
		const body = () =>
			orm.withCte('c').as(orm.select('users').columns([lowerName()]));
		expect(
			body()
				.query((q) => q.select('c'))
				.dump().sql,
		).toBe('WITH c AS (SELECT lower(users.name) FROM users) SELECT c.* FROM c');
		expect(() =>
			body()
				.query((q) => q.select('c').columns(['lower']))
				.dump(),
		).toThrow("Local relation 'c' does not project expression column 'lower'.");
	});

	it('names a column a recursive CTE over a declared star does not return, in a following body (#1237)', () => {
		expect(
			createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }).compileCteQuery(
				{
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'tree',
							base: {
								type: 'select',
								from: 'categories',
								select: { type: 'all' },
								where: {
									kind: 'comparison',
									field: 'parentId',
									operator: 'eq',
									value: 1,
								},
							},
							step: {
								type: 'select',
								from: 'tree',
								select: { type: 'all' },
								where: {
									kind: 'comparison',
									field: 'id',
									operator: 'lt',
									value: 0,
								},
							},
							unionAll: true,
						},
						{
							kind: 'simpleCte',
							name: 'relay',
							query: {
								type: 'select',
								from: 'tree',
								select: { type: 'fields', fields: ['id', 'parentId'] },
							},
						},
					],
					query: { type: 'select', from: 'relay', select: { type: 'all' } },
				} as never,
				{ model: db.model },
			).sql,
		).toBe(
			'WITH RECURSIVE tree AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT tree.* FROM tree WHERE tree.id < $2), relay AS (SELECT tree.id, tree."parentId" FROM tree) SELECT relay.* FROM relay',
		);
	});

	it('refuses inferred write columns when a source expression has no alias (#1525)', () => {
		expect(() =>
			adapter.compileInsertFrom(
				{
					type: 'insert_from',
					table: 'sink',
					source: 'b',
					sourceQuery: {
						type: 'select',
						from: 'users',
						select: {
							type: 'expressions',
							columns: [
								{ kind: 'column', column: 'id' },
								{
									kind: 'function',
									name: 'lower',
									args: ['name'],
								},
							],
						},
					},
				} as never,
				{ model: db.model },
			),
		).toThrow(
			"insert-from source 'b' has an unnamed result position; alias every expression before inferring write columns",
		);
	});
});

describe('the materialized option of a CTE (#1735)', () => {
	const model = schema({
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
	} as const);
	const orm = createOrm({
		schema: model,
		adapter: createPgCompileOnlyAdapter({ model: model.model }),
	});
	const body = (score: number) =>
		orm.select('posts').columns(['id', 'title']).where(eq('score', score));
	const BODY = (n: number) =>
		`(SELECT posts.id, posts.title FROM posts WHERE posts.score = $${n})`;
	const choices = (dump: { intent: { ctes: readonly object[] } }) =>
		dump.intent.ctes.map((cte) =>
			Object.hasOwn(cte, 'materialized')
				? (cte as { materialized?: unknown }).materialized
				: 'absent',
		);

	it('emits AS MATERIALIZED for true', () => {
		const dump = orm
			.withCte('s', { materialized: true })
			.as(body(1))
			.query((db) => db.select('s').columns(['id']))
			.dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`WITH s AS MATERIALIZED ${BODY(1)} SELECT s.id FROM s`,
			[1],
		]);
		expect(choices(dump)).toStrictEqual([true]);
	});

	it('emits AS NOT MATERIALIZED for false', () => {
		const dump = orm
			.withCte('s', { materialized: false })
			.as(body(1))
			.query((db) =>
				db
					.select('s')
					.join('s', { as: 'b', on: eq('s.id', exprRef('b.id')) })
					.columns(['id']),
			)
			.dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`WITH s AS NOT MATERIALIZED ${BODY(1)} SELECT s.id FROM s JOIN s AS b ON s.id = b.id`,
			[1],
		]);
		expect(choices(dump)).toStrictEqual([false]);
	});

	it.each([
		[true, 'MATERIALIZED'],
		[false, 'NOT MATERIALIZED'],
	])(
		'applies %j to an unnest CTE, with and without an index',
		(materialized, keyword) => {
			const source = orm
				.withCte('u', { materialized })
				.fromUnnest({ id: [7] }, { id: 'int4' });
			const plain = source.query((db) => db.select('u').columns(['id'])).dump();
			expect([plain.sql, plain.params]).toStrictEqual([
				`WITH u AS ${keyword} (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT u.id FROM u`,
				[[7]],
			]);
			expect(choices(plain)).toStrictEqual([materialized]);
			const indexed = source
				.withIndex('idx')
				.query((db) => db.select('u'))
				.dump();
			expect([indexed.sql, indexed.params]).toStrictEqual([
				`WITH u AS ${keyword} (SELECT t.id AS id, t.ordinality - 1 AS idx FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS int4[])))) AS ordinality) AS t) SELECT u.* FROM u`,
				[[7]],
			]);
			expect(choices(indexed)).toStrictEqual([materialized]);
		},
	);

	it('gives each CTE the choice its own call read', () => {
		const options = { materialized: true };
		const second = orm
			.withCte('a')
			.as(body(1))
			.withCte('b', options)
			.as(body(2));
		options.materialized = false;
		const dump = second
			.withCte('c', options)
			.as(body(3))
			.withCte('d')
			.as(body(4))
			.query((db) => db.select('c').columns(['id']).where(eq('title', 't')))
			.dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`WITH a AS ${BODY(1)}, b AS MATERIALIZED ${BODY(2)}, c AS NOT MATERIALIZED ${BODY(3)}, d AS ${BODY(4)} SELECT c.id FROM c WHERE c.title = $5`,
			[1, 2, 3, 4, 't'],
		]);
		expect(choices(dump)).toStrictEqual(['absent', true, false, 'absent']);
	});

	it.each([
		[true, false, 'MATERIALIZED '],
		[false, true, 'NOT MATERIALIZED '],
		[undefined, true, ''],
	])(
		'reads the option once, before withCte returns: %j, then %j',
		(value, later, keyword) => {
			const counted = () => {
				let reads = 0;
				return {
					reads: () => reads,
					options: {
						get materialized() {
							reads += 1;
							return reads === 1 ? value : later;
						},
					},
				};
			};
			const first = counted();
			const second = counted();
			const link = orm.withCte('a', first.options);
			expect(first.reads()).toBe(1);
			const next = link.as(body(1)).withCte('b', second.options);
			expect(second.reads()).toBe(1);
			const { sql, params } = next
				.as(body(2))
				.query((db) => db.select('b').columns(['id']))
				.dump();
			expect([sql, params]).toStrictEqual([
				`WITH a AS ${keyword}${BODY(1)}, b AS ${keyword}${BODY(2)} SELECT b.id FROM b`,
				[1, 2],
			]);
			expect([first.reads(), second.reads()]).toStrictEqual([1, 1]);
		},
	);

	it.each([
		['no options object', undefined],
		['an empty object', {}],
		['an undefined choice', { materialized: undefined }],
	])('changes nothing for %s', (_, options) => {
		const dump = orm
			.withCte('u', options)
			.fromUnnest({ id: [7] }, { id: 'int4' })
			.withCte('s', options)
			.as(body(1))
			.query((db) => db.select('s').columns(['id']))
			.dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`WITH u AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t), s AS ${BODY(2)} SELECT s.id FROM s`,
			[[7], 1],
		]);
		expect(choices(dump)).toStrictEqual(['absent', 'absent']);
	});

	it.each([
		[true, 'MATERIALIZED'],
		[false, 'NOT MATERIALIZED'],
	])(
		'is kept by a chain that ends with an insert or an upsert: %j',
		(materialized, keyword) => {
			const insert = orm
				.withCte('s', { materialized })
				.as(body(1))
				.query((db) =>
					db.insert('archive').from('s', { columns: ['id', 'title'] }),
				)
				.dump();
			expect([insert.sql, insert.params]).toStrictEqual([
				`INSERT INTO archive (id, title) WITH s AS ${keyword} ${BODY(1)} SELECT s.id, s.title FROM s`,
				[1],
			]);
			const upsert = orm
				.withCte('u', { materialized })
				.fromUnnest({ id: [7] }, { id: 'int4' })
				.query((db) =>
					db
						.upsert('archive')
						.from('u', { columns: ['id'] })
						.onConflict(['id'])
						.doUpdate({ score: 9 }),
				)
				.dump();
			expect([upsert.sql, upsert.params]).toStrictEqual([
				`INSERT INTO archive (id) WITH u AS ${keyword} (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT u.id FROM u ON CONFLICT (id) DO UPDATE SET score = $2`,
				[[7], 9],
			]);
		},
	);

	it.each([
		[true, 'MATERIALIZED', 'NOT MATERIALIZED'],
		[false, 'NOT MATERIALIZED', 'MATERIALIZED'],
	])(
		'is kept beside a recursive CTE, by both compiler entry points: %j',
		(unnested, first, last) => {
			const adapter = createPgCompileOnlyAdapter({ model: model.model });
			const scan = (from: string) =>
				({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				}) as const;
			const cteQuery = {
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'unnestCte',
						name: 'u',
						columns: { id: [7] },
						types: { id: 'int4' },
						materialized: unnested,
					},
					{
						kind: 'rawCte',
						name: 'tree',
						base: scan('posts'),
						step: scan('tree'),
						unionAll: true,
					},
					{
						kind: 'simpleCte',
						name: 's',
						query: {
							...scan('posts'),
							where: {
								kind: 'comparison',
								field: 'score',
								operator: 'eq',
								value: 3,
							},
						},
						materialized: !unnested,
					},
				],
				query: scan('s'),
			} as const;
			for (const compiled of [
				adapter.compileCteQuery(cteQuery),
				adapter.compile({ cteQuery }),
			])
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH RECURSIVE u AS ${first} (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t), tree AS (SELECT posts.id FROM posts UNION ALL SELECT tree.id FROM tree), s AS ${last} (SELECT posts.id FROM posts WHERE posts.score = $2) SELECT s.id FROM s`,
					[[7], 3],
				]);
		},
	);

	it.each(['yes', null, 0, 1])('refuses %j', (materialized) => {
		const options = { materialized } as never;
		const link = orm.withCte('a').as(body(1));
		for (const call of [
			() => orm.withCte('s', options),
			() => link.withCte('s', options),
		]) {
			let refusal: unknown;
			try {
				call();
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(InvalidOperationError);
			expect((refusal as Error).message).toContain('materialized');
		}
	});

	it('refuses a string at compile time', () => {
		const link = orm.withCte('a').as(body(1));
		// @ts-expect-error materialized is a boolean
		expect(() => orm.withCte('s', { materialized: 'yes' })).toThrow();
		// @ts-expect-error materialized is a boolean
		expect(() => link.withCte('s', { materialized: 'yes' })).toThrow();
	});
});
