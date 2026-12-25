/**
 * E2E coverage for NQL multi-mutation tag programs.
 *
 * These tests require the PostgreSQL Testcontainers setup used by test:e2e.
 */

import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createHookManager, createOrm, eq, nqlRaw } from '@dbsp/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	blogSchema,
	closeTestDb,
	createBlogSchema,
	dropBlogSchema,
	getTestAdapter,
	getTestPool,
	seedBlogData,
	sql,
} from './testkit/index.js';

describe('NQL multi-mutation tag programs', () => {
	const SCHEMA = 'nql_multi_mutation_e2e';

	beforeAll(async () => {
		await dropBlogSchema(SCHEMA);
		await createBlogSchema(SCHEMA);
		await seedBlogData(SCHEMA);
	});

	afterAll(async () => {
		await dropBlogSchema(SCHEMA);
		await closeTestDb();
	});

	it('runs mutation bindings and final mutation atomically with data-flow through typed CTEs', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const program = orm.nql<{
			id: number;
		}>`insert into posts set id = ${9100}, title = ${'NQL multi mutation'}, content = ${'created by #173 e2e'}, authorId = ${1}, published = ${false} | select id | bind new_post
update posts set published = ${true} where id in (new_post) | select id`;
		const dump = program.dump();
		const rows = await program.all();

		expect(dump.sequence).toHaveLength(2);
		expect(dump.sequence?.[1]?.sql).toContain(
			'WITH new_post(id) AS (SELECT NULL::integer AS id WHERE false)',
		);
		expect(dump.sequence?.[1]?.sql).not.toMatch(
			/WITH new_post\s+as\s+\(\s*insert/i,
		);
		expect(rows).toEqual([{ id: 9100 }]);

		const pool = await getTestPool();
		const persisted = await sql<{ published: boolean }>`
			SELECT published
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9100}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ published: true }]);
	});

	it('executes an empty table-derived mutation binding predicate without losing column type', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const program = orm.nql<{
			id: number;
		}>`update posts set published = ${true} where id = ${-9200} | select id | bind touched_posts
update posts set title = ${'empty binding should not update'} where id in (touched_posts) | select id`;
		const dump = program.dump();
		const rows = await program.all();

		expect(dump.sequence).toHaveLength(2);
		expect(dump.sequence?.[1]?.sql).toContain(
			'WITH touched_posts(id) AS (SELECT NULL::integer AS id WHERE false)',
		);
		expect(dump.sequence?.[1]?.sql).not.toContain('VALUES (NULL)');
		expect(rows).toEqual([]);
	});

	it('snapshots a read binding before an intervening mutation changes matching data', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9300}, ${'snapshot before'}, ${'read bind drift fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			id: number;
			title: string;
		}>`posts | where id = ${9300} | select id, title | bind original_post
update posts set title = ${'snapshot after'} where id = ${9300} | select id | bind changed
original_post | select id, title`.all();

		expect(rows).toEqual([{ id: 9300, title: 'snapshot before' }]);

		const persisted = await sql<{ title: string }>`
			SELECT title
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9300}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'snapshot after' }]);
	});

	it('keeps an empty read snapshot empty after a mutation creates matching state', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9301}, ${'empty snapshot before'}, ${'empty drift fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{ id: number }>`posts
			| where title = ${'empty snapshot after'}
			| select id
			| bind matching_posts
update posts set title = ${'empty snapshot after'} where id = ${9301} | select id | bind changed
matching_posts | select id`.all();

		expect(rows).toEqual([]);

		const persisted = await sql<{ title: string }>`
			SELECT title
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9301}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'empty snapshot after' }]);
	});

	it('preserves multi-row read snapshot order from ORDER BY', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES
				(${9302}, ${'ordered first'}, ${'ordered drift fixture'}, ${1}, ${false}),
				(${9303}, ${'ordered second'}, ${'ordered drift fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{ id: number }>`posts
			| where id >= ${9302} and id <= ${9303}
			| select id
			| order by id desc
			| bind ordered_posts
update posts set title = ${'ordered mutated'} where id = ${9302} | select id | bind changed
ordered_posts | select id`.all();

		expect(rows).toEqual([{ id: 9303 }, { id: 9302 }]);
	});

	it('uses the same pre-mutation read snapshot before and after a later mutation', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9304}, ${'before-and-after original'}, ${'before-and-after fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			id: number;
			title: string;
		}>`posts | where id = ${9304} | select id, title | bind original_post
update posts set content = ${'touched through original snapshot'} where id in (original_post | select id) | select id | bind before_touch
update posts set title = ${'before-and-after mutated'} where id = ${9304} | select id | bind changed
original_post | where id in (before_touch | select id) | select id, title`.all();

		expect(rows).toEqual([{ id: 9304, title: 'before-and-after original' }]);

		const persisted = await sql<{ title: string; content: string }>`
			SELECT title, content
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9304}
		`.execute(pool);
		expect(persisted.rows).toEqual([
			{
				title: 'before-and-after mutated',
				content: 'touched through original snapshot',
			},
		]);
	});

	it('snapshots an aliased column across an intervening mutation (#213 S1)', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9400}, ${'aliased before'}, ${'S1 fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			n: string;
		}>`posts | where id = ${9400} | select title as n | bind b
update posts set title = ${'CHANGED'} where id = ${9400} | select id | bind changed
b | select n`.all();

		expect(rows).toEqual([{ n: 'aliased before' }]);

		const persisted = await sql<{ title: string }>`
			SELECT title
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9400}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'CHANGED' }]);
	});

	it('materializes an empty synthetic anchor for a zero-row aliased read-bind snapshot (#213 S9)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			n: string;
		}>`posts | where id = ${-9401} | select title as n | bind b
update posts set title = ${'noop'} where id = ${-9401} | select id | bind changed
b | select n`.all();

		expect(rows).toEqual([]);
	});

	it('keeps the snapshot capture query schema-qualified and the CTE name unqualified under withSchema (#213 S8)', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9402}, ${'withSchema before'}, ${'S8 fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const program = orm.nql<{
			n: string;
		}>`posts | where id = ${9402} | select title as n | bind b
update posts set title = ${'withSchema after'} where id = ${9402} | select id | bind changed
b | select n`;
		const dump = program.dump();
		const rows = await program.all();

		// The snapshot capture query (compiled before any mutation runs) is a
		// plain physical-table SELECT, unaffected by the typed-anchor CTE path
		// — it must stay schema-qualified like every other physical query.
		expect(dump.sequence?.[0]?.sql).toContain(`FROM ${SCHEMA}.posts`);
		// The CTE/binding name 'b' must never be schema-qualified (existing
		// convention — proven here by successful execution: a wrongly
		// schema-qualified CTE reference would fail to resolve at all).
		expect(rows).toEqual([{ n: 'withSchema before' }]);

		const persisted = await sql<{ title: string }>`
			SELECT title
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9402}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'withSchema after' }]);
	});

	it('keeps a computed-expression read binding fail-loud across a mutation (#213 S5)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		await expect(
			orm.nql`posts | select id * 2 as double | bind b
