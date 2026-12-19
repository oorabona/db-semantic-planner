import {
	any,
	type ColumnRef,
	createOrm,
	eq,
	isRelationRef,
	normalizeSQL,
	ref,
	schema,
	some,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	blogModel,
	blogSchema,
	closeTestDb,
	createBlogSchema,
	dropBlogSchema,
	getTestAdapter,
	getTestPool,
	seedBlogData,
} from './testkit/index.js';

describe('orm.from() table-ref API', () => {
	const SCHEMA = 'orm_from_e2e';

	beforeAll(async () => {
		await dropBlogSchema(SCHEMA);
		await createBlogSchema(SCHEMA);
		await seedBlogData(SCHEMA);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.people (
				id integer PRIMARY KEY, name text, balance numeric, items integer
			);
			CREATE TABLE ${SCHEMA}.items (
				id integer PRIMARY KEY, title text,
				left_id integer UNIQUE CONSTRAINT items_left_fk REFERENCES ${SCHEMA}.people(id),
				right_id integer CONSTRAINT items_right_fk REFERENCES ${SCHEMA}.people(id)
			);
			INSERT INTO ${SCHEMA}.people VALUES (1, 'Ada', 12, 7), (2, 'Lin', 99, 8);
			INSERT INTO ${SCHEMA}.items VALUES (3, 'typed', 1, 2), (4, 'other', 2, 1);
		`);
	});

	afterAll(async () => {
		await dropBlogSchema(SCHEMA);
		await closeTestDb();
	});

	it('executes from(orm.tables.authors).where(...).all() against real rows', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { authors } = orm.tables;

		const rows = await orm
			.from(authors)
			.where(eq(authors.name, 'Alice Johnson'))
			.all();

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: 1,
			name: 'Alice Johnson',
			email: 'alice@example.com',
			companyId: 1,
		});
	});

	it('matches select() SQL and execution results for the same query', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { authors } = orm.tables;

		const fromQuery = orm
			.from(authors)
			.where(eq(authors.email!, 'bob@example.com'))
			.columns(['id', 'name', 'email']);
		const selectQuery = orm
			.select('authors')
			.where(eq('email', 'bob@example.com'))
			.columns(['id', 'name', 'email']);

		const fromDump = fromQuery.dump();
		const selectDump = selectQuery.dump();
		const fromRows = await fromQuery.all();
		const selectRows = await selectQuery.all();

		expect(normalizeSQL(fromDump.sql)).toBe(normalizeSQL(selectDump.sql));
		expect(fromDump.params).toEqual(selectDump.params);
		expect(fromRows).toEqual(selectRows);
		expect(fromRows).toEqual([
			{ id: 2, name: 'Bob Smith', email: 'bob@example.com' },
		]);
	});

	it('applies column-ref where conditions and projected columns', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { posts } = orm.tables;
		if (posts === undefined) throw new Error('Expected posts table');

		const rows = await orm
			.from(posts)
			.where(eq(posts.published, true))
			.columns(['id', 'title'])
			.orderBy('id')
			.limit(2)
			.all();

		expect(rows).toEqual([
			{ id: 1, title: 'Getting Started with TypeScript' },
			{ id: 2, title: 'Advanced TypeScript Patterns' },
		]);
	});

	it('filters on a joined table column ref, not the root column of the same name (#991)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { posts, authors } = orm.tables;
		if (posts === undefined || authors === undefined)
			throw new Error('Expected posts and authors tables');

		const rows = await orm
			.from(posts)
			.join('author')
			.where(eq(authors.id, 2))
			.columns(['id'])
			.orderBy('id')
			.all();

		expect(rows).toEqual([{ id: 3 }, { id: 5 }]);
	});

	it('populates orm.tables and executes from() for model-created ORMs', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: blogModel, adapter }).withSchema(SCHEMA);
		// This test specifically exercises the model-created table proxy.
		const authors = orm.tables.authors as
			| (NonNullable<typeof orm.tables.authors> & {
					email?: ColumnRef<'authors', 'email', string>;
			  })
			| undefined;
		if (authors === undefined) throw new Error('Expected authors table');
		if (authors.email === undefined)
			throw new Error('Expected authors.email column');

		const rows = await orm
			.from(authors)
			.where(eq(authors.email, 'bob@example.com'))
			.columns(['id', 'name'])
			.all();

		expect(rows).toEqual([{ id: 2, name: 'Bob Smith' }]);
	});

	it('executes from(posts).where(any("id", string ids)) against integer ids', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { posts } = orm.tables;
		const ids = ['1', '2'];

		const query = orm
			.from(posts)
			.where(any('id', ids))
			.columns(['id'])
			.orderBy('id');
		const dump = query.dump();
		const rows = (await query.all()) as Array<{ id: number }>;

		expect(dump.sql).toBe(
			`SELECT posts.id FROM ${SCHEMA}.posts WHERE posts.id = ANY ($1) ORDER BY posts.id ASC`,
		);
		expect(dump.params).toEqual([ids]);
		expect(rows.map((row) => row.id)).toEqual([1, 2]);
	});

	it('executes any("id", string ids) on a manually defined schema without dbType', async () => {
		const adapter = await getTestAdapter();
		// PostgreSQL gets the integer array type from the physical column.
		const manualSchema = schema({
			posts: { id: { type: 'integer', primaryKey: true } },
		});
		const orm = createOrm({ schema: manualSchema, adapter }).withSchema(SCHEMA);
		const { posts } = orm.tables;
		const ids = ['1', '2'];

		const query = orm
			.from(posts)
			.where(any('id', ids))
			.columns(['id'])
			.orderBy('id');
		const dump = query.dump();
		const rows = (await query.all()) as Array<{ id: number }>;

		expect(dump.sql).toBe(
			`SELECT posts.id FROM ${SCHEMA}.posts WHERE posts.id = ANY ($1) ORDER BY posts.id ASC`,
		);
		expect(dump.params).toEqual([ids]);
		expect(rows.map((row) => row.id)).toEqual([1, 2]);
	});

	it('composes from() with include() relation hydration', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { authors } = orm.tables;

		const rows = (await orm
			.from(authors)
			.include('posts')
			.columns(['id', 'name'])
			.orderBy('id')
			.all()) as Array<{ id: number; name: string; posts: unknown[] }>;

		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.name)).toEqual(['Alice Johnson', 'Bob Smith']);
		expect(rows.every((row) => Array.isArray(row.posts))).toBe(true);
		expect(rows.reduce((sum, row) => sum + row.posts.length, 0)).toBe(5);
	});

	it('keeps withSchema() scoping on from() dumps and execution', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		const { authors } = orm.tables;
		const query = orm
			.from(authors)
			.where(eq(authors.id, 1))
			.columns(['id', 'email']);

		const dump = query.dump();
		const rows = await query.all();

		expect(dump.meta?.schema).toBe(SCHEMA);
		expect(dump.sql).toContain(SCHEMA);
		expect(rows).toEqual([{ id: 1, email: 'alice@example.com' }]);
	});

	const peopleDefinition = {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		balance: 'decimal',
	} as const;
	const itemsDefinition = {
		id: { type: 'integer', primaryKey: true },
		title: 'text',
		left_id: ref('people', {
			name: 'items_left_fk',
			as: 'leftOwner',
			inverse: 'leftItems',
			unique: true,
		}),
		right_id: ref('people', {
			name: 'items_right_fk',
			as: 'rightOwner',
			inverse: 'rightItems',
		}),
	} as const;

	it('executes typed inverse, outgoing, chained and decimal relation reads (#1315)', async () => {
		const declared = schema({
			people: peopleDefinition,
			items: itemsDefinition,
		});
		const orm = createOrm({
			schema: declared,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const { people, items } = orm.tables;

		// Swapping the two declared foreign keys selects person 2 and item 4.
		await expect(
			orm
				.from(people)
				.columns([people.id])
				.where(some(people.leftItems, (item) => eq(item.title, 'typed')))
				.all(),
		).resolves.toEqual([{ id: 1 }]);
		await expect(
			orm
				.from(items)
				.columns([items.id])
				.where(eq(items.leftOwner.name, 'Ada'))
				.all(),
		).resolves.toEqual([{ id: 3 }]);
		await expect(
			orm
				.from(items)
				.columns([items.id])
				.where(some(items.leftOwner, (owner) => eq(owner.name, 'Ada')))
				.all(),
		).resolves.toEqual([{ id: 3 }]);
		await expect(
			orm
				.from(items)
				.columns([items.id])
				.where(
					some(items.leftOwner.leftItems, (item) => eq(item.title, 'typed')),
				)
				.all(),
		).resolves.toEqual([{ id: 3 }]);
		await expect(
			orm
				.from(items)
				.columns([items.id])
				.where(eq(items.leftOwner.balance, 12))
				.all(),
		).resolves.toEqual([{ id: 3 }]);
		await expect(
			orm
				.from(items)
				.columns([items.id])
				.where(some(items.leftOwner, (owner) => eq(owner.balance, 12)))
				.all(),
		).resolves.toEqual([{ id: 3 }]);
		await expect(
			orm.from(people).columns([people.balance]).where(eq(people.id, 1)).all(),
		).resolves.toEqual([{ balance: '12' }]);
		// @ts-expect-error #1315: there is no nmae column.
		expect(people.nmae).toBeUndefined();
		// @ts-expect-error #621: there is no leftItmes relation.
		expect(people.leftItmes).toBeUndefined();
	});

	it('uses both canonical inverse keys when the type hides a foreign key (#1672)', async () => {
		const narrowed: Omit<typeof itemsDefinition, 'right_id'> = itemsDefinition;
		const declared = schema({ people: peopleDefinition, items: narrowed });
		const orm = createOrm({
			schema: declared,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const { people } = orm.tables;
		const { people: declaredPeople } = declared.tables;
		const right =
			'rightItems' in declaredPeople ? declaredPeople.rightItems : undefined;
		if (!isRelationRef(right))
			throw new Error('Expected the hidden canonical relation');

		// Keeping the first shortcut or binding both inverses to left_id fails here.
		expect(people.items).toBeUndefined();
		expect(declaredPeople.items).toBeUndefined();
		await expect(
			orm
				.from(people)
				.columns([people.id])
				.where(some(people.leftItems, (item) => eq(item.id, 3)))
				.all(),
		).resolves.toEqual([{ id: 1 }]);
		await expect(
			orm
				.from(declaredPeople)
				.columns([declaredPeople.id])
				.where(some(right, () => eq('id', 3)))
				.all(),
		).resolves.toEqual([{ id: 2 }]);
	});

	it('reads a hidden column at a shortcut key through both table maps (#1676)', async () => {
		const fullPeople = { ...peopleDefinition, items: 'integer' } as const;
		const narrowed: Omit<typeof fullPeople, 'items'> = fullPeople;
		const declared = schema({ people: narrowed, items: itemsDefinition });
		const orm = createOrm({
			schema: declared,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);

		for (const people of [orm.tables.people, declared.tables.people]) {
			// A presence-only guard would admit the physical column as a relation.
			const column = people.items;
			expect(isRelationRef(column)).toBe(false);
			if (column === undefined || !('as' in column)) {
				throw new Error('Expected the physical column at the shortcut key');
			}
			await expect(
				orm
					.from(people)
					.columns([people.id, column])
					.where(eq(people.id, 1))
					.all(),
			).resolves.toEqual([{ id: 1, items: 7 }]);
			const relation = people.leftItems;
			if (!isRelationRef(relation))
				throw new Error('Expected the canonical relation');
			await expect(
				orm
					.from(people)
					.columns([people.id])
					.where(some(relation, (item) => eq(item.id, 3)))
					.all(),
			).resolves.toEqual([{ id: 1 }]);
		}
	});
});
