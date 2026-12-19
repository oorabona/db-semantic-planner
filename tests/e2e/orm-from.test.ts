import {
	any,
	createOrm,
	eq,
	exists,
	normalizeSQL,
	ref,
	schema,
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

	it('refuses order-dependent relation queries and preserves distinct aliases (#1668)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.teams (id integer PRIMARY KEY);
			CREATE TABLE ${SCHEMA}.person (id integer PRIMARY KEY, team_id integer REFERENCES ${SCHEMA}.teams);
			CREATE TABLE ${SCHEMA}.article (id integer PRIMARY KEY, owner_id integer REFERENCES ${SCHEMA}.person);
			INSERT INTO ${SCHEMA}.teams VALUES (2);
			INSERT INTO ${SCHEMA}.person VALUES (1, 2);
		`);
		const adapter = await getTestAdapter();
		const team = { id: 'integer' } as const;
		const person = (as: string) => ({
			id: 'integer' as const,
			team_id: ref('teams', { as, inverse: 'members', nullable: true }),
		});
		const article = (inverse: string) => ({
			id: 'integer' as const,
			owner_id: ref('person', { as: 'owner', inverse }),
		});
		const definition = (
			articleFirst: boolean,
			local: string,
			inverse: string,
		) =>
			articleFirst
				? { teams: team, article: article(inverse), person: person(local) }
				: { teams: team, person: person(local), article: article(inverse) };

		const reads = [false, true].map((articleFirst) => {
			const db = schema(definition(articleFirst, 'team', 'owned_articles'));
			const orm = createOrm({ schema: db, adapter }).withSchema(SCHEMA);
			expect(() =>
				schema(definition(articleFirst, 'shared', 'shared')),
			).toThrow(expect.objectContaining({ name: 'SchemaValidationError' }));
			return (relation: string) =>
				orm.select('person').columns(['id']).where(exists(relation)).all();
		});
		for (const rows of reads) {
			expect(await rows('team')).toEqual([{ id: 1 }]);
			expect(await rows('owned_articles')).toEqual([]);
		}
		await pool.query(`
			INSERT INTO ${SCHEMA}.person VALUES (3, NULL);
			INSERT INTO ${SCHEMA}.article VALUES (4, 3);
		`);
		for (const rows of reads) {
			expect(await rows('team')).toEqual([{ id: 1 }]);
			expect(await rows('owned_articles')).toEqual([{ id: 3 }]);
		}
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
		const { authors } = orm.tables;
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
});