update posts set title = ${'noop'} where id = ${1} | select id | bind changed
b | select double`.all(),
		).rejects.toThrow(
			/unsupported snapshot shape \(#186\).*computed-expression column 'double'/,
		);
	});

	// The binding `posts` has post 1 under author 1. The update moves it to author
	// 2 in the table, so a statement that reads the table answers with author 2.
	describe('a binding that a relation reads after a mutation (#2012)', () => {
		const captured = 'posts | select id, title, authorId | bind posts';
		const moved =
			'update posts set authorId = 2 where id = 1 | select id | bind moved';
		const run = async (...statements: string[]) => {
			const orm = createOrm({
				schema: blogSchema,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const undo = new Error('undo');
			let rows: unknown;
			await orm
				.transaction(async (trx) => {
					rows = await trx.nql`${nqlRaw(statements.join('\n'))}`.all();
					throw undo;
				})
				.catch((error: unknown) => {
					if (error !== undo) throw error;
				});
			return rows;
		};

		it.each<[string, string, unknown]>([
			[
				'a quantifier',
				'authors | where some(posts, id = 1) | select id',
				[{ id: 1 }],
			],
			[
				'a quantifier with an alias, under not',
				'authors | where not (some(posts as p, p.id = 1)) | select id',
				[{ id: 2 }],
			],
			['a path', 'authors | where posts.id = 1 | select id', [{ id: 1 }]],
			[
				'a relation on the way to another',
				'comments | where id = 1 and post.author.id = 1 | select id',
				[{ id: 1 }],
			],
			[
				'a subquery',
				'companies | where id in (authors | where some(posts, id = 1) | select id) | select id',
				[{ id: 1 }],
			],
			[
				'a condition after group by',
				'authors | group by id | where some(posts, id = 1) | select id',
				[{ id: 1 }],
			],
			[
				'a selected path',
				'comments | where id = 1 | select id, post.authorId',
				[{ id: 1, post: { authorId: 1 } }],
			],
			[
				'a selected path with several rows',
				'authors | where id = 2 | select id, posts.id',
				[{ id: 2, posts: [{ id: 3 }, { id: 5 }] }],
			],
			[
				'a joined path',
				'comments | where id = 1 | select id, post.authorId | flat',
				[{ id: 1, 'post.authorId': 1 }],
			],
			[
				'a selected case',
				"comments | where id = 1 | select id, case when post.authorId = 1 then 'one' else 'two' end as author",
				[{ id: 1, author: 'one' }],
			],
			[
				'the result of a selected case',
				'comments | where id = 1 | select id, case when id = 1 then (authors | where some(posts, id = 1) | select max(id)) else 0 end as author',
				[{ id: 1, author: 1 }],
			],
			[
				'the other result of a selected case',
				'comments | where id = 1 | select id, case when id = 2 then 0 else (authors | where some(posts, id = 1) | select max(id)) end as author',
				[{ id: 1, author: 1 }],
			],
			[
				'a selected subquery',
				'companies | select id, (authors | where some(posts, id = 1) | select max(id)) as author',
				[{ id: 1, author: 1 }],
			],
			[
				'the condition of an update',
				"update authors set name = 'z' where some(posts, id = 1) | select id",
				[{ id: 1 }],
			],
			[
				'the value of an update',
				"update comments set content = case when post.authorId = 1 then 'one' else 'two' end where id = 1 | select content",
				[{ content: 'one' }],
			],
			[
				'the condition of a delete',
				'delete from comments where id = 1 and post.authorId = 1 | select id',
				[{ id: 1 }],
			],
			[
				'a subquery of a delete',
				'delete from comments where id in (authors | where some(posts, id = 1) | select id) | select id',
				[{ id: 1 }],
			],
		])('reads the captured rows in %s', async (_, last, rows) => {
			expect(await run(captured, moved, last)).toEqual(rows);
		});

		it.each<[string, string, unknown]>([
			[
				'a quantifier',
				'c | where id = 1 and some(post, authorId = 1) | select id',
				[{ id: 1 }],
			],
			[
				'a selected path',
				'c | where id = 1 | select id, post.authorId',
				[{ id: 1, 'post.authorId': 1 }],
			],
		])('reads them from another binding, in %s', async (_, last, rows) => {
			expect(
				await run(
					captured,
					'comments | select id, postId | bind c',
					moved,
					last,
				),
			).toEqual(rows);
		});

		it.each([
			[
				'insert',
				'insert into companies from a where not (id in (authors | where some(posts, id = 1) | select id))',
				2,
			],
			[
				'upsert',
				'upsert into companies on id from a where id in (authors | where some(posts, id = 1) | select id)',
				1,
			],
		])('copies by the captured rows, in an %s', async (_, copy, id) => {
			expect(
				await run(
					captured,
					'authors | select id, name | bind a',
					moved,
					`${copy} | select id`,
				),
			).toEqual([{ id }]);
		});

		it('reads a captured count', async () => {
			expect(
				await run(
					'posts | where id < 10 | group by authorId | select authorId, count(*) as total | bind posts',
					'update posts set authorId = 2 where authorId = 1 | select authorId | bind moved',
					'authors | where some(posts, total = 3) | select id',
				),
			).toEqual([{ id: 1 }]);
		});

		it('keeps a computed column that is read before the write only', async () => {
			expect(
				await run(
					'posts | select id, authorId, id * 2 as double | bind posts',
					'authors | where some(posts, double = 2) | select id | bind a',
					moved,
					'a | select id',
				),
			).toEqual([{ id: 1 }]);
		});

		it.each<[string, string, unknown]>([
			['alone', 'authors | where some(posts, id < 3) | select id', [{ id: 2 }]],
			[
				'beside a condition that writes the name',
				'authors | where some(posts, id = 2) or id in (posts | select authorId) | select id',
				[{ id: 2 }],
			],
			[
				'beside a condition that finds nothing in the name',
				'authors | where some(posts, id = 1) or id in (posts | where id = 2 | select authorId) | select id',
				[{ id: 2 }],
			],
			[
				'in the condition of an update',
				"update authors set name = 'z' where some(posts, id < 3) | select id",
				[{ id: 2 }],
			],
			[
				'in the condition of an insert',
				'insert into companies from a where id in (authors | where some(posts, id = 1) | select id) | select id',
				[{ id: 2 }],
			],
		])('reads the rows a write returned, %s (#2068)', async (_, last, rows) => {
			expect(
				await run(
					'authors | select id, name | bind a',
					'update posts set authorId = 2 where id = 1 | select id, authorId | bind posts',
					last,
				),
			).toEqual(rows);
		});

		it('reads a binding it cannot capture after a write to another table', async () => {
			expect(
				await run(
					'posts | where id < 10 | group by authorId | select authorId, sum(id) as total | bind posts',
					"update comments set content = 'z' where id = 1 | select id | bind changed",
					'authors | where some(posts, total = 7) | select id',
				),
			).toEqual([{ id: 1 }]);
		});

		it('counts a write to a partition as a write to its table', async () => {
			const adapter = await getTestAdapter();
			const pool = await getTestPool();
			const name = `${SCHEMA}_partitions`;
			await sql.raw(`DROP SCHEMA IF EXISTS ${name} CASCADE`).execute(pool);
			await sql.raw(`CREATE SCHEMA ${name}`).execute(pool);
			try {
				await sql
					.raw(
						`CREATE TABLE ${name}.customers (id int PRIMARY KEY);
						CREATE TABLE ${name}.orders (id int PRIMARY KEY, customer_id int REFERENCES ${name}.customers) PARTITION BY RANGE (id);
						CREATE TABLE ${name}.recent_orders PARTITION OF ${name}.orders FOR VALUES FROM (1) TO (100);
						CREATE TABLE ${name}.lines (id int PRIMARY KEY, order_id int REFERENCES ${name}.orders ON DELETE CASCADE);
						CREATE TABLE ${name}.labels (id int PRIMARY KEY, order_id int REFERENCES ${name}.recent_orders ON DELETE CASCADE);
						CREATE TABLE ${name}.logs (id int PRIMARY KEY);
						INSERT INTO ${name}.customers VALUES (1);
						INSERT INTO ${name}.orders VALUES (1, 1);`,
					)
					.execute(pool);
				const orm = createOrm({
					model: await adapter.introspect({ schema: name }),
					adapter,
				}).withSchema(name);
				const after = (table: string) =>
					orm.nql`${nqlRaw(
						`orders | select id, customer_id, id * 2 as double | bind orders
delete from ${table} where id = 1 | select id | bind gone
customers | where some(orders, double = 2) | select id`,
					)}`.all();
				expect(await after('logs')).toEqual([{ id: 1 }]);
				await expect(after('recent_orders')).rejects.toThrow(
					'unsupported snapshot shape (#186)',
				);
				// The keys of other tables follow the rows, up and down the tree.
				for (const [read, table, reader] of [
					['lines', 'recent_orders', 'orders'],
					['labels', 'orders', 'recent_orders'],
				])
					await expect(
						orm.nql`${nqlRaw(
							`${read} | select id, order_id, id * 2 as double | bind ${read}
delete from ${table} where id = 1 | select id | bind gone
${reader} | where some(${read}, double = 2) | select id`,
						)}`.all(),
					).rejects.toThrow('unsupported snapshot shape (#186)');
			} finally {
				await sql.raw(`DROP SCHEMA ${name} CASCADE`).execute(pool);
			}
		});

		it('refuses a binding it cannot capture', async () => {
			await expect(
				run(
					'posts | select id, authorId, id * 2 as double | bind posts',
					moved,
					'authors | where some(posts, id = 1) | select id',
				),
			).rejects.toThrow(
				"NQL compilation failed: read binding referenced across a mutation: unsupported snapshot shape (#186): snapshotting currently supports only a direct single-table column projection; binding 'posts' has computed-expression column 'double', so it cannot be materialized - move the reference before the mutation, or bind the mutation RETURNING result.",
			);
		});
	});

	it('rolls back the whole program when a later mutation fails', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		await expect(
			orm.nql`insert into posts set id = ${9101}, title = ${'NQL rollback'}, content = ${'should not persist'}, authorId = ${1}, published = ${false} | select id | bind new_post
