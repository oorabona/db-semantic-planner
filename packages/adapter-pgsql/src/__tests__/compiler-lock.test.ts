/**
 * Locking clause tests (E15)
 *
 * Tests that the query builder's lock methods compile correctly
 * for all 4 strengths × 3 wait policies, and that lock scoping
 * works with JOINs (INV-E15-05).
 */

import {
	batchValues,
	createOrm,
	eq,
	exprRef,
	InvalidOperationError,
	ref,
	schema,
} from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const db = schema({
	jobs: {
		id: { type: 'integer', primaryKey: true },
		status: { type: 'text' },
	},
	customers: {
		id: { type: 'integer', primaryKey: true },
	},
	orders: {
		id: { type: 'integer', primaryKey: true },
		customer_id: ref('customers', { as: 'customer', inverse: 'orders' }),
	},
} as const);
const orm = createOrm({
	schema: db,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
});

describe('Compiler — lock clause', () => {
	// ==========================================================================
	// All 4 strengths × default policy (block)
	// ==========================================================================

	it('FOR UPDATE (block)', () => {
		const { sql, params } = orm.select('jobs').forUpdate().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR UPDATE',
			params: [],
		});
	});

	it('FOR SHARE (block)', () => {
		const { sql, params } = orm.select('jobs').forShare().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR SHARE',
			params: [],
		});
	});

	it('FOR NO KEY UPDATE (block)', () => {
		const { sql, params } = orm.select('jobs').forNoKeyUpdate().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR NO KEY UPDATE',
			params: [],
		});
	});

	it('FOR KEY SHARE (block)', () => {
		const { sql, params } = orm.select('jobs').forKeyShare().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR KEY SHARE',
			params: [],
		});
	});

	// ==========================================================================
	// Wait policies
	// ==========================================================================

	it('FOR UPDATE SKIP LOCKED', () => {
		const { sql, params } = orm.select('jobs').forUpdate().skipLocked().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR UPDATE SKIP LOCKED',
			params: [],
		});
	});

	it('FOR UPDATE NOWAIT', () => {
		const { sql, params } = orm.select('jobs').forUpdate().noWait().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR UPDATE NOWAIT',
			params: [],
		});
	});

	it('FOR SHARE SKIP LOCKED', () => {
		const { sql, params } = orm.select('jobs').forShare().skipLocked().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR SHARE SKIP LOCKED',
			params: [],
		});
	});

	it('FOR SHARE NOWAIT', () => {
		const { sql, params } = orm.select('jobs').forShare().noWait().dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR SHARE NOWAIT',
			params: [],
		});
	});

	// ==========================================================================
	// With WHERE + LIMIT (job queue pattern)
	// ==========================================================================

	it('job queue pattern: WHERE + LIMIT + FOR UPDATE SKIP LOCKED', () => {
		const { sql, params } = orm
			.select('jobs')
			.where(eq('status', 'pending'))
			.limit(1)
			.forUpdate()
			.skipLocked()
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT jobs.* FROM jobs WHERE jobs.status = $1 LIMIT 1 FOR UPDATE SKIP LOCKED',
			params: ['pending'],
		});
	});

	// ==========================================================================
	// Lock scoping with JOINs (INV-E15-05)
	// ==========================================================================

	it('scopes lock to root table when query has JOIN (include)', () => {
		const { sql, params } = orm
			.select('orders')
			.include('customer', { join: 'left' })
			.forUpdate()
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT orders.*, customer.id AS "customer.id", customer.id AS __dbsp_presence_customer FROM orders LEFT JOIN customers AS customer ON orders.customer_id = customer.id FOR UPDATE OF orders',
			params: [],
		});
	});
});

