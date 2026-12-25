import { randomUUID } from 'node:crypto';
import {
	caseWhen,
	count,
	createOrm,
	eq,
	exists,
	existsSubquery,
	literal,
	not,
	notExists,
	type OrmInstance,
	outerRef,
	ref,
	schema,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, getTestAdapter, getTestPool } from './testkit/index.js';

const SCHEMA = `relation_names_${randomUUID().replaceAll('-', '')}`;
const id = { type: 'integer', primaryKey: true } as const;
const db = schema({
	departments: { id, name: 'text' },
	employees: {
		id,
		name: 'text',
		department_id: ref('departments', { as: 'department', inverse: 'staff' }),
		boss_id: ref('employees', {
			nullable: true,
			roles: {
				parent: 'boss',
				children: 'reports',
				ancestors: 'allBosses',
				descendants: 'allReports',
			},
		}),
	},
	projects: {
		id,
		owner_id: ref('employees', { as: 'owner', inverse: 'owned' }),
		reviewer_id: ref('employees', { as: 'reviewer', inverse: 'reviewed' }),
		sponsor_id: ref('employees', { as: 'sponsor', inverse: 'sponsored' }),
	},
	tasks: { id, project_id: ref('projects', { as: 'project' }) },
});
const inner = { join: 'inner' } as const;
const left = { join: 'left' } as const;

/** Untyped: refused names and roles have no static type. */
let orm: any;

