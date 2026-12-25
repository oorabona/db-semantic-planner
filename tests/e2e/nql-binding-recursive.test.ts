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

	const bound =
		'categories | where id = 1 | select id, parentId | bind c\nc | ';
	it.each([
		[
			'both names left out',
			`${bound}select descendant[1].name, descendant[2].name`,
			'descendant.name',
			1,
			2,
		],
		[
			'the other order',
			`${bound}select descendant[2].name, descendant[1].name`,
			'descendant.name',
			2,
			1,
		],
		[
			'one alias for both',
			`${bound}select descendant[1].name as x, descendant[2].name as x`,
			'x',
			1,
			2,
		],
		[
			'no depth on one',
			`${bound}select descendant.name, descendant[2].name`,
			'descendant.name',
			10,
			2,
		],
		[
			'a second binding',
			`${bound}select descendant[1].name, descendant[2].name | bind d\nd | select *`,
			'descendant.name',
			1,
			2,
		],
		[
			'a leaf of a union',
			`${bound}select descendant[1].name, descendant[2].name | union (c | select id, parentId)`,
			'descendant.name',
			1,
			2,
		],
	])(
		'refuses two depths of one field under one name: %s',
		async (_, text, key, first, second) => {
			const orm = createOrm({
				model: categoriesModel,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			expect(() => orm.nql`${nqlRaw(text)}`.dump()).toThrow(
				new Error(
					`Include payload '$' has conflicting public key '${key}' (descendant[${first}].name and descendant[${second}].name).`,
				),
			);
		},
	);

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
});
