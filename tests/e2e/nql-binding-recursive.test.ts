import { createOrm, nqlRaw } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	categoriesModel,
	closeTestDb,
	createCategoriesSchema,
	dropCategoriesSchema,
	getTestAdapter,
	seedCategoriesData,
} from './testkit/index.js';

describe('NQL binding recursive relation columns E2E', () => {
	const SCHEMA = 'nql_binding_recursive_e2e';

	beforeAll(async () => {
		await dropCategoriesSchema(SCHEMA);
		await createCategoriesSchema(SCHEMA);
		await seedCategoriesData(SCHEMA);
	});

	afterAll(async () => {
		await dropCategoriesSchema(SCHEMA);
		await closeTestDb();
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
