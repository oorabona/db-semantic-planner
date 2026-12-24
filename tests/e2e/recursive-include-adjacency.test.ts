import {
	createOrm,
	eq,
	InvalidOperationError,
	inArray,
	planRecursive,
	ref,
	schema,
} from '@dbsp/core';
import type { RecursiveIntent } from '@dbsp/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
	sql,
} from './testkit/index.js';

const SCHEMA = 'recursive_include_adjacency';
const db = schema({
	categories: {
		id: { type: 'integer', primaryKey: true },
		parent_id: ref('categories', {
			roles: { parent: 'parent', children: 'children' },
			nullable: true,
		}),
	},
});

// Both the inserts and the expected results use this fixture, never query output.
const rootA = { id: 1, parent_id: null };
const rootB = { id: 2, parent_id: null };
const childA = { id: 3, parent_id: rootA.id };
const childB = { id: 4, parent_id: rootB.id };
const leafA = { id: 5, parent_id: childA.id };
const leafB = { id: 6, parent_id: childB.id };
const treeA = [rootA, childA, leafA];
const treeB = [rootB, childB, leafB];
const categories = [...treeA, ...treeB];

const traversalCases = [
	{
		name: 'descendants of the first root with eq',
		direction: 'descendants',
		where: eq('id', rootA.id),
		expected: treeA,
	},
	{
		name: 'descendants of the second root with eq',
		direction: 'descendants',
		where: eq('id', rootB.id),
		expected: treeB,
	},
	{
		name: 'descendants of both roots with inArray',
		direction: 'descendants',
		where: inArray('id', [rootA.id, rootB.id]),
		expected: categories,
	},
	{
		name: 'ancestors of the first leaf with eq',
		direction: 'ancestors',
		where: eq('id', leafA.id),
		expected: treeA,
	},
	{
		name: 'ancestors of the second leaf with eq',
		direction: 'ancestors',
		where: eq('id', leafB.id),
		expected: treeB,
	},
	{
		name: 'ancestors of both leaves with inArray',
		direction: 'ancestors',
		where: inArray('id', [leafA.id, leafB.id]),
		expected: categories,
	},
] as const;

describe('#891 adjacency recursion and public CTE includes', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		const pool = await getTestPool();
		await sql`CREATE TABLE ${sql.ref(SCHEMA)}.categories (
			id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES ${sql.ref(SCHEMA)}.categories(id)
		)`.execute(pool);
		for (const row of categories) {
			await sql`INSERT INTO ${sql.ref(SCHEMA)}.categories (id, parent_id)
				VALUES (${row.id}, ${row.parent_id})`.execute(pool);
		}
	});
	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it.each(traversalCases)('executes $name', async (testCase) => {
		const pool = await getTestPool();
		const adapter = createPgAdapter(pool, { model: db.model });
		const intent: RecursiveIntent = {
			type: 'recursive',
			cteName: 'tree',
			start: {
				from: 'categories',
				nodeIdExpr: { kind: 'column', name: 'id' },
				select: ['parent_id'],
				where: testCase.where,
			},
			traversal: {
				kind: 'adjacency',
				nodeTable: 'categories',
				nodeId: 'id',
				parentId: 'parent_id',
				direction: testCase.direction,
			},
			maxDepth: 10,
		};
		const compiled = adapter.compileRecursive(
			planRecursive(intent, db.model),
			db.model,
			{ schemaName: SCHEMA },
		);
		const result = await pool.query<{ id: number; parent_id: number | null }>(
			compiled.sql,
			[...compiled.parameters],
		);
		expect(result.rows.sort((a, b) => a.id - b.id)).toEqual(
			[...testCase.expected].sort((a, b) => a.id - b.id),
		);
	});

	it('executes standalone recursion with a converted column and separate depth', async () => {
		const pool = await getTestPool();
		const table = sql.ref(`${SCHEMA}.tallies`);
		await sql`CREATE TABLE ${table} (id int4, parent_id int4, tally bigint)`.execute(
			pool,
		);
		await sql`INSERT INTO ${table} VALUES (1, NULL, 9007199254740993), (2, 1, 42)`.execute(
			pool,
		);
		const tallySchema = schema({
			tallies: {
				id: { type: 'integer', primaryKey: true },
				parent_id: ref('tallies', {
					roles: { parent: 'parent', children: 'children' },
					nullable: true,
				}),
				tally: { type: 'bigint', js: 'bigint' },
			},
		});
		const adapter = createPgAdapter(pool, { model: tallySchema.model });
		const intent: RecursiveIntent = {
			type: 'recursive',
			cteName: 'tree',
			start: {
				from: 'tallies',
				nodeIdExpr: { kind: 'column', name: 'id' },
				select: ['tally'],
				where: eq('id', 1),
			},
			traversal: {
				kind: 'adjacency',
				nodeTable: 'tallies',
				nodeId: 'id',
				parentId: 'parent_id',
				direction: 'descendants',
			},
			maxDepth: 10,
			track: { depth: { as: 'depth' } },
		};
		const compiled = adapter.compileRecursive(
			planRecursive(intent, tallySchema.model),
			tallySchema.model,
			{ schemaName: SCHEMA },
		);
		const rows = await adapter.execute(compiled);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ id: 1, tally: 9007199254740993n, depth: 1 },
				{ id: 2, tally: 42n, depth: 2 },
			]),
		);
		expect(rows).toHaveLength(2);
	});

	it('executes the public recursive children include through the main CTE statement', async () => {
		const adapter = createPgAdapter(await getTestPool(), { model: db.model });
		const orm = createOrm({ schema: db, adapter }).withSchema(SCHEMA);
		const query = orm
			.select('categories')
			.where(inArray('id', [rootA.id, rootB.id]))
			.orderBy('id')
			.include('children', { recursive: true, direction: 'descendants' });
		expect(
			query
				.plan()
				.decisions.filter((decision) => decision.type === 'include-strategy')
				.map((decision) => decision.choice),
		).toEqual(['cte']);

		// Each root walks its own tree; the default includes the root itself at depth 0.
		const node = (
			row: { id: number; parent_id: number | null },
			children: readonly unknown[],
		) => ({
			...row,
			children,
		});
		expect(await query.execute()).toEqual([
			node(rootA, [node(rootA, [node(childA, [node(leafA, [])])])]),
			node(rootB, [node(rootB, [node(childB, [node(leafB, [])])])]),
		]);
	});
});

