import {
	and,
	batchValues,
	caseWhen,
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	inSubquery,
	literal,
	notExistsSubquery,
	outerRef,
	ref,
	SubqueryExpression,
	schema,
	some,
	subquery,
} from '@dbsp/core';
import type { CompileOptions, PlanReport, WhereIntent } from '@dbsp/types';
import { createPhysicalNameInventory } from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { compileSelect } from '../adapter-compiler-select.js';
import { defaultFkDerivation } from '../assert-field.js';
import { createDeclaredNameResolver } from '../declared-name-resolver.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { createPgPhysicalModel } from '../physical-model/index.js';

const db = schema({
	calls: {
		id: { type: 'integer', primaryKey: true },
		callerId: ref('symbols', { as: 'caller' }),
		calleeId: ref('symbols', { as: 'callee' }),
	},
	symbols: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	posts: { id: { type: 'integer', primaryKey: true } },
	comments: { id: { type: 'integer', primaryKey: true }, postId: 'integer' },
	userProfiles: {
		id: { type: 'integer', primaryKey: true },
		fileId: ref('files', { as: 'file' }),
	},
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: ref('nodes', {
			roles: { parent: 'parent', children: 'children' },
		}),
	},
	files: { id: { type: 'integer', primaryKey: true } },
});
const orm = createOrm({
	schema: db,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
});
const body = (q: string) =>
	existsSubquery(
		new SubqueryExpression({
			type: 'select',
			from: 'comments',
			where: eq('postId', outerRef(q)),
		}),
	);
const on = eq('calls.id', 1);

