import {
	aggOrderBy,
	and,
	batchValues,
	caseWhen,
	cast,
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	inSubquery,
	lag,
	literal,
	not,
	notExistsSubquery,
	op,
	outerRef,
	param,
	type QueryBuilder,
	raw,
	ref,
	relationColumn,
	rowNumber,
	SubqueryExpression,
	schema,
	some,
	sql,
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
	for (const alias of ['userProfiles', 'user_profiles'] as const) {
		for (const relationMode of [false, true]) {
			expect(() =>
				(relationMode
					? local.select('userProfiles').join('file', { as: alias })
					: local.select('userProfiles').join('files', {
							as: alias,
							on: eq(`${alias}.id`, 1),
						})
				).dump(),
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
	for (const alias of ['userProfiles', 'account_profiles'] as const) {
		for (const relationMode of [false, true]) {
			expect(() =>
				(relationMode
					? local.select('userProfiles').join('file', { as: alias })
					: local.select('userProfiles').join('files', {
							as: alias,
							on: eq(`${alias}.id`, 1),
						})
				).dump(),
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

	// A CTE, a join alias or a batch alias may share one name; each reference
	// reads the range its FROM emits, under the spelling that range returns.
	const tables = {
		users: { id, score: 'integer' },
		accounts: { id, scoreValue: 'integer' },
		posts: { id, authorId: ref('users', { as: 'author' }) },
		scores: { id, score: 'integer' },
		userNodes: {
			id,
			nodeRank: 'integer',
			parentId: ref('userNodes', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
		articles: { id },
		articleTopics: {
			topicId: id,
			articleId: ref('articles', { as: 'article', inverse: 'topics' }),
		},
		lists: { id, tags: { type: 'integer', dbType: 'integer[]' } },
		pairs: {
			id,
			numbers: { type: 'integer', dbType: 'integer[]' },
			words: { type: 'text', dbType: 'text[]' },
		},
	} as const;
	const named = (name: string) =>
		snake(tables)
			.withCte(name)
			.fromUnnest(
				{ id: [1], scoreValue: [5] },
				{ id: 'int4', scoreValue: 'int4' },
			);
	const namedSql = (name: string) =>
		`WITH ${name} AS (SELECT t.id AS id, t."scoreValue" AS "scoreValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "scoreValue") AS t) `;
	const batchOf = (alias: string) =>
		batchValues([[1], [20]], ['id', 'camelValue'], ['integer', 'integer'], {
			alias,
		});
	const batchSql = (ids: string, values: string, alias: string) =>
		`(SELECT pg_catalog.unnest(CAST(${ids} AS integer[])) AS id, pg_catalog.unnest(CAST(${values} AS integer[])) AS "camelValue") AS ${alias}`;
	const oneId = () => batchValues([[1]], ['id'], ['integer']);
	const topics = (strategy: 'json_agg' | 'lateral') =>
		snake({
			...tables,
			articleTopics: {
				topicId: id,
				articleId: ref('articles', {
					as: 'article',
					inverse: 'topics',
					unique: strategy === 'lateral',
				}),
			},
		})
			.withCte('articleTopics')
			.fromUnnest(
				{ topicId: [77], articleId: [4] },
				{ topicId: 'int4', articleId: 'int4' },
			)
			.query((db) =>
				db
					.select('articles')
					.include('topics')
					.withPlanOptions({ defaultIncludeStrategy: strategy }),
			);
	const topicsSql =
		'WITH "articleTopics" AS (SELECT t."topicId" AS "topicId", t."articleId" AS "articleId" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS "topicId", pg_catalog.unnest(CAST($2 AS int4[])) AS "articleId") AS t) ';
	it.each([
		[
			'a table joined under the name of a CTE, in WHERE (#1328)',
			() =>
				named('walk').query((db) =>
					db
						.select('users')
						.columns(['id'])
						.join('accounts', {
							as: 'walk',
							on: eq('users.id', exprRef('walk.id')),
						})
						.where(eq('walk.scoreValue', 7)),
				),
			`${namedSql('walk')}SELECT users.id FROM users JOIN accounts AS walk ON users.id = walk.id WHERE walk.score_value = $3`,
			[[1], [5], 7],
		],
		[
			'an include named like a CTE, in its WHERE (#1328)',
			() =>
				snake({
					posts: { id, authorId: ref('accounts', { as: 'author' }) },
					accounts: { id, scoreValue: 'integer' },
				})
					.withCte('author')
					.fromUnnest(
						{ id: [1], scoreValue: [5] },
						{ id: 'int4', scoreValue: 'int4' },
					)
					.query((db) =>
						db
							.select('posts')
							.columns(['id'])
							.include('author', {
								join: 'left',
								where: op('=', exprRef('author.scoreValue'), param(7)).eq(true),
							}),
					),
			`${namedSql('author')}SELECT posts.id, author.id AS "author.id", author.score_value AS "author.scoreValue", author.id AS __dbsp_presence_author FROM posts LEFT JOIN accounts AS author ON posts.author_id = author.id WHERE (author.score_value = $3) = $4`,
			[[1], [5], 7, true],
		],
		[
			'a batch root joined to a table (#1259)',
			() =>
				snake(tables)
					.from(oneId())
					.join('users', { as: 'u', on: eq('batch.id', exprRef('u.id')) }),
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS batch JOIN users AS u ON batch.id = u.id',
			[[1]],
		],
		[
			'a batch root joined to a CTE (#1259)',
			() => {
				const orm = snake(tables);
				return orm
					.withCte('walk')
					.fromUnnest(
						{ id: [1], scoreValue: [5] },
						{ id: 'int4', scoreValue: 'int4' },
					)
					.query(
						orm.from(oneId()).join('walk' as never, {
							as: 'w',
							on: eq('batch.id', exprRef('w.id')),
						}) as never,
					);
			},
			`${namedSql('walk')}SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($3 AS integer[])) AS id) AS batch JOIN walk AS w ON batch.id = w.id`,
			[[1], [5], [1]],
		],
		[
			'a batch root joined to a second batch (#1259)',
			() =>
				snake(tables)
					.from(oneId())
					.join(batchOf('b'), { on: eq('batch.id', exprRef('b.id')) }),
			`SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS batch JOIN ${batchSql('$2', '$3', 'b')} ON batch.id = b.id`,
			[[1], [1], [20]],
		],
		[
			'a relation joined from a batch root named like its target (#1577)',
			() =>
				snake(tables)
					.from(
						batchValues(
							[[6], [5]],
							['id', 'parentId'],
							['integer', 'integer'],
							{ alias: 'userNodes' },
						),
					)
					.join('parent' as never),
			'SELECT "userNodes".* FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS "parentId") AS "userNodes" JOIN user_nodes AS parent ON "userNodes"."parentId" = parent.id',
			[[6], [5]],
		],
		[
			'a relation whose target has a column that the batch root of its name lacks (#1577)',
			() =>
				snake(tables)
					.from(
						batchValues(
							[[6], [5]],
							['id', 'parentId'],
							['integer', 'integer'],
							{ alias: 'userNodes' },
						),
					)
					.join('parent' as never)
					.columns([exprRef('parent.nodeRank').as('rank')] as never),
			'SELECT parent.node_rank AS rank FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS "parentId") AS "userNodes" JOIN user_nodes AS parent ON "userNodes"."parentId" = parent.id',
			[[6], [5]],
		],
		[
			'a json_agg include of a CTE (#1576)',
			() => topics('json_agg'),
			`${topicsSql}SELECT articles.*, COALESCE((SELECT json_agg(jsonb_build_object('topicId', CAST(ROW(CAST(pg_typeof(COALESCE(__t__."topicId", NULL)) AS oid), __t__."topicId") AS text), 'articleId', CAST(ROW(CAST(pg_typeof(COALESCE(__t__."articleId", NULL)) AS oid), __t__."articleId") AS text)) ORDER BY __t__."topicId" ASC NULLS LAST) FROM "articleTopics" AS __t__ WHERE __t__."articleId" = articles.id), '[]'::json) AS topics_json FROM articles`,
			[[77], [4]],
		],
		[
			'a lateral include of a CTE (#1576)',
			() => topics('lateral'),
			`${topicsSql}SELECT articles.*, "articleTopics_lat_0"."topicId" AS "topics.topicId", "articleTopics_lat_0"."articleId" AS "topics.articleId", "articleTopics_lat_0".__dbsp_presence_topics AS __dbsp_presence_topics FROM articles LEFT JOIN LATERAL (SELECT "articleTopics_inner_0"."topicId", "articleTopics_inner_0"."articleId", "articleTopics_inner_0"."articleId" AS __dbsp_presence_topics FROM "articleTopics" AS "articleTopics_inner_0" WHERE "articleTopics_inner_0"."articleId" = articles.id) AS "articleTopics_lat_0" ON true`,
			[[77], [4]],
		],
	] as const)('spells the columns of %s', (_name, build, sql, params) => {
		const result = build().dump();
		expect(result.sql).toBe(sql);
		expect(result.params).toEqual(params);
	});

	it('reads a batch root, not the CTE of its name', () => {
		const orm = snake(tables);
		const read = (query: () => { dump(): unknown }) =>
			orm
				.withCte('walk')
				.fromUnnest(
					{ id: [1], scoreValue: [5] },
					{ id: 'int4', scoreValue: 'int4' },
				)
				.query(query() as never)
				.dump();
		const root = () => orm.from(batchOf('walk'));
		const from = batchSql('$3', '$4', 'walk');
		for (const [query, sql] of [
			[
				() =>
					root()
						.columns([exprRef('walk.camelValue').as('v')] as never)
						.orderBy('camelValue' as never),
				`SELECT walk."camelValue" AS v FROM ${from} ORDER BY walk."camelValue" ASC`,
			],
			[
				() =>
					root()
						.columns(['id'] as never)
						.where(
							existsSubquery(
								subquery('walk').where(
									eq('scoreValue', outerRef('walk.camelValue')),
								),
							),
						),
				`SELECT walk.id FROM ${from} WHERE EXISTS (SELECT 1 FROM walk AS walk_sq WHERE walk_sq."scoreValue" = walk."camelValue")`,
			],
		] as const)
			expect(read(query)).toMatchObject({
				sql: `${namedSql('walk')}${sql}`,
				params: [[1], [5], [1], [20]],
			});
		expect(() =>
			read(() => root().columns([exprRef('walk.scoreValue').as('v')] as never)),
		).toThrow(new Error("Batch 'walk' has no column 'scoreValue'."));
	});

	const batchBody = () =>
		subquery('scores').where(eq('score', outerRef('batch.camelValue')));
	const nestedScore = () =>
		snake(tables)
			.select('scores')
			.columns(['score'])
			.where(eq('score', outerRef('batch.camelValue')));
	it.each(
		(
			[
				[
					'projected',
					(db: ReturnType<typeof snake>) =>
						db
							.select('users')
							.join(batchOf('batch'), {
								on: eq('users.id', exprRef('batch.id')),
							})
							.columns(['id', batchBody().select('id').asExpr('s')]),
					`SELECT users.id, (SELECT scores.id FROM scores WHERE scores.score = batch."camelValue") AS s FROM users JOIN ${batchSql('$3', '$4', 'batch')} ON users.id = batch.id`,
				],
				[
					'compared in WHERE',
					(db: ReturnType<typeof snake>) =>
						db
							.select('users')
							.columns(['id'])
							.join(batchOf('batch'), {
								on: eq('users.id', exprRef('batch.id')),
							})
							.where(eq('score', nestedScore())),
					`SELECT users.id FROM users JOIN ${batchSql('$3', '$4', 'batch')} ON users.id = batch.id WHERE users.score = (SELECT scores.score FROM scores WHERE scores.score = batch."camelValue")`,
				],
				[
					'compared under a relation filter',
					(db: ReturnType<typeof snake>) =>
						db
							.select('posts')
							.columns(['id'])
							.join(batchOf('batch'), {
								on: eq('posts.id', exprRef('batch.id')),
							})
							.where(exists('author', { where: eq('score', nestedScore()) })),
					`SELECT posts.id FROM posts JOIN ${batchSql('$3', '$4', 'batch')} ON posts.id = batch.id WHERE EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE posts.author_id = users_exists_1.id AND users_exists_1.score = (SELECT scores.score FROM scores WHERE scores.score = batch."camelValue"))`,
				],
			] as const
		).flatMap(([kind, read, sql]) =>
			namesakes.map(([name, extra]) => [kind, name, read, extra, sql] as const),
		),
	)(
		'reads a joined batch, not the CTE of its name, from a scalar body %s, with %s (#1417, #1503)',
		(_kind, _name, read, extra, sql) => {
			const result = snake({ ...tables, ...extra })
				.withCte('batch')
				.fromUnnest(
					{ id: [1], scoreValue: [5] },
					{ id: 'int4', scoreValue: 'int4' },
				)
				.query((db) => read(db as never))
				.dump();
			expect(result.sql).toBe(`${namedSql('batch')}${sql}`);
			expect(result.params).toEqual([[1], [5], [1], [20]]);
		},
	);

	// The check of the NULL elements of an array parameter, by the type of the column beside it.
	const checked = (n: number, label: string) =>
		`CASE WHEN CASE WHEN NOT ((CAST($${n} AS integer[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($${n} AS integer[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $${n} ELSE NULL END`;
	const arrays = (column: string, value: readonly unknown[]) =>
		[
			op('=', exprRef(column), param(value)).as('same'),
			caseWhen(eq('users.id', 2), exprRef(column))
				.else(param(value))
				.as('other'),
		] as const;
	it('checks an array parameter by the type of a dotted CTE output', () => {
		const orm = snake(tables);
		const result = orm
			.withCte('e')
			.as(
				orm
					.select('lists')
					.columns(['id', exprRef('tags').as('category.tags')]),
			)
			.query((db) =>
				db
					.select('users')
					.join('e', { on: eq('users.id', exprRef('e.id')) })
					.columns(['id', ...arrays('e.category.tags', [1, null])])
					.where(eq(exprRef('e.category.tags'), param([1, null]))),
			)
			.dump();
		expect(result.sql).toBe(
			`WITH e AS (SELECT lists.id, tags AS "category.tags" FROM lists) SELECT users.id, e."category.tags" = ${checked(1, 'operator')} AS same, CASE WHEN users.id = $2 THEN e."category.tags" ELSE ${checked(3, 'case')} END AS other FROM users JOIN e AS e ON users.id = e.id WHERE e."category.tags" = ${checked(4, 'comparison')}`,
		);
		expect(result.params).toEqual([[1, null], 2, [1, null], [1, null]]);
	});

	it('checks an array parameter by the type of a table joined under the name of a CTE', () => {
		const orm = snake(tables);
		const result = orm
			.withCte('l')
			.as(orm.select('pairs').columns(['id', exprRef('words').as('tags')]))
			.query((db) =>
				db
					.select('users')
					.join('lists', { as: 'l', on: eq('users.id', exprRef('l.id')) })
					.columns(['id', ...arrays('l.tags', [1, null])])
					.where(eq('l.tags', param([1, null]))),
			)
			.dump();
		expect(result.sql).toBe(
			`WITH l AS (SELECT pairs.id, words AS tags FROM pairs) SELECT users.id, l.tags = ${checked(1, 'operator')} AS same, CASE WHEN users.id = $2 THEN l.tags ELSE ${checked(3, 'case')} END AS other FROM users JOIN lists AS l ON users.id = l.id WHERE l.tags = ${checked(4, 'comparison')}`,
		);
		expect(result.params).toEqual([[1, null], 2, [1, null], [1, null]]);
	});

	it.each(['batch', 'other'])(
		'gives a batch column projected by a CTE no type of an earlier CTE, under the alias %s (#1417)',
		(alias) => {
			const orm = snake(tables);
			const result = orm
				.withCte('batch')
				.as(
					orm
						.select('lists')
						.columns(['id', cast(exprRef('tags'), 'integer[]').as('tags')]),
				)
				.withCte('picked')
				.as(
					orm
						.select('users')
						.join(
							batchValues(
								[[1], ['{blue,NULL}']],
								['id', 'tags'],
								['integer', 'text[]'],
								{ alias },
							),
							{ on: eq('users.id', exprRef(`${alias}.id`)) },
						)
						.columns(['id', exprRef(`${alias}.tags`).as('tags')]),
				)
				.query((db) =>
					db.select('picked').where(eq('tags', param(['blue', null]))),
				)
				.dump();
			expect(result.sql).toBe(
				`WITH batch AS (SELECT lists.id, CAST(tags AS integer[]) AS tags FROM lists), picked AS (SELECT users.id, ${alias}.tags AS tags FROM users JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS tags) AS ${alias} ON users.id = ${alias}.id) SELECT picked.* FROM picked WHERE picked.tags = $3`,
			);
			expect(result.params).toEqual([[1], ['{blue,NULL}'], ['blue', null]]);
		},
	);

	it('checks an array parameter written before the column that gives the type', () => {
		const orm = snake(tables);
		const first = (column: string) =>
			caseWhen(eq('users.id', 2), param([1, null]))
				.else(exprRef(column))
				.as('v');
		const dotted = orm
			.withCte('e')
			.as(
				orm
					.select('lists')
					.columns(['id', exprRef('tags').as('category.tags')]),
			)
			.query((db) =>
				db
					.select('users')
					.join('e', { on: eq('users.id', exprRef('e.id')) })
					.columns([first('e.category.tags')]),
			)
			.dump();
		expect(dotted.sql).toBe(
			`WITH e AS (SELECT lists.id, tags AS "category.tags" FROM lists) SELECT CASE WHEN users.id = $1 THEN ${checked(2, 'case')} ELSE e."category.tags" END AS v FROM users JOIN e AS e ON users.id = e.id`,
		);
		const namesake = orm
			.withCte('l')
			.as(orm.select('pairs').columns(['id', exprRef('words').as('tags')]))
			.query((db) =>
				db
					.select('users')
					.join('lists', { as: 'l', on: eq('users.id', exprRef('l.id')) })
					.columns([first('l.tags')]),
			)
			.dump();
		expect(namesake.sql).toBe(
			`WITH l AS (SELECT pairs.id, words AS tags FROM pairs) SELECT CASE WHEN users.id = $1 THEN ${checked(2, 'case')} ELSE l.tags END AS v FROM users JOIN lists AS l ON users.id = l.id`,
		);
		for (const { params } of [dotted, namesake])
			expect(params).toEqual([2, [1, null]]);
	});

	it('takes no array type from a CASE whose branches may differ', () => {
		const result = snake(tables)
			.select('pairs')
			.columns([
				caseWhen(eq('id', 1), exprRef('numbers'))
					.when(eq('id', 2), exprRef('words'))
					.else(param([1, null]))
					.as('v'),
				caseWhen(eq('id', 1), exprRef('numbers'))
					.when(eq('id', 2), cast(exprRef('numbers'), 'bigint[]'))
					.else(param([1, null]))
					.as('w'),
			])
			.dump();
		expect(result.sql).toBe(
			'SELECT CASE WHEN pairs.id = $1 THEN numbers WHEN pairs.id = $2 THEN words ELSE $3 END AS v, CASE WHEN pairs.id = $4 THEN numbers WHEN pairs.id = $5 THEN CAST(numbers AS bigint[]) ELSE $6 END AS w FROM pairs',
		);
		expect(result.params).toEqual([1, 2, [1, null], 1, 2, [1, null]]);
	});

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

	const blog = (unique = false) =>
		snake({
			users: { id, score: 'integer' },
			posts: {
				id,
				userId: ref('users', { as: 'author', inverse: 'posts', unique }),
			},
			tags: { id, postId: ref('posts', { as: 'post' }) },
		});
	const missingKey =
		"Relation 'posts' target 'posts' resolves to the CTE 'posts', which does not project 'userId' (join key). Available: id";
	it.each([
		[
			'the join key of a lateral include',
			() =>
				blog(true)
					.withCte('posts')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query((db) =>
						db
							.select('users')
							.include('posts')
							.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
					),
			missingKey,
		] as const,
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
			"CTE 'users' does not project column 'score'.",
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
			"CTE 'few' does not project column 'score'.",
		],
	] as const)(
		'refuses a column its CTE does not return in %s (#770)',
		(_name, build, message) => {
			expect(() => build().dump()).toThrow(message);
		},
	);
});

/**
 * Conditions are resolved by the core, the other positions by the adapter. The
 * same reference must name the same range on both sides: each reference has one
 * expected answer for the twenty-five positions below, and KNOWN lists every one
 * that gives another answer, with what it gives.
 */
describe('one reference in twenty-five positions of a SELECT', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const int = 'integer' as const;
	const ranges = createOrm({
		schema: schema({
			users: { id, rootValue: int },
			accounts: { id, scoreValue: int },
			tags: { id, scoreValue: int },
			others: { id, scoreValue: int },
			userProfiles: { id, rootValue: int },
		}),
		adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
	});
	const users = () => ranges.select('users');
	// A query that says nothing of its columns: most names here are wrong on purpose.
	type Users = QueryBuilder<unknown>;
	type Answer =
		| { readonly reads: string }
		| {
				/** The start of the message, or an error that has the whole one. */
				readonly refused: string | Error;
				/** The whole message, in the positions a condition does not hold. */
				readonly message?: string;
				/** By each name that the message proposes, the column it reads. */
				readonly proposes?: Readonly<Record<string, string>>;
		  };

	const WALK = { id: 'int4', scoreValue: 'int4' } as const;
	const walkAs = (alias: string) => (q: Users) =>
		q.join('walk', { as: alias, on: eq('users.id', exprRef(`${alias}.id`)) });
	const accountsAs = (alias: string) => (q: Users) =>
		q.join('accounts', {
			as: alias,
			on: eq('users.id', exprRef(`${alias}.id`)),
		});
	const tagsAs = (alias: string) => (q: Users) =>
		q.join('tags', { as: alias, on: eq('users.id', exprRef(`${alias}.id`)) });
	const W = ' JOIN walk AS w ON users.id = w.id';
	const batchAsB = (q: Users) =>
		q.join(
			batchValues([[2], [19]], ['id', 'scoreValue'], ['integer', 'integer'], {
				alias: 'b',
			}),
			{ on: eq('users.id', exprRef('b.id')) },
		);
	const batchFrom = (n: number) =>
		` JOIN (SELECT pg_catalog.unnest(CAST($${n} AS integer[])) AS id, pg_catalog.unnest(CAST($${n + 1} AS integer[])) AS "scoreValue") AS b ON users.id = b.id`;

	const REFERENCES: Record<
		string,
		{
			readonly name: string;
			readonly join: (q: Users) => Users;
			/** `n` is the number of its first parameter. */
			readonly from: (n: number) => string;
			readonly params?: readonly unknown[];
			readonly answer: Answer;
		}
	> = {
		'an exact alias': {
			name: 'w.scoreValue',
			join: walkAs('w'),
			from: () => W,
			answer: { reads: 'w."scoreValue"' },
		},
		"a CTE's own name": {
			name: 'walk.scoreValue',
			join: walkAs('w'),
			from: () => W,
			answer: { reads: 'w."scoreValue"' },
		},
		"a CTE's own name, joined twice": {
			name: 'walk.scoreValue',
			join: (q) => walkAs('v')(walkAs('w')(q)),
			from: () => `${W} JOIN walk AS v ON users.id = v.id`,
			answer: {
				refused: "'walk' is ambiguous between 'v', 'w'",
				message: "Qualifier 'walk' is ambiguous between 'v', 'w'.",
			},
		},
		'the name of a table joined twice (#1924)': {
			name: 'tags.scoreValue',
			join: (q) => tagsAs('v')(tagsAs('w')(q)),
			from: () =>
				' JOIN tags AS w ON users.id = w.id JOIN tags AS v ON users.id = v.id',
			answer: {
				refused: "'tags' is ambiguous between 'v', 'w'",
				message: "Qualifier 'tags' is ambiguous between 'v', 'w'.",
			},
		},
		'an alias spelled like a CTE': {
			name: 'walk.scoreValue',
			join: accountsAs('walk'),
			from: () => ' JOIN accounts AS walk ON users.id = walk.id',
			answer: { reads: 'walk.score_value' },
		},
		'an alias spelled like a CTE that another alias reads': {
			name: 'walk.scoreValue',
			join: (q) => accountsAs('walk')(walkAs('w')(q)),
			from: () => `${W} JOIN accounts AS walk ON users.id = walk.id`,
			answer: { reads: 'walk.score_value' },
		},
		"a table's own name under an alias": {
			name: 'accounts.scoreValue',
			join: accountsAs('a'),
			from: () => ' JOIN accounts AS a ON users.id = a.id',
			answer: { reads: 'a.score_value' },
		},
		'the alias of a batch': {
			name: 'b.scoreValue',
			join: batchAsB,
			from: batchFrom,
			params: [[2], [19]],
			answer: { reads: 'b."scoreValue"' },
		},
		'a dotted CTE output': {
			name: 'e.category.title',
			join: (q) =>
				q.join('eligible', { as: 'e', on: eq('users.id', exprRef('e.id')) }),
			from: () => ' JOIN eligible AS e ON users.id = e.id',
			answer: { reads: 'e."category.title"' },
		},
		'a table nobody reads': {
			name: 'tags.scoreValue',
			join: walkAs('w'),
			from: () => W,
			answer: {
				refused: 'tags',
				message:
					"Qualifier 'tags' is not visible in this query. The query reads 'users', 'w'.",
			},
		},
		'a CTE nobody reads': {
			name: 'walk.scoreValue',
			join: accountsAs('a'),
			from: () => ' JOIN accounts AS a ON users.id = a.id',
			answer: {
				refused: 'walk',
				message:
					"Qualifier 'walk' is not visible in this query. The query reads 'a', 'users'.",
			},
		},
		'an undeclared name': {
			name: 'nope.scoreValue',
			join: walkAs('w'),
			from: () => W,
			answer: {
				refused: 'nope',
				message:
					"Qualifier 'nope' is not visible in this query. The query reads 'users', 'w'.",
			},
		},
		'an unqualified name that only a CTE returns': {
			name: 'scoreValue',
			join: walkAs('w'),
			from: () => W,
			answer: {
				refused: "Table 'users' has no column 'scoreValue'",
				message:
					"Table 'users' has no column 'scoreValue'. The query reads it as 'w.scoreValue'.",
				proposes: {
					'w.scoreValue': 'w."scoreValue"',
				},
			},
		},
		'an unqualified name that only a table returns': {
			name: 'scoreValue',
			join: accountsAs('a'),
			from: () => ' JOIN accounts AS a ON users.id = a.id',
			answer: {
				refused: "Table 'users' has no column 'scoreValue'",
				message:
					"Table 'users' has no column 'scoreValue'. The query reads it as 'a.scoreValue'.",
				proposes: {
					'a.scoreValue': 'a.score_value',
				},
			},
		},
		'an unqualified name that only a batch returns': {
			name: 'scoreValue',
			join: batchAsB,
			from: batchFrom,
			params: [[2], [19]],
			answer: {
				refused: "Table 'users' has no column 'scoreValue'",
				message:
					"Table 'users' has no column 'scoreValue'. The query reads it as 'b.scoreValue'.",
				proposes: {
					'b.scoreValue': 'b."scoreValue"',
				},
			},
		},
		'an unqualified name that two joins return': {
			name: 'scoreValue',
			join: (q) => walkAs('w')(accountsAs('a')(q)),
			from: () => ` JOIN accounts AS a ON users.id = a.id${W}`,
			answer: {
				refused: "Table 'users' has no column 'scoreValue'",
				message:
					"Table 'users' has no column 'scoreValue'. The query reads it as 'a.scoreValue', 'w.scoreValue'.",
				proposes: {
					'a.scoreValue': 'a.score_value',
					'w.scoreValue': 'w."scoreValue"',
				},
			},
		},
	};

	/** `sql` receives the joins, the column, and the number of its first parameter;
	 * the parameters of the joins come next, or before them with `joinsFirst`. */
	const positionsOf = (
		root: string,
		emitted: string,
		/** The root in the test of a CASE, a FILTER and a HAVING. */
		held = emitted,
	): Record<
		string,
		{
			readonly build: (q: Users, name: string) => { dump(): unknown };
			readonly sql: (from: string, column: string, n: number) => string;
			readonly params?: readonly unknown[];
			readonly joinsFirst?: true;
		}
	> => ({
		projection: {
			build: (q, r) => q.columns(['id', exprRef(r).as('x')]),
			sql: (f, c) => `SELECT ${emitted}.id, ${c} AS x FROM ${emitted}${f}`,
		},
		operator: {
			build: (q, r) => q.columns(['id', op('+', exprRef(r), param(1)).as('x')]),
			sql: (f, c, n) =>
				`SELECT ${emitted}.id, ${c} + $${n} AS x FROM ${emitted}${f}`,
			params: [1],
		},
		'function argument': {
			build: (q, r) => q.columns(['id', fn('abs', exprRef(r)).as('x')]),
			sql: (f, c) => `SELECT ${emitted}.id, abs(${c}) AS x FROM ${emitted}${f}`,
		},
		cast: {
			build: (q, r) => q.columns(['id', cast(exprRef(r), 'text').as('x')]),
			sql: (f, c) =>
				`SELECT ${emitted}.id, CAST(${c} AS text) AS x FROM ${emitted}${f}`,
		},
		'CASE result': {
			build: (q, r) =>
				q.columns([
					'id',
					caseWhen(eq(`${root}.id`, 1), exprRef(r))
						.else(literal(0))
						.as('x'),
				]),
			sql: (f, c, n) =>
				`SELECT ${emitted}.id, CASE WHEN ${held}.id = $${n} THEN ${c} ELSE 0 END AS x FROM ${emitted}${f}`,
			params: [1],
		},
		'CASE ELSE': {
			build: (q, r) =>
				q.columns([
					'id',
					caseWhen(eq(`${root}.id`, 1), literal(0))
						.else(exprRef(r))
						.as('x'),
				]),
			sql: (f, c, n) =>
				`SELECT ${emitted}.id, CASE WHEN ${held}.id = $${n} THEN 0 ELSE ${c} END AS x FROM ${emitted}${f}`,
			params: [1],
		},
		'window argument': {
			build: (q, r) => q.columns(['id', lag(r).orderBy('id').as('x')]),
			sql: (f, c) =>
				`SELECT ${emitted}.id, lag(${c}) OVER (ORDER BY ${emitted}.id ASC) AS x FROM ${emitted}${f}`,
		},
		'window ORDER BY': {
			build: (q, r) => q.columns(['id', rowNumber().orderBy(r).as('x')]),
			sql: (f, c) =>
				`SELECT ${emitted}.id, row_number() OVER (ORDER BY ${c} ASC) AS x FROM ${emitted}${f}`,
		},
		'aggregate ORDER BY': {
			build: (q, r) =>
				q.columns([
					fn('array_agg', exprRef(`${root}.id`), aggOrderBy(r)).as('x'),
				]),
			sql: (f, c) =>
				`SELECT array_agg(${emitted}.id ORDER BY ${c} ASC) AS x FROM ${emitted}${f}`,
		},
		'aggregate builder': {
			build: (q, r) => q.max(r, 'x'),
			sql: (f, c) => `SELECT max(${c}) AS x FROM ${emitted}${f}`,
		},
		'window PARTITION BY': {
			build: (q, r) =>
				q.columns(['id', rowNumber().partitionBy(r).orderBy('id').as('x')]),
			sql: (f, c) =>
				`SELECT ${emitted}.id, row_number() OVER (PARTITION BY ${c} ORDER BY ${emitted}.id ASC) AS x FROM ${emitted}${f}`,
		},
		'ORDER BY expression': {
			build: (q, r) => q.columns(['id']).orderBy(exprRef(r)),
			sql: (f, c) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} ORDER BY ${c} ASC`,
		},
		'ORDER BY field': {
			build: (q, r) => q.columns(['id']).orderBy(r),
			sql: (f, c) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} ORDER BY ${c} ASC`,
		},
		'GROUP BY': {
			build: (q, r) =>
				q.columns([fn('count', exprRef(`${root}.id`)).as('x')]).groupBy([r]),
			sql: (f, c) =>
				`SELECT count(${emitted}.id) AS x FROM ${emitted}${f} GROUP BY ${c}`,
		},
		'DISTINCT ON': {
			build: (q, r) => q.columns(['id']).distinctOn(r),
			sql: (f, c) =>
				`SELECT DISTINCT ON (${c}) ${emitted}.id FROM ${emitted}${f}`,
		},
		'CASE condition': {
			build: (q, r) =>
				q.columns([
					'id',
					caseWhen(eq(r, 7), literal('y')).else(literal('n')).as('x'),
				]),
			sql: (f, c, n) =>
				`SELECT ${emitted}.id, CASE WHEN ${c} = $${n} THEN 'y' ELSE 'n' END AS x FROM ${emitted}${f}`,
			params: [7],
		},
		'aggregate FILTER': {
			build: (q, r) =>
				q.columns([
					fn('count', exprRef(`${root}.id`))
						.filter(eq(r, 7))
						.as('x'),
				]),
			sql: (f, c, n) =>
				`SELECT count(${emitted}.id) FILTER (WHERE ${c} = $${n}) AS x FROM ${emitted}${f}`,
			params: [7],
		},
		HAVING: {
			build: (q, r) =>
				q
					.columns([fn('count', exprRef(`${root}.id`)).as('x')])
					.having(op('=', fn('max', exprRef(r)), param(7)).eq(true)),
			sql: (f, c, n) =>
				`SELECT count(${emitted}.id) AS x FROM ${emitted}${f} HAVING (max(${c}) = $${n}) = $${n + 1}`,
			params: [7, true],
			joinsFirst: true,
		},
		'WHERE field': {
			build: (q, r) => q.columns(['id']).where(eq(r, 7)),
			sql: (f, c, n) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} WHERE ${c} = $${n}`,
			params: [7],
		},
		'WHERE operand': {
			build: (q, r) =>
				q.columns(['id']).where(eq(`${root}.rootValue`, exprRef(r))),
			sql: (f, c) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} WHERE ${emitted}.root_value = ${c}`,
		},
		'WHERE expression': {
			build: (q, r) =>
				q.columns(['id']).where(op('=', exprRef(r), param(7)).eq(true)),
			sql: (f, c, n) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} WHERE (${c} = $${n}) = $${n + 1}`,
			params: [7, true],
		},
		ON: {
			build: (q, r) =>
				q.columns(['id']).join('others', {
					as: 'z',
					on: and(
						eq('z.id', exprRef(`${root}.id`)),
						eq('z.scoreValue', exprRef(r)),
					),
				}),
			sql: (f, c) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} JOIN others AS z ON z.id = ${emitted}.id AND z.score_value = ${c}`,
		},
		'outer reference of a scalar body': {
			build: (q, r) =>
				q.columns([
					'id',
					subquery('others')
						.select('id')
						.where(eq('scoreValue', outerRef(r)))
						.asExpr('x'),
				]),
			sql: (f, c) =>
				`SELECT ${emitted}.id, (SELECT others.id FROM others WHERE others.score_value = ${c}) AS x FROM ${emitted}${f}`,
		},
		'outer reference of an EXISTS body': {
			build: (q, r) =>
				q
					.columns(['id'])
					.where(
						existsSubquery(
							subquery('others').where(eq('scoreValue', outerRef(r))),
						),
					),
			sql: (f, c) =>
				`SELECT ${emitted}.id FROM ${emitted}${f} WHERE EXISTS (SELECT 1 FROM others AS others_sq WHERE others_sq.score_value = ${c})`,
		},
		'outer reference of an IN body': {
			build: (q, r) =>
				q.columns(['id']).where(
					inSubquery(
						'id',
						subquery('others')
							.select('id')
							.where(eq('scoreValue', outerRef(r))),
					),
				),
			// The alias of the body is numbered after the joins.
			sql: (f, c) => {
				const body = `others_subq_${f.split(' JOIN ').length - 1}`;
				return `SELECT ${emitted}.id FROM ${emitted}${f} WHERE ${emitted}.id = ANY (SELECT ${body}.id FROM others AS ${body} WHERE ${body}.score_value = ${c})`;
			},
		},
	});
	const POSITIONS = positionsOf('users', 'users');

	/** The positions that no condition holds. */
	const OUTSIDE_CONDITIONS = new Set([
		'projection',
		'operator',
		'function argument',
		'cast',
		'CASE result',
		'CASE ELSE',
		'window argument',
		'window ORDER BY',
		'window PARTITION BY',
		'aggregate ORDER BY',
		'aggregate builder',
		'ORDER BY expression',
		'ORDER BY field',
		'GROUP BY',
		'DISTINCT ON',
	]);
	/** The positions that write a name the root returns without a qualifier. */
	const BARE = new Set([
		'projection',
		'operator',
		'function argument',
		'cast',
		'CASE result',
		'CASE ELSE',
		'aggregate ORDER BY',
		'ORDER BY expression',
		'DISTINCT ON',
	]);
	const known = (
		reference: string,
		positions: readonly string[],
		answer: Answer,
	) =>
		positions.map(
			(position) => [`${reference} | ${position}`, answer] as const,
		);
	/** Remove a line when its position gives the expected answer. */
	const KNOWN = new Map<string, Answer>([
		...known(
			'a dotted CTE output',
			['CASE condition', 'aggregate FILTER', 'WHERE field'],
			{
				refused:
					"condition 'e.category.title': 'category' is not a relation of table 'eligible'. Table 'eligible' has no relation.",
			},
		),
		// A typed ref of a relation is written there as `relation.column` (#1939).
		...known(
			"a CTE's own name",
			['ORDER BY field', 'GROUP BY', 'DISTINCT ON'],
			{
				refused: new Error(
					"Qualifier 'walk' is not visible in this query. The query reads 'users', 'w'. A table or a CTE joined under an alias is read by that alias.",
				),
			},
		),
		...known(
			"a table's own name under an alias",
			['ORDER BY field', 'GROUP BY', 'DISTINCT ON'],
			{
				refused: new Error(
					"Qualifier 'accounts' is not visible in this query. The query reads 'a', 'users'. A table or a CTE joined under an alias is read by that alias.",
				),
			},
		),
	]);

	const matches = (
		dump: () => { sql: string; params: readonly unknown[] },
		answer: Answer,
		expected: (column: string) => { sql: string; params: readonly unknown[] },
	) => {
		if ('refused' in answer) expect(dump).toThrow(answer.refused);
		else expect(dump()).toEqual(expected(answer.reads));
	};

	it.each(
		Object.keys(REFERENCES).flatMap((reference) =>
			Object.keys(POSITIONS).map((position) => [reference, position] as const),
		),
	)('%s | %s', (reference, position) => {
		const { name, join, from, params = [], answer } = REFERENCES[reference]!;
		const { build, sql, params: own = [], joinsFirst } = POSITIONS[position]!;
		const run = (written: string) => {
			const { sql, params } = ranges
				.withCte('walk')
				.fromUnnest(
					{ id: [1], scoreValue: [7] },
					{ id: 'int4', scoreValue: 'int4' },
				)
				.withCte('eligible')
				.as((q) =>
					q
						.select('accounts')
						.columns(['id', exprRef('scoreValue').as('category.title')]),
				)
				.query((q) => build(join(q.select('users')), written) as Users)
				.dump();
			return { sql, params };
		};
		const dump = () => run(name);
		const expected = (column: string) => ({
			sql: `WITH walk AS (SELECT t.id AS id, t."scoreValue" AS "scoreValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "scoreValue") AS t), eligible AS (SELECT accounts.id, score_value AS "category.title" FROM accounts) ${sql(from(3 + (joinsFirst ? 0 : own.length)), column, 3 + (joinsFirst ? params.length : 0))}`,
			params: [
				[1],
				[7],
				...(joinsFirst ? [...params, ...own] : [...own, ...params]),
			],
		});
		const today = KNOWN.get(`${reference} | ${position}`);
		matches(dump, today ?? answer, expected);
		if (!('message' in answer)) return;
		if (OUTSIDE_CONDITIONS.has(position) || answer.proposes)
			expect(dump).toThrow(
				new Error(
					position === 'ON'
						? // The range that the ON joins returns the name too.
							answer.message.replace(/\.$/, ", 'z.scoreValue'.")
						: answer.message,
				),
			);
		// Each name of the message, written in the same call, reads its range.
		for (const [proposed, column] of Object.entries(answer.proposes ?? {}))
			expect(run(proposed)).toEqual(expected(column));
		if (position === 'ON' && !today)
			expect(run('z.scoreValue')).toEqual(expected('z.score_value'));
		if (today) expect(() => matches(dump, answer, expected)).toThrow();
	});

	it.each(Object.keys(POSITIONS))(
		'a name that the root and a join both return | %s',
		(position) => {
			const { build, sql, params = [] } = POSITIONS[position]!;
			const dump = (build(accountsAs('a')(users()), 'id') as Users).dump();
			// A position that no condition holds writes the bare name today, except
			// the ones that name a column of the root as such.
			const column = BARE.has(position) ? 'id' : 'users.id';
			expect({ sql: dump.sql, params: dump.params }).toEqual({
				sql: sql(' JOIN accounts AS a ON users.id = a.id', column, 1),
				params,
			});
		},
	);

	// A CASE test, a FILTER and a HAVING still write its logical name (#1911).
	const RENAMED = positionsOf(
		'userProfiles',
		'user_profiles',
		'"userProfiles"',
	);
	it.each(Object.keys(RENAMED))(
		'a root that dbCasing renames, by its name | %s',
		(position) => {
			const { build, sql, params = [] } = RENAMED[position]!;
			const root = ranges.select('userProfiles') as unknown as Users;
			const dump = (build(root, 'userProfiles.rootValue') as Users).dump();
			const held = ['CASE condition', 'aggregate FILTER', 'HAVING'];
			expect({ sql: dump.sql, params: dump.params }).toEqual({
				sql: sql(
					'',
					`${held.includes(position) ? '"userProfiles"' : 'user_profiles'}.root_value`,
					1,
				),
				params,
			});
		},
	);

	it.each(Object.keys(POSITIONS))(
		'a table that dbCasing renames, joined without an alias | %s',
		(position) => {
			const { build, sql, params = [] } = POSITIONS[position]!;
			const joined = users().join('userProfiles', {
				on: eq('users.id', exprRef('userProfiles.id')),
			}) as unknown as Users;
			const dump = (build(joined, 'userProfiles.rootValue') as Users).dump();
			expect({ sql: dump.sql, params: dump.params }).toEqual({
				sql: sql(
					' JOIN user_profiles AS "userProfiles" ON users.id = "userProfiles".id',
					'"userProfiles".root_value',
					1,
				),
				params,
			});
		},
	);

	it('reads in the first ON of a CTE joined twice the range it joins', () => {
		const twice = (second: string) =>
			(users().columns(['id']) as Users)
				.join('walk', { as: 'w', on: eq('users.id', exprRef('walk.id')) })
				.join('walk', { as: 'v', on: eq('users.id', exprRef(second)) });
		const sql = (build: (q: Users) => Users) =>
			ranges
				.withCte('walk')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(() => build(users()))
				.dump().sql;
		expect(sql(() => twice('v.id') as unknown as Users)).toBe(
			'WITH walk AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id FROM users JOIN walk AS w ON users.id = w.id JOIN walk AS v ON users.id = v.id',
		);
		expect(() => sql(() => twice('walk.id') as unknown as Users)).toThrow(
			"'walk' is ambiguous between 'v', 'w'",
		);
	});

	it('does not propose in an ON a range that a later join adds', () => {
		const missing = "Table 'users' has no column 'scoreValue'.";
		const joined = (as: string, on: string) => (q: Users) =>
			q.join('others', {
				as,
				on: and(
					eq(`${as}.id`, exprRef('users.id')),
					eq(`${as}.id`, exprRef(on)),
				),
			});
		// The ON of `o` sees `users` and `o`, not `a`.
		expect(() =>
			accountsAs('a')(joined('o', 'scoreValue')(users())).dump(),
		).toThrow(new Error(`${missing} The query reads it as 'o.scoreValue'.`));
		expect(() =>
			joined('o', 'scoreValue')(accountsAs('a')(users())).dump(),
		).toThrow(
			new Error(
				`${missing} The query reads it as 'a.scoreValue', 'o.scoreValue'.`,
			),
		);
	});

	it('sorts by the joined column beside an output that has its name as a label', () => {
		const labelled = () =>
			accountsAs('a')(users()).columns([
				'id',
				exprRef('rootValue').as('a.scoreValue'),
			]);
		expect(labelled().orderBy(exprRef('a.scoreValue')).dump()).toMatchObject({
			sql: 'SELECT users.id, root_value AS "a.scoreValue" FROM users JOIN accounts AS a ON users.id = a.id ORDER BY a.score_value ASC',
			params: [],
		});
		// Written as a field, the name is the label.
		expect(labelled().orderBy('a.scoreValue').dump()).toMatchObject({
			sql: 'SELECT users.id, root_value AS "a.scoreValue" FROM users JOIN accounts AS a ON users.id = a.id ORDER BY "a.scoreValue" ASC',
			params: [],
		});
	});

	it('sorts by an output whose name a join also returns', () => {
		expect(
			accountsAs('a')(users())
				.columns(['id', fn('abs', exprRef('rootValue')).as('scoreValue')])
				.orderBy('scoreValue')
				.dump(),
		).toMatchObject({
			sql: 'SELECT users.id, abs(root_value) AS "scoreValue" FROM users JOIN accounts AS a ON users.id = a.id ORDER BY "scoreValue" ASC',
			params: [],
		});
	});

	it('leaves to PostgreSQL a name that a root written with SELECT * may return', () => {
		// The join returns the name; the outputs of `star` are not all known.
		const read = (build: (q: Users) => Users) =>
			ranges
				.withCte('star')
				.as((q) => q.select('users'))
				.query((q) =>
					build(
						q.select('star').join('accounts', {
							as: 'a',
							on: eq('star.id', exprRef('a.id')),
						}) as unknown as Users,
					),
				)
				.dump().sql;
		const from = 'FROM star JOIN accounts AS a ON star.id = a.id';
		expect(
			read(
				(q) => q.columns([exprRef('scoreValue').as('x')]) as unknown as Users,
			),
		).toBe(
			`WITH star AS (SELECT users.* FROM users) SELECT "scoreValue" AS x ${from}`,
		);
		expect(
			read(
				(q) =>
					q
						.columns([fn('count', exprRef('star.id')).as('x')])
						.groupBy(['scoreValue']) as unknown as Users,
			),
		).toBe(
			`WITH star AS (SELECT users.* FROM users) SELECT count(star.id) AS x ${from} GROUP BY star."scoreValue"`,
		);
	});

	it.each([
		['a table nobody reads', 'tags.scoreValue', 'tags'],
		['a CTE nobody reads', 'eligible.id', 'eligible'],
		['an undeclared name', 'nope.scoreValue', 'nope'],
	])('refuses in the aggregate of a subquery %s', (_, column, qualifier) => {
		expect(() =>
			ranges
				.withCte('eligible')
				.as((q) => q.select('accounts').columns(['id']))
				.query((q) =>
					q
						.select('users')
						.columns(['id', subquery('others').max(column).asExpr('x')]),
				)
				.dump(),
		).toThrow(
			new Error(
				`Qualifier '${qualifier}' is not visible in this query. The query reads 'others', 'users'.`,
			),
		);
	});

	it('reads a column of the enclosing query in the aggregate of a subquery', () => {
		expect(
			users()
				.columns([
					'id',
					subquery('accounts').max('users.rootValue').asExpr('x'),
				])
				.dump(),
		).toMatchObject({
			sql: 'SELECT users.id, (SELECT max(users.root_value) FROM accounts) AS x FROM users',
			params: [],
		});
	});

	it('reads in the projection and the sort of a scalar body the range they name', () => {
		const result = ranges
			.withCte('walk')
			.fromUnnest(
				{ id: [1], scoreValue: [99] },
				{ id: 'int4', scoreValue: 'int4' },
			)
			.query((q) =>
				accountsAs('walk')(q.select('users') as Users).columns([
					'id',
					q
						.select('others')
						.columns([
							op(
								'+',
								exprRef('others.scoreValue'),
								exprRef('walk.scoreValue'),
							).as('v'),
						])
						.orderBy(exprRef('walk.scoreValue'))
						.orderBy(exprRef('others.scoreValue'))
						.limit(1)
						.asExpr('x'),
				]),
			)
			.dump();
		expect(result.sql).toBe(
			'WITH walk AS (SELECT t.id AS id, t."scoreValue" AS "scoreValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "scoreValue") AS t) SELECT users.id, (SELECT others.score_value + walk.score_value AS v FROM others ORDER BY walk.score_value ASC, others.score_value ASC LIMIT 1) AS x FROM users JOIN accounts AS walk ON users.id = walk.id',
		);
		expect(result.params).toEqual([[1], [99]]);
	});

	it('reads its own range before the one of an enclosing query that has the same alias', () => {
		const result = ranges
			.withCte('walk')
			.fromUnnest({ id: [1], scoreValue: [99] }, WALK)
			.query((q) =>
				accountsAs('walk')(q.select('users') as Users).columns([
					'id',
					q
						.select('walk')
						.columns([exprRef('walk.scoreValue').as('v')])
						.orderBy(exprRef('walk.scoreValue'))
						.limit(1)
						.asExpr('x'),
				]),
			)
			.dump();
		expect(result.sql).toBe(
			'WITH walk AS (SELECT t.id AS id, t."scoreValue" AS "scoreValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "scoreValue") AS t) SELECT users.id, (SELECT walk_1."scoreValue" AS v FROM walk AS walk_1 ORDER BY walk_1."scoreValue" ASC LIMIT 1) AS x FROM users JOIN accounts AS walk ON users.id = walk.id',
		);
		expect(result.params).toEqual([[1], [99]]);
	});

	it('lists the ranges of the body and of every enclosing query in the refusal of a name', () => {
		expect(() =>
			accountsAs('a')(users())
				.columns([
					'id',
					subquery('others')
						.select(subquery('tags').select(exprRef('nope.scoreValue')))
						.asExpr('x'),
				])
				.dump(),
		).toThrow(
			new Error(
				"Qualifier 'nope' is not visible in this query. The query reads 'a', 'others', 'tags', 'users'.",
			),
		);
	});

	/** The operand of a name written as text, or of a typed column. */
	const operand = (name: any) =>
		typeof name === 'string' ? exprRef(name) : name;
	const BODY_PLACES: Record<
		string,
		{
			readonly build: (q: any, name: any) => any;
			readonly sql: (column: string) => string;
			readonly params?: readonly unknown[];
		}
	> = {
		projection: {
			build: (q, r) => q.columns([operand(r).as('v')]),
			sql: (c) => `SELECT ${c} AS v FROM others`,
		},
		operator: {
			build: (q, r) => q.columns([op('+', operand(r), param(1)).as('v')]),
			sql: (c) => `SELECT ${c} + $1 AS v FROM others`,
			params: [1],
		},
		'function argument': {
			build: (q, r) => q.columns([fn('abs', operand(r)).as('v')]),
			sql: (c) => `SELECT abs(${c}) AS v FROM others`,
		},
		cast: {
			build: (q, r) => q.columns([cast(operand(r), 'integer').as('v')]),
			sql: (c) => `SELECT CAST(${c} AS integer) AS v FROM others`,
		},
		'CASE result': {
			build: (q, r) =>
				q.columns([caseWhen(eq('id', 1), operand(r)).else(literal(0)).as('v')]),
			sql: (c) =>
				`SELECT CASE WHEN others.id = $1 THEN ${c} ELSE 0 END AS v FROM others`,
			params: [1],
		},
		'CASE ELSE': {
			build: (q, r) =>
				q.columns([caseWhen(eq('id', 1), literal(0)).else(operand(r)).as('v')]),
			sql: (c) =>
				`SELECT CASE WHEN others.id = $1 THEN 0 ELSE ${c} END AS v FROM others`,
			params: [1],
		},
		'window argument': {
			build: (q, r) => q.columns([lag(r).orderBy('id').as('v')]),
			sql: (c) =>
				`SELECT lag(${c}) OVER (ORDER BY others.id ASC) AS v FROM others`,
		},
		'window ORDER BY': {
			build: (q, r) => q.columns([rowNumber().orderBy(r).as('v')]),
			sql: (c) =>
				`SELECT row_number() OVER (ORDER BY ${c} ASC) AS v FROM others`,
		},
		'window PARTITION BY': {
			build: (q, r) =>
				q.columns([rowNumber().partitionBy(r).orderBy('id').as('v')]),
			sql: (c) =>
				`SELECT row_number() OVER (PARTITION BY ${c} ORDER BY others.id ASC) AS v FROM others`,
		},
		'aggregate ORDER BY': {
			build: (q, r) =>
				q.columns([fn('min', exprRef('others.id'), aggOrderBy(r)).as('v')]),
			sql: (c) => `SELECT min(others.id ORDER BY ${c} ASC) AS v FROM others`,
		},
		'ORDER BY expression': {
			build: (q, r) => q.columns(['id']).orderBy(operand(r)),
			sql: (c) => `SELECT others.id FROM others ORDER BY ${c} ASC`,
		},
	};
	const TYPED = [[ranges.tables.users.rootValue, 'users.root_value']] as const;
	/** Here a typed column is a key: it reads the body, as a string does. */
	const TEXT_KEYS = ['aggregate ORDER BY', 'ORDER BY expression'];
	it.each(Object.keys(BODY_PLACES))(
		'reads a column of the enclosing query in a scalar body | %s',
		(place) => {
			const { build, sql, params = [] } = BODY_PLACES[place]!;
			const body = (name: unknown) => build(ranges.select('others'), name);
			const from = 'FROM users JOIN accounts AS a ON users.id = a.id';
			for (const [name, column] of [
				['users.rootValue', 'users.root_value'],
				['a.scoreValue', 'a.score_value'],
				['accounts.scoreValue', 'a.score_value'],
				...(TEXT_KEYS.includes(place) ? [] : TYPED),
			] as const) {
				expect(
					accountsAs('a')(users())
						.columns(['id', body(name).asExpr('x')])
						.dump(),
				).toMatchObject({
					sql: `SELECT users.id, (${sql(column)}) AS x ${from}`,
					params,
				});
				expect(
					accountsAs('a')(users())
						.columns(['id'])
						.where(eq('users.id', body(name)))
						.dump(),
				).toMatchObject({
					sql: `SELECT users.id ${from} WHERE users.id = (${sql(column)})`,
					params,
				});
			}
			expect(() =>
				accountsAs('a')(users())
					.columns(['id', body('tags.scoreValue').asExpr('x')])
					.dump(),
			).toThrow(
				new Error(
					"Qualifier 'tags' is not visible in this query. The query reads 'a', 'others', 'users'.",
				),
			);
		},
	);

	it.each([
		['orderBy()', (q: any, key: any) => q.columns(['id']).orderBy(key)],
		['groupBy()', (q: any, key: any) => q.columns(['id']).groupBy([key])],
		['distinctOn()', (q: any, key: any) => q.columns(['id']).distinctOn(key)],
	] as const)(
		'refuses in %s of a scalar body a key of the enclosing query',
		(_call, by) => {
			for (const key of ['users.rootValue', ranges.tables.users.rootValue])
				for (const compile of [
					(body: any) => users().columns(['id', body.asExpr('x')]),
					(body: any) => users().columns(['id']).where(eq('id', body)),
				])
					expect(() =>
						compile(by(ranges.select('others'), key)).dump(),
					).toThrow(
						new Error(
							"Qualifier 'users' is not visible in this query. The query reads 'others'.",
						),
					);
		},
	);

	const people = createOrm({
		schema: schema({
			users: { id, score: int },
			tags: { id },
			posts: {
				id,
				num: int,
				authorId: ref('users', { as: 'author', inverse: 'writings' }),
				reviewerId: ref('users', { as: 'reviewer', inverse: 'reviews' }),
				editorId: ref('users', { as: 'editor', inverse: 'edits' }),
			},
		}),
		adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
	});
	const inTags = (value: any) =>
		subquery('tags').select(value).where(eq('id', 1));
	it.each([
		['no join', [], ''],
		[
			'one join of its table',
			['reviewer'],
			' JOIN users AS reviewer ON posts_exists_0.reviewer_id = reviewer.id',
		],
		[
			'two joins of its table',
			['reviewer', 'editor'],
			' JOIN users AS reviewer ON posts_exists_0.reviewer_id = reviewer.id JOIN users AS editor ON posts_exists_0.editor_id = editor.id',
		],
	] as const)(
		'reads the enclosing query whose FROM has the name before a nearer one with %s',
		(_name, joined, from) => {
			for (const value of [exprRef('users.score'), people.tables.users.score])
				for (const [where, sql, params] of [
					[
						gt(inTags(value).asExpr('v'), 0),
						'(SELECT users.score FROM tags WHERE tags.id = $1) > $2',
						[1, 0],
					],
					[
						gt('id', inTags(value)),
						'posts_exists_0.id > (SELECT users.score FROM tags WHERE tags.id = $1)',
						[1],
					],
				] as const)
					expect(
						people
							.select('users')
							.columns(['id'])
							.where(
								exists('writings', {
									...(joined.length > 0 && {
										include: Object.fromEntries(
											joined.map((name) => [name, { join: 'inner' }]),
										),
									}),
									where,
								} as any),
							)
							.dump(),
					).toMatchObject({
						sql: `SELECT users.id FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0${from} WHERE users.id = posts_exists_0.author_id AND ${sql})`,
						params,
					});
		},
	);

	it('refuses a whole row named by a table that an enclosing query joins twice', () => {
		const inner = { join: 'inner' } as const;
		const read = (include: any) =>
			people
				.select('users')
				.columns(['id'])
				.where(
					exists('writings', {
						include,
						where: gt(
							inTags(op('@@@', exprRef('users'), param('x'))).asExpr('v'),
							0,
						),
					}),
				)
				.dump().sql;
		expect(read({ reviewer: inner })).toBe(
			'SELECT users.id FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 JOIN users AS reviewer ON posts_exists_0.reviewer_id = reviewer.id WHERE users.id = posts_exists_0.author_id AND (SELECT reviewer.* @@@ $1 FROM tags WHERE tags.id = $2) > $3)',
		);
		expect(() => read({ reviewer: inner, editor: inner })).toThrow(
			new Error("Qualifier 'users' is ambiguous between 'editor', 'reviewer'."),
		);
	});

	it('reads the nearest of two enclosing queries that read the table under an alias', () => {
		const result = people
			.select('users')
			.join('posts', { as: 'p', on: eq('users.id', exprRef('p.id')) })
			.columns(['id'])
			.where(
				exists('writings', {
					where: gt(inTags(exprRef('posts.num')).asExpr('v'), 0),
				}),
			)
			.dump();
		expect(result).toMatchObject({
			sql: 'SELECT users.id FROM users JOIN posts AS p ON users.id = p.id WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1.author_id AND (SELECT posts_exists_1.num FROM tags WHERE tags.id = $1) > $2)',
			params: [1, 0],
		});
	});

	it('reads its own range, then the outer FROM of that name, through two scalar bodies', () => {
		const inner = ranges
			.select('others')
			.columns([op('+', exprRef('a.id'), exprRef('users.rootValue')).as('v')]);
		const middle = ranges
			.select('users')
			.columns([
				op('+', exprRef('users.rootValue'), inner.asExpr('w')).as('v'),
			]);
		expect(
			accountsAs('a')(users())
				.columns(['id', middle.asExpr('x')])
				.dump().sql,
		).toBe(
			'SELECT users.id, (SELECT users_1.root_value + (SELECT a.id + users.root_value AS v FROM others) AS v FROM users AS users_1) AS x FROM users JOIN accounts AS a ON users.id = a.id',
		);
	});

	it('leaves to PostgreSQL an unqualified name over an open CTE in a scalar body', () => {
		const read = (name: string) =>
			people
				.withCte('opaque')
				.as((db) => db.select('posts'))
				.query((db) =>
					db.select('users').columns([
						'id',
						(db.select('opaque') as QueryBuilder<unknown>)
							.columns([exprRef(name).as('s')])
							.limit(1)
							.asExpr('v'),
					]),
				)
				.dump().sql;
		// `num` is a column of the CTE, `score` of the enclosing table only.
		expect([read('num'), read('score')]).toEqual([
			'WITH opaque AS (SELECT posts.* FROM posts) SELECT users.id, (SELECT num AS s FROM opaque LIMIT 1) AS v FROM users',
			'WITH opaque AS (SELECT posts.* FROM posts) SELECT users.id, (SELECT score AS s FROM opaque LIMIT 1) AS v FROM users',
		]);
	});

	it('sends the names that PostgreSQL knows and the query does not declare', () => {
		const orm = createOrm({
			schema: schema({ userProfiles: { id, points: int }, tags: { id } }),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
		// A fragment is sent as written: EXCLUDED, a system column.
		expect(
			orm
				.upsert('userProfiles')
				.values({ id: 1, points: 2 })
				.onConflict(['id'])
				.doUpdate({ points: sql('excluded.points + 1') as any })
				.dump(),
		).toMatchObject({
			sql: 'INSERT INTO user_profiles (id, points) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET points = excluded.points + 1',
			params: [1, 2],
		});
		expect(
			orm
				.select('userProfiles')
				.columns(['id', raw('user_profiles.ctid', 'place')])
				.dump(),
		).toMatchObject({
			sql: 'SELECT user_profiles.id, user_profiles.ctid AS place FROM user_profiles',
			params: [],
		});
		// The root answers to the name that the SQL gives its table.
		const emitted = exprRef('user_profiles.points');
		const profiles = () => orm.select('userProfiles');
		for (const [query, sql] of [
			[
				profiles().columns([emitted.as('x')]),
				'SELECT user_profiles.points AS x FROM user_profiles',
			],
			[
				profiles().columns([fn('abs', emitted).as('x')]),
				'SELECT abs(user_profiles.points) AS x FROM user_profiles',
			],
			[
				profiles().columns(['id']).orderBy(emitted),
				'SELECT user_profiles.id FROM user_profiles ORDER BY user_profiles.points ASC',
			],
			[
				orm
					.select('tags')
					.columns([subquery('userProfiles').select(emitted).asExpr('x')]),
				'SELECT (SELECT user_profiles.points FROM user_profiles) AS x FROM tags',
			],
			[
				orm
					.select('tags')
					.columns([
						subquery('userProfiles').max('user_profiles.points').asExpr('x'),
					]),
				'SELECT (SELECT max(user_profiles.points) FROM user_profiles) AS x FROM tags',
			],
		] as const)
			expect(query.dump()).toMatchObject({ sql, params: [] });
	});

	it('reads the target of a write in a scalar body by the name of its table', () => {
		const orm = createOrm({
			schema: schema({ userProfiles: { id, points: int }, tags: { id } }),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
		const name = 'userProfiles.points';
		for (const [body, sql] of [
			[
				subquery('tags').select(exprRef(name)),
				'(SELECT user_profiles.points FROM tags)',
			],
			[
				subquery('tags')
					.select('id')
					.where(eq('id', outerRef(name))),
				'(SELECT tags.id FROM tags WHERE tags.id = user_profiles.points)',
			],
		] as const) {
			expect(
				orm
					.update('userProfiles')
					.set({ points: body as any })
					.where(eq('id', 2))
					.dump(),
			).toMatchObject({
				sql: `UPDATE user_profiles SET points = ${sql} WHERE user_profiles.id = $1`,
				params: [2],
			});
			expect(
				orm
					.update('userProfiles')
					.set({ points: 3 })
					.where(eq('id', body as any))
					.dump(),
			).toMatchObject({
				sql: `UPDATE user_profiles SET points = $1 WHERE user_profiles.id = ${sql}`,
				params: [3],
			});
			expect(
				orm
					.delete('userProfiles')
					.where(eq('id', body as any))
					.dump(),
			).toMatchObject({
				sql: `DELETE FROM user_profiles WHERE user_profiles.id = ${sql}`,
				params: [],
			});
		}
	});

	it('reads the target of an UPDATE and the source of an INSERT in a scalar body', () => {
		expect(
			people
				.update('users')
				.set({ score: inTags(exprRef('users.score')) as any })
				.where(eq('users.id', 2))
				.dump(),
		).toMatchObject({
			sql: 'UPDATE users SET score = (SELECT users.score FROM tags WHERE tags.id = $1) WHERE users.id = $2',
			params: [1, 2],
		});
		const model = schema({
			users: { id, score: int },
			archives: { id, score: int },
			tags: { id },
		}).model;
		const insert = createPgCompileOnlyAdapter({
			dbCasing: 'snake_case',
		}).compileInsertFrom(
			{
				type: 'insert_from',
				table: 'archives',
				source: 'users',
				where: gt(inTags(exprRef('users.score')).asExpr('v'), 0),
			} as any,
			{ model },
		);
		expect({ sql: insert.sql, params: insert.parameters }).toEqual({
			sql: 'INSERT INTO archives SELECT * FROM users WHERE (SELECT users.score FROM tags WHERE tags.id = $1) > $2',
			params: [1, 0],
		});
	});
});

describe('one name that several ranges of two queries have', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const points = 'integer' as const;
	const self = (name: string) =>
		ref('employees', {
			roles: {
				parent: name,
				children: `${name}Of`,
				ancestors: `${name}Up`,
				descendants: `${name}Down`,
			},
		});
	/** The relation `site` reads the table `site`, or a table of another name. */
	const ormWith = (table: 'site' | 'places', hasSite: boolean) => {
		const place = { id, points, leadId: ref('people', { as: 'lead' }) };
		return createOrm({
			schema: schema({
				employees: {
					id,
					points,
					managerId: self('manager'),
					buddyId: self('buddy'),
					siteId: ref(table, { as: 'site', inverse: 'crew' }),
				},
				...(hasSite && { site: { id, points, leadId: place.leadId } }),
				...(table === 'places' && { places: place }),
				people: { id, points },
				accounts: { id, points },
				tags: { id, points },
			} as any),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		}) as any;
	};
	const table = ormWith('site', true);
	const other = ormWith('places', true);
	const bare = ormWith('places', false);
	/** What is called `site` beside the relation, and the queries that read it. */
	const MODELS: Record<string, (build: (db: any) => any) => any> = {
		'its table': (build) => build(table),
		'another table': (build) => build(other),
		'a CTE': (build) =>
			bare
				.withCte('site')
				.as(bare.select('accounts').columns(['id', 'points']))
				.query(build),
	};

	const plain = { join: 'left', select: { type: 'fields', fields: [] } };
	const joined = (name: string, as?: string) => (q: any) =>
		q.join(name, {
			...(as && { as }),
			on: eq('employees.id', exprRef(`${as ?? name}.id`)),
		});
	const included = (path: string) => (q: any) => q.include(path, plain);
	const OUTER: Record<string, readonly ((q: any) => any)[]> = {
		nothing: [],
		'accounts AS site': [joined('accounts', 'site')],
		'join site': [joined('site')],
		'join site AS x': [joined('site', 'x')],
		'follow site': [(q) => q.join('site')],
		'follow site AS x': [(q) => q.join('site', { as: 'x' })],
		'include site': [included('site')],
		'include site.lead': [included('site'), included('site.lead')],
		'include manager.site': [included('manager'), included('manager.site')],
		'include manager.site, site': [
			included('manager'),
			included('manager.site'),
			included('site'),
		],
		'include manager.site, buddy.site': [
			included('manager'),
			included('manager.site'),
			included('buddy'),
			included('buddy.site'),
		],
		'follow site AS x, include site': [
			(q) => q.join('site', { as: 'x' }),
			included('site'),
		],
		'follow site AS x, follow site AS y': [
			(q) => q.join('site', { as: 'x' }),
			(q) => q.join('site', { as: 'y' }),
		],
		'follow site.lead AS x, y': [
			(q) => q.join('site.lead', { as: ['x', 'y'] }),
		],
		'join site AS x, include site': [joined('site', 'x'), included('site')],
		'join site AS x, accounts AS site': [
			joined('site', 'x'),
			joined('accounts', 'site'),
		],
		'follow site AS x, include manager.site': [
			(q) => q.join('site', { as: 'x' }),
			included('manager'),
			included('manager.site'),
		],
	};

	const inner = { join: 'inner' } as const;
	const NEARER: Record<string, (db: any, condition: any) => any> = {
		nothing: (_db, where) => where,
		predicate: (_db, where) => exists('managerOf', { where }),
		'predicate + site': (_db, where) =>
			exists('managerOf', { include: { site: inner }, where } as any),
		'predicate + site.lead': (_db, where) =>
			exists('managerOf', {
				include: { site: inner, lead: inner },
				where,
			} as any),
		'FROM site': (db, where) => existsSubquery(db.select('site').where(where)),
	};

	const inBody = (value: any) =>
		gt(subquery('tags').select(value).asExpr('v') as any, 0);
	const FORMS: readonly ((db: any) => any)[] = [
		() => inBody(fn('abs', exprRef('site.points'))),
		(db) =>
			existsSubquery(
				db.select('tags').where(eq('id', outerRef('site.points'))),
			),
		() => inBody(op('@@@', exprRef('site.*'), literal('x'))),
		() => inBody(fn('abs', exprRef('site.lead.points'))),
		(db) =>
			existsSubquery(
				db.select('tags').where(eq('id', outerRef('site.lead.points'))),
			),
		() => inBody(op('@@@', exprRef('site.lead.*'), literal('x'))),
	];
	/** The only place of each statement that these forms write. */
	const READ = /abs\((\w+)\.points\)|tags_sq\.id = (\w+)\.points|(\w+)\.\* @@@/;

	/** How the statement reaches an alias: `root.manager.site`, `near.site`. */
	const reached = (statement: string, alias: string): string => {
		if (alias === 'employees') return 'root';
		if (alias.startsWith('employees_exists_')) return 'near';
		if (alias === 'site_sq') return 'body';
		const from = new RegExp(`JOIN \\w+ AS ${alias} ON (\\w+)\\.(\\w+) = `).exec(
			statement,
		);
		if (!from) throw new Error(`${alias} is not joined in ${statement}`);
		const [, source, column] = from;
		return column === 'id'
			? `join ${alias}`
			: `${reached(statement, source!)}.${column!.replace(/_id$/, '')}`;
	};
	const answer = (build: () => { dump(): { sql: string } }): string => {
		let statement: string;
		try {
			statement = build().dump().sql;
		} catch (error) {
			const { message } = error as Error;
			if (/is not visible/.test(message)) return '-';
			if (/joined by several includes|is ambiguous/.test(message)) return '2';
			if (/has no column|does not project/.test(message)) return 'no column';
			throw error;
		}
		const read = READ.exec(statement);
		if (!read) throw new Error(`no reference in ${statement}`);
		return reached(statement, (read[1] ?? read[2] ?? read[3])!);
	};

	/**
	 * What reads each form, in the order of FORMS: a column, `outerRef()`, the
	 * whole row, then the same three for the path `site.lead`. `-`: no query knows
	 * the name; `2`: several ranges have it; `no column`: the range found has none.
	 */
	type Reads = Record<string, Record<string, string>>;
	const READS: Reads = {
		nothing: {
			nothing: '- | - | - | - | - | -',
			predicate: '- | - | - | - | - | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'body | body | body | no column | no column | -',
		},
		'accounts AS site': {
			nothing: 'join site | join site | join site | no column | no column | -',
			predicate:
				'join site | join site | join site | no column | no column | -',
			'predicate + site':
				'join site | near.site | join site | no column | no column | -',
			'predicate + site.lead':
				'join site | near.site | join site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'join site | body | body | no column | no column | -',
		},
		'join site': {
			nothing: 'join site | join site | join site | no column | no column | -',
			predicate:
				'join site | join site | join site | no column | no column | -',
			'predicate + site':
				'join site | near.site | join site | no column | no column | -',
			'predicate + site.lead':
				'join site | near.site | join site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'join site | body | body | no column | no column | -',
		},
		'join site AS x': {
			nothing: 'join x | join x | join x | no column | no column | -',
			predicate: 'join x | join x | join x | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'body | body | body | no column | no column | -',
		},
		'follow site': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'root.site | near.site | root.site | no column | no column | -',
			'predicate + site.lead':
				'root.site | near.site | root.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'root.site | body | body | no column | no column | -',
		},
		'follow site AS x': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'body | body | body | no column | no column | -',
		},
		'include site': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'root.site | body | body | no column | no column | -',
		},
		'include site.lead': {
			nothing:
				'root.site | root.site | root.site | root.site.lead | root.site.lead | root.site.lead',
			predicate:
				'root.site | root.site | root.site | root.site.lead | root.site.lead | root.site.lead',
			'predicate + site':
				'near.site | near.site | near.site | root.site.lead | root.site.lead | root.site.lead',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site':
				'root.site | body | body | root.site.lead | root.site.lead | root.site.lead',
		},
		'include manager.site': {
			nothing:
				'root.manager.site | root.manager.site | root.manager.site | no column | no column | -',
			predicate:
				'root.manager.site | root.manager.site | root.manager.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site':
				'root.manager.site | body | body | no column | no column | -',
		},
		'include manager.site, site': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'root.site | body | body | no column | no column | -',
		},
		'include manager.site, buddy.site': {
			nothing: '2 | 2 | 2 | 2 | 2 | -',
			predicate: '2 | 2 | 2 | 2 | 2 | -',
			'predicate + site':
				'near.site | near.site | near.site | 2 | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': '2 | body | body | 2 | no column | -',
		},
		'follow site AS x, include site': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'root.site | body | body | no column | no column | -',
		},
		'follow site AS x, follow site AS y': {
			nothing: '2 | 2 | 2 | 2 | 2 | -',
			predicate: '2 | 2 | 2 | 2 | 2 | -',
			'predicate + site':
				'near.site | near.site | near.site | 2 | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'body | body | body | 2 | no column | -',
		},
		'follow site.lead AS x, y': {
			nothing:
				'root.site | root.site | root.site | root.site.lead | root.site.lead | root.site.lead',
			predicate:
				'root.site | root.site | root.site | root.site.lead | root.site.lead | root.site.lead',
			'predicate + site':
				'near.site | near.site | near.site | root.site.lead | root.site.lead | root.site.lead',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site':
				'body | body | body | root.site.lead | root.site.lead | root.site.lead',
		},
		'join site AS x, include site': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'root.site | body | body | no column | no column | -',
		},
		'join site AS x, accounts AS site': {
			nothing: 'join site | join site | join site | no column | no column | -',
			predicate:
				'join site | join site | join site | no column | no column | -',
			'predicate + site':
				'join site | near.site | join site | no column | no column | -',
			'predicate + site.lead':
				'join site | near.site | join site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'join site | body | body | no column | no column | -',
		},
		'follow site AS x, include manager.site': {
			nothing: 'root.site | root.site | root.site | no column | no column | -',
			predicate:
				'root.site | root.site | root.site | no column | no column | -',
			'predicate + site':
				'near.site | near.site | near.site | no column | no column | -',
			'predicate + site.lead':
				'near.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			'FROM site': 'root.site | body | body | no column | no column | -',
		},
	};
	/** Where the kind of range called `site` changes the answer. */
	const EXCEPT: Record<string, Reads> = {
		'its table': {
			'accounts AS site': {
				'predicate + site':
					'join site | near.site | near.site | no column | no column | -',
				'predicate + site.lead':
					'join site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			},
			'join site': {
				'predicate + site':
					'join site | near.site | near.site | no column | no column | -',
				'predicate + site.lead':
					'join site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			},
			'follow site': {
				'predicate + site':
					'root.site | near.site | near.site | no column | no column | -',
				'predicate + site.lead':
					'root.site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			},
			'join site AS x, accounts AS site': {
				'predicate + site':
					'join site | near.site | near.site | no column | no column | -',
				'predicate + site.lead':
					'join site | near.site | near.site | near.site.lead | near.site.lead | near.site.lead',
			},
		},
		'a CTE': {
			'join site': {
				'predicate + site.lead':
					'join site | near.site | join site | no column | near.site.lead | near.site.lead',
			},
			'include site.lead': {
				'FROM site':
					'root.site | body | body | root.site.lead | no column | root.site.lead',
			},
			'follow site AS x, follow site AS y': {
				'FROM site': 'body | body | body | no column | no column | -',
			},
			'follow site.lead AS x, y': {
				'FROM site':
					'body | body | body | no column | no column | root.site.lead',
			},
		},
	};

	it.each(
		Object.keys(MODELS).flatMap((model) =>
			Object.keys(OUTER).map((outer) => [model, outer] as const),
		),
	)('site is %s, outer query: %s', (model, outer) => {
		const reads = Object.fromEntries(
			Object.entries(NEARER).map(([nearer, inside]) => [
				nearer,
				FORMS.map((form) =>
					answer(() =>
						MODELS[model]!((db) =>
							OUTER[outer]!.reduce((q, step) => step(q), db.select('employees'))
								.columns(['id'])
								.where(inside(db, form(db))),
						),
					),
				).join(' | '),
			]),
		);
		expect(reads).toEqual({ ...READS[outer], ...EXCEPT[model]?.[outer] });
	});
});

describe('a relation path names the range its joins emit', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const self = <const N extends string>(name: N) =>
		ref('employees', {
			roles: {
				parent: name,
				children: `${name}Of` as const,
				ancestors: `${name}Up` as const,
				descendants: `${name}Down` as const,
			},
		});
	const staff = createOrm({
		schema: schema({
			employees: {
				id,
				points: 'integer',
				managerId: self('manager'),
				buddyId: self('buddy'),
				mentorId: self('mentor'),
			},
			tags: { id, score: 'integer' },
		}),
		adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
	});
	const none = {
		join: 'left',
		select: { type: 'fields', fields: [] },
	} as const;
	// A query that says nothing of its columns: the names here are built from strings.
	type Employees = QueryBuilder<unknown>;
	const employees = (): Employees => staff.select('employees');
	const through = (branch: 'manager' | 'buddy') => (q: Employees) =>
		q.include(branch, none).include(`${branch}.mentor`, none) as Employees;
	const MANAGER =
		' LEFT JOIN employees AS manager ON employees.manager_id = manager.id LEFT JOIN employees AS mentor ON manager.mentor_id = mentor.id';
	const BOTH = `${MANAGER} LEFT JOIN employees AS buddy ON employees.buddy_id = buddy.id LEFT JOIN employees AS mentor_1 ON buddy.mentor_id = mentor_1.id`;
	const payload = (branch: string) =>
		[
			['id', 'id'],
			['points', 'points'],
			['manager_id', 'managerId'],
			['buddy_id', 'buddyId'],
			['mentor_id', 'mentorId'],
		]
			.map(([column, key]) => `, ${branch}.${column} AS "${branch}.${key}"`)
			.join('');
	const presence = (...ranges: [string, string][]) =>
		ranges
			.map(([alias, path]) =>
				path.includes('.')
					? `, ${alias}.id AS "__dbsp_presence_${path}"`
					: `, ${alias}.id AS __dbsp_presence_${path}`,
			)
			.join('');
	const ONE =
		payload('manager') +
		presence(['manager', 'manager'], ['mentor', 'manager.mentor']);
	const TWO =
		ONE +
		payload('buddy') +
		presence(['buddy', 'buddy'], ['mentor_1', 'buddy.mentor']);
	const SWAPPED =
		' LEFT JOIN employees AS buddy ON employees.buddy_id = buddy.id LEFT JOIN employees AS mentor ON buddy.mentor_id = mentor.id LEFT JOIN employees AS manager ON employees.manager_id = manager.id LEFT JOIN employees AS mentor_1 ON manager.mentor_id = mentor_1.id';
	const SWAPPED_ROW =
		payload('buddy') +
		presence(['buddy', 'buddy'], ['mentor', 'buddy.mentor']) +
		payload('manager') +
		presence(['manager', 'manager'], ['mentor_1', 'manager.mentor']);

	/** The number that ends the alias of a body in WHERE, by the joins of the query. */
	const bodyAlias = (from: string) =>
		({ 2: 3, 3: 4, 4: 6 })[from.split(' LEFT JOIN ').length - 1];

	/** The row of the range whose column is named, as the left side of `@@@`. */
	const row = (column: string) => column.replace(/points$/, '*');
	const matches = (name: string) => op('@@@', exprRef(row(name)), literal('x'));

	/** Every place that finds an include by the name of its relation. */
	const PLACES: Record<
		string,
		{
			readonly build: (q: Employees, name: string) => { dump(): unknown };
			readonly sql: (from: string, presence: string, column: string) => string;
			/** What the refusal says the name is, when it is not a plain reference. */
			readonly subject?: string;
			readonly hint?: string;
			readonly params?: readonly unknown[];
		}
	> = {
		projection: {
			build: (q, r) => q.columns(['id', exprRef(r).as('x')]),
			sql: (f, p, c) => `SELECT employees.id, ${c} AS x${p} FROM employees${f}`,
		},
		'ORDER BY expression': {
			build: (q, r) => q.columns(['id']).orderBy(exprRef(r)),
			sql: (f, p, c) =>
				`SELECT employees.id${p} FROM employees${f} ORDER BY ${c} ASC`,
		},
		'ORDER BY field': {
			build: (q, r) => q.columns(['id']).orderBy(r),
			sql: (f, p, c) =>
				`SELECT employees.id${p} FROM employees${f} ORDER BY ${c} ASC`,
		},
		operator: {
			build: (q, r) => q.columns(['id', op('+', exprRef(r), param(1)).as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, ${c} + $1 AS x${p} FROM employees${f}`,
			params: [1],
		},
		'function argument': {
			build: (q, r) => q.columns(['id', fn('abs', exprRef(r)).as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, abs(${c}) AS x${p} FROM employees${f}`,
		},
		cast: {
			build: (q, r) => q.columns(['id', cast(exprRef(r), 'text').as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, CAST(${c} AS text) AS x${p} FROM employees${f}`,
		},
		'CASE result': {
			build: (q, r) =>
				q.columns([
					'id',
					caseWhen(eq('employees.id', 1), exprRef(r)).else(literal(0)).as('x'),
				]),
			sql: (f, p, c) =>
				`SELECT employees.id, CASE WHEN employees.id = $1 THEN ${c} ELSE 0 END AS x${p} FROM employees${f}`,
			params: [1],
		},
		'CASE ELSE': {
			build: (q, r) =>
				q.columns([
					'id',
					caseWhen(eq('employees.id', 1), literal(0)).else(exprRef(r)).as('x'),
				]),
			sql: (f, p, c) =>
				`SELECT employees.id, CASE WHEN employees.id = $1 THEN 0 ELSE ${c} END AS x${p} FROM employees${f}`,
			params: [1],
		},
		'window argument': {
			build: (q, r) => q.columns(['id', lag(r).orderBy('id').as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, lag(${c}) OVER (ORDER BY employees.id ASC) AS x${p} FROM employees${f}`,
		},
		'window ORDER BY': {
			build: (q, r) => q.columns(['id', rowNumber().orderBy(r).as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, row_number() OVER (ORDER BY ${c} ASC) AS x${p} FROM employees${f}`,
		},
		'window PARTITION BY': {
			build: (q, r) =>
				q.columns(['id', rowNumber().partitionBy(r).orderBy('id').as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, row_number() OVER (PARTITION BY ${c} ORDER BY employees.id ASC) AS x${p} FROM employees${f}`,
		},
		'DISTINCT ON': {
			build: (q, r) => q.columns(['id']).distinctOn(r),
			sql: (f, p, c) =>
				`SELECT DISTINCT ON (${c}) employees.id${p} FROM employees${f}`,
		},
		'whole row': {
			build: (q, r) => q.columns(['id', matches(r).as('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, ${row(c)} @@@ 'x' AS x${p} FROM employees${f}`,
		},
		'whole row, ORDER BY': {
			build: (q, r) => q.columns(['id']).orderBy(matches(r)),
			sql: (f, p, c) =>
				`SELECT employees.id${p} FROM employees${f} ORDER BY ${row(c)} @@@ 'x' ASC`,
		},
		'whole row, scalar body': {
			build: (q, r) =>
				q.columns(['id', subquery('tags').select(matches(r)).asExpr('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, (SELECT ${row(c)} @@@ 'x' FROM tags) AS x${p} FROM employees${f}`,
		},
		'whole row, CASE condition': {
			build: (q, r) =>
				q.columns([
					'id',
					caseWhen(matches(r).eq(true), literal(1)).else(literal(0)).as('x'),
				]),
			sql: (f, p, c) =>
				`SELECT employees.id, CASE WHEN (${row(c)} @@@ 'x') = $1 THEN 1 ELSE 0 END AS x${p} FROM employees${f}`,
			params: [true],
			subject: 'CASE WHEN qualifier',
			hint: ' Written as a string there, a path asks whether such a row exists.',
		},
		'scalar body, expression': {
			build: (q, r) =>
				q.columns(['id', subquery('tags').select(exprRef(r)).asExpr('x')]),
			sql: (f, p, c) =>
				`SELECT employees.id, (SELECT ${c} FROM tags) AS x${p} FROM employees${f}`,
		},
		'scalar body, outerRef()': {
			build: (q, r) =>
				q.columns([
					'id',
					subquery('tags')
						.where(eq('score', outerRef(r)))
						.count()
						.asExpr('x'),
				]),
			sql: (f, p, c) =>
				`SELECT employees.id, (SELECT count(*) FROM tags WHERE tags.score = ${c}) AS x${p} FROM employees${f}`,
			subject: 'outerRef qualifier',
		},
		'body in a body, outerRef()': {
			build: (q, r) =>
				q.columns([
					'id',
					subquery('tags')
						.select(
							subquery('tags')
								.where(eq('score', outerRef(r)))
								.count(),
						)
						.asExpr('x'),
				]),
			sql: (f, p, c) =>
				`SELECT employees.id, (SELECT (SELECT count(*) FROM tags AS tags_1 WHERE tags_1.score = ${c}) FROM tags) AS x${p} FROM employees${f}`,
			subject: 'outerRef qualifier',
		},
		'EXISTS body, outerRef()': {
			build: (q, r) =>
				q
					.columns(['id'])
					.where(
						existsSubquery(
							staff.select('tags').where(eq('score', outerRef(r))),
						),
					),
			sql: (f, p, c) =>
				`SELECT employees.id${p} FROM employees${f} WHERE EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.score = ${c})`,
			subject: 'outerRef qualifier',
		},
		'IN body, outerRef()': {
			build: (q, r) =>
				q.columns(['id']).where(
					inSubquery(
						'id',
						subquery('tags')
							.select('id')
							.where(eq('score', outerRef(r))),
					),
				),
			sql: (f, p, c) =>
				`SELECT employees.id${p} FROM employees${f} WHERE employees.id = ANY (SELECT tags_subq_${bodyAlias(f)}.id FROM tags AS tags_subq_${bodyAlias(f)} WHERE tags_subq_${bodyAlias(f)}.score = ${c})`,
			subject: 'outerRef qualifier',
		},
		'relation predicate, outerRef()': {
			build: (q, r) =>
				q
					.columns(['id'])
					.where(exists('manager', { where: eq('points', outerRef(r)) })),
			sql: (f, p, c) =>
				`SELECT employees.id${p} FROM employees${f} WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_${bodyAlias(f)} WHERE employees.manager_id = employees_exists_${bodyAlias(f)}.id AND employees_exists_${bodyAlias(f)}.points = ${c})`,
			subject: 'outerRef qualifier',
		},
	};
	const own = (q: Employees) => q.include('mentor', none) as Employees;
	/** The root's own mentor, included after the manager's, then before it. */
	const OWN = [
		{
			query: () => own(through('manager')(employees())),
			from: `${MANAGER} LEFT JOIN employees AS mentor_1 ON employees.mentor_id = mentor_1.id`,
			presence: ONE + presence(['mentor_1', 'mentor']),
			alias: 'mentor_1',
		},
		{
			query: () => through('manager')(own(employees())),
			from: ' LEFT JOIN employees AS mentor ON employees.mentor_id = mentor.id LEFT JOIN employees AS manager ON employees.manager_id = manager.id LEFT JOIN employees AS mentor_1 ON manager.mentor_id = mentor_1.id',
			presence:
				presence(['mentor', 'mentor']) +
				payload('manager') +
				presence(['manager', 'manager'], ['mentor_1', 'manager.mentor']),
			alias: 'mentor',
		},
	] as const;

	it.each(Object.keys(PLACES))('%s: one branch', (place) => {
		const { build, sql, params = [] } = PLACES[place]!;
		for (const name of ['mentor.points', 'manager.mentor.points'])
			expect(build(through('manager')(employees()), name).dump()).toMatchObject(
				{
					sql: sql(MANAGER, ONE, 'mentor.points'),
					params,
				},
			);
	});

	it.each(Object.keys(PLACES))('%s: two branches', (place) => {
		const {
			build,
			sql,
			subject = 'Qualifier',
			hint = '',
			params = [],
		} = PLACES[place]!;
		const both = () => through('buddy')(through('manager')(employees()));
		const swapped = () => through('manager')(through('buddy')(employees()));
		// The path says which branch; the short name does not.
		expect(build(both(), 'manager.mentor.points').dump()).toMatchObject({
			sql: sql(BOTH, TWO, 'mentor.points'),
			params,
		});
		// The alias of the second branch is generated; it reads that branch too.
		for (const name of ['buddy.mentor.points', 'mentor_1.points'])
			expect(build(both(), name).dump()).toMatchObject({
				sql: sql(BOTH, TWO, 'mentor_1.points'),
				params,
			});
		// The branch included first has the short alias.
		for (const [path, alias] of [
			['buddy.mentor.points', 'mentor'],
			['manager.mentor.points', 'mentor_1'],
		] as const)
			expect(build(swapped(), path).dump()).toMatchObject({
				sql: sql(SWAPPED, SWAPPED_ROW, `${alias}.points`),
				params,
			});
		for (const query of [both, swapped])
			expect(() => build(query(), 'mentor.points').dump()).toThrow(
				new Error(
					`${subject} 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.${hint}`,
				),
			);
	});

	it.each(Object.keys(PLACES))(
		'%s: the bare name reads the include of the root, in both orders',
		(place) => {
			const { build, sql, params = [] } = PLACES[place]!;
			for (const { query, from, presence, alias } of OWN)
				expect(build(query(), 'mentor.points').dump()).toMatchObject({
					sql: sql(from, presence, `${alias}.points`),
					params,
				});
		},
	);

	const GROUPED =
		"Invalid include: Include include[0](manager) cannot use 'join' with aggregation, groupBy or DISTINCT because its data would be dropped. Use .join() for relational columns, grouping or ordering.";
	const UNSEEN = (name: string) =>
		`WHERE qualifier '${name.slice(0, name.indexOf('.'))}' is not visible in this query.`;
	const count = () => fn('count', exprRef('employees.id'));
	/** The places that never read an include: a new reader of one belongs above. */
	it.each<
		[
			string,
			(q: Employees, name: string) => { dump(): unknown },
			(name: string) => string,
		]
	>([
		['aggregate builder', (q, r) => q.max(r, 'x'), () => GROUPED],
		[
			'GROUP BY',
			(q, r) => q.columns([count().as('x')]).groupBy([r]),
			() => GROUPED,
		],
		[
			'aggregate ORDER BY',
			(q, r) =>
				q.columns([
					fn('array_agg', exprRef('employees.id'), aggOrderBy(r)).as('x'),
				]),
			() => GROUPED,
		],
		[
			'aggregate FILTER',
			(q, r) => q.columns([count().filter(eq(r, 7)).as('x')]),
			() => GROUPED,
		],
		[
			'WHERE operand',
			(q, r) => q.columns(['id']).where(eq('points', exprRef(r))),
			UNSEEN,
		],
		[
			'WHERE expression',
			(q, r) => q.columns(['id']).where(op('=', exprRef(r), param(7)).eq(true)),
			UNSEEN,
		],
		[
			'WHERE whole row',
			(q, r) => q.columns(['id']).where(matches(r).eq(true)),
			UNSEEN,
		],
		[
			'ON',
			(q, r) =>
				q.columns(['id']).join('tags', {
					as: 'z',
					on: and(
						eq('z.id', exprRef('employees.id')),
						eq('z.score', exprRef(r)),
					),
				}),
			UNSEEN,
		],
	])('%s: does not read an include', (_place, build, message) => {
		for (const query of [
			() => through('manager')(employees()),
			() => through('buddy')(through('manager')(employees())),
		])
			for (const name of ['mentor.points', 'manager.mentor.points'])
				expect(() => build(query(), name).dump()).toThrow(message(name));
		expect(() => build(own(employees()), 'mentor.points').dump()).toThrow(
			message('mentor.points').replace('(manager)', '(mentor)'),
		);
	});

	it('a field of WHERE does not read the alias of an include', () => {
		expect(() =>
			through('buddy')(through('manager')(employees()))
				.columns(['id'])
				.where(eq('mentor_1.points', 7))
				.dump(),
		).toThrow(
			expect.objectContaining({
				message:
					"condition 'mentor_1.points': 'mentor_1' is not a relation of table 'employees'. One of its relations may be meant: 'manager' (managerId -> employees), 'managerOf' (employees.managerId), 'managerUp' (employees.managerId), 'managerDown' (employees.managerId), 'buddy' (buddyId -> employees), 'buddyOf' (employees.buddyId), 'buddyUp' (employees.buddyId), 'buddyDown' (employees.buddyId), 'mentor' (mentorId -> employees), 'mentorOf' (employees.mentorId), 'mentorUp' (employees.mentorId), 'mentorDown' (employees.mentorId).",
			}),
		);
	});

	it.each(Object.keys(PLACES).filter((place) => place.startsWith('whole row')))(
		'%s: without a star, it reads the include that its relation names',
		(place) => {
			const {
				build,
				sql,
				subject = 'Qualifier',
				hint = '',
				params = [],
			} = PLACES[place]!;
			expect(
				build(through('manager')(employees()), 'mentor').dump(),
			).toMatchObject({ sql: sql(MANAGER, ONE, 'mentor.points'), params });
			for (const { query, from, presence, alias } of OWN)
				expect(build(query(), 'mentor').dump()).toMatchObject({
					sql: sql(from, presence, `${alias}.points`),
					params,
				});
			expect(() =>
				build(
					through('buddy')(through('manager')(employees())),
					'mentor',
				).dump(),
			).toThrow(
				new Error(
					`${subject} 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.${hint}`,
				),
			);
		},
	);

	it('sorts by the branch that a path names beside an output that has the path as its label', () => {
		const labelled = () =>
			through('buddy')(through('manager')(employees())).columns([
				'id',
				exprRef('points').as('manager.mentor.points'),
			]);
		const sorted = (column: string) => ({
			sql: `SELECT employees.id, points AS "manager.mentor.points"${TWO} FROM employees${BOTH} ORDER BY ${column} ASC`,
			params: [],
		});
		expect(
			labelled().orderBy(exprRef('manager.mentor.points')).dump(),
		).toMatchObject(sorted('mentor.points'));
		expect(labelled().orderBy('manager.mentor.points').dump()).toMatchObject(
			sorted('"manager.mentor.points"'),
		);
	});

	it('lists in a refusal only names that read a range', () => {
		const both = () => through('buddy')(through('manager')(employees()));
		const read = (name: string) =>
			both()
				.columns(['id', exprRef(name).as('x')])
				.dump().sql;
		expect(() => read('nope.points')).toThrow(
			new Error(
				"Qualifier 'nope' is not visible in this query. The query reads 'buddy', 'employees', 'manager', 'manager.mentor', 'mentor_1'.",
			),
		);
		for (const [name, alias] of [
			['buddy', 'buddy'],
			['manager', 'manager'],
			['manager.mentor', 'mentor'],
			['mentor_1', 'mentor_1'],
		] as const)
			expect(read(`${name}.points`)).toBe(
				`SELECT employees.id, ${alias}.points AS x${TWO} FROM employees${BOTH}`,
			);
		// A sort by the own name of a table joined under an alias lists them too.
		expect(() =>
			both()
				.join('tags', { as: 't', on: eq('employees.id', exprRef('t.id')) })
				.orderBy('tags.score')
				.dump(),
		).toThrow(
			new Error(
				"Qualifier 'tags' is not visible in this query. The query reads 'buddy', 'employees', 'manager', 'manager.mentor', 'mentor_1', 't'. A table or a CTE joined under an alias is read by that alias.",
			),
		);
	});

	it('outerRef() and a CASE condition read the path of a manual join', () => {
		const joined = () =>
			employees().join('manager.mentor', {
				as: ['x', 'y'],
			}) as unknown as Employees;
		const FROM =
			'FROM employees JOIN employees AS x ON employees.manager_id = x.id JOIN employees AS y ON x.mentor_id = y.id';
		expect(
			joined()
				.columns(['id'])
				.where(
					existsSubquery(
						staff
							.select('tags')
							.where(eq('score', outerRef('manager.mentor.points'))),
					),
				)
				.dump().sql,
		).toBe(
			`SELECT employees.id ${FROM} WHERE EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.score = y.points)`,
		);
		expect(
			joined()
				.columns([
					'id',
					caseWhen(eq(exprRef('manager.mentor.points'), 1), literal('a')).as(
						'x',
					),
				])
				.dump().sql,
		).toBe(
			`SELECT employees.id, CASE WHEN y.points = $1 THEN 'a' END AS x ${FROM}`,
		);
	});

	it('writes the name that a refusal of outerRef() quotes on one line', () => {
		expect(() =>
			employees()
				.columns(['id'])
				.where(
					existsSubquery(
						staff
							.select('tags')
							.where(eq('score', outerRef('no"\n\\pe.points'))),
					),
				)
				.dump(),
		).toThrow(
			new Error(
				"outerRef qualifier 'no\"\\n\\\\pe' is not visible in an enclosing query.",
			),
		);
	});

	it.each(['walk', 'walk.*'])(
		'reads %s, a joined CTE under another alias, as the row of its alias',
		(name) => {
			const matches = op('@@@', exprRef(name), literal('x'));
			expect(
				staff
					.withCte('walk')
					.as(staff.select('tags').columns(['id', 'score']))
					.query((db: any) =>
						db
							.select('employees')
							.join('walk', {
								as: 'w',
								on: eq('employees.id', exprRef('w.id')),
							})
							.columns(['id', matches.as('x')])
							.orderBy(matches),
					)
					.dump().sql,
			).toBe(
				"WITH walk AS (SELECT tags.id, tags.score FROM tags) SELECT employees.id, w.* @@@ 'x' AS x FROM employees JOIN walk AS w ON employees.id = w.id ORDER BY w.* @@@ 'x' ASC",
			);
		},
	);

	/** Under `site`, only `manager` declares `mentor`. */
	const crews = createOrm({
		schema: schema({
			employees: {
				id,
				points: 'integer',
				siteId: ref('sites', { as: 'site', inverse: 'crew' }),
				mentorId: self('mentor'),
			},
			sites: {
				id,
				managerId: ref('employees', { as: 'manager', inverse: 'runs' }),
			},
			tags: { id, score: 'integer' },
		}),
		adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
	});

	/** Both levels join `site.manager`; the predicate is left open. */
	const CREW =
		'SELECT employees.id, site.id AS "site.id", site.manager_id AS "site.managerId", site.id AS __dbsp_presence_site, manager.id AS "__dbsp_presence_site.manager" FROM employees LEFT JOIN sites AS site ON employees.site_id = site.id LEFT JOIN employees AS manager ON site.manager_id = manager.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_3 JOIN sites AS site_1 ON employees_exists_3.site_id = site_1.id JOIN employees AS manager_1 ON site_1.manager_id = manager_1.id WHERE employees.id = employees_exists_3.mentor_id';

	it.each(['manager', 'manager.*', 'site.manager.*'])(
		'reads the whole row %s in the includes of the predicate before those of the outer query',
		(name) => {
			const inner = { join: 'inner' } as const;
			expect(
				crews
					.select('employees')
					.include('site', none)
					.include('site.manager', none)
					.columns(['id'])
					.where(
						exists('mentorOf', {
							include: { site: inner, manager: inner },
							where: gt(
								subquery('tags').select(matches(name)).asExpr('v') as any,
								0,
							),
						}),
					)
					.dump(),
			).toMatchObject({
				sql: `${CREW} AND (SELECT manager_1.* @@@ 'x' FROM tags) > $1)`,
				params: [0],
			});
		},
	);

	/** `site` is a table and a relation; `lead` starts from it. */
	const crewSites = createOrm({
		schema: schema({
			employees: {
				id,
				points: 'integer',
				managerId: self('manager'),
				siteId: ref('site', { as: 'site', inverse: 'crew' }),
			},
			site: {
				id,
				points: 'integer',
				leadId: ref('employees', { as: 'lead', inverse: 'leads' }),
			},
			accounts: { id, points: 'integer' },
			tags: { id, points: 'integer' },
		}),
		adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
	});
	/** A predicate that joins `site.lead` as `lead_1`. */
	const withLead = (where: any) =>
		exists('managerOf', {
			include: { site: { join: 'inner' }, lead: { join: 'inner' } },
			where,
		});

	it.each([
		[
			'exprRef()',
			(name: string) =>
				gt(subquery('site').select(exprRef(name)).asExpr('v') as any, 0),
			(range: string) => `(SELECT ${range}.points FROM site AS site_2) > $1`,
			[0],
		],
		[
			'outerRef()',
			(name: any) =>
				existsSubquery(
					crewSites.select('site').where(eq('points', outerRef(name))),
				),
			(range: string) =>
				`EXISTS (SELECT 1 FROM site AS site_sq WHERE site_sq.points = ${range}.points)`,
			[],
		],
		[
			'outerRef() under two bodies',
			(name: any) =>
				existsSubquery(
					crewSites
						.select('site')
						.where(
							existsSubquery(
								crewSites.select('tags').where(eq('points', outerRef(name))),
							),
						),
				),
			(range: string) =>
				`EXISTS (SELECT 1 FROM site AS site_sq WHERE EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.points = ${range}.points))`,
			[],
		],
	] as const)(
		'reads the whole path of an include beyond a nearer query that joins its beginning, with %s',
		(_form, body, BODY, params) => {
			for (const [name, range] of [
				['site.lead.manager.points', 'manager'],
				['site.lead.points', 'lead_1'],
			] as const)
				expect(
					crewSites
						.select('employees')
						.include('site', none)
						.include('site.lead', none)
						.include('site.lead.manager', none)
						.columns(['id'])
						.where(withLead(body(name)))
						.dump(),
				).toMatchObject({
					sql: `SELECT employees.id, site.id AS "site.id", site.points AS "site.points", site.lead_id AS "site.leadId", site.id AS __dbsp_presence_site, lead.id AS "site.lead.id", lead.points AS "site.lead.points", lead.manager_id AS "site.lead.managerId", lead.site_id AS "site.lead.siteId", lead.id AS "__dbsp_presence_site.lead", manager.id AS "__dbsp_presence_site.lead.manager" FROM employees LEFT JOIN site AS site ON employees.site_id = site.id LEFT JOIN employees AS lead ON site.lead_id = lead.id LEFT JOIN employees AS manager ON lead.manager_id = manager.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_6 JOIN site AS site_1 ON employees_exists_6.site_id = site_1.id JOIN employees AS lead_1 ON site_1.lead_id = lead_1.id WHERE employees.id = employees_exists_6.manager_id AND ${BODY(range)})`,
					params,
				});
		},
	);

	it.each([
		[
			'a column reads the alias of the join',
			gt(subquery('tags').select(exprRef('lead.points')).asExpr('v') as any, 0),
			'(SELECT lead.points FROM tags) > $1',
			[0],
		],
		[
			'a whole row reads the alias of the join',
			gt(subquery('tags').select(matches('lead.*')).asExpr('v') as any, 0),
			"(SELECT lead.* @@@ 'x' FROM tags) > $1",
			[0],
		],
		[
			'outerRef() reads the include',
			existsSubquery(
				crewSites.select('tags').where(eq('points', outerRef('lead.points'))),
			),
			'EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.points = lead_1.points)',
			[],
		],
	] as const)(
		'an outer join and a nearer include have the name: %s',
		(_form, body, BODY, params) => {
			expect(
				crewSites
					.select('employees')
					.join('accounts', {
						as: 'lead',
						on: eq('employees.id', exprRef('lead.id')),
					})
					.columns(['id'])
					.where(withLead(body))
					.dump(),
			).toMatchObject({
				sql: `SELECT employees.id FROM employees JOIN accounts AS lead ON employees.id = lead.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 JOIN site AS site ON employees_exists_1.site_id = site.id JOIN employees AS lead_1 ON site.lead_id = lead_1.id WHERE employees.id = employees_exists_1.manager_id AND ${BODY})`,
				params,
			});
		},
	);

	const scalarOf = (expression: any) =>
		gt(subquery('tags').select(expression).asExpr('v') as any, 0);
	const tagsWhere = (name: string) =>
		crewSites.select('tags').where(eq('points', outerRef(name)));
	it.each([
		[
			'a whole row, when the include reads the table of that name',
			scalarOf(op('@@@', exprRef('site.*'), literal('x'))),
			"(SELECT site_1.* @@@ 'x' FROM tags) > $1",
			[0],
		],
		[
			'a whole row without .*, when the include reads the table of that name',
			scalarOf(op('@@@', exprRef('site'), literal('x'))),
			"(SELECT site_1.* @@@ 'x' FROM tags) > $1",
			[0],
		],
		[
			'a whole row by its path',
			scalarOf(op('@@@', exprRef('site.lead.*'), literal('x'))),
			"(SELECT lead.* @@@ 'x' FROM tags) > $1",
			[0],
		],
		[
			'a column by its path',
			scalarOf(exprRef('site.lead.points')),
			'(SELECT lead.points FROM tags) > $1',
			[0],
		],
		[
			'outerRef() by its path',
			existsSubquery(tagsWhere('site.lead.points')),
			'EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.points = lead.points)',
			[],
		],
	] as const)(
		'reads the include of a predicate under an outer range called like its first relation: %s',
		(_form, body, BODY, params) => {
			for (const [join, JOIN] of [
				[{ as: 'site' }, 'accounts AS site'],
				[undefined, 'site AS site'],
			] as const)
				expect(
					crewSites
						.select('employees')
						.join(join ? 'accounts' : 'site', {
							...join,
							on: eq('employees.id', exprRef('site.id')),
						} as any)
						.columns(['id'])
						.where(withLead(body))
						.dump(),
				).toMatchObject({
					sql: `SELECT employees.id FROM employees JOIN ${JOIN} ON employees.id = site.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 JOIN site AS site_1 ON employees_exists_1.site_id = site_1.id JOIN employees AS lead ON site_1.lead_id = lead.id WHERE employees.id = employees_exists_1.manager_id AND ${BODY})`,
					params,
				});
		},
	);

	it('checks an array argument of coalesce() by the columns it reads, not by a text that spells one', () => {
		const items = createOrm({
			schema: schema({
				items: {
					id,
					title: 'text',
					labels: { type: 'text', dbType: 'text[]' },
				},
			}),
			adapter: createPgCompileOnlyAdapter(),
		});
		const read = (output: string) =>
			items
				.withCte('e')
				.as(
					items
						.select('items')
						.columns(['title', exprRef('labels').as(output)]),
				)
				.query((db: any) =>
					db
						.select('e')
						.columns([])
						.coalesce(['title', param(['blue', null]), 'A . B'], 'v'),
				)
				.dump();
		for (const output of ['A . B', 'A . C'])
			expect(read(output)).toMatchObject({
				sql: `WITH e AS (SELECT items.title, labels AS "${output}" FROM items) SELECT COALESCE(e.title, $1, $2) AS v FROM e`,
				params: [['blue', null], 'A . B'],
			});
	});

	it('reads the dotted output of a CTE in a body before the path of an outer include', () => {
		expect(
			crews
				.withCte('site')
				.as(
					crews
						.select('tags')
						.columns(['id', exprRef('score').as('manager.points')]),
				)
				.query((db: any) =>
					db
						.select('employees')
						.include('site', none)
						.include('site.manager', none)
						.columns([
							'id',
							subquery('site')
								.select(exprRef('site.manager.points'))
								.asExpr('x'),
						]),
				)
				.dump(),
		).toMatchObject({
			sql: 'WITH site AS (SELECT tags.id, score AS "manager.points" FROM tags) SELECT employees.id, (SELECT site_1."manager.points" FROM site AS site_1) AS x, site.id AS "site.id", site.manager_id AS "site.managerId", site.id AS __dbsp_presence_site, manager.id AS "__dbsp_presence_site.manager" FROM employees LEFT JOIN sites AS site ON employees.site_id = site.id LEFT JOIN employees AS manager ON site.manager_id = manager.id',
			params: [],
		});
	});

	describe.each([
		[
			'outerRef()',
			(name: string) =>
				existsSubquery(staff.select('tags').where(eq('score', outerRef(name)))),
			(range: string) =>
				`EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.score = ${range}.points)`,
			[],
		],
		[
			'exprRef() in a scalar body',
			(name: string) =>
				gt(subquery('tags').select(exprRef(name)).asExpr('v') as any, 0),
			(range: string) => `(SELECT ${range}.points FROM tags) > $1`,
			[0],
		],
	] as const)('%s inside a relation predicate', (_form, body, BODY, params) => {
		it('reads the path of the includes that the predicate declares', () => {
			for (const name of ['mentor.points', 'manager.mentor.points'])
				expect(
					crews
						.select('employees')
						.columns(['id'])
						.where(
							exists('site', {
								include: {
									manager: { join: 'inner' },
									mentor: { join: 'inner' },
								},
								where: body(name),
							}),
						)
						.dump(),
				).toMatchObject({
					sql: `SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM sites AS sites_exists_0 JOIN employees AS manager ON sites_exists_0.manager_id = manager.id JOIN employees AS mentor ON manager.mentor_id = mentor.id WHERE employees.site_id = sites_exists_0.id AND ${BODY('mentor')})`,
					params,
				});
		});

		it.each(['manager.points', 'site.manager.points'])(
			'reads %s in the includes of the predicate before those of the outer query',
			(name) => {
				const inner = { join: 'inner' } as const;
				expect(
					crews
						.select('employees')
						.include('site', none)
						.include('site.manager', none)
						.columns(['id'])
						.where(
							exists('mentorOf', {
								include: { site: inner, manager: inner },
								where: body(name),
							}),
						)
						.dump(),
				).toMatchObject({
					sql: `${CREW} AND ${BODY('manager_1')})`,
					params,
				});
			},
		);

		it('names no range that a recursive predicate generates', () => {
			const read = (name: string) =>
				employees()
					.columns(['id'])
					.where(
						exists('managerDown', {
							include: { mentor: { join: 'inner' } },
							where: body(name),
						}),
					)
					.dump();
			expect(read('mentor.points')).toMatchObject({
				sql: `SELECT employees.id FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, EXISTS (SELECT 1 FROM (SELECT 1) AS employees_exists_0_row JOIN employees AS mentor ON employees_exists_0.mentor_id = mentor.id WHERE ${BODY('mentor')}) FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)`,
				params,
			});
			for (const generated of [
				'employees_exists_0_walk',
				'employees_exists_0_row',
			])
				expect(() => read(`${generated}.id`)).toThrow(
					new RegExp(`qualifier '${generated}' is not visible in `, 'i'),
				);
		});

		it('reads a path of the outer query past a predicate that joins its first relation', () => {
			const read = (name: string) =>
				through('manager')(employees())
					.columns(['id'])
					.where(
						exists('managerOf', {
							include: { manager: { join: 'inner' } },
							where: body(name),
						}),
					)
					.dump();
			const sql = (range: string) =>
				`SELECT employees.id${ONE} FROM employees${MANAGER} WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_3 JOIN employees AS manager_1 ON employees_exists_3.manager_id = manager_1.id WHERE employees.id = employees_exists_3.manager_id AND ${BODY(range)})`;
			expect(read('manager.mentor.points')).toMatchObject({
				sql: sql('mentor'),
				params,
			});
			// Without a longer path, the nearest `manager` answers.
			expect(read('manager.points')).toMatchObject({
				sql: sql('manager_1'),
				params,
			});
		});
	});

	it.each([
		[
			'a projection',
			(q: Employees, r: string) => q.columns([exprRef(r).as('v')]),
			"Qualifier 'no\"\\n\\\\pe' is not visible in this query. The query reads 'employees'.",
		],
		[
			'WHERE',
			(q: Employees, r: string) =>
				q.columns(['id']).where(eq('points', exprRef(r))),
			"WHERE qualifier 'no\"\\n\\\\pe' is not visible in this query.",
		],
	])('writes the refused name on one line in %s', (_place, build, message) => {
		expect(() => build(employees(), 'no"\n\\pe.points').dump()).toThrow(
			new Error(message),
		);
	});

	describe('where a table shares the name of a relation', () => {
		const firm = createOrm({
			schema: schema({
				employees: {
					id,
					points: 'integer',
					managerId: self('manager'),
					buddyId: self('buddy'),
					mentorId: self('mentor'),
					deptId: ref('departments', { as: 'dept', inverse: 'staff' }),
				},
				departments: { id, rank: 'integer' },
				mentor: { id, points: 'integer' },
				tags: { id, score: 'integer' },
			}),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
		type Firm = QueryBuilder<unknown>;
		const start = (): Firm => firm.select('employees').columns(['id']);
		const include = (...paths: string[]) =>
			paths.reduce((q, path) => q.include(path, none) as Firm, start());
		const READS: Record<string, (q: Firm, name: string) => Firm> = {
			'ORDER BY': (q, name) => q.orderBy(exprRef(name)) as Firm,
			'CASE test': (q, name) =>
				q.columns([
					'id',
					caseWhen(eq(exprRef(name), 5), literal(1))
						.else(literal(0))
						.as('x'),
				]) as unknown as Firm,
			'outerRef()': (q, name) =>
				q.where(
					existsSubquery(subquery('tags').where(eq('score', outerRef(name)))),
				) as Firm,
		};
		const SQL: Record<
			string,
			(presence: string, from: string, column: string) => string
		> = {
			'ORDER BY': (p, f, c) =>
				`SELECT employees.id${p} FROM employees${f} ORDER BY ${c} ASC`,
			'CASE test': (p, f, c) =>
				`SELECT employees.id, CASE WHEN ${c} = $1 THEN 1 ELSE 0 END AS x${p} FROM employees${f}`,
			'outerRef()': (p, f, c) =>
				`SELECT employees.id${p} FROM employees${f} WHERE EXISTS (SELECT 1 FROM tags AS tags_sq WHERE tags_sq.score = ${c})`,
		};
		it.each(Object.keys(READS))(
			'%s: reads the include before the joined table that has its name',
			(place) => {
				const joined = (q: Firm) =>
					q.join('mentor', {
						as: 'm',
						on: eq('m.id', exprRef('employees.id')),
					}) as unknown as Firm;
				const from =
					' JOIN mentor AS m ON m.id = employees.id LEFT JOIN employees AS mentor_1 ON employees.mentor_id = mentor_1.id';
				for (const query of [
					() => joined(include('mentor')),
					() => joined(start()).include('mentor', none) as Firm,
				])
					for (const [name, column] of [
						['mentor.points', 'mentor_1.points'],
						['m.points', 'm.points'],
					] as const)
						expect(READS[place]!(query(), name).dump().sql).toBe(
							SQL[place]!(
								', mentor_1.id AS __dbsp_presence_mentor',
								from,
								column,
							),
						);
			},
		);

		it('where of an include: its key reads it before the joined table that has its name', () => {
			const filtered = (name: string) =>
				(
					start().join('mentor', {
						as: 'm',
						on: eq('m.id', exprRef('employees.id')),
					}) as unknown as Firm
				)
					.include('mentor', { ...none, where: eq(name, 5) })
					.dump();
			for (const [name, column] of [
				['mentor.points', 'mentor_1.points'],
				['m.points', 'm.points'],
			] as const)
				expect(filtered(name)).toMatchObject({
					sql: `SELECT employees.id, mentor_1.id AS __dbsp_presence_mentor FROM employees JOIN mentor AS m ON m.id = employees.id LEFT JOIN employees AS mentor_1 ON employees.mentor_id = mentor_1.id WHERE ${column} = $1`,
					params: [5],
				});
		});

		it('where of another include: the name reads the joined table', () => {
			for (const [where, sql, params] of [
				[eq('mentor.points', 5), 'm.points = $1', [5]],
				[eq('points', exprRef('mentor.points')), 'buddy.points = m.points', []],
			] as const)
				expect(
					(
						start().join('mentor', {
							as: 'm',
							on: eq('m.id', exprRef('employees.id')),
						}) as unknown as Firm
					)
						.include('mentor', none)
						.include('buddy', { ...none, where })
						.dump(),
				).toMatchObject({
					sql: `SELECT employees.id, mentor_1.id AS __dbsp_presence_mentor, buddy.id AS __dbsp_presence_buddy FROM employees JOIN mentor AS m ON m.id = employees.id LEFT JOIN employees AS mentor_1 ON employees.mentor_id = mentor_1.id LEFT JOIN employees AS buddy ON employees.buddy_id = buddy.id WHERE ${sql}`,
					params,
				});
		});

		it('reads the joined table before the only branch that has its name, except in relationColumn()', () => {
			const query = () =>
				include('manager', 'manager.mentor').join('mentor', {
					as: 'm',
					on: eq('m.id', exprRef('employees.id')),
				}) as unknown as Firm;
			const from =
				' JOIN mentor AS m ON m.id = employees.id LEFT JOIN employees AS manager ON employees.manager_id = manager.id LEFT JOIN employees AS mentor_1 ON manager.mentor_id = mentor_1.id';
			const manager = `${payload('manager')}, manager.dept_id AS "manager.deptId"`;
			const row =
				manager +
				presence(['manager', 'manager'], ['mentor_1', 'manager.mentor']);
			for (const place of Object.keys(READS))
				for (const [name, column] of [
					['mentor.points', 'm.points'],
					['manager.mentor.points', 'mentor_1.points'],
				] as const)
					expect(READS[place]!(query(), name).dump().sql).toBe(
						SQL[place]!(row, from, column),
					);
			expect(
				query()
					.columns(['id', relationColumn('mentor', 'points', 'x')])
					.dump().sql,
			).toBe(
				`SELECT employees.id, mentor_1.points AS x${row} FROM employees${from}`,
			);
		});

		it('refuses the bare name that two branches join, a joined table of that name or not', () => {
			const query = () =>
				include('manager', 'manager.mentor', 'buddy', 'buddy.mentor').join(
					'mentor',
					{
						as: 'm',
						on: eq('m.id', exprRef('employees.id')),
					},
				) as unknown as Firm;
			const several =
				"'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.";
			for (const [place, message] of [
				['ORDER BY', `Qualifier ${several}`],
				[
					'CASE test',
					`CASE WHEN qualifier ${several} Written as a string there, a path asks whether such a row exists.`,
				],
				['outerRef()', `outerRef qualifier ${several}`],
			] as const)
				expect(() => READS[place]!(query(), 'mentor.points').dump()).toThrow(
					new Error(message),
				);
		});

		it('reads the path of an outer include in a body whose table has the name of its first relation', () => {
			const row = `${payload('mentor')}, mentor.dept_id AS "mentor.deptId"${presence(['mentor', 'mentor'], ['manager', 'mentor.manager'])}`;
			const from =
				' FROM employees LEFT JOIN employees AS mentor ON employees.mentor_id = mentor.id LEFT JOIN employees AS manager ON mentor.manager_id = manager.id';
			const query = () => include('mentor', 'mentor.manager');
			for (const [name, column] of [
				['mentor.manager.points', 'manager.points'],
				['mentor.points', 'mentor_1.points'],
			] as const) {
				const body = subquery('mentor').select(exprRef(name));
				expect(
					query()
						.columns(['id', body.asExpr('x')])
						.dump(),
				).toMatchObject({
					sql: `SELECT employees.id, (SELECT ${column} FROM mentor AS mentor_1) AS x${row}${from}`,
					params: [],
				});
				expect(
					query()
						.where(gt(body.asExpr('v') as any, 0))
						.dump(),
				).toMatchObject({
					sql: `SELECT employees.id${row}${from} WHERE (SELECT ${column} FROM mentor AS mentor_1) > $1`,
					params: [0],
				});
			}
		});

		it('proposes the column of an include only where a name reads it', () => {
			const missing = "Table 'employees' has no column 'rank'.";
			const query = () => include('dept');
			const inCase = () => caseWhen(eq('rank', 1), literal(1)).else(literal(0));
			for (const read of [
				() => query().where(eq('rank', 5)),
				() => query().where(eq('id', exprRef('rank'))),
				() => query().where(inCase().eq(1)),
			])
				expect(() => read().dump()).toThrow(new Error(missing));
			for (const read of [
				() => query().orderBy(exprRef('rank')),
				() => query().columns(['id', inCase().as('x')]),
			])
				expect(() => read().dump()).toThrow(
					new Error(`${missing} The query reads it as 'dept.rank'.`),
				);
		});
	});

	it('NQL sorts by the branch that a path names', () => {
		const sorted = (
			name: string,
			columns = 'manager.mentor.*, buddy.mentor.*',
		) =>
			staff.nql(
				Object.assign(
					[`employees | select id, ${columns} | order by ${name} | flat`],
					{ raw: [''] },
				),
			);
		const ofManager = payload('mentor').replaceAll(
			'"mentor.',
			'"manager.mentor.',
		);
		const joins = MANAGER.replaceAll('LEFT JOIN', 'JOIN');
		expect(sorted('mentor.points', 'manager.mentor.*').dump()).toMatchObject({
			sql: `SELECT employees.id${ofManager} FROM employees${joins} ORDER BY mentor.points ASC`,
			params: [],
		});
		expect(
			sorted('mentor.points', 'manager.mentor.*, mentor.*').dump(),
		).toMatchObject({
			sql: `SELECT employees.id${ofManager}${payload('mentor_1').replaceAll('"mentor_1.', '"mentor.')} FROM employees${joins} JOIN employees AS mentor_1 ON employees.mentor_id = mentor_1.id ORDER BY mentor_1.points ASC`,
			params: [],
		});
		for (const [name, alias] of [
			['manager.mentor.points', 'mentor'],
			['buddy.mentor.points', 'mentor_1'],
		] as const)
			expect(sorted(name).dump()).toMatchObject({
				sql: `SELECT employees.id${payload('mentor').replaceAll('"mentor.', '"manager.mentor.')}${payload('mentor_1').replaceAll('"mentor_1.', '"buddy.mentor.')} FROM employees${BOTH.replaceAll('LEFT JOIN', 'JOIN')} ORDER BY ${alias}.points ASC`,
				params: [],
			});
		expect(() => sorted('mentor.points').dump()).toThrow(
			new Error(
				"Qualifier 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.",
			),
		);
	});

	it('relationColumn() reads the include that its relation names', () => {
		const both = () => through('buddy')(through('manager')(employees()));
		const swapped = () => through('manager')(through('buddy')(employees()));
		const read = (q: Employees, relation: string, column = 'points') =>
			q.columns(['id', relationColumn(relation, column, 'x')]).dump();
		/** A column named by a path is one of the columns of that include. */
		const withX = (columns: string, alias: string, path: string) => {
			const end = presence([alias, path]);
			return columns.replace(end, `, ${alias}.points AS "${path}.x"${end}`);
		};
		expect(read(through('manager')(employees()), 'mentor')).toMatchObject({
			sql: `SELECT employees.id, mentor.points AS x${ONE} FROM employees${MANAGER}`,
			params: [],
		});
		expect(read(through('manager')(employees()), 'mentor', '*')).toMatchObject({
			sql: `SELECT employees.id, mentor.* AS x${ONE} FROM employees${MANAGER}`,
			params: [],
		});
		for (const [q, path, columns, alias, from] of [
			[
				through('manager')(employees()),
				'manager.mentor',
				ONE,
				'mentor',
				MANAGER,
			],
			[both(), 'manager.mentor', TWO, 'mentor', BOTH],
			[both(), 'buddy.mentor', TWO, 'mentor_1', BOTH],
			...OWN.map(
				(own) =>
					[own.query(), 'mentor', own.presence, own.alias, own.from] as const,
			),
		] as const)
			expect(read(q, path)).toMatchObject({
				sql: `SELECT employees.id${withX(columns, alias, path)} FROM employees${from}`,
				params: [],
			});
		for (const q of [both, swapped])
			for (const column of ['points', '*'])
				expect(() => read(q(), 'mentor', column)).toThrow(
					new Error(
						"relationColumn() relation 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.",
					),
				);
	});

	describe('in a CASE test', () => {
		const SEVERAL =
			"CASE WHEN qualifier 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'. Written as a string there, a path asks whether such a row exists.";
		const both = () => through('buddy')(through('manager')(employees()));
		const when = (q: Employees, test: WhereIntent) =>
			q
				.columns(['id', caseWhen(test, literal(1)).else(literal(0)).as('x')])
				.dump();
		const sql = (from: string, presence: string, test: string) =>
			`SELECT employees.id, CASE WHEN ${test} THEN 1 ELSE 0 END AS x${presence} FROM employees${from}`;
		const FORMS: readonly [
			string,
			(name: string) => WhereIntent,
			(column: string) => string,
			readonly unknown[],
		][] = [
			['a compared operand', (r) => eq(exprRef(r), 5), (c) => `${c} = $1`, [5]],
			['a null test', (r) => eq(exprRef(r), null), (c) => `${c} IS NULL`, []],
			['not()', (r) => not(eq(exprRef(r), 5)), (c) => `NOT (${c} = $1)`, [5]],
			[
				'not() twice',
				(r) => not(not(eq(exprRef(r), 5))),
				(c) => `NOT (NOT (${c} = $1))`,
				[5],
			],
			[
				'a right operand',
				(r) => eq('points', exprRef(r)),
				(c) => `employees.points = ${c}`,
				[],
			],
		];

		it.each(FORMS)(
			'exprRef() of a path reads its branch, as %s',
			(_n, test, out, params) => {
				for (const [branch, alias] of [
					['manager', 'mentor'],
					['buddy', 'mentor_1'],
				])
					expect(when(both(), test(`${branch}.mentor.points`))).toMatchObject({
						sql: sql(BOTH, TWO, out(`${alias}.points`)),
						params,
					});
				expect(() => when(both(), test('mentor.points'))).toThrow(
					new Error(SEVERAL),
				);
				// With one branch the bare name keeps its SQL, and the path is the same.
				for (const name of ['mentor.points', 'manager.mentor.points'])
					expect(
						when(through('manager')(employees()), test(name)),
					).toMatchObject({
						sql: sql(MANAGER, ONE, out('mentor.points')),
						params,
					});
			},
		);

		it('refuses the bare name of a relation that two branches join', () => {
			const read = (q: Employees) => when(q, eq('mentor.points', 5));
			expect(read(through('manager')(employees()))).toMatchObject({
				sql: sql(MANAGER, ONE, 'mentor.points = $1'),
				params: [5],
			});
			expect(() => read(both())).toThrow(new Error(SEVERAL));
		});

		it('a typed path asks about the relation of its own table, not of an include', () => {
			for (const [q, from, presence] of [
				[through('manager')(employees()), MANAGER, ONE],
				[both(), BOTH, TWO],
			] as const)
				expect(
					when(q, eq(staff.tables.employees.mentor.points, 5)),
				).toMatchObject({
					sql: sql(
						from,
						presence,
						'EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.mentor_id = employees_exists_0.id AND employees_exists_0.points = $1)',
					),
					params: [5],
				});
		});

		it('a path written as a string asks whether the row exists', () => {
			expect(when(both(), eq('buddy.mentor.points', 5))).toMatchObject({
				sql: sql(
					BOTH,
					TWO,
					'EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE buddy.mentor_id = employees_exists_0.id AND employees_exists_0.points = $1)',
				),
				params: [5],
			});
		});

		it('reads the include of the root that has the name, in both orders', () => {
			for (const { query, from, presence, alias } of OWN)
				for (const test of [
					eq('mentor.points', 5),
					eq(exprRef('mentor.points'), 5),
				])
					expect(when(query(), test)).toMatchObject({
						sql: sql(from, presence, `${alias}.points = $1`),
						params: [5],
					});
		});
	});

	it('refuses a typed path that two branches join, in ORDER BY', () => {
		const typed = (q: Employees) =>
			q.columns(['id']).orderBy(staff.tables.employees.mentor.points);
		expect(typed(through('manager')(employees())).dump()).toMatchObject({
			sql: `SELECT employees.id${ONE} FROM employees${MANAGER} ORDER BY mentor.points ASC`,
			params: [],
		});
		expect(() =>
			typed(through('buddy')(through('manager')(employees()))).dump(),
		).toThrow(
			new Error(
				"Qualifier 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.",
			),
		);
	});
});
