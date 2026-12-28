import {
	and,
	any,
	caseWhen,
	createOrm,
	eq,
	exists,
	existsSubquery,
	fn,
	inSubquery,
	literal,
	not,
	notExistsSubquery,
	or,
	outerRef,
	ref,
	SubqueryExpression,
	schema,
	star,
	subquery,
} from '@dbsp/core';
import type { ModelIR, QueryIntent, WhereIntent } from '@dbsp/types';
import { expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const db = schema({
	users: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
	posts: {
		id: { type: 'integer', primaryKey: true },
		score: 'integer',
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		score: 'integer',
		postId: ref('posts', { as: 'post', inverse: 'comments' }),
	},
});
const orm = createOrm({
	schema: db,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
});
const existenceBody = (from: string, where: WhereIntent) =>
	new SubqueryExpression({ type: 'select', from, where });
const dump = (body: WhereIntent) =>
	orm
		.select('users')
		.where(existsSubquery(existenceBody('posts', body)))
		.dump();

it('child alias exact SQL', () => {
	const result = dump(exists('comments', { where: eq('score', 7) }));
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts_sq.id = comments_exists_0."postId" AND comments_exists_0.score = $1))',
	);
	expect(result.params).toEqual([7]);
});

it('validates the IN field list before the relation rewrite (#1174)', () => {
	const read = createOrm({
		schema: schema({
			parents: { id: { type: 'integer', primaryKey: true } },
			child_rows: {
				id: { type: 'integer', primaryKey: true },
				x: ref('parents', { as: 'parent' }),
			},
		}),
		adapter: createPgCompileOnlyAdapter(),
	}).withSchema('gate_p05');
	const body = (select: unknown) =>
		new SubqueryExpression({
			type: 'select',
			from: 'child_rows',
			select: select as NonNullable<QueryIntent['select']>,
		});
	const select = (subquery: SubqueryExpression) =>
		read.select('parents').columns(['id']).where(inSubquery('id', subquery));
	for (const [projection, diagnostic] of [
		[{ type: 'fields', fields: 'x' }, 'non-array fields list'],
		[{ type: 'fields', fields: [''] }, 'an empty or invalid field name'],
		[{ type: 'fields', fields: ['*'] }, "a '*' field"],
		[{ type: 'fields', fields: ['child_rows.*'] }, "a '*' field"],
		[{ fields: ['x'] }, 'an unrecognized projection kind'],
		[{ type: 'unknown', fields: ['x'] }, 'an unrecognized projection kind'],
	] as const)
		expect(() => select(body(projection)).dump()).toThrow(diagnostic);
	expect(
		select(body({ type: 'fields', fields: ['x'], all: true })).dump(),
	).toMatchObject({
		sql: 'SELECT parents.id FROM gate_p05.parents WHERE EXISTS (SELECT 1 FROM gate_p05.child_rows AS child_rows_exists_0 WHERE parents.id = child_rows_exists_0.x)',
		params: [],
	});
});

it('keeps EXISTS modifier and placement refusals ahead of projection validation (#1141)', () => {
	const select = { type: 'fields', fields: ['id'] } as const;
	const unsupportedLimit = expect.objectContaining({
		message: 'LIMIT in an EXISTS subquery body is not supported yet (#1087).',
		construct: 'LIMIT',
		position: 'EXISTS subquery body',
		issue: 1087,
	});
	const limited = existsSubquery(
		new SubqueryExpression({ type: 'select', from: 'posts', select, limit: 1 }),
	);
	expect(() => orm.select('users').where(limited).dump()).toThrow(
		unsupportedLimit,
	);
	for (const [modifier, construct] of [
		[{ orderBy: [{ field: 'score', direction: 'asc' }] }, 'ORDER BY'],
		[{ include: [{ relation: 'author' }] }, 'include'],
	] as const) {
		const body = existsSubquery(
			new SubqueryExpression({
				type: 'select',
				from: 'posts',
				select,
				...modifier,
			}),
		);
		expect(() => orm.select('users').where(body).dump()).toThrow(
			expect.objectContaining({
				construct,
				position: 'EXISTS subquery body',
				issue: 1087,
			}),
		);
	}
	const inner = existsSubquery(
		new SubqueryExpression({ type: 'select', from: 'posts', limit: 1 }),
	);
	for (const outer of [
		orm.select('posts'),
		orm.select('posts').columns(['id']),
	])
		expect(() =>
			orm
				.select('users')
				.where(existsSubquery(outer.where(inner)))
				.dump(),
		).toThrow(unsupportedLimit);
	const projected = existsSubquery(orm.select('posts').columns(['id']));
	expect(() => orm.select('users').where(projected).dump()).toThrow(
		'An EXISTS or NOT EXISTS body cannot have an explicit projection.',
	);
	expect(() =>
		orm.select('users').join('posts', { as: 'p', on: projected }).dump(),
	).toThrow('Subquery in JOIN ON condition is not supported');
});

