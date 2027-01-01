import { createOrm, type ModelIR, nqlRaw, ref, schema } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	categoriesModel,
	closeTestDb,
	createCategoriesSchema,
	createSchema,
	dropCategoriesSchema,
	dropSchema,
	execInSchema,
	getTestAdapter,
	seedCategoriesData,
} from './testkit/index.js';

afterAll(closeTestDb);

describe('NQL binding recursive relation columns E2E', () => {
	const SCHEMA = 'nql_binding_recursive_e2e';

	beforeAll(async () => {
		await dropCategoriesSchema(SCHEMA);
		await createCategoriesSchema(SCHEMA);
		await seedCategoriesData(SCHEMA);
	});

	afterAll(async () => {
		await dropCategoriesSchema(SCHEMA);
	});

	it('executes ascendant and descendant scalar columns from a binding', async () => {
		const recursiveRelations = categoriesModel
			.getRelationsFrom('categories')
			.filter((relation) => relation.recursive !== undefined)
			.map((relation) => ({
				name: relation.name,
				direction: relation.recursive?.direction,
			}));
		expect(recursiveRelations).toEqual(
			expect.arrayContaining([
				{ name: 'ascendant', direction: 'up' },
				{ name: 'descendant', direction: 'down' },
			]),
		);

		const adapter = await getTestAdapter();
		const orm = createOrm({ model: categoriesModel, adapter }).withSchema(
			SCHEMA,
		);

		const leafAncestors = orm.nql<{
			id: number;
			ancestorNames: string[];
		}>`categories
			| where id = ${4}
			| select id, parentId
			| bind c
c
			| select id, ascendant.name as ancestorNames`;
		const rootDescendants = orm.nql<{
			id: number;
			descendantNames: string[];
		}>`categories
			| where id = ${1}
			| select id, parentId
			| bind c
c
			| select id, descendant.name as descendantNames`;

		const leafDump = leafAncestors.dump();
		const rootDump = rootDescendants.dump();
		const leafRows = await leafAncestors.all();
		const rootRows = await rootDescendants.all();

		expect(leafDump.sql).toMatch(/WITH RECURSIVE __rc_\d+ AS/i);
		expect(rootDump.sql).toMatch(/WITH RECURSIVE __rc_\d+ AS/i);
		expect(leafDump.sql).toMatch(
			/json_agg\(__rc_\d+\.name ORDER BY __rc_\d+\.__depth\)/i,
		);
		expect(rootDump.sql).toMatch(
			/json_agg\(__rc_\d+\.name ORDER BY __rc_\d+\.__depth\)/i,
		);

		expect(leafRows).toEqual([
			{ id: 4, ancestorNames: ['Laptops', 'Hardware', 'Root'] },
		]);
		expect(rootRows).toEqual([
			{ id: 1, descendantNames: ['Hardware', 'Laptops', 'Ultrabooks'] },
		]);
	});

	it('reads a depth of 1.0 as one level and refuses 1.9', async () => {
		const orm = createOrm({
			model: categoriesModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const one = orm.nql`categories | where id = 1 | select id, parentId | bind c
c | select id, descendant[1.0].id as below`;
		expect(await one.all()).toEqual([{ id: 1, below: [2] }]);
		expect(one.dump().sql).toMatch(/__rc_0\.__depth < 1 AND/);

		expect(() =>
			orm.nql`categories | select id, parentId | bind c
c | select id, descendant[1.9].id as below`.dump(),
		).toThrow(
			/a depth must be a whole number from 0 to 9007199254740991, got 1\.9/,
		);
	});

	it('gives each column its own depth', async () => {
		const orm = createOrm({
			model: categoriesModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		expect(
			await orm.nql`categories | where id = 1 | select id, parentId | bind c
c | select descendant[1].id as near, descendant[2].id as far, descendant.id as whole`.all(),
		).toEqual([{ near: [2], far: [2, 3], whole: [2, 3, 4] }]);
		expect(
			await orm.nql`categories | select id, parentId | bind c
c | where id = 4 | select ascendant[1].name as near, ascendant[2].id as far`.all(),
		).toEqual([{ near: ['Laptops'], far: [3, 2] }]);
	});

	const bound =
		'categories | where id = 1 | select id, parentId | bind c\nc | ';
	const one = 'descendant[1].name';
	const two = 'descendant[2].name';
	it.each([
		['both names left out', `${one}, ${two}`, 'descendant.name', one, two],
		['the other order', `${two}, ${one}`, 'descendant.name', two, one],
		['one alias for both', `${one} as x, ${two} as x`, 'x', one, two],
		[
			'no depth on one',
			`descendant.name, ${two}`,
			'descendant.name',
			'descendant[10].name',
			two,
		],
		[
			'a depth above the default',
			'descendant.name, descendant[20].name',
			'descendant.name',
			'descendant[10].name',
			'descendant[20].name',
		],
		[
			'the ascendants',
			'ascendant[1].name, ascendant[2].name',
			'ascendant.name',
			'ascendant[1].name',
			'ascendant[2].name',
		],
		[
			'two fields at one depth',
			`${one} as x, descendant[1].id as x`,
			'x',
			one,
			'descendant[1].id',
		],
		[
			'two directions at one depth',
			`ascendant[1].name as x, ${one} as x`,
			'x',
			'ascendant[1].name',
			one,
		],
		[
			'a second binding',
			`${one}, ${two} | bind d\nd | select *`,
			'descendant.name',
			one,
			two,
		],
		[
			'the left of a union',
			`${one}, ${two} | union (c | select id, parentId)`,
			'descendant.name',
			one,
			two,
		],
		[
			'the right of a union',
			`${one} as a, ${two} as b | union (c | select ${one}, ${two})`,
			'descendant.name',
			one,
			two,
		],
	])(
		'refuses two hierarchy columns under one name: %s',
		async (_, columns, key, first, second) => {
			const orm = createOrm({
				model: categoriesModel,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			expect(() =>
				orm.nql`${nqlRaw(`${bound}select ${columns}`)}`.dump(),
			).toThrow(
				new Error(
					`Include payload '$' has conflicting public key '${key}' (${first} and ${second}).`,
				),
			);
		},
	);

	it('refuses two depths under one name in a with clause that reads the binding', async () => {
		const orm = createOrm({
			model: categoriesModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		expect(() =>
			orm.nql`categories | where id = 1 | select id, parentId | bind c
with d as (c | select descendant[1].name, descendant[2].name) d | select *`.dump(),
		).toThrow(
			new Error(
				"Include payload '$' has conflicting public key 'descendant.name' (descendant[1].name and descendant[2].name).",
			),
		);
	});

	it('reads two depths of one field under two names, and one depth written twice once', async () => {
		const orm = createOrm({
			model: categoriesModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		expect(
			await orm.nql`${nqlRaw(`${bound}select descendant[1].name as one, descendant[2].name as two`)}`.all(),
		).toEqual([{ one: ['Hardware'], two: ['Hardware', 'Laptops'] }]);
		expect(
			await orm.nql`${nqlRaw(`${bound}select descendant[2].name, descendant[2].name`)}`.all(),
		).toEqual([{ 'descendant.name': ['Hardware', 'Laptops'] }]);
		expect(
			await orm.nql`${nqlRaw(`${bound}select descendant.name, descendant[10].name`)}`.all(),
		).toEqual([{ 'descendant.name': ['Hardware', 'Laptops', 'Ultrabooks'] }]);
	});

	it('terminates recursive binding columns on cyclic adjacency data', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: categoriesModel, adapter }).withSchema(
			SCHEMA,
		);

		const rows = await orm.nql<{
			id: number;
			descendantNames: string[];
		}>`categories
			| where id = ${10}
			| select id, parentId
			| bind c
c
			| select id, descendant.name as descendantNames`.all();

		expect(rows).toEqual([
			{ id: 10, descendantNames: ['Cycle B', 'Cycle C', 'Cycle A'] },
		]);
		expect(new Set(rows[0]?.descendantNames).size).toBe(
			rows[0]?.descendantNames.length,
		);
	});

	it('merges the rows whose related values are equal under distinct (#2117)', async () => {
		const orm = createOrm({
			model: categoriesModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const rows = await orm.nql<{ below: string[] }>`categories
			| where id = ${2} or id = ${4} or id = ${11} or parentId = ${3}
			| select id, parentId
			| bind c
c
			| select distinct descendant.name as below`.all();
		expect(rows.map(({ below }) => below).sort()).toEqual([
			[],
			['Cycle C', 'Cycle A', 'Cycle B'],
			['Laptops', 'Ultrabooks'],
		]);
	});
});

/**
 * The rows, the same for every case:
 *
 *   manager_id:  1 <- 2 <- 4     mentor_id:  1 <- 3 <- 5
 *   lead_code:   10 (row 1) <- row 5
 */
describe('NQL binding over a table with several hierarchies', () => {
	const SCHEMA = 'nql_binding_hierarchies_e2e';
	const id = { type: 'integer', primaryKey: true } as const;
	const roles = (name: string) => ({
		parent: name,
		children: `${name}s`,
		ancestors: `${name}_ancestors`,
		descendants: `${name}_descendants`,
	});
	const manager_id = ref('employees', {
		nullable: true,
		roles: roles('manager'),
	});
	const mentor_id = ref('employees', {
		nullable: true,
		roles: roles('mentor'),
	});
	const lead_code = ref('employees', {
		references: ['code'],
		nullable: true,
		roles: roles('lead'),
	});
	const code = { type: 'integer', unique: true } as const;
	const managerFirst = schema({ employees: { id, manager_id, mentor_id } });
	const mentorFirst = schema({ employees: { id, mentor_id, manager_id } });
	const threeHierarchies = schema({
		employees: { id, code, manager_id, mentor_id, lead_code },
	});
	const managerOnly = schema({ employees: { id, manager_id } });
	const leadOnly = schema({ employees: { id, code, lead_code } });

	const read = async (
		db: { readonly model: ModelIR },
		columns: string,
		query: string,
	) =>
		createOrm({ model: db.model, adapter: await getTestAdapter() })
			.withSchema(SCHEMA)
			.nql([
				`employees | select ${columns} | bind e\ne | ${query}`,
			] as unknown as TemplateStringsArray)
			.all();

	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		await execInSchema(
			SCHEMA,
			`CREATE TABLE employees (
				id integer PRIMARY KEY,
				code integer UNIQUE,
				manager_id integer REFERENCES employees,
				mentor_id integer REFERENCES employees,
				lead_code integer REFERENCES employees (code)
			)`,
		);
		await execInSchema(
			SCHEMA,
			`INSERT INTO employees VALUES
				(1, 10, NULL, NULL, NULL),
				(2, 20, 1, NULL, NULL),
				(3, 30, NULL, 1, NULL),
				(4, 40, 2, NULL, NULL),
				(5, 50, NULL, 3, 10)`,
		);
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
	});

	it.each([
		['manager_id first', managerFirst],
		['mentor_id first', mentorFirst],
	])('follows the hierarchy that a role names, with %s', async (_, db) => {
		const columns = 'id, manager_id, mentor_id';
		expect(
			await read(
				db,
				columns,
				'where id = 1 | select manager_descendants.id, mentor_descendants.id',
			),
		).toEqual([
			{ 'manager_descendants.id': [2, 4], 'mentor_descendants.id': [3, 5] },
		]);
		expect(
			await read(
				db,
				columns,
				'where id in (4, 5) | select id, manager_ancestors.id as managers, mentor_ancestors.id as mentors | order by id',
			),
		).toEqual([
			{ id: 4, managers: [2, 1], mentors: [] },
			{ id: 5, managers: [], mentors: [3, 1] },
		]);
	});

	it('stops at the depth written after the name of a role', async () => {
		expect(
			await read(
				managerFirst,
				'id, manager_id, mentor_id',
				'where id = 1 | select mentor_descendants[1].id as below',
			),
		).toEqual([{ below: [3] }]);
		await expect(
			read(
				managerFirst,
				'id, manager_id, mentor_id',
				'select mentor_descendants[101].id',
			),
		).rejects.toThrow(
			'Invalid depth hint [101]: must be an integer between 1 and 100.',
		);
	});

	it.each([
		['descendant', managerFirst, "'manager_descendants', 'mentor_descendants'"],
		['ascendant', mentorFirst, "'mentor_ancestors', 'manager_ancestors'"],
		[
			'descendant',
			threeHierarchies,
			"'manager_descendants', 'mentor_descendants', 'lead_descendants'",
		],
		[
			'ascendant',
			threeHierarchies,
			"'manager_ancestors', 'mentor_ancestors', 'lead_ancestors'",
		],
	])(
		'refuses %s, which may mean several hierarchies',
		async (word, db, names) => {
			for (const columns of [
				'id, manager_id, mentor_id',
				'id, manager_id',
				'manager_id',
				'id',
				'*',
			]) {
				for (const column of ['.id', '.*', '[1].id']) {
					await expect(
						read(db, columns, `select ${word}${column}`),
					).rejects.toMatchObject({
						message: expect.stringMatching(
							new RegExp(
								`'${word}' may mean several roles of table 'employees'\\. Read a column of one of them by its name: ${names}\\.$`,
							),
						),
					});
				}
			}
		},
	);

	it.each([
		['ascendant', "'manager_ancestors', 'mentor_ancestors'"],
		['descendant', "'manager_descendants', 'mentor_descendants'"],
		['Descendant', "'manager_descendants', 'mentor_descendants'"],
	])(
		'selects no other relation for %s, which is refused',
		async (word, names) => {
			const team = schema({
				units: { id },
				teams: { id, unit_id: ref('units', { as: 'unit', nullable: true }) },
				employees: {
					id,
					manager_id,
					mentor_id,
					lead_code: ref('teams', { as: word, nullable: true }),
				},
			});
			for (const columns of ['id, lead_code', 'lead_code']) {
				for (const column of ['id', '*', 'unit.*']) {
					await expect(
						read(team, columns, `select ${word}.${column}`),
					).rejects.toMatchObject({
						message: expect.stringMatching(
							new RegExp(
								`'${word}' may mean several roles of table 'employees'\\. Read a column of one of them by its name: ${names}\\.$`,
							),
						),
					});
				}
			}
		},
	);

	it('refuses descendant where the binding selects the key of one hierarchy', async () => {
		await expect(
			read(threeHierarchies, 'code', 'select descendant.id'),
		).rejects.toThrow(
			"'descendant' may mean several roles of table 'employees'. Read a column of one of them by its name: 'manager_descendants', 'mentor_descendants', 'lead_descendants'.",
		);
	});

	it('reads one role to a depth of its own in each column', async () => {
		expect(
			await read(
				managerFirst,
				'id, manager_id, mentor_id',
				'where id = 1 | select mentor_descendants[1].id as near, mentor_descendants.id as far',
			),
		).toEqual([{ near: [3], far: [3, 5] }]);
	});

	it('reads a role whose name another table gives to a parent', async () => {
		const db = schema({
			employees: { id, manager_id, mentor_id },
			teams: {
				id,
				parent_id: ref('teams', {
					nullable: true,
					roles: {
						parent: 'mentor_descendants',
						children: 'mentor_ancestors',
					},
				}),
			},
		});
		expect(
			await read(
				db,
				'id, manager_id, mentor_id',
				'where id = 3 | select mentor_descendants.id as below, mentor_ancestors[1].id as above',
			),
		).toEqual([{ below: [5], above: [1] }]);
	});

	it('names the column that the binding lacks to follow a role', async () => {
		await expect(
			read(managerFirst, 'id, manager_id', 'select mentor_ancestors.id'),
		).rejects.toThrow(
			"recursive traversal 'mentor_ancestors' self-ref FK column 'mentor_id' is not projected as a direct source-column projection by binding 'e' (available columns: id, manager_id)",
		);
	});

	it('gives each hierarchy the key that its own column references', async () => {
		const mixed = schema({ employees: { id, code, manager_id, lead_code } });
		const names =
			'manager_descendants.id as managed, lead_descendants.id as led';
		expect(
			await read(mixed, 'id, code', `where id = 1 | select ${names}`),
		).toEqual([{ managed: [2, 4], led: [5] }]);
		expect(
			await read(
				mixed,
				'id, code as seed_code',
				`where id = 1 | select ${names}`,
			),
		).toEqual([{ managed: [2, 4], led: [5] }]);
		await expect(
			read(mixed, 'id', 'select lead_descendants.id'),
		).rejects.toThrow(
			"recursive traversal 'lead_descendants' target key column 'code' is not projected as a direct source-column projection by binding 'e' (available columns: id)",
		);
		// A computed value is not the key, whatever its name.
		await expect(
			read(mixed, 'id, id * 10 as code', 'select lead_descendants.id'),
		).rejects.toThrow(
			"recursive traversal 'lead_descendants' target key column 'code' is not projected as a direct source-column projection by binding 'e' (available columns: id, code)",
		);
	});

	it('keeps the direction of a role that has the name of a generic word', async () => {
		const crossed = schema({
			employees: {
				id,
				manager_id: ref('employees', {
					nullable: true,
					roles: { ...roles('manager'), ancestors: 'Descendant' },
				}),
			},
		});
		expect(
			await read(
				crossed,
				'id, manager_id',
				'where id = 2 | select Descendant.id as above, descendant.id as below',
			),
		).toEqual([{ above: [1], below: [4] }]);
		await expect(read(crossed, 'id', 'select Descendant.id')).rejects.toThrow(
			"recursive traversal 'Descendant' self-ref FK column 'manager_id' is not projected as a direct source-column projection by binding 'e' (available columns: id)",
		);
	});

	it('follows the hierarchy that has the name of a generic word, even declared last', async () => {
		const named = schema({
			employees: {
				id,
				manager_id,
				mentor_id: ref('employees', {
					nullable: true,
					roles: { ...roles('mentor'), descendants: 'descendant' },
				}),
			},
		});
		expect(
			await read(
				named,
				'id, manager_id, mentor_id',
				'where id = 1 | select descendant.id as below',
			),
		).toEqual([{ below: [3, 5] }]);
		const raised = schema({
			employees: {
				id,
				manager_id,
				mentor_id: ref('employees', {
					nullable: true,
					roles: { ...roles('mentor'), descendants: 'ascendant' },
				}),
			},
		});
		expect(
			await read(
				raised,
				'id, manager_id, mentor_id',
				'where id = 1 | select ascendant.id as below',
			),
		).toEqual([{ below: [3, 5] }]);
		const risen = schema({
			employees: {
				id,
				manager_id,
				mentor_id: ref('employees', {
					nullable: true,
					roles: { ...roles('mentor'), ancestors: 'descendant' },
				}),
			},
		});
		expect(
			await read(
				risen,
				'id, manager_id, mentor_id',
				'where id = 5 | select descendant.id as above',
			),
		).toEqual([{ above: [3, 1] }]);
		const upward = schema({
			employees: {
				id,
				manager_id: ref('employees', {
					nullable: true,
					roles: { ...roles('manager'), ancestors: 'descendant' },
				}),
			},
		});
		expect(
			await read(
				upward,
				'id, manager_id',
				'where id = 4 | select descendant.id as above',
			),
		).toEqual([{ above: [2, 1] }]);
		await expect(read(upward, 'id', 'select descendant.id')).rejects.toThrow(
			"recursive traversal 'descendant' self-ref FK column 'manager_id' is not projected as a direct source-column projection by binding 'e' (available columns: id)",
		);
	});

	it.each([
		['ancestors', 'descendant', "self-ref FK column 'lead_code'"],
		['descendants', 'descendant', "target key column 'code'"],
		['ancestors', 'ascendant', "self-ref FK column 'lead_code'"],
		['descendants', 'ascendant', "target key column 'code'"],
	] as const)(
		'never follows another hierarchy when the %s are named %s: %s',
		async (role, name, missing) => {
			const named = schema({
				employees: {
					id,
					code,
					manager_id,
					lead_code: ref('employees', {
						nullable: true,
						references: ['code'],
						roles: { ...roles('lead'), [role]: name },
					}),
				},
			});
			await expect(
				read(named, 'id, manager_id', `select ${name}.id`),
			).rejects.toThrow(
				`recursive traversal '${name}' ${missing} is not projected`,
			);
		},
	);

	it('leaves the generic word to the hierarchy when only another relation or table has its name', async () => {
		const shared = schema({
			employees: {
				id,
				manager_id,
				lead_code: ref('teams', { nullable: true, as: 'descendant' }),
			},
			teams: {
				id,
				parent_id: ref('teams', {
					nullable: true,
					roles: { ...roles('parent'), descendants: 'ascendant' },
				}),
			},
		});
		for (const columns of ['id, manager_id', 'id, manager_id, lead_code']) {
			expect(
				await read(
					shared,
					columns,
					'where id = 2 | select descendant.id as below, ascendant.id as above',
				),
			).toEqual([{ below: [4], above: [1] }]);
		}
	});

	it('refuses the name of a role in a condition or an order', async () => {
		await expect(
			read(
				managerOnly,
				'id, manager_id',
				'where manager_descendants.id = 2 | select id',
			),
		).rejects.toThrow("Query 'e' reads from an NQL binding and cannot");
		await expect(
			read(
				managerOnly,
				'id, manager_id',
				'select id | order by manager_descendants.id',
			),
		).rejects.toThrow("Query 'e' reads from an NQL binding and cannot");
	});

	it('reads the only hierarchy of a table under both names', async () => {
		expect(
			await read(
				managerOnly,
				'id, manager_id',
				'where id = 1 | select descendant.id, manager_descendants.id',
			),
		).toEqual([{ 'descendant.id': [2, 4], 'manager_descendants.id': [2, 4] }]);
	});

	it('follows a foreign key to a unique column', async () => {
		const columns = 'id, code, lead_code';
		expect(
			await read(
				leadOnly,
				columns,
				'where id = 1 | select descendant.id, lead_descendants.id',
			),
		).toEqual([{ 'descendant.id': [5], 'lead_descendants.id': [5] }]);
		expect(
			await read(
				leadOnly,
				columns,
				'where id = 5 | select ascendant.id, lead_ancestors.id',
			),
		).toEqual([{ 'ascendant.id': [1], 'lead_ancestors.id': [1] }]);
	});

	it('keeps at every level a row whose unique key is null', async () => {
		const orgSchema = `${SCHEMA}_null`;
		await dropSchema(orgSchema);
		await createSchema(orgSchema);
		try {
			await execInSchema(
				orgSchema,
				`CREATE TABLE employees (
					id integer PRIMARY KEY,
					code integer UNIQUE,
					lead_code integer REFERENCES employees (code)
				)`,
			);
			await execInSchema(
				orgSchema,
				'INSERT INTO employees VALUES (1, 10, NULL), (2, 20, 10), (3, NULL, 20), (4, 40, 50), (5, 50, 40)',
			);
			const model = schema({
				employees: { id, code: { ...code, nullable: true }, lead_code },
			}).model;
			expect(
				await createOrm({ model, adapter: await getTestAdapter() }).withSchema(
					orgSchema,
				).nql`employees | select id, code, lead_code | bind e
e | where id in (1, 2, 3, 4) | select id, lead_descendants.id as below, lead_ancestors.id as above | order by id`.all(),
			).toEqual([
				{ id: 1, below: [2, 3], above: [] },
				{ id: 2, below: [3], above: [1] },
				{ id: 3, below: [], above: [2, 1] },
				// A cycle: the walk comes back to its first row, then stops.
				{ id: 4, below: [5, 4], above: [5, 4] },
			]);
		} finally {
			await dropSchema(orgSchema);
		}
	});

	it('does not advise a name in a condition, where none is read', async () => {
		await expect(
			read(
				managerFirst,
				'id, manager_id, mentor_id',
				'where descendant.id = 2 | select id',
			),
		).rejects.toThrow(
			"Query 'e' reads from an NQL binding and cannot use pseudo-column traversals (descendant). Relation constructs require a physical model table, not a CTE binding.",
		);
	});
});