describe('a relation name reads the rows of its own foreign key', () => {
	beforeAll(async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE SCHEMA "${SCHEMA}";
			SET search_path = "${SCHEMA}";
			CREATE TABLE departments (id int PRIMARY KEY, name text);
			CREATE TABLE employees (
				id int PRIMARY KEY, name text,
				department_id int REFERENCES departments,
				boss_id int REFERENCES employees
			);
			CREATE TABLE projects (
				id int PRIMARY KEY,
				owner_id int REFERENCES employees,
				reviewer_id int REFERENCES employees,
				sponsor_id int REFERENCES employees
			);
			CREATE TABLE tasks (id int PRIMARY KEY, project_id int REFERENCES projects);
			INSERT INTO departments VALUES (1, 'Sales'), (2, 'Legal');
			INSERT INTO employees VALUES (1, 'Ann', 1, NULL), (2, 'Bob', 2, 1), (3, 'Cid', 2, 2);
			INSERT INTO projects VALUES (1, 1, 2, 3), (2, 2, 1, 3);
			INSERT INTO tasks VALUES (10, 1), (20, 2);
			CREATE TABLE people (id int PRIMARY KEY, home_id int, work_id int);
			CREATE TABLE jobs (id int PRIMARY KEY, person_id int, note text);
			INSERT INTO people VALUES (1, 1, 2), (2, 2, 1);
			RESET search_path;
		`);
		const adapter = await getTestAdapter();
		orm = (createOrm({ schema: db, adapter }) as OrmInstance).withSchema(
			SCHEMA,
		);
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
	});

	it.each([
		['owner', { id: 1, name: 'Ann', department_id: 1, boss_id: null }],
		['reviewer', { id: 2, name: 'Bob', department_id: 2, boss_id: 1 }],
	])('through `via` and a hint: %s', async (relation, employee) => {
		const project = () =>
			orm.select('projects').columns(['id']).where(eq('id', 1));
		const expected = [{ id: 1, [relation]: employee }];
		expect(
			await project().include('employees', { via: relation }).all(),
		).toEqual(expected);
		expect(
			await project()
				.withRelationHint('employees', relation)
				.include('employees')
				.all(),
		).toEqual(expected);
		// `via` goes before a hint for the same name, and needs no written name.
		for (const written of ['employees', ''])
			expect(
				await project()
					.withRelationHint('employees', 'sponsor')
					.include(written, { via: relation })
					.all(),
			).toEqual(expected);
	});

	it('keeps two recursive includes of one relation apart', async () => {
		const down = {
			via: 'allReports',
			recursive: true,
			direction: 'descendants',
			omitSelf: true,
		};
		const bob = { id: 2, name: 'Bob', department_id: 2, boss_id: 1 };
		const cid = { id: 3, name: 'Cid', department_id: 2, boss_id: 2 };
		expect(
			await orm
				.select('employees')
				.columns(['id'])
				.where(eq('id', 1))
				.include('tree', down)
				.include('list', { ...down, maxDepth: 1 })
				.all(),
		).toEqual([
			{
				id: 1,
				tree: [{ ...bob, tree: [{ ...cid, tree: [] }] }],
				list: [{ ...bob, list: [] }],
			},
		]);
	});

	it('keeps the keys of a nested include', async () => {
		const [task] = await orm
			.select('tasks')
			.where(eq('id', 10))
			.include('project.owner.department')
			.all();
		expect(task).toEqual({
			id: 10,
			project_id: 1,
			project: {
				id: 1,
				owner_id: 1,
				reviewer_id: 2,
				sponsor_id: 3,
				owner: {
					id: 1,
					name: 'Ann',
					department_id: 1,
					boss_id: null,
					department: { id: 1, name: 'Sales' },
				},
			},
		});
	});

	it('walks a hierarchy under its custom role name', async () => {
		const walk = (relation: string, options: object) =>
			orm
				.select('employees')
				.columns(['id'])
				.where(eq('id', 1))
				.include(relation, {
					recursive: true,
					direction: 'descendants',
					omitSelf: true,
					...options,
				})
				.all();
		const bob = { id: 2, name: 'Bob', department_id: 2, boss_id: 1 };
		const cid = { id: 3, name: 'Cid', department_id: 2, boss_id: 2 };
		expect(await walk('allReports', {})).toEqual([
			{
				id: 1,
				allReports: [{ ...bob, allReports: [{ ...cid, allReports: [] }] }],
			},
		]);
		await expect(walk('descendants', {})).rejects.toThrow(
			"include('descendants'): 'descendants' is not a relation of table 'employees'.",
		);
	});

	it.each([
		['owner', 10],
		['reviewer', 20],
	])(
		'starts a predicate include from the one that declares it: %s',
		async (relation, task) => {
			const tasks = (
				include: Record<string, typeof inner>,
				quantifier: typeof exists | typeof notExists = exists,
			) =>
				orm
					.select('tasks')
					.columns(['id'])
					.where(
						quantifier('project', {
							include,
							where: eq('department.name', 'Sales'),
						}),
					)
					.all();
			const declared = { [relation]: inner, department: inner };
			expect(await tasks(declared)).toEqual([{ id: task }]);
			expect(await tasks(declared, notExists)).toEqual([{ id: 30 - task }]);
			await expect(
				tasks({ owner: inner, reviewer: inner, department: inner }),
			).rejects.toThrow(
				"'department' is a relation of 'owner' and of 'reviewer'",
			);
		},
	);

	it("starts a later key from the predicate's own table", async () => {
		for (const [quantifier, task] of [
			[exists, 10],
			[notExists, 20],
		] as const)
			expect(
				await orm
					.select('tasks')
					.columns(['id'])
					.where(
						quantifier('project', {
							include: { owner: inner, reviewer: inner },
							where: eq('reviewer.name', 'Bob'),
						}),
					)
					.all(),
			).toEqual([{ id: task }]);
	});

	it('filters by the one branch a typed path matches, and refuses two', async () => {
		const read = (...branches: string[]) =>
			branches
				.reduce(
					(query, relation) =>
						query.include(relation, {
							...left,
							include: [{ relation: 'department', ...left }],
						}),
					orm.select('projects').columns(['id']),
				)
				.include('sponsor', {
					...left,
					where: eq(orm.tables.employees.department.name, 'Sales'),
				})
				.all();
		expect(await read('owner')).toMatchObject([{ id: 1 }]);
		expect(await read('reviewer')).toMatchObject([{ id: 2 }]);
		await expect(read('owner', 'reviewer')).rejects.toThrow(
			new Error(
				"WHERE qualifier 'department' is joined by several includes. Write the path of one: 'owner.department', 'reviewer.department'. Their aliases are 'department', 'department_1'.",
			),
		);
	});

	it('filters by the branch on its own path, whatever the other one holds', async () => {
		const department = { relation: 'department', ...left };
		const ann = { id: 1, name: 'Ann', department_id: 1, boss_id: null };
		const bob = { id: 2, name: 'Bob', department_id: 2, boss_id: 1 };
		const sales = { id: 1, name: 'Sales' };
		const legal = { id: 2, name: 'Legal' };
		expect(
			await orm
				.select('projects')
				.columns(['id'])
				.include('owner', { ...left, include: [department] })
				.include('reviewer', {
					...left,
					include: [
						{
							...department,
							where: eq(orm.tables.employees.department.name, 'Sales'),
						},
					],
				})
				.all(),
		).toEqual([
			{
				id: 2,
				owner: { ...bob, department: legal },
				reviewer: { ...ann, department: sales },
			},
		]);
	});

	// Its table `employees` has the name of the relation that owns the project.
	it('filters by the relation of a typed ref, whatever else joins its table', async () => {
		const typed: any = createOrm({
			schema: schema({
				employees: { id, name: 'text' },
				projects: {
					id,
					owner_id: ref('employees', { as: 'employees', inverse: 'owned' }),
					reviewer_id: ref('employees', { as: 'reviewer', inverse: 'seen' }),
				},
			}),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const byAnn = eq(typed.tables.projects.employees.name, 'Ann');
		// Ann owns project 1 and reviews project 2.
		for (const join of [{}, { as: 'employees' }]) {
			const read = () => typed.select('projects').join('reviewer', join);
			expect(await read().columns(['id']).where(byAnn).all()).toEqual([
				{ id: 1 },
			]);
			expect(
				await read()
					.columns(['id'])
					.count('id', 'n')
					.groupBy(['id'])
					.having(byAnn)
					.all(),
			).toEqual([{ id: 1, n: 1n }]);
			expect(
				await read()
					.columns([
						'id',
						caseWhen(byAnn, literal('yes')).else(literal('no')).as('own'),
					])
					.orderBy('id')
					.all(),
			).toEqual([
				{ id: 1, own: 'yes' },
				{ id: 2, own: 'no' },
			]);
			expect(
				await read()
					.columns(['id', count('id').filter(byAnn).as('n')])
					.groupBy(['id'])
					.orderBy('id')
					.all(),
			).toEqual([
				{ id: 1, n: 1n },
				{ id: 2, n: 0n },
			]);
		}
	});

	it('sends no write whose condition names no relation', async () => {
		await expect(
			orm
				.update('tasks')
				.set({ project_id: 2 })
				.where(exists('projects'))
				.execute(),
		).rejects.toThrow(
			"exists('projects'): 'projects' is not a relation of table 'tasks'.",
		);
		expect(await orm.select('tasks').orderBy('id').all()).toEqual([
			{ id: 10, project_id: 1 },
			{ id: 20, project_id: 2 },
		]);
	});

	// The `department` of the body is its workplace. The enclosing schema calls
	// the home `department`, or declares no such relation.
	describe.each([['home_id'], [undefined]])(
		'an existsSubquery() body from another schema, `department` on %s outside',
		(outerKey) => {
			const over = async (key?: string): Promise<any> => {
				const department = (column: string) =>
					column === key ? ref('departments', { as: 'department' }) : 'integer';
				const tables = {
					departments: { id, name: 'text' },
					people: {
						id,
						home_id: department('home_id'),
						work_id: department('work_id'),
					},
					jobs: {
						id,
						note: 'text',
						person_id: ref('people', { as: 'person' }),
					},
				} as any;
				return (
					createOrm({
						schema: schema(tables),
						adapter: await getTestAdapter(),
					}) as any
				).withSchema(SCHEMA);
			};

			it.each([
				['the body', false, 20, 10],
				['its negation', true, 10, 20],
			])(
				'reads and writes the same row: %s',
				async (_name, negated, hit, other) => {
					const outer = await over(outerKey);
					const body = existsSubquery(
						(await over('work_id'))
							.select('jobs')
							.where(eq('id', outerRef('id')))
							.where(
								exists('person', {
									include: { department: inner },
									where: eq('department.name', 'Sales'),
								}),
							),
					);
					const condition = negated ? not(body) : body;
					const jobs = () =>
						outer.select('jobs').columns(['id', 'note']).orderBy('id');
					const pool = await getTestPool();
					await pool.query(
						`TRUNCATE "${SCHEMA}".jobs; INSERT INTO "${SCHEMA}".jobs VALUES (10, 1, ''), (20, 2, '')`,
					);

					expect(await jobs().where(condition).all()).toEqual([
						{ id: hit, note: '' },
					]);
					await outer
						.update('jobs')
						.set({ note: 'x' })
						.where(condition)
						.execute();
					expect(await jobs().where(eq('note', 'x')).all()).toEqual([
						{ id: hit, note: 'x' },
					]);
					await outer.delete('jobs').where(condition).execute();
					expect(await jobs().all()).toEqual([{ id: other, note: '' }]);
				},
			);
		},
	);
});