const shapes = [
	{
		name: 'leaf',
		wrap: (c: WhereIntent) => c,
		sql: 'posts_sq.score = (SELECT comments_subq_0.score FROM comments AS comments_subq_0 WHERE comments_subq_0."postId" = posts_sq.id AND comments_subq_0.score = $3)',
		params: [1, 2, 3, 4],
	},
	{
		name: 'and',
		wrap: (c: WhereIntent) => and(c, eq('score', 5)),
		sql: 'posts_sq.score = (SELECT comments_subq_0.score FROM comments AS comments_subq_0 WHERE comments_subq_0."postId" = posts_sq.id AND comments_subq_0.score = $3) AND posts_sq.score = $4',
		params: [1, 2, 3, 5, 4],
	},
	{
		name: 'or',
		wrap: (c: WhereIntent) => or(c, eq('score', 5)),
		sql: '(posts_sq.score = (SELECT comments_subq_0.score FROM comments AS comments_subq_0 WHERE comments_subq_0."postId" = posts_sq.id AND comments_subq_0.score = $3) OR posts_sq.score = $4)',
		params: [1, 2, 3, 5, 4],
	},
	{
		name: 'not',
		wrap: (c: WhereIntent) => not(c),
		sql: 'NOT (posts_sq.score = (SELECT comments_subq_0.score FROM comments AS comments_subq_0 WHERE comments_subq_0."postId" = posts_sq.id AND comments_subq_0.score = $3))',
		params: [1, 2, 3, 4],
	},
	{
		name: 'two-level',
		wrap: (c: WhereIntent) => or(not(c), eq('score', 5)),
		sql: '(NOT (posts_sq.score = (SELECT comments_subq_0.score FROM comments AS comments_subq_0 WHERE comments_subq_0."postId" = posts_sq.id AND comments_subq_0.score = $3)) OR posts_sq.score = $4)',
		params: [1, 2, 3, 5, 4],
	},
];
for (const shape of shapes)
	it(`nested scalar ${shape.name} distinct aliases numbering immediate outerRef`, () => {
		const scalar: WhereIntent = {
			kind: 'subquery',
			field: 'score',
			operator: 'eq',
			subquery: subquery('comments')
				.select('score')
				.where(and(eq('postId', outerRef('id')), eq('score', 3)))
				.build().intent,
		};
		const result = orm
			.select('users')
			.where(
				and(
					eq('score', 1),
					existsSubquery(
						existenceBody('posts', and(eq('score', 2), shape.wrap(scalar))),
					),
					eq('score', 4),
				),
			)
			.dump();
		expect(result.sql).toBe(
			`SELECT users.* FROM users WHERE users.score = $1 AND EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = $2 AND ${shape.sql}) AND users.score = $${shape.params.length}`,
		);
		expect(result.params).toEqual(shape.params);
	});

it('nested existsSubquery same table allocates a distinct alias', () => {
	const result = dump(existsSubquery(existenceBody('posts', eq('score', 3))));
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_sq_1 WHERE posts_sq_1.score = $1))',
	);
	expect(result.params).toEqual([3]);
});
it('nested existsSubquery distinct alias outcome', () => {
	const result = dump(
		existsSubquery(
			existenceBody(
				'comments',
				and(eq('postId', outerRef('id')), eq('score', 3)),
			),
		),
	);
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq."postId" = posts_sq.id AND comments_sq.score = $1))',
	);
	expect(result.params).toEqual([3]);
});