describe('Compiler — lock clause beside a batch (#1225)', () => {
	const model = schema({
		users: { id: { type: 'integer', primaryKey: true } },
		jobs: {
			id: { type: 'integer', primaryKey: true },
			ownerId: ref('users', { as: 'owner', inverse: 'jobs' }),
		},
		postItems: {
			id: { type: 'integer', primaryKey: true },
			userId: 'integer',
		},
	} as const);
	const snake = createOrm({
		schema: model,
		adapter: createPgCompileOnlyAdapter({
			model: model.model,
			dbCasing: 'snake_case',
		}),
		suppressDxWarnings: true,
	});
	const plain = createOrm({
		schema: model,
		adapter: createPgCompileOnlyAdapter({ model: model.model }),
		suppressDxWarnings: true,
	});
	const ids = () => batchValues([[1, 2]], ['id'], ['integer'], { alias: 'b' });
	const jobsBatch = () =>
		batchValues([[1], [10]], ['id', 'ownerId'], ['integer', 'integer'], {
			alias: 'jobs',
		});
	const onBatch = eq('jobs.id', exprRef('b.id'));
	const onOwner = (alias: string) => eq('jobs.ownerId', exprRef(`${alias}.id`));
	const range =
		'JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS b ON jobs.id = b.id';
	const refusal = new InvalidOperationError(
		'lock',
		'a lock on a batch read locks no row; lock a table the batch is joined to',
	);

	it('names the table a batch is joined to', () => {
		expect(
			snake.select('jobs').join(ids(), { on: onBatch }).forUpdate().dump(),
		).toMatchObject({
			sql: `SELECT jobs.* FROM jobs ${range} FOR UPDATE OF jobs`,
			params: [[1, 2]],
		});
	});

	it('names the table when a filter parameter precedes the batch', () => {
		expect(
			snake
				.select('jobs')
				.where(eq('jobs.id', 5))
				.join(ids(), { on: onBatch })
				.forUpdate()
				.dump(),
		).toMatchObject({
			sql: 'SELECT jobs.* FROM jobs JOIN (SELECT pg_catalog.unnest(CAST($2 AS integer[])) AS id) AS b ON jobs.id = b.id WHERE jobs.id = $1 FOR UPDATE OF jobs',
			params: [5, [1, 2]],
		});
	});

	it('names it unqualified under withSchema', () => {
		expect(
			snake
				.withSchema('tenant')
				.select('jobs')
				.join(ids(), { on: onBatch })
				.forUpdate()
				.dump().sql,
		).toBe(`SELECT jobs.* FROM tenant.jobs ${range} FOR UPDATE OF jobs`);
	});

	it('names every table of FROM, keeping the strength and wait policy', () => {
		expect(
			snake
				.select('jobs')
				.join(ids(), { on: onBatch })
				.join('users', { as: 'u', on: onOwner('u') })
				.forShare()
				.skipLocked()
				.dump().sql,
		).toBe(
			`SELECT jobs.* FROM jobs ${range} JOIN users AS u ON jobs.owner_id = u.id FOR SHARE OF jobs, u SKIP LOCKED`,
		);
	});

	it('leaves a joined CTE out of the targets', () => {
		expect(
			snake
				.withCte('c')
				.as(snake.select('users').columns(['id']))
				.query((q) =>
					q
						.select('jobs')
						.join('c', { on: onOwner('c') })
						.join(ids(), { on: onBatch })
						.forUpdate(),
				)
				.dump().sql,
		).toBe(
			`WITH c AS (SELECT users.id FROM users) SELECT jobs.* FROM jobs JOIN c AS c ON jobs.owner_id = c.id ${range} FOR UPDATE OF jobs`,
		);
	});

	it('names the root of an include join unqualified under withSchema', () => {
		expect(
			snake
				.withSchema('tenant')
				.select('jobs')
				.include('owner', { join: 'left' })
				.forUpdate()
				.dump().sql,
		).toBe(
			'SELECT jobs.*, owner.id AS "owner.id", owner.id AS __dbsp_presence_owner FROM tenant.jobs LEFT JOIN tenant.users AS owner ON jobs.owner_id = owner.id FOR UPDATE OF jobs',
		);
	});

	it('keeps the root alone with an include join beside a batch', () => {
		const head =
			'SELECT jobs.*, owner.id AS "owner.id", owner.id AS __dbsp_presence_owner FROM jobs';
		const owner = 'LEFT JOIN users AS owner ON jobs.owner_id = owner.id';
		const included = snake
			.select('jobs')
			.include('owner', { join: 'left' })
			.join(ids(), { on: onBatch });
		expect(included.forUpdate().dump().sql).toBe(
			`${head} ${range} ${owner} FOR UPDATE OF jobs`,
		);
		expect(
			included
				.join('users', { as: 'u', on: onOwner('u') })
				.forUpdate()
				.dump().sql,
		).toBe(
			`${head} ${range} JOIN users AS u ON jobs.owner_id = u.id ${owner} FOR UPDATE OF jobs`,
		);
	});

	it('keeps a qualified table whose name a CTE also takes', () => {
		expect(
			snake
				.withSchema('tenant')
				.withCte('post_items')
				.as(snake.withSchema('tenant').select('users').columns(['id']))
				.query((q) =>
					q
						.select('users')
						.join('postItems', {
							as: 'p',
							on: eq('users.id', exprRef('p.userId')),
						})
						.join(ids(), { on: eq('users.id', exprRef('b.id')) })
						.forUpdate(),
				)
				.dump().sql,
		).toBe(
			'WITH post_items AS (SELECT users.id FROM tenant.users) SELECT users.* FROM tenant.users JOIN tenant.post_items AS p ON users.id = p.user_id JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS b ON users.id = b.id FOR UPDATE OF users, p',
		);
	});

	it('tells a table aliased like a CTE from a CTE under another alias', () => {
		expect(
			snake
				.withSchema('tenant')
				.withCte('u')
				.as(snake.withSchema('tenant').select('users').columns(['id']))
				.query((q) =>
					q
						.select('jobs')
						.join('users', { as: 'u', on: onOwner('u') })
						.join('u', { as: 'c1', on: onOwner('c1') })
						.join(ids(), { on: onBatch })
						.forUpdate(),
				)
				.dump().sql,
		).toBe(
			`WITH u AS (SELECT users.id FROM tenant.users) SELECT jobs.* FROM tenant.jobs JOIN tenant.users AS u ON jobs.owner_id = u.id JOIN u AS c1 ON jobs.owner_id = c1.id ${range} FOR UPDATE OF jobs, u`,
		);
	});

	it('names the joined table of a batch root with a default include', () => {
		expect(
			plain
				.from(jobsBatch())
				.include('owner')
				.join('users', { as: 'u', on: onOwner('u') })
				.forUpdate()
				.dump().sql,
		).toBe(
			`SELECT jobs.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = jobs."ownerId"), '[]'::json) AS owner_json FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS "ownerId") AS jobs JOIN users AS u ON jobs."ownerId" = u.id FOR UPDATE OF u`,
		);
	});

	it('keeps the bare clause on a table join without a batch', () => {
		expect(
			snake
				.select('jobs')
				.join('users', { as: 'u', on: onOwner('u') })
				.forUpdate()
				.dump().sql,
		).toBe(
			'SELECT jobs.* FROM jobs JOIN users AS u ON jobs.owner_id = u.id FOR UPDATE',
		);
	});

	it('names the table in a CTE body that joins a batch', () => {
		expect(
			snake
				.withCte('c')
				.as(
					snake
						.select('jobs')
						.join(ids(), { on: onBatch })
						.columns(['id'])
						.forUpdate(),
				)
				.query((q) => q.select('c'))
				.dump().sql,
		).toBe(
			`WITH c AS (SELECT jobs.id FROM jobs ${range} FOR UPDATE OF jobs) SELECT c.* FROM c`,
		);
	});

	it('refuses a lock on a batch read alone', () => {
		expect(() => snake.from(ids()).forUpdate().dump()).toThrow(refusal);
		const guarded = batchValues(
			[[1], [null]],
			['id', 'label'],
			['integer', 'text'],
		);
		expect(() => snake.from(guarded).forUpdate().dump()).toThrow(refusal);
	});

	it('refuses a lock on a batch root aliased like a table joined to a batch', () => {
		expect(() =>
			snake.from(jobsBatch()).join(ids(), { on: onBatch }).forUpdate().dump(),
		).toThrow(refusal);
	});

	it('refuses a lock on a batch joined only to a CTE', () => {
		expect(() =>
			snake
				.withCte('c')
				.as(snake.select('users').columns(['id']))
				.query(
					snake
						.from(jobsBatch())
						.join('c', { on: onOwner('c') })
						.forUpdate(),
				)
				.dump(),
		).toThrow(refusal);
	});

	it('refuses a lock on a batch root with a joined include', () => {
		const included = plain.from(jobsBatch()).include('owner', { join: 'left' });
		expect(() => included.forUpdate().dump()).toThrow(refusal);
		expect(() =>
			included
				.join('users', { as: 'u', on: onOwner('u') })
				.forUpdate()
				.dump(),
		).toThrow(refusal);
	});
});
