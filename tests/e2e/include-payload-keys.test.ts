import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	createHookManager,
	createOrm,
	eq,
	plan,
	ResultHydrator,
	ref,
	schema,
} from '@dbsp/core';
import { selectIncludeStrategy } from '@dbsp/core/internal';
import type { IncludeIntent } from '@dbsp/types';
import { projectionlessCompiledQuery } from '@dbsp/types/adapter-sdk';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeTestDb, getTestPool } from './testkit/index.js';

// Orchestrator-owned PostgreSQL matrix. Do not run in the hermetic agent checks.
const model = schema({
	roots: {
		id: { type: 'integer', primaryKey: true },
		authorId: ref('authors', { as: 'author' }),
	},
	authors: {
		id: { type: 'integer', primaryKey: true },
		firstName: 'text',
		amount: { type: 'bigint', js: 'bigint' },
		postId: ref('posts', { as: 'post' }),
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		firstName: 'text',
		amount: { type: 'bigint', js: 'bigint' },
		commentId: ref('comments', { as: 'comment' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		firstName: 'text',
		amount: { type: 'bigint', js: 'bigint' },
	},
}).model;

describe('physical star and include transport collisions', () => {
	const scope = 'p07_include_transport';
	const id = { type: 'integer', primaryKey: true } as const;
	const schemaForCollision = schema({
		roots: { id },
		events: { id, rootId: ref('roots', { inverse: 'related', unique: true }) },
	});

	beforeAll(async () => {
		const pool = await getTestPool();
		await pool.query(`
			DROP SCHEMA IF EXISTS ${scope} CASCADE;
			CREATE SCHEMA ${scope};
			CREATE TABLE ${scope}.roots (id integer PRIMARY KEY, related text);
			CREATE TABLE ${scope}.events (id integer PRIMARY KEY, "rootId" integer UNIQUE REFERENCES ${scope}.roots);
			INSERT INTO ${scope}.roots VALUES (1, 'root value');
			INSERT INTO ${scope}.events VALUES (2, 1);
		`);
	});

	afterAll(async () => {
		await (await getTestPool()).query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
	});

	it('refuses to replace a distinct scalar during include hydration (#1445)', async () => {
		const after = vi.fn();
		const hooks = createHookManager().observeAfterQuery(after);
		const orm = createOrm({
			schema: schemaForCollision,
			adapter: createPgAdapter(await getTestPool()),
			hooks,
		}).withSchema(scope);
		const read = () => orm.select('roots').include('related');
		await expect(read().all()).rejects.toThrow(
			/would overwrite public key "related"/,
		);
		expect(after).not.toHaveBeenCalled();
		await expect(read().columns(['id']).all()).resolves.toEqual([
			{ id: 1, related: { id: 2, rootId: 1 } },
		]);
		expect(after).toHaveBeenCalledOnce();
		expect(after.mock.calls[0]?.[1]).toEqual([
			{ id: 1, related: { id: 2, rootId: 1 } },
		]);
		const rows = [];
		for await (const row of read().stream({ chunkSize: 1 })) rows.push(row);
		expect(rows).toEqual([
			{ id: 1, related: 'root value', related_json: [{ id: 2, rootId: 1 }] },
		]);
	});

	it('refuses a duplicate presence position in buffered and cursor results (#1446)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`ALTER TABLE ${scope}.roots ADD COLUMN __dbsp_presence_related integer DEFAULT 99`,
		);
		try {
			const orm = createOrm({
				schema: schemaForCollision,
				adapter: createPgAdapter(pool),
			}).withSchema(scope);
			for (const value of [1, 0]) {
				const read = () =>
					orm
						.select('roots')
						.where(eq('id', value))
						.include('related', { join: 'left' });
				await expect(read().all()).rejects.toThrow(
					/duplicate public key "__dbsp_presence_related"/,
				);
				const stream = read().stream({ chunkSize: 1 });
				try {
					await expect(stream.next()).rejects.toThrow(
						/duplicate public key "__dbsp_presence_related"/,
					);
				} finally {
					await stream.return?.();
				}
			}
		} finally {
			await pool.query(
				`ALTER TABLE ${scope}.roots DROP COLUMN __dbsp_presence_related`,
			);
		}
	});

	it('checks the actual root key only when an include assigns a nested value', async () => {
		const db = schema({
			roots: { id },
			events: { id, rootId: ref('roots', { inverse: 'now', unique: true }) },
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool()),
		}).withSchema(scope);
		const conflicting = orm.nql`roots | select now(), now.*`;
		expect(conflicting.dump().sql).toContain('SELECT now()');
		await expect(conflicting.all()).rejects.toThrow(
			/would overwrite public key "now"/,
		);
		await expect(
			orm.nql`roots | select now() as seen, now.*`.all(),
		).resolves.toEqual([{ seen: expect.any(Date), now: { id: 2, rootId: 1 } }]);
		await expect(
			orm.nql`roots | select now(), now.id | flat`.all(),
		).resolves.toEqual([{ now: expect.any(Date), 'now.id': 2 }]);
		await expect(
			orm.nql`roots | where id = 0 | select now(), now.*`.all(),
		).resolves.toEqual([]);
	});

	it('accepts a consumed JSON transport under its own public key', async () => {
		const adapter = createPgAdapter(await getTestPool());
		const query = projectionlessCompiledQuery<Record<string, unknown>>(
			{
				sql: "SELECT jsonb_build_array(jsonb_build_object('amount', '9007199254740993')) AS author",
				parameters: [],
			},
			'include-payload-key-test',
		);
		const rows = await adapter.execute(query);
		expect(rows).toEqual([{ author: [{ amount: '9007199254740993' }] }]);
		new ResultHydrator(model, 'roots').hydrateJsonAggIncludes(
			rows,
			{
				...plan({ type: 'select', from: 'roots' }, model),
				includePayloads: [
					{
						path: 'author',
						publicKey: 'author',
						strategy: 'json_agg',
						outputMode: 'nested',
						table: 'authors',
						isToOne: true,
						outputLabel: 'author',
						children: [],
						columns: [
							{
								logicalName: 'amount',
								physicalName: 'amount',
								publicKey: 'amount',
								outputLabel: 'author.amount',
								readHandling: {
									kind: 'nestedTransform',
									table: 'authors',
									column: 'amount',
									js: 'bigint',
									outputKey: 'amount',
								},
							},
						],
					},
				],
			},
			query,
		);
		expect(rows).toEqual([{ author: { amount: 9007199254740993n } }]);
	});

	it('leaves a mixed include row untouched when the later join pass refuses a root key (#1478)', async () => {
		const adapter = createPgAdapter(await getTestPool());
		const query = projectionlessCompiledQuery<Record<string, unknown>>(
			{
				sql: `SELECT '[{"id":2,"related":"nested"}]'::jsonb AS author_json, 'root'::text AS related, 7::int4 AS "related.id"`,
				parameters: [],
			},
			'mixed-include-key-test',
		);
		const rows = await adapter.execute(query);
		const original = [
			{
				author_json: [{ id: 2, related: 'nested' }],
				related: 'root',
				'related.id': 7,
			},
		];
		expect(rows).toEqual(original);
		const report = {
			...plan({ type: 'select', from: 'roots' }, model),
			includePayloads: [
				{
					path: 'author',
					publicKey: 'author',
					strategy: 'json_agg',
					outputMode: 'nested',
					table: 'authors',
					isToOne: true,
					outputLabel: 'author_json',
					children: [],
					columns: [
						{
							logicalName: 'related',
							physicalName: 'related',
							publicKey: 'related',
							outputLabel: 'related',
						},
					],
				},
				{
					path: 'related',
					publicKey: 'related',
					strategy: 'join',
					outputMode: 'nested',
					table: 'authors',
					isToOne: true,
					outputLabel: 'related',
					children: [],
					columns: [
						{
							logicalName: 'id',
							physicalName: 'id',
							publicKey: 'id',
							outputLabel: 'related.id',
						},
					],
				},
			],
		} as never;
		expect(() =>
			new ResultHydrator(model, 'roots').hydrateIncludes(rows, report, query),
		).toThrow(/would overwrite public key "related"/);
		expect(rows).toEqual(original);
		const jsonOnly = structuredClone(original);
		new ResultHydrator(model, 'roots').hydrateJsonAggIncludes(
			jsonOnly,
			report,
			query,
		);
		expect(jsonOnly).toEqual([
			{
				author: { id: 2, related: 'nested' },
				related: 'root',
				'related.id': 7,
			},
		]);
	});
});