it('scalar and IN bodies keep outer qualifier and one numbering across two subqueries', () => {
	const scalar: WhereIntent = {
		kind: 'subquery',
		field: 'score',
		operator: 'eq',
		subquery: subquery('posts')
			.select('score')
			.where(and(eq('authorId', outerRef('id')), eq('score', 2)))
			.build().intent,
	};
	const result = orm
		.select('users')
		.where(
			and(
				eq('score', 1),
				scalar,
				inSubquery(
					'id',
					subquery('comments')
						.select('postId')
						.where(and(eq('postId', outerRef('id')), eq('score', 3))),
				),
			),
		)
		.dump();
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE users.score = $1 AND users.score = (SELECT posts_subq_0.score FROM posts AS posts_subq_0 WHERE posts_subq_0."authorId" = users.id AND posts_subq_0.score = $2) AND users.id = ANY (SELECT comments_subq_1."postId" FROM comments AS comments_subq_1 WHERE comments_subq_1."postId" = users.id AND comments_subq_1.score = $3)',
	);
	expect(result.params).toEqual([1, 2, 3]);
});

for (const position of ['raw', 'scalar', 'in'] as const) {
	const run = (condition: WhereIntent, model: ModelIR = db.model) => {
		const local = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model }),
		});
		const q = subquery('posts').select('id').where(condition);
		const predicate: WhereIntent =
			position === 'raw'
				? existsSubquery(existenceBody('posts', condition))
				: position === 'in'
					? inSubquery('id', q)
					: {
							kind: 'subquery',
							field: 'id',
							operator: 'eq',
							subquery: q.build().intent,
						};
		return local.select('users').where(predicate).dump();
	};
	it(`${position} undeclared refusal`, () =>
		expect(() => run(exists('typo'))).toThrow(
			"'typo' is not a relation of table 'posts'.",
		));
	it(`${position} recursive refusal`, () =>
		expect(() =>
			run({
				kind: 'exists',
				relation: 'comments',
				recursive: { direction: 'down', through: 'parentId' },
			} as WhereIntent),
		).toThrow('recursive relation predicates are not supported inside WHERE'));
	it(`${position} many-to-many refusal`, () => {
		const relations = new Map(db.model.relations);
		const prior = db.model
			.getRelationsFrom('posts')
			.find((r) => r.name === 'comments')!;
		relations.set('posts.comments', {
			...prior,
			type: 'belongsToMany',
			through: 'post_comments',
			foreignKey: 'postId',
			otherKey: 'commentId',
			sourceKey: 'id',
			targetKey: 'id',
		});
		const model: ModelIR = {
			...db.model,
			getTable: (name) => db.model.getTable(name),
			isAmbiguous: (source, target) => db.model.isAmbiguous(source, target),
			getRelationsTo: (target) =>
				[...relations.values()].filter((r) => r.target === target),
			relations,
			getRelation: (name) => relations.get(name),
			getRelationsFrom: (source) =>
				[...relations.values()].filter((r) => r.source === source),
		};
		expect(() => run(exists('comments'), model)).toThrow(
			/^many-to-many traversal exists\('comments'\) in a [A-Za-z .]+ condition is not supported yet \(#787\)\.$/,
		);
	});
}

