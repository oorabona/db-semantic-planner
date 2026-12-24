import {
	aggOrderBy,
	and,
	array,
	caseWhen,
	cast,
	createOrm,
	ExpressionRef,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	inSubquery,
	isNull,
	namedArg,
	not,
	op,
	or,
	outerRef,
	param,
	plan,
	ref,
	SubqueryExpression,
	schema,
	star,
	subquery,
} from '@dbsp/core';
import type { WhereIntent } from '@dbsp/types';
import { expect, it, vi } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const definition = {
	posts: { id: 'integer', title: 'string', deletedAt: 'timestamp' },
} as const;

it('refuses object default filters with a table name and condition helper hint', () => {
	expect(() =>
		schema(definition, undefined, {
			defaultFilters: { posts: { deletedAt: null } as unknown as WhereIntent },
		}),
	).toThrowError(
		/^Default filter for table 'posts': expected a condition intent built with condition helpers, for example isNull\('deletedAt'\)$/,
	);
});

it('keeps helper conditions on tables declaring intent-shaped column names', () => {
	const db = schema({
		events: {
			id: 'integer',
			kind: 'string',
			field: 'string',
			operator: 'string',
			value: 'string',
		},
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const dump = orm.select('events').where(eq('id', 7)).dump();
	expect(dump.sql).toBe('SELECT events.* FROM events WHERE events.id = $1');
	expect(dump.params).toEqual([7]);
});

it('accepts nested conditions on declared columns', () => {
	const filter = and(isNull('deletedAt'), eq('title', 'x'));
	expect(
		schema(definition, undefined, { defaultFilters: { posts: filter } })
			.defaultFilters?.posts,
	).toEqual(filter);
});

it.each([
	[
		{ field: 'deletedAt', op: 'isNull' },
		"expected a condition intent built with condition helpers, for example isNull('deletedAt')",
	],
	[
		exists('authored'),
		"exists('authored'): no relation 'authored' is declared on table 'posts'. Use existsSubquery(orm.select(...)) with a projection-free body for an EXISTS over an undeclared or uncorrelated subquery.",
	],
	[
		isNull('author.deletedAt'),
		"exists('author'): no relation 'author' is declared on table 'posts'. Use existsSubquery(orm.select(...)) with a projection-free body for an EXISTS over an undeclared or uncorrelated subquery.",
	],
	[
		existsSubquery(new SubqueryExpression({ type: 'select', from: 'posts' })),
		"forbidden condition kind 'subquery'",
	],
	[
		inSubquery('id', subquery('posts').select('id')),
		"forbidden subquery in 'in'",
	],
	[isNull('missing'), "invalid column 'missing'"],
	[
		and(isNull('deletedAt'), { field: 'title' } as unknown as WhereIntent),
		"Unsupported predicate kind 'undefined'",
	],
	...[
		'mystery',
		'notExists',
		'some',
		'every',
		'none',
		'relationFilter',
		'notExistsSubquery',
		'subquery',
		'expression',
	].map((kind): [unknown, string] => [
		// An object that only names a kind is not a condition intent (#624).
		{ kind },
		"expected a condition intent built with condition helpers, for example isNull('deletedAt')",
	]),
	[eq('id', outerRef('id')), 'outerRef() requires an enclosing query range.'],
	[not(or(isNull('deletedAt'), isNull('absent'))), "invalid column 'absent'"],
])(
	'refuses unsupported default filter %j at schema construction',
	(filter, reason) => {
		expect(() =>
			schema(definition, undefined, {
				defaultFilters: { posts: filter as WhereIntent },
			}),
		).toThrowError(`Default filter for table 'posts': ${reason}`);
	},
);

it('refuses branded references to invisible tables during schema construction', () => {
	expect(() =>
		schema({ ...definition, authors: { id: 'integer' } }, undefined, {
			defaultFilters: { posts: eq('id', ref('authors.id')) },
		}),
	).toThrowError(
		"Default filter for table 'posts': WHERE qualifier 'authors' is not visible in this query.",
	);
});

it.each([{ outer: true }, { kind: 'subquery' }])(
	'binds unbranded object payload %j without interpreting it as an operand',
	(payload) => {
		const db = schema(
			{ posts: { id: 'integer', payload: 'jsonb' } },
			undefined,
			{
				defaultFilters: { posts: eq('payload', payload) },
			},
		);
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
		const dump = orm.select('posts').dump();
		expect(dump.sql).toBe('SELECT posts.* FROM posts WHERE posts.payload = $1');
		expect(dump.params).toEqual([payload]);
	},
);

it.each([
	[exprRef('id').eq(7), 'SELECT posts.* FROM posts WHERE posts.id = $1', [7]],
	[
		isNull('posts.deletedAt'),
		'SELECT posts.* FROM posts WHERE posts."deletedAt" IS NULL',
		[],
	],
	[
		eq('id', ref('posts.id')),
		'SELECT posts.* FROM posts WHERE posts.id = posts.id',
		[],
	],
])('accepts and emits own-range default filter %j', (filter, sql, params) => {
	const db = schema(definition, undefined, {
		defaultFilters: { posts: filter },
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	expect(orm.select('posts').dump()).toMatchObject({ sql, params });
});

it('accepts nested own-range expression operands', () => {
	const filter = fn(
		'coalesce',
		cast(caseWhen(eq('id', 7), exprRef('posts.id')).else(param(0)), 'integer'),
		namedArg('value', array(exprRef('id'), param(1))),
	).eq(7);
	expect(
		schema(definition, undefined, { defaultFilters: { posts: filter } })
			.defaultFilters?.posts,
	).toBe(filter);
});

it.each([
	[
		fn('abs', exprRef('authors.id')).eq(7),
		"WHERE qualifier 'authors' is not visible in this query.",
	],
	[
		new ExpressionRef({
			kind: 'subquery',
			query: subquery('posts').select('id').build().intent,
		}).eq(7),
		"forbidden operand 'subquery'",
	],
	[
		fn('count', exprRef('id')).filter(exists('author')).eq(7),
		"forbidden condition kind 'relation'",
	],
])(
	'refuses another range inside expression %j with its table named',
	(filter, reason) => {
		expect(() =>
			schema(
				{
					...definition,
					posts: { ...definition.posts, authorId: ref('authors') },
					authors: { id: 'integer' },
				},
				undefined,
				{ defaultFilters: { posts: filter } },
			),
		).toThrowError(`Default filter for table 'posts': ${reason}`);
	},
);

it.each([
	op('+', exprRef('id'), param(1)).eq(7),
	exprRef('id').eq(cast(exprRef('posts.id'), 'integer')),
	eq('id', cast(exprRef('posts.id'), 'integer')),
])('accepts own-range expression kind and RHS %j', (filter) => {
	expect(
		schema(definition, undefined, { defaultFilters: { posts: filter } })
			.defaultFilters?.posts,
	).toBe(filter);
});

it('refuses relation paths to another table', () => {
	expect(() =>
		schema(
			{
				posts: { ...definition.posts, authorId: ref('authors') },
				authors: { id: 'integer' },
			},
			undefined,
			{ defaultFilters: { posts: isNull('author.id') } },
		),
	).toThrowError(
		"Default filter for table 'posts': forbidden condition kind 'relation'",
	);
});

// #961: schema validation must refuse expressions invalid in a scan WHERE.
it.each([
	[fn('count', star()).filter(eq('id', 7)).eq(1), 'forbidden aggregate call'],
	[
		fn('array_agg', exprRef('id'), aggOrderBy('posts.id')).eq(1),
		'forbidden aggregate call',
	],
	[
		new ExpressionRef({
			kind: 'customFn',
			name: 'array_agg',
			args: [exprRef('id').intent],
			distinct: true,
		}).eq(1),
		'forbidden aggregate call',
	],
	[
		new ExpressionRef({ kind: 'aggregate', function: 'count', field: '*' }).eq(
			1,
		),
		'forbidden aggregate call',
	],
	[star().eq(1), "forbidden operand 'star' outside a function argument"],
	[
		namedArg('value', exprRef('id')).eq(1),
		"forbidden operand 'namedArg' outside a function argument",
	],
])('refuses #961 default filter %j at schema()', (filter, reason) => {
	expect(() =>
		schema(definition, undefined, { defaultFilters: { posts: filter } }),
	).toThrowError(`Default filter for table 'posts': ${reason}`);
});

it('refuses a self-relation as another range at schema()', () => {
	expect(() =>
		schema(
			{
				posts: {
					...definition.posts,
					parentId: ref('posts', {
						nullable: true,
						roles: { parent: 'parent', children: 'children' },
					}),
				},
			},
			undefined,
			{ defaultFilters: { posts: isNull('parent.id') } },
		),
	).toThrowError(
		"Default filter for table 'posts': forbidden condition kind 'relation'",
	);
});

it('accepts a scalar function over its own column with exact SQL', () => {
	const db = schema(definition, undefined, {
		defaultFilters: { posts: fn('abs', exprRef('id')).eq(7) },
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	expect(orm.select('posts').dump()).toMatchObject({
		sql: 'SELECT posts.* FROM posts WHERE abs(posts.id) = $1',
		params: [7],
	});
});

it('leaves generic count to PostgreSQL while refusing a structurally marked aggregate', () => {
	const filter = fn('count', exprRef('id')).eq(1);
	expect(
		schema(definition, undefined, { defaultFilters: { posts: filter } })
			.defaultFilters?.posts,
	).toBe(filter);
	expect(() =>
		schema(definition, undefined, {
			defaultFilters: {
				posts: new ExpressionRef({
					kind: 'aggregate',
					function: 'count',
					field: 'id',
				}).eq(1),
			},
		}),
	).toThrowError("Default filter for table 'posts': forbidden aggregate call");
});

it('applies the default filter beside an authored occurrence of the same object in a direct plan (#1514)', () => {
	const shared = eq('id', 7);
	const db = schema(definition, undefined, {
		defaultFilters: { posts: shared },
	});
	const adapter = createPgCompileOnlyAdapter({ model: db.model });
	const orm = createOrm({ schema: db, adapter });
	const compile = (intent: Parameters<typeof plan>[0]) => {
		const { sql, parameters } = adapter.compile(
			plan(intent, db.model, { defaultFilters: { posts: shared } }),
			{ model: db.model },
		);
		return { sql, parameters };
	};
	const read = {
		type: 'select',
		from: 'posts',
		select: { type: 'fields', fields: ['title'] },
	} as const;

	// A builder that adds the filter first must not turn the object into its own.
	const built = orm.select('posts').columns(['title']).plan().intent;

	expect(compile({ ...read, where: shared })).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND posts.id = $2',
		parameters: [7, 7],
	});
	expect(compile({ ...read, where: and(shared, eq('title', 'a')) })).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND posts.id = $2 AND posts.title = $3',
		parameters: [7, 7, 'a'],
	});
	expect(compile(read)).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1',
		parameters: [7],
	});

	// An intent a builder already filtered keeps its single occurrence, also in a
	// shallow copy that holds the same WHERE node.
	expect(compile(built)).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1',
		parameters: [7],
	});
	expect(compile({ ...built, limit: 2 })).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 LIMIT 2',
		parameters: [7],
	});

	// Under an OR the builder's occurrence does not filter the whole read.
	expect(
		compile({ ...built, where: or(built.where!, eq('title', 'a')) }),
	).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND (posts.id = $2 OR posts.title = $3)',
		parameters: [7, 7, 'a'],
	});

	// Another filter in force does not count as applied.
	const other = adapter.compile(
		plan(built, db.model, { defaultFilters: { posts: eq('id', 8) } }),
		{ model: db.model },
	);
	expect({ sql: other.sql, parameters: other.parameters }).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND posts.id = $2',
		parameters: [8, 7],
	});
	const equal = adapter.compile(
		plan(built, db.model, { defaultFilters: { posts: eq('id', 7) } }),
		{ model: db.model },
	);
	expect({ sql: equal.sql, parameters: equal.parameters }).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND posts.id = $2',
		parameters: [7, 7],
	});

	// Without a filter in force the builder's occurrence is an ordinary condition.
	const unfiltered = adapter.compile(plan(built, db.model), {
		model: db.model,
	});
	expect({ sql: unfiltered.sql, parameters: unfiltered.parameters }).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1',
		parameters: [7],
	});
});