update posts set authorId = ${999999} where id in (new_post) | select id`.all(),
		).rejects.toThrow();

		const pool = await getTestPool();
		const persisted = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9101}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ count: '0' }]);
	});

	it('keeps no row of a program in which a later write names no relation', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		await expect(
			orm.nql`insert into posts set id = ${9102}, title = ${'NQL rollback'}, content = ${'should not persist'}, authorId = ${1}, published = ${false} | select id | bind new_post
delete from posts where missing.name = ${'A'}`.run(),
		).rejects.toThrow("'missing' is not a relation of table 'posts'.");

		const pool = await getTestPool();
		const persisted = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9102}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ count: '0' }]);
	});

	it('snapshots a transitive read-bind chained from another read-bind across a mutation (#213 S2)', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9500}, ${'S2 before'}, ${'S2 fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const program = orm.nql<{
			title: string;
		}>`posts | where id = ${9500} | select id, title | bind b1
b1 | select title | bind b2
update posts set title = ${'CHANGED'} where id = ${9500} | select id | bind changed
b2 | select title`;
		const dump = program.dump();
		const rows = await program.all();

		expect(rows).toEqual([{ title: 'S2 before' }]);
		// b2's snapshot-capture statement embeds b1's CTE (read-bind CTEs
		// always emit — #173) — b2 is chained FROM b1, never re-derived from
		// the physical `posts` table directly.
		const b2Step = dump.sequence?.find((step) => step.bindName === 'b2');
		expect(b2Step?.sql).toContain('WITH b1(');

		const persisted = await sql<{ title: string }>`
			SELECT title
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9500}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'CHANGED' }]);
	});

	it('keeps a transitive read-bind chain inline when it never crosses a mutation (#213 S2 sibling)', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES (${9501}, ${'S2 sibling inline'}, ${'S2 sibling fixture'}, ${1}, ${false})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		// Same b1 -> b2 read-bind chain as S2, but with NO trailing cross-
		// mutation reference to b2 — the conditional snapshot path stays
		// OFF, and the chain compiles/executes inline (never a typed empty
		// anchor CTE).
		const program = orm.nql<{
			title: string;
		}>`posts | where id = ${9501} | select id, title | bind b1
b1 | select title | bind b2
b2 | select title | bind b2_check
update posts set title = ${'noop'} where id = ${9501} | select id`;
		const dump = program.dump();
		const rows = await program.all();

		const allSql = (dump.sequence ?? []).map((step) => step.sql).join('\n');
		expect(allSql).not.toContain('NULL::');
		expect(rows).toEqual([{ id: 9501 }]);
	});

	it('snapshots a transitive read-bind chained from a mutation-RETURNING bind across a mutation (#213 S3)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const program = orm.nql<{
			title: string;
		}>`insert into posts set id = ${9600}, title = ${'S3 first'}, content = ${'S3 fixture'}, authorId = ${1}, published = ${false} | select id, title | bind m
m | select title | bind b
update posts set title = ${'S3 second'} where id = ${9600} | select id | bind changed
b | select title`;
		const rows = await program.all();

		// b reflects the FIRST mutation's RETURNING rows, not the second
		// mutation's effect.
		expect(rows).toEqual([{ title: 'S3 first' }]);

		const pool = await getTestPool();
		const persisted = await sql<{ title: string }>`
			SELECT title
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE id = ${9600}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'S3 second' }]);
	});

	it('round-trips an aliased mutation RETURNING binding with the source column value (#217 S1/S8)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const program = orm.nql<{
			body: string;
		}>`insert into posts set id = ${9710}, title = ${'S1 title'}, content = ${'S1 content'}, authorId = ${1}, published = ${false} | select content as body | bind m