for (const kind of ['existsSubquery', 'notExistsSubquery'] as const) {
	const predicate = (body: SubqueryExpression) => ({
		...existsSubquery(body),
		kind,
	});
	it(`FILTER ${kind} body uses model array type`, () => {
		const result = orm
			.select('users')
			.columns([
				fn('count', star())
					.filter(predicate(existenceBody('posts', any('score', []))))
					.as('n'),
			])
			.dump();
		expect(result.sql).toBe(
			`SELECT count(*) FILTER (WHERE ${kind === 'notExistsSubquery' ? 'NOT (' : ''}EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = ANY ($1))${kind === 'notExistsSubquery' ? ')' : ''}) AS n FROM users`,
		);
		expect(result.params).toEqual([[]]);
	});
}
for (const sibling of [false, true]) {
	it(`three nested same-table aliases with sibling ${sibling}`, () => {
		const deepest = subquery('posts')
			.select('id')
			.where(and(eq('score', 3), eq('id', outerRef('id'))));
		const middle = subquery('posts')
			.select('id')
			.where(
				and(
					eq('score', 2),
					eq('id', outerRef('id')),
					inSubquery('id', deepest),
				),
			);
		const nested = inSubquery(
			'id',
			subquery('posts')
				.select('id')
				.where(
					and(
						eq('score', 1),
						eq('id', outerRef('id')),
						inSubquery('id', middle),
					),
				),
		);
		const result = orm
			.select('users')
			.where(
				sibling
					? and(
							inSubquery(
								'id',
								subquery('posts').select('id').where(eq('score', 0)),
							),
							nested,
						)
					: nested,
			)
			.dump();
		const n = sibling ? 1 : 0;
		const offset = sibling ? 1 : 0;
		const a = `posts_subq_${n}`,
			b = `posts_subq_${n + 1}`,
			c = `posts_subq_${n + 2}`;
		expect(result.sql).toBe(
			`SELECT users.* FROM users WHERE ${sibling ? 'users.id = ANY (SELECT posts_subq_0.id FROM posts AS posts_subq_0 WHERE posts_subq_0.score = $1) AND ' : ''}users.id = ANY (SELECT ${a}.id FROM posts AS ${a} WHERE ${a}.score = $${offset + 1} AND ${a}.id = users.id AND ${a}.id = ANY (SELECT ${b}.id FROM posts AS ${b} WHERE ${b}.score = $${offset + 2} AND ${b}.id = ${a}.id AND ${b}.id = ANY (SELECT ${c}.id FROM posts AS ${c} WHERE ${c}.score = $${offset + 3} AND ${c}.id = ${b}.id)))`,
		);
		expect(result.sql).toContain(`posts_subq_${n}.id = users.id`);
		expect(result.sql).toContain(`posts_subq_${n + 1}.id = posts_subq_${n}.id`);
		expect(result.sql).toContain(
			`posts_subq_${n + 2}.id = posts_subq_${n + 1}.id`,
		);
		expect(result.sql.match(/FROM posts AS posts_subq_\d+/g)).toEqual(
			Array.from(
				{ length: sibling ? 4 : 3 },
				(_, i) => `FROM posts AS posts_subq_${i}`,
			),
		);
		expect(result.params).toEqual(sibling ? [0, 1, 2, 3] : [1, 2, 3]);
		expect(result.sql.match(/\$\d+/g)).toEqual(
			result.params.map((_, i) => `$${i + 1}`),
		);
	});
}

it('existsSubquery sibling then nested same table has unique aliases and immediate outerRef', () => {
	const result = orm
		.select('users')
		.where(
			and(
				existsSubquery(existenceBody('posts', eq('score', 0))),
				existsSubquery(
					existenceBody(
						'posts',
						and(
							eq('score', 1),
							eq('id', outerRef('id')),
							existsSubquery(
								existenceBody(
									'posts',
									and(eq('score', 2), eq('id', outerRef('id'))),
								),
							),
						),
					),
				),
			),
		)
		.dump();
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = $1) AND EXISTS (SELECT 1 FROM posts AS posts_sq_1 WHERE posts_sq_1.score = $2 AND posts_sq_1.id = users.id AND EXISTS (SELECT 1 FROM posts AS posts_sq_2 WHERE posts_sq_2.score = $3 AND posts_sq_2.id = posts_sq_1.id))',
	);
	expect(result.params).toEqual([0, 1, 2]);
});

it('canonical subquery body avoids repeated recursive validation', () => {
	let reads = 0;
	const body = exists('comments');
	Object.defineProperty(body, 'recursive', {
		enumerable: true,
		get: () => {
			reads++;
			return undefined;
		},
	});
	const result = orm
		.select('users')
		.where(inSubquery('id', subquery('posts').select('id').where(body)))
		.dump();
	expect(result.params).toEqual([]);
	// The resolver validates once; emission never rereads the authored body.
	expect(reads).toBe(1);
});

