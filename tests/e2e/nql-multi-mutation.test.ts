/**
 * E2E coverage for NQL multi-mutation tag programs.
 *
 * These tests require the PostgreSQL Testcontainers setup used by test:e2e.
 */

import {
	createPgAdapter,
	DEFAULT_REDACTION_PATTERNS,
	redactParams,
} from '@dbsp/adapter-pgsql';
import { createHookManager, createOrm, eq, not, ref, schema } from '@dbsp/core';
import pg, { type Connection, type PoolClient } from 'pg';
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

	it('reads the rows that a write added to a relation of a binding (#2140)', async () => {
		const pool = await getTestPool();
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.authors (id, name, email)
			VALUES (${9470}, ${'Writer'}, ${'writer@example.com'})
		`.execute(pool);
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(SCHEMA);

		const rows = await orm.nql<{
			id: number;
			posts: { id: number; title: string }[];
		}>`authors | where id = ${9470} | select id | bind writers
insert into posts set id = ${9470}, title = ${'just written'}, content = ${'new'}, authorId = ${9470}, published = ${false} | select id | bind new_post
writers | select id, posts.*`.all();

		expect(
			rows.map(({ id, posts }) => ({
				id,
				posts: posts.map((post) => [post.id, post.title]),
			})),
		).toEqual([{ id: 9470, posts: [[9470, 'just written']] }]);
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
					text: 'WITH b(total) AS (SELECT NULL::bigint AS total WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 bigint)) SELECT b.total FROM b WHERE b.total = $2',
					values: ['[{"c0":"3"}]', 3],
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

describe('rows of a bind in a later statement (#2181, #2183)', () => {
	const SCOPE = 'bind_rows';
	/** One column for each value: its type, its model type and its text. */
	const VALUES: Record<string, readonly [string, string, string | null]> = {
		at: ['timestamptz', 'timestamp', '2024-01-01 00:00:00.123456+00'],
		at_bc: ['timestamp', 'timestamp', '0044-03-15 12:00:00.5 BC'],
		at_infinity: ['timestamptz', 'timestamp', 'infinity'],
		day: ['date', 'date', '0044-03-15 BC'],
		day_infinity: ['date', 'date', '-infinity'],
		doc: ['jsonb', 'json', '{"d": 1.10, "n": 9007199254740993}'],
		doc_null: ['jsonb', 'json', 'null'],
		raw_doc: ['json', 'json', '{"a" : 1,  "a":2, "z":"\\u0000"}'],
		doc_domain: [`${SCOPE}.doc_domain`, 'json', '{"n": 9007199254740993}'],
		at_domain: [
			`${SCOPE}.at_domain`,
			'timestamp',
			'2024-01-01 00:00:00.123456+00',
		],
		tags_domain: [`${SCOPE}.tags_domain`, 'text', '{a,NULL,"NULL"}'],
		mood: [`${SCOPE}.mood`, 'text', "it's ok"],
		pair: [`${SCOPE}.pair`, 'text', '(1,"x ""y"", (z)")'],
		pairs: [`${SCOPE}.pair[]`, 'text', '{"(1,a)","(2,)"}'],
		tags: ['text[]', 'text', '{a,NULL,"NULL","q\\"\\\\"}'],
		numbers: ['integer[]', 'text', '[0:1]={1,2}'],
		empty_list: ['integer[]', 'text', '{}'],
		bytes: ['bytea', 'text', '\\x00ff5c27'],
		note: ['text', 'text', `q'"\\ é 漢 \n\t,{}`],
		word: ['text', 'text', 'NULL'],
		empty: ['text', 'text', ''],
		missing: ['text', 'text', null],
		span: ['int4range', 'text', '[1,5)'],
		spans: ['int4multirange', 'text', '{[1,3),[5,7)}'],
		period: ['tstzrange', 'text', '["2024-01-01 00:00:00.123456+00",)'],
		ratio: ['double precision', 'number', '0.30000000000000004'],
		not_a_number: ['double precision', 'number', 'NaN'],
		amount: ['numeric(20,2)', 'text', '12345678901234567.10'],
		big: ['bigint', 'text', '9223372036854775807'],
		lapse: ['interval', 'text', '1 mon -3 days +00:00:00.000001'],
		code: ['uuid', 'text', '00000000-0000-0000-0000-000000000001'],
		bits: ['bit(3)', 'text', '101'],
		yes: ['boolean', 'boolean', 'true'],
		padded: ['char(5)', 'text', '  ab'],
		price: ['money', 'text', '$12.50'],
		host: ['inet', 'text', '10.0.0.1/8'],
		words: ['tsvector', 'text', "'a':1 'b':2"],
	};
	const NAMES = Object.keys(VALUES);
	const SOURCES = ['write', 'kept read'] as const;
	const id = { type: 'integer', primaryKey: true } as const;
	const valueColumns = Object.fromEntries(
		Object.entries(VALUES).map(([name, [dbType, type]]) => [
			name,
			{ type, dbType, nullable: true },
		]),
	) as Record<string, { type: 'text'; dbType: string; nullable: true }>;
	const narrow = {
		id,
		word: { type: 'text', dbType: 'varchar(5)' },
		letters: { type: 'text', dbType: 'char(3)' },
		bits: { type: 'text', dbType: 'bit(3)' },
		amount: { type: 'text', dbType: 'numeric(6,2)' },
	} as const;
	const definition = schema({
		events: { id, label: 'text', ...valueColumns },
		old_events: { id, ...valueColumns },
		narrow_events: { ...narrow, label: 'text' },
		narrow_copies: narrow,
		audit: { id, zone: 'text' },
		numbers: { id, label: 'text' },
	});
	let pool: pg.Pool;

	beforeAll(async () => {
		pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
		const columns = Object.entries(VALUES)
			.map(([name, [dbType]]) => `${name} ${dbType}`)
			.join(', ');
		await pool.query(`DROP SCHEMA IF EXISTS ${SCOPE} CASCADE;
			CREATE SCHEMA ${SCOPE};
			CREATE TYPE ${SCOPE}.mood AS ENUM ('it''s ok');
			CREATE TYPE ${SCOPE}.pair AS (a integer, b text);
			CREATE FUNCTION ${SCOPE}.pair_of(text) RETURNS ${SCOPE}.pair LANGUAGE sql
				AS $$ SELECT ROW(0, 'cast')::${SCOPE}.pair $$;
			CREATE CAST (text AS ${SCOPE}.pair) WITH FUNCTION ${SCOPE}.pair_of(text);
			CREATE DOMAIN ${SCOPE}.doc_domain AS jsonb;
			CREATE DOMAIN ${SCOPE}.at_domain AS timestamptz;
			CREATE DOMAIN ${SCOPE}.tags_domain AS text[];
			CREATE TABLE ${SCOPE}.events(id integer PRIMARY KEY, label text, ${columns});
			CREATE TABLE ${SCOPE}.old_events(id integer PRIMARY KEY, ${columns});
			CREATE TABLE ${SCOPE}.narrow_events(id integer PRIMARY KEY, word text, letters text, bits varbit, amount numeric, label text);
			CREATE TABLE ${SCOPE}.narrow_copies(id integer PRIMARY KEY, word text, letters text, bits varbit, amount numeric);
			CREATE TABLE ${SCOPE}.numbers(id integer PRIMARY KEY, label text);
			CREATE TABLE ${SCOPE}.audit(id integer PRIMARY KEY, zone text);
			CREATE FUNCTION ${SCOPE}.move_zone() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN PERFORM pg_catalog.set_config('TimeZone', NEW.zone, true); RETURN NEW; END $$;
			CREATE TRIGGER move_zone BEFORE UPDATE ON ${SCOPE}.audit
				FOR EACH ROW EXECUTE FUNCTION ${SCOPE}.move_zone()`);
	});

	beforeEach(async () => {
		await pool.query(
			`RESET ALL; TRUNCATE ${SCOPE}.events, ${SCOPE}.old_events, ${SCOPE}.narrow_events, ${SCOPE}.narrow_copies, ${SCOPE}.numbers, ${SCOPE}.audit`,
		);
		await pool.query('SET TimeZone = UTC');
		await pool.query(
			`INSERT INTO ${SCOPE}.events(id, label, ${NAMES.join(', ')}) VALUES (1, 'old', ${NAMES.map((_, index) => `$${index + 1}`).join(', ')})`,
			NAMES.map((name) => VALUES[name]?.[2]),
		);
		await pool.query(`INSERT INTO ${SCOPE}.audit VALUES (1, 'old')`);
	});

	afterAll(async () => {
		await pool.query(`DROP SCHEMA IF EXISTS ${SCOPE} CASCADE`);
		await pool.end();
	});

	const boundOrm = (hooks?: ReturnType<typeof createHookManager>) =>
		createOrm({
			schema: definition,
			adapter: createPgAdapter(pool, {
				model: definition.model,
				schemaName: SCOPE,
			}),
			...(hooks && { hooks }),
		}).withSchema(SCOPE);
	type BoundOrm = ReturnType<typeof boundOrm>;
	const run = (
		orm: BoundOrm,
		text: string,
	): Promise<Record<string, unknown>[]> =>
		orm
			.nql<Record<string, unknown>>(
				Object.assign([text], { raw: [text] }) as TemplateStringsArray,
			)
			.all();
	/** The statements that give `w` its rows and write before the last one. */
	const produce = (
		source: (typeof SOURCES)[number],
		columns: string,
		table = 'events',
	) =>
		source === 'write'
			? `update ${table} set label = 'new' where id > 0 | select ${columns} | bind w\n`
			: `${table} | select ${columns} | bind w\nupdate ${table} set label = 'new' where id > 0 | select id | bind touched\n`;
	const texts = async (table: string, names = NAMES) =>
		(
			await pool.query(
				`SELECT ${['id', ...names.map((name) => `${name}::text`)].join(', ')} FROM ${SCOPE}.${table} ORDER BY id`,
			)
		).rows;
	const stored = Object.fromEntries(
		NAMES.map((name) => [name, VALUES[name]?.[2]]),
	);
	const labels = async () =>
		(await pool.query(`SELECT id, label FROM ${SCOPE}.events ORDER BY id`))
			.rows;
	const DATE_STYLE_REFUSAL = (column: string) =>
		`Invalid NQL binding w.${column}: the DateStyle of the session is not ISO, so a later statement can read another date. Run SET datestyle = 'ISO', or leave this column out of the bind`;

	it.each(SOURCES)(
		'reads 20 000 rows of a %s from one parameter',
		async (source) => {
			await pool.query(
				`INSERT INTO ${SCOPE}.numbers SELECT n, 'n' || n FROM pg_catalog.generate_series(1, 20000) n`,
			);
			const sent: (readonly unknown[])[] = [];
			const orm = boundOrm(
				createHookManager().observeAfterQuery((context) => {
					sent.push(context.parameters ?? []);
				}),
			);
			expect(
				await run(
					orm,
					`${produce(source, 'id, label', 'numbers')}w | where id = 7 or id = 19999 | select id | order by id desc`,
				),
			).toStrictEqual([{ id: 19999 }, { id: 7 }]);
			const params = sent.at(-1) as [string, ...unknown[]];
			expect(params.slice(1)).toStrictEqual([7, 19999]);
			const rows = JSON.parse(params[0]) as Record<string, unknown>[];
			expect(rows).toHaveLength(20000);
			expect(rows.find((row) => row.c0 === '7')).toStrictEqual({
				c0: '7',
				c1: source === 'write' ? 'new' : 'n7',
			});
		},
	);

	it('names the bind whose rows are longer than one JavaScript string', async () => {
		const { stringify } = JSON;
		const spy = vi
			.spyOn(JSON, 'stringify')
			.mockImplementation((value: unknown, ...rest: unknown[]) => {
				if (Array.isArray(value) && Object.hasOwn(Object(value[0]), 'c0'))
					throw new RangeError('Invalid string length');
				return Reflect.apply(stringify, JSON, [value, ...rest]);
			});
		try {
			await expect(
				run(boundOrm(), `${produce('write', 'id, note')}w | select id`),
			).rejects.toMatchObject({
				name: 'InvalidOperationError',
				message:
					'Invalid NQL binding w: its rows are longer than one JavaScript string, about 536 million UTF-16 code units. Bind fewer columns or rows, or copy rows with one insert ... from statement',
			});
		} finally {
			spy.mockRestore();
		}
		expect(await labels()).toStrictEqual([{ id: 1, label: 'old' }]);
	});

	it.each(
		SOURCES.flatMap((source) =>
			(['on', 'off'] as const).map((nulls) => ({ source, nulls })),
		),
	)(
		'stores every value of a $source as PostgreSQL returned it, array_nulls $nulls',
		async ({ source, nulls }) => {
			await pool.query(`SET array_nulls = ${nulls}`);
			// With row 1, one column holds NULL, an empty text and the text NULL.
			await pool.query(
				`INSERT INTO ${SCOPE}.events(id, word) VALUES (2, NULL), (3, '')`,
			);
			// A NULL in an array becomes a text when the server reads it back in
			// this mode, so these columns are refused or have another test.
			const names =
				nulls === 'on'
					? NAMES
					: NAMES.filter((name) => name !== 'tags' && name !== 'tags_domain');
			await run(
				boundOrm(),
				`${produce(source, `id, ${names.join(', ')}`)}insert into old_events from w | select id`,
			);
			const none = Object.fromEntries(names.map((name) => [name, null]));
			const expected = [
				{ id: 1, ...Object.fromEntries(names.map((n) => [n, stored[n]])) },
				{ id: 2, ...none },
				{ id: 3, ...none, word: '' },
			];
			expect(await texts('events', names)).toStrictEqual(expected);
			expect(await texts('old_events', names)).toStrictEqual(expected);
		},
	);

	it.each(
		SOURCES.flatMap((source) =>
			['at', 'doc'].map((column) => ({ source, column })),
		),
	)(
		'finds the row of a $source by its $column (#2181)',
		async ({ source, column }) => {
			expect(
				await run(
					boundOrm(),
					`${produce(source, column)}events | where ${column} in (w) | select id`,
				),
			).toStrictEqual([{ id: 1 }]);
		},
	);

	it('gives hooks and callers a Date and a parsed document', async () => {
		const seen: unknown[] = [];
		const orm = boundOrm(
			createHookManager()
				.afterMutation((context, rows) => {
					seen.push(['write', context.table, rows]);
					return rows;
				})
				.afterQuery((context, rows) => {
					seen.push(['read', context.table, rows]);
					return rows;
				}),
		);
		const decoded = [
			{
				id: 1,
				at: new Date('2024-01-01T00:00:00.123Z'),
				doc: { d: 1.1, n: 9007199254740992 },
			},
		];
		for (const source of SOURCES) {
			seen.length = 0;
			expect(
				await run(
					orm,
					`${produce(source, 'id, at, doc')}w | select id, at, doc`,
				),
			).toStrictEqual(decoded);
			expect(seen).toStrictEqual(
				source === 'write'
					? [
							['write', 'events', decoded],
							['read', 'w', decoded],
						]
					: [
							['read', 'events', decoded],
							['write', 'events', [{ id: 1 }]],
							['read', 'w', decoded],
						],
			);
		}
	});

	it.each(SOURCES)(
		'stores the bytes that PostgreSQL returned when a hook changes the rows of a %s',
		async (source) => {
			const changes: unknown[] = [];
			const change = (rows: unknown) => {
				for (const row of rows as { bytes?: Buffer; note?: string }[]) {
					if (row.bytes === undefined) continue;
					const before = row.bytes.toString('hex');
					changes.push([before, row.bytes.fill(0).toString('hex')]);
					row.note = 'changed';
				}
			};
			const orm = boundOrm(
				createHookManager()
					.afterMutation((_, rows) => {
						change(rows);
						return rows;
					})
					.afterQuery((_, rows) => {
						change(rows);
						return rows;
					}),
			);
			await run(
				orm,
				`${produce(source, 'id, bytes, note')}insert into old_events from w | select id`,
			);
			expect(changes).toStrictEqual([['00ff5c27', '00000000']]);
			expect(await texts('old_events', ['bytes', 'note'])).toStrictEqual([
				{ id: 1, bytes: stored.bytes, note: stored.note },
			]);
		},
	);

	it.each(SOURCES)(
		'keeps the whole value of a %s when the model is narrower than the table',
		async (source) => {
			await pool.query(
				`INSERT INTO ${SCOPE}.narrow_events VALUES (1, 'abcdefgh', 'abcdef', B'10101', 12345678.12345, 'old')`,
			);
			await run(
				boundOrm(),
				`${produce(source, 'id, word, letters, bits, amount', 'narrow_events')}insert into narrow_copies from w | select id`,
			);
			expect(
				await texts('narrow_copies', ['word', 'letters', 'bits', 'amount']),
			).toStrictEqual([
				{
					id: 1,
					word: 'abcdefgh',
					letters: 'abcdef',
					bits: '10101',
					amount: '12345678.12345',
				},
			]);
		},
	);

	it('gives two binds and the constants of a statement their own places', async () => {
		await pool.query(
			`INSERT INTO ${SCOPE}.numbers VALUES (1, 'one'), (2, 'two'), (3, 'three')`,
		);
		const sent: unknown[] = [];
		const orm = boundOrm(
			createHookManager().observeAfterQuery((context) => {
				sent.push([context.sql, context.parameters]);
			}),
		);
		expect(
			await run(
				orm,
				`update numbers set label = 'x' where id = 1 | select id, label | bind a
update numbers set label = 'y' where id = 2 | select id, label | bind b
update numbers set label = 'z' where id = 99 | select id | bind nobody
numbers | where id in (a | where label = 'x' | select id) or id in (b | where label = 'y' | select id) or id in (nobody) or label = 'three' | select id | order by id`,
			),
		).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		expect(sent.at(-1)).toStrictEqual([
			'WITH a(id, label) AS (SELECT NULL::integer AS id, NULL::text AS label WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 text)), b(id, label) AS (SELECT NULL::integer AS id, NULL::text AS label WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($2 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 text)), nobody(id) AS (SELECT NULL::integer AS id WHERE false) SELECT numbers.id FROM bind_rows.numbers WHERE numbers.id = ANY (SELECT a_subq_0.id FROM a AS a_subq_0 WHERE a_subq_0.label = $3) OR numbers.id = ANY (SELECT b_subq_1.id FROM b AS b_subq_1 WHERE b_subq_1.label = $4) OR numbers.id = ANY (SELECT nobody_subq_2.id FROM nobody AS nobody_subq_2) OR numbers.label = $5 ORDER BY numbers.id ASC',
			['[{"c0":"1","c1":"x"}]', '[{"c0":"2","c1":"y"}]', 'x', 'y', 'three'],
		]);
	});

	const DATES = {
		day: '02/03/2025',
		at_bc: '02/03/2025 12:00:00',
		at: '02/03/2025 12:00:00 UTC',
		at_domain: '02/03/2025 12:00:00 UTC',
	};
	it.each(
		Object.entries(DATES).flatMap(([column, text]) =>
			SOURCES.map((source) => ({ column, text, source })),
		),
	)(
		'refuses the $column of a $source outside the ISO style and writes nothing (#2183)',
		async ({ column, text, source }) => {
			await pool.query("SET datestyle = 'SQL, MDY'");
			await pool.query(`UPDATE ${SCOPE}.events SET ${column} = '${text}'`);
			expect(await texts('events', [column])).toStrictEqual([
				{ id: 1, [column]: text },
			]);
			const seen: string[] = [];
			const orm = boundOrm(
				createHookManager()
					.afterMutation((context, rows) => {
						seen.push(`write ${context.table}`);
						return rows;
					})
					.afterQuery((context, rows) => {
						seen.push(`read ${context.table}`);
						return rows;
					}),
			);
			const producer = produce(source, `id, ${column}`);
			for (const consumer of [
				`insert into old_events from w | select id`,
				'events | where id in (w | select id) | select id',
			]) {
				seen.length = 0;
				await expect(run(orm, producer + consumer)).rejects.toThrow(
					DATE_STYLE_REFUSAL(column),
				);
				expect(seen).toStrictEqual(
					source === 'write'
						? ['write events']
						: ['read events', 'write events'],
				);
				expect(await labels()).toStrictEqual([{ id: 1, label: 'old' }]);
				expect(await texts('old_events', [])).toStrictEqual([]);
			}
			expect(await run(orm, `${producer}events | select id`)).toStrictEqual([
				{ id: 1 },
			]);
			expect(await labels()).toStrictEqual([{ id: 1, label: 'new' }]);
		},
	);

	it('undoes a refused program and lets the outer transaction go on', async () => {
		await pool.query("SET datestyle = 'SQL, MDY'");
		await boundOrm().transaction(async (tx) => {
			await expect(
				tx.nql`update events set label = 'new' where id = 1 | select id, at | bind w
insert into old_events from w | select id`.all(),
			).rejects.toThrow(DATE_STYLE_REFUSAL('at'));
			await tx.nql`insert into numbers set id = 1, label = 'after'`.run();
		});
		expect(await labels()).toStrictEqual([{ id: 1, label: 'old' }]);
		expect(
			(await pool.query(`SELECT id, label FROM ${SCOPE}.numbers`)).rows,
		).toStrictEqual([{ id: 1, label: 'after' }]);
	});

	it.each(SOURCES)(
		'accepts infinity and SQL NULL dates of a %s outside the ISO style',
		async (source) => {
			await pool.query("SET datestyle = 'SQL, MDY'");
			for (const value of ['infinity', '-infinity', null]) {
				await pool.query(
					`UPDATE ${SCOPE}.events SET day = $1::text::date, at_bc = $1::text::timestamp, at = $1::text::timestamptz, at_domain = $1::text::timestamptz`,
					[value],
				);
				await run(
					boundOrm(),
					`${produce(source, 'id, day, at_bc, at, at_domain')}insert into old_events from w | select id`,
				);
				expect(
					await texts('old_events', ['day', 'at_bc', 'at', 'at_domain']),
				).toStrictEqual([
					{ id: 1, day: value, at_bc: value, at: value, at_domain: value },
				]);
				await pool.query(`TRUNCATE ${SCOPE}.old_events`);
			}
		},
	);

	it.each(SOURCES)(
		'refuses a row of a %s whose text is missing and writes nothing',
		async (source) => {
			const client = await pool.connect();
			const { connection } = client as PoolClient & { connection: Connection };
			const removed = vi.fn();
			const removeText = (row: { fields: (string | null | undefined)[] }) => {
				if (row.fields[1] !== stored.note) return;
				row.fields[1] = undefined;
				removed();
			};
			connection.prependListener('dataRow', removeText);
			client.release();
			try {
				await expect(
					run(
						boundOrm(),
						`${produce(source, 'id, note')}insert into old_events from w | select id`,
					),
				).rejects.toThrow(
					'Invalid NQL binding w.note: the text that PostgreSQL returned is missing',
				);
			} finally {
				connection.off('dataRow', removeText);
			}
			expect(removed).toHaveBeenCalledTimes(1);
			expect(await labels()).toStrictEqual([{ id: 1, label: 'old' }]);
			expect(await texts('old_events', [])).toStrictEqual([]);
		},
	);

	it('keeps the instant of a timestamptz when a trigger changes the time zone', async () => {
		await run(
			boundOrm(),
			`update events set label = 'new' where id = 1 | select id, at | bind w
update audit set zone = 'Asia/Shanghai' where id = 1 | select id | bind moved
insert into old_events from w | select id`,
		);
		expect(await texts('old_events', ['at'])).toStrictEqual([
			{ id: 1, at: stored.at },
		]);
	});

	it('hides the rows of a bind from a log when one cell is a token', async () => {
		await pool.query(
			`INSERT INTO ${SCOPE}.numbers VALUES (1, 'Bearer abc'), (2, 'two')`,
		);
		const logged: unknown[] = [];
		const received: unknown[] = [];
		const orm = boundOrm(
			createHookManager().afterQuery((context, rows) => {
				received.push(context.parameters);
				logged.push(
					redactParams(context.parameters ?? [], {
						patterns: DEFAULT_REDACTION_PATTERNS,
					}),
				);
				return rows;
			}),
		);
		const program = (first: number) =>
			run(
				orm,
				`update numbers set id = id where id >= ${first} | select id, label | bind w
w | where id = 2 | select id`,
			);
		const query = vi.spyOn(pg.Client.prototype, 'query');
		let sent: unknown[];
		try {
			expect(await program(1)).toStrictEqual([{ id: 2 }]);
			expect(await program(2)).toStrictEqual([{ id: 2 }]);
			sent = (query.mock.calls as readonly unknown[][]).flatMap(
				([statement, values]) => {
					const config =
						typeof statement === 'string'
							? { text: statement, values }
							: (statement as { text: string; values?: unknown });
					return config.text.startsWith('WITH w(')
						? [config.values ?? values]
						: [];
				},
			);
		} finally {
			query.mockRestore();
		}
		expect(sent).toStrictEqual(received);
		const [[both, first], second] = received as [[string, number], unknown];
		expect(first).toBe(2);
		expect(
			(JSON.parse(both) as { c0: string }[]).sort((a, b) =>
				a.c0.localeCompare(b.c0),
			),
		).toStrictEqual([
			{ c0: '1', c1: 'Bearer abc' },
			{ c0: '2', c1: 'two' },
		]);
		expect(second).toStrictEqual(['[{"c0":"2","c1":"two"}]', 2]);
		expect(logged).toStrictEqual([
			['[REDACTED]', 2],
			['[{"c0":"2","c1":"two"}]', 2],
		]);
	});
});

