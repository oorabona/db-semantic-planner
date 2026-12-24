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
	gt,
	inSubquery,
	literal,
	none,
	notExists,
	op,
	outerRef,
	POSTGRESQL_CAPABILITIES,
	plan,
	rangeOverlaps,
	ref,
	SubqueryExpression,
	schema,
	some,
	subquery,
} from '@dbsp/core';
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
	for (const left of ['posts.id', 'id'])
		expect(() =>
			orm
				.select('users')
				.include('profile', { join: 'left' })
				.where(eq(left, outerRef('profile.id')))
				.dump(),
		).toThrow('outerRef() requires an enclosing query range.');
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
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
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
	const orm = createOrm({
		schema: staff,
		adapter: createPgCompileOnlyAdapter({ model: staff.model }),
	});
	const { departments, employees } = orm.tables;
	const ofEmployee = (right: string, name = 'name') =>
		`EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.${name} = ${right})`;
	const byName = (right: Parameters<typeof eq>[1]) =>
		eq('department.name', right);
	const noOuter = 'outerRef() requires an enclosing query range.';

	it.each([
		['ref()', ref('name'), 'employees.name'],
		['exprRef()', exprRef('name'), 'employees.name'],
		['a qualified name', exprRef('employees.name'), 'employees.name'],
		['a typed column', employees.name, 'employees.name'],
		['a function', fn('lower', exprRef('name')), 'lower(employees.name)'],
		[
			'an operator with two columns',
			op('||', exprRef('name'), exprRef('nick')),
			'(employees.name || employees.nick)',
		],
	] as const)('%s is read from the tested row', (_name, right, sql) => {
		const query = (left: string) =>
			orm.select('employees').columns(['id']).where(eq(left, right)).dump().sql;
		expect(query('department.name')).toBe(
			`SELECT employees.id FROM employees WHERE ${ofEmployee(sql)}`,
		);
		expect(query('nick')).toBe(
			`SELECT employees.id FROM employees WHERE employees.nick = ${sql}`,
		);
	});

	const badge = 'badges_exists_0.name';
	const ownerIs = (right: string) =>
		`EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.employee_id AND EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE badges_exists_0.employee_id = employees_exists_1.id AND employees_exists_1.name = ${right}))`;
	const cases: [string, () => { dump(): { sql: string } }, string][] = [
		[
			'having',
			() =>
				orm
					.select('employees')
					.columns(['name'])
					.groupBy(['department_id', 'name'])
					.having(byName(ref('name'))),
			`SELECT employees.name FROM employees GROUP BY employees.department_id, employees.name HAVING ${ofEmployee('employees.name')}`,
		],
		[
			'an aggregate FILTER',
			() =>
				orm.select('employees').columns([
					count()
						.filter(byName(ref('name')))
						.as('n'),
				]),
			`SELECT count(*) FILTER (WHERE ${ofEmployee('employees.name')}) AS n FROM employees`,
		],
		[
			'CASE WHEN in a SET',
			() =>
				orm
					.update('employees')
					.set({
						nick: caseWhen(byName(ref('name')), literal('yes')).else(
							literal('no'),
						),
					})
					.where(eq('id', 1)),
			`UPDATE employees SET nick = CASE WHEN ${ofEmployee('employees.name')} THEN 'yes' ELSE 'no' END WHERE employees.id = $1`,
		],
		[
			'update',
			() =>
				orm
					.update('employees')
					.set({ nick: 'x' })
					.where(byName(ref('name'))),
			`UPDATE employees SET nick = $1 WHERE ${ofEmployee('employees.name')}`,
		],
		[
			'delete',
			() => orm.delete('employees').where(byName(ref('name'))),
			`DELETE FROM employees WHERE ${ofEmployee('employees.name')}`,
		],
		[
			'the guard of an upsert',
			() =>
				orm
					.upsert('employees')
					.values({ id: 1, name: 'a' })
					.onConflict(['id'])
					.doUpdate({ nick: 'x' }, byName(ref('name'))),
			`INSERT INTO employees (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET nick = $3 WHERE ${ofEmployee('employees.name')}`,
		],
		[
			'the ON of a join',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('badges', { as: 'b', on: byName(ref('name')) }),
			`SELECT employees.id FROM employees JOIN badges AS b ON ${ofEmployee('employees.name')}`,
		],
		[
			'outerRef() in the ON of a join: the joined row',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('badges', { as: 'b', on: byName(outerRef('name')) }),
			`SELECT employees.id FROM employees JOIN badges AS b ON ${ofEmployee('b.name')}`,
		],
		[
			'outerRef() in the ON of joined values: the row of values',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join(batchValues([['a']], ['name'], ['text'], { alias: 'v' }), {
						on: byName(outerRef('name')),
					}),
			`SELECT employees.id FROM employees JOIN (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS name) AS v ON ${ofEmployee('v.name')}`,
		],
		[
			'a joined row, by its name',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.join('manager')
					.where(byName(exprRef('manager.name'))),
			'SELECT employees.id FROM employees JOIN employees AS manager ON employees.manager_id = manager.id WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees.department_id = departments_exists_1.id AND departments_exists_1.name = manager.name)',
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
			'a bound of a range',
			() =>
				orm
					.select('employees')
					.columns(['id'])
					.where(
						rangeOverlaps('department.open', { lower: ref('low'), upper: 9 }),
					),
			"SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.open && int4range(employees.low, $1, '[)'))",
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

	it('refuses outerRef() where no query is around, as beside a column', () => {
		for (const left of ['name', 'department.name'])
			for (const query of [
				() =>
					orm
						.select('employees')
						.where(eq(left, outerRef('nick')))
						.dump(),
				() =>
					orm
						.update('employees')
						.set({ nick: 'x' })
						.where(eq(left, outerRef('nick')))
						.dump(),
				() =>
					orm
						.delete('employees')
						.where(eq(left, outerRef('nick')))
						.dump(),
			])
				expect(query).toThrow(noOuter);
	});

	it('refuses the name of an aggregate, which the EXISTS of the path cannot hold', () => {
		const groups = () =>
			orm
				.select('employees')
				.columns(['department_id'])
				.groupBy(['department_id'])
				.count({ as: 'total' });
		for (const right of [
			exprRef('total'),
			caseWhen(gt('total', 1), literal(1)).else(literal(2)),
		])
			expect(() => groups().having(eq('department.id', right)).dump()).toThrow(
				"HAVING alias 'total' names an aggregate; it cannot be compared with the relation path 'department.id'.",
			);
		expect(
			groups()
				.having(
					and(eq('department.id', 1), gt('department_id', exprRef('total'))),
				)
				.dump().sql,
		).toBe(
			'SELECT employees.department_id, count(*) AS total FROM employees GROUP BY employees.department_id HAVING EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.id = $1) AND employees.department_id > count(*)',
		);
	});

	it('refuses a name on the right that would open a relation', () => {
		for (const left of ['name', 'department.name'])
			expect(() =>
				orm
					.select('employees')
					.where(eq(left, exprRef('manager.name')))
					.dump(),
			).toThrow("WHERE qualifier 'manager' is not visible in this query.");
	});

	it('runs a recursive role once per starting row when the right side reads it', () => {
		const forms = (right: Parameters<typeof eq>[1]) =>
			orm
				.select('employees')
				.where(eq('allManagers.name', right))
				.plan()
				.decisions.filter((d) => d.type === 'filter-strategy')
				.map((d) => d.choice);
		expect(forms('ada')).toContain('recursive-set');
		expect(forms(ref('name'))).toContain('recursive-per-row');
	});
});
