import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	createOrm,
	eq,
	exists,
	manyToMany,
	nqlRaw,
	ref,
	schema,
} from '@dbsp/core';
import pg from 'pg';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	blogExtendedModel,
	closeTestDb,
	createBlogExtendedSchema,
	createSchema,
	dropBlogExtendedSchema,
	dropSchema,
	getTestAdapter,
	getTestPool,
	seedBlogExtendedData,
} from './testkit/index.js';

afterAll(closeTestDb);

describe('NQL binding many-to-many columns E2E', () => {
	const SCHEMA = 'nql_binding_m2m_e2e';

	beforeAll(async () => {
		await dropBlogExtendedSchema(SCHEMA);
		await createBlogExtendedSchema(SCHEMA);
		await seedBlogExtendedData(SCHEMA);
	});

	afterAll(async () => {
		await dropBlogExtendedSchema(SCHEMA);
	});

	it('executes binding-final many-to-many relation columns through the junction table', async () => {
		const postTagsRelation = blogExtendedModel
			.getRelationsFrom('posts')
			.find(
				(relation) =>
					relation.type === 'belongsToMany' && relation.target === 'tags',
			);
		const tagPostsRelation = blogExtendedModel
			.getRelationsFrom('tags')
			.find(
				(relation) =>
					relation.type === 'belongsToMany' && relation.target === 'posts',
			);
		expect(postTagsRelation?.name).toBe('tags');
		expect(tagPostsRelation?.name).toBe('posts');
		expect(blogExtendedModel.getRelationsTo('tags')).toContainEqual(
			postTagsRelation,
		);
		expect(blogExtendedModel.getRelationsTo('posts')).toContainEqual(
			tagPostsRelation,
		);
		expect(blogExtendedModel.isAmbiguous('posts', 'tags')).toEqual({
			ambiguous: false,
			options: ['tags'],
		});
		expect(blogExtendedModel.isAmbiguous('tags', 'posts')).toEqual({
			ambiguous: false,
			options: ['posts'],
		});

		const adapter = await getTestAdapter();
		const orm = createOrm({ model: blogExtendedModel, adapter }).withSchema(
			SCHEMA,
		);
		const query = orm.nql<{ id: number; tagNames: string[] }>`posts
			| where id = ANY(${[1, 8]})
			| select id
			| bind bp
bp
			| select id, tags.name as tagNames
			| order by id`;
		const reverseDump = orm.nql<{ id: number; postTitles: string[] }>`tags
			| where id = ${1}
			| select id
			| bind bt
bt
			| select id, posts.title as postTitles`.dump();
		const dump = query.dump();
		const rows = await query.all();

		expect(dump.sql).toMatch(/^WITH bp AS \(/);
		expect(dump.sql).toMatch(
			new RegExp(
				`FROM "?${SCHEMA}"?\\."?tags"? AS rc_\\d+ JOIN "?${SCHEMA}"?\\."?post_tags"? AS rc_\\d+`,
				'i',
			),
		);
		expect(dump.sql).toMatch(/ON rc_\d+\.id = rc_\d+\.tag_id/i);
		expect(dump.sql).toMatch(/WHERE rc_\d+\.post_id = bp\.id/i);
		expect(reverseDump.sql).toMatch(
			new RegExp(
				`FROM "?${SCHEMA}"?\\."?posts"? AS rc_\\d+ JOIN "?${SCHEMA}"?\\."?post_tags"? AS rc_\\d+`,
				'i',
			),
		);
		expect(reverseDump.sql).toMatch(/ON rc_\d+\.id = rc_\d+\.post_id/i);
		expect(reverseDump.sql).toMatch(/WHERE rc_\d+\.tag_id = bt\.id/i);
		expect(rows).toEqual([
			{ id: 1, tagNames: ['Beginner', 'Tutorial', 'TypeScript'] },
			{ id: 8, tagNames: [] },
		]);
	});
});

describe('a relation read from a query, beside another schema', () => {
	const OWN = 'nql_binding_own_e2e';
	const OTHER = 'nql_binding_other_e2e';
	const id = { type: 'integer', primaryKey: true } as const;
	const db = schema(
		{
			skillKinds: { id, fullName: 'text' },
			staffMembers: {
				id,
				fullName: 'text',
				bossId: ref('staffMembers', {
					nullable: true,
					roles: { parent: 'boss', children: 'team' },
				}),
			},
			staffSkills: {
				memberId: ref('staffMembers', { inverse: 'links' }),
				skillId: ref('skillKinds', { inverse: 'holders' }),
			},
			newNotes: { id, fullName: 'json' },
		},
		undefined,
		{
			relations: {
				staffMembers: {
					skills: manyToMany('skillKinds', {
						through: 'staffSkills',
						sourceForeignKey: ['memberId'],
						targetForeignKey: ['skillId'],
						inverse: 'experts',
					}),
				},
			},
		},
	);
	let pool: pg.Pool;

	beforeAll(async () => {
		// An unqualified table name reads the other schema.
		pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			options: `-c search_path=${OTHER}`,
		});
		const admin = await getTestPool();
		for (const [name, tag, skill] of [
			[OWN, 'own', 1],
			[OTHER, 'other', 2],
		] as const) {
			await dropSchema(name);
			await createSchema(name);
			await admin.query(`
				CREATE TABLE ${name}.skill_kinds (id integer PRIMARY KEY, full_name text);
				CREATE TABLE ${name}.staff_members (id integer PRIMARY KEY, full_name text, boss_id integer);
				CREATE TABLE ${name}.staff_skills (member_id integer, skill_id integer);
				CREATE TABLE ${name}.new_notes (id integer PRIMARY KEY, full_name json);
				INSERT INTO ${name}.skill_kinds VALUES (1, '${tag} skill 1'), (2, '${tag} skill 2'), (3, '${tag} skill 3');
				INSERT INTO ${name}.staff_members VALUES (1, '${tag} 1', NULL), (2, '${tag} 2', 1), (3, '${tag} 3', 2);
				INSERT INTO ${name}.staff_skills VALUES (1, ${skill}), (1, 3);
				CREATE TABLE ${name}."skillKinds" AS SELECT id, full_name AS "fullName" FROM ${name}.skill_kinds;
				CREATE TABLE ${name}."staffMembers" AS SELECT id, full_name AS "fullName", boss_id AS "bossId" FROM ${name}.staff_members;
				CREATE TABLE ${name}."staffSkills" AS SELECT member_id AS "memberId", skill_id AS "skillId" FROM ${name}.staff_skills;
				CREATE TABLE ${name}."newNotes" (id integer PRIMARY KEY, "fullName" json);
			`);
		}
	});

	afterAll(async () => {
		await pool.end();
		await dropSchema(OWN);
		await dropSchema(OTHER);
	});

	const rows = (
		text: string,
		dbCasing: 'snake_case' | 'preserve',
		scoped = true,
	) => {
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { dbCasing }),
		});
		return (scoped ? orm.withSchema(OWN) : orm).nql`${nqlRaw(text)}`.all();
	};

	// The rows under a free name, and the table whose name the query cannot have.
	describe.each(['snake_case', 'preserve'] as const)('%s', (dbCasing) => {
		it.each<
			[string, string, string, (name: string) => string, readonly unknown[]]
		>([
			[
				'walks the hierarchy of its own schema',
				'staffMembers',
				'staff_members',
				(
					n,
				) => `staffMembers | where id < 3 | select id, fullName, bossId | bind ${n}
${n} | select id, descendant.fullName as below | order by id`,
				[
					{ id: 1, below: ['own 2', 'own 3'] },
					{ id: 2, below: ['own 3'] },
				],
			],
			[
				'reads the junction rows of its own schema',
				'staffSkills',
				'staff_skills',
				(n) => `staffSkills | select memberId, skillId | bind ${n}
staffMembers | where id = 1 | select id | bind m
m | select id, skills.fullName as names`,
				[{ id: 1, names: ['own skill 1', 'own skill 3'] }],
			],
			[
				'reads the query by its name only',
				'staffMembers',
				'staff_members',
				(n) => `staffMembers | where id = 2 | select id, fullName | bind ${n}
${n} | select id, fullName`,
				[{ id: 2, fullName: 'own 2' }],
			],
			[
				'writes the values of its own schema',
				'staffMembers',
				'staff_members',
				(
					n,
				) => `staffMembers | where id < 3 | select id, fullName, bossId | bind ${n}
${n} | where id = 1 | select id, descendant.fullName as fullName | bind w
insert into newNotes from w | select id, fullName`,
				[{ id: 1, fullName: ['own 2', 'own 3'] }],
			],
		])('%s', async (_, declared, stored, program, expected) => {
			for (const scoped of [true, false]) {
				await expect(rows(program(declared), dbCasing, scoped)).rejects.toThrow(
					`A query cannot be named '${declared}': it is the name of table '${declared}' of the schema.`,
				);
				if (dbCasing === 'snake_case')
					await expect(rows(program(stored), dbCasing, scoped)).rejects.toThrow(
						`A query cannot be named '${stored}': it is the name of table '${declared}' in the database.`,
					);
			}
			await expect(rows(program('picked'), dbCasing)).resolves.toEqual(
				expected,
			);
		});
	});
});