it('reads an authored body once however many EXISTS enclose it (#1492)', () => {
	let reads = 0;
	const body = exists('comments');
	Object.defineProperty(body, 'recursive', {
		enumerable: true,
		get: () => {
			reads++;
			return undefined;
		},
	});
	let where: WhereIntent = existsSubquery(existenceBody('posts', body));
	for (let level = 1; level < 25; level++)
		where = existsSubquery(existenceBody('posts', and(eq('id', 1), where)));
	expect(dump(where).params).toEqual(Array(24).fill(1));
	expect(reads).toBe(1);
});

it('compiles 400 nested EXISTS bodies (#1498)', () => {
	// The deepest body compares with 400, the outermost with 1.
	let where: WhereIntent = eq('id', 400);
	// dump() adds the outermost of the 400 bodies.
	for (let level = 399; level > 0; level--)
		where = and(eq('id', level), existsSubquery(existenceBody('posts', where)));
	const result = dump(where);
	const bodies = Array.from({ length: 400 }, (_, level) => {
		const alias = level === 0 ? 'posts_sq' : `posts_sq_${level}`;
		return `EXISTS (SELECT 1 FROM posts AS ${alias} WHERE ${alias}.id = $${level + 1}`;
	});
	expect(result.sql).toBe(
		`SELECT users.* FROM users WHERE ${bodies.join(' AND ')}${')'.repeat(400)}`,
	);
	expect(result.params).toEqual(Array.from({ length: 400 }, (_, i) => i + 1));
});

it('names the modifier or the placement of an IN body before its star (#1497)', () => {
	expect(() =>
		orm
			.select('users')
			.where(
				inSubquery('id', orm.select('posts').columns(['*']).groupBy(['id'])),
			)
			.dump(),
	).toThrow('GROUP BY in an IN subquery body is not supported yet (#1087).');
	expect(() =>
		orm
			.select('posts')
			.include('author', {
				join: 'left',
				where: inSubquery(
					'id',
					subquery('comments')
						.select('*')
						.where(eq('score', outerRef('score'))),
				),
			})
			.dump(),
	).toThrow(
		'a correlated IN subquery body in an include where is not supported yet (#1079).',
	);
	expect(() =>
		orm
			.select('users')
			.where(inSubquery('id', orm.select('posts').columns(['*'])))
			.dump(),
	).toThrow(
		"IN subquery with a '*' field (IN subquery must project exactly one named column) is not supported.",
	);
});

it('qualified outerRef binds nearest enclosing same-table query at depth three', () => {
	const result = dump(
		existsSubquery(
			existenceBody(
				'posts',
				existsSubquery(existenceBody('posts', eq('id', outerRef('posts.id')))),
			),
		),
	);
	expect(result.sql).toBe(
		'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_sq_1 WHERE EXISTS (SELECT 1 FROM posts AS posts_sq_2 WHERE posts_sq_2.id = posts_sq_1.id)))',
	);
	expect(result.params).toEqual([]);
});

for (const table of ['t'.repeat(63)]) {
	it(`generated aliases fit 63 bytes and preserve self correlation: ${table}`, () => {
		const model = schema({
			[table]: { id: { type: 'integer', primaryKey: true } },
		});
		const longOrm = createOrm({
			schema: model,
			adapter: createPgCompileOnlyAdapter({ model: model.model }),
		});
		const prefix = 't'.repeat(60);
		const alias = `${prefix}_sq`;
		const result = longOrm
			.select(table)
			.where(existsSubquery(existenceBody(table, eq('id', outerRef('id')))))
			.dump();
		expect(new TextEncoder().encode(alias).length).toBe(63);
		expect(result.sql).toBe(
			`SELECT ${table}.* FROM ${table} WHERE EXISTS (SELECT 1 FROM ${table} AS ${alias} WHERE ${alias}.id = ${table}.id)`,
		);
		expect(result.params).toEqual([]);
	});
}