const HIERARCHY_SCHEMA = 'hierarchy_parent_id';
const hierarchyDb = schema({
	teams: { id: { type: 'integer', primaryKey: true } },
	employees: {
		id: { type: 'integer', primaryKey: true },
		team_id: ref('teams', { as: 'team', inverse: 'staff', nullable: true }),
		manager_id: ref('employees', {
			roles: {
				parent: 'manager',
				children: 'reports',
				ancestors: 'managerChain',
				descendants: 'reportTree',
			},
			nullable: true,
		}),
		mentor_id: ref('employees', {
			roles: {
				parent: 'mentor',
				children: 'mentees',
				ancestors: 'mentorChain',
				descendants: 'menteeTree',
			},
			nullable: true,
		}),
	},
	categories: {
		id: { type: 'integer', primaryKey: true },
		parent_id: ref('categories', {
			roles: { parent: 'parent', children: 'children' },
			nullable: true,
		}),
	},
});

// Two hierarchies on one table: 4 reports to 2, who reports to 1; 3 mentors 2 and 4.
const employees = [
	{ id: 1, team_id: null, manager_id: null, mentor_id: null },
	{ id: 2, team_id: null, manager_id: 1, mentor_id: 3 },
	{ id: 3, team_id: null, manager_id: null, mentor_id: null },
	{ id: 4, team_id: null, manager_id: 2, mentor_id: 3 },
] as const;
const employee = (id: number, depth: number) => ({
	...employees.find((row) => row.id === id),
	depth,
});

const hierarchyCases = [
	['ancestors', 4, 'manager_id', [employee(2, 1), employee(1, 2)]],
	['ancestors', 4, 'mentor_id', [employee(3, 1)]],
	['descendants', 1, 'manager_id', [employee(2, 1), employee(4, 2)]],
	['descendants', 1, 'mentor_id', []],
	['descendants', 3, 'mentor_id', [employee(2, 1), employee(4, 1)]],
	['descendants', 3, 'manager_id', []],
] as const;

