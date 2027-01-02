import {
	and,
	batchValues,
	caseWhen,
	count,
	createOrm,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	inSubquery,
	literal,
	none,
	notExists,
	op,
	outerRef,
	plan,
	planRecursive,
	rangeOverlaps,
	ref,
	SubqueryExpression,
	schema,
	some,
	subquery,
} from '@dbsp/core';
import { selectIncludeStrategy } from '@dbsp/core/internal';
import type { PlanReport, WhereIntent } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const db = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		profileId: ref('profiles', { as: 'profile' }),
	},
	profiles: { id: { type: 'integer', primaryKey: true } },
	posts: {
		id: { type: 'integer', primaryKey: true },
		userId: ref('users', { inverse: 'posts' }),
	},
	fooSq: { id: { type: 'integer', primaryKey: true } },
	foo: { id: { type: 'integer', primaryKey: true }, foreignId: 'integer' },
});
const adapter = createPgCompileOnlyAdapter({ model: db.model });
const orm = createOrm({ schema: db, adapter });
const prefix =
	'SELECT users.*, profile.id AS "profile.id", profile.id AS __dbsp_presence_profile FROM users LEFT JOIN profiles AS profile ON users."profileId" = profile.id WHERE ';
const child = eq('id', outerRef('profile.id'));
const cases: [string, WhereIntent, string][] = [
	[
		'exists',
		exists('posts', { where: child }),
		'EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1."userId" AND posts_exists_1.id = profile.id)',
	],
	[
		'notExists',
		notExists('posts', { where: child }),
		'NOT (EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1."userId" AND posts_exists_1.id = profile.id))',
	],
	[
		'some',
		some(
			/* Keep the runtime relation path in this test. */ Reflect.get(
				orm.tables.users,
				'posts',
			),
			() => child,
		),
		'EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1."userId" AND posts_exists_1.id = profile.id)',
	],
	[
		'every',
		every(
			/* Keep the runtime relation path in this test. */ Reflect.get(
				orm.tables.users,
				'posts',
			),
			() => child,
		),
		'NOT (EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1."userId" AND (NOT (posts_exists_1.id = profile.id) OR NOT (posts_exists_1.id IS DISTINCT FROM NULL) OR NOT (profile.id IS DISTINCT FROM NULL))))',
	],
	[
		'none',
		none(
			/* Keep the runtime relation path in this test. */ Reflect.get(
				orm.tables.users,
				'posts',
			),
			() => child,
		),
		'NOT (EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1."userId" AND posts_exists_1.id = profile.id))',
	],
	[
		'nested',
		exists('posts', {
			where: existsSubquery(
				new SubqueryExpression({
					type: 'select',
					from: 'foo',
					where: eq('id', outerRef('profile.id')),
				}),
			),
		}),
		'EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1."userId" AND EXISTS (SELECT 1 FROM foo AS foo_sq WHERE foo_sq.id = profile.id))',
	],
];
for (const [name, predicate, sql] of cases)
	it(`root include scope ${name}`, () => {
		expect(
			orm
				.select('users')
				.include('profile', { join: 'left' })
				.where(predicate)
				.dump().sql,
		).toBe(prefix + sql);
	});
// Reached from the body above; beside a path or a column, no query is around.
it('an included relation is not an enclosing query of the root condition', () => {
	for (const left of ['posts.id', 'id'] as const)
		expect(() =>
			orm
				.select('users')
				.include('profile', { join: 'left' })
				.where(eq(left, outerRef('profile.id')))
				.dump(),
		).toThrow(/^outerRef\(\) requires an enclosing query range\.$/);
});
for (const dbCasing of ['snake_case', 'camelCase', 'preserve'] as const)
	it(`physical collision ${dbCasing}`, () => {
		const local = createPgCompileOnlyAdapter({ model: db.model, dbCasing });
		const report = plan(
			{
				type: 'select',
				from: 'fooSq',
				where: existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'foo',
						where: eq('foreignId', outerRef('fooSq.id')),
					}),
				),
			},
			db.model,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);
		const snake = dbCasing === 'snake_case';
		expect(local.compile(report).sql).toBe(
			snake
				? 'SELECT foo_sq.* FROM foo_sq WHERE EXISTS (SELECT 1 FROM foo AS foo_sq_1 WHERE foo_sq_1.foreign_id = foo_sq.id)'
				: 'SELECT "fooSq".* FROM "fooSq" WHERE EXISTS (SELECT 1 FROM foo AS foo_sq_1 WHERE foo_sq_1."foreignId" = "fooSq".id)',
		);
	});