beforeAll(async () => {
	const pool = await getTestPool();
	for (const casing of ['preserve', 'snake_case']) {
		const namespace = `payload_907_${casing}`;
		const physical = (name: string) =>
			casing === 'preserve'
				? name
				: name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
		await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
		await pool.query(`CREATE SCHEMA "${namespace}"`);
		for (const [table, fk] of [
			['comments', undefined],
			['posts', 'commentId'],
			['authors', 'postId'],
			['roots', 'authorId'],
		] as const) {
			const fields =
				table === 'roots'
					? ''
					: `, "${physical('firstName')}" text, amount bigint`;
			await pool.query(
				`CREATE TABLE "${namespace}".${table} (id integer PRIMARY KEY${fields}${fk ? `, "${physical(fk)}" integer` : ''})`,
			);
			await pool.query(
				`INSERT INTO "${namespace}".${table} VALUES (1${table === 'roots' ? '' : ", 'Name', 9007199254740993"}${fk ? ', 1' : ''})`,
			);
		}
	}
});
afterAll(async () => {
	const pool = await getTestPool();
	for (const casing of ['preserve', 'snake_case'])
		await pool.query(`DROP SCHEMA IF EXISTS "payload_907_${casing}" CASCADE`);
	await closeTestDb();
});

for (const strategy of ['json_agg', 'lateral', 'join'] as const)
	for (const aliased of [false, true])
		for (const depth of [1, 2, 3])
			describe(`${strategy} aliases=${aliased} depth=${depth}`, () => {
				it('hydrates identical exact public keys under preserve and snake_case', async () => {
					const results: unknown[] = [];
					for (const casing of ['preserve', 'snake_case'] as const) {
						const adapter = createPgAdapter(await getTestPool(), {
							model,
							dbCasing: casing,
						});
						const paths = [
							'author',
							'author.post',
							'author.post.comment',
						].slice(0, depth);
						let include: IncludeIntent | undefined;
						for (const relation of ['author', 'post', 'comment']
							.slice(0, depth)
							.reverse())
							include = { relation, ...(include && { include: [include] }) };
						const columns = paths.flatMap((relation) =>
							['id', 'firstName', 'amount'].map((column) => ({
								kind: 'relationColumn' as const,
								relation,
								column,
								as: aliased
									? column === 'firstName'
										? 'first_name'
										: column === 'amount'
											? 'value'
											: 'id'
									: `${relation}.${column}`,
								...(!aliased && { defaultRelationColumnLabel: true }),
							})),
						);
						if (!include) throw new Error('Expected an include');
						const report = plan(
							{
								type: 'select',
								from: 'roots',
								include: [include],
								select: { type: 'expressions', columns },
							},
							model,
							{
								adapter: { resolveIncludeStrategy: selectIncludeStrategy },
								defaultIncludeStrategy: strategy,
							},
						);
						const compiled = adapter.compile<Record<string, unknown>>(report, {
							model,
							schemaName: `payload_907_${casing}`,
						});
						const rows = await adapter.execute(compiled);
						const hydrator = new ResultHydrator(model, 'roots');
						hydrator.hydrateJsonAggIncludes(rows, report, compiled);
						hydrator.hydrateJoinIncludes(rows, report, compiled);
						let expected: Record<string, unknown> | undefined;
						for (const relation of ['author', 'post', 'comment']
							.slice(0, depth)
							.reverse())
							expected = {
								[relation]: {
									id: 1,
									[aliased ? 'first_name' : 'firstName']: 'Name',
									[aliased ? 'value' : 'amount']: 9007199254740993n,
									...expected,
								},
							};
						expect(rows).toEqual([expected]);
						results.push(rows);
					}
					expect(results[0]).toEqual(results[1]);
				});
			});