describe('a final with or set operation after a write (#2174)', () => {
	const SCOPE = 'final_read';
	const id = { type: 'integer', primaryKey: true } as const;
	const tables = {
		teams: { id, label: 'text' },
		numbers: {
			id,
			n: 'integer',
			at: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
			team_id: ref('teams', { as: 'team', inverse: 'numbers' }),
		},
	} as const;
	const plain = schema(tables);
	const filtered = schema(tables, undefined, {
		defaultFilters: { numbers: not(eq('id', 3)) },
	});
	let pool: pg.Pool;

	beforeAll(async () => {
		pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
		await pool.query(`DROP SCHEMA IF EXISTS ${SCOPE} CASCADE;
			CREATE SCHEMA ${SCOPE};
			CREATE TABLE ${SCOPE}.teams(id integer PRIMARY KEY, label text);
			CREATE TABLE ${SCOPE}.numbers(id integer PRIMARY KEY, n integer, at timestamptz, team_id integer REFERENCES ${SCOPE}.teams);
			CREATE SEQUENCE ${SCOPE}.ticks;
			ALTER TABLE ${SCOPE}.numbers ADD COLUMN tick bigint DEFAULT nextval('${SCOPE}.ticks');
			INSERT INTO ${SCOPE}.teams VALUES (1, 'red'), (2, 'blue')`);
	});

	beforeEach(async () => {
		await pool.query(`TRUNCATE ${SCOPE}.numbers;
			INSERT INTO ${SCOPE}.numbers VALUES
				(1, 1, NULL, 1), (2, 2, '2024-01-01 00:00:00.123456+00', 2), (3, 1, NULL, 1)`);
	});

	afterAll(async () => {
		await pool.query(`DROP SCHEMA IF EXISTS ${SCOPE} CASCADE`);
		await pool.end();
	});

	const finalOrm = (
		hooks?: ReturnType<typeof createHookManager>,
		definition: typeof plain = plain,
	) =>
		createOrm({
			schema: definition,
			adapter: createPgAdapter(pool, {
				model: definition.model,
				schemaName: SCOPE,
			}),
			...(hooks && { hooks }),
		}).withSchema(SCOPE);
	const program = (orm: ReturnType<typeof finalOrm>, text: string) =>
		orm.nql<Record<string, unknown>>(
			Object.assign([text], { raw: [text] }) as TemplateStringsArray,
		);
	const table = async () =>
		(await pool.query(`SELECT id, n FROM ${SCOPE}.numbers ORDER BY id`)).rows;
	const SEEDED = [
		{ id: 1, n: 1 },
		{ id: 2, n: 2 },
		{ id: 3, n: 1 },
	];
	const NINE = 'update numbers set n = 9 where id = 2';

	it.each([
		{
			title: 'a with that joins the bind to the table',
			text: `${NINE} | select id | bind w
with q as (numbers | where id in (w | select id) | select id, n) q | select id, n`,
			rows: [{ id: 2, n: 9 }],
		},
		{
			title: 'a with that compares a timestamptz of the bind',
			text: `${NINE} | select at | bind w
with q as (w | select at) numbers | where at in (q | select at) | select id, n`,
			rows: [{ id: 2, n: 9 }],
		},
		{
			title: 'a with that does not read the bind',
			text: `insert into numbers set id = 4, n = 9, team_id = 1 | select id | bind w
with q as (numbers | where n = 9 | select id) q | select id`,
			rows: [{ id: 4 }],
		},
		{
			title: 'a with after two writes, the second one reading the first',
			text: `${NINE} | select id | bind w
update numbers set n = 11 where id in (w | select id) and n = 9 | select id | bind v
with q as (numbers | where id in (v | select id) | select id, n) q | select id, n`,
			rows: [{ id: 2, n: 11 }],
		},
		{
			title: 'a with over a read kept before the write',
			text: `numbers | where id = 2 | select id, n | bind old
${NINE} | select id | bind w
with q as (old | where n = 2 | select id), now as (numbers | where id in (q | select id) | select id, n) now | select id, n`,
			rows: [{ id: 2, n: 9 }],
		},
	])('returns the rows of $title', async ({ text, rows }) => {
		expect(await program(finalOrm(), text).all()).toStrictEqual(rows);
	});

	const WRITTEN = `${NINE} | select id | bind w\n`;
	const TWO_NINES =
		'update numbers set n = 9 where id > 1 | select n | bind w\n';
	const NINE_N = `${NINE} | select n | bind w\n`;
	const ONE_AND_NINE = `${NINE} | select id | bind v\nupdate numbers set n = 1 where id = 1 | select n | bind w\n`;
	const NEW_NINE =
		'insert into numbers set id = 4, n = 9, team_id = 1 | select n | bind w\n';
	const KEPT = `numbers | where id = 2 | select n | bind old\n${NINE} | select id | bind w\n`;
	it.each([
		['union (w | select id)', WRITTEN, 'numbers | select n', [1, 2, 9]],
		['union all (w | select id)', WRITTEN, 'numbers | select n', [1, 1, 2, 9]],
		['intersect (w | select n)', TWO_NINES, 'numbers | select n', [9]],
		['intersect all (w | select n)', TWO_NINES, 'numbers | select n', [9, 9]],
		['except (w | select n)', ONE_AND_NINE, 'numbers | select n', [9]],
		['except all (w | select n)', ONE_AND_NINE, 'numbers | select n', [1, 9]],
		['except w', NINE_N, 'numbers | select n', [1]],
		['union w', NEW_NINE, 'numbers | where id = 1 | select n', [1, 9]],
		[
			'except w, its column renamed',
			`${NINE} | select n as returned_n | bind w\n`,
			'numbers | select n',
			[1],
		],
		[
			'except w, no row written',
			'update numbers set n = 9 where id = 99 | select n | bind w\n',
			'numbers | select n',
			[1, 2],
		],
		[
			'union (old | select n)',
			KEPT,
			'numbers | where id = 2 | select n',
			[2, 9],
		],
		['union old', KEPT, 'numbers | where id = 2 | select n', [2, 9]],
		['except old', KEPT, 'numbers | where id = 2 | select n', [9]],
	])('returns the rows of %s', async (operation, before, left, values) => {
		const rows = await program(
			finalOrm(),
			`${before}${left} | ${operation.split(',')[0]}`,
		).all();
		expect(rows.sort((a, b) => Number(a.n) - Number(b.n))).toStrictEqual(
			values.map((n) => ({ n })),
		);
	});

	it('reads a kept bind, not the column of its name', async () => {
		expect(
			await program(
				finalOrm(),
				`numbers | where id = 2 | select n | bind n
update numbers set n = 9 where id = 2 | select id | bind w
with q as (numbers | where id in (n) | select id, n) q | select id, n`,
			).all(),
		).toStrictEqual([{ id: 2, n: 9 }]);
	});

	it('returns the relation of a read kept before the write', async () => {
		expect(
			await program(
				finalOrm(),
				`numbers | where id = 2 | select id, team_id | bind old
update numbers set team_id = 1 where id = 2 | select id | bind w
with q as (w | select id) old | where id in (q | select id) | select id, team.*`,
			).all(),
		).toStrictEqual([{ id: 2, team: { id: 2, label: 'blue' } }]);
	});

	it('undoes the write when the final read fails', async () => {
		const outside: unknown[] = [];
		const orm = finalOrm(
			createHookManager().beforeQuery(async (context) => {
				outside.push(await table());
				return context;
			}),
		);
		const read =
			'with q as (numbers | select id, 10 / (n - 9) as x) q | select id, x';
		expect(await program(orm, read).all()).toHaveLength(3);
		await expect(
			program(orm, `${NINE} | select id | bind w\n${read}`).all(),
		).rejects.toMatchObject({ code: '22012' });
		expect(outside).toStrictEqual([SEEDED, SEEDED]);
		expect(await table()).toStrictEqual(SEEDED);
	});

	it.each([
		[
			'a replaced intent',
			createHookManager().beforeQuery((context) =>
				context.statement
					? { ...context, intent: { ...context.intent, limit: 1 } }
					: context,
			),
			'beforeQuery cannot replace intent on a fixed set-operation read.',
		],
		[
			'a replaced statement',
			createHookManager().beforeQuery((context) =>
				context.statement
					? { ...context, statement: { ...context.statement } }
					: context,
			),
			'beforeQuery cannot replace statement on a fixed set-operation read.',
		],
		[
			'an afterQuery that throws',
			createHookManager().afterQuery((context, rows) => {
				if (context.statement) throw new Error('stopped by the hook');
				return rows;
			}),
			'stopped by the hook',
		],
	])('undoes only the program that %s stops', async (_, hooks, message) => {
		const orm = finalOrm(hooks);
		const ticks = async () =>
			(await pool.query(`SELECT last_value::int AS n FROM ${SCOPE}.ticks`))
				.rows[0].n;
		const stopped = (db: Pick<typeof orm, 'nql'>) =>
			expect(
				db.nql`insert into numbers set id = 6, n = 9, team_id = 1 | select id | bind w
numbers | select id | union w`.all(),
			).rejects.toThrow(message);
		const before = await ticks();
		await stopped(orm);
		expect(await table()).toStrictEqual(SEEDED);
		expect(await ticks()).toBe(before + 1);
		await orm.transaction(async (tx) => {
			await tx.nql`insert into numbers set id = 5, n = 5, team_id = 1`.run();
			await stopped(tx);
		});
		expect(await table()).toStrictEqual([...SEEDED, { id: 5, n: 5 }]);
		expect(await ticks()).toBe(before + 3);
	});

	it('returns the flat columns of a relation in both operands', async () => {
		expect(
			await program(
				finalOrm(),
				`${NINE} | select id | bind w
numbers | where n = 9 | select id, team.* | flat | union (numbers | where id = 99 | select id, team.* | flat)`,
			).all(),
		).toStrictEqual([{ id: 2, 'team.id': 2, 'team.label': 'blue' }]);
	});

	const EMPTY_OR_ROWS =
		'WITH w(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer))';
	type Orm = ReturnType<typeof finalOrm>;
	it.each([
		[
			'a with that reads the bind',
			(
				orm: Orm,
			) => orm.nql<unknown>`update numbers set n = ${9} where id = ${2} | select id | bind w
with q as (numbers | where n in (${9}, ${1}) and id not in (w | select id) | select id, n) q | where n = ${1} | select id, n`,
			[{ id: 1, n: 1 }],
			`${EMPTY_OR_ROWS}, q AS (SELECT numbers.id, numbers.n FROM final_read.numbers WHERE NOT (numbers.id = $2) AND numbers.n = ANY ($3) AND NOT (numbers.id = ANY (SELECT w_subq_0.id FROM w AS w_subq_0))) SELECT q.id, q.n FROM q WHERE q.n = $4`,
			['[{"c0":"2"}]', 3, [9, 1], 1],
		],
		[
			'a with that does not read the bind',
			(
				orm: Orm,
			) => orm.nql<unknown>`update numbers set n = ${9} where id = ${2} | select id | bind w
with q as (numbers | where n = ${9} | select id) q | select id`,
			[{ id: 2 }],
			'WITH q AS (SELECT numbers.id FROM final_read.numbers WHERE NOT (numbers.id = $1) AND numbers.n = $2) SELECT q.id FROM q',
			[3, 9],
		],
		[
			'a with that reads the bind through another one',
			(
				orm: Orm,
			) => orm.nql<unknown>`update numbers set n = ${9} where id = ${2} | select id | bind w
w | where id = ${2} | select id | bind derived
with q as (derived | select id) q | select id`,
			[{ id: 2 }],
			`${EMPTY_OR_ROWS}, derived AS (SELECT w.id FROM w WHERE w.id = $2), q AS (SELECT derived.id FROM derived) SELECT q.id FROM q`,
			['[{"c0":"2"}]', 2],
		],
		[
			'a set operation',
			(
				orm: Orm,
			) => orm.nql<unknown>`update numbers set n = ${9} where id = ${2} | select id | bind w
numbers | where n = ${1} | select id | union (w | where id = ${2} | select id)`,
			[{ id: 1 }, { id: 2 }],
			`${EMPTY_OR_ROWS} SELECT numbers.id FROM final_read.numbers WHERE NOT (numbers.id = $2) AND numbers.n = $3 UNION SELECT w.id FROM w WHERE w.id = $4`,
			['[{"c0":"2"}]', 3, 1, 2],
		],
	])(
		'sends the filter, the schema and the values of %s at their places',
		async (_, finalProgram, rows, sql, values) => {
			const seen: unknown[] = [];
			const orm = finalOrm(
				createHookManager().observeAfterQuery((context) => {
					seen.push([
						context.sql,
						context.parameters,
						context.fixed,
						context.inTransaction,
					]);
				}),
				filtered,
			);
			const sent: unknown[] = [];
			const onAcquire = (client: PoolClient) => {
				const query = client.query.bind(client);
				vi.spyOn(client, 'query').mockImplementation(((
					...args: Parameters<typeof query>
				) => {
					const first = args[0] as
						| string
						| { text: string; values?: unknown[] };
					sent.push(
						typeof first === 'string'
							? [first, args[1]]
							: [first.text, first.values ?? args[1]],
					);
					return query(...args);
				}) as never);
			};
			pool.once('acquire', onAcquire);
			try {
				const returned = (await finalProgram(orm).all()) as { id: number }[];
				expect(returned.sort((a, b) => a.id - b.id)).toStrictEqual(rows);
			} finally {
				pool.off('acquire', onAcquire);
				vi.restoreAllMocks();
			}
			expect(sent).toStrictEqual([
				['BEGIN', undefined],
				[
					'UPDATE final_read.numbers SET n = $1 WHERE numbers.id = $2 RETURNING numbers.id AS id',
					[9, 2],
				],
				[sql, values],
				['COMMIT', undefined],
			]);
			expect(seen).toStrictEqual([[sql, values, true, true]]);
		},
	);
});