function issued(where: WhereIntent): PlanReport {
	return plan({ type: 'select', from: 'users', where }, db.model);
}
for (const kind of ['futurePolicy', 'futurePolicy\nunsafe'])
	for (const nested of [false, true])
		it(`unknown issued kind ${JSON.stringify(kind)} ${nested}`, () => {
			const unknown = { kind } as unknown as WhereIntent;
			expect(() =>
				adapter.compile(issued(nested ? and(eq('id', 1), unknown) : unknown)),
			).toThrow(
				new Error(`processWhere: unhandled WhereIntent kind '${kind}'`),
			);
		});
it('hostile comparison operator refuses on one line', () => {
	const where = {
		kind: 'comparison',
		field: 'id',
		operator: '=\nunsafe',
		value: 1,
	} as unknown as WhereIntent;
	expect(() => adapter.compile(issued(where))).toThrow(
		new Error("Unsupported comparison operator '=\\nunsafe'"),
	);
});

for (const qualifier of ['users.id', 'peer.id', 'profile.id'])
	it(`root emitted range ${qualifier} beneath a relation and two subqueries`, () => {
		const result = orm
			.select('users')
			.join('profiles', { as: 'peer', on: eq('users.id', 1) })
			.include('profile', { join: 'left' })
			.where(
				exists('posts', {
					where: existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'foo',
							where: existsSubquery(
								new SubqueryExpression({
									type: 'select',
									from: 'profiles',
									where: eq('id', outerRef(qualifier)),
								}),
							),
						}),
					),
				}),
			)
			.dump();
		expect(result.sql).toBe(
			`SELECT users.*, profile.id AS "profile.id", profile.id AS __dbsp_presence_profile FROM users JOIN profiles AS peer ON users.id = $1 LEFT JOIN profiles AS profile ON users."profileId" = profile.id WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_2 WHERE users.id = posts_exists_2."userId" AND EXISTS (SELECT 1 FROM foo AS foo_sq WHERE EXISTS (SELECT 1 FROM profiles AS profiles_sq WHERE profiles_sq.id = ${qualifier})))`,
		);
		expect(result.params).toEqual([1]);
	});

/**
 * #1990: a relation path on the left moves only the left side. The right side
 * is read from the row the condition is written on, and `outerRef()` from the
 * query around that row.
 */