it('recognises a filter injected by another loaded copy of core (#1514)', async () => {
	const shared = eq('id', 7);
	const load = async () => {
		const core = await import('@dbsp/core');
		const pgsql = await import('../pgsql-adapter.js');
		const db = core.schema(definition, undefined, {
			defaultFilters: { posts: shared },
		});
		const adapter = pgsql.createPgCompileOnlyAdapter({ model: db.model });
		return {
			plan: core.plan,
			built: core
				.createOrm({ schema: db, adapter })
				.select('posts')
				.columns(['title'])
				.plan().intent,
			compile: (intent: Parameters<typeof plan>[0], filter: WhereIntent) => {
				const { sql, parameters } = adapter.compile(
					core.plan(intent, db.model, { defaultFilters: { posts: filter } }),
					{ model: db.model },
				);
				return { sql, parameters };
			},
		};
	};
	const first = await load();
	vi.resetModules();
	const second = await load();
	expect(second.plan).not.toBe(first.plan);

	const once = {
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1',
		parameters: [7],
	};
	expect(second.compile(first.built, shared)).toEqual(once);
	expect(first.compile(second.built, shared)).toEqual(once);
	// The other copy's occurrence still counts only for the filter it copies.
	expect(second.compile(first.built, eq('id', 8))).toEqual({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND posts.id = $2',
		parameters: [8, 7],
	});
});

it('binds a reused injected filter to the relation it is written for (#1514)', () => {
	const db = schema(
		{
			users: { id: { type: 'integer', primaryKey: true }, active: 'boolean' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				userId: ref('users', { as: 'user' }),
				active: 'boolean',
			},
		} as const,
		undefined,
		{ defaultFilters: { posts: eq('active', true) } },
	);
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const where = orm.select('posts').plan().intent.where!;
	expect(
		orm.select('posts').columns(['id']).where(exists('user', { where })).dump(),
	).toMatchObject({
		sql: 'SELECT posts.id FROM posts WHERE posts.active = $1 AND EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts."userId" = users_exists_0.id AND users_exists_0.active = $2)',
		params: [true, true],
	});
});

it('applies a default filter that is a conjunction once (#1514)', () => {
	const db = schema(definition, undefined, {
		defaultFilters: { posts: and(eq('id', 7), isNull('deletedAt')) },
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	expect(orm.select('posts').columns(['title']).dump()).toMatchObject({
		sql: 'SELECT posts.title FROM posts WHERE posts.id = $1 AND posts."deletedAt" IS NULL',
		params: [7],
	});
});