describe('#1833 listAncestors and listDescendants follow parentId', () => {
	beforeAll(async () => {
		await dropSchema(HIERARCHY_SCHEMA);
		await createSchema(HIERARCHY_SCHEMA);
		const pool = await getTestPool();
		const teams = sql.ref(`${HIERARCHY_SCHEMA}.teams`);
		await sql`CREATE TABLE ${teams} (id INTEGER PRIMARY KEY)`.execute(pool);
		const table = sql.ref(`${HIERARCHY_SCHEMA}.employees`);
		await sql`CREATE TABLE ${table} (
			id INTEGER PRIMARY KEY,
			team_id INTEGER REFERENCES ${teams}(id),
			manager_id INTEGER REFERENCES ${table}(id),
			mentor_id INTEGER REFERENCES ${table}(id)
		)`.execute(pool);
		// Parents first: 3 is referenced by 2.
		for (const row of [...employees].sort(
			(x, y) => (x.mentor_id ?? 0) - (y.mentor_id ?? 0) || x.id - y.id,
		)) {
			await sql`INSERT INTO ${table} (id, manager_id, mentor_id)
				VALUES (${row.id}, ${row.manager_id}, ${row.mentor_id})`.execute(pool);
		}
		const tree = sql.ref(`${HIERARCHY_SCHEMA}.categories`);
		await sql`CREATE TABLE ${tree} (
			id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES ${tree}(id)
		)`.execute(pool);
		for (const row of categories) {
			await sql`INSERT INTO ${tree} (id, parent_id)
				VALUES (${row.id}, ${row.parent_id})`.execute(pool);
		}
	});
	afterAll(async () => {
		await dropSchema(HIERARCHY_SCHEMA);
		await closeTestDb();
	});

	const watchedOrm = async () => {
		const pool = await getTestPool();
		const sent: string[] = [];
		const watched = new Proxy(pool, {
			get(target, key, receiver) {
				if (key === 'query' || key === 'connect')
					return (...args: unknown[]) => {
						sent.push(String(key));
						return (
							Reflect.get(target, key, target) as (...a: unknown[]) => unknown
						).apply(target, args);
					};
				return Reflect.get(target, key, receiver);
			},
		});
		const adapter = createPgAdapter(watched, { model: hierarchyDb.model });
		const orm = createOrm({ schema: hierarchyDb, adapter }).withSchema(
			HIERARCHY_SCHEMA,
		);
		return { orm, sent };
	};

	it.each(hierarchyCases)(
		'lists the %s of %i through %s',
		async (direction, id, parentId, expected) => {
			const { orm } = await watchedOrm();
			const rows =
				direction === 'ancestors'
					? await orm.listAncestors('employees', id, { parentId })
					: await orm.listDescendants('employees', id, { parentId });
			expect(rows).toEqual(expected);
		},
	);

	const notParent = (table: string, direction: string, names: string) =>
		`parentId is not a parent column of table '${table}' for ${direction} traversal; write ${names}`;
	const required = (names: string) => `parentId is required; write ${names}`;
	it.each([
		[
			'listAncestors',
			'employees',
			{ parentId: 'managerId' },
			notParent('employees', 'ancestor', "one of 'manager_id', 'mentor_id'"),
		],
		[
			'listDescendants',
			'employees',
			{ parentId: 'managerId' },
			notParent('employees', 'descendant', "one of 'manager_id', 'mentor_id'"),
		],
		[
			'listAncestors',
			'employees',
			{ parentId: 'manager' },
			notParent('employees', 'ancestor', "one of 'manager_id', 'mentor_id'"),
		],
		[
			'listDescendants',
			'employees',
			{ parentId: 'team_id' },
			notParent('employees', 'descendant', "one of 'manager_id', 'mentor_id'"),
		],
		[
			'listAncestors',
			'employees',
			{},
			required("one of 'manager_id', 'mentor_id'"),
		],
		[
			'listDescendants',
			'employees',
			{},
			required("one of 'manager_id', 'mentor_id'"),
		],
		[
			'listAncestors',
			'categories',
			{ parentId: 'parentId' },
			notParent('categories', 'ancestor', "'parent_id'"),
		],
		[
			'listDescendants',
			'categories',
			{ parentId: 'parentId' },
			notParent('categories', 'descendant', "'parent_id'"),
		],
		['listAncestors', 'categories', {}, required("'parent_id'")],
		['listDescendants', 'categories', {}, required("'parent_id'")],
	] as const)(
		'refuses %s on %s with %j before any query',
		async (method, table, options, reason) => {
			const { orm, sent } = await watchedOrm();
			const refused = orm[method](
				table,
				1,
				options as unknown as { parentId: string },
			);
			await expect(refused).rejects.toBeInstanceOf(InvalidOperationError);
			await expect(refused).rejects.toThrow(
				new InvalidOperationError(method, reason),
			);
			expect(sent).toEqual([]);
		},
	);

	it('follows the only self-reference when parentId names it', async () => {
		const { orm } = await watchedOrm();
		expect(
			await orm.listAncestors('categories', leafA.id, {
				parentId: 'parent_id',
			}),
		).toEqual([
			{ ...childA, depth: 1 },
			{ ...rootA, depth: 2 },
		]);
	});
	it('follows the only self-reference downwards when parentId names it', async () => {
		const { orm } = await watchedOrm();
		expect(
			await orm.listDescendants('categories', rootA.id, {
				parentId: 'parent_id',
			}),
		).toEqual([
			{ ...childA, depth: 1 },
			{ ...leafA, depth: 2 },
		]);
	});
});