it('manual explicit and implicit ranges bind emitted and logical qualifiers', () => {
	const results = [
		orm
			.select('calls')
			.join('symbols', { as: 'caller', on })
			.where(body('caller.id'))
			.dump(),
		orm
			.select('calls')
			.join('posts', { as: 'p', on })
			.where(body('p.id'))
			.dump(),
		orm
			.select('calls')
			.join('symbols', { as: 'caller', on })
			.where(body('symbols.id'))
			.dump(),
		orm
			.select('calls')
			.join('symbols', { on })
			.where(body('symbols.id'))
			.dump(),
		orm.select('calls').join('caller').where(body('caller.id')).dump(),
	];
	expect(
		results.map(({ sql, params }) => ({ sql, params })),
	).toMatchInlineSnapshot(`
		[
		  {
		    "params": [
		      1,
		    ],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS caller ON calls.id = $1 WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller.id)",
		  },
		  {
		    "params": [
		      1,
		    ],
		    "sql": "SELECT calls.* FROM calls JOIN posts AS p ON calls.id = $1 WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = p.id)",
		  },
		  {
		    "params": [
		      1,
		    ],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS caller ON calls.id = $1 WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller.id)",
		  },
		  {
		    "params": [
		      1,
		    ],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS symbols ON calls.id = $1 WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = symbols.id)",
		  },
		  {
		    "params": [],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS caller ON calls."callerId" = caller.id WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller.id)",
		  },
		]
	`);
});
it('join includes bind emitted aliases and a unique logical table', () => {
	const results = [
		orm
			.select('calls')
			.include('caller', { join: 'left' })
			.include('callee', { join: 'left' })
			.where(body('caller.id'))
			.dump(),
		orm
			.select('calls')
			.include('caller', { join: 'left' })
			.where(body('symbols.id'))
			.dump(),
	];
	expect(
		results.map(({ sql, params }) => ({ sql, params })),
	).toMatchInlineSnapshot(`
		[
		  {
		    "params": [],
		    "sql": "SELECT calls.*, caller.id AS "caller.id", caller.name AS "caller.name", caller.id AS __dbsp_presence_caller, callee.id AS "callee.id", callee.name AS "callee.name", callee.id AS __dbsp_presence_callee FROM calls LEFT JOIN symbols AS caller ON calls."callerId" = caller.id LEFT JOIN symbols AS callee ON calls."calleeId" = callee.id WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller.id)",
		  },
		  {
		    "params": [],
		    "sql": "SELECT calls.*, caller.id AS "caller.id", caller.name AS "caller.name", caller.id AS __dbsp_presence_caller FROM calls LEFT JOIN symbols AS caller ON calls."callerId" = caller.id WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller.id)",
		  },
		]
	`);
});
it('manual duplicate logical tables refuse ambiguity in both join orders', () => {
	for (const aliases of [
		['caller', 'callee'],
		['callee', 'caller'],
	] as const) {
		expect(() =>
			orm
				.select('calls')
				.join('symbols', { as: aliases[0], on })
				.join('symbols', { as: aliases[1], on })
				.where(body('symbols.id'))
				.dump(),
		).toThrow(
			"outerRef qualifier 'symbols' is ambiguous between 'callee', 'caller' in an enclosing query.",
		);
	}
});
it('join includes refuse logical-table ambiguity in both orders', () => {
	for (const aliases of [
		['caller', 'callee'],
		['callee', 'caller'],
	] as const) {
		expect(() =>
			orm
				.select('calls')
				.include(aliases[0], { join: 'left' })
				.include(aliases[1], { join: 'left' })
				.where(body('symbols.id'))
				.dump(),
		).toThrow(
			"outerRef qualifier 'symbols' is ambiguous between 'callee', 'caller' in an enclosing query.",
		);
	}
});
it('exact emitted qualifier wins over duplicate logical tables', () => {
	const result = orm
		.select('calls')
		.join('symbols', { as: 'symbols', on })
		.join('symbols', { as: 'callee', on })
		.where(body('symbols.id'))
		.dump();
	expect({ sql: result.sql, params: result.params }).toMatchInlineSnapshot(`
		{
		  "params": [
		    1,
		    1,
		  ],
		  "sql": "SELECT calls.* FROM calls JOIN symbols AS symbols ON calls.id = $1 JOIN symbols AS callee ON calls.id = $2 WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = symbols.id)",
		}
	`);
});
it('root, unqualified, nearest enclosing and missing qualifiers retain their contracts', () => {
	for (const q of ['calls.id', 'id']) {
		const result = orm.select('calls').where(body(q)).dump();
		expect(result.sql).toBe(
			'SELECT calls.* FROM calls WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = calls.id)',
		);
		expect(result.params).toEqual([]);
	}
	const result = orm
		.select('calls')
		.join('symbols', { as: 'caller', on })
		.where(
			existsSubquery(
				new SubqueryExpression({
					type: 'select',
					from: 'symbols',
					where: body('symbols.id'),
				}),
			),
		)
		.dump();
	expect({ sql: result.sql, params: result.params }).toMatchInlineSnapshot(`
		{
		  "params": [
		    1,
		  ],
		  "sql": "SELECT calls.* FROM calls JOIN symbols AS caller ON calls.id = $1 WHERE EXISTS (SELECT 1 FROM symbols AS symbols_sq WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = symbols_sq.id))",
		}
	`);
	expect(() => orm.select('calls').where(body('missing.id')).dump()).toThrow(
		"outerRef qualifier 'missing' is not visible in an enclosing query.",
	);
});
it('snake_case collisions reserve logical and emitted root qualifiers', () => {
	const local = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({
			model: db.model,
			dbCasing: 'snake_case',
		}),
	});
	for (const alias of ['userProfiles', 'user_profiles']) {
		for (const relationMode of [false, true]) {
			expect(() =>
				local
					.select('userProfiles')
					.join(
						relationMode ? 'file' : 'files',
						relationMode
							? { as: alias }
							: { as: alias, on: eq(`${alias}.id`, 1) },
					)
					.dump(),
			).toThrow(`Query scope already binds qualifier '${alias}'.`);
		}
	}
});

