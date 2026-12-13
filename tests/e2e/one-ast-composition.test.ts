/**
 * Composed statements on a real database (ADR 0012): a set operation keeps
 * its grouping, and an orm.recursive depth guard cuts the walk where it says.
 */
import {
	caseWhen,
	cast,
	createHookManager,
	createOrm,
	eq,
	exprRef,
	fn,
	isNull,
	literal,
	op,
	param,
	ref,
	schema,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
	getTestAdapter,
} from './testkit/index.js';

const SCHEMA = 'one_ast_composition_e2e';

const compositionSchema = schema({
	a_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	b_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	c_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: { type: 'integer', nullable: true },
	},
} as const);

const nodeRelations = schema({
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: ref('nodes', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
});

beforeAll(async () => {
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE a_values (id integer PRIMARY KEY, v integer NOT NULL);
		 CREATE TABLE b_values (id integer PRIMARY KEY, v integer NOT NULL);
		 CREATE TABLE c_values (id integer PRIMARY KEY, v integer NOT NULL);
		 INSERT INTO a_values (id, v) VALUES (1, 1);
		 INSERT INTO b_values (id, v) VALUES (1, 1);
		 INSERT INTO c_values (id, v) VALUES (1, 2);
		 CREATE TABLE nodes (id integer PRIMARY KEY, parent_id integer, hidden timestamp);
		 INSERT INTO nodes (id, parent_id) VALUES
		   (1, NULL), (2, 1), (3, 2), (4, 3), (5, 4), (6, 5);
		 CREATE TABLE chain (id integer PRIMARY KEY, hidden timestamp);`,
	);
});

afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

describe('composed statements on PostgreSQL (ADR 0012)', () => {
	it('AC8 real-db-union: A UNION ALL (B UNION C) keeps the duplicate the grouping keeps', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: compositionSchema, adapter }).withSchema(
			SCHEMA,
		);

		const rows = await orm.nql<{
			v: number;
		}>`a_values | select v | union all (b_values | select v | union (c_values | select v))`.all();

		expect(rows.map((row) => row.v).sort((x, y) => x - y)).toEqual([1, 1, 2]);
	});

	it('AC8 real-db-recursive: an orm.recursive walk longer than maxDepth stops at the cut-off', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({
			model: compositionSchema.model,
			adapter,
		}).withSchema(SCHEMA) as any;

		const rows = await orm
			.recursive('chain', {
				base: orm
					.select('nodes')
					.columns(['id', literal(1).as('depth')])
					.where(eq('id', 1)),
				step: orm
					.select('nodes')
					.join('chain', {
						on: eq('nodes.parentId', exprRef('chain.id')),
						as: 'chain',
					})
					.columns([
						'id',
						op('+', exprRef('chain.depth'), literal(1)).as('depth'),
					]),
				maxDepth: 3,
			})
			.orderBy('id')
			.all();

		expect(rows).toEqual([
			{ id: 1, depth: 1 },
			{ id: 2, depth: 2 },
			{ id: 3, depth: 3 },
		]);
	});

	it('filters the completed recursive walk with an outer comparison predicate', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: compositionSchema, adapter }).withSchema(
			SCHEMA,
		);
		const query = orm
			.recursive('chain', {
				base: orm.select('nodes').columns(['id']).where(eq('id', 1)),
				step: orm
					.select('nodes')
					.join('chain', {
						on: eq('nodes.parentId', exprRef('chain.id')),
						as: 'chain',
					})
					.columns(['id']),
			})
			.where(op('>', exprRef('id'), param(4)))
			.orderBy('id');

		const { sql, params } = query.dump();
		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE chain AS (SELECT nodes.id FROM one_ast_composition_e2e.nodes WHERE nodes.id = $1 UNION ALL SELECT nodes.id FROM one_ast_composition_e2e.nodes JOIN chain AS chain ON nodes.parent_id = chain.id) SELECT chain.* FROM chain WHERE chain.id > $2 ORDER BY chain.id ASC',
			params: [1, 4],
		});
		expect(await query.all()).toEqual([{ id: 5 }, { id: 6 }]);
	});

	it('filters the root row after a beforeQuery hook copies the include predicate', async () => {
		let copies = 0;
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
			hooks: createHookManager().beforeQuery((context) => {
				copies++;
				return {
					...context,
					intent: { ...structuredClone(context.intent), limit: 2 },
				};
			}),
		}).withSchema(SCHEMA);

		const rows = await orm
			.select('nodes')
			.include('parent', {
				join: 'left',
				where: op('=', exprRef('nodes.id'), param(2)),
			})
			.all();

		expect(copies).toBe(1);
		expect(rows.map((row) => row.id)).toEqual([2]);
	});

	it('filters a self-join by the written root qualifier in an include comparison', async () => {
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);

		const rows = await orm
			.select('nodes')
			.columns(['id'])
			.include('parent', {
				join: 'left',
				select: { type: 'fields', fields: ['id'] },
				where: fn('abs', exprRef('nodes.id')).eq(2),
			})
			.all();

		expect(rows).toEqual([{ id: 2, parent: { id: 1 } }]);
	});

	it('a step that joins its own CTE filters the table it scans, not the CTE named like a filtered table', async () => {
		const adapter = await getTestAdapter();
		const hidden = { type: 'timestamp', nullable: true } as const;
		const filtered = schema(
			{
				nodes: {
					id: { type: 'integer', primaryKey: true },
					parentId: { type: 'integer', nullable: true },
					hidden,
				},
				chain: { id: { type: 'integer', primaryKey: true }, hidden },
			},
			undefined,
			{ defaultFilters: { nodes: isNull('hidden'), chain: isNull('hidden') } },
		);
		const orm = createOrm({ schema: filtered, adapter }).withSchema(SCHEMA);
		const walk = (o: typeof orm) =>
			o
				.recursive('chain', {
					base: o.select('nodes').columns(['id']).where(eq('id', 1)),
					step: o
						.select('nodes')
						.join('chain', {
							on: eq('nodes.parentId', exprRef('chain.id')),
							as: 'chain',
						})
						.columns(['id']),
					unionAll: false,
				})
				.orderBy('id');
		expect(walk(orm).dump().sql).toBe(
			`WITH RECURSIVE chain AS (SELECT nodes.id FROM ${SCHEMA}.nodes WHERE nodes.hidden IS NULL AND nodes.id = $1 UNION SELECT nodes.id FROM ${SCHEMA}.nodes JOIN chain AS chain ON nodes.parent_id = chain.id WHERE nodes.hidden IS NULL) SELECT chain.* FROM chain ORDER BY chain.id ASC`,
		);
		await execInSchema(
			SCHEMA,
			"UPDATE nodes SET hidden = '2026-01-01' WHERE id = 3",
		);
		try {
			expect(
				(await walk(orm).all()).map((row) => (row as { id: number }).id),
			).toEqual([1, 2]);
			expect(
				(await walk(orm.withoutDefaultFilters() as typeof orm).all()).map(
					(row) => (row as { id: number }).id,
				),
			).toEqual([1, 2, 3, 4, 5, 6]);
		} finally {
			await execInSchema(SCHEMA, 'UPDATE nodes SET hidden = NULL WHERE id = 3');
		}
	});
});

describe('ordering, limiting and offsetting a set operation on PostgreSQL (#271)', () => {
	const setopSchema = schema({
		setop_calls: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
		},
		setop_ranked: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
		},
	} as const);

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`CREATE TABLE setop_calls (id integer PRIMARY KEY, path text NOT NULL, line integer NOT NULL, verified boolean NOT NULL);
			 INSERT INTO setop_calls VALUES (1,'p1',2,true),(3,'p1',2,true),(5,'p2',1,true),(2,'p1',2,false),(4,'p0',5,false),(6,'p2',9,false);
			 CREATE TABLE setop_ranked (id integer PRIMARY KEY, path text NOT NULL, line integer NOT NULL, verified boolean NOT NULL);
			 INSERT INTO setop_ranked VALUES (1,'p1',2,true),(3,'p1',2,true),(8,'p1',5,true),(2,'p1',2,false),(4,'p0',5,false);`,
		);
	});

	const ormWith = async (hooks?: ReturnType<typeof createHookManager>) =>
		createOrm({
			schema: setopSchema,
			adapter: await getTestAdapter(),
			...(hooks !== undefined && { hooks }),
		}).withSchema(SCHEMA);
	type Orm = Awaited<ReturnType<typeof ormWith>>;
	const arm = (orm: Orm, verified: boolean) =>
		orm
			.select('setop_calls')
			.where(eq('verified', verified))
			.columns(['id', 'path', 'line']);

	it('orders, caps and offsets the combined rows of a set operation (#271)', async () => {
		const orm = await ormWith();
		const capped = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.all();
		expect(capped.map((row) => row.line)).toEqual([9, 5]);
		const offset = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('id')
			.limit(2)
			.offset(1)
			.all();
		expect(offset.map((row) => row.id)).toEqual([2, 3]);
	});

	it('first() returns the first row of an ordered set operation (#271)', async () => {
		const sqls: string[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (ctx.sql !== undefined) sqls.push(ctx.sql);
			return rows;
		});
		const orm = await ormWith(hooks);
		const lowest = await arm(orm, false)
			.unionAll(arm(orm, true))
			.orderBy('line')
			.first();
		expect(lowest).toEqual({ id: 5, path: 'p2', line: 1 });
		const highest = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.first();
		expect(highest).toEqual({ id: 6, path: 'p2', line: 9 });
		expect(sqls).toHaveLength(2);
		expect(sqls[1]?.endsWith('ORDER BY line DESC')).toBe(true);
		// first() reads the ordered rows as asked: no LIMIT in either arm.
		for (const sql of sqls) expect(sql).not.toContain('LIMIT');
	});

	it("passes the ordered set operation's SQL to afterQuery (#271)", async () => {
		const sqls: string[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (ctx.sql !== undefined) sqls.push(ctx.sql);
			return rows;
		});
		const orm = await ormWith(hooks);
		await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.all();
		expect(sqls).toHaveLength(1);
		expect(sqls[0]?.endsWith('ORDER BY line DESC LIMIT 2')).toBe(true);
		const paged = arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.offset(1);
		expect((await paged.all()).map((row) => row.line)).toEqual([5, 2]);
		expect((await paged.first())?.line).toBe(5);
		expect(sqls).toHaveLength(3);
		for (const sql of sqls.slice(1))
			expect(sql.endsWith('ORDER BY line DESC LIMIT 2 OFFSET 1')).toBe(true);
	});

	it('orders by an aliased expression of the first arm, whatever the second arm calls that column (#271)', async () => {
		const orm = await ormWith();
		const first = () =>
			orm
				.select('setop_ranked')
				.columns([
					caseWhen(eq('verified', true), literal(0))
						.else(literal(1))
						.as('rank'),
					'path',
					'line',
					'id',
				]);
		const second = (rank: unknown) =>
			orm
				.select('setop_ranked')
				.where(eq('id', 2))
				.columns([rank, 'path', 'line', 'id'] as never);
		const order = [
			{ column: 'rank' },
			{ column: 'path' },
			{ column: 'line' },
			{ column: 'id', direction: 'desc' as const },
		];
		for (const rank of [
			literal(0).as('rank'),
			literal(0).as('other'),
			literal(0),
		]) {
			const query = first().unionAll(second(rank)).orderBy(order);
			expect(
				query
					.dump()
					.sql.endsWith('ORDER BY rank ASC, path ASC, line ASC, id DESC'),
			).toBe(true);
			expect((await query.all()).map((row) => row.id)).toEqual([
				3, 2, 1, 8, 4, 2,
			]);
		}
	});

	it('leaves an ambiguous ORDER BY name to PostgreSQL (#271)', async () => {
		const orm = await ormWith();
		const query = orm
			.select('setop_calls')
			.columns([
				exprRef('setop_calls.id').as('int4'),
				cast(param(7), 'integer'),
			])
			.unionAll(orm.select('setop_calls').columns(['id', 'line'] as never))
			.orderBy('int4');
		expect(query.dump().sql.endsWith('ORDER BY int4 ASC')).toBe(true);
		await expect(query.all()).rejects.toThrow('ORDER BY "int4" is ambiguous');
	});
});

describe('outer clauses on a recursive caller walk (#1319)', () => {
	const graph = schema({
		symbols: { id: { type: 'bigint', js: 'bigint', primaryKey: true } },
		calls: {
			callerId: { type: 'bigint', js: 'bigint', primaryKey: true },
			calleeId: { type: 'bigint', js: 'bigint', primaryKey: true },
		},
	} as const);

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`
			CREATE TABLE symbols (id bigint PRIMARY KEY);
			CREATE TABLE calls (
				caller_id bigint NOT NULL,
				callee_id bigint NOT NULL,
				PRIMARY KEY (caller_id, callee_id)
			);
			INSERT INTO symbols (id) VALUES (1), (3), (4), (5), (42);
			INSERT INTO calls (caller_id, callee_id) VALUES
				(1, 42), (3, 42), (3, 1), (4, 3), (5, 4);
		`,
		);
	});

	async function walkFactory(hooks?: ReturnType<typeof createHookManager>) {
		const orm = createOrm({
			schema: graph,
			adapter: await getTestAdapter(),
			...(hooks !== undefined && { hooks }),
		}).withSchema(SCHEMA);
		return () =>
			orm.recursive<{ id: bigint; depth?: number }>('walk', {
				base: orm
					.select('symbols')
					.where(eq('id', 42n))
					.columns(['id', literal(0).as('depth')]),
				step: orm
					.select('calls')
					.join('walk', {
						as: 'walk',
						on: eq('calls.calleeId', exprRef('walk.id')),
					})
					.columns([
						'callerId',
						op('+', exprRef('walk.depth'), literal(1)).as('depth'),
					]),
				maxDepth: 3,
				unionAll: false,
			});
	}

	async function withStatementCount(
		run: (count: () => number) => Promise<void>,
	) {
		const { default: pg } = await import('pg');
		const { vi } = await import('vitest');
		// Count statements sent through a real client, including clients leased from the pool.
		const send = vi.spyOn(pg.Client.prototype, 'query');
		try {
			await run(() => send.mock.calls.length);
		} finally {
			send.mockRestore();
		}
	}

	it('AC10 real-db-recursive-distinct: an orm.recursive walk returns each reached id once', async () => {
		const walk = await walkFactory();
		expect(await walk().columns(['id']).orderBy('id').all()).toEqual([
			{ id: 1n },
			{ id: 3n },
			{ id: 3n },
			{ id: 4n },
			{ id: 4n },
			{ id: 5n },
			{ id: 42n },
		]);
		expect(await walk().columns(['id']).orderBy('id').distinct().all()).toEqual(
			[{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }],
		);
		expect(
			await walk()
				.columns(['id', 'depth'])
				.orderBy('id')
				.orderBy('depth')
				.distinctOn('id')
				.all(),
		).toEqual([
			{ id: 1n, depth: 1 },
			{ id: 3n, depth: 1 },
			{ id: 4n, depth: 2 },
			{ id: 5n, depth: 3 },
			{ id: 42n, depth: 0 },
		]);
		expect(
			await walk().columns(['id']).orderBy('id').groupBy(['id']).all(),
		).toEqual([{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
		expect(
			await walk()
				.columns(['id'])
				.orderBy('id')
				.limit(2)
				.offset(1)
				.distinct()
				.all(),
		).toEqual([{ id: 3n }, { id: 4n }]);
	});

	it('AC9 real-db-recursive-distinct: a read started before a builder change keeps its keys', async () => {
		const { setImmediate } = await import('node:timers/promises');
		let reportEntry!: (event: 'entered') => void;
		const entered = new Promise<'entered'>((resolve) => {
			reportEntry = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const before: (boolean | undefined)[] = [];
		const after: (readonly string[] | undefined)[] = [];
		const hooks = createHookManager()
			.beforeQuery(async (context) => {
				before.push(context.intent.distinct);
				reportEntry('entered');
				await gate;
				return context;
			})
			.afterQuery(({ intent }, rows) => {
				after.push(intent.distinctOn);
				return intent.distinctOn && Array.isArray(rows)
					? (rows.slice(1) as typeof rows)
					: rows;
			});
		const walk = await walkFactory(hooks);
		const builder = walk().columns(['id']).orderBy('id');
		await withStatementCount(async (count) => {
			const pending = builder.all();
			let settled = false;
			const finished = pending.then(
				() => {
					settled = true;
					return 'completed before hook';
				},
				() => {
					settled = true;
					return 'failed before hook';
				},
			);
			try {
				expect(await Promise.race([entered, finished])).toBe('entered');
				builder.distinct();
				await setImmediate();
				expect(count()).toBe(0);
				expect(settled).toBe(false);
			} finally {
				release();
				await finished;
			}
			expect(await pending).toEqual([
				{ id: 1n },
				{ id: 3n },
				{ id: 3n },
				{ id: 4n },
				{ id: 4n },
				{ id: 5n },
				{ id: 42n },
			]);
		});
		expect(await builder.all()).toEqual([
			{ id: 1n },
			{ id: 3n },
			{ id: 4n },
			{ id: 5n },
			{ id: 42n },
		]);
		expect(
			await walk().columns(['id']).orderBy('id').distinctOn('id').execute(),
		).toEqual([{ id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
		expect(before).toEqual([undefined, true, undefined]);
		expect(after).toEqual([undefined, undefined, ['id']]);
	});

	it.each([false, true])(
		'AC9 real-db-recursive-distinct: waits for a paused hook before sending SQL (distinct: %s)',
		async (distinct) => {
			const { setImmediate } = await import('node:timers/promises');
			let reportEntry!: (event: 'entered') => void;
			const entered = new Promise<'entered'>((resolve) => {
				reportEntry = resolve;
			});
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const failure = new Error('hook refused after release');
			const walk = await walkFactory(
				createHookManager().beforeQuery(async () => {
					reportEntry('entered');
					await gate;
					throw failure;
				}),
			);
			await withStatementCount(async (count) => {
				const builder = walk().columns(['id']);
				if (distinct) builder.distinct();
				const outcome = builder.all().then(
					() => 'completed before hook',
					(error: unknown) => error,
				);
				try {
					expect(await Promise.race([entered, outcome])).toBe('entered');
					await setImmediate();
					expect(count()).toBe(0);
				} finally {
					release();
					await outcome;
				}
				expect(await outcome).toBe(failure);
				expect(count()).toBe(0);
			});
		},
	);

	it('RT4b real-db-recursive-distinct: a refused name does not send the recursive statement', async () => {
		const { default: pg } = await import('pg');
		const walk = await walkFactory();
		const withRefusingHook = await walkFactory(
			createHookManager().beforeQuery(() => {
				throw new Error('hook refused first');
			}),
		);
		const originalQuery = pg.Client.prototype.query;
		await withStatementCount(async (count) => {
			const message =
				"Local relation 'walk' does not project expression column 'nope'.";
			await expect(
				walk().columns(['id']).distinctOn('nope').all(),
			).rejects.toMatchObject({ message });
			expect(count()).toBe(0);
			await expect(
				walk().columns(['id']).groupBy(['nope']).all(),
			).rejects.toMatchObject({ message });
			expect(count()).toBe(0);
			await expect(
				withRefusingHook().columns(['id']).distinctOn('nope').all(),
			).rejects.toThrow(/^hook refused first$/);
			expect(count()).toBe(0);
			expect(
				await walk().columns(['id']).orderBy('id').distinct().all(),
			).toEqual([{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
			expect(count()).toBe(1);
		});
		expect(pg.Client.prototype.query).toBe(originalQuery);
	});

	it('RT4b restores the client when the statement count check throws', async () => {
		const { default: pg } = await import('pg');
		const originalQuery = pg.Client.prototype.query;
		const failure = new Error('statement count check failed');
		await expect(
			withStatementCount(async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(pg.Client.prototype.query).toBe(originalQuery);
	});
});
