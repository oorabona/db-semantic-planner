import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, getSchemaFromDb, inArray, schema } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	blogModel,
	closeTestDb,
	createBlogSchema,
	dropBlogSchema,
	getTestAdapter,
	getTestPool,
	sql,
} from './testkit/index.js';

const SCHEMA = 'include_ordering_e2e';

beforeAll(async () => {
	await dropBlogSchema(SCHEMA);
	await createBlogSchema(SCHEMA);
});

afterAll(async () => {
	await dropBlogSchema(SCHEMA);
	await closeTestDb();
});

describe('include json_agg ordering', () => {
	it('returns hasMany include arrays in target primary-key order', async () => {
		const pool = await getTestPool();
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: blogModel, adapter }).withSchema(SCHEMA);
		const authorId = 960_001;
		const laterPostId = 960_102;
		const earlierPostId = 960_101;

		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.authors (id, name, email)
			VALUES (${authorId}, ${'Order Probe'}, ${'include-order@example.com'})
		`.execute(pool);
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts
				(id, title, content, author_id, published, created_at)
			VALUES
				(${laterPostId}, ${'Inserted first'}, ${'later id'}, ${authorId}, ${true}, NOW()),
				(${earlierPostId}, ${'Inserted second'}, ${'earlier id'}, ${authorId}, ${true}, NOW())
		`.execute(pool);

		const query = orm
			.select('authors')
			.include('posts')
			.where(eq('id', authorId))
			.columns(['id', 'name']);
		const dump = query.dump();
		const rows = (await query.execute()) as Array<{
			id: number;
			name: string;
			posts: Array<{ id: number; title: string }>;
		}>;

		expect(dump.sql).toContain('ORDER BY __t__.id ASC NULLS LAST');
		expect(rows).toHaveLength(1);
		expect(rows[0]?.posts.map((post) => post.id)).toEqual([
			earlierPostId,
			laterPostId,
		]);
	});
});

describe('an order over a UNIQUE constraint of several columns (#2172)', () => {
	const total = 'requires a primary key or unique ordering for a total order';
	const byArea = [
		{ field: 'area', direction: 'desc' },
		{ field: 'code', direction: 'asc' },
	] as const;
	const badges = async (constraint: string, nullable = false) => {
		const pool = await getTestPool();
		const notNull = nullable ? '' : 'NOT NULL';
		await pool.query(`
			DROP TABLE IF EXISTS ${SCHEMA}.badges, ${SCHEMA}.depts;
			CREATE TABLE ${SCHEMA}.depts (id integer PRIMARY KEY);
			CREATE TABLE ${SCHEMA}.badges (dept_id integer REFERENCES ${SCHEMA}.depts (id),
				area integer NOT NULL, code integer ${notNull}, label text, ${constraint});
			INSERT INTO ${SCHEMA}.depts VALUES (1), (2);
			INSERT INTO ${SCHEMA}.badges VALUES
				(1, 1, 1, 'a'), (1, 2, 2, 'b'), (1, 2, 1, 'c'), (2, 3, 1, 'd');
			${nullable ? `INSERT INTO ${SCHEMA}.badges VALUES (2, 3, NULL, 'e'), (2, 3, 2, 'f')` : ''}`);
		const read = await getSchemaFromDb(createPgAdapter(pool), {
			schema: SCHEMA,
			tables: ['depts', 'badges'],
		});
		const db = schema(
			read.definition,
			read.constraints,
			undefined,
			read.extras,
		);
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
		});
		const relation = db.model.getRelationsFrom('depts')[0]?.name;
		return { orm, relation: relation as string };
	};

	it.each([
		[
			'a UNIQUE constraint',
			'CONSTRAINT pair UNIQUE (area, code)',
			false,
			[['c', 'b'], ['d']],
			[['c', 'b', 'a'], ['d']],
		],
		[
			'a UNIQUE NULLS NOT DISTINCT constraint',
			'CONSTRAINT pair UNIQUE NULLS NOT DISTINCT (area, code)',
			true,
			[
				['c', 'b'],
				['e', 'd'],
			],
			[
				['c', 'b', 'a'],
				['e', 'd', 'f'],
			],
		],
	])(
		'reads the related rows in the order of %s',
		async (_kind, constraint, nullable, limited, all) => {
			const { orm, relation } = await badges(constraint, nullable);
			const orderBy = [
				byArea[0],
				{ ...byArea[1], ...(nullable && { nulls: 'first' as const }) },
			];
			const labels = async (options: { limit?: number }) => {
				const rows = await orm
					.select('depts')
					.include(relation, { orderBy, ...options })
					.orderBy('id')
					.all();
				return rows.map((row) =>
					(row[relation] as { label: string }[]).map(({ label }) => label),
				);
			};
			expect(await labels({ limit: 2 })).toEqual(limited);
			expect(await labels({})).toEqual(all);
		},
	);

	it.each([
		['a nullable column', 'CONSTRAINT pair UNIQUE (area, code)', true, byArea],
		[
			'a column out of the order',
			'CONSTRAINT pair UNIQUE (area, code)',
			false,
			byArea.slice(0, 1),
		],
		[
			'a check that can wait for the commit',
			'CONSTRAINT pair UNIQUE (area, code) DEFERRABLE',
			false,
			byArea,
		],
	])(
		'refuses a constraint with %s',
		async (_kind, constraint, nullable, orderBy) => {
			const { orm, relation } = await badges(constraint, nullable);
			expect(() =>
				orm.select('depts').include(relation, { orderBy, limit: 2 }).dump(),
			).toThrow(total);
		},
	);
});