m | select body`;
		const dump = program.dump();
		const rows = await program.all();
		const allSql = (dump.sequence ?? []).map((step) => step.sql).join('\n');

		expect(rows).toEqual([{ body: 'S1 content' }]);
		expect(allSql).toMatch(
			/RETURNING\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?posts\.content AS body/,
		);
		expect(allSql).not.toMatch(
			/RETURNING\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?posts\.body AS body/,
		);
	});

	it('returns the source column when an alias collides with a real column (#217 S2)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			title: string;
		}>`insert into posts set id = ${9711}, title = ${'S2 title'}, content = ${'S2 content'}, authorId = ${1}, published = ${false} | select content as title | bind m
m | select title`.all();

		expect(rows).toEqual([{ title: 'S2 content' }]);
	});

	it('keeps mutation RETURNING * behavior unchanged (#217 S7)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			id: number;
			title: string;
		}>`insert into posts set id = ${9712}, title = ${'S7 title'}, content = ${'S7 content'}, authorId = ${1}, published = ${false} | select * | bind m
m | select id, title`.all();

		expect(rows).toEqual([{ id: 9712, title: 'S7 title' }]);
	});

	it('supports swapped mutation RETURNING aliases with distinct source values (#217 S9)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			content: string;
			title: string;
		}>`insert into posts set id = ${9713}, title = ${'S9 title'}, content = ${'S9 content'}, authorId = ${1}, published = ${false} | select title as content, content as title | bind m