it('physical-name mappings reserve logical and emitted root qualifiers', () => {
	const original = createPgPhysicalModel({
		mode: 'logical',
		model: db.model,
		schema: 'public',
		dbCasing: 'preserve',
	});
	const physicalModel = {
		...original,
		inventory: createPhysicalNameInventory(
			original.inventory.entries.map((entry) =>
				entry.logical.kind === 'table' && entry.logical.name === 'userProfiles'
					? { ...entry, physical: 'account_profiles' }
					: entry,
			),
		),
	};
	const adapter = createPgCompileOnlyAdapter({ model: db.model });
	// Inject an explicit inventory at the adapter seam, while exercising the ORM dump path.
	adapter.compile = <T>(plan: PlanReport, options?: CompileOptions) =>
		compileSelect<T>(plan, options, {
			model: db.model,
			schemaName: undefined,
			defaultPk: 'id',
			deriveFk: defaultFkDerivation,
			physicalModel,
			declaredNames: createDeclaredNameResolver(physicalModel),
		});
	const local = createOrm({ schema: db, adapter });
	for (const alias of ['userProfiles', 'account_profiles']) {
		for (const relationMode of [false, true]) {
			expect(() =>
				local
					.select('userProfiles')
					.join(
						relationMode ? 'file' : 'files',
						relationMode
							? { as: alias }
							: { as: alias, on: eq(`${alias}.id`, 1) },
					)
					.dump(),
			).toThrow(`Query scope already binds qualifier '${alias}'.`);
		}
	}
});

it('emitted aliases survive public relation-path ambiguity and deeper bodies', () => {
	const query = orm
		.select('calls')
		.join('caller', { as: 'caller_one' })
		.join('caller', { as: 'other' });
	const results = [
		query.where(body('caller_one.id')).dump(),
		query
			.where(
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'posts',
						where: body('caller_one.id'),
					}),
				),
			)
			.dump(),
		query
			.where(
				inSubquery(
					'id',
					subquery('posts').select('id').where(body('posts.id')),
				),
			)
			.dump(),
	];
	expect(
		results.map(({ sql, params }) => ({ sql, params })),
	).toMatchInlineSnapshot(`
		[
		  {
		    "params": [],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS caller_one ON calls."callerId" = caller_one.id JOIN symbols AS other ON calls."callerId" = other.id WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller_one.id)",
		  },
		  {
		    "params": [],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS caller_one ON calls."callerId" = caller_one.id JOIN symbols AS other ON calls."callerId" = other.id WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = caller_one.id))",
		  },
		  {
		    "params": [],
		    "sql": "SELECT calls.* FROM calls JOIN symbols AS caller_one ON calls."callerId" = caller_one.id JOIN symbols AS other ON calls."callerId" = other.id WHERE calls.id = ANY (SELECT posts_subq_2.id FROM posts AS posts_subq_2 WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = posts_subq_2.id))",
		  },
		]
	`);
	expect(() => query.where(body('symbols.id')).dump()).toThrow(
		"outerRef qualifier 'symbols' is ambiguous between 'caller_one', 'other' in an enclosing query.",
	);
});

it('a relation predicate retains its own root range for a nested qualified body', () => {
	const result = orm
		.select('calls')
		.where(exists('caller', { where: body('symbols.id') }))
		.dump();
	expect({ sql: result.sql, params: result.params }).toMatchInlineSnapshot(`
		{
		  "params": [],
		  "sql": "SELECT calls.* FROM calls WHERE EXISTS (SELECT 1 FROM symbols AS symbols_exists_0 WHERE calls."callerId" = symbols_exists_0.id AND EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = symbols_exists_0.id))",
		}
	`);
});