describe('the right side beside a relation path', () => {
	const staff = schema({
		departments: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			open: { type: 'int4range' as const, nullable: true },
		},
		employees: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			nick: 'text',
			low: 'integer',
			department_id: ref('departments', {
				as: 'department',
				inverse: { name: 'staff', many: true },
			}),
			manager_id: ref('employees', {
				nullable: true,
				roles: {
					parent: 'manager',
					children: 'reports',
					ancestors: 'allManagers',
					descendants: 'allReports',
				},
			}),
		},
		badges: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			employee_id: ref('employees', { as: 'owner', inverse: 'badges' }),
		},
	});
	const adapter = createPgCompileOnlyAdapter({ model: staff.model });
	const orm = createOrm({ schema: staff, adapter });
	const { departments, employees } = orm.tables;
	const ofEmployee = (right: string, name = 'name') =>
		`EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.${name} = ${right})`;

	it.each([
		['ref()', ref('name'), 'employees.name'],
		['exprRef()', exprRef('name'), 'employees.name'],
		['a qualified name', exprRef('employees.name'), 'employees.name'],
		['a qualified ref()', ref('employees.name'), 'employees.name'],
		['a typed column', employees.name, 'employees.name'],
		['a function', fn('lower', exprRef('name')), 'lower(employees.name)'],
		[
			'an operator with two columns',
			op('||', exprRef('name'), exprRef('nick')),
			'(employees.name || employees.nick)',
		],
	] as const)('%s is read from the tested row', (_name, right, sql) => {
		const query = (left: 'department.name' | 'nick') =>
			orm.select('employees').columns(['id']).where(eq(left, right)).dump().sql;
		expect(query('department.name')).toBe(
			`SELECT employees.id FROM employees WHERE ${ofEmployee(sql)}`,
		);
		expect(query('nick')).toBe(
			`SELECT employees.id FROM employees WHERE employees.nick = ${sql}`,
		);
	});

	/** Where a condition on an employee is written, and the rows it reads. */
	interface Place {
		readonly sql: (where: WhereIntent) => string;
		readonly around: (condition: string) => string;
		readonly row: string;
		/** The department that a path from that row opens. */
		readonly department?: string;
		/** The row outerRef() reads; absent where no query is around. */
		readonly outer?: string;
	}
	const select = () => orm.select('employees').columns(['id']);
	const staffBody = (where: string) =>
		`SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND ${where})`;
	const notStaffBody = (where: string) =>
		`SELECT departments.id FROM departments WHERE NOT (EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND ${where}))`;
	const inStaff = {
		row: 'employees_exists_0',
		department: 'departments_exists_1',
		outer: 'departments',
	};
	const ofDepartment = (where: WhereIntent) =>
		orm.select('departments').columns(['id']).where(where).dump().sql;
	const places: Record<string, Place> = {
		'the where of a query': {
			sql: (where) => select().where(where).dump().sql,
			around: (c) => `SELECT employees.id FROM employees WHERE ${c}`,
			row: 'employees',
		},
		having: {
			sql: (where) =>
				orm
					.select('employees')
					.columns(['name'])
					.groupBy(['department_id', 'name', 'nick'])
					.having(where)
					.dump().sql,
			around: (c) =>
				`SELECT employees.name FROM employees GROUP BY employees.department_id, employees.name, employees.nick HAVING ${c}`,
			row: 'employees',
		},
		'a selected CASE WHEN': {
			sql: (where) =>
				orm
					.select('employees')
					.columns([
						caseWhen(where, literal('yes')).else(literal('no')).as('same'),
					])
					.dump().sql,
			around: (c) =>
				`SELECT CASE WHEN ${c} THEN 'yes' ELSE 'no' END AS same FROM employees`,
			row: 'employees',
		},
		'a CASE WHEN in a SET': {
			sql: (where) =>
				orm
					.update('employees')
					.set({ nick: caseWhen(where, literal('yes')).else(literal('no')) })
					.where(eq('id', 1))
					.dump().sql,
			around: (c) =>
				`UPDATE employees SET nick = CASE WHEN ${c} THEN 'yes' ELSE 'no' END WHERE employees.id = $1`,
			row: 'employees',
		},
		'an aggregate FILTER': {
			sql: (where) =>
				orm
					.select('employees')
					.columns([count().filter(where).as('n')])
					.dump().sql,
			around: (c) => `SELECT count(*) FILTER (WHERE ${c}) AS n FROM employees`,
			row: 'employees',
		},
		update: {
			sql: (where) =>
				orm.update('employees').set({ nick: 'x' }).where(where).dump().sql,
			around: (c) => `UPDATE employees SET nick = $1 WHERE ${c}`,
			row: 'employees',
		},
		delete: {
			sql: (where) => orm.delete('employees').where(where).dump().sql,
			around: (c) => `DELETE FROM employees WHERE ${c}`,
			row: 'employees',
		},
		'the guard of an upsert': {
			sql: (where) =>
				orm
					.upsert('employees')
					.values({ id: 1, name: 'a' })
					.onConflict(['id'])
					.doUpdate({ nick: 'x' }, where)
					.dump().sql,
			around: (c) =>
				`INSERT INTO employees (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET nick = $3 WHERE ${c}`,
			row: 'employees',
		},
		'the body of exists()': {
			sql: (where) => ofDepartment(exists('staff', { where })),
			around: staffBody,
			...inStaff,
		},
		'the body of some()': {
			sql: (where) => ofDepartment(some(departments.staff, () => where)),
			around: staffBody,
			...inStaff,
		},
		'the body of none()': {
			sql: (where) => ofDepartment(none(departments.staff, () => where)),
			around: (c) => notStaffBody(c),
			...inStaff,
		},
		'the body of every()': {
			sql: (where) => ofDepartment(every(departments.staff, () => where)),
			// A comparison of two columns is not met by a NULL either.
			around: (c) =>
				notStaffBody(
					c.startsWith('EXISTS')
						? `NOT (${c})`
						: `(NOT (${c}) OR NOT (employees_exists_0.nick IS DISTINCT FROM NULL) OR NOT (${c.split(' = ')[1]} IS DISTINCT FROM NULL))`,
				),
			...inStaff,
		},
		'the body of a filter over two relations': {
			sql: (where) =>
				orm
					.select('badges')
					.columns(['id'])
					.where({
						kind: 'relationFilter',
						relation: ['owner', 'manager'],
						mode: 'some',
						where,
					})
					.dump().sql,
			around: (c) =>
				`SELECT badges.id FROM badges WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE badges.employee_id = employees_exists_0.id AND EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.manager_id = employees_exists_1.id AND ${c}))`,
			row: 'employees_exists_1',
			department: 'departments_exists_2',
			outer: 'badges',
		},
		'the body of a subquery': {
			sql: (where) =>
				ofDepartment(existsSubquery(subquery('employees').where(where))),
			around: (c) =>
				`SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_sq WHERE ${c})`,
			row: 'employees_sq',
			outer: 'departments',
		},
		'the ON of a join': {
			sql: (on) => select().join('badges', { as: 'b', on }).dump().sql,
			around: (c) =>
				`SELECT employees.id FROM employees JOIN badges AS b ON ${c}`,
			row: 'employees',
			outer: 'b',
		},
		'the ON of joined values': {
			sql: (on) =>
				select()
					.join(batchValues([['a']], ['name'], ['text'], { alias: 'v' }), {
						on,
					})
					.dump().sql,
			around: (c) =>
				`SELECT employees.id FROM employees JOIN (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS name) AS v ON ${c}`,
			row: 'employees',
			outer: 'v',
		},
		'the base of a recursive query': {
			sql: (where) =>
				orm
					.recursive('tree', {
						base: select().where(where),
						step: select().join('tree', {
							on: eq('manager_id', outerRef('id')),
						}),
					})
					.dump().sql,
			around: (c) =>
				`WITH RECURSIVE tree AS (SELECT employees.id FROM employees WHERE ${c} UNION ALL SELECT employees.id FROM employees JOIN tree AS tree ON employees.manager_id = tree.id) SELECT tree.* FROM tree`,
			row: 'employees',
		},
		'the step of a recursive query': {
			sql: (where) =>
				orm
					.recursive('tree', {
						base: select().where(eq('id', 1)),
						step: select()
							.join('tree', { on: eq('manager_id', outerRef('id')) })
							.where(where),
					})
					.dump().sql,
			around: (c) =>
				`WITH RECURSIVE tree AS (SELECT employees.id FROM employees WHERE employees.id = $1 UNION ALL SELECT employees.id FROM employees JOIN tree AS tree ON employees.manager_id = tree.id WHERE ${c}) SELECT tree.* FROM tree`,
			row: 'employees',
			department: 'departments_exists_1',
		},
		'the start of a traversal': {
			sql: (where) =>
				adapter.compileRecursive(
					planRecursive(
						{
							type: 'recursive',
							cteName: 'tree',
							start: {
								from: 'employees',
								nodeIdExpr: { kind: 'column', name: 'id' },
								where,
							},
							traversal: {
								kind: 'adjacency',
								nodeTable: 'employees',
								nodeId: 'id',
								parentId: 'manager_id',
								direction: 'descendants',
							},
							maxDepth: 2,
						},
						staff.model,
					),
					staff.model,
				).sql,
			around: (c) =>
				`WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM employees AS __n WHERE ${c} UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree JOIN employees AS __n ON __n.manager_id = tree.id WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree`,
			row: '__n',
		},
	};
	describe.each(Object.entries(places))('%s', (_name, place) => {
		const { row, outer, department = 'departments_exists_0' } = place;
		const beside = {
			nick: (right: string) => `${row}.nick = ${right}`,
			'department.name': (right: string) =>
				`EXISTS (SELECT 1 FROM departments AS ${department} WHERE ${row}.department_id = ${department}.id AND ${department}.name = ${right})`,
		};
		it.each(['nick', 'department.name'] as const)('beside %s', (left) => {
			for (const right of [ref('name'), exprRef('name')])
				expect(place.sql(eq(left, right))).toBe(
					place.around(beside[left](`${row}.name`)),
				);
			const outside = () => place.sql(eq(left, outerRef('name')));
			if (outer)
				expect(outside()).toBe(place.around(beside[left](`${outer}.name`)));
			else
				expect(outside).toThrow(
					/^outerRef\(\) requires an enclosing query range\.$/,
				);
		});
	});

	const badge = 'badges_exists_0.name';
	const ownerIs = (right: string) =>
		`EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.employee_id AND EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE badges_exists_0.employee_id = employees_exists_1.id AND employees_exists_1.name = ${right}))`;
	const cases: [string, () => { dump(): { sql: string } }, string][] = [
		[
			'a joined row, by its name',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('manager')
					.where(eq('department.name', exprRef('manager.name'))),
			'SELECT employees.id FROM employees JOIN employees AS manager ON employees.manager_id = manager.id WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees.department_id = departments_exists_1.id AND departments_exists_1.name = manager.name)',
		],
		[
			'a joined row, by its name in ref()',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('manager')
					.where(eq('department.name', ref('manager.name'))),
			'SELECT employees.id FROM employees JOIN employees AS manager ON employees.manager_id = manager.id WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees.department_id = departments_exists_1.id AND departments_exists_1.name = manager.name)',
		],
		[
			'the same beside a column',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('manager')
					.where(eq('nick', exprRef('manager.name'))),
			'SELECT employees.id FROM employees JOIN employees AS manager ON employees.manager_id = manager.id WHERE employees.nick = manager.name',
		],
		[
			'ref() to a column that only the tested row has',
			() => select().where(eq('department.name', ref('nick'))),
			`SELECT employees.id FROM employees WHERE ${ofEmployee('employees.nick')}`,
		],
		[
			'exprRef() to a column that only the tested row has',
			() => select().where(eq('department.name', exprRef('nick'))),
			`SELECT employees.id FROM employees WHERE ${ofEmployee('employees.nick')}`,
		],
		[
			'outerRef() to a joined row of the enclosing query',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('manager')
					.where(
						exists('badges', {
							where: eq('owner.name', outerRef('manager.name')),
						}),
					),
			'SELECT employees.id FROM employees JOIN employees AS manager ON employees.manager_id = manager.id WHERE EXISTS (SELECT 1 FROM badges AS badges_exists_1 WHERE employees.id = badges_exists_1.employee_id AND EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE badges_exists_1.employee_id = employees_exists_2.id AND employees_exists_2.name = manager.name))',
		],
		[
			'the body of a relation condition',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.where(exists('badges', { where: eq('owner.name', ref('name')) })),
			`SELECT employees.id FROM employees WHERE ${ownerIs(badge)}`,
		],
		[
			'outerRef() in the body of a relation condition',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.where(
						exists('badges', { where: eq('owner.name', outerRef('name')) }),
					),
			`SELECT employees.id FROM employees WHERE ${ownerIs('employees.name')}`,
		],
		[
			'outerRef() beside a path of two relations',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.where(
						exists('badges', {
							where: eq('owner.department.name', outerRef('name')),
						}),
					),
			'SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.employee_id AND EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE badges_exists_0.employee_id = employees_exists_1.id AND EXISTS (SELECT 1 FROM departments AS departments_exists_2 WHERE employees_exists_1.department_id = departments_exists_2.id AND departments_exists_2.name = employees.name)))',
		],
		[
			'outerRef() in the body of a filter over two relations',
			() =>
				orm
					.select('badges')
					.columns(['id'])
					.where({
						kind: 'relationFilter',
						relation: ['owner', 'department'],
						mode: 'some',
						where: eq('name', outerRef('name')),
					}),
			'SELECT badges.id FROM badges WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE badges.employee_id = employees_exists_0.id AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = badges.name))',
		],
		[
			'the body of a subquery',
			() =>
				orm
					.select('departments')
					.columns(['id'])
					.where(
						existsSubquery(
							subquery('badges').where(eq('owner.name', outerRef('name'))),
						),
					),
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM badges AS badges_sq WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE badges_sq.employee_id = employees_exists_0.id AND employees_exists_0.name = departments.name))',
		],
		[
			'the subquery of an IN',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.where(
						inSubquery(
							'department.name',
							subquery('badges')
								.select('name')
								.where(eq('employee_id', outerRef('id'))),
						),
					),
			'SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.name = ANY (SELECT badges_subq_1.name FROM badges AS badges_subq_1 WHERE badges_subq_1.employee_id = employees.id))',
		],
		[
			'the subquery of an IN beside a column',
			() =>
				select().where(
					inSubquery(
						'nick',
						subquery('badges')
							.select('name')
							.where(eq('employee_id', outerRef('id'))),
					),
				),
			'SELECT employees.id FROM employees WHERE employees.nick = ANY (SELECT badges_subq_0.name FROM badges AS badges_subq_0 WHERE badges_subq_0.employee_id = employees.id)',
		],
		[
			'a typed path in the subquery of an IN: another related row than the left one',
			() =>
				orm
					.select('departments')
					.columns(['id'])
					.where(
						inSubquery(
							'staff.name',
							subquery('badges')
								.select('name')
								.where(eq(departments.staff.nick, 'x')),
						),
					),
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND employees_exists_0.name = ANY (SELECT badges_subq_1.name FROM badges AS badges_subq_1 WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE departments.id = employees_exists_2.department_id AND employees_exists_2.nick = $1)))',
		],
		[
			'a typed path in a CASE: another related row than the left one',
			() =>
				orm
					.select('departments')
					.columns(['id'])
					.where(
						eq(
							'staff.name',
							caseWhen(eq(departments.staff.nick, 'x'), literal('a')).else(
								literal('b'),
							),
						),
					),
			"SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND employees_exists_0.name = CASE WHEN EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE departments.id = employees_exists_1.department_id AND employees_exists_1.nick = $1) THEN 'a' ELSE 'b' END)",
		],
		[
			'a typed path in a CASE, where its relation is joined',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('department')
					.where(
						eq(
							'manager.name',
							caseWhen(eq(employees.department.name, 'x'), literal('a')).else(
								literal('b'),
							),
						),
					),
			"SELECT employees.id FROM employees JOIN departments AS department ON employees.department_id = department.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees.manager_id = employees_exists_1.id AND employees_exists_1.name = CASE WHEN department.name = $1 THEN 'a' ELSE 'b' END)",
		],
		[
			'a typed path in a subquery opens its relation, joined or not',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('department')
					.where(
						inSubquery(
							'manager.name',
							subquery('badges')
								.select('name')
								.where(eq(employees.department.name, 'x')),
						),
					),
			'SELECT employees.id FROM employees JOIN departments AS department ON employees.department_id = department.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees.manager_id = employees_exists_1.id AND employees_exists_1.name = ANY (SELECT badges_subq_2.name FROM badges AS badges_subq_2 WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_3 WHERE employees.department_id = departments_exists_3.id AND departments_exists_3.name = $1)))',
		],
		[
			'outerRef() to a joined row in the subquery of an IN',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('department')
					.where(
						inSubquery(
							'manager.name',
							subquery('badges')
								.select('name')
								.where(eq('name', outerRef('department.name'))),
						),
					),
			'SELECT employees.id FROM employees JOIN departments AS department ON employees.department_id = department.id WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees.manager_id = employees_exists_1.id AND employees_exists_1.name = ANY (SELECT badges_subq_2.name FROM badges AS badges_subq_2 WHERE badges_subq_2.name = department.name))',
		],
		[
			'a scalar subquery',
			() =>
				select().where(
					eq(
						'department.name',
						subquery('badges')
							.select('name')
							.where(eq('employee_id', outerRef('id'))),
					),
				),
			'SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.name = (SELECT badges.name FROM badges WHERE badges.employee_id = employees.id))',
		],
		[
			'the bounds of a range',
			() =>
				select().where(
					rangeOverlaps('department.open', {
						lower: ref('low'),
						upper: ref('id'),
					}),
				),
			"SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.open && int4range(employees.low, employees.id, '[)'))",
		],
		[
			'the bounds of a range beside a column',
			() =>
				orm
					.select('departments')
					.columns(['id'])
					.where(rangeOverlaps('open', { lower: ref('id'), upper: ref('id') })),
			"SELECT departments.id FROM departments WHERE departments.open && int4range(departments.id, departments.id, '[)')",
		],
		[
			'a typed path from a row around the body',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.where(
						exists('badges', {
							where: eq(employees.department.name, ref('name')),
						}),
					),
			'SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.employee_id AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees.department_id = departments_exists_1.id AND departments_exists_1.name = badges_exists_0.name))',
		],
		[
			'a callback column in a deeper body',
			() =>
				orm
					.select('departments')
					.columns(['id'])
					.where(
						some(departments.staff, (e) =>
							exists('badges', { where: eq(e.name, ref('name')) }),
						),
					),
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM badges AS badges_exists_1 WHERE employees_exists_0.id = badges_exists_1.employee_id AND employees_exists_0.name = badges_exists_1.name))',
		],
	];
	it.each(cases)('%s', (_name, query, sql) => {
		expect(query().dump().sql).toBe(sql);
	});

	it('reads the alias of an aggregate beside a path as beside a column', () => {
		const groups = (left: 'department_id' | 'department.id') =>
			orm
				.select('employees')
				.columns(['department_id'])
				.groupBy(['department_id'])
				.count('id', 'total')
				.having(eq(left, exprRef('total')))
				.dump().sql;
		const having = (condition: string) =>
			`SELECT employees.department_id, count(employees.id) AS total FROM employees GROUP BY employees.department_id HAVING ${condition}`;
		expect(groups('department_id')).toBe(
			having('employees.department_id = count(employees.id)'),
		);
		expect(groups('department.id')).toBe(
			having(ofEmployee('count(employees.id)', 'id')),
		);
	});

	// PostgreSQL refuses count(*) in the EXISTS; the text stays the aggregate's own.
	it('writes the alias of count(*) beside a path as it is', () => {
		expect(
			orm
				.select('employees')
				.columns(['department_id'])
				.groupBy(['department_id'])
				.count('*', 'total')
				.having(eq('department.id', exprRef('total')))
				.dump().sql,
		).toBe(
			`SELECT employees.department_id, count(*) AS total FROM employees GROUP BY employees.department_id HAVING ${ofEmployee('count(*)', 'id')}`,
		);
	});

	it('refuses outerRef() to a relation of the path, by its name', () => {
		expect(() =>
			select()
				.where(
					exists('badges', { where: eq('owner.name', outerRef('owner.name')) }),
				)
				.dump(),
		).toThrow(
			/^outerRef qualifier 'owner' is not visible in an enclosing query\.$/,
		);
	});

	it('refuses outerRef() to the row of the body, by its name', () => {
		for (const left of ['name', 'owner.name'])
			expect(() =>
				select()
					.where(exists('badges', { where: eq(left, outerRef('badges.name')) }))
					.dump(),
			).toThrow(
				/^outerRef qualifier 'badges' is not visible in an enclosing query\.$/,
			);
	});

	it.each([
		['exprRef()', exprRef('manager.name')],
		['ref()', ref('manager.name')],
	] as const)('refuses %s where it would open a relation', (_name, right) => {
		for (const left of ['name', 'department.name'] as const)
			expect(() => select().where(eq(left, right)).dump()).toThrow(
				/^WHERE qualifier 'manager' is not visible in this query\.$/,
			);
	});

	it('refuses a typed column of the table around a body', () => {
		for (const left of ['name', 'owner.name'])
			expect(() =>
				select()
					.where(exists('badges', { where: eq(left, employees.name) }))
					.dump(),
			).toThrow(/^WHERE qualifier 'employees' is not visible in this query\.$/);
	});

	it('runs a recursive role once per starting row when the right side reads it', () => {
		const forms = (right: Parameters<typeof eq>[1]) =>
			orm
				.select('employees')
				.where(eq('allManagers.name', right))
				.plan()
				.decisions.filter((d) => d.type === 'filter-strategy')
				.map((d) => d.choice);
		expect(forms('ada')).toEqual(['recursive-set']);
		for (const right of [ref('name'), exprRef('name')]) {
			expect(forms(right)).toEqual(['recursive-per-row']);
			expect(select().where(eq('allManagers.name', right)).dump().sql).toBe(
				'SELECT employees.id FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.manager_id, employees.id, false UNION SELECT employees_exists_0.manager_id, employees_exists_0.id, employees_exists_0.name = employees.name FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			);
		}
		expect(() => forms(outerRef('name'))).toThrow(
			/^outerRef\(\) requires an enclosing query range\.$/,
		);
	});
});