m | select content, title`.all();

		expect(rows).toEqual([{ content: 'S9 title', title: 'S9 content' }]);
	});

	it('snapshots a transitive read-bind sourced from an aliased mutation-RETURNING binding (#213 S11 lift)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		// #217 §3.5 lift: 'b' (transitive from the aliased mutation-bind 'm', whose
		// 'who' is now typed by its SOURCE column `title`) is accepted across the
		// intervening update. The read-bind is snapshotted at its source position,
		// so `b | select who` after the update returns the PRE-mutation value —
		// while the update itself still persists against the real table.
		const rows = await orm.nql<{
			who: string;
		}>`insert into posts set id = ${9700}, title = ${'S11'}, content = ${'S11 fixture'}, authorId = ${1}, published = ${false} | select title as who | bind m
m | select who | bind b
update posts set title = ${'S11 changed'} where id = ${9700} | select id | bind changed
b | select who`.all();

		expect(rows).toEqual([{ who: 'S11' }]);

		const pool = await getTestPool();
		const persisted = await sql<{ title: string }>`
			SELECT title FROM ${sql.ref(SCHEMA)}.posts WHERE id = ${9700}
		`.execute(pool);
		expect(persisted.rows).toEqual([{ title: 'S11 changed' }]);
	});

	it('snapshots a count(*) aggregate column across an intervening mutation, matching live count(*) semantics (#213 S4)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		// Baseline: what a live (non-binding) count(*) looks like through the
		// ORM, to compare JS value types/representation against the
		// snapshot-materialized value below (PG bigint semantics).
		const live = await orm.nql<{
			total: number | bigint | string;
		}>`posts | select count(*) as total`.all();

		const rows = await orm.nql<{
			total: number | bigint | string;
		}>`posts | select count(*) as total | bind b