describe('a query has a name that no table has', () => {
	const SCHEMA = 'nql_query_names_e2e';
	const id = { type: 'integer', primaryKey: true } as const;
	const text = { type: 'text', nullable: true } as const;
	const number = { type: 'integer', nullable: true } as const;
	const db = schema({
		departments: { id, name: text },
		employees: {
			id,
			name: text,
			departmentId: ref('departments', { as: 'department', inverse: 'staff' }),
			bossId: ref('employees', {
				nullable: true,
				roles: { parent: 'boss', children: 'reports' },
			}),
		},
		orgUnits: { id, name: text },
		staffMembers: {
			id,
			name: text,
			unitId: ref('orgUnits', { as: 'unit', inverse: 'staff' }),
			bossId: ref('staffMembers', {
				nullable: true,
				roles: { parent: 'boss', children: 'reports' },
			}),
		},
		staffCopies: { id, name: text, unitId: number, bossId: number },
		archive: { id, name: text },
	});
	let pool: pg.Pool;

	beforeAll(async () => {
		pool = await getTestPool();
	});
	beforeEach(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		const people = `VALUES (1, 'a', 1, NULL), (2, 'b', 2, 1), (3, 'c', 1, 2)`;
		await pool.query(`SET search_path = ${SCHEMA};
			CREATE TABLE departments (id integer PRIMARY KEY, name text);
			CREATE TABLE employees (id integer PRIMARY KEY, name text, department_id integer, boss_id integer);
			CREATE TABLE org_units (id integer PRIMARY KEY, name text);
			CREATE TABLE staff_members (id integer PRIMARY KEY, name text, unit_id integer, boss_id integer);
			CREATE TABLE staff_copies (id integer PRIMARY KEY, name text, unit_id integer, boss_id integer);
			CREATE TABLE archive (id integer PRIMARY KEY, name text);
			INSERT INTO departments VALUES (1, 'Sales'), (2, 'HR');
			INSERT INTO org_units VALUES (1, 'Sales'), (2, 'HR'), (3, 'Empty');
			INSERT INTO employees ${people};
			INSERT INTO staff_members ${people};
			RESET search_path`);
	});
	afterAll(async () => {
		await dropSchema(SCHEMA);
	});

	const orm = () =>
		createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { dbCasing: 'snake_case' }),
		}).withSchema(SCHEMA);
	const run = (program: string) => orm().nql`${nqlRaw(program)}`.all();
	const taken = (name: string, table = name) =>
		`A query cannot be named '${name}': it is the name of table '${table}' ${name === table ? 'of the schema' : 'in the database'}. Give the query another name.`;

	// The rows under a free name, and the table whose name the query cannot have.
	it.each<
		[string, string, string, (name: string) => string, readonly unknown[]]
	>([
		[
			'#2012: a relation after a write reads the table',
			'employees',
			'employees',
			(n) => `employees | select id, departmentId | bind ${n}
update employees set departmentId = 2 where id = 1 | select id | bind changed
departments | where some(staff, id = 1) | select id`,
			[{ id: 2 }],
		],
		[
			'#2068: a relation beside returned rows reads the table',
			'employees',
			'employees',
			(
				n,
			) => `update employees set name = 'z' where id = 1 | select id, name, departmentId | bind ${n}
departments | where some(staff, id = 2) or id in (${n} | select departmentId) | select id | order by id`,
			[{ id: 1 }, { id: 2 }],
		],
		[
			'#2068: a relation after returned rows reads the table',
			'employees',
			'employees',
			(
				n,
			) => `update employees set name = 'z' where id = 1 | select id, name, departmentId | bind ${n}
departments | where some(staff, id = 2) | select id`,
			[{ id: 2 }],
		],
		[
			'#2068: an insert with a relation in its condition reads the table',
			'employees',
			'employees',
			(
				n,
			) => `update employees set name = 'z' where id = 1 | select id, name, departmentId | bind ${n}
insert into archive from departments where some(staff, id = 2) | select id`,
			[{ id: 2 }],
		],
		[
			'#2068: an insert from a relation reads the table',
			'employees',
			'employees',
			(
				n,
			) => `update employees set name = 'z' where id = 1 | select id, name, departmentId | bind ${n}
departments | where some(staff, id = 2) | select id | bind source
insert into archive from source | select id`,
			[{ id: 2 }],
		],
		[
			'#2201: a hierarchy read from a query reads the table',
			'employees',
			'employees',
			(n) => `employees | where id < 3 | select id, name, bossId | bind ${n}
${n} | select id, descendant.name as below | order by id`,
			[
				{ id: 1, below: ['b', 'c'] },
				{ id: 2, below: ['c'] },
			],
		],
		[
			'#2201: a hierarchy reads the table, whatever the casing',
			'staffMembers',
			'staff_members',
			(n) => `staffMembers | where id < 3 | select id, name, bossId | bind ${n}
${n} | select id, descendant.name as below | order by id`,
			[
				{ id: 1, below: ['b', 'c'] },
				{ id: 2, below: ['c'] },
			],
		],
		[
			'#2301: a last label does not repeat the page',
			'employees',
			'employees',
			(n) => `employees | select id | bind unused
employees | select id | order by id | limit 2 | offset 1 | bind ${n}`,
			[{ id: 2 }, { id: 3 }],
		],
		[
			'#2316: a declared relation reads its own table',
			'departments',
			'departments',
			(n) => `departments | where id = 2 | select id, name | bind ${n}
employees | where id = 1 | select id, departmentId | bind picked
picked | select id, department.name`,
			[{ id: 1, 'department.name': 'Sales' }],
		],
		[
			'#2316: a declared relation beside a with query reads its own table',
			'departments',
			'departments',
			(n) =>
				`with ${n} as (departments | where id = 2 | select id, name) employees | where id = 1 | select id, department.name`,
			[{ id: 1, department: { name: 'Sales' } }],
		],
		[
			'a with query after a write',
			'staffMembers',
			'staff_members',
			(
				n,
			) => `update staffMembers set name = 'z' where id = 1 | select id | bind w
with ${n} as (staffMembers | where id = 2 | select id) ${n} | select id`,
			[{ id: 2 }],
		],
		[
			'the label of a write that nothing reads',
			'staffMembers',
			'staff_members',
			(
				n,
			) => `update staffMembers set name = 'z' where id = 1 | select id | bind ${n}
orgUnits | where id = 1 | select id`,
			[{ id: 1 }],
		],
		[
			'a relation quantifier reads the table',
			'staffMembers',
			'staff_members',
			(n) => `staffMembers | where id = 2 | select id, unitId | bind ${n}
orgUnits | where some(staff, id > 0) or id in (${n} | where id = 99 | select unitId) | select id | order by id`,
			[{ id: 1 }, { id: 2 }],
		],
		[
			'an include reads the table',
			'staffMembers',
			'staff_members',
			(n) => `staffMembers | where id = 2 | select id, unitId | bind ${n}
orgUnits | select id, staff.id | order by id`,
			[
				{ id: 1, staff: [{ id: 1 }, { id: 3 }] },
				{ id: 2, staff: [{ id: 2 }] },
				{ id: 3, staff: [] },
			],
		],
		[
			'a with query leaves the table alone',
			'staffMembers',
			'staff_members',
			(n) =>
				`with ${n} as (staffMembers | where id = 2 | select id, unitId) orgUnits | where some(staff, id > 0) | select id | order by id`,
			[{ id: 1 }, { id: 2 }],
		],
		[
			'an insert from the query inserts its rows',
			'staffMembers',
			'staff_members',
			(
				n,
			) => `staffMembers | where id = 2 | select id, name, unitId, bossId | bind ${n}
insert into staffCopies from ${n} | select id`,
			[{ id: 2 }],
		],
	])('%s', async (_, declared, stored, program, rows) => {
		for (const [name, message] of [
			[declared, taken(declared)],
			[stored, taken(stored, declared)],
		] as const) {
			const sent = vi.spyOn(pool, 'query');
			const connected = vi.spyOn(pool, 'connect');
			try {
				await expect(run(program(name))).rejects.toThrow(message);
				expect(sent).not.toHaveBeenCalled();
				expect(connected).not.toHaveBeenCalled();
			} finally {
				sent.mockRestore();
				connected.mockRestore();
			}
		}
		expect(await run(program('picked_rows'))).toEqual(rows);
		if (program('').includes('into archive'))
			expect(
				(await pool.query(`SELECT id FROM ${SCHEMA}.archive`)).rows,
			).toEqual(rows);
	});

	it('refuses the stored name in the fluent queries, and reads the table under another (#1013)', async () => {
		const db = orm();
		for (const [name, message] of [
			['staffMembers', taken('staffMembers')],
			['staff_members', taken('staff_members', 'staffMembers')],
		] as const) {
			expect(() =>
				db
					.recursive(name, {
						base: db.select('staffMembers').columns(['id']),
						step: db.select(name as never),
					})
					.dump(),
			).toThrow(message);
			expect(() =>
				db
					.withCte(name)
					.as(db.select('staffMembers').columns(['id']))
					.query((cte) => cte.select(name))
					.dump(),
			).toThrow(message);
		}
		expect(
			await db
				.withCte('picked')
				.as(db.select('staffMembers').columns(['id']).where(eq('id', 2)))
				.query((cte) =>
					cte
						.select('orgUnits')
						.columns(['id'])
						.where(exists('staff'))
						.orderBy('id'),
				)
				.all(),
		).toEqual([{ id: 1 }, { id: 2 }]);
	});
});