describe('distinct() on a query that reads related rows (#2117)', () => {
	const ids = [961_001, 961_002, 961_003, 961_004, 961_005, 961_006];
	const blog = async () =>
		createOrm({
			model: blogModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);

	beforeAll(async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.authors (id, name, email)
			VALUES
				(961001, 'Ana', 'd1@example.com'), (961002, 'Ana', 'd2@example.com'),
				(961003, 'Ana', 'd3@example.com'),
				(961004, 'Bo', 'd4@example.com'), (961005, 'Bo', 'd5@example.com'),
				(961006, 'Cy', 'd6@example.com')
		`.execute(pool);
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts
				(id, title, content, author_id, published, created_at)
			VALUES
				(961101, 'First', '', 961001, true, NOW()),
				(961102, 'First', '', 961002, true, NOW()),
				(961103, 'Other', '', 961003, true, NOW())
		`.execute(pool);
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.comments (id, post_id, author_name, content)
			VALUES (961201, 961103, 'Dee', 'Read twice')
		`.execute(pool);
	});

	it('returns one row for each author when the key is selected', async () => {
		const rows = (await (
			await blog()
		)
			.select('authors')
			.columns(['id'])
			.include('posts')
			.where(inArray('id', ids))
			.distinct()
			.orderBy('id')
			.all()) as Array<{ id: number; posts: Array<{ id: number }> }>;
		expect(
			rows.map(({ id, posts }) => [id, posts.map((post) => post.id)]),
		).toEqual([
			[961_001, [961_101]],
			[961_002, [961_102]],
			[961_003, [961_103]],
			[961_004, []],
			[961_005, []],
			[961_006, []],
		]);
	});

	it('keeps two authors of one name whose posts differ, and counts them so', async () => {
		const page = await (await blog())
			.select('authors')
			.columns(['name'])
			.include('posts')
			.where(inArray('id', ids))
			.distinct()
			.orderBy('name')
			.paginate({ page: 1, perPage: 10 });
		const rows = page.data as Array<{
			name: string;
			posts: Array<{ id: number }>;
		}>;
		expect(
			rows
				.map(({ name, posts }) => [name, posts.map((post) => post.id)])
				.sort(),
		).toEqual([
			['Ana', [961_101]],
			['Ana', [961_102]],
			['Ana', [961_103]],
			['Bo', []],
			['Cy', []],
		]);
		expect(page.pagination.total).toBe(5);
	});

	it('merges the authors whose related values are equal', async () => {
		const rows = await (await blog()).nql<{
			name: string;
			posts: Array<{ title: string }>;
		}>`authors
			| where id >= ${961_001} and id <= ${961_005}
			| select distinct name, posts.title`.all();
		expect(
			rows
				.map(({ name, posts }) => [name, ...posts.map((post) => post.title)])
				.sort(),
		).toEqual([['Ana', 'First'], ['Ana', 'Other'], ['Bo']]);
	});

	it('reads a related row of a to-one relation', async () => {
		const rows = (await (
			await blog()
		)
			.select('posts')
			.columns(['title'])
			.include('author')
			.where(inArray('authorId', ids))
			.distinct()
			.orderBy('title')
			.all()) as Array<{ title: string; author: { id: number } }>;
		expect(rows.map(({ title, author }) => [title, author.id]).sort()).toEqual([
			['First', 961_001],
			['First', 961_002],
			['Other', 961_003],
		]);
	});

	it('reads two lists, and the columns of a lateral include', async () => {
		const posts = (await blog())
			.select('posts')
			.columns(['title'])
			.where(eq('authorId', 961_003))
			.distinct();
		expect(
			await posts.include('author').include('comments').all(),
		).toMatchObject([
			{
				title: 'Other',
				author: { name: 'Ana' },
				comments: [{ id: 961_201, content: 'Read twice' }],
			},
		]);
		expect(
			await posts
				.include('author')
				.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
				.all(),
		).toMatchObject([
			{
				title: 'Other',
				author: { id: 961_003, name: 'Ana', email: 'd3@example.com' },
			},
		]);
	});

	it('reads a list and a single value from an NQL binding', async () => {
		const orm = await blog();
		const lists = await orm.nql<{ titles: string[] }>`authors
			| where id >= ${961_001} and id <= ${961_005} | select id | bind a
a
			| select distinct posts.title as titles`.all();
		expect(lists.map(({ titles }) => titles).sort()).toEqual([
			[],
			['First'],
			['Other'],
		]);
		const names = await orm.nql<{ writer: string }>`posts
			| where id >= ${961_101} and id <= ${961_103} | select id, authorId | bind p
p
			| select distinct author.name as writer`.all();
		expect(names).toEqual([{ writer: 'Ana' }]);
	});
});