insert into posts set id = ${9800}, title = ${'S4'}, content = ${'S4 fixture'}, authorId = ${1}, published = ${false} | select id | bind created
b | select total`.all();

		expect(rows).toHaveLength(1);
		expect(typeof rows[0]?.total).toBe(typeof live[0]?.total);
		expect(rows[0]?.total).toEqual(live[0]?.total);

		const pool = await getTestPool();
		const persisted = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM ${sql.ref(SCHEMA)}.posts
		`.execute(pool);
		// The insert IS visible in a fresh direct count — proving the
		// binding's snapshot value is the PRE-mutation total, not the
		// post-mutation one.
		expect(Number(persisted.rows[0]?.count)).toBe(Number(rows[0]?.total) + 1);
	});

	it('filters on a count(*) bound before a mutation with its bigint value (#1733)', async () => {
		const pool = await getTestPool();
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES
				(${9810}, ${'counted'}, ${'a'}, ${1}, ${true}),
				(${9811}, ${'counted'}, ${'b'}, ${1}, ${true}),
				(${9812}, ${'counted'}, ${'c'}, ${1}, ${true})
		`.execute(pool);
		const submitted: unknown[] = [];
		const onAcquire = (client: { query: unknown }) => {
			const original = client.query as (...args: unknown[]) => unknown;
			client.query = (...args: unknown[]) => {
				submitted.push(args);
				return original.apply(client, args);
			};
			restore.push(() => {
				client.query = original;
			});
		};
		const restore: (() => void)[] = [];
		pool.on('acquire', onAcquire);
		try {
			const rows =
				await orm.nql`posts | where title = ${'counted'} | select count(*) as total | bind b
insert into posts set id = ${9813}, title = ${'counted'}, content = ${'d'}, authorId = ${1}, published = ${true} | select id | bind created
b | where total = 3 | select total`.all();
			expect(rows).toStrictEqual([{ total: 3n }]);
			const stored = await sql<{ id: number }>`
				SELECT id FROM ${sql.ref(SCHEMA)}.posts WHERE title = ${'counted'} ORDER BY id
			`.execute(pool);
			expect(stored.rows).toEqual([
				{ id: 9810 },
				{ id: 9811 },
				{ id: 9812 },
				{ id: 9813 },
			]);
			const snapshot = submitted
				.map(
					(args) =>
						(args as unknown[])[0] as { text?: string; values?: unknown[] },
				)
				.filter((query) => query.text?.startsWith('WITH b'));
			expect(
				snapshot.map(({ text, values }) => ({ text, values })),
			).toStrictEqual([
				{
					text: 'WITH b(total) AS (SELECT NULL::bigint AS total WHERE false UNION ALL VALUES (CAST($1 AS bigint))) SELECT b.total FROM b WHERE b.total = $2',
					values: [3n, 3],
				},
			]);
		} finally {
			pool.off('acquire', onAcquire);
			for (const undo of restore) undo();
		}
	});

	it('keeps a sum(...) aggregate read binding fail-loud across a mutation (#213 S6)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		await expect(
			orm.nql`posts | select sum(id) as t | bind b
update posts set title = ${'noop'} where id = ${1} | select id | bind changed
b | select t`.all(),
		).rejects.toThrow(
			/unsupported snapshot shape \(#186\).*binding 'b' has aliased\/computed\/aggregate columns/,
		);
	});

	it('snapshots a grouped field + count(*) aggregate across an intervening mutation (#213 S10)', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.posts (id, title, content, author_id, published)
			VALUES
				(${9900}, ${'S10 a'}, ${'S10 grouped-count fixture'}, ${1}, ${false}),
				(${9901}, ${'S10 b'}, ${'S10 grouped-count fixture'}, ${1}, ${true})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			published: boolean;
			n: number | bigint | string;
		}>`posts | where content = ${'S10 grouped-count fixture'} | group by published | select published, count(*) as n | bind b
insert into posts set id = ${9902}, title = ${'S10 c'}, content = ${'S10 grouped-count fixture'}, authorId = ${1}, published = ${false} | select id | bind created
b | select published, n`.all();

		const byPublished = new Map(
			rows.map((row) => [row.published, Number(row.n)]),
		);
		// PRE-mutation grouping: exactly one row per boolean group, from the
		// two seeded rows only — the third (published = false) inserted by
		// the intervening mutation must NOT bump the `false` group from 1 to
		// 2.
		expect(byPublished.get(false)).toBe(1);
		expect(byPublished.get(true)).toBe(1);

		const persistedCount = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM ${sql.ref(SCHEMA)}.posts
			WHERE content = ${'S10 grouped-count fixture'}
		`.execute(pool);
		// Confirms the mutation DID persist a third matching row — proving
		// the snapshot's n=1 for `published=false` is genuinely pre-mutation,
		// not an accidental match.
		expect(Number(persistedCount.rows[0]?.count)).toBe(3);
	});

	/**
	 * An ORM on its own pool whose connections record the SQL they receive,
	 * and hooks recording what they see.
	 */
	const recordedOrm = (
		hooks: ReturnType<typeof createHookManager>,
		// Receives 'sql:select' for each read statement, beside the hook events.
		trace?: string[],
		compileTrace?: string[],
	) => {
		const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
		const statements: string[] = [];
		// Each new connection records the SQL it receives.
		pool.on('connect', (client) => {
			const query = client.query.bind(client) as (
				...args: unknown[]
			) => unknown;
			(client as unknown as { query: unknown }).query = (
				...args: unknown[]
			) => {
				const first = args[0];
				const text =
					typeof first === 'string'
						? first
						: String((first as { text?: string }).text);
				statements.push(text);
				if (
					trace &&
					/^\s*(WITH\b[\s\S]*\bSELECT\b|SELECT\b)/i.test(text) &&
					!/\b(INSERT|UPDATE|DELETE)\b/i.test(text)
				)
					trace.push('sql:select');
				return query(...args);
			};
		});
		const adapter = createPgAdapter(pool, {
			model: blogSchema.model,
			dbCasing: 'snake_case',
		});
		if (compileTrace !== undefined) {
			const withSchema = adapter.withSchema.bind(adapter);
			vi.spyOn(adapter, 'withSchema').mockImplementation((schemaName) => {
				const scoped = withSchema(schemaName);
				if (scoped.transaction === undefined)
					throw new Error('Expected a transactional adapter');
				const transaction = scoped.transaction.bind(scoped);
				vi.spyOn(scoped, 'transaction').mockImplementation((run, options) =>
					transaction(async (tx) => {
						const compile = tx.compile.bind(tx);
						const compilation = vi
							.spyOn(tx, 'compile')
							.mockImplementation((plan, compileOptions) => {
								if ('query' in plan && plan.query !== undefined)
									compileTrace.push(`compile:${plan.query.from}`);
								return compile(plan, compileOptions);
							});
						try {
							return await run(tx);
						} finally {
							compilation.mockRestore();
						}
					}, options),
				);
				return scoped;
			});
		}
		const orm = createOrm({ schema: blogSchema, adapter, hooks }).withSchema(
			SCHEMA,
		);
		return { orm, pool, statements };
	};
	const eventHooks = (events: string[]) =>
		createHookManager()
			.beforeQuery((ctx) => {
				events.push(
					`beforeQuery:${ctx.table}:${ctx.resultType}:${ctx.inTransaction === true}:${ctx.fixed === true}`,
				);
				return ctx;
			})
			.observeAfterQuery((ctx) => {
				events.push(
					`observeAfterQuery:${ctx.table}:${ctx.resultType}:${ctx.inTransaction === true}:${ctx.fixed === true}`,
				);
			})
			.afterQuery((ctx, rows) => {
				events.push(
					`afterQuery:${ctx.table}:${ctx.resultType}:${ctx.inTransaction === true}:${ctx.fixed === true}`,
				);
				return rows;
			})
			.beforeMutation((ctx) => {
				events.push(`beforeMutation:${ctx.table}`);
				return ctx;
			})
			.afterMutation((ctx, rows) => {
				events.push(`afterMutation:${ctx.table}`);
				return rows;
			});

	it('runs the query hooks for each read step of a program', async () => {
		const events: string[] = [];
		const { orm, pool } = recordedOrm(eventHooks(events), events);
		const hookEvents = () =>
			events.filter((event) => !event.startsWith('sql:'));
		try {
			const fourSteps = (id: number) =>
				orm.nql<{
					title: string;
				}>`insert into posts set id = ${id}, title = ${'hooks first'}, content = ${'hooks fixture'}, authorId = ${1}, published = ${false} | select id, title | bind m
m | select title | bind b
update posts set title = ${'hooks second'} where id = ${id} | select id | bind changed
b | select title`;
			expect(await fourSteps(98500).all()).toEqual([{ title: 'hooks first' }]);
			// Each read step's beforeQuery runs before its SELECT is sent.
			expect(
				events.filter(
					(event) => event.startsWith('beforeQuery') || event === 'sql:select',
				),
			).toEqual([
				'beforeQuery:m:all:true:true',
				'sql:select',
				'beforeQuery:b:all:true:true',
				'sql:select',
			]);
			const triple = (table: string, resultType: string) => [
				`beforeQuery:${table}:${resultType}:true:true`,
				`observeAfterQuery:${table}:${resultType}:true:true`,
				`afterQuery:${table}:${resultType}:true:true`,
			];
			const mutation = ['beforeMutation:posts', 'afterMutation:posts'];
			expect(hookEvents()).toEqual([
				...mutation,
				...triple('m', 'all'),
				...mutation,
				...triple('b', 'all'),
			]);
			events.length = 0;
			expect(await fourSteps(98501).first()).toEqual({ title: 'hooks first' });
			expect(hookEvents()).toEqual([
				...mutation,
				...triple('m', 'all'),
				...mutation,
				...triple('b', 'first'),
			]);
			events.length = 0;
			await orm.nql`posts | where id = ${1} | select id | bind src
insert into posts set id = ${98502}, title = ${'hooks third'}, content = ${'hooks fixture'}, authorId = ${1}, published = ${false} | select id | bind ins
update posts set published = ${true} where id in (src | select id) | select id`.all();
			expect(hookEvents()).toEqual([
				...triple('posts', 'all'),
				...mutation,
				...mutation,
			]);
			events.length = 0;
			await orm.nql`posts | where id = ${1} | select id | bind src
update posts set published = ${true} where id in (src | select id) | select id`.all();
			expect(hookEvents()).toEqual(mutation);
		} finally {
			await pool.end();
		}
	});

	it('feeds a binding the rows its statement read', async () => {
		for (const [index, transform] of [
			(_rows: unknown[]) => [{ title: 'HOOKED' }],
			(rows: unknown[]) => {
				rows[0] = { title: 'HOOKED' };
				return undefined;
			},
		].entries()) {
			// The second transform replaces a row and returns nothing.
			const transformed: string[] = [];
			const hooks = createHookManager().afterQuery((ctx, rows) => {
				transformed.push(ctx.table);
				return ctx.table === 'm'
					? (transform(rows as unknown[]) as unknown as typeof rows)
					: rows;
			});
			const { orm, pool } = recordedOrm(hooks);
			try {
				const id = 98510 + index;
				expect(
					await orm.nql<{
						title: string;
					}>`insert into posts set id = ${id}, title = ${'sql value'}, content = ${'hooks fixture'}, authorId = ${1}, published = ${false} | select id, title | bind m
m | select title | bind b
update posts set title = ${'later'} where id = ${id} | select id | bind changed
b | select title`.all(),
				).toEqual([{ title: 'sql value' }]);
				// The transformer ran on the snapshot m and on the final read.
				expect(transformed).toEqual(['m', 'b']);
			} finally {
				await pool.end();
			}
		}
	});

	it("returns the final read's afterQuery result from a program", async () => {
		const { orm, pool } = recordedOrm(
			createHookManager().afterQuery((ctx, rows) =>
				ctx.table === 'b'
					? ([{ title: 'T1' }, { title: 'T2' }] as unknown as typeof rows)
					: rows,
			),
		);
		try {
			const program = (id: number) =>
				orm.nql<{
					title: string;
				}>`insert into posts set id = ${id}, title = ${'sql'}, content = ${'hooks fixture'}, authorId = ${1}, published = ${false} | select id, title | bind m
m | select title | bind b
update posts set title = ${'later'} where id = ${id} | select id | bind changed
b | select title`;
			expect(await program(98540).all()).toEqual([
				{ title: 'T1' },
				{ title: 'T2' },
			]);
			expect(await program(98541).first()).toEqual({ title: 'T1' });
		} finally {
			await pool.end();
		}
	});

	it('rolls a program back when its read step afterQuery throws', async () => {
		const failure = new Error('after failed');
		const { orm, pool, statements } = recordedOrm(
			createHookManager().afterQuery((ctx, rows) => {
				if (ctx.intent.from === 'b') throw failure;
				return rows;
			}),
		);
		try {
			await expect(
				orm.nql`insert into posts set id = ${98530}, title = ${'kept'}, content = ${'hooks fixture'}, authorId = ${1}, published = ${false} | select id, title | bind m
m | select title | bind b
update posts set title = ${'updated'} where id = ${98530} | select id | bind changed
b | select title`.all(),
			).rejects.toBe(failure);
			// The INSERT reached the database before the rollback.
			expect(statements.some((text) => /^\s*INSERT/i.test(text))).toBe(true);
			const persisted = await sql<{ n: number }>`
				SELECT count(*)::int AS n FROM ${sql.ref(SCHEMA)}.posts WHERE id = ${98530}
			`.execute(await getTestPool());
			expect(persisted.rows).toEqual([{ n: 0 }]);
		} finally {
			await pool.end();
		}
	});

	it('refuses changed program read steps and rolls back earlier writes', async () => {
		const program = (orm: ReturnType<typeof recordedOrm>['orm'], id: number) =>
			orm.nql`insert into posts set id = ${id}, title = ${'kept'}, content = ${'hooks fixture'}, authorId = ${1}, published = ${false} | select id, title | bind m
m | select title | bind b
update posts set title = ${'updated'} where id = ${id} | select id | bind changed
b | select title`.all();

		for (const [failAt, id] of [
			['m', 98520],
			['b', 98523],
		] as const) {
			const events: string[] = [];
			const narrowed = recordedOrm(
				createHookManager()
					.beforeQuery((ctx) => {
						events.push(`before:${ctx.table}`);
						if (ctx.table === failAt)
							return {
								...ctx,
								intent: { ...ctx.intent, where: eq('title', 'other') },
							};
						return ctx;
					})
					.beforeQuery((ctx) => {
						events.push(`next:${ctx.table}`);
					})
					.observeAfterQuery((ctx) => {
						events.push(`observe:${ctx.table}`);
					})
					.afterQuery((ctx, rows) => {
						events.push(`after:${ctx.table}`);
						return rows;
					})
					.onError((ctx) => {
						events.push(`error:${ctx.table}:${ctx.phase}:${ctx.inTransaction}`);
						return ctx.error;
					}),
				events,
				events,
			);
			try {
				await expect(program(narrowed.orm, id)).rejects.toHaveProperty(
					'message',
					'beforeQuery cannot replace intent on a fixed NQL program read step. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.',
				);
				expect(events).toEqual([
					...(failAt === 'b'
						? [
								'before:m',
								'next:m',
								'compile:m',
								'sql:select',
								'observe:m',
								'after:m',
							]
						: []),
					`before:${failAt}`,
					`error:${failAt}:beforeQuery:true`,
				]);
				const insert = narrowed.statements.findIndex((text) =>
					/^\s*INSERT\b/i.test(text),
				);
				const rollback = narrowed.statements.findIndex((text) =>
					/^\s*ROLLBACK\s*;?\s*$/i.test(text),
				);
				expect(insert).toBeGreaterThanOrEqual(0);
				expect(rollback).toBeGreaterThan(insert);
				expect(
					narrowed.statements.some((text) => /^\s*UPDATE\b/i.test(text)),
				).toBe(failAt === 'b');
			} finally {
				await narrowed.pool.end();
			}
		}

		const unhooked = recordedOrm(createHookManager());
		const guarded = recordedOrm(
			createHookManager().beforeQuery((ctx) =>
				ctx.fixed
					? undefined
					: { ...ctx, intent: { ...ctx.intent, where: eq('title', 'other') } },
			),
		);
		try {
			expect(await program(unhooked.orm, 98521)).toEqual([{ title: 'kept' }]);
			expect(await program(guarded.orm, 98522)).toEqual([{ title: 'kept' }]);
			expect(guarded.statements).toEqual(unhooked.statements);
			const persisted = await sql<{ id: number; title: string }>`
				SELECT id, title FROM ${sql.ref(SCHEMA)}.posts
				WHERE id IN (98520, 98521, 98522, 98523) ORDER BY id
			`.execute(await getTestPool());
			expect(persisted.rows).toEqual([
				{ id: 98521, title: 'updated' },
				{ id: 98522, title: 'updated' },
			]);
		} finally {
			await unhooked.pool.end();
			await guarded.pool.end();
		}
	});
});