for (const kind of [
	'existsSubquery',
	'notExistsSubquery',
	'inSubquery',
] as const) {
	it(`nested relation predicates push the nearest range for ${kind}`, () => {
		const where = eq('id', outerRef('nodes.id'));
		const existsBody = new SubqueryExpression({
			type: 'select',
			from: 'nodes',
			where,
		});
		const condition =
			kind === 'existsSubquery'
				? existsSubquery(existsBody)
				: kind === 'notExistsSubquery'
					? notExistsSubquery(existsBody)
					: inSubquery('id', subquery('nodes').select('id').where(where));
		const result = orm
			.select('nodes')
			.where(
				exists('children', { where: exists('children', { where: condition }) }),
			)
			.dump();
		const bodySql =
			kind === 'existsSubquery'
				? 'EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE nodes_sq.id = nodes_exists_1.id)'
				: kind === 'notExistsSubquery'
					? 'NOT (EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE nodes_sq.id = nodes_exists_1.id))'
					: 'nodes_exists_1.id = ANY (SELECT nodes_subq_2.id FROM nodes AS nodes_subq_2 WHERE nodes_subq_2.id = nodes_exists_1.id)';
		expect(result.sql).toBe(
			`SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0."parentId" AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.id = nodes_exists_1."parentId" AND ${bodySql}))`,
		);
		expect(result.params).toEqual([]);
	});
}

const includeDb = schema({
	users: { id: { type: 'integer', primaryKey: true } },
	posts: {
		id: { type: 'integer', primaryKey: true },
		userId: ref('users', { as: 'author', inverse: 'posts' }),
		categoryId: ref('categories', { as: 'category' }),
		editorId: ref('users', { as: 'editor', inverse: 'editedPosts' }),
		reviewerId: ref('users', { as: 'reviewer', inverse: 'reviewedPosts' }),
	},
	categories: {
		id: { type: 'integer', primaryKey: true },
		ownerId: ref('users', { as: 'owner' }),
	},
	comments: { id: { type: 'integer', primaryKey: true }, userId: 'integer' },
});
const includeOrm = createOrm({
	schema: includeDb,
	adapter: createPgCompileOnlyAdapter({ model: includeDb.model }),
});
const includeBody = existsSubquery(
	new SubqueryExpression({
		type: 'select',
		from: 'comments',
		where: eq('userId', outerRef('users.id')),
	}),
);

it('relation predicate sibling includes bind the nearest emitted logical range', () => {
	const result = includeOrm
		.select('users')
		.where(
			exists('posts', {
				include: { category: { join: 'inner' }, editor: { join: 'inner' } },
				where: includeBody,
			}),
		)
		.dump();
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 JOIN categories AS category ON posts_exists_0."categoryId" = category.id JOIN users AS editor ON posts_exists_0."editorId" = editor.id WHERE users.id = posts_exists_0."userId" AND EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."userId" = editor.id))',
	);
	expect(result.params).toEqual([]);
});

it('relation predicate linear includes retain their emitted SQL', () => {
	const result = includeOrm
		.select('users')
		.where(
			exists('posts', {
				include: { category: { join: 'inner' }, owner: { join: 'inner' } },
				where: includeBody,
			}),
		)
		.dump();
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 JOIN categories AS category ON posts_exists_0."categoryId" = category.id JOIN users AS owner ON category."ownerId" = owner.id WHERE users.id = posts_exists_0."userId" AND EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."userId" = owner.id))',
	);
	expect(result.params).toEqual([]);
});

it('relation predicate sibling includes refuse duplicate logical ranges in both orders', () => {
	for (const include of [
		{ editor: { join: 'inner' }, reviewer: { join: 'inner' } },
		{ reviewer: { join: 'inner' }, editor: { join: 'inner' } },
	] as const) {
		expect(() =>
			includeOrm
				.select('users')
				.where(
					exists('posts', {
						include,
						where: includeBody,
					}),
				)
				.dump(),
		).toThrow(
			"outerRef qualifier 'users' is ambiguous between 'editor', 'reviewer' in an enclosing query.",
		);
	}
});

it('a root-named outerRef binds the outer root in a self-join (#991)', () => {
	expect(
		orm
			.select('nodes')
			.join('parent')
			.where(
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'nodes',
						where: eq('id', outerRef('nodes.id')),
					}),
				),
			)
			.dump().sql,
	).toBe(
		'SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id WHERE EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE nodes_sq.id = nodes.id)',
	);
});