it('handler subquery aliases fit 63 bytes across siblings', () => {
	const table = 't'.repeat(63);
	const model = schema({
		[table]: { id: { type: 'integer', primaryKey: true } },
	});
	const longOrm = createOrm({
		schema: model,
		adapter: createPgCompileOnlyAdapter({ model: model.model }),
	});
	const body = subquery(table)
		.select('id')
		.where(eq('id', outerRef('id')));
	const first = `${'t'.repeat(56)}_subq_0`;
	const second = `${'t'.repeat(56)}_subq_1`;
	const result = longOrm
		.select(table)
		.where(and(inSubquery('id', body), inSubquery('id', body)))
		.dump();
	expect(result.sql).toBe(
		`SELECT ${table}.* FROM ${table} WHERE ${table}.id = ANY (SELECT ${first}.id FROM ${table} AS ${first} WHERE ${first}.id = ${table}.id) AND ${table}.id = ANY (SELECT ${second}.id FROM ${table} AS ${second} WHERE ${second}.id = ${table}.id)`,
	);
	expect(result.params).toEqual([]);
});

const company = schema(
	{
		departments: { id: { type: 'integer', primaryKey: true }, title: 'text' },
		employees: {
			id: { type: 'integer', primaryKey: true },
			department_id: 'integer',
			active: 'boolean',
		},
	},
	undefined,
	{ defaultFilters: { employees: eq('active', true) } },
);
const companyOrm = createOrm({
	schema: company,
	adapter: createPgCompileOnlyAdapter({ model: company.model }),
});
const staff = () =>
	subquery('employees').where(eq('department_id', outerRef('departments.id')));
const selectedStaff = () =>
	companyOrm
		.select('employees')
		.where(eq('department_id', outerRef('departments.id')));
const STAFF =
	'SELECT 1 FROM employees AS employees_sq WHERE employees_sq.department_id = departments.id';

it.each([
	[
		'EXISTS',
		companyOrm.select('departments').where(existsSubquery(staff())),
		`SELECT departments.* FROM departments WHERE EXISTS (${STAFF} AND employees_sq.active = $1)`,
		[true],
	],
	[
		'EXISTS, as an orm.select() body',
		companyOrm.select('departments').where(existsSubquery(selectedStaff())),
		`SELECT departments.* FROM departments WHERE EXISTS (${STAFF} AND employees_sq.active = $1)`,
		[true],
	],
	[
		'notExistsSubquery',
		companyOrm.select('departments').where(notExistsSubquery(staff())),
		`SELECT departments.* FROM departments WHERE NOT (EXISTS (${STAFF} AND employees_sq.active = $1))`,
		[true],
	],
	[
		'notExistsSubquery without a condition',
		companyOrm
			.select('departments')
			.where(notExistsSubquery(subquery('employees'))),
		'SELECT departments.* FROM departments WHERE NOT (EXISTS (SELECT 1 FROM employees AS employees_sq WHERE employees_sq.active = $1))',
		[true],
	],
	[
		'EXISTS with two conditions',
		companyOrm
			.select('departments')
			.where(existsSubquery(staff().where(eq('id', 7)))),
		`SELECT departments.* FROM departments WHERE EXISTS (${STAFF} AND employees_sq.id = $1 AND employees_sq.active = $2)`,
		[7, true],
	],
	[
		'EXISTS over a CTE',
		companyOrm
			.withSchema('hr')
			.withCte('recent')
			.as(companyOrm.withSchema('hr').select('employees').columns(['id']))
			.query((cte) =>
				cte
					.select('departments')
					.where(existsSubquery(subquery('recent').where(eq('id', 7)))),
			),
		'WITH recent AS (SELECT employees.id FROM hr.employees WHERE employees.active = $1) SELECT departments.* FROM hr.departments WHERE EXISTS (SELECT 1 FROM recent AS recent_sq WHERE recent_sq.id = $2)',
		[true, 7],
	],
	[
		'a body that drops its default filters',
		companyOrm.select('departments').where(
			existsSubquery(
				companyOrm
					.withoutDefaultFilters()
					.select('departments')
					.where(existsSubquery(subquery('employees'))),
			),
		),
		'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM departments AS departments_sq WHERE EXISTS (SELECT 1 FROM employees AS employees_sq))',
		[],
	],
	[
		'a CASE condition',
		companyOrm
			.select('departments')
			.columns([
				caseWhen(existsSubquery(staff()), literal('yes'))
					.else(literal('no'))
					.as('staffed'),
			]),
		`SELECT CASE WHEN EXISTS (${STAFF} AND employees_sq.active = $1) THEN 'yes' ELSE 'no' END AS staffed FROM departments`,
		[true],
	],
	[
		'a negated EXISTS',
		companyOrm.select('departments').where(not(existsSubquery(staff()))),
		`SELECT departments.* FROM departments WHERE NOT (EXISTS (${STAFF} AND employees_sq.active = $1))`,
		[true],
	],
	[
		'EXISTS without a condition',
		companyOrm
			.select('departments')
			.where(existsSubquery(subquery('employees'))),
		'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_sq WHERE employees_sq.active = $1)',
		[true],
	],
	[
		'a query without default filters',
		companyOrm
			.withoutDefaultFilters()
			.select('departments')
			.where(existsSubquery(staff())),
		`SELECT departments.* FROM departments WHERE EXISTS (${STAFF})`,
		[],
	],
	[
		'EXISTS without a condition or a default filter',
		companyOrm
			.withoutDefaultFilters()
			.select('departments')
			.where(existsSubquery(subquery('employees'))),
		'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_sq)',
		[],
	],
	[
		'an outer query that drops its default filters',
		companyOrm
			.select('departments')
			.withoutDefaultFilters()
			.where(existsSubquery(staff())),
		`SELECT departments.* FROM departments WHERE EXISTS (${STAFF})`,
		[],
	],
	[
		'an outer query that drops its default filters, unlike an orm.select() body',
		companyOrm
			.select('departments')
			.withoutDefaultFilters()
			.where(existsSubquery(selectedStaff())),
		`SELECT departments.* FROM departments WHERE EXISTS (${STAFF} AND employees_sq.active = $1)`,
		[true],
	],
	[
		'a query in another schema',
		companyOrm
			.withSchema('hr')
			.select('departments')
			.where(existsSubquery(staff())),
		'SELECT departments.* FROM hr.departments WHERE EXISTS (SELECT 1 FROM hr.employees AS employees_sq WHERE employees_sq.department_id = departments.id AND employees_sq.active = $1)',
		[true],
	],
	[
		'an UPDATE, which applies no default filter',
		companyOrm
			.update('departments')
			.set({ title: 'x' })
			.where(existsSubquery(staff())),
		`UPDATE departments SET title = $1 WHERE EXISTS (${STAFF})`,
		['x'],
	],
	[
		'a DELETE, which applies no default filter',
		companyOrm.delete('departments').where(existsSubquery(staff())),
		`DELETE FROM departments WHERE EXISTS (${STAFF})`,
		[],
	],
] as const)(
	'compiles a body without a projection in %s (#1734)',
	(_, query, sql, params) => {
		const result = query.dump();
		expect([result.sql, result.params]).toStrictEqual([sql, params]);
	},
);

it('still refuses a projected subquery() body of EXISTS and an unprojected one elsewhere (#1734)', () => {
	for (const body of [
		staff().select('id'),
		staff().select(fn('lower', 'employees.id')),
		staff().count(),
	])
		for (const predicate of [existsSubquery, notExistsSubquery]) {
			const query = companyOrm.select('departments').where(predicate(body));
			expect(() => query.dump()).toThrow(
				'An EXISTS or NOT EXISTS body cannot have an explicit projection.',
			);
		}
	const unprojected =
		'Subquery must have either select() or an aggregate function';
	expect(() => inSubquery('id', staff())).toThrow(unprojected);
	expect(() => eq('id', staff())).toThrow(unprojected);
	expect(() => eq(staff(), 1)).toThrow(unprojected);
	expect(() => existsSubquery(staff().select(''))).toThrow(unprojected);
	expect(() => notExistsSubquery(staff().select(''))).toThrow(unprojected);
	expect(() => staff().build()).toThrow(unprojected);
});