describe('a reference reads the range its FROM emits, whatever else has the same name', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const snake = (definition: Parameters<typeof schema>[0]) =>
		createOrm({
			schema: schema(definition),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
	const batchCte =
		'WITH batch AS (SELECT t.id AS id, t."camelValue" AS "camelValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "camelValue") AS t) ';
	// The CTE and a declared table are both named `batch`; the CTE is joined as `j`.
	const aliasedCte = () => {
		const orm = snake({
			users: { id, score: 'integer' },
			posts: { id, score: 'integer' },
			batch: { id, camelValue: 'integer' },
		});
		const read = orm
			.withCte('batch')
			.fromUnnest(
				{ id: [1], camelValue: [20] },
				{ id: 'int4', camelValue: 'int4' },
			);
		const capture = orm
			.select('posts')
			.columns(['score'])
			.where(eq('score', outerRef('j.camelValue')));
		return { read, capture };
	};

	it('projects a CTE column through its alias beside a declared namesake (#1235)', () => {
		const { read } = aliasedCte();
		const result = read
			.query((db) =>
				db
					.select('users')
					.join('batch', { as: 'j', on: eq('users.id', exprRef('j.id')) })
					.columns([exprRef('j.camelValue').as('seen')]),
			)
			.dump();
		expect(result.sql).toBe(
			`${batchCte}SELECT j."camelValue" AS seen FROM users JOIN batch AS j ON users.id = j.id`,
		);
		expect(result.params).toEqual([[1], [20]]);
	});

	it('correlates EXISTS to a CTE column through its alias beside a declared namesake (#1235)', () => {
		const { read } = aliasedCte();
		const result = read
			.query((db) =>
				db
					.select('users')
					.join('batch', { as: 'j', on: eq('users.id', exprRef('j.id')) })
					.columns(['id'])
					.where(
						existsSubquery(
							subquery('posts').where(eq('score', outerRef('j.camelValue'))),
						),
					),
			)
			.dump();
		expect(result.sql).toBe(
			`${batchCte}SELECT users.id FROM users JOIN batch AS j ON users.id = j.id WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = j."camelValue")`,
		);
		expect(result.params).toEqual([[1], [20]]);
	});

	it('correlates a nested SELECT to a CTE column through its alias beside a declared namesake (#1527)', () => {
		const { read, capture } = aliasedCte();
		const result = read
			.query((db) =>
				db
					.select('users')
					.join('batch', { as: 'j', on: eq('users.id', exprRef('j.id')) })
					.columns(['id'])
					.where(eq('score', capture)),
			)
			.dump();
		expect(result.sql).toBe(
			`${batchCte}SELECT users.id FROM users JOIN batch AS j ON users.id = j.id WHERE users.score = (SELECT posts.score FROM posts WHERE posts.score = j."camelValue")`,
		);
		expect(result.params).toEqual([[1], [20]]);
	});

	it('binds a qualified field of an IN body in ON to the body, not to a later join (#1486)', () => {
		const orm = snake({ users: { id }, others: { id } });
		const result = orm
			.select('others')
			.columns(['id'])
			.join('users', {
				as: 'u',
				on: and(
					eq('others.id', exprRef('u.id')),
					inSubquery(
						'u.id',
						subquery('users').select('id').where(eq('users.id', 1)),
					),
				),
			})
			.join('users', { on: eq('u.id', exprRef('users.id')) })
			.dump();
		expect(result.sql).toBe(
			'SELECT others.id FROM others JOIN users AS u ON others.id = u.id AND u.id = ANY (SELECT users_subq_0.id FROM users AS users_subq_0 WHERE users_subq_0.id = $1) JOIN users AS users ON u.id = users.id',
		);
		expect(result.params).toEqual([1]);
	});

	const groups = () =>
		createOrm({
			schema: schema({
				accountGroups: {
					id,
					score: 'integer',
					values: { type: 'integer', dbType: 'integer[]' },
				},
				flags: {
					id,
					score: 'integer',
					scoreValue: 'integer',
					groupId: ref('accountGroups', {
						as: 'group',
						inverse: { name: 'flags', many: true },
					}),
				},
				scores: { id, score: 'integer' },
			}),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
	it.each([
		[
			'EXISTS',
			'SELECT account_groups.id FROM account_groups WHERE EXISTS (SELECT 1 FROM scores AS scores_sq WHERE EXISTS (SELECT 1 FROM flags AS flags_exists_0 WHERE account_groups.id = flags_exists_0.group_id AND flags_exists_0.score = $1))',
		],
		[
			'IN',
			'SELECT account_groups.id FROM account_groups WHERE account_groups.score = ANY (SELECT scores_subq_0.score FROM scores AS scores_subq_0 WHERE EXISTS (SELECT 1 FROM flags AS flags_exists_1 WHERE account_groups.id = flags_exists_1.group_id AND flags_exists_1.score = $1))',
		],
	])(
		'correlates a typed quantifier in an %s body to the emitted enclosing table (#1488)',
		(kind, sql) => {
			const orm = groups();
			const flagged = some(orm.tables.accountGroups.flags, (flag) =>
				eq(flag.score, 7),
			);
			const body = orm.select('scores').where(flagged);
			const result = orm
				.select('accountGroups')
				.columns(['id'])
				.where(
					kind === 'IN'
						? inSubquery('score', body.columns(['score']))
						: existsSubquery(body),
				)
				.dump();
			expect(result.sql).toBe(sql);
			expect(result.params).toEqual([7]);
		},
	);

	it('reads a join alias spelled like a CTE from an IN body in ON (#1489)', () => {
		const result = groups()
			.withCte('q')
			.fromUnnest(
				{ id: [1], scoreValue: [9] },
				{ id: 'int4', scoreValue: 'int4' },
			)
			.query((db) =>
				db
					.select('accountGroups')
					.columns(['id'])
					.join('flags', {
						as: 'q',
						on: and(
							eq('accountGroups.id', exprRef('q.id')),
							inSubquery(
								'accountGroups.score',
								subquery('scores')
									.select('score')
									.where(
										and(eq('score', outerRef('q.scoreValue')), eq('id', 1)),
									),
							),
						),
					}),
			)
			.dump();
		expect(result.sql).toBe(
			'WITH q AS (SELECT t.id AS id, t."scoreValue" AS "scoreValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "scoreValue") AS t) SELECT account_groups.id FROM account_groups JOIN flags AS q ON account_groups.id = q.id AND account_groups.score = ANY (SELECT scores_subq_0.score FROM scores AS scores_subq_0 WHERE scores_subq_0.score = q.score_value AND scores_subq_0.id = $3)',
		);
		expect(result.params).toEqual([[1], [9], 1]);
	});

	it('compares an array column with an ARRAY_AGG body (#1490)', () => {
		const body = new SubqueryExpression({
			type: 'select',
			from: 'scores',
			where: eq('id', 1),
			select: {
				type: 'aggregate',
				aggregates: [{ function: 'array_agg', field: 'score' }],
			},
		});
		const result = groups()
			.select('accountGroups')
			.columns(['id'])
			.where(body.toWhereIntent('values', 'eq'))
			.dump();
		expect(result.sql).toBe(
			'SELECT account_groups.id FROM account_groups WHERE account_groups.values = (SELECT array_agg(scores_subq_0.score) FROM scores AS scores_subq_0 WHERE scores_subq_0.id = $1)',
		);
		expect(result.params).toEqual([1]);
	});

	it.each([
		[
			'a sort',
			inSubquery(
				'id',
				new SubqueryExpression({
					type: 'select',
					from: 'eligible',
					select: { type: 'fields', fields: ['id'] },
					orderBy: [
						{
							field: 'eligible.category.title',
							direction: 'desc',
							nulls: 'last',
						},
					],
					limit: 1,
				}),
			),
			'items.id = ANY (SELECT eligible_subq_0.id FROM eligible AS eligible_subq_0 ORDER BY eligible_subq_0."category.title" DESC NULLS LAST LIMIT 1)',
		],
		[
			'an aggregate',
			new SubqueryExpression({
				type: 'select',
				from: 'eligible',
				select: {
					type: 'aggregate',
					aggregates: [{ function: 'max', field: 'eligible.category.title' }],
				},
			}).toWhereIntent('title', 'eq'),
			'items.title = (SELECT max(eligible_subq_0."category.title") FROM eligible AS eligible_subq_0)',
		],
	])(
		'keeps a dotted CTE output as one column in %s of a predicate body (#1491)',
		(_name, where, condition) => {
			const result = snake({ items: { id, title: 'text' } })
				.withCte('eligible')
				.as((db) =>
					db
						.select('items')
						.columns(['id', exprRef('items.title').as('category.title')]),
				)
				.query((db) => db.select('items').columns(['id']).where(where))
				.dump();
			expect(result.sql).toBe(
				`WITH eligible AS (SELECT items.id, items.title AS "category.title" FROM items) SELECT items.id FROM items WHERE ${condition}`,
			);
			expect(result.params).toEqual([]);
		},
	);

	it('names the emitted parent in a correlated include filter (#1496)', () => {
		const result = snake({
			parentThings: {
				id,
				someFlag: 'integer',
				childId: ref('childThings', { as: 'child' }),
			},
			childThings: { id, someFlag: 'integer' },
		})
			.select('parentThings')
			.columns(['id'])
			.include('child', {
				join: 'left',
				where: eq('someFlag', outerRef('someFlag')),
			})
			.dump();
		expect(result.sql).toBe(
			'SELECT parent_things.id, child.id AS "child.id", child.some_flag AS "child.someFlag", child.id AS __dbsp_presence_child FROM parent_things LEFT JOIN child_things AS child ON parent_things.child_id = child.id WHERE child.some_flag = parent_things.some_flag',
		);
		expect(result.params).toEqual([]);
	});

	const rankBody = () =>
		subquery('scores').where(eq('rank', outerRef('batch.camelValue')));
	const batchBodies = [
		[
			'an EXISTS',
			() => existsSubquery(rankBody()),
			'EXISTS (SELECT 1 FROM scores AS scores_sq WHERE scores_sq.rank = batch."camelValue")',
		],
		[
			'an IN',
			() => inSubquery('rank', rankBody().select('rank')),
			'users_exists_1.rank = ANY (SELECT scores_subq_2.rank FROM scores AS scores_subq_2 WHERE scores_subq_2.rank = batch."camelValue")',
		],
	] as const;
	const namesakes = [
		['no declared namesake', {}],
		['a declared namesake', { batch: { id, camelValue: 'integer' } }],
	] as const;
	it.each(
		batchBodies.flatMap(([kind, where, sql]) =>
			namesakes.map(
				([name, extra]) => [kind, name, where, extra, sql] as const,
			),
		),
	)(
		'reads a joined batch from %s body under a relation filter, with %s (#1503)',
		(_kind, _name, where, extra, bodySql) => {
			const orm = snake({
				users: { id, rank: 'integer' },
				posts: { id, authorId: ref('users', { as: 'author' }) },
				scores: { id, rank: 'integer' },
				...extra,
			});
			const result = orm
				.select('posts')
				.columns(['id'])
				.join(
					batchValues(
						[[1], [20]],
						['id', 'camelValue'],
						['integer', 'integer'],
						{
							alias: 'batch',
						},
					),
					{ on: eq('posts.id', exprRef('batch.id')) },
				)
				.where(exists('author', { where: where() }))
				.dump();
			expect(result.sql).toBe(
				`SELECT posts.id FROM posts JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS "camelValue") AS batch ON posts.id = batch.id WHERE EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE posts.author_id = users_exists_1.id AND ${bodySql})`,
			);
			expect(result.params).toEqual([[1], [20]]);
		},
	);

	// The batch alias is the name of the included table; its column keeps its own spelling.
	const profiles = (where?: WhereIntent) => {
		const orm = snake({
			userProfiles: {
				id,
				score: 'integer',
				authorId: ref('authors', { as: 'writer' }),
			},
			authors: { id, camelValue: 'integer' },
			posts: { id, score: 'integer' },
		});
		const read = orm
			.select('userProfiles')
			.columns(['id'])
			.include('writer', { join: 'left', ...(where && { where }) })
			.join(
				batchValues([[1], [30]], ['id', 'camelValue'], ['integer', 'integer'], {
					alias: 'authors',
				}),
				{ on: eq('userProfiles.id', exprRef('authors.id')) },
			);
		const capture = eq('score', outerRef('writer.camelValue'));
		return { orm, read, capture };
	};
	const profilesSql = (ids: string, values: string) =>
		`SELECT user_profiles.id, writer.id AS "writer.id", writer.camel_value AS "writer.camelValue", writer.id AS __dbsp_presence_writer FROM user_profiles JOIN (SELECT pg_catalog.unnest(CAST(${ids} AS integer[])) AS id, pg_catalog.unnest(CAST(${values} AS integer[])) AS "camelValue") AS authors ON user_profiles.id = authors.id LEFT JOIN authors AS writer ON user_profiles.author_id = writer.id WHERE `;
	it.each([
		[
			'a nested SELECT',
			() => {
				const { orm, read, capture } = profiles();
				return read.where(
					eq('score', orm.select('posts').columns(['score']).where(capture)),
				);
			},
			`${profilesSql('$1', '$2')}user_profiles.score = (SELECT posts.score FROM posts WHERE posts.score = writer.camel_value)`,
			[[1], [30]],
		],
		[
			'EXISTS',
			() => {
				const { read, capture } = profiles();
				return read.where(existsSubquery(subquery('posts').where(capture)));
			},
			`${profilesSql('$1', '$2')}EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = writer.camel_value)`,
			[[1], [30]],
		],
		[
			'the include filter',
			() => profiles(eq('camelValue', 20)).read,
			`${profilesSql('$2', '$3')}writer.camel_value = $1`,
			[20, [1], [30]],
		],
	])(
		'reads an included table beside a batch alias of the same name in %s (#1529)',
		(_name, build, sql, params) => {
			const result = build().dump();
			expect(result.sql).toBe(sql);
			expect(result.params).toEqual(params);
		},
	);

	const blog = () =>
		snake({
			users: { id, score: 'integer' },
			posts: {
				id,
				userId: ref('users', { as: 'author', inverse: 'posts' }),
			},
			tags: { id, postId: ref('posts', { as: 'post' }) },
		});
	const missingKey =
		"Relation 'posts' target 'posts' resolves to the CTE 'posts', which does not project 'userId' (join key). Available: id";
	it.each([
		...(['cte', 'lateral'] as const).map(
			(strategy) =>
				[
					`the join key of a ${strategy} include`,
					() =>
						blog()
							.withCte('posts')
							.fromUnnest({ id: [1] }, { id: 'int4' })
							.query((db) =>
								db
									.select('users')
									.include('posts')
									.withPlanOptions({ defaultIncludeStrategy: strategy }),
							),
					missingKey,
				] as const,
		),
		[
			'a filter on an include of an EXISTS',
			() =>
				blog()
					.withCte('users')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query((db) =>
						db.select('tags').where(
							exists('post', {
								include: { author: { join: 'inner' } },
								where: eq('author.score', 1),
							}),
						),
					),
			"Local relation 'author' does not project expression column 'score'.",
		],
		[
			'the result of a nested CASE',
			() =>
				blog()
					.withCte('few')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query((db) =>
						db
							.select('users')
							.join('few', { as: 'f', on: eq('users.id', exprRef('f.id')) })
							.columns([
								caseWhen(
									eq('id', 1),
									caseWhen(eq('id', 1), exprRef('f.score')).else(literal(0)),
								)
									.else(literal(0))
									.as('n'),
							]),
					),
			"Local relation 'f' does not project expression column 'score'.",
		],
	] as const)(
		'refuses a column its CTE does not return in %s (#770)',
		(_name, build, message) => {
			expect(() => build().dump()).toThrow(message);
		},
	);
});
