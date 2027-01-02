import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { inspect } from 'node:util';
import {
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL as generatePgDDL,
} from '@dbsp/adapter-pgsql';
import {
	aggOrderBy,
	and,
	any,
	avg,
	batchValues,
	boolFn,
	caseWhen,
	cast,
	coalesce,
	count,
	createHookManager,
	createOrm,
	denseRank,
	distinct,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	getSchemaFromDb,
	gt,
	gte,
	inArray,
	inSubquery,
	isDistinctFrom,
	isNotNull,
	isNull,
	lag,
	lead,
	like,
	literal,
	lt,
	lte,
	ModelIRImpl,
	max,
	min,
	neq,
	none,
	not,
	nqlRaw,
	op,
	or,
	outerRef,
	param,
	rangeContainedBy,
	rangeContains,
	rangeOverlaps,
	rank,
	ref,
	relationColumn,
	rowNumber,
	schema,
	star,
	subquery,
	sum,
	wAvg,
	wCount,
	wMax,
	wMin,
	wSum,
} from '@dbsp/core';
import type { Adapter, WhereIntent } from '@dbsp/types';
import { afterAll, expect, it, onTestFinished, vi } from 'vitest';
import {
	compareSchemata,
	createSqliteAdapter,
	generateDDL,
	introspect,
	openSqliteDatabase,
} from '../../packages/adapter-sqlite/src/index.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

afterAll(closeTestDb);

it('preserves declared enum order and comparisons in PostgreSQL and SQLite', async () => {
	const postgres = await (await getTestPool()).connect();
	onTestFinished(() => postgres.release(true));
	const sqlite = openSqliteDatabase();
	onTestFinished(() => sqlite.close());
	const definition = schema(
		{
			tasks: {
				id: { type: 'integer', primaryKey: true },
				phase: { type: 'text', dbType: { enum: 'status' }, nullable: true },
			},
		},
		undefined,
		undefined,
		{ enums: { status: ['queued', 'active', 'done', "a'b", '00', 'étude'] } },
	);
	await postgres.query(`
		CREATE TEMP TABLE enum_session (id INT);
		CREATE TYPE pg_temp.status AS ENUM ('queued', 'active', 'done', 'a''b', '00', 'étude');
		CREATE TEMP TABLE tasks (id INT PRIMARY KEY, phase pg_temp.status);
	`);
	for (const sql of generateDDL(definition.model)) sqlite.exec(sql);
	const seed =
		"INSERT INTO tasks VALUES (1,'active'),(2,'done'),(3,'queued'),(4,NULL),(5,'a''b'),(6,'étude'),(7,'00');";
	await postgres.query(seed);
	sqlite.exec(seed);
	const caseLabels =
		"WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'done' THEN 2 WHEN 'a''b' THEN 3 WHEN '00' THEN 4 WHEN 'étude' THEN 5 END";
	for (const [namespace, adapter] of [
		[
			'pg_temp',
			createPgAdapter(postgres, {
				borrowedClient: true,
				schemaName: 'pg_temp',
			}),
		],
		['main', createSqliteAdapter(sqlite)],
	] as const) {
		const orm = createOrm({
			schema: definition,
			adapter,
			unsupportedFeatures: 'error',
		});
		const tasks = orm.select('tasks').columns(['id', 'phase']);
		const lite = namespace === 'main';
		const source = lite
			? 'SELECT "tasks"."id", "tasks"."phase" FROM "main"."tasks"'
			: 'SELECT tasks.id, tasks.phase FROM pg_temp.tasks';
		const phase = lite ? '"tasks"."phase"' : 'tasks.phase';
		const rank = lite ? `CASE ${phase} ${caseLabels}` : phase;
		const nativeOperand = 'CASE WHEN false THEN tasks.phase ELSE $1 END';
		const compare = lite ? `CASE $1 ${caseLabels}` : nativeOperand;
		const asc = lite ? 'ASC NULLS LAST' : 'ASC';
		const desc = lite ? 'DESC NULLS FIRST' : 'DESC';
		const id = lite ? '"tasks"."id"' : 'tasks.id';
		const ascending = tasks.orderBy('phase').orderBy('id');
		expect([ascending.dump().sql, ascending.dump().params]).toStrictEqual([
			`${source} ORDER BY ${rank} ${asc}, ${id} ${asc}`,
			[],
		]);
		expect(await ascending.all()).toStrictEqual([
			{ id: 3, phase: 'queued' },
			{ id: 1, phase: 'active' },
			{ id: 2, phase: 'done' },
			{ id: 5, phase: "a'b" },
			{ id: 7, phase: '00' },
			{ id: 6, phase: 'étude' },
			{ id: 4, phase: null },
		]);
		const descending = tasks.orderBy('phase', 'desc');
		expect([descending.dump().sql, descending.dump().params]).toStrictEqual([
			`${source} ORDER BY ${rank} ${desc}`,
			[],
		]);
		expect(await descending.all()).toStrictEqual([
			{ id: 4, phase: null },
			{ id: 6, phase: 'étude' },
			{ id: 7, phase: '00' },
			{ id: 5, phase: "a'b" },
			{ id: 2, phase: 'done' },
			{ id: 1, phase: 'active' },
			{ id: 3, phase: 'queued' },
		]);
		const equal = tasks.where(eq('phase', "a'b"));
		expect([equal.dump().sql, equal.dump().params]).toStrictEqual([
			`${source} WHERE ${phase} = ${lite ? '$1' : nativeOperand}`,
			["a'b"],
		]);
		expect(await equal.all()).toStrictEqual([{ id: 5, phase: "a'b" }]);
		for (const read of [
			tasks.where(gt('phase', 'active')).orderBy('phase'),
			orm.nql`tasks | where phase > 'active' | select id, phase | order by phase`,
		]) {
			const dump = await read.dump();
			expect([dump.sql, dump.params]).toStrictEqual([
				`${source} WHERE ${rank} > ${compare} ORDER BY ${rank} ${asc}`,
				['active'],
			]);
			expect(await read.all()).toStrictEqual([
				{ id: 2, phase: 'done' },
				{ id: 5, phase: "a'b" },
				{ id: 7, phase: '00' },
				{ id: 6, phase: 'étude' },
			]);
		}
	}
});

it('seeks to both indexed cursor keys in PostgreSQL and SQLite', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE events (seq INTEGER NOT NULL, score INTEGER NOT NULL);
		INSERT INTO events SELECT id, 1 FROM generate_series(1, 100000) AS id;
		CREATE UNIQUE INDEX events_score_seq ON events (score, seq);`);
	await client.query('VACUUM ANALYZE events');
	database.exec(`CREATE TABLE events (seq INTEGER NOT NULL, score INTEGER NOT NULL);
		WITH RECURSIVE seq(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM seq WHERE id < 100000)
		INSERT INTO events SELECT id, 1 FROM seq;
		CREATE UNIQUE INDEX events_score_seq ON events (score, seq);`);
	const definition = schema({
		events: {
			seq: { type: 'integer', nullable: false },
			score: { type: 'integer', nullable: false },
		},
	});
	const pgQueries = vi.spyOn(client, 'query');
	const sqliteStepped = vi.fn();
	const prepare = database.prepare.bind(database);
	const liteStatements = vi
		.spyOn(database, 'prepare')
		.mockImplementation((sql) => {
			const statement = prepare(sql);
			const run = statement.all.bind(statement);
			vi.spyOn(statement, 'all').mockImplementation((...bindings) => {
				const rows = Reflect.apply(run, undefined, bindings);
				sqliteStepped(statement.sourceSQL, bindings, rows.length, rows.at(-1));
				return rows;
			});
			return statement;
		});
	const pgResult = (sql: string, values: readonly number[]) => {
		expect(pgQueries).toHaveBeenCalledWith(
			expect.objectContaining({ text: sql, values }),
		);
		const submittedSelect = pgQueries.mock.calls.findIndex(
			([query]: readonly unknown[]) =>
				typeof query === 'object' &&
				query !== null &&
				'text' in query &&
				query.text === sql,
		);
		return pgQueries.mock.results[submittedSelect]!.value;
	};
	for (const [postgres, adapter] of [
		[
			true,
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		[false, createSqliteAdapter(database)],
	] as const) {
		const receipt = vi.fn();
		let reorder = false;
		const hooks = createHookManager()
			.beforeQuery((context) => {
				if (reorder && context.intent.orderBy)
					return {
						...context,
						intent: {
							...context.intent,
							orderBy: context.intent.orderBy.slice(0, 2).reverse(),
						},
					};
			})
			.afterQuery(({ sql, parameters }) => {
				receipt(sql, parameters);
			});
		const orm = createOrm({ schema: definition, adapter, hooks });
		const read = orm
			.select('events')
			.columns(['seq'])
			.orderBy('score')
			.orderBy('seq');
		const seed = await read
			.where(gte('seq', 95000))
			.cursorPaginate({ limit: 1 });
		expect(seed.nextCursor).toBe(
			Buffer.from('{"score":1,"seq":95000}').toString('base64'),
		);
		receipt.mockClear();
		pgQueries.mockClear();
		liteStatements.mockClear();
		sqliteStepped.mockClear();
		const page = await read.cursorPaginate({
			limit: 20,
			cursor: seed.nextCursor,
		});
		expect(page.data.map(({ seq }) => seq)).toStrictEqual([
			95001, 95002, 95003, 95004, 95005, 95006, 95007, 95008, 95009, 95010,
			95011, 95012, 95013, 95014, 95015, 95016, 95017, 95018, 95019, 95020,
		]);
		expect([page.hasPrevPage, page.hasNextPage]).toStrictEqual([true, true]);
		const select = postgres
			? 'SELECT events.seq, CAST(events.score AS text) AS __dbsp_cursor_0, CAST(events.seq AS text) AS __dbsp_cursor_1 FROM pg_temp.events'
			: 'SELECT "events"."score" AS "__dbsp_cursor_0", "events"."seq" AS "__dbsp_cursor_1", "events"."seq" FROM "main"."events"';
		const forward = postgres
			? `${select} WHERE ROW(events.score, events.seq) > ROW($1, $2) AND (events.score > $1 OR events.score = $1 AND events.seq > $2) ORDER BY events.score ASC NULLS LAST, events.seq ASC NULLS LAST LIMIT 21`
			: `${select} WHERE ("events"."score", "events"."seq") > ($1, $2) AND "events"."score" >= $1 ORDER BY "events"."score" ASC NULLS LAST, "events"."seq" ASC NULLS LAST LIMIT 21`;
		expect(receipt.mock.calls).toStrictEqual([
			[forward, postgres ? [1, 95000] : [1n, 95000n]],
		]);
		if (postgres) {
			const stepped = await pgResult(forward, [1, 95000]);
			expect(stepped).toHaveProperty('rowCount', 21);
			expect(stepped).toHaveProperty('rows.20', [95021, '1', '95021']);
			const plan = await client.query<{
				'QUERY PLAN': { Plan: { Plans: object[] } }[];
			}>(`EXPLAIN (FORMAT JSON) ${forward}`, [1, 95000]);
			expect(plan.rows[0]!['QUERY PLAN'][0]!.Plan.Plans).toContainEqual(
				expect.objectContaining({
					'Index Name': 'events_score_seq',
					'Index Cond': '(ROW(score, seq) > ROW(1, 95000))',
				}),
			);
		} else {
			expect(liteStatements).toHaveBeenCalledWith(forward);
			expect(sqliteStepped.mock.calls).toStrictEqual([
				[forward, [{ $1: 1n, $2: 95000n }], 21, [1n, 95021n, 95021n]],
			]);
			const [sql, [bindings]] = sqliteStepped.mock.calls[0]!;
			const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(bindings);
			expect(plan.map(({ detail }) => detail)).toContain(
				'SEARCH main.events USING COVERING INDEX events_score_seq ((score,seq)>(?,?))',
			);
		}
		receipt.mockClear();
		pgQueries.mockClear();
		sqliteStepped.mockClear();
		const previous = await read.cursorPaginate({
			limit: 2,
			cursor: page.prevCursor,
			direction: 'backward',
		});
		expect(previous.data).toStrictEqual([{ seq: 94999 }, { seq: 95000 }]);
		expect(previous.hasPrevPage).toBe(true);
		expect(previous.prevCursor).toBe(
			Buffer.from('{"score":1,"seq":94999}').toString('base64'),
		);
		const backward = postgres
			? `${select} WHERE ROW(events.score, events.seq) < ROW($1, $2) AND (events.score < $1 OR events.score = $1 AND events.seq < $2) ORDER BY events.score DESC NULLS FIRST, events.seq DESC NULLS FIRST LIMIT 3`
			: `${select} WHERE ("events"."score", "events"."seq") < ($1, $2) AND "events"."score" <= $1 ORDER BY "events"."score" DESC NULLS FIRST, "events"."seq" DESC NULLS FIRST LIMIT 3`;
		expect(receipt.mock.calls).toStrictEqual([
			[backward, postgres ? [1, 95001] : [1n, 95001n]],
		]);
		if (postgres) {
			const stepped = await pgResult(backward, [1, 95001]);
			expect(stepped).toHaveProperty('rowCount', 3);
			expect(stepped).toHaveProperty('rows.2', [94998, '1', '94998']);
		} else {
			expect(sqliteStepped.mock.calls).toStrictEqual([
				[backward, [{ $1: 1n, $2: 95001n }], 3, [1n, 94998n, 94998n]],
			]);
		}

		receipt.mockClear();
		pgQueries.mockClear();
		sqliteStepped.mockClear();
		reorder = true;
		const changedOrder = await read
			.orderBy('score')
			.where(gte('seq', 94990))
			.cursorPaginate({ limit: 2, cursor: seed.nextCursor });
		expect(changedOrder.data).toStrictEqual([{ seq: 95001 }, { seq: 95002 }]);
		const afterHook = postgres
			? 'SELECT events.seq, CAST(events.seq AS text) AS __dbsp_cursor_0, CAST(events.score AS text) AS __dbsp_cursor_1 FROM pg_temp.events WHERE events.seq >= $1 AND ROW(events.seq, events.score) > ROW($2, $3) AND (events.seq > $2 OR events.seq = $2 AND events.score > $3) ORDER BY events.seq ASC NULLS LAST, events.score ASC NULLS LAST LIMIT 3'
			: 'SELECT "events"."seq" AS "__dbsp_cursor_0", "events"."score" AS "__dbsp_cursor_1", "events"."seq" FROM "main"."events" WHERE "events"."seq" >= $1 AND ("events"."seq", "events"."score") > ($2, $3) AND "events"."seq" >= $2 ORDER BY "events"."seq" ASC NULLS LAST, "events"."score" ASC NULLS LAST LIMIT 3';
		expect(receipt.mock.calls).toStrictEqual([
			[afterHook, postgres ? [94990, 95000, 1] : [94990n, 95000n, 1n]],
		]);
		if (postgres) {
			await pgResult(afterHook, [94990, 95000, 1]);
		} else {
			expect(sqliteStepped.mock.calls).toStrictEqual([
				[
					afterHook,
					[{ $1: 94990n, $2: 95000n, $3: 1n }],
					3,
					[95003n, 1n, 95003n],
				],
			]);
		}
		reorder = false;
		pgQueries.mockClear();
		liteStatements.mockClear();
		await expect(
			read.cursorPaginate({
				limit: 2,
				cursor: Buffer.from('{"score":1}').toString('base64'),
			}),
		).rejects.toThrow("cursor is missing ordered key 'seq'");
		expect(pgQueries).not.toHaveBeenCalled();
		expect(liteStatements).not.toHaveBeenCalled();
		const earlierGroup = 'INSERT INTO events VALUES (-1, 0)';
		if (postgres) await client.query(earlierGroup);
		else database.exec(earlierGroup);
		const nullBoundary = await orm
			.select('events')
			.columns(['score', 'seq'])
			.orderBy('score')
			.orderBy('seq', 'asc', { nulls: 'first' })
			.cursorPaginate({
				limit: 2,
				cursor: Buffer.from('{"score":1,"seq":null}').toString('base64'),
			});
		expect(nullBoundary.data).toStrictEqual([
			{ score: 1, seq: 1 },
			{ score: 1, seq: 2 },
		]);
		const nextGroup = 'INSERT INTO events VALUES (1, 2), (2, 2)';
		if (postgres) await client.query(nextGroup);
		else database.exec(nextGroup);
		const crossGroup = await read.columns(['score', 'seq']).cursorPaginate({
			limit: 2,
			cursor: Buffer.from('{"score":1,"seq":99999}').toString('base64'),
		});
		expect(crossGroup.data).toStrictEqual([
			{ score: 1, seq: 100000 },
			{ score: 2, seq: 1 },
		]);
		const mixed = await orm
			.select('events')
			.columns(['score', 'seq'])
			.orderBy('score')
			.orderBy('seq', 'desc')
			.cursorPaginate({
				limit: 2,
				cursor: Buffer.from('{"score":1,"seq":2}').toString('base64'),
			});
		expect(mixed.data).toStrictEqual([
			{ score: 1, seq: 1 },
			{ score: 2, seq: 2 },
		]);
		if (!postgres) {
			database.exec(`DROP INDEX events_score_seq;
				CREATE INDEX events_present_score_seq ON events(score, seq) WHERE score IS NOT NULL;`);
			sqliteStepped.mockClear();
			const partialForward = await read.cursorPaginate({
				limit: 20,
				cursor: seed.nextCursor,
			});
			const partialBackward = await read.cursorPaginate({
				limit: 2,
				cursor: page.prevCursor,
				direction: 'backward',
			});
			expect(partialForward).toStrictEqual(page);
			expect(partialBackward).toStrictEqual(previous);
			expect(sqliteStepped.mock.calls).toStrictEqual([
				[forward, [{ $1: 1n, $2: 95000n }], 21, [1n, 95021n, 95021n]],
				[backward, [{ $1: 1n, $2: 95001n }], 3, [1n, 94998n, 94998n]],
			]);
			for (const [[sql, [bindings]], operator] of [
				[sqliteStepped.mock.calls[0]!, '>'],
				[sqliteStepped.mock.calls[1]!, '<'],
			] as const) {
				const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(bindings);
				expect(plan.map(({ detail }) => detail)).toContain(
					`SEARCH main.events USING COVERING INDEX events_present_score_seq ((score,seq)${operator}(?,?))`,
				);
			}
		}
	}
});

it('resumes a three-key window and keeps a later nullable cursor key scalar on both engines', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `TABLE entries (id integer NOT NULL, score integer NOT NULL, lane integer NOT NULL, slot integer);
		INSERT INTO entries VALUES (1,10,20,5),(2,10,20,7),(3,10,20,NULL),(4,10,21,NULL),(5,11,20,8);`;
	await client.query(`CREATE TEMP ${setup}`);
	database.exec(`CREATE ${setup}`);
	const required = { type: 'integer', nullable: false } as const;
	const definition = schema({
		entries: {
			id: required,
			score: required,
			lane: required,
			slot: { type: 'integer', nullable: true },
		},
	});
	for (const [postgres, adapter] of [
		[
			true,
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		[false, createSqliteAdapter(database)],
	] as const) {
		const receipt = vi.fn();
		const hooks = createHookManager().afterQuery(({ sql, parameters }) => {
			receipt(sql, parameters);
		});
		const orm = createOrm({ schema: definition, adapter, hooks });
		const window = orm
			.select('entries')
			.columns(['id', rowNumber().orderBy('id').as('position')])
			.orderBy('score')
			.orderBy('lane')
			.orderBy('id');
		const first = await window.cursorPaginate({ limit: 1 });
		const resumed = await window.cursorPaginate({
			limit: 3,
			cursor: first.nextCursor,
		});
		expect(resumed.data).toStrictEqual([
			{ id: 2, position: 2n },
			{ id: 3, position: 3n },
			{ id: 4, position: 4n },
		]);
		expect(receipt).toHaveBeenLastCalledWith(
			postgres
				? 'SELECT __dbsp_page.* FROM (SELECT entries.id, row_number() OVER (ORDER BY entries.id ASC) AS position, CAST(entries.score AS text) AS __dbsp_cursor_0, CAST(entries.lane AS text) AS __dbsp_cursor_1, CAST(entries.id AS text) AS __dbsp_cursor_2, entries.score AS __dbsp_sort_0, entries.lane AS __dbsp_sort_1, entries.id AS __dbsp_sort_2 FROM pg_temp.entries) AS __dbsp_page WHERE ROW(__dbsp_page.__dbsp_sort_0, __dbsp_page.__dbsp_sort_1, __dbsp_page.__dbsp_sort_2) > ROW($1, $2, $3) AND (__dbsp_page.__dbsp_sort_0 > $1 OR __dbsp_page.__dbsp_sort_0 = $1 AND (__dbsp_page.__dbsp_sort_1 > $2 OR __dbsp_page.__dbsp_sort_1 = $2 AND __dbsp_page.__dbsp_sort_2 > $3)) ORDER BY __dbsp_page.__dbsp_sort_0 ASC NULLS LAST, __dbsp_page.__dbsp_sort_1 ASC NULLS LAST, __dbsp_page.__dbsp_sort_2 ASC NULLS LAST LIMIT 4'
				: 'SELECT "__dbsp_page".* FROM (SELECT "entries"."score" AS "__dbsp_cursor_0", "entries"."lane" AS "__dbsp_cursor_1", "entries"."id" AS "__dbsp_cursor_2", "entries"."id", "row_number"() OVER (ORDER BY "entries"."id" ASC NULLS LAST) AS "position" FROM "main"."entries") AS "__dbsp_page" WHERE ("__dbsp_page"."__dbsp_cursor_0", "__dbsp_page"."__dbsp_cursor_1", "__dbsp_page"."__dbsp_cursor_2") > ($1, $2, $3) AND "__dbsp_page"."__dbsp_cursor_0" >= $1 ORDER BY "__dbsp_page"."__dbsp_cursor_0" ASC NULLS LAST, "__dbsp_page"."__dbsp_cursor_1" ASC NULLS LAST, "__dbsp_page"."__dbsp_cursor_2" ASC NULLS LAST LIMIT 4',
			postgres ? [10, 20, 1] : [10n, 20n, 1n],
		);
		const nullable = await orm
			.select('entries')
			.columns(['id'])
			.orderBy('score')
			.orderBy('slot')
			.orderBy('id')
			.cursorPaginate({
				limit: 3,
				cursor: Buffer.from('{"score":10,"slot":7,"id":2}').toString('base64'),
			});
		expect(nullable.data).toStrictEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
		expect(receipt).toHaveBeenLastCalledWith(
			postgres
				? 'SELECT entries.id, CAST(entries.score AS text) AS __dbsp_cursor_0, CAST(entries.slot AS text) AS __dbsp_cursor_1, CAST(entries.id AS text) AS __dbsp_cursor_2 FROM pg_temp.entries WHERE entries.score > $1 OR entries.score = $1 AND (entries.slot > $2 OR entries.slot IS NULL OR entries.slot = $2 AND entries.id > $3) ORDER BY entries.score ASC NULLS LAST, entries.slot ASC NULLS LAST, entries.id ASC NULLS LAST LIMIT 4'
				: 'SELECT "entries"."score" AS "__dbsp_cursor_0", "entries"."slot" AS "__dbsp_cursor_1", "entries"."id" AS "__dbsp_cursor_2", "entries"."id" FROM "main"."entries" WHERE "entries"."score" > $1 OR "entries"."score" = $1 AND ("entries"."slot" > $2 OR "entries"."slot" IS NULL OR "entries"."slot" = $2 AND "entries"."id" > $3) ORDER BY "entries"."score" ASC NULLS LAST, "entries"."slot" ASC NULLS LAST, "entries"."id" ASC NULLS LAST LIMIT 4',
			postgres ? [10, 7, 2] : [10n, 7n, 2n],
		);
	}
});

it('counts SQLite read shapes and resumes cursors with database values like PostgreSQL', async () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema(
		{
			posts: {
				id,
				score: { type: 'integer', nullable: true },
				lane: { type: 'integer', nullable: true },
				kept: 'boolean',
				label: 'text',
				__dbsp_cursor_rank: 'integer',
			},
			post_names: { id },
			ranks: {
				id,
				post_id: ref('posts', { inverse: 'postRank', unique: true }),
				weight: 'integer',
			},
		},
		undefined,
		{ defaultFilters: { posts: eq('kept', true) } },
	);
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const setup = `CREATE TABLE posts(id integer PRIMARY KEY, score integer, lane integer, kept boolean, label text NOT NULL, __dbsp_cursor_rank integer NOT NULL);
		CREATE TABLE ranks(id integer PRIMARY KEY, post_id integer NOT NULL UNIQUE REFERENCES posts, weight integer NOT NULL);
		INSERT INTO posts VALUES (1,9,1,TRUE,'c',101),(2,9,1,TRUE,'a',102),(3,9,NULL,TRUE,'A',103),(4,7,2,TRUE,'b',104),
			(5,NULL,1,TRUE,'B',105),(6,NULL,NULL,TRUE,'e',106),(7,10,1,FALSE,'f',107);
		INSERT INTO ranks VALUES (1,1,1),(3,3,3);`;
	await client.query(setup.replaceAll('CREATE TABLE', 'CREATE TEMP TABLE'));
	database.exec(
		setup.replace('label text NOT NULL', 'label text COLLATE NOCASE NOT NULL'),
	);
	database.exec(`ALTER TABLE posts ADD COLUMN "__DBSP_CURSOR_0" text;
		UPDATE posts SET "__DBSP_CURSOR_0" = 'post ' || id;
		CREATE VIEW post_names AS SELECT id, upper(label) AS "__DBSP_CURSOR_0", lower(label) AS "__dbsp_cursor_0:1" FROM posts`);
	for (const [engine, adapter] of [
		[
			'PostgreSQL',
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const postgres = engine === 'PostgreSQL';
		const before = vi.fn();
		const after = vi.fn();
		const compile = vi.spyOn(adapter, 'compile');
		const hookBarrier = new EventEmitter();
		let reshape: 'count' | 'invalid count' | 'overlap' | undefined;
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				before(ctx.intent.limit, ctx.intent.offset);
				if (reshape !== 'count') return;
				return ctx.intent.limit === undefined
					? { ...ctx, intent: { ...ctx.intent, limit: 2, offset: 1 } }
					: {
							...ctx,
							intent: {
								...ctx.intent,
								where: gt('id', 5),
							},
						};
			})
			.afterQuery(async (ctx, rows) => {
				after(ctx.sql, rows);
				if (ctx.intent.countWrap && reshape === 'count')
					return [{ _count: 8n }] as typeof rows;
				if (ctx.intent.countWrap && reshape === 'invalid count')
					return [] as typeof rows;
				if (reshape === 'overlap') {
					const retained = rows as { id: number; position: bigint }[];
					if (retained[0]?.id !== 3) return [] as typeof rows;
					hookBarrier.emit('started');
					await once(hookBarrier, 'resume');
					return retained.map((row) => ({
						...row,
						id: -row.id,
					})) as typeof rows;
				}
				return rows;
			});
		const orm = createOrm({ schema: definition, adapter, hooks });
		const base = orm.select('posts');
		const counted = await base
			.columns([exprRef('score').as('_count')])
			.distinct()
			.orderBy('score')
			.paginate({ page: 2, perPage: 2 });
		expect(counted).toStrictEqual({
			data: [{ _count: null }],
			pagination: {
				page: 2,
				perPage: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: false,
				hasPrevPage: true,
			},
		});
		expect(before.mock.calls).toStrictEqual([
			[2, 2],
			[undefined, undefined],
		]);
		const countStatements = postgres
			? [
					[
						'SELECT DISTINCT score AS _count FROM pg_temp.posts WHERE posts.kept = $1 ORDER BY posts.score ASC LIMIT 2 OFFSET 2',
						[true],
						[{ _count: null }],
					],
					[
						'SELECT count(*) AS _count FROM (SELECT DISTINCT score AS _count FROM pg_temp.posts WHERE posts.kept = $1) AS _count_subq',
						[true],
						[{ _count: 3n }],
					],
				]
			: [
					[
						'SELECT DISTINCT "score" AS "_count" FROM "main"."posts" WHERE "posts"."kept" = $1 ORDER BY "posts"."score" ASC NULLS LAST LIMIT 2 OFFSET 2',
						[1n],
						[{ _count: null }],
					],
					[
						'SELECT "count"(*) AS "_count" FROM (SELECT DISTINCT "score" AS "_count" FROM "main"."posts" WHERE "posts"."kept" = $1) AS "_count_subq"',
						[1n],
						[{ _count: 3n }],
					],
				];
		expect(
			compile.mock.results.map(({ value }) => [value.sql, value.parameters]),
		).toStrictEqual(countStatements.map(([sql, bindings]) => [sql, bindings]));
		expect(after.mock.calls).toStrictEqual(
			countStatements.map(([sql, , rows]) => [sql, rows]),
		);
		const sqliteRanked = [
			'SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER',
			'(PARTITION BY "posts"."score" ORDER BY "posts"."score" ASC NULLS LAST, "posts"."id" ASC NULLS LAST) AS "__dbsp_rank",',
			'"posts"."score" AS "__dbsp_order_0", "posts"."id" AS "__dbsp_order_1", "posts"."id", "posts"."score"',
			'FROM "main"."posts" WHERE "posts"."kept" = $1) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1',
			'ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" ASC NULLS LAST',
		].join(' ');
		const pgRanked =
			'SELECT DISTINCT ON (score) posts.id, posts.score FROM pg_temp.posts WHERE posts.kept = $1 ORDER BY posts.score ASC, posts.id ASC';
		const ordinaryInclude = postgres
			? [
					`SELECT posts.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'post_id', __t__.post_id, 'weight', __t__.weight)`,
					`ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.ranks AS __t__ WHERE __t__.post_id = posts.id), '[]'::json)`,
					'AS "postRank_json" FROM pg_temp.posts WHERE posts.kept = $1',
				].join(' ')
			: [
					'SELECT "posts"."id", COALESCE((SELECT "json_group_array"("json_object"(',
					`'id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END, `,
					`'post_id', CASE "typeof"("__t__"."post_id") WHEN 'null' THEN "__t__"."post_id" WHEN 'integer' THEN "__t__"."post_id" ELSE "json_array"() END, `,
					`'weight', CASE "typeof"("__t__"."weight") WHEN 'null' THEN "__t__"."weight" WHEN 'integer' THEN "__t__"."weight" ELSE "json_array"() END) `,
					`ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."ranks" AS "__t__" WHERE "__t__"."post_id" = "posts"."id"), '[]') `,
					'AS "postRank_json" FROM "main"."posts" WHERE "posts"."kept" = $1',
				].join('');
		const byId = postgres
			? ' ORDER BY posts.id ASC'
			: ' ORDER BY "posts"."id" ASC NULLS LAST';
		const byScore = postgres
			? ' ORDER BY posts.score ASC'
			: ' ORDER BY "posts"."score" ASC NULLS LAST';
		const ordinaryBind = postgres ? [true] : [1n];
		for (const [read, rows, total, inner, pageOrder, bounds] of [
			[
				base.columns(['id']).orderBy('id'),
				[{ id: 2 }],
				6,
				postgres
					? 'SELECT posts.id FROM pg_temp.posts WHERE posts.kept = $1'
					: 'SELECT "posts"."id" FROM "main"."posts" WHERE "posts"."kept" = $1',
				byId,
				ordinaryBind,
			],
			[
				base.columns([count().as('n')]),
				[],
				1,
				postgres
					? 'SELECT count(*) AS n FROM pg_temp.posts WHERE posts.kept = $1'
					: 'SELECT "count"(*) AS "n" FROM "main"."posts" WHERE "posts"."kept" = $1',
				'',
				ordinaryBind,
			],
			[
				base
					.join('postRank', { type: 'inner' })
					.columns(['id'])
					.orderBy('posts.id'),
				[{ id: 3 }],
				2,
				postgres
					? 'SELECT posts.id FROM pg_temp.posts JOIN pg_temp.ranks AS "postRank" ON posts.id = "postRank".post_id WHERE posts.kept = $1'
					: 'SELECT "posts"."id" FROM "main"."posts" JOIN "main"."ranks" AS "postRank" ON "posts"."id" = "postRank"."post_id" WHERE "posts"."kept" = $1',
				byId,
				ordinaryBind,
			],
			[
				base
					.columns(['id', 'score'])
					.distinctOn('score')
					.orderBy('score')
					.orderBy('id'),
				[{ id: 1, score: 9 }],
				3,
				postgres ? pgRanked : sqliteRanked,
				'',
				ordinaryBind,
			],
			[
				base
					.columns(['score', count().as('n')])
					.groupBy(['score'])
					.having(gt('n', 1))
					.orderBy('score'),
				[{ score: null, n: 2n }],
				2,
				postgres
					? 'SELECT posts.score, count(*) AS n FROM pg_temp.posts WHERE posts.kept = $1 GROUP BY posts.score HAVING count(*) > $2'
					: 'SELECT "posts"."score", "count"(*) AS "n" FROM "main"."posts" WHERE "posts"."kept" = $1 GROUP BY "posts"."score" HAVING "count"(*) > $2',
				byScore,
				postgres ? [true, 1] : [1n, 1n],
			],
			[
				base.columns(['id']).include('postRank').orderBy('id'),
				[{ id: 2, postRank: null }],
				6,
				ordinaryInclude,
				byId,
				ordinaryBind,
			],
		] as const) {
			compile.mockClear();
			const page = await read.paginate({ page: 2, perPage: 1 });
			expect(page.data).toStrictEqual(rows);
			expect(page.pagination.total).toBe(total);
			expect(
				compile.mock.results.map(({ value }) => [value.sql, value.parameters]),
			).toStrictEqual([
				[`${inner}${pageOrder} LIMIT 1 OFFSET 1`, bounds],
				[
					postgres
						? `SELECT count(*) AS _count FROM (${inner}) AS _count_subq`
						: `SELECT "count"(*) AS "_count" FROM (${inner}) AS "_count_subq"`,
					bounds,
				],
			]);
		}
		before.mockClear();
		after.mockClear();
		compile.mockClear();
		reshape = 'count';
		const limited = await base
			.columns(['id'])
			.orderBy('id')
			.paginate({ perPage: 2 });
		expect(limited.data).toStrictEqual([{ id: 6 }]);
		expect(limited.pagination.total).toBe(8);
		expect(before.mock.calls).toStrictEqual([
			[2, 0],
			[undefined, undefined],
		]);
		expect(after.mock.calls.map(([, rows]) => rows)).toStrictEqual([
			[{ id: 6 }],
			[{ _count: 2n }],
		]);
		expect(
			compile.mock.results.map(({ value }) => [value.sql, value.parameters]),
		).toStrictEqual(
			postgres
				? [
						[
							'SELECT posts.id FROM pg_temp.posts WHERE posts.kept = $1 AND posts.id > $2 ORDER BY posts.id ASC LIMIT 2 OFFSET 0',
							[true, 5],
						],
						[
							'SELECT count(*) AS _count FROM (SELECT posts.id FROM pg_temp.posts WHERE posts.kept = $1 LIMIT 2 OFFSET 1) AS _count_subq',
							[true],
						],
					]
				: [
						[
							'SELECT "posts"."id" FROM "main"."posts" WHERE "posts"."kept" = $1 AND "posts"."id" > $2 ORDER BY "posts"."id" ASC NULLS LAST LIMIT 2 OFFSET 0',
							[1n, 5n],
						],
						[
							'SELECT "count"(*) AS "_count" FROM (SELECT "posts"."id" FROM "main"."posts" WHERE "posts"."kept" = $1 LIMIT 2 OFFSET 1) AS "_count_subq"',
							[1n],
						],
					],
		);
		before.mockClear();
		after.mockClear();
		reshape = undefined;
		const uncounted = await base
			.columns(['id'])
			.orderBy('id')
			.paginate({ page: 3, perPage: 2, withCount: false });
		expect(uncounted).toStrictEqual({
			data: [{ id: 5 }, { id: 6 }],
			pagination: {
				page: 3,
				perPage: 2,
				hasNextPage: true,
				hasPrevPage: true,
			},
		});
		expect(before).toHaveBeenCalledOnce();
		expect(after).toHaveBeenCalledOnce();
		expect(
			await base
				.columns(['id'])
				.orderBy('id')
				.paginate({ page: 4, perPage: 2, withCount: false }),
		).toStrictEqual({
			data: [],
			pagination: {
				page: 4,
				perPage: 2,
				hasNextPage: false,
				hasPrevPage: true,
			},
		});
		reshape = 'invalid count';
		await expect(base.paginate()).rejects.toThrow(
			'did not return one row with a whole _count',
		);
		reshape = undefined;

		const ordered = base
			.columns(['id', rowNumber().orderBy('id').as('position')])
			.orderBy('score', 'desc', { nulls: 'last' })
			.orderBy('lane', 'asc', { nulls: 'first' })
			.orderBy('id');
		after.mockClear();
		compile.mockClear();
		const first = await ordered.cursorPaginate({ limit: 2 });
		expect(first).toStrictEqual({
			data: [
				{ id: 3, position: 3n },
				{ id: 1, position: 1n },
			],
			hasPrevPage: false,
			hasNextPage: true,
			prevCursor: null,
			nextCursor: Buffer.from('{"score":9,"lane":1,"id":1}').toString('base64'),
		});
		const second = await ordered.cursorPaginate({
			limit: 2,
			cursor: first.nextCursor,
		});
		const resumedSql = postgres
			? 'SELECT __dbsp_page.* FROM (SELECT posts.id, row_number() OVER (ORDER BY posts.id ASC) AS position, CAST(posts.score AS text) AS __dbsp_cursor_0, CAST(posts.lane AS text) AS __dbsp_cursor_1, CAST(posts.id AS text) AS __dbsp_cursor_2, posts.score AS __dbsp_sort_0, posts.lane AS __dbsp_sort_1, posts.id AS __dbsp_sort_2 FROM pg_temp.posts WHERE posts.kept = $1) AS __dbsp_page WHERE __dbsp_page.__dbsp_sort_0 < $2 OR __dbsp_page.__dbsp_sort_0 IS NULL OR __dbsp_page.__dbsp_sort_0 = $2 AND (__dbsp_page.__dbsp_sort_1 > $3 OR __dbsp_page.__dbsp_sort_1 = $3 AND __dbsp_page.__dbsp_sort_2 > $4) ORDER BY __dbsp_page.__dbsp_sort_0 DESC NULLS LAST, __dbsp_page.__dbsp_sort_1 ASC NULLS FIRST, __dbsp_page.__dbsp_sort_2 ASC NULLS LAST LIMIT 3'
			: 'SELECT "__dbsp_page".* FROM (SELECT "posts"."score" AS "__dbsp_cursor_0", "posts"."lane" AS "__dbsp_cursor_1", "posts"."id" AS "__dbsp_cursor_2", "posts"."id", "row_number"() OVER (ORDER BY "posts"."id" ASC NULLS LAST) AS "position" FROM "main"."posts" WHERE "posts"."kept" = $1) AS "__dbsp_page" WHERE "__dbsp_page"."__dbsp_cursor_0" < $2 OR "__dbsp_page"."__dbsp_cursor_0" IS NULL OR "__dbsp_page"."__dbsp_cursor_0" = $2 AND ("__dbsp_page"."__dbsp_cursor_1" > $3 OR "__dbsp_page"."__dbsp_cursor_1" = $3 AND "__dbsp_page"."__dbsp_cursor_2" > $4) ORDER BY "__dbsp_page"."__dbsp_cursor_0" DESC NULLS LAST, "__dbsp_page"."__dbsp_cursor_1" ASC NULLS FIRST, "__dbsp_page"."__dbsp_cursor_2" ASC NULLS LAST LIMIT 3';
		const { sql: windowSql, parameters: windowBindings } =
			compile.mock.results[1]!.value;
		expect([windowSql, windowBindings]).toStrictEqual([
			resumedSql,
			postgres ? [true, 9, 1, 1] : [1n, 9n, 1n, 1n],
		]);
		expect(second).toStrictEqual({
			data: [
				{ id: 2, position: 2n },
				{ id: 4, position: 4n },
			],
			hasPrevPage: true,
			hasNextPage: true,
			prevCursor: Buffer.from('{"score":9,"lane":1,"id":2}').toString('base64'),
			nextCursor: Buffer.from('{"score":7,"lane":2,"id":4}').toString('base64'),
		});
		expect(
			await ordered.cursorPaginate({
				limit: 2,
				cursor: second.prevCursor,
				direction: 'backward',
			}),
		).toStrictEqual(first);
		expect(
			(await ordered.cursorPaginate({ limit: 2, cursor: second.nextCursor }))
				.data,
		).toStrictEqual([
			{ id: 6, position: 6n },
			{ id: 5, position: 5n },
		]);
		expect(
			after.mock.calls.map(([, rows]) =>
				rows.map(({ id }: { id: number }) => id),
			),
		).toStrictEqual([
			[3, 1],
			[2, 4],
			[3, 1],
			[6, 5],
		]);
		reshape = 'overlap';
		const firstHookStarted = once(hookBarrier, 'started');
		const pending = ordered.cursorPaginate({ limit: 2 });
		await Promise.race([
			firstHookStarted,
			pending.then(() => {
				throw new Error('The first page completed before its afterQuery hook.');
			}),
		]);
		try {
			const emptied = await ordered.cursorPaginate({
				limit: 2,
				cursor: first.nextCursor,
			});
			expect(emptied).toStrictEqual({ ...second, data: [] });
		} finally {
			hookBarrier.emit('resume');
		}
		expect(await pending).toStrictEqual({
			...first,
			data: [
				{ id: -3, position: 3n },
				{ id: -1, position: 1n },
			],
		});
		reshape = undefined;
		const defaultNulls = base
			.columns(['id'])
			.orderBy('score', 'desc')
			.orderBy('id');
		const nullPage = await defaultNulls.cursorPaginate({ limit: 2 });
		expect(nullPage.data).toStrictEqual([{ id: 5 }, { id: 6 }]);
		expect(nullPage.nextCursor).toBe(
			Buffer.from('{"score":null,"id":6}').toString('base64'),
		);
		expect(
			(
				await defaultNulls.cursorPaginate({
					limit: 2,
					cursor: nullPage.nextCursor,
				})
			).data,
		).toStrictEqual([{ id: 1 }, { id: 2 }]);

		const shadows = base.columns([exprRef('score').as('id')]);
		await expect(
			shadows.orderBy('id').cursorPaginate({ limit: 1 }),
		).rejects.toThrow('does not sort the requested source column');
		const qualified = shadows.orderBy(exprRef('posts.id'));
		const projected = await qualified.cursorPaginate({ limit: 1 });
		expect(projected.data).toStrictEqual([{ id: 9 }]);
		expect(projected.nextCursor).toBe(
			Buffer.from('{"posts.id":1}').toString('base64'),
		);
		const repeated = base
			.columns(['id'])
			.orderBy('posts.id')
			.orderBy(exprRef('posts.id'));
		const repeatedFirst = await repeated.cursorPaginate({ limit: 1 });
		expect(repeatedFirst.nextCursor).toBe(
			Buffer.from('{"posts.id":1}').toString('base64'),
		);
		expect(
			(
				await repeated.cursorPaginate({
					limit: 1,
					cursor: repeatedFirst.nextCursor,
				})
			).data,
		).toStrictEqual([{ id: 2 }]);
		const joined = base
			.join('postRank', { type: 'left' })
			.columns(['id'])
			.orderBy(exprRef('postRank.weight'), 'asc', { nulls: 'last' })
			.orderBy(exprRef('posts.id'));
		const rankedPage = await joined.cursorPaginate({ limit: 2 });
		expect(rankedPage.data).toStrictEqual([{ id: 1 }, { id: 3 }]);
		expect(rankedPage.nextCursor).toBe(
			Buffer.from('{"postRank.weight":3,"posts.id":3}').toString('base64'),
		);
		expect(
			(await joined.cursorPaginate({ limit: 2, cursor: rankedPage.nextCursor }))
				.data,
		).toStrictEqual([{ id: 2 }, { id: 4 }]);
		if (!postgres) {
			const view = orm
				.select('post_names')
				.columns(['*', rowNumber().orderBy('id').as('position')])
				.orderBy('id');
			const rootJoined = base
				.join('postRank', { type: 'left' })
				.columns(['*'])
				.orderBy(exprRef('id'));
			const rootJoinedFirst = await rootJoined.cursorPaginate({ limit: 1 });
			expect(rootJoinedFirst.data.map(({ id }) => id)).toStrictEqual([1]);
			expect(rootJoinedFirst.nextCursor).toBe(
				Buffer.from('{"id":1}').toString('base64'),
			);
			expect(
				(
					await rootJoined.cursorPaginate({
						limit: 1,
						cursor: rootJoinedFirst.nextCursor,
					})
				).data.map(({ id }) => id),
			).toStrictEqual([2]);
			for (const [read, firstRow, secondRow, token] of [
				[
					base.columns([exprRef('label').as('ID')]).orderBy(exprRef('id')),
					{ ID: 'c' },
					{ ID: 'a' },
					'{"id":1}',
				],
				[
					base.columns([fn('lower', exprRef('label'))]).orderBy(exprRef('id')),
					{ lower: 'c' },
					{ lower: 'a' },
					'{"id":1}',
				],
				[
					base
						.columns(['id', fn('lower', exprRef('label')).as('normalized')])
						.distinct()
						.orderBy('id'),
					{ id: 1, normalized: 'c' },
					{ id: 2, normalized: 'a' },
					'{"id":1}',
				],
				[
					base
						.join('postRank', { type: 'left' })
						.columns(['id'])
						.orderBy(exprRef('__dbsp_cursor_rank')),
					{ id: 1 },
					{ id: 2 },
					'{"__dbsp_cursor_rank":101}',
				],
				[
					view,
					{
						id: 1,
						__DBSP_CURSOR_0: 'C',
						'__dbsp_cursor_0:1': 'c',
						position: 1n,
					},
					{
						id: 2,
						__DBSP_CURSOR_0: 'A',
						'__dbsp_cursor_0:1': 'a',
						position: 2n,
					},
					'{"id":1}',
				],
				[
					orm.select('post_names').orderBy('id'),
					{ id: 1, __DBSP_CURSOR_0: 'C', '__dbsp_cursor_0:1': 'c' },
					{ id: 2, __DBSP_CURSOR_0: 'A', '__dbsp_cursor_0:1': 'a' },
					'{"id":1}',
				],
				[
					view.columns([
						exprRef('id').as('__dbsp_cursor_0'),
						'*',
						rowNumber().orderBy('id').as('position'),
					]),
					{
						__dbsp_cursor_0: 1,
						id: 1,
						__DBSP_CURSOR_0: 'C',
						'__dbsp_cursor_0:1': 'c',
						position: 1n,
					},
					{
						__dbsp_cursor_0: 2,
						id: 2,
						__DBSP_CURSOR_0: 'A',
						'__dbsp_cursor_0:1': 'a',
						position: 2n,
					},
					'{"id":1}',
				],
			] as const) {
				const firstPage = await read.cursorPaginate({ limit: 1 });
				expect(firstPage.data).toStrictEqual([firstRow]);
				expect(firstPage.nextCursor).toBe(
					Buffer.from(token).toString('base64'),
				);
				expect(
					(
						await read.cursorPaginate({
							limit: 1,
							cursor: firstPage.nextCursor,
						})
					).data,
				).toStrictEqual([secondRow]);
			}
			const distinctWindow = base
				.columns(['id', rowNumber().orderBy('id').as('position')])
				.distinct()
				.orderBy('id');
			await expect(distinctWindow.cursorPaginate({ limit: 1 })).rejects.toThrow(
				'Cannot prove that the cursor keys preserve DISTINCT',
			);
			const distinctScores = base
				.columns(['score'])
				.distinct()
				.orderBy('score');
			const firstScore = await distinctScores.cursorPaginate({ limit: 1 });
			expect(firstScore.data).toStrictEqual([{ score: 7 }]);
			expect(
				(
					await distinctScores.cursorPaginate({
						limit: 2,
						cursor: firstScore.nextCursor,
					})
				).data,
			).toStrictEqual([{ score: 9 }, { score: null }]);
			const shadowed = base
				.columns([exprRef('score').as('posts.id'), 'id'])
				.orderBy('posts.id')
				.orderBy(exprRef('posts.id'));
			await expect(shadowed.cursorPaginate({ limit: 1 })).rejects.toThrow(
				/does not sort the requested source column|refers to different source columns/,
			);
			const wildcard = base
				.columns(['*', rowNumber().orderBy('id').as('position')])
				.orderBy('id');
			const start = await wildcard.cursorPaginate({ limit: 1 });
			const continued = await wildcard.cursorPaginate({
				limit: 1,
				cursor: start.nextCursor,
			});
			expect(continued.data).toStrictEqual([
				{
					id: 2,
					score: 9,
					lane: 1,
					kept: true,
					label: 'a',
					__dbsp_cursor_rank: 102,
					__DBSP_CURSOR_0: 'post 2',
					position: 2n,
				},
			]);
			const collated = base
				.columns(['id', rowNumber().orderBy('id').as('position')])
				.where(lte('id', 5))
				.orderBy('label')
				.orderBy('id');
			const collatedFirst = await collated.cursorPaginate({ limit: 1 });
			expect(collatedFirst.data).toStrictEqual([{ id: 2, position: 2n }]);
			expect(
				(
					await collated.cursorPaginate({
						limit: 3,
						cursor: collatedFirst.nextCursor,
					})
				).data,
			).toStrictEqual([
				{ id: 3, position: 3n },
				{ id: 4, position: 4n },
				{ id: 5, position: 5n },
			]);
			const { sql: collatedSql, parameters: collatedBounds } =
				compile.mock.results.at(-1)!.value;
			expect([collatedSql, collatedBounds]).toStrictEqual([
				[
					'SELECT "__dbsp_page".* FROM (SELECT "posts"."label" AS "__dbsp_cursor_0", "posts"."id" AS "__dbsp_cursor_1",',
					'"posts"."id", "row_number"() OVER (ORDER BY "posts"."id" ASC NULLS LAST) AS "position"',
					'FROM "main"."posts" WHERE "posts"."kept" = $1 AND "posts"."id" <= $2) AS "__dbsp_page"',
					'WHERE ("__dbsp_page"."__dbsp_cursor_0", "__dbsp_page"."__dbsp_cursor_1") > ($3, $4) AND "__dbsp_page"."__dbsp_cursor_0" >= $3',
					'ORDER BY "__dbsp_page"."__dbsp_cursor_0" ASC NULLS LAST, "__dbsp_page"."__dbsp_cursor_1" ASC NULLS LAST LIMIT 4',
				].join(' '),
				[1n, 5n, 'a', 2n],
			]);
		}
		await orm
			.delete('posts')
			.where(inArray('id', [4, 5, 6]))
			.execute();
		expect(
			await ordered.cursorPaginate({ limit: 2, cursor: second.nextCursor }),
		).toStrictEqual({
			data: [],
			hasNextPage: false,
			hasPrevPage: true,
			nextCursor: null,
			prevCursor: null,
		});
	}
});

it('matches nested includes, root pagination and explicit to-one joins on both engines', async (test) => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema(
		{
			departments: { id },
			employees: {
				id,
				departmentId: ref('departments', {
					as: 'department',
					inverse: 'employees',
					nullable: true,
				}),
			},
			profiles: {
				id,
				employeeId: ref('employees', {
					as: 'employee',
					inverse: 'profile',
					unique: true,
				}),
				note: { type: 'text', nullable: true },
				visible: 'boolean',
			},
			assignments: {
				id,
				profileId: ref('profiles', { as: 'profile' }),
				backupProfileId: ref('profiles', { as: 'backupProfile' }),
			},
			memos: {
				employeeId: ref('employees', {
					inverse: 'memo',
					nullable: true,
					unique: true,
				}),
				document: { type: 'jsonb', nullable: true },
			},
			tasks: {
				id: { type: 'bigint', primaryKey: true },
				employeeId: ref('employees', { as: 'employee', inverse: 'tasks' }),
				score: { type: 'integer', nullable: true },
				amount: { type: 'decimal', dbType: 'numeric(24,8)', nullable: true },
				counter: { type: 'bigint', js: 'number' },
				bytes: { type: 'string', dbType: 'bytea', nullable: true },
				due: 'date',
				visible: 'boolean',
				document: { type: 'jsonb', nullable: true },
			},
		},
		{ memos: { primaryKey: false } },
		{
			defaultFilters: {
				profiles: eq('visible', true),
				tasks: eq('visible', true),
			},
		},
	);
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE departments(id integer PRIMARY KEY);
		CREATE TEMP TABLE employees(id integer PRIMARY KEY, "departmentId" integer REFERENCES departments);
		CREATE TEMP TABLE profiles(id integer PRIMARY KEY, "employeeId" integer UNIQUE REFERENCES employees, note text, visible boolean);
		CREATE TEMP TABLE assignments(id integer PRIMARY KEY, "profileId" integer NOT NULL REFERENCES profiles,
			"backupProfileId" integer NOT NULL REFERENCES profiles);
		CREATE TEMP TABLE memos("employeeId" integer UNIQUE REFERENCES employees, document jsonb);
		CREATE TEMP TABLE tasks(id bigint PRIMARY KEY, "employeeId" integer REFERENCES employees,
			score integer, amount numeric(24,8), counter bigint, bytes bytea, due date, visible boolean, document jsonb)`);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const fixture = `INSERT INTO departments VALUES (10), (20), (30);
		INSERT INTO employees VALUES (1, 10), (2, 10), (3, 20), (4, NULL);
		INSERT INTO profiles VALUES (9, 1, NULL, true), (11, 3, 'hidden', false);
		INSERT INTO assignments VALUES (1, 9, 11), (2, 11, 9);
		INSERT INTO memos VALUES (1, NULL)`;
	await client.query(fixture);
	database.exec(fixture);
	const insert = database.prepare(
		'INSERT INTO tasks (id, "employeeId", score, amount, counter, bytes, due, visible) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
	);
	for (const [task, employee, score, amount, counter, bytes, due, visible] of [
		[9007199254740991n, 1, null, '9.00000000', 8, null, '2026-01-02', true],
		[
			9007199254740992n,
			1,
			7,
			'1234567890123456.12345677',
			9,
			Buffer.alloc(0),
			'2026-01-02',
			true,
		],
		[
			9007199254740993n,
			1,
			7,
			'1234567890123456.12345678',
			10,
			Buffer.from([0, 255, 1]),
			'2026-01-03',
			true,
		],
		[
			9007199254740994n,
			1,
			8,
			'1234567890123456.12345680',
			11,
			null,
			'2026-01-04',
			false,
		],
		[20n, 3, 7, '0.00000001', 12, null, '2026-01-05', true],
	] as const) {
		await client.query(
			'INSERT INTO tasks (id, "employeeId", score, amount, counter, bytes, due, visible) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
			[task, employee, score, amount, counter, bytes, due, visible],
		);
		insert.run(
			task,
			employee,
			score,
			amount,
			counter,
			bytes,
			due,
			Number(visible),
		);
	}
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			managedTransactions: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const fields = (...names: string[]) =>
		({ type: 'fields', fields: names }) as const;
	const root = (orm: typeof pg | typeof sqlite) =>
		orm.select('employees').columns(['id']).orderBy('id');
	const joined = [
		{ id: 1, profile: { note: null } },
		{ id: 2, profile: null },
		{ id: 3, profile: null },
		{ id: 4, profile: null },
	];
	const emptySelection = [
		{ id: 1, profile: {} },
		{ id: 2, profile: null },
		{ id: 3, profile: null },
		{ id: 4, profile: null },
	];
	const nested = [
		{
			id: 10,
			employees: [
				{
					id: 1,
					tasks: [
						{
							id: 9007199254740993n,
							amount: '1234567890123456.12345678',
							counter: 10,
							bytes: Buffer.from([0, 255, 1]),
							due: new Date(2026, 0, 3),
						},
						{
							id: 9007199254740992n,
							amount: '1234567890123456.12345677',
							counter: 9,
							bytes: Buffer.alloc(0),
							due: new Date(2026, 0, 2),
						},
					],
				},
				{ id: 2, tasks: [] },
			],
		},
		{
			id: 20,
			employees: [
				{
					id: 3,
					tasks: [
						{
							id: 20n,
							amount: '0.00000001',
							counter: 12,
							bytes: null,
							due: new Date(2026, 0, 5),
						},
					],
				},
			],
		},
		{ id: 30, employees: [] },
	];
	for (const [engine, orm] of [
		['PostgreSQL', pg],
		['SQLite', sqlite],
	] as const) {
		const borrowedSql = engine === 'SQLite';
		const query = root(orm);
		const shape = query.include('profile', { select: fields() });
		expect(shape.dump().sql).toBe(
			borrowedSql
				? `SELECT "employees"."id", COALESCE((SELECT "json_group_array"("json_object"() ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."profiles" AS "__t__" WHERE "__t__"."employeeId" = "employees"."id" AND "__t__"."visible" = $1), '[]') AS "profile_json" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`
				: `SELECT employees.id, COALESCE((SELECT json_agg(jsonb_build_object() ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.profiles AS __t__ WHERE __t__."employeeId" = employees.id AND __t__.visible = $1), '[]'::json) AS profile_json FROM pg_temp.employees ORDER BY employees.id ASC`,
		);
		expect(shape.dump().params).toStrictEqual(borrowedSql ? [1n] : [true]);
		expect(
			shape
				.dump()
				.plan?.decisions.find(
					(decision) => decision.type === 'include-strategy',
				)?.choice,
		).toBe('json_agg');
		expect(await shape.all()).toStrictEqual(emptySelection);
		const streamRows = [];
		for await (const row of shape.stream({ chunkSize: 1 }))
			streamRows.push(row);
		expect(streamRows).toStrictEqual([
			{ id: 1, profile_json: [{}] },
			{ id: 2, profile_json: [] },
			{ id: 3, profile_json: [] },
			{ id: 4, profile_json: [] },
		]);
		const belongsTo = query.include('department', { select: fields('id') });
		expect(belongsTo.dump().sql).toBe(
			borrowedSql
				? `SELECT "employees"."id", COALESCE((SELECT "json_group_array"("json_object"('id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END) ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."departments" AS "__t__" WHERE "__t__"."id" = "employees"."departmentId"), '[]') AS "department_json" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`
				: `SELECT employees.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.departments AS __t__ WHERE __t__.id = employees."departmentId"), '[]'::json) AS department_json FROM pg_temp.employees ORDER BY employees.id ASC`,
		);
		expect(belongsTo.dump().params).toStrictEqual([]);
		expect(await belongsTo.all()).toStrictEqual([
			{ id: 1, department: { id: 10 } },
			{ id: 2, department: { id: 10 } },
			{ id: 3, department: { id: 20 } },
			{ id: 4, department: null },
		]);
		const left = query.include('profile', {
			join: 'left',
			select: fields('note'),
		});
		const leftSql = borrowedSql
			? `SELECT "employees"."id", "profile"."note" AS "profile.note", "profile"."id" AS "__dbsp_presence_profile" FROM "main"."employees" LEFT JOIN "main"."profiles" AS "profile" ON "employees"."id" = "profile"."employeeId" AND "profile"."visible" = $1`
			: `SELECT employees.id, profile.note AS "profile.note", profile.id AS __dbsp_presence_profile FROM pg_temp.employees LEFT JOIN pg_temp.profiles AS profile ON employees.id = profile."employeeId" AND profile.visible = $1`;
		const rootOrder = borrowedSql
			? ' ORDER BY "employees"."id" ASC NULLS LAST'
			: ' ORDER BY employees.id ASC';
		expect(left.dump().sql).toBe(leftSql + rootOrder);
		expect(left.dump().params).toStrictEqual(borrowedSql ? [1n] : [true]);
		expect(await left.all()).toStrictEqual(joined);
		const defaultJoin = query
			.withPlanOptions({ defaultIncludeStrategy: 'join' })
			.include('profile', { select: fields('note') });
		expect(defaultJoin.dump().sql).toBe(leftSql + rootOrder);
		expect(defaultJoin.dump().params).toStrictEqual(
			borrowedSql ? [1n] : [true],
		);
		expect(await defaultJoin.all()).toStrictEqual(joined);
		expect(
			await query
				.include('memo', { join: 'left', select: fields('document') })
				.all(),
		).toStrictEqual([
			{ id: 1, memo: { document: null } },
			{ id: 2, memo: null },
			{ id: 3, memo: null },
			{ id: 4, memo: null },
		]);
		expect(
			await query
				.include('profile', { join: 'inner', select: fields('note') })
				.all(),
		).toStrictEqual([{ id: 1, profile: { note: null } }]);
		const predicate = query.include('profile', {
			join: 'left',
			select: fields('note'),
			where: eq('note', 'absent'),
		});
		const filterSql = borrowedSql
			? ' WHERE "profile"."note" = $2'
			: ' WHERE profile.note = $2';
		expect(predicate.dump().sql).toBe(leftSql + filterSql + rootOrder);
		expect(predicate.dump().params).toStrictEqual(
			borrowedSql ? [1n, 'absent'] : [true, 'absent'],
		);
		expect(await predicate.all()).toStrictEqual([]);
		expect(
			await left
				.include('department', { select: fields('id') })
				.where(eq('employees.id', 1))
				.all(),
		).toStrictEqual([
			{ id: 1, profile: { note: null }, department: { id: 10 } },
		]);
		const lateral = query
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.include('profile', {
				orderBy: [{ field: 'id', direction: 'asc' }],
				limit: 1,
			});
		expect(await lateral.all()).toStrictEqual([
			{ id: 1, profile: { id: 9, employeeId: 1, note: null, visible: true } },
			{ id: 2, profile: null },
			{ id: 3, profile: null },
			{ id: 4, profile: null },
		]);
		const required = orm
			.select('assignments')
			.columns(['id'])
			.orderBy('id')
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.include('profile', { select: fields('*') });
		expect(await required.all()).toStrictEqual([
			{ id: 1, profile: { id: 9, employeeId: 1, note: null, visible: true } },
			{ id: 2, profile: null },
		]);
		const transport = [];
		for await (const row of required.stream({ chunkSize: 1 }))
			transport.push(row);
		expect(transport).toStrictEqual([
			{
				id: 1,
				'profile.id': 9,
				'profile.employeeId': 1,
				'profile.note': null,
				'profile.visible': true,
				__dbsp_presence_profile: 9,
			},
			{
				id: 2,
				'profile.id': null,
				'profile.employeeId': null,
				'profile.note': null,
				'profile.visible': null,
				__dbsp_presence_profile: null,
			},
		]);
		const siblings = required.include('backupProfile');
		expect(await siblings.all()).toStrictEqual([
			{
				id: 1,
				profile: { id: 9, employeeId: 1, note: null, visible: true },
				backupProfile: null,
			},
			{
				id: 2,
				profile: null,
				backupProfile: { id: 9, employeeId: 1, note: null, visible: true },
			},
		]);
		const unfiltered = orm.withoutDefaultFilters();
		const manual = unfiltered
			.select('assignments')
			.columns(['id'])
			.join('profiles', {
				as: 'profiles',
				on: eq('assignments.backupProfileId', exprRef('profiles.id')),
			});
		const qualified = manual.include('profile', {
			join: 'left',
			select: fields('id'),
			where: eq('profiles.id', 11),
		});
		const typed = manual.include('profile', {
			join: 'left',
			select: fields('id'),
			where: eq(unfiltered.tables.assignments.profile.id, 11),
		});
		expect(await qualified.all()).toStrictEqual([
			{ id: 1, profile: { id: 9 } },
		]);
		expect(await typed.all()).toStrictEqual([{ id: 2, profile: { id: 11 } }]);
		const repeated = orm
			.select('assignments')
			.columns(['id'])
			.orderBy('id')
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.include('profile.employee');
		expect(await repeated.all()).toStrictEqual([
			{
				id: 1,
				profile: {
					id: 9,
					employeeId: 1,
					note: null,
					visible: true,
					employee: { id: 1, departmentId: 10 },
				},
			},
			{ id: 2, profile: null },
		]);
		const mixed = orm
			.select('assignments')
			.columns(['id'])
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.include('profile', {
				include: [{ relation: 'employee', join: 'left' }],
			});
		await expect(mixed.all()).rejects.toThrow(
			'mixed strategies and includes under cte are refused',
		);
		expect(
			await query
				.include('profiles', { via: 'profile', select: fields('note') })
				.all(),
		).toStrictEqual(joined);
		const zero = orm
			.select('assignments')
			.columns(['id'])
			.orderBy('id')
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.include('profile', { limit: 0, include: [{ relation: 'employee' }] });
		expect(zero.dump().sql).toBe(
			borrowedSql
				? `SELECT "assignments"."id", "profiles_inner_0"."id" AS "profile.id", "profiles_inner_0"."employeeId" AS "profile.employeeId", "profiles_inner_0"."note" AS "profile.note", "profiles_inner_0"."visible" AS "profile.visible", "profiles_inner_0"."id" AS "__dbsp_presence_profile", "employees_inner_1"."id" AS "profile.employee.id", "employees_inner_1"."departmentId" AS "profile.employee.departmentId", "employees_inner_1"."id" AS "__dbsp_presence_profile.employee" FROM "main"."assignments" LEFT JOIN (SELECT NULL AS "id", NULL AS "employeeId", NULL AS "note", NULL AS "visible" WHERE 0) AS "profiles_inner_0" ON "assignments"."profileId" = "profiles_inner_0"."id" LEFT JOIN (SELECT NULL AS "id", NULL AS "departmentId" WHERE 0) AS "employees_inner_1" ON "profiles_inner_0"."employeeId" = "employees_inner_1"."id" ORDER BY "assignments"."id" ASC NULLS LAST`
				: `SELECT assignments.id, profiles_lat_0.id AS "profile.id", profiles_lat_0."employeeId" AS "profile.employeeId", profiles_lat_0.note AS "profile.note", profiles_lat_0.visible AS "profile.visible", profiles_lat_0.__dbsp_presence_profile AS __dbsp_presence_profile, employees_lat_1.id AS "profile.employee.id", employees_lat_1."departmentId" AS "profile.employee.departmentId", employees_lat_1."__dbsp_presence_profile.employee" AS "__dbsp_presence_profile.employee" FROM pg_temp.assignments LEFT JOIN LATERAL (SELECT profiles_inner_0.id, profiles_inner_0."employeeId", profiles_inner_0.note, profiles_inner_0.visible, profiles_inner_0.id AS __dbsp_presence_profile FROM pg_temp.profiles AS profiles_inner_0 WHERE profiles_inner_0.id = assignments."profileId" AND profiles_inner_0.visible = $1 ORDER BY profiles_inner_0.id ASC NULLS LAST LIMIT 0) AS profiles_lat_0 ON true LEFT JOIN LATERAL (SELECT employees_inner_1.id, employees_inner_1."departmentId", employees_inner_1.id AS "__dbsp_presence_profile.employee" FROM pg_temp.employees AS employees_inner_1 WHERE employees_inner_1.id = profiles_lat_0."employeeId") AS employees_lat_1 ON true ORDER BY assignments.id ASC`,
		);
		expect(zero.dump().params).toStrictEqual(borrowedSql ? [] : [true]);
		for (const read of [lateral, required, zero]) {
			const strategy = read
				.dump()
				.plan?.decisions.find(({ type }) => type === 'include-strategy');
			expect(strategy?.choice).toBe(borrowedSql ? 'join' : 'lateral');
			expect(strategy?.alternatives).not.toContain(strategy?.choice);
		}
		expect(await zero.all()).toStrictEqual([
			{ id: 1, profile: null },
			{ id: 2, profile: null },
		]);
		if (borrowedSql) {
			const childPages = database
				.prepare(
					"SELECT rootpage FROM main.sqlite_schema WHERE tbl_name IN ('profiles', 'employees')",
				)
				.all()
				.map(({ rootpage }) => rootpage);
			const childReads = (sql: string) =>
				database
					.prepare(`EXPLAIN ${sql}`)
					.all()
					.filter(
						({ opcode, p2, p3 }) =>
							opcode === 'OpenRead' && p3 === 0 && childPages.includes(p2),
					);
			expect(childReads(repeated.dump().sql).length).toBeGreaterThan(1);
			expect(childReads(zero.dump().sql)).toStrictEqual([]);
		}
		const departmentRoot = orm.select('departments').orderBy('id');
		const employeesInclude = {
			select: fields('id'),
			include: [
				{
					relation: 'tasks',
					select: fields('id', 'amount', 'counter', 'bytes', 'due'),
					orderBy: [
						{ field: 'score', direction: 'desc', nulls: 'last' },
						{ field: 'id', direction: 'desc' },
					],
					limit: 2,
				},
			],
		} as const;
		const departments = departmentRoot.include('employees', employeesInclude);
		expect(await departments.all()).toStrictEqual(nested);
		expect(departments.dump().sql).toBe(
			borrowedSql
				? `SELECT "departments".*, COALESCE((SELECT "json_group_array"("json_object"('id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END, 'tasks', "json"(COALESCE((SELECT "json_group_array"("json"("__lim"."__row") ORDER BY "__lim"."__key0" DESC NULLS LAST, "__lim"."__key1" DESC NULLS FIRST) FROM (SELECT "json_object"('id', CASE "typeof"("__t1__"."id") WHEN 'null' THEN "__t1__"."id" WHEN 'integer' THEN CAST("__t1__"."id" AS text) ELSE "json_array"() END, 'amount', "__t1__"."amount", 'counter', CASE "typeof"("__t1__"."counter") WHEN 'null' THEN "__t1__"."counter" WHEN 'integer' THEN CAST("__t1__"."counter" AS text) ELSE "json_array"() END, 'bytes', CASE "typeof"("__t1__"."bytes") WHEN 'null' THEN "__t1__"."bytes" WHEN 'blob' THEN "hex"("__t1__"."bytes") ELSE "json_array"() END, 'due', "__t1__"."due") AS "__row", "__t1__"."score" AS "__key0", "__t1__"."id" AS "__key1" FROM "main"."tasks" AS "__t1__" WHERE "__t1__"."employeeId" = "__t__"."id" AND "__t1__"."visible" = $1 ORDER BY "__t1__"."score" DESC NULLS LAST, "__t1__"."id" DESC NULLS FIRST LIMIT 2) AS "__lim"), '[]'))) ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."employees" AS "__t__" WHERE "__t__"."departmentId" = "departments"."id"), '[]') AS "employees_json" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST`
				: `SELECT departments.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) || jsonb_build_object('tasks', COALESCE((SELECT json_agg(__lim.__row ORDER BY __lim.__key0 DESC NULLS LAST, __lim.__key1 DESC) FROM (SELECT jsonb_build_object('id', CAST(__t1__.id AS text), 'amount', CAST(__t1__.amount AS text), 'counter', CAST(__t1__.counter AS text), 'bytes', CAST(ROW(CAST(pg_typeof(COALESCE(__t1__.bytes, NULL)) AS oid), __t1__.bytes) AS text), 'due', CAST(ROW(CAST(pg_typeof(COALESCE(__t1__.due, NULL)) AS oid), __t1__.due) AS text)) AS __row, __t1__.score AS __key0, __t1__.id AS __key1 FROM pg_temp.tasks AS __t1__ WHERE __t1__."employeeId" = __t__.id AND __t1__.visible = $1 ORDER BY __t1__.score DESC NULLS LAST, __t1__.id DESC LIMIT 2) AS __lim), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.employees AS __t__ WHERE __t__."departmentId" = departments.id), '[]'::json) AS employees_json FROM pg_temp.departments ORDER BY departments.id ASC`,
		);
		expect(departments.dump().params).toStrictEqual(
			borrowedSql ? [1n] : [true],
		);
		expect(
			await departmentRoot
				.include('employees', { ...employeesInclude, limit: 1 })
				.all(),
		).toStrictEqual([
			{ id: 10, employees: [nested[0]!.employees[0]] },
			nested[1],
			nested[2],
		]);
		if (borrowedSql) {
			await expect(
				departmentRoot
					.include('employees', {
						include: [
							{
								relation: 'tasks',
								orderBy: [{ field: 'document', direction: 'asc' }],
								limit: 1,
							},
						],
					})
					.all(),
			).rejects.toThrow('Ordering of JSONB document "document"');
		}
		const groupedForeignKey = orm
			.select('profiles')
			.columns(['employeeId', count().as('total')])
			.groupBy(['employeeId'])
			.orderBy('employeeId')
			.include('employee', { select: fields('id') });
		expect(await groupedForeignKey.all()).toStrictEqual([
			{ employeeId: 1, total: 1n, employee: { id: 1 } },
		]);
		expect(await departments.first()).toStrictEqual(nested[0]);
		expect(await departments.limit(1).offset(1).all()).toStrictEqual([
			nested[1],
		]);
		expect(
			await departments.paginate({ page: 2, perPage: 1, withCount: false }),
		).toStrictEqual({
			data: [nested[1]],
			pagination: { page: 2, perPage: 1, hasNextPage: true, hasPrevPage: true },
		});
		const noTasks = query.include('tasks', { select: fields('id'), limit: 0 });
		expect(await noTasks.all()).toStrictEqual([
			{ id: 1, tasks: [] },
			{ id: 2, tasks: [] },
			{ id: 3, tasks: [] },
			{ id: 4, tasks: [] },
		]);
		const smallestAmount = query.include('tasks', {
			select: fields('id'),
			orderBy: [{ field: 'amount', direction: 'asc' }],
			limit: 1,
		});
		expect(await smallestAmount.all()).toStrictEqual([
			{ id: 1, tasks: [{ id: 9007199254740991n }] },
			{ id: 2, tasks: [] },
			{ id: 3, tasks: [{ id: 20n }] },
			{ id: 4, tasks: [] },
		]);
	}
});

it('matches typed recursive includes for multiple roots, folded names and role bounds', async (test) => {
	const definition = schema(
		{
			Tree_Walk: {
				id: { type: 'bigint', primaryKey: true },
				parentId: ref('Tree_Walk', {
					nullable: true,
					roles: {
						parent: 'parent',
						children: 'children',
						descendants: 'tree',
					},
				}),
				__DEPTH: 'text',
				visible: 'boolean',
			},
		},
		undefined,
		{ defaultFilters: { Tree_Walk: eq('visible', true) } },
	);
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(
		`CREATE TEMP TABLE "Tree_Walk" (id BIGINT PRIMARY KEY, "parentId" BIGINT, "__DEPTH" TEXT, visible BOOLEAN NOT NULL)`,
	);
	database.exec(
		`CREATE TABLE "Tree_Walk" (id INTEGER PRIMARY KEY, "parentId" INTEGER, "__DEPTH" TEXT, visible INTEGER NOT NULL)`,
	);
	const fixture = `INSERT INTO "Tree_Walk" VALUES
		(1,NULL,'root',TRUE),(2,1,'hidden',FALSE),(3,2,'hidden child',TRUE),
		(9007199254740992,1,'first wide key',TRUE),(9007199254740993,9007199254740992,'second wide key',TRUE),
		(201,NULL,'second root',TRUE),(202,201,'second branch',TRUE),
		(203,202,'hidden grandchild',FALSE),(204,203,'hidden grandchild branch',TRUE),
		(101,NULL,'long root',TRUE),(102,101,'',TRUE),(103,102,'',TRUE),(104,103,'',TRUE),
		(105,104,'',TRUE),(106,105,'',TRUE),(107,106,'',TRUE),(108,107,'',TRUE),
		(109,108,'',TRUE),(110,109,'',TRUE),(111,110,'',TRUE),(112,111,'',TRUE)`;
	await client.query(fixture);
	database.exec(fixture);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const expected = [
		{
			id: 1n,
			tree: [
				{
					id: 9007199254740992n,
					__DEPTH: 'first wide key',
					depth: 1,
					tree: [
						{
							id: 9007199254740993n,
							__DEPTH: 'second wide key',
							depth: 2,
							tree: [],
						},
					],
				},
			],
		},
		{
			id: 201n,
			tree: [{ id: 202n, __DEPTH: 'second branch', depth: 1, tree: [] }],
		},
	];
	const nested = (orm: typeof pg) =>
		orm
			.select('Tree_Walk')
			.columns(['id'])
			.where(inArray('id', [1n, 201n]))
			.include('tree', {
				recursive: true,
				direction: 'descendants',
				omitSelf: true,
				includeDepth: true,
				select: { type: 'fields', fields: ['id', '__DEPTH'] },
			})
			.orderBy('id');
	const sqliteSql = [
		`SELECT "Tree_Walk"."id", COALESCE((WITH RECURSIVE "tree_walk_1" AS (SELECT "__n"."id" AS "id", "__n"."__DEPTH" AS "__DEPTH", "__n"."parentId" AS "parentId", 1 AS "__depth_1",`,
		`(CASE WHEN "Tree_Walk"."id" IS NOT NULL THEN ('|' || "hex"("Tree_Walk"."id")) || '|' ELSE '|' END || "hex"("__n"."id")) || '|' AS "__visited",`,
		`CAST("__n"."id" AS text) AS "__node_text", CAST("__n"."parentId" AS text) AS "__parent_text"`,
		`FROM "main"."Tree_Walk" AS "__n" WHERE "__n"."parentId" = "Tree_Walk"."id" AND "__n"."id" IS DISTINCT FROM "Tree_Walk"."id" AND "__n"."id" IS NOT NULL AND "__n"."visible" = $3`,
		`UNION ALL SELECT "__n"."id" AS "id", "__n"."__DEPTH" AS "__DEPTH", "__n"."parentId" AS "parentId", "tree_walk_1"."__depth_1" + 1 AS "__depth_1",`,
		`("tree_walk_1"."__visited" || "hex"("__n"."id")) || '|' AS "__visited", CAST("__n"."id" AS text) AS "__node_text", CAST("__n"."parentId" AS text) AS "__parent_text"`,
		`FROM "tree_walk_1" JOIN "main"."Tree_Walk" AS "__n" ON "__n"."parentId" = "tree_walk_1"."id"`,
		`WHERE "tree_walk_1"."__depth_1" < 10 AND "__n"."id" IS NOT NULL AND "instr"("tree_walk_1"."__visited", ('|' || "hex"("__n"."id")) || '|') = 0 AND "__n"."visible" = $4)`,
		`SELECT "json_group_array"("json_object"('id', CASE "typeof"("tree_walk_1"."id") WHEN 'null' THEN "tree_walk_1"."id" WHEN 'integer' THEN CAST("tree_walk_1"."id" AS text) ELSE "json_array"() END,`,
		`'__DEPTH', "tree_walk_1"."__DEPTH", '__dbsp_node', "tree_walk_1"."__node_text", '__dbsp_parent', "tree_walk_1"."__parent_text", '__dbsp_depth', "tree_walk_1"."__depth_1")`,
		`ORDER BY "tree_walk_1"."__depth_1" NULLS LAST, "tree_walk_1"."id" NULLS LAST) FROM "tree_walk_1"), '[]') AS "tree_json"`,
		`FROM "main"."Tree_Walk" WHERE "Tree_Walk"."visible" = $1 AND "Tree_Walk"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($2)) ORDER BY "Tree_Walk"."id" ASC NULLS LAST`,
	].join(' ');
	const pgSql = [
		`SELECT "Tree_Walk".id, COALESCE((WITH RECURSIVE tree_walk_1 AS (SELECT __n.id AS id, __n."__DEPTH" AS "__DEPTH", __n."parentId" AS "parentId", 1 AS __depth,`,
		`array_remove(ARRAY["Tree_Walk".id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text`,
		`FROM "Tree_Walk" AS __n WHERE __n."parentId" = "Tree_Walk".id AND __n.id IS DISTINCT FROM "Tree_Walk".id AND __n.id IS NOT NULL AND __n.visible = $3`,
		`UNION ALL SELECT __n.id AS id, __n."__DEPTH" AS "__DEPTH", __n."parentId" AS "parentId", tree_walk_1.__depth + 1 AS __depth,`,
		`tree_walk_1.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text`,
		`FROM tree_walk_1 JOIN "Tree_Walk" AS __n ON __n."parentId" = tree_walk_1.id WHERE tree_walk_1.__depth < 10 AND __n.id <> ALL (tree_walk_1.__visited) AND __n.visible = $4)`,
		`SELECT json_agg(json_build_object('id', CAST(tree_walk_1.id AS text), '__DEPTH', tree_walk_1."__DEPTH", '__dbsp_node', tree_walk_1.__node_text, '__dbsp_parent', tree_walk_1.__parent_text, '__dbsp_depth', tree_walk_1.__depth)`,
		`ORDER BY tree_walk_1.__depth, tree_walk_1.id) FROM tree_walk_1), '[]'::json) AS tree_json`,
		`FROM "Tree_Walk" WHERE "Tree_Walk".visible = $1 AND "Tree_Walk".id = ANY ($2) ORDER BY "Tree_Walk".id ASC`,
	].join(' ');
	const executed = vi.fn();
	const prepare = database.prepare.bind(database);
	const prepared = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
		const statement = prepare(sql);
		const all = statement.all.bind(statement);
		vi.spyOn(statement, 'all').mockImplementation((...parameters) => {
			executed(sql, parameters);
			return Reflect.apply(all, undefined, parameters);
		});
		return statement;
	});
	expect(await nested(sqlite).all()).toStrictEqual(expected);
	const firstExecution = executed.mock.calls.slice();
	expect(await nested(pg).all()).toStrictEqual(expected);
	expect(await nested(sqlite).first()).toStrictEqual(expected[0]);
	for (const orm of [pg, sqlite]) {
		const implicit = orm
			.select('Tree_Walk')
			.columns(['id'])
			.where(eq('id', 201n))
			.include('tree', { select: { type: 'fields', fields: ['id'] } });
		expect(await implicit.first()).toStrictEqual({
			id: 201n,
			tree: [{ id: 201n, tree: [{ id: 202n, tree: [] }] }],
		});
		const flat = orm
			.select('Tree_Walk')
			.columns(['id'])
			.where(eq('id', 101n))
			.include('tree', {
				recursive: true,
				direction: 'descendants',
				flat: true,
				omitSelf: true,
				select: { type: 'fields', fields: ['id'] },
			});
		expect(await flat.all()).toStrictEqual([
			{
				id: 101n,
				tree: [
					{ id: 102n, depth: 1 },
					{ id: 103n, depth: 2 },
					{ id: 104n, depth: 3 },
					{ id: 105n, depth: 4 },
					{ id: 106n, depth: 5 },
					{ id: 107n, depth: 6 },
					{ id: 108n, depth: 7 },
					{ id: 109n, depth: 8 },
					{ id: 110n, depth: 9 },
					{ id: 111n, depth: 10 },
				],
			},
		]);
		const unfiltered = orm
			.withoutDefaultFilters()
			.select('Tree_Walk')
			.columns(['id'])
			.where(eq('id', 201n))
			.include('tree', {
				recursive: true,
				direction: 'descendants',
				flat: true,
				omitSelf: true,
				select: { type: 'fields', fields: ['id'] },
			});
		expect(await unfiltered.all()).toStrictEqual([
			{
				id: 201n,
				tree: [
					{ id: 202n, depth: 1 },
					{ id: 203n, depth: 2 },
					{ id: 204n, depth: 3 },
				],
			},
		]);
	}
	expect(nested(sqlite).dump()).toMatchObject({
		sql: sqliteSql,
		params: [1n, '["1","201"]', 1n, 1n],
	});
	expect(nested(pg).dump()).toMatchObject({
		sql: pgSql,
		params: [true, [1n, 201n], true, true],
	});
	expect(firstExecution).toStrictEqual([
		[sqliteSql, [{ $1: 1n, $2: '["1","201"]', $3: 1n, $4: 1n }]],
	]);
	prepared.mockClear();
	await expect(nested(sqlite).stream().next()).rejects.toThrow(
		'Use all() or first() with a recursive SQLite include.',
	);
	expect(prepared).not.toHaveBeenCalled();
});

it('matches recursive cycle rows, nullable keys and traversal filter errors', async (test) => {
	const roles = { parent: 'parent', children: 'children' } as const;
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema(
		{
			walk_nodes: {
				id,
				parentId: ref('walk_nodes', { nullable: true, roles }),
				score: 'integer',
			},
			tags: {
				id,
				code: { type: 'text', unique: true, nullable: true },
				parentCode: ref('tags', {
					references: ['code'],
					nullable: true,
					roles,
				}),
			},
		},
		undefined,
		{
			defaultFilters: {
				walk_nodes: gt(op('+', exprRef('score'), literal(1)), 0),
			},
		},
	);
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const fixture = `INSERT INTO walk_nodes VALUES
		(1,NULL,0),(2,1,1),(3,2,2147483647),(201,202,0),(202,203,0),(203,202,0),(301,301,0);
		INSERT INTO tags VALUES (1,'',NULL),(2,'1',''),(3,'11','1'),(4,'é','11'),(7,NULL,'é');`;
	await client.query(`CREATE TEMP TABLE walk_nodes (id INT PRIMARY KEY, "parentId" INT, score INT);
		CREATE TEMP TABLE tags (id INT PRIMARY KEY, code TEXT COLLATE "C" UNIQUE, "parentCode" TEXT COLLATE "C");
		${fixture}`);
	database.exec(`CREATE TABLE walk_nodes (id INTEGER PRIMARY KEY, "parentId" INTEGER, score INTEGER);
		CREATE TABLE tags (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, "parentCode" TEXT COLLATE BINARY);
		${fixture}`);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const climbing = {
		recursive: true,
		direction: 'ancestors',
		flat: true,
		maxDepth: 5,
		select: { type: 'fields', fields: ['id'] },
	} as const;
	for (const orm of [pg, sqlite]) {
		const ancestors = orm
			.withoutDefaultFilters()
			.select('walk_nodes')
			.columns(['id'])
			.where(inArray('id', [201, 301]))
			.include('parent', climbing)
			.orderBy('id');
		expect(await ancestors.all()).toStrictEqual([
			{
				id: 201,
				parent: [
					{ id: 201, depth: 0 },
					{ id: 202, depth: 1 },
					{ id: 203, depth: 2 },
				],
			},
			{ id: 301, parent: [{ id: 301, depth: 0 }] },
		]);
		const nullable = orm
			.select('tags')
			.columns(['id'])
			.where(eq('id', 7))
			.include('parent', { ...climbing, omitSelf: true });
		expect(await nullable.all()).toStrictEqual([
			{
				id: 7,
				parent: [
					{ id: 4, depth: 1 },
					{ id: 3, depth: 2 },
					{ id: 2, depth: 3 },
					{ id: 1, depth: 4 },
				],
			},
		]);
		const overflow = orm
			.select('walk_nodes')
			.columns(['id'])
			.where(eq('id', 1))
			.include('children', {
				...climbing,
				direction: 'descendants',
				omitSelf: true,
				maxDepth: 2,
			});
		await expect(overflow.all()).rejects.toThrow('integer out of range');
	}
});

it('matches include predicates and reserves presence markers without changing selected values', async (test) => {
	const id = { type: 'integer', primaryKey: true } as const;
	const tables = {
		employees: { id, team: 'text', data: 'jsonb' },
		profiles: {
			id,
			employeeId: ref('employees', { inverse: 'profile', unique: true }),
			name: 'text',
			amount: { type: 'decimal', dbType: 'numeric(12,2)' },
			visible: 'boolean',
			score: 'integer',
			data: 'jsonb',
			items: { type: 'string', dbType: 'text[]', nullable: true },
			desired: { type: 'string', dbType: 'text[]', nullable: true },
		},
		memos: {
			employeeId: ref('employees', {
				inverse: 'memo',
				nullable: true,
				unique: true,
			}),
			__DBSP_PRESENCE_MEMO: { type: 'text', nullable: true },
		},
		wide: {
			id: { type: 'bigint', primaryKey: true, js: 'number' },
			employeeId: ref('employees', { inverse: 'wide', unique: true }),
			note: 'text',
		},
	} as const;
	const constraints = { memos: { primaryKey: false } } as const;
	const definition = schema(tables, constraints);
	const filtered = schema(tables, constraints, {
		defaultFilters: {
			profiles: eq(op('->>', exprRef('data'), literal('state')), 'visible'),
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE employees(id integer PRIMARY KEY, team text, data jsonb);
		CREATE TEMP TABLE profiles(id integer PRIMARY KEY, "employeeId" integer UNIQUE REFERENCES employees,
			name text, amount numeric(12,2), visible boolean, score integer, data jsonb, items text[], desired text[]);
		CREATE TEMP TABLE memos("employeeId" integer UNIQUE REFERENCES employees, "__DBSP_PRESENCE_MEMO" text);
		CREATE TEMP TABLE wide(id bigint PRIMARY KEY, "employeeId" integer UNIQUE REFERENCES employees, note text);`);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const fixture = `INSERT INTO employees VALUES (1, 'a', '{"state":"other"}'),
			(2, 'a', '{"state":"root"}'), (3, 'a', '{"state":"other"}');
		INSERT INTO profiles (id, "employeeId", name, amount, visible, score, data)
			VALUES (1, 1, 'Ada', '10.00', true, 4, '{"state":"visible"}'),
			(2, 2, 'ada', '2.00', false, 3, '{"state":"hidden"}'),
			(31, 3, 'Éclair', '1.00', false, 1, '{"state":"hidden"}');
		INSERT INTO memos VALUES (1, NULL);
		INSERT INTO wide VALUES (9007199254740993, 1, 'example');`;
	await client.query(fixture);
	database.exec(fixture);
	await client.query(`UPDATE profiles SET items = ARRAY['A',NULL], desired = ARRAY['A',NULL] WHERE id = 1;
		UPDATE profiles SET items = ARRAY['B'], desired = ARRAY['A'] WHERE id = 2`);
	database.exec(`UPDATE profiles SET items = '["A",null]', desired = '["A",null]' WHERE id = 1;
		UPDATE profiles SET items = '["B"]', desired = '["A"]' WHERE id = 2`);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	const sqlite = createSqliteAdapter(database);
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', sqlite],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const root = orm.select('employees').columns(['id']).orderBy('id');
		const documentEquals = exprRef('data').eq(
			cast(param('{"state":"visible"}'), 'jsonb'),
		);
		const profileId = { type: 'fields', fields: ['id'] } as const;
		const ada = { id: 1, profile: { id: 1 } };
		const other = { id: 2, profile: { id: 2 } };
		const joinSql =
			engine === 'SQLite'
				? `SELECT "employees"."id", "profile"."id" AS "profile.id", "profile"."id" AS "__dbsp_presence_profile" FROM "main"."employees" LEFT JOIN "main"."profiles" AS "profile" ON "employees"."id" = "profile"."employeeId"`
				: `SELECT employees.id, profile.id AS "profile.id", profile.id AS __dbsp_presence_profile FROM pg_temp.employees LEFT JOIN pg_temp.profiles AS profile ON employees.id = profile."employeeId"`;
		const orderSql =
			engine === 'SQLite'
				? ' ORDER BY "employees"."id" ASC NULLS LAST'
				: ' ORDER BY employees.id ASC';
		const documentSql =
			engine === 'SQLite'
				? '"dbsp_jsonb_equal"("profile"."data", $1)'
				: 'profile.data = CAST($1 AS jsonb)';
		for (const [where, rows, sqliteWhere, pgWhere, sqliteParams, pgParams] of [
			[
				documentEquals,
				[ada],
				'"dbsp_jsonb_equal"("profile"."data", $1)',
				'profile.data = CAST($1 AS jsonb)',
				['{"state":"visible"}'],
				['{"state":"visible"}'],
			],
			[
				rangeContains('items', exprRef('desired')),
				[],
				`"iif"("profile"."items" IS NULL OR "profile"."desired" IS NULL, NULL, NOT (EXISTS (SELECT 1 FROM "temp"."json_each"("profile"."desired") AS "__dbsp_list_request" WHERE NOT (EXISTS (SELECT 1 FROM "temp"."json_each"("profile"."items") AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value")))))`,
				'profile.items @> profile.desired',
				[],
				[],
			],
			[
				rangeOverlaps('items', cast(param(['A']), 'text[]')),
				[ada],
				`"iif"("profile"."items" IS NULL OR $1 IS NULL, NULL, EXISTS (SELECT 1 FROM "temp"."json_each"($1) AS "__dbsp_list_request" WHERE EXISTS (SELECT 1 FROM "temp"."json_each"("profile"."items") AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value")))`,
				'profile.items && CAST($1 AS text[])',
				['["A"]'],
				[['A']],
			],
			[
				rangeContainedBy('items', cast(param(['A', 'B']), 'text[]')),
				[other],
				`"iif"("profile"."items" IS NULL OR $1 IS NULL, NULL, NOT (EXISTS (SELECT 1 FROM "temp"."json_each"("profile"."items") AS "__dbsp_list_request" WHERE NOT (EXISTS (SELECT 1 FROM "temp"."json_each"($1) AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value")))))`,
				'profile.items <@ CAST($1 AS text[])',
				['["A","B"]'],
				[['A', 'B']],
			],
			[
				boolFn('jsonb_exists', exprRef('data'), param('state')),
				[ada, other, { id: 3, profile: { id: 31 } }],
				`"iif"("profile"."data" IS NULL OR $1 IS NULL, NULL, CASE WHEN "json_type"("profile"."data") = 'object' THEN EXISTS (SELECT 1 FROM "temp"."json_each"("profile"."data") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."key" = $1) ELSE EXISTS (SELECT 1 FROM "temp"."json_each"("profile"."data") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."type" = 'text' AND "__dbsp_document_item"."value" = $1) END)`,
				'jsonb_exists(profile.data, $1)',
				['state'],
				['state'],
			],
		] as const) {
			const joined = root.include('profile', {
				join: 'left',
				select: profileId,
				where,
			});
			const sql = engine === 'SQLite' ? sqliteWhere : pgWhere;
			expect(joined.dump().sql).toBe(`${joinSql} WHERE ${sql}${orderSql}`);
			expect(joined.dump().params).toStrictEqual(
				engine === 'SQLite' ? sqliteParams : pgParams,
			);
			expect(await joined.all(), `${engine} ${pgWhere}`).toStrictEqual(rows);
		}
		const jsonDefault = schema(tables, constraints, {
			defaultFilters: { profiles: documentEquals },
		});
		const filteredRoot = createOrm({ schema: jsonDefault, adapter })
			.select('employees')
			.columns(['id'])
			.orderBy('id');
		const jsonSql =
			engine === 'SQLite'
				? `SELECT "employees"."id", COALESCE((SELECT "json_group_array"("json_object"('id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END) ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."profiles" AS "__t__" WHERE "__t__"."employeeId" = "employees"."id" AND "dbsp_jsonb_equal"("__t__"."data", $1)), '[]') AS "profile_json" FROM "main"."employees"`
				: `SELECT employees.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.profiles AS __t__ WHERE __t__."employeeId" = employees.id AND __t__.data = CAST($1 AS jsonb)), '[]'::json) AS profile_json FROM pg_temp.employees`;
		for (const [options, sql] of [
			[{}, jsonSql],
			[{ join: 'left' }, `${joinSql} AND ${documentSql}`],
		] as const) {
			const filtered = filteredRoot.include('profile', {
				select: profileId,
				...options,
			});
			expect(filtered.dump().sql).toBe(sql + orderSql);
			expect(filtered.dump().params).toStrictEqual(['{"state":"visible"}']);
			expect(await filtered.all()).toStrictEqual([
				ada,
				{ id: 2, profile: null },
				{ id: 3, profile: null },
			]);
		}
		const rootExtractor = root
			.where(eq(op('->>', exprRef('employees.data'), literal('state')), 'root'))
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.include('profile');
		expect(rootExtractor.dump().sql).toBe(
			(engine === 'SQLite'
				? `SELECT "employees"."id", "profiles_inner_0"."id" AS "profile.id", "profiles_inner_0"."employeeId" AS "profile.employeeId", "profiles_inner_0"."name" AS "profile.name", "profiles_inner_0"."amount" AS "profile.amount", "profiles_inner_0"."visible" AS "profile.visible", "profiles_inner_0"."score" AS "profile.score", "profiles_inner_0"."data" AS "profile.data", "profiles_inner_0"."items" AS "profile.items", "profiles_inner_0"."desired" AS "profile.desired", "profiles_inner_0"."id" AS "__dbsp_presence_profile" FROM "main"."employees" LEFT JOIN "main"."profiles" AS "profiles_inner_0" ON "employees"."id" = "profiles_inner_0"."employeeId" WHERE "dbsp_jsonb_text"("employees"."data", 'state') = $1`
				: `SELECT employees.id, profiles_lat_0.id AS "profile.id", profiles_lat_0."employeeId" AS "profile.employeeId", profiles_lat_0.name AS "profile.name", profiles_lat_0.amount AS "profile.amount", profiles_lat_0.visible AS "profile.visible", profiles_lat_0.score AS "profile.score", profiles_lat_0.data AS "profile.data", profiles_lat_0.items AS "profile.items", profiles_lat_0.desired AS "profile.desired", profiles_lat_0.__dbsp_presence_profile AS __dbsp_presence_profile FROM pg_temp.employees LEFT JOIN LATERAL (SELECT profiles_inner_0.id, profiles_inner_0."employeeId", profiles_inner_0.name, profiles_inner_0.amount, profiles_inner_0.visible, profiles_inner_0.score, profiles_inner_0.data, profiles_inner_0.items, profiles_inner_0.desired, profiles_inner_0.id AS __dbsp_presence_profile FROM pg_temp.profiles AS profiles_inner_0 WHERE profiles_inner_0."employeeId" = employees.id) AS profiles_lat_0 ON true WHERE (employees.data ->> 'state') = $1`) +
				orderSql,
		);
		expect(rootExtractor.dump().params).toStrictEqual(['root']);
		expect(await rootExtractor.all(), engine).toStrictEqual([
			{
				id: 2,
				profile: {
					id: 2,
					employeeId: 2,
					name: 'ada',
					amount: '2.00',
					visible: false,
					score: 3,
					data: { state: 'hidden' },
					items: ['B'],
					desired: ['A'],
				},
			},
		]);
		for (const [where, expected] of [
			[gt('amount', '9.00'), [{ id: 1, profile: { name: 'Ada' } }]],
			[like('name', 'a%'), [{ id: 2, profile: { name: 'ada' } }]],
			[eq('visible', true), [{ id: 1, profile: { name: 'Ada' } }]],
			[like('name', 'écl%', true), [{ id: 3, profile: { name: 'Éclair' } }]],
			[
				eq(op('->>', exprRef('data'), literal('state')), 'visible'),
				[{ id: 1, profile: { name: 'Ada' } }],
			],
			[
				fn('mod', exprRef('score'), 2).eq(0),
				[{ id: 1, profile: { name: 'Ada' } }],
			],
		] as const) {
			const query = root.include('profile', {
				join: 'left',
				select: { type: 'fields', fields: ['name'] },
				where,
			});
			expect(await query.all()).toStrictEqual(expected);
		}
		const comparedToRoot = root.include('profile', {
			join: 'inner',
			select: { type: 'fields', fields: ['name'] },
			where: eq('id', outerRef('id')),
		});
		expect(await comparedToRoot.all()).toStrictEqual([
			{ id: 1, profile: { name: 'Ada' } },
			{ id: 2, profile: { name: 'ada' } },
		]);
		const memo = root.include('memo', {
			join: 'left',
			select: { type: 'fields', fields: ['__DBSP_PRESENCE_MEMO'] },
		});
		expect(await memo.all()).toStrictEqual([
			{ id: 1, memo: { __DBSP_PRESENCE_MEMO: null } },
			{ id: 2, memo: null },
			{ id: 3, memo: null },
		]);
		const marker =
			engine === 'SQLite' ? '__dbsp_presence_memo_1' : '__dbsp_presence_memo';
		const memoRows = [];
		for await (const row of memo.stream({ chunkSize: 1 })) memoRows.push(row);
		expect(memoRows).toStrictEqual([
			{ id: 1, 'memo.__DBSP_PRESENCE_MEMO': null, [marker]: 1 },
			{ id: 2, 'memo.__DBSP_PRESENCE_MEMO': null, [marker]: null },
			{ id: 3, 'memo.__DBSP_PRESENCE_MEMO': null, [marker]: null },
		]);
		const wide = root.include('wide', {
			join: 'left',
			select: { type: 'fields', fields: ['note'] },
		});
		expect(await wide.all()).toStrictEqual([
			{ id: 1, wide: { note: 'example' } },
			{ id: 2, wide: null },
			{ id: 3, wide: null },
		]);
		const wideRows = [];
		for await (const row of wide.stream({ chunkSize: 1 })) wideRows.push(row);
		expect(wideRows).toStrictEqual([
			{
				id: 1,
				'wide.note': 'example',
				__dbsp_presence_wide: 9007199254740993n,
			},
			{ id: 2, 'wide.note': null, __dbsp_presence_wide: null },
			{ id: 3, 'wide.note': null, __dbsp_presence_wide: null },
		]);
		const json = createOrm({ schema: filtered, adapter })
			.select('employees')
			.columns(['id'])
			.orderBy('id')
			.include('profile', { select: { type: 'fields', fields: ['name'] } });
		expect(json.dump().params).toStrictEqual(['visible']);
		expect(await json.all()).toStrictEqual([
			{ id: 1, profile: { name: 'Ada' } },
			{ id: 2, profile: null },
			{ id: 3, profile: null },
		]);
		const ungrouped = orm
			.select('employees')
			.columns(['team', count().as('total')])
			.groupBy(['team'])
			.include('profile', { select: { type: 'fields', fields: ['name'] } });
		await expect(ungrouped.all()).rejects.toThrow(
			engine === 'SQLite'
				? 'Include "id" in groupBy() or select it through an aggregate.'
				: 'subquery uses ungrouped column "employees.id" from outer query',
		);
		const grouped = orm
			.select('employees')
			.columns(['id', count().as('total')])
			.groupBy(['id'])
			.orderBy('id')
			.include('profile', { select: { type: 'fields', fields: ['name'] } });
		expect(await grouped.all()).toStrictEqual([
			{ id: 1, total: 1n, profile: { name: 'Ada' } },
			{ id: 2, total: 1n, profile: { name: 'ada' } },
			{ id: 3, total: 1n, profile: { name: 'Éclair' } },
		]);
		if (engine === 'SQLite') {
			await expect(
				orm
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
					.include('profile')
					.all(),
			).rejects.toThrow('LATERAL include "profile" in a grouped read');
		}
	}
});

it('preserves exact decimal predicates, ordering and aggregate results on both engines', async (test) => {
	const definition = schema(
		{
			prices: {
				id: { type: 'integer', primaryKey: true },
				band: { type: 'decimal', dbType: 'numeric(5,2)' },
				amount: { type: 'decimal', dbType: 'numeric(5,2)', nullable: true },
				wide: { type: 'decimal', nullable: true },
				bucket: { type: 'decimal', dbType: 'numeric(2,-3)', nullable: true },
				active: 'boolean',
				mirror: { type: 'decimal', dbType: 'numeric(6,3)', nullable: true },
				peer_id: ref('peers', { as: 'peer' }),
			},
			peers: {
				id: { type: 'integer', primaryKey: true },
				amount: { type: 'decimal', dbType: 'numeric(5,2)', nullable: true },
			},
			decimal_samples: { name: 'text', value: 'decimal' },
		},
		{ prices: { indexes: [{ columns: ['amount'] }] } },
	);
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE peers (id integer PRIMARY KEY, amount numeric(5,2));
		CREATE TEMP TABLE decimal_samples (name text, value numeric);
		CREATE TEMP TABLE prices (
		id integer PRIMARY KEY, band numeric(5,2), amount numeric(5,2),
		wide numeric, bucket numeric(2,-3), active boolean, mirror numeric(6,3),
		peer_id integer REFERENCES peers(id)
	)`);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const peers =
		"INSERT INTO peers VALUES (1, '9.00'), (2, '500.00'), (3, NULL)";
	await client.query(peers);
	database.exec(peers);
	const samples = `INSERT INTO decimal_samples VALUES
		('third','1'),('third','0'),('third','0'),
		('positive half','100000000000000000000'),('positive half','100000000000000000001'),
		('negative half','-100000000000000000000'),('negative half','-100000000000000000001'),
		('mixed zero','900719925474099300001.0010'),('mixed zero','-900719925474099300001.001'),
		('mixed wide','900719925474099300001.0010'),('mixed wide','0.009')`;
	await client.query(samples);
	database.exec(samples);
	const insert = database.prepare(
		'INSERT INTO prices VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
	);
	const mirrored = [
		'1.000',
		'1.010',
		null,
		'1.004',
		'1.004',
		'-12.001',
		'999.990',
		'999.989',
	];
	for (const row of [
		[1, '1.00', '1.00', '9007199254740993.00000000000000001', '1000', true],
		[2, '1.00', '1.01', '9007199254740993.00000000000000002', '2000', true],
		[3, '1.00', null, null, null, true],
		[4, '2.00', '7.99', '-9007199254740993.00000000000000002', '-1000', false],
		[5, '2.00', '1.00', '1.0', '0', true],
		[6, '2.00', '-12.00', '1.00', '-2000', false],
		[7, '10.00', '999.99', '-0.01', '10000', true],
		[8, '10.00', '999.99', '10', '10000', false],
	] as const) {
		const [id, band, amount, wide, bucket, active] = row;
		const mirror = mirrored[id - 1] ?? null;
		const peer = id > 6 ? 2 : 1;
		await client.query(
			'INSERT INTO prices VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
			[...row, mirror, peer],
		);
		insert.run(id, band, amount, wide, bucket, Number(active), mirror, peer);
	}
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const between = (
		field: 'amount' | 'bucket',
		lower: string,
		upper: string | null,
	) =>
		({
			kind: 'range',
			operator: 'between',
			field,
			value: { lower, upper },
		}) as const;
	const rows = (...ids: number[]) => ids.map((id) => ({ id }));
	const decimalSteps = (query: { sql: string; params: readonly unknown[] }) =>
		database
			.prepare(`EXPLAIN ${query.sql}`)
			.all(
				Object.fromEntries(
					query.params.map((value, index) => [
						`$${index + 1}`,
						value as SQLInputValue,
					]),
				),
			)
			.filter(
				({ p4, opcode }) =>
					typeof p4 === 'string' &&
					p4.startsWith('dbsp_decimal_sum(') &&
					['AggStep', 'AggFinal', 'AggValue'].includes(String(opcode)),
			)
			.map(({ opcode }) => opcode);
	const nullRange = not(between('amount', '1.005', null));
	const inclusiveRange = between('amount', '1.000', '1.010');
	const bandSign = `"substr"("prices"."band", 1, 1) <> '-'`;
	const bandNegative = `"iif"(NOT ("substr"("prices"."band", 1, 1) <> '-'), "printf"('%06d', "instr"("ltrim"("prices"."band", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("prices"."band", '-'), '.', ''), '0'), NULL)`;
	const bandPositive = `"iif"("substr"("prices"."band", 1, 1) <> '-', "printf"('%06d', "instr"("ltrim"("prices"."band", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("prices"."band", '-'), '.', ''), '0'), NULL)`;
	const wideSign = `"substr"("prices"."wide", 1, 1) <> '-'`;
	const wideNegative = `"iif"(NOT ("substr"("prices"."wide", 1, 1) <> '-'), "printf"('%06d', "instr"("ltrim"("prices"."wide", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("prices"."wide", '-'), '.', ''), '0'), NULL)`;
	const widePositive = `"iif"("substr"("prices"."wide", 1, 1) <> '-', "printf"('%06d', "instr"("ltrim"("prices"."wide", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("prices"."wide", '-'), '.', ''), '0'), NULL)`;
	const wideOrder = `${wideSign} ASC NULLS LAST, ${wideNegative} DESC NULLS FIRST, ${widePositive} ASC NULLS LAST`;
	for (const orm of [pg, sqlite]) {
		const read = orm.select('prices');
		const ids = read.columns(['id']).orderBy('id');
		for (const [condition, expected] of [
			[eq('amount', '1.000'), rows(1, 5)],
			[eq('amount', param('1.004')), []],
			[neq('amount', '1.004'), rows(1, 2, 4, 5, 6, 7, 8)],
			[neq('amount', '1.000'), rows(2, 4, 6, 7, 8)],
			[gt('amount', param('1.005')), rows(2, 4, 7, 8)],
			[exprRef('amount').gt(param('1.005')), rows(2, 4, 7, 8)],
			[gte('amount', '1.01'), rows(2, 4, 7, 8)],
			[lt('amount', '1000.00'), rows(1, 2, 4, 5, 6, 7, 8)],
			[
				lte('wide', '9007199254740993.00000000000000001'),
				rows(1, 4, 5, 6, 7, 8),
			],
			[between('bucket', '999.999', '1999.999'), rows(1)],
			[inclusiveRange, rows(1, 2, 5)],
			[nullRange, rows(1, 5, 6)],
			[eq('amount', exprRef('wide')), rows(5)],
			[eq('amount', exprRef('mirror')), rows(1, 2, 7)],
			[lt('amount', exprRef('mirror')), rows(5)],
			[inArray('amount', ['1.000', '1.004']), rows(1, 5)],
			[inArray('amount', ['1.004']), []],
			[
				{ ...inArray('amount', ['1.000', '1.004']), not: true },
				rows(2, 4, 6, 7, 8),
			],
			[not(inArray('amount', ['1.000', '1.004', null])), []],
			[isDistinctFrom('amount', param(null)), rows(1, 2, 4, 5, 6, 7, 8)],
		] as const) {
			expect(await ids.where(condition).all()).toStrictEqual(expected);
		}
		expect(
			await read
				.columns(['id'])
				.orderBy('wide', 'asc', { nulls: 'first' })
				.orderBy('id', 'desc')
				.all(),
		).toStrictEqual(rows(3, 4, 7, 6, 5, 8, 1, 2));
		expect(
			await read.columns(['id']).orderBy('wide', 'desc').orderBy('id').all(),
		).toStrictEqual(rows(3, 2, 1, 8, 5, 6, 7, 4));
		const representative = read
			.columns(['id'])
			.distinctOn('band')
			.orderBy('band')
			.orderBy('wide', 'desc', { nulls: 'last' })
			.orderBy('id');
		const representativeDump = representative.dump();
		expect([representativeDump.sql, representativeDump.params]).toStrictEqual([
			orm === pg
				? 'SELECT DISTINCT ON (band) prices.id FROM pg_temp.prices ORDER BY prices.band ASC, prices.wide DESC NULLS LAST, prices.id ASC'
				: [
						'SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY "prices"."band" ORDER BY',
						`${bandSign} ASC NULLS LAST, ${bandNegative} DESC NULLS FIRST, ${bandPositive} ASC NULLS LAST,`,
						`${wideSign} DESC NULLS LAST, ${wideNegative} ASC NULLS LAST, ${widePositive} DESC NULLS LAST,`,
						'"prices"."id" ASC NULLS LAST) AS "__dbsp_rank",',
						`${bandSign} AS "__dbsp_order_0", ${bandNegative} AS "__dbsp_order_1", ${bandPositive} AS "__dbsp_order_2",`,
						`${wideSign} AS "__dbsp_order_3", ${wideNegative} AS "__dbsp_order_4", ${widePositive} AS "__dbsp_order_5",`,
						'"prices"."id" AS "__dbsp_order_6", "prices"."id" FROM "main"."prices") AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1',
						'ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST,',
						'"__dbsp_ranked"."__dbsp_order_2" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_3" DESC NULLS LAST,',
						'"__dbsp_ranked"."__dbsp_order_4" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_5" DESC NULLS LAST, "__dbsp_ranked"."__dbsp_order_6" ASC NULLS LAST',
					].join(' '),
			[],
		]);
		expect(await representative.all()).toStrictEqual(rows(2, 5, 8));
		const sorted = read
			.columns([exprRef('wide').as('true'), 'id'])
			.where(lte('id', 4))
			.unionAll(
				read
					.columns([exprRef('wide').as('other'), exprRef('id').as('true')])
					.where(gt('id', 4)),
			)
			.orderBy('true', 'asc', { nulls: 'first' })
			.orderBy('id', 'desc')
			.limit(4)
			.offset(1);
		const sortedDump = sorted.dump();
		expect([sortedDump.sql, sortedDump.params]).toStrictEqual(
			orm === pg
				? [
						'SELECT wide AS "true", prices.id FROM pg_temp.prices WHERE prices.id <= $1 UNION ALL SELECT wide AS other, id AS "true" FROM pg_temp.prices WHERE prices.id > $2 ORDER BY "true" ASC NULLS FIRST, id DESC LIMIT 4 OFFSET 1',
						[4, 4],
					]
				: [
						[
							'WITH "__dbsp_set_order"("__dbsp_set_value_0", "__dbsp_set_value_1") AS (SELECT "wide" AS "true", "prices"."id" FROM "main"."prices" WHERE "prices"."id" <= $1',
							'UNION ALL SELECT "wide" AS "other", "id" AS "true" FROM "main"."prices" WHERE "prices"."id" > $2)',
							'SELECT "__dbsp_set_value_0" AS "true", "__dbsp_set_value_1" AS "id" FROM "__dbsp_set_order"',
							`ORDER BY "substr"("__dbsp_set_value_0", 1, 1) <> '-' ASC NULLS FIRST,`,
							`"iif"(NOT ("substr"("__dbsp_set_value_0", 1, 1) <> '-'), "printf"('%06d', "instr"("ltrim"("__dbsp_set_value_0", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("__dbsp_set_value_0", '-'), '.', ''), '0'), NULL) DESC NULLS FIRST,`,
							`"iif"("substr"("__dbsp_set_value_0", 1, 1) <> '-', "printf"('%06d', "instr"("ltrim"("__dbsp_set_value_0", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("__dbsp_set_value_0", '-'), '.', ''), '0'), NULL) ASC NULLS FIRST,`,
							'2 DESC NULLS FIRST LIMIT 4 OFFSET 1',
						].join(' '),
						[4n, 4n],
					],
		);
		expect(await sorted.all()).toStrictEqual([
			{ true: '-9007199254740993.00000000000000002', id: 4 },
			{ true: '-0.01', id: 7 },
			{ true: '1.00', id: 6 },
			{ true: '1.0', id: 5 },
		]);
		expect(await sorted.first()).toStrictEqual({
			true: '-9007199254740993.00000000000000002',
			id: 4,
		});
		const groups = read
			.columns([
				'band',
				sum('amount').as('total'),
				avg('amount').as('mean'),
				min('amount').as('low'),
				max('amount').as('high'),
				sum('amount').filter(eq('active', true)).as('selected'),
				sum(distinct('amount')).as('unique'),
			])
			.groupBy(['band'])
			.orderBy('band');
		expect(await groups.all()).toStrictEqual([
			{
				band: '1.00',
				total: '2.01',
				mean: '1.00500000000000000000',
				low: '1.00',
				high: '1.01',
				selected: '2.01',
				unique: '2.01',
			},
			{
				band: '2.00',
				total: '-3.01',
				mean: '-1.00333333333333333333',
				low: '-12.00',
				high: '7.99',
				selected: '1.00',
				unique: '-3.01',
			},
			{
				band: '10.00',
				total: '1999.98',
				mean: '999.9900000000000000',
				low: '999.99',
				high: '999.99',
				selected: '999.99',
				unique: '999.99',
			},
		]);
		const totals = read
			.columns(['band', sum('amount').as('total'), count('amount').as('n')])
			.groupBy(['band'])
			.orderBy('band');
		const emptyTotal = totals.where(eq('id', 3)).having(isNull('total'));
		const emptyTotalDump = emptyTotal.dump();
		expect([emptyTotalDump.sql, emptyTotalDump.params]).toStrictEqual(
			orm === pg
				? [
						'SELECT prices.band, sum(prices.amount) AS total, count(prices.amount) AS n FROM pg_temp.prices WHERE prices.id = $1 GROUP BY prices.band HAVING sum(prices.amount) IS NULL ORDER BY prices.band ASC',
						[3],
					]
				: [
						`SELECT "prices"."band", "dbsp_decimal_sum"("prices"."amount") AS "total", "count"("prices"."amount") AS "n" FROM "main"."prices" WHERE "prices"."id" = $1 GROUP BY "prices"."band" HAVING "dbsp_decimal_sum"("prices"."amount") IS NULL ORDER BY ${bandSign} ASC NULLS LAST, ${bandNegative} DESC NULLS FIRST, ${bandPositive} ASC NULLS LAST`,
						[3n],
					],
		);
		expect(await emptyTotal.all()).toStrictEqual([
			{ band: '1.00', total: null, n: 0n },
		]);
		for (const having of [
			gt('total', '2'),
			gt(sum('amount'), param('2')),
			literal('2').lt(sum('amount')),
		]) {
			expect(await totals.having(and(having, gt('n', 1))).all()).toStrictEqual([
				{ band: '1.00', total: '2.01', n: 2n },
				{ band: '10.00', total: '1999.98', n: 2n },
			]);
		}
		expect(
			await totals.having(and(gt('total', '2'), gt('n', 2))).all(),
		).toStrictEqual([]);
		expect(
			await totals
				.where(eq('id', 3))
				.having(isDistinctFrom('total', param(null)))
				.all(),
		).toStrictEqual([]);
		expect(
			await totals.having(isDistinctFrom('total', param(null))).all(),
		).toStrictEqual([
			{ band: '1.00', total: '2.01', n: 2n },
			{ band: '2.00', total: '-3.01', n: 3n },
			{ band: '10.00', total: '1999.98', n: 2n },
		]);
		const named = orm
			.withCte('totals')
			.as(read.columns(['band', sum('amount').as('total')]).groupBy(['band']))
			.query((from) =>
				from
					.select('totals')
					.columns(['band', 'total'])
					.where(gt('total', '2'))
					.orderBy('total'),
			);
		expect(await named.all()).toStrictEqual([
			{ band: '1.00', total: '2.01' },
			{ band: '10.00', total: '1999.98' },
		]);
		const scalar = read
			.where(eq('active', true))
			.sum('amount')
			.asExpr('selected');
		expect(
			await read.columns(['id', scalar]).where(eq('id', 3)).all(),
		).toStrictEqual([{ id: 3, selected: '1003.00' }]);
		const positive = gt('amount', '100');
		const largeTotal = read.where(positive).sum('amount').asExpr('large');
		expect(
			await read.columns(['id', largeTotal]).where(eq('id', 3)).all(),
		).toStrictEqual([{ id: 3, large: '1999.98' }]);
		expect(
			await read.columns([sum('amount').filter(positive).as('large')]).all(),
		).toStrictEqual([{ large: '1999.98' }]);
		expect(
			await read.columns([sum('amount').filter(gt('id', 8)).as('empty')]).all(),
		).toStrictEqual([{ empty: null }]);
		expect(
			await read
				.where(eq('id', 1))
				.columns([sum('amount').as('total', { js: 'number' })])
				.all(),
		).toStrictEqual([{ total: 1 }]);
		expect(
			await ids.where(exists('peer', { where: positive })).all(),
		).toStrictEqual(rows(7, 8));
		const peerTotal = orm
			.select('peers')
			.where(eq('id', outerRef('peer_id')))
			.sum('amount')
			.asExpr('total');
		const orderedScalar = read
			.columns(['id', peerTotal])
			.where(inArray('id', [1, 8]))
			.orderBy('total', 'desc');
		expect(await orderedScalar.all()).toStrictEqual([
			{ id: 8, total: '500.00' },
			{ id: 1, total: '9.00' },
		]);
		if (orm === sqlite)
			expect(decimalSteps(orderedScalar.dump())).toStrictEqual([
				'AggStep',
				'AggFinal',
			]);
		const windows = read
			.columns([
				'id',
				rank().orderBy('wide').as('position'),
				wSum('amount').orderBy('wide').as('total'),
				wAvg('amount').orderBy('wide').as('mean'),
			])
			.orderBy('id');
		const windowDump = windows.dump();
		expect([windowDump.sql, windowDump.params]).toStrictEqual([
			orm === pg
				? 'SELECT prices.id, rank() OVER (ORDER BY prices.wide ASC) AS position, sum(prices.amount) OVER (ORDER BY prices.wide ASC) AS total, avg(prices.amount) OVER (ORDER BY prices.wide ASC) AS mean FROM pg_temp.prices ORDER BY prices.id ASC'
				: `SELECT "prices"."id", "rank"() OVER (ORDER BY ${wideOrder}) AS "position", "dbsp_decimal_sum"("prices"."amount") OVER (ORDER BY ${wideOrder}) AS "total", "dbsp_decimal_avg"("prices"."amount") OVER (ORDER BY ${wideOrder}) AS "mean" FROM "main"."prices" ORDER BY "prices"."id" ASC NULLS LAST`,
			[],
		]);
		expect(await windows.all()).toStrictEqual([
			{ id: 1, position: 6n, total: '1997.97', mean: '332.9950000000000000' },
			{ id: 2, position: 7n, total: '1998.98', mean: '285.5685714285714286' },
			{ id: 3, position: 8n, total: '1998.98', mean: '285.5685714285714286' },
			{ id: 4, position: 1n, total: '7.99', mean: '7.9900000000000000' },
			{ id: 5, position: 3n, total: '996.98', mean: '249.2450000000000000' },
			{ id: 6, position: 3n, total: '996.98', mean: '249.2450000000000000' },
			{ id: 7, position: 2n, total: '1007.98', mean: '503.9900000000000000' },
			{ id: 8, position: 5n, total: '1996.97', mean: '399.3940000000000000' },
		]);
		const descendingWindow = read
			.columns([
				'id',
				rowNumber()
					.orderBy('wide', 'desc')
					.orderBy('id', 'desc')
					.as('position'),
			])
			.orderBy('id');
		const descendingDump = descendingWindow.dump();
		expect([descendingDump.sql, descendingDump.params]).toStrictEqual([
			orm === pg
				? 'SELECT prices.id, row_number() OVER (ORDER BY prices.wide DESC, prices.id DESC) AS position FROM pg_temp.prices ORDER BY prices.id ASC'
				: `SELECT "prices"."id", "row_number"() OVER (ORDER BY ${wideSign} DESC NULLS FIRST, ${wideNegative} ASC NULLS LAST, ${widePositive} DESC NULLS FIRST, "prices"."id" DESC NULLS FIRST) AS "position" FROM "main"."prices" ORDER BY "prices"."id" ASC NULLS LAST`,
			[],
		]);
		expect(await descendingWindow.all()).toStrictEqual([
			{ id: 1, position: 3n },
			{ id: 2, position: 2n },
			{ id: 3, position: 1n },
			{ id: 4, position: 8n },
			{ id: 5, position: 6n },
			{ id: 6, position: 5n },
			{ id: 7, position: 7n },
			{ id: 8, position: 4n },
		]);
		const orderedWindow = read
			.columns(['id', wSum('amount').orderBy('wide').as('total')])
			.orderBy('total')
			.orderBy('id');
		expect(await orderedWindow.all()).toStrictEqual([
			{ id: 4, total: '7.99' },
			{ id: 5, total: '996.98' },
			{ id: 6, total: '996.98' },
			{ id: 7, total: '1007.98' },
			{ id: 8, total: '1996.97' },
			{ id: 1, total: '1997.97' },
			{ id: 2, total: '1998.98' },
			{ id: 3, total: '1998.98' },
		]);
		if (orm === sqlite)
			expect(decimalSteps(orderedWindow.dump())).toStrictEqual([
				'AggStep',
				'AggValue',
				'AggStep',
				'AggValue',
			]);
		const wildcardWindow = orm
			.select('peers')
			.columns(['*', wSum('amount').partitionBy('id').as('total')])
			.orderBy('total', 'desc')
			.orderBy('id')
			.limit(1);
		expect(await wildcardWindow.all()).toStrictEqual([
			{ id: 3, amount: null, total: null },
		]);
		expect(await wildcardWindow.offset(2).all()).toStrictEqual([
			{ id: 1, amount: '9.00', total: '9.00' },
		]);
		if (orm === sqlite)
			expect(
				decimalSteps(wildcardWindow.dump()).filter(
					(opcode) => opcode === 'AggStep',
				),
			).toHaveLength(2);
		for (const alias of ['active', 'rank_order'] as const) {
			const tie = read
				.where(inArray('id', [5, 6]))
				.columns([
					'id',
					wSum('amount').orderBy('wide').as('total'),
					rank().orderBy('id').as(alias),
				])
				.orderBy('total')
				.orderBy(alias, 'desc')
				.limit(1);
			const tieDump = tie.dump();
			const origin = '"__dbsp_order_values"';
			const staged = `${origin}."__dbsp_order_value_1"`;
			const sign = `"substr"(${staged}, 1, 1) <> '-'`;
			const magnitude = `"printf"('%06d', "instr"("ltrim"(${staged}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${staged}, '-'), '.', ''), '0')`;
			expect([tieDump.sql, tieDump.params]).toStrictEqual(
				orm === pg
					? [
							`SELECT prices.id, sum(prices.amount) OVER (ORDER BY prices.wide ASC) AS total, rank() OVER (ORDER BY prices.id ASC) AS ${alias} FROM pg_temp.prices WHERE prices.id = ANY ($1) ORDER BY total ASC, ${alias} DESC LIMIT 1`,
							[[5, 6]],
						]
					: [
							[
								`WITH ${origin} AS MATERIALIZED (SELECT "prices"."id" AS "__dbsp_order_value_0", "dbsp_decimal_sum"("prices"."amount") OVER (ORDER BY ${wideOrder}) AS "__dbsp_order_value_1",`,
								'"rank"() OVER (ORDER BY "prices"."id" ASC NULLS LAST) AS "__dbsp_order_value_2" FROM "main"."prices" WHERE "prices"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)))',
								`SELECT ${origin}."__dbsp_order_value_0" AS "id", ${staged} AS "total", ${origin}."__dbsp_order_value_2" AS "${alias}" FROM ${origin}`,
								`ORDER BY ${sign} ASC NULLS LAST, "iif"(NOT (${sign}), ${magnitude}, NULL) DESC NULLS FIRST, "iif"(${sign}, ${magnitude}, NULL) ASC NULLS LAST, ${origin}."__dbsp_order_value_2" DESC NULLS FIRST LIMIT 1`,
							].join(' '),
							['["5","6"]'],
						],
			);
			expect(await tie.all()).toStrictEqual([
				{ id: 6, total: '-11.00', [alias]: 2n },
			]);
		}
		const afterWindow = orm
			.withCte('running')
			.as(read.columns(['id', wSum('amount').orderBy('id').as('total')]))
			.query((from) =>
				from
					.select('running')
					.columns(['id', 'total'])
					.where(gt('total', '1000')),
			);
		expect(await afterWindow.all()).toStrictEqual([
			{ id: 8, total: '1998.98' },
		]);
		expect(
			await read
				.columns([sum('bucket').as('total'), avg('bucket').as('mean')])
				.all(),
		).toStrictEqual([{ total: '20000', mean: '2857.1428571428571429' }]);
		const distinctAverage = read
			.columns([avg(distinct('amount')).as('mean')])
			.where(inArray('id', [1, 2, 5]));
		const distinctAverageDump = distinctAverage.dump();
		expect([distinctAverageDump.sql, distinctAverageDump.params]).toStrictEqual(
			orm === pg
				? [
						'SELECT avg(DISTINCT prices.amount) AS mean FROM pg_temp.prices WHERE prices.id = ANY ($1)',
						[[1, 2, 5]],
					]
				: [
						'SELECT "dbsp_decimal_avg"(DISTINCT "prices"."amount") AS "mean" FROM "main"."prices" WHERE "prices"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1))',
						['["1","2","5"]'],
					],
		);
		expect(await distinctAverage.all()).toStrictEqual([
			{ mean: '1.00500000000000000000' },
		]);
		expect(
			await orm
				.select('decimal_samples')
				.columns(['name', sum('value').as('total'), avg('value').as('mean')])
				.groupBy(['name'])
				.orderBy('name')
				.all(),
		).toStrictEqual([
			{
				name: 'mixed wide',
				total: '900719925474099300001.0100',
				mean: '450359962737049650000.5050',
			},
			{ name: 'mixed zero', total: '0.0000', mean: '0.00000000000000000000' },
			{
				name: 'negative half',
				total: '-200000000000000000001',
				mean: '-100000000000000000001',
			},
			{
				name: 'positive half',
				total: '200000000000000000001',
				mean: '100000000000000000001',
			},
			{ name: 'third', total: '1', mean: '0.33333333333333333333' },
		]);
	}
	const lookup = sqlite
		.select('prices')
		.columns(['id'])
		.where(eq('amount', '1.000'));
	const range = sqlite
		.select('prices')
		.columns(['id'])
		.where(gt('amount', '1.005'));
	const order = sqlite.select('prices').columns(['id']).orderBy('wide');
	const equality = lookup.dump();
	expect([equality.sql, equality.params]).toStrictEqual([
		'SELECT "prices"."id" FROM "main"."prices" WHERE "prices"."amount" = $1',
		['1.00'],
	]);
	const pgEquality = pg
		.select('prices')
		.columns(['id'])
		.where(eq('amount', '1.000'))
		.dump();
	expect([pgEquality.sql, pgEquality.params]).toStrictEqual([
		'SELECT prices.id FROM pg_temp.prices WHERE prices.amount = $1',
		['1.000'],
	]);
	const amount = '"prices"."amount"';
	const nonnegative = (value: string) => `"substr"(${value}, 1, 1) <> '-'`;
	const magnitude = (value: string) =>
		`"printf"('%06d', "instr"("ltrim"(${value}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${value}, '-'), '.', ''), '0')`;
	const expectedComparison = (
		op: string,
		bound: '$1' | '$2',
		column = amount,
	) =>
		`"iif"((${nonnegative(column)}) <> (${nonnegative(bound)}), (${nonnegative(column)}) ${op} (${nonnegative(bound)}), "iif"(${nonnegative(column)}, (${magnitude(column)}) ${op} (${magnitude(bound)}), (${magnitude(bound)}) ${op} (${magnitude(column)})))`;
	const fromPrices = 'SELECT "prices"."id" FROM "main"."prices"';
	const rangeDump = range.dump();
	expect([rangeDump.sql, rangeDump.params]).toStrictEqual([
		`${fromPrices} WHERE ${expectedComparison('>', '$1')}`,
		['1.005'],
	]);
	const compound = range
		.unionAll(
			sqlite.select('prices').columns(['id']).where(lt('amount', '0.00')),
		)
		.orderBy('id');
	const compoundDump = compound.dump();
	expect([compoundDump.sql, compoundDump.params]).toStrictEqual([
		`${fromPrices} WHERE ${expectedComparison('>', '$1')} UNION ALL ${fromPrices} WHERE ${expectedComparison('<', '$2')} ORDER BY 1 ASC NULLS LAST`,
		['1.005', '0.00'],
	]);
	expect(await compound.all()).toStrictEqual(rows(2, 4, 6, 7, 8));
	const negated = sqlite
		.select('prices')
		.columns(['id'])
		.where(nullRange)
		.dump();
	expect([negated.sql, negated.params]).toStrictEqual([
		`${fromPrices} WHERE NOT (${expectedComparison('>=', '$1')} AND ${expectedComparison('<=', '$2')})`,
		['1.005', null],
	]);
	const inclusive = sqlite
		.select('prices')
		.columns(['id'])
		.where(inclusiveRange)
		.dump();
	expect([inclusive.sql, inclusive.params]).toStrictEqual([
		`${fromPrices} WHERE ${expectedComparison('>=', '$1')} AND ${expectedComparison('<=', '$2')}`,
		['1.000', '1.010'],
	]);
	const wide = '"prices"."wide"';
	const ordered = order.dump();
	expect([ordered.sql, ordered.params]).toStrictEqual([
		`${fromPrices} ORDER BY ${nonnegative(wide)} ASC NULLS LAST, "iif"(NOT (${nonnegative(wide)}), ${magnitude(wide)}, NULL) DESC NULLS FIRST, "iif"(${nonnegative(wide)}, ${magnitude(wide)}, NULL) ASC NULLS LAST`,
		[],
	]);
	for (const [query, expected] of [
		[lookup, 'SEARCH main.prices USING INDEX idx_prices_amount (amount=?)'],
		[range, 'SCAN main.prices'],
		[order, 'SCAN main.prices'],
	] as const) {
		const { sql, params } = query.dump();
		const statement = database.prepare(`EXPLAIN QUERY PLAN ${sql}`);
		const bindings = Object.fromEntries(
			params.map((value, index) => [`$${index + 1}`, value as string | null]),
		);
		const detail = (
			params.length ? statement.all(bindings) : statement.all()
		).map((row) => row.detail);
		expect(detail[0]).toContain(expected);
	}
	const numbers = sqlite
		.select('prices')
		.columns([exprRef('amount').as('exact"amount', { js: 'number' }), 'id']);
	expect(
		await numbers
			.where(eq('id', 1))
			.unionAll(numbers.where(eq('id', 6)))
			.orderBy('exact"amount')
			.all(),
	).toStrictEqual([
		{ 'exact"amount': -12, id: 6 },
		{ 'exact"amount': 1, id: 1 },
	]);
	const imprecise = sqlite
		.select('prices')
		.columns([exprRef('wide').as('amount', { js: 'number' })]);
	await expect(
		imprecise
			.where(eq('id', 1))
			.unionAll(imprecise.where(eq('id', 2)))
			.orderBy('amount')
			.all(),
	).rejects.toThrow(/JavaScript number/i);
	const impreciseTotal = sqlite
		.select('decimal_samples')
		.where(eq('name', 'mixed wide'))
		.columns([sum('value').as('total', { js: 'number' })]);
	await expect(impreciseTotal.all()).rejects.toThrow(/JavaScript number/i);
	for (const orm of [pg, sqlite]) {
		const candidates = orm
			.select('prices')
			.columns(['id', 'amount'])
			.where(inArray('id', [1, 7, 8]));
		const bound = '9.99999999999999999999';
		const source = candidates.where(gt('wide', param(bound)));
		expect(await source.orderBy('id').all()).toStrictEqual([
			{ id: 1, amount: '1.00' },
			{ id: 8, amount: '999.99' },
		]);
		expect(
			await candidates.where(eq('amount', '999.9900')).orderBy('id').all(),
		).toStrictEqual([
			{ id: 7, amount: '999.99' },
			{ id: 8, amount: '999.99' },
		]);
		const insert = orm
			.withCte('picked')
			.as(source)
			.query((from) =>
				from
					.insert('peers')
					.from('picked', { columns: ['id', 'amount'] })
					.where(eq('amount', '999.9900'))
					.returning(['id', 'amount']),
			);
		const compiled = insert.dump();
		expect([compiled.sql, compiled.params]).toStrictEqual(
			orm === pg
				? [
						'INSERT INTO pg_temp.peers (id, amount) WITH picked AS (SELECT prices.id, prices.amount FROM pg_temp.prices WHERE prices.id = ANY ($1) AND prices.wide > $2) SELECT picked.id, picked.amount FROM picked WHERE picked.amount = $3 RETURNING peers.id AS id, peers.amount AS amount',
						[[1, 7, 8], bound, '999.9900'],
					]
				: [
						`INSERT INTO "main"."peers" ("id", "amount") WITH "picked" AS (SELECT "prices"."id", ${amount} FROM "main"."prices" WHERE "prices"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) AND ${expectedComparison('>', '$2', wide)}) SELECT "picked"."id", "picked"."amount" FROM "picked" WHERE "picked"."amount" = $3 RETURNING "peers"."id" AS "id", "peers"."amount" AS "amount"`,
						['["1","7","8"]', bound, '999.99'],
					],
		);
		expect(await insert.execute()).toStrictEqual([{ id: 8, amount: '999.99' }]);
	}
	const read = sqlite.select('prices').columns(['id']);
	const groupedSource = read
		.groupBy(['id'])
		.having(fn('sum', exprRef('amount')).gt(param('1.00')));
	expect(await groupedSource.orderBy('id').all()).toStrictEqual(
		rows(2, 4, 7, 8),
	);
	const prepare = vi.spyOn(database, 'prepare');
	const running = sqlite
		.select('prices')
		.where(eq('id', 7))
		.columns(['id', wSum('amount').orderBy('id').as('amount')]);
	const write = sqlite
		.withCte('picked')
		.as(running)
		.query((from) =>
			from.insert('peers').from('picked', { columns: ['id', 'amount'] }),
		);
	await expect(write.execute()).rejects.toThrow(
		'Decimal window in a mutation read',
	);
	const orderedSource = sqlite
		.select('prices')
		.columns(['id', 'amount'])
		.orderBy('amount');
	await expect(
		sqlite
			.withCte('picked')
			.as(orderedSource)
			.query((from) =>
				from.insert('peers').from('picked', { columns: ['id', 'amount'] }),
			)
			.execute(),
	).rejects.toThrow('Comparison or ordering of decimal column "amount"');
	await expect(
		sqlite
			.withCte('picked')
			.as(read.columns(['id', 'amount']).where(inArray('wide', ['1.00'])))
			.query((from) =>
				from.insert('peers').from('picked', { columns: ['id', 'amount'] }),
			)
			.execute(),
	).rejects.toThrow('Comparison or ordering of decimal column "wide"');
	await expect(
		sqlite
			.withCte('picked')
			.as(groupedSource)
			.query((from) => from.insert('peers').from('picked', { columns: ['id'] }))
			.execute(),
	).rejects.toThrow('Comparison or ordering of decimal column "sum"');
	for (const [condition, message] of [
		[
			any('amount', ['1.00']),
			'Comparison or ordering of decimal column "amount"',
		],
		[
			inArray('wide', ['1.00']),
			'Comparison or ordering of decimal column "wide"',
		],
		[
			inSubquery('amount', subquery('prices').select('amount')),
			'Comparison or ordering of decimal column "amount"',
		],
		[
			eq('amount', subquery('prices').sum('amount')),
			'Comparison or ordering of decimal column "amount"',
		],
		[exprRef('amount').gt(literal('2')), 'Expression in a comparison'],
		[
			gt('amount', param('not a decimal')),
			'Expected a finite SQLite decimal comparison value.',
		],
		[
			isDistinctFrom('amount', exprRef('id')),
			'Comparison or ordering of decimal column "amount"',
		],
	] as const)
		await expect(read.where(condition).all()).rejects.toThrow(message);
	await expect(
		sqlite
			.select('prices')
			.columns([sum('amount').as('total')])
			.having(gt('total', param(null)))
			.all(),
	).rejects.toThrow('Comparison or ordering of decimal column "sum"');
	expect(prepare).not.toHaveBeenCalled();
});

it('matches exact typed values and aliases from two batch ranges', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema({ employees: { id: 'integer' } });
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			managedTransactions: true,
		}),
	});
	const lite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const bytes = Buffer.from([0, 255]);
	const batch = batchValues(
		[
			[1, 2, 3],
			[9223372036854775807n],
			['1.00'],
			[{ note: 'Ada' }, 'null'],
			[bytes],
			['2026-01-02'],
		],
		['id', 'wide', 'amount', 'document', 'bytes', 'hired'],
		['integer', 'bigint', 'numeric', 'jsonb', 'bytea', 'date'],
		{ alias: 'requested', ordinality: true },
	);
	const other = batchValues(
		[
			[1n, 3n],
			['Ada', 'Cid'],
		],
		['id', 'label'],
		['bigint', 'text'],
		{ alias: 'matching' },
	);
	const cursorBatch = lite
		.from(batch)
		.columns([exprRef('requested.id').as('id')]);
	const cursorJoin = cursorBatch.join(other, {
		as: 'chosen',
		on: eq('requested.id', exprRef('chosen.id')),
	});
	for (const [read, token, next] of [
		[cursorBatch.orderBy('requested.id'), '{"requested.id":1}', { id: 2 }],
		[
			cursorBatch.orderBy('requested.ord'),
			'["bigint-v1",{"requested.ord":"1"},["requested.ord"]]',
			{ id: 2 },
		],
		[
			cursorJoin.orderBy(exprRef('chosen.id')),
			'["bigint-v1",{"chosen.id":"1"},["chosen.id"]]',
			{ id: 3 },
		],
	] as const) {
		const first = await read.cursorPaginate({ limit: 1 });
		expect(first.data).toStrictEqual([{ id: 1 }]);
		expect(first.nextCursor).toBe(Buffer.from(token).toString('base64'));
		expect(
			(await read.cursorPaginate({ limit: 1, cursor: first.nextCursor })).data,
		).toStrictEqual([next]);
	}
	const lookup = (orm: typeof pg) =>
		orm
			.from(batch)
			.join(other, {
				as: 'chosen',
				on: eq('requested.id', exprRef('chosen.id')),
			})
			.columns([
				exprRef('requested.id').as('id'),
				exprRef('chosen.id').as('wideId'),
				exprRef('chosen.label').as('label'),
				exprRef('requested.ord').as('ord'),
			])
			.where(eq('chosen.label', 'Cid'))
			.orderBy('requested.ord');
	const pgSource =
		'(SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS bigint[])) AS wide, pg_catalog.unnest(CAST($3 AS numeric[])) AS amount, pg_catalog.unnest(CAST($4 AS jsonb[])) AS document, pg_catalog.unnest(CAST($5 AS bytea[])) AS bytes, pg_catalog.unnest(CAST($6 AS date[])) AS hired, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS integer[])), pg_catalog.cardinality(CAST($2 AS bigint[])), pg_catalog.cardinality(CAST($3 AS numeric[])), pg_catalog.cardinality(CAST($4 AS jsonb[])), pg_catalog.cardinality(CAST($5 AS bytea[])), pg_catalog.cardinality(CAST($6 AS date[])))) AS g ORDER BY g)) AS ord) AS requested';
	const sqliteSource =
		'(SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", CAST("__dbsp_batch_rows"."value" ->> 1 AS INTEGER) AS "wide", "__dbsp_batch_rows"."value" ->> 2 AS "amount", "__dbsp_batch_rows"."value" ->> 3 AS "document", "unhex"("__dbsp_batch_rows"."value" ->> 4) AS "bytes", "__dbsp_batch_rows"."value" ->> 5 AS "hired", "__dbsp_batch_rows"."key" + 1 AS "ord" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "requested"';
	const pgParameters = [
		[1, 2, 3],
		[9223372036854775807n],
		['1.00'],
		[{ note: 'Ada' }, 'null'],
		[bytes],
		['2026-01-02'],
	];
	const sqliteParameters = [
		'[["1","9223372036854775807","1.00","{\\"note\\":\\"Ada\\"}","00ff","2026-01-02"],["2",null,null,"null",null,null],["3",null,null,null,null,null]]',
	];
	const sqliteSql = `SELECT "requested".* FROM ${sqliteSource} ORDER BY "requested"."ord" ASC NULLS LAST`;
	for (const [orm, sql, parameters] of [
		[
			pg,
			`SELECT requested.* FROM ${pgSource} ORDER BY requested.ord ASC`,
			pgParameters,
		],
		[lite, sqliteSql, sqliteParameters],
	] as const) {
		expect(
			await orm.from(batch).columns(['id']).where(isNull('document')).all(),
		).toStrictEqual([{ id: 3 }]);
		const query = orm.from(batch).orderBy('requested.ord');
		const dump = query.dump();
		expect([dump.sql, dump.params]).toStrictEqual([sql, parameters]);
		const expected = [
			{
				id: 1,
				wide: 9223372036854775807n,
				amount: '1.00',
				document: { note: 'Ada' },
				bytes,
				hired: new Date(2026, 0, 2),
				ord: 1n,
			},
			{
				id: 2,
				wide: null,
				amount: null,
				document: null,
				bytes: null,
				hired: null,
				ord: 2n,
			},
			{
				id: 3,
				wide: null,
				amount: null,
				document: null,
				bytes: null,
				hired: null,
				ord: 3n,
			},
		];
		expect(await query.all()).toStrictEqual(expected);
		const streamed = [];
		const onStart = vi.fn();
		for await (const row of query.stream({ chunkSize: 2, onStart }))
			streamed.push(row);
		expect(streamed).toStrictEqual(expected);
		expect(onStart).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ sql, params: parameters }),
		);
		const empty = orm.from(batch).columns(['id']).where(eq('id', 99)).stream();
		expect(await empty.next()).toStrictEqual({ done: true, value: undefined });
	}
	const pgJoin = lookup(pg);
	const liteJoin = lookup(lite);
	const pgJoinSql = `SELECT requested.id AS id, chosen.id AS "wideId", chosen.label AS label, requested.ord AS ord FROM ${pgSource} JOIN (SELECT pg_catalog.unnest(CAST($8 AS bigint[])) AS id, pg_catalog.unnest(CAST($9 AS text[])) AS label) AS chosen ON requested.id = chosen.id WHERE chosen.label = $7 ORDER BY requested.ord ASC`;
	const sqliteJoinSql = `SELECT "requested"."id" AS "id", "chosen"."id" AS "wideId", "chosen"."label" AS "label", "requested"."ord" AS "ord" FROM ${sqliteSource} JOIN (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "label" FROM "temp"."json_each"($3) AS "__dbsp_batch_rows") AS "chosen" ON "requested"."id" = "chosen"."id" WHERE "chosen"."label" = $2 ORDER BY "requested"."ord" ASC NULLS LAST`;
	const sqliteJoinParameters = [
		...sqliteParameters,
		'Cid',
		'[["1","Ada"],["3","Cid"]]',
	];
	const expected = [{ id: 3, wideId: 3n, label: 'Cid', ord: 3n }];
	for (const [joined, sql, params] of [
		[pgJoin, pgJoinSql, [...pgParameters, 'Cid', [1n, 3n], ['Ada', 'Cid']]],
		[liteJoin, sqliteJoinSql, sqliteJoinParameters],
	] as const) {
		expect([joined.dump().sql, joined.dump().params]).toStrictEqual([
			sql,
			params,
		]);
		expect(await joined.all()).toStrictEqual(expected);
		const streamed = [];
		const onStart = vi.fn();
		for await (const row of joined.stream({ chunkSize: 1, onStart }))
			streamed.push(row);
		expect(streamed).toStrictEqual(expected);
		expect(onStart).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ sql, params }),
		);
	}
	await expect(
		pgJoin.stream({ signal: AbortSignal.abort() }).next(),
	).rejects.toThrow('stream() does not support signal');
});

it.each([
	{
		spelling: 'compact',
		declarations: [
			'timestamp(6) with time zone',
			'time(6) without time zone',
			'numeric(6,-2)',
		],
		postgresSql:
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS timestamp(6) with time zone[])) AS instant, pg_catalog.unnest(CAST($2 AS time(6) without time zone[])) AS clock, pg_catalog.unnest(CAST($3 AS numeric(6,-2)[])) AS amount) AS batch',
	},
	{
		spelling: 'spaced time-zone suffixes',
		declarations: [
			'timestamp(6) with  time zone',
			'time(6) without time  zone',
			'numeric(6,-2)',
		],
		postgresSql:
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS timestamp(6) with  time zone[])) AS instant, pg_catalog.unnest(CAST($2 AS time(6) without time  zone[])) AS clock, pg_catalog.unnest(CAST($3 AS numeric(6,-2)[])) AS amount) AS batch',
	},
	{
		spelling: 'spaced modifiers',
		declarations: [
			'timestamp( 6 ) with time zone',
			'time(6) without time zone',
			'numeric(6, -2)',
		],
		postgresSql:
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS timestamp( 6 ) with time zone[])) AS instant, pg_catalog.unnest(CAST($2 AS time(6) without time zone[])) AS clock, pg_catalog.unnest(CAST($3 AS numeric(6, -2)[])) AS amount) AS batch',
	},
] as const)(
	'matches $spelling precision-qualified temporal and decimal batch declarations',
	async ({ declarations, postgresSql }) => {
		const client = await (await getTestPool()).connect();
		onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		const definition = schema({ employees: { id: 'integer' } });
		const pg = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, { borrowedClient: true }),
		});
		const lite = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const source = batchValues(
			[['2026-01-02T10:00:00Z'], ['04:05:06.123456'], ['1250']],
			['instant', 'clock', 'amount'],
			declarations,
		);
		const postgres = pg.from(source);
		const sqlite = lite.from(source);
		expect([postgres.dump().sql, postgres.dump().params]).toStrictEqual([
			postgresSql,
			[['2026-01-02T10:00:00Z'], ['04:05:06.123456'], ['1250']],
		]);
		expect([sqlite.dump().sql, sqlite.dump().params]).toStrictEqual([
			'SELECT "batch".* FROM (SELECT "__dbsp_batch_rows"."value" ->> 0 AS "instant", "__dbsp_batch_rows"."value" ->> 1 AS "clock", "__dbsp_batch_rows"."value" ->> 2 AS "amount" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "batch"',
			['[["2026-01-02T10:00:00.000000Z","04:05:06.123456","1300"]]'],
		]);
		const expected = [
			{
				instant: new Date('2026-01-02T10:00:00Z'),
				clock: '04:05:06.123456',
				amount: '1300',
			},
		];
		expect(await postgres.all()).toStrictEqual(expected);
		expect(await sqlite.all()).toStrictEqual(expected);
	},
);

it('matches exact assignments from a named read to a different target type', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema({
		incoming: {
			amount: 'integer',
			units: { type: 'integer', dbType: 'smallint' },
			hired: 'date',
			document: { type: 'json', dbType: 'json' },
		},
		archive: {
			amount: { type: 'number', dbType: 'double precision' },
			units: { type: 'number', dbType: 'double precision' },
			hired: { type: 'datetime', dbType: 'timestamp without time zone' },
			document: { type: 'json', dbType: 'jsonb' },
		},
		wide_input: { amount: 'bigint' },
		wide_output: { amount: { type: 'number', dbType: 'double precision' } },
	});
	await client.query(`CREATE TEMP TABLE incoming (amount INTEGER, units SMALLINT, hired DATE, document JSON);
		CREATE TEMP TABLE archive (amount DOUBLE PRECISION, units DOUBLE PRECISION, hired TIMESTAMP WITHOUT TIME ZONE, document JSONB);
		INSERT INTO incoming (amount, units, hired, document) VALUES (25, 3, '2026-01-02', '{"label":"Ada"}');`);
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	database.exec(
		`INSERT INTO incoming (amount, units, hired, document) VALUES (25, 3, '2026-01-02', '{"label":"Ada"}');`,
	);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
	const lite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const columns = ['amount', 'units', 'hired', 'document'] as const;
	const expected = [
		{
			amount: 25,
			units: 3,
			hired: new Date(2026, 0, 2),
			document: { label: 'Ada' },
		},
	];
	for (const orm of [pg, lite]) {
		const moved = orm
			.withCte('picked')
			.as(orm.select('incoming').columns(columns))
			.query((db) =>
				db.insert('archive').from('picked', { columns }).returning(columns),
			);
		expect(await moved.execute()).toStrictEqual(expected);
		expect(await orm.select('archive').all()).toStrictEqual(expected);
	}
	const jsonOnly = '{"label":"\\u0000"}';
	await client.query('UPDATE incoming SET document = $1::json', [jsonOnly]);
	database.prepare('UPDATE incoming SET document = ?').run(jsonOnly);
	for (const [orm, failure] of [
		[pg, /unsupported Unicode escape sequence/],
		[lite, /expected a valid .*JSONB document/],
	] as const) {
		const moved = orm
			.withCte('picked')
			.as(orm.select('incoming').columns(columns))
			.query((db) => db.insert('archive').from('picked', { columns }));
		await expect(moved.execute()).rejects.toThrow(failure);
		expect(await orm.select('archive').all()).toStrictEqual(expected);
	}
	database.exec('INSERT INTO wide_input VALUES (9007199254740993)');
	const wide = lite
		.withCte('picked')
		.as(lite.select('wide_input').columns(['amount']))
		.query((db) =>
			db.insert('wide_output').from('picked', { columns: ['amount'] }),
		);
	expect(() => wide.dump()).toThrow('Column "amount" expects double precision');
});

it('matches typed batch writes, source predicates and retained rows on PostgreSQL and SQLite', async () => {
	const fields = {
		id: { type: 'integer', primaryKey: true },
		label: 'text',
		score: { type: 'integer', default: 0 },
	} as const;
	const definition = schema({
		employees: fields,
		archive: fields,
		quotes: {
			id: fields.id,
			amount: { type: 'decimal', dbType: 'numeric(5,2)', nullable: true },
			fee: { type: 'decimal', dbType: 'numeric(5,2)' },
			flexible: 'decimal',
			label: 'text',
		},
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE employees (id INT PRIMARY KEY, label TEXT NOT NULL, score INT NOT NULL DEFAULT 0);
		CREATE TEMP TABLE archive (id INT PRIMARY KEY, label TEXT NOT NULL UNIQUE, score INT NOT NULL DEFAULT 0);
		CREATE TEMP TABLE quotes (id INT PRIMARY KEY, amount numeric(5,2), fee numeric(5,2), flexible numeric, label TEXT);
		INSERT INTO quotes VALUES (1,'1.00','0.00','1','Original'), (2,'2.00','0.00','2','Original');
		INSERT INTO employees VALUES (1,'Seed',1), (2,'Second',2);`);
	database.exec(`CREATE TABLE employees (id INT PRIMARY KEY, label TEXT NOT NULL, score INT NOT NULL DEFAULT 0);
		CREATE TABLE archive (id INT PRIMARY KEY, label TEXT NOT NULL UNIQUE ON CONFLICT FAIL, score INT NOT NULL DEFAULT 0);
		CREATE TABLE quotes (id INT PRIMARY KEY, amount decimal_text(5,2), fee decimal_text(5,2), flexible decimal_text, label TEXT);
		INSERT INTO quotes VALUES (1,'1.00','0.00','1','Original'), (2,'2.00','0.00','2','Original');
		INSERT INTO employees VALUES (1,'Seed',1), (2,'Second',2);`);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
	const lite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	for (const orm of [pg, lite]) {
		const update = orm
			.update('quotes')
			.batchSet('amount', [
				{ amount: '1.004', fee: '2.005', label: 'Unexpected' },
				{ amount: '2.000', fee: '1.005', label: 'Updated' },
			])
			.returning(['id', 'amount', 'fee', 'label']);
		const dump = update.dump();
		expect([dump.sql, dump.params]).toStrictEqual(
			orm === pg
				? [
						'UPDATE quotes SET fee = t.fee,label = t.label FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.numeric[])) AS amount, pg_catalog.unnest(CAST($2 AS pg_catalog.numeric[])) AS fee, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS label) AS t WHERE quotes.amount OPERATOR(pg_catalog.=) t.amount RETURNING quotes.id AS id, quotes.amount AS amount, quotes.fee AS fee, quotes.label AS label',
						[
							['1.004', '2.000'],
							['2.005', '1.005'],
							['Unexpected', 'Updated'],
						],
					]
				: [
						'UPDATE "main"."quotes" SET "fee" = "t"."fee","label" = "t"."label" FROM (SELECT "__dbsp_batch_rows"."value" ->> 0 AS "amount", "__dbsp_batch_rows"."value" ->> 1 AS "fee", "__dbsp_batch_rows"."value" ->> 2 AS "label" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "t" WHERE "quotes"."amount" = "t"."amount" RETURNING "quotes"."id" AS "id", "quotes"."amount" AS "amount", "quotes"."fee" AS "fee", "quotes"."label" AS "label"',
						['[["1.004","2.01","Unexpected"],["2.00","1.01","Updated"]]'],
					],
		);
		expect(await update.execute()).toStrictEqual([
			{ id: 2, amount: '2.00', fee: '1.01', label: 'Updated' },
		]);
		expect(await orm.select('quotes').orderBy('id').all()).toStrictEqual([
			{ id: 1, amount: '1.00', fee: '0.00', flexible: '1', label: 'Original' },
			{ id: 2, amount: '2.00', fee: '1.01', flexible: '2', label: 'Updated' },
		]);
		await orm
			.insert('quotes')
			.values({
				id: 3,
				amount: null,
				fee: '0.00',
				flexible: '0',
				label: 'None',
			})
			.execute();
		const missing = orm
			.update('quotes')
			.set({ label: 'Unexpected' })
			.where(eq('amount', param('1.004')))
			.returning(['id']);
		const missingDump = missing.dump();
		expect([missingDump.sql, missingDump.params]).toStrictEqual(
			orm === pg
				? [
						'UPDATE quotes SET label = $1 WHERE quotes.amount = $2 RETURNING quotes.id AS id',
						['Unexpected', '1.004'],
					]
				: [
						'UPDATE "main"."quotes" SET "label" = $1 WHERE "quotes"."amount" = $2 RETURNING "quotes"."id" AS "id"',
						['Unexpected', '1.004'],
					],
		);
		expect(await missing.execute()).toStrictEqual([]);
		const matched = orm
			.update('quotes')
			.set({ fee: '1.005' })
			.where(eq('amount', '1.000'))
			.returning(['id', 'fee']);
		const matchedDump = matched.dump();
		expect([matchedDump.sql, matchedDump.params]).toStrictEqual(
			orm === pg
				? [
						'UPDATE quotes SET fee = $1 WHERE quotes.amount = $2 RETURNING quotes.id AS id, quotes.fee AS fee',
						['1.005', '1.000'],
					]
				: [
						'UPDATE "main"."quotes" SET "fee" = $1 WHERE "quotes"."amount" = $2 RETURNING "quotes"."id" AS "id", "quotes"."fee" AS "fee"',
						['1.01', '1.00'],
					],
		);
		expect(await matched.execute()).toStrictEqual([{ id: 1, fee: '1.01' }]);
		const amountIsBoundNull = eq('amount', param(null));
		for (const condition of [amountIsBoundNull, not(amountIsBoundNull)]) {
			expect(
				await orm.delete('quotes').where(condition).returning(['id']).execute(),
			).toStrictEqual([]);
		}
		const removed = orm
			.delete('quotes')
			.where(isNull('amount'))
			.returning(['id']);
		expect(await removed.execute()).toStrictEqual([{ id: 3 }]);
		const member = orm
			.delete('quotes')
			.where(inArray('amount', ['2.000', '1.004']))
			.returning(['id']);
		const memberDump = member.dump();
		expect([memberDump.sql, memberDump.params]).toStrictEqual(
			orm === pg
				? [
						'DELETE FROM quotes WHERE quotes.amount = ANY ($1) RETURNING quotes.id AS id',
						[['2.000', '1.004']],
					]
				: [
						'DELETE FROM "main"."quotes" WHERE "quotes"."amount" IN (SELECT "value" FROM "temp"."json_each"($1)) RETURNING "quotes"."id" AS "id"',
						['["2.00","1.004"]'],
					],
		);
		expect(await member.execute()).toStrictEqual([{ id: 2 }]);
		expect(
			await orm.select('quotes').columns(['id', 'label']).orderBy('id').all(),
		).toStrictEqual([{ id: 1, label: 'Original' }]);
	}
	const prepareDecimal = vi.spyOn(database, 'prepare');
	try {
		await expect(
			lite
				.update('quotes')
				.batchSet('flexible', [{ flexible: '2.0', label: 'Unscaled' }])
				.execute(),
		).rejects.toThrow('Column "flexible" needs portable match equality');
		expect(prepareDecimal).not.toHaveBeenCalled();
	} finally {
		prepareDecimal.mockRestore();
	}
	const batch = (ids: number[], labels: string[]) =>
		batchValues([ids, labels], ['id', 'label'], ['int4', 'text'], {
			alias: 'incoming',
		});
	const names = ['id', 'label'] as const;
	const batchQuery = (orm: typeof pg) =>
		orm
			.insert('employees')
			.from(batch([3, 4], ['Third', 'Fourth']))
			.where(gt('id', 3))
			.returning(names);
	const updateQuery = (orm: typeof pg) =>
		orm
			.update('employees')
			.batchSet('id', [
				{ id: 1, label: 'Fresh' },
				{ id: 2, label: 'Next' },
			])
			.set({ score: 7 })
			.where(eq('id', 1))
			.returning(['id', 'label', 'score']);
	const named = (orm: typeof pg) =>
		orm
			.withCte('picked')
			.as(orm.select('employees').columns(names).where(gt('id', 2)));
	const namedInsert = (orm: typeof pg) =>
		named(orm).query((db) =>
			db.insert('archive').from('picked', { columns: names }).returning(names),
		);
	const namedUpsert = (orm: typeof pg) =>
		named(orm).query((db) =>
			db
				.upsert('archive')
				.from('picked', { columns: names })
				.onConflict(['id'])
				.doUpdate({ score: 9 })
				.returning(['id', 'score']),
		);
	const ordered = (rows: { id: number }[]) => rows.sort((a, b) => a.id - b.id);
	const sourceRange =
		'(SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "label" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "incoming"';
	const picked =
		'WITH "picked" AS (SELECT "employees"."id", "employees"."label" FROM "main"."employees" WHERE "employees"."id" > $1) SELECT "picked"."id", "picked"."label" FROM "picked"';
	const guarded =
		'WHERE (SELECT "dbsp_unique_batch_keys"(COALESCE((SELECT "count"(*) FROM "__dbsp_proposals" WHERE "__dbsp_proposals"."id" COLLATE "BINARY" IS NOT NULL GROUP BY "__dbsp_proposals"."id" COLLATE "BINARY" HAVING "count"(*) > 1 LIMIT 1), 1), \'id\')) ORDER BY "__dbsp_proposals"."__dbsp_source_position"';
	const steps = [
		{
			build: batchQuery,
			pg: [
				'INSERT INTO employees (id, label) SELECT incoming.id, incoming.label FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label) AS incoming WHERE incoming.id > $3 RETURNING employees.id AS id, employees.label AS label',
				[[3, 4], ['Third', 'Fourth'], 3],
			],
			lite: [
				`INSERT INTO "main"."employees" ("id", "label") SELECT "incoming"."id", "incoming"."label" FROM ${sourceRange} WHERE "incoming"."id" > $2 RETURNING "employees"."id" AS "id", "employees"."label" AS "label"`,
				['[["3","Third"],["4","Fourth"]]', 3n],
			],
			rows: [{ id: 4, label: 'Fourth' }],
		},
		{
			build: updateQuery,
			pg: [
				'UPDATE employees SET label = t.label,score = $4 FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS label) AS t WHERE employees.id OPERATOR(pg_catalog.=) t.id AND employees.id = $1 RETURNING employees.id AS id, employees.label AS label, employees.score AS score',
				[1, [1, 2], ['Fresh', 'Next'], 7],
			],
			lite: [
				'UPDATE "main"."employees" SET "label" = "t"."label","score" = $3 FROM (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "label" FROM "temp"."json_each"($2) AS "__dbsp_batch_rows") AS "t" WHERE "employees"."id" = "t"."id" AND "employees"."id" = $1 RETURNING "employees"."id" AS "id", "employees"."label" AS "label", "employees"."score" AS "score"',
				[1n, '[["1","Fresh"],["2","Next"]]', 7n],
			],
			rows: [{ id: 1, label: 'Fresh', score: 7 }],
		},
		{
			build: namedInsert,
			pg: [
				'INSERT INTO archive (id, label) WITH picked AS (SELECT employees.id, employees.label FROM employees WHERE employees.id > $1) SELECT picked.id, picked.label FROM picked RETURNING archive.id AS id, archive.label AS label',
				[2],
			],
			lite: [
				`INSERT INTO "main"."archive" ("id", "label") ${picked} RETURNING "archive"."id" AS "id", "archive"."label" AS "label"`,
				[2n],
			],
			rows: [{ id: 4, label: 'Fourth' }],
		},
		{
			build: namedUpsert,
			pg: [
				'INSERT INTO archive (id, label) WITH picked AS (SELECT employees.id, employees.label FROM employees WHERE employees.id > $1) SELECT picked.id, picked.label FROM picked ON CONFLICT (id) DO UPDATE SET score = $2 RETURNING archive.id AS id, archive.score AS score',
				[2, 9],
			],
			lite: [
				`INSERT INTO "main"."archive" ("id", "label") WITH "__dbsp_proposals" AS MATERIALIZED (SELECT "__dbsp_input"."id" AS "id", "__dbsp_input"."label" AS "label", "row_number"() OVER () AS "__dbsp_source_position" FROM (${picked}) AS "__dbsp_input") SELECT "__dbsp_proposals"."id", "__dbsp_proposals"."label" FROM "__dbsp_proposals" ${guarded} ON CONFLICT ("id") DO UPDATE SET "score" = $2 RETURNING "archive"."id" AS "id", "archive"."score" AS "score"`,
				[2n, 9n],
			],
			rows: [{ id: 4, score: 9 }],
		},
	];
	for (const step of steps) {
		for (const [orm, expected] of [
			[pg, step.pg],
			[lite, step.lite],
		] as const) {
			const query = step.build(orm);
			const { sql, params } = query.dump();
			expect([sql, params]).toStrictEqual(expected);
			expect(ordered(await query.execute())).toStrictEqual(step.rows);
		}
	}
	for (const [orm, failure] of [
		[pg, /duplicate key value violates unique constraint/],
		[lite, /UNIQUE constraint failed/],
	] as const) {
		await expect(
			orm
				.insert('archive')
				.from(batch([6, 7], ['Free', 'Fourth']))
				.execute(),
		).rejects.toThrow(failure);
		expect(await orm.select('archive').orderBy('id').all()).toStrictEqual([
			{ id: 4, label: 'Fourth', score: 9 },
		]);
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, label: 'Fresh', score: 7 },
			{ id: 2, label: 'Second', score: 2 },
			{ id: 4, label: 'Fourth', score: 0 },
		]);
	}
	const orderedSetup = `INSERT INTO archive VALUES (2, 'old', 0);
		UPDATE employees SET label = CASE WHEN id = 2 THEN 'new' ELSE 'old' END WHERE id < 3;`;
	await client.query(orderedSetup);
	database.exec(orderedSetup);
	for (const [orm, filteredSql, filteredParams] of [
		[
			pg,
			'INSERT INTO employees (id, label) SELECT incoming.id, incoming.label FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label) AS incoming WHERE incoming.label = $3 ON CONFLICT (id) DO UPDATE SET score = $4 WHERE employees.score = $5 RETURNING employees.id AS id, employees.label AS label, employees.score AS score',
			[[2, 2], ['Filter me', 'Accepted'], 'Accepted', 9, 2],
		],
		[
			lite,
			`INSERT INTO "main"."employees" ("id", "label") WITH "__dbsp_proposals" AS MATERIALIZED (SELECT "__dbsp_input"."id" AS "id", "__dbsp_input"."label" AS "label", "row_number"() OVER () AS "__dbsp_source_position" FROM (SELECT "incoming"."id", "incoming"."label" FROM ${sourceRange} WHERE "incoming"."label" = $2) AS "__dbsp_input") SELECT "__dbsp_proposals"."id", "__dbsp_proposals"."label" FROM "__dbsp_proposals" ${guarded} ON CONFLICT ("id") DO UPDATE SET "score" = $3 WHERE "employees"."score" = $4 RETURNING "employees"."id" AS "id", "employees"."label" AS "label", "employees"."score" AS "score"`,
			['[["2","Filter me"],["2","Accepted"]]', 'Accepted', 9n, 2n],
		],
	] as const) {
		const source = orm
			.withCte('picked')
			.as(
				orm
					.select('employees')
					.columns(names)
					.where(lt('id', 3))
					.orderBy('id', 'desc'),
			);
		const upsert = source.query((db) =>
			db
				.upsert('archive')
				.from('picked', { columns: names })
				.onConflict(['id'])
				.doUpdate()
				.returning(names),
		);
		expect(ordered(await upsert.execute())).toStrictEqual([
			{ id: 1, label: 'old' },
			{ id: 2, label: 'new' },
		]);
		expect(await orm.select('archive').orderBy('id').all()).toStrictEqual([
			{ id: 1, label: 'old', score: 0 },
			{ id: 2, label: 'new', score: 0 },
			{ id: 4, label: 'Fourth', score: 9 },
		]);
		const duplicate = batch([2, 2], ['Filter me', 'Accepted']);
		const filtered = orm
			.upsert('employees')
			.from(duplicate)
			.where(eq('label', 'Accepted'))
			.onConflict(['id'])
			.doUpdate({ score: 9 }, eq('score', 2))
			.returning(['id', 'label', 'score']);
		const filteredDump = filtered.dump();
		expect([filteredDump.sql, filteredDump.params]).toStrictEqual([
			filteredSql,
			filteredParams,
		]);
		expect(await filtered.execute()).toStrictEqual([
			{ id: 2, label: 'new', score: 9 },
		]);
	}
});

it('executes typed writes and membership above the SQLite host parameter limit', async () => {
	const definition = schema({
		employees: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(
		'CREATE TEMP TABLE employees (id INT PRIMARY KEY, score INT NOT NULL CHECK (score >= 0))',
	);
	database.exec(
		'CREATE TABLE employees (id INT PRIMARY KEY, score INT NOT NULL CHECK (score >= 0))',
	);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
	const lite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const ids = Array.from({ length: 33_766 }, (_, index) => index + 1);
	const source = batchValues(
		[ids, ids.map(() => 0)],
		['id', 'score'],
		['integer', 'integer'],
	);
	const updates = ids.map((id) => ({ id, score: id === 16_001 ? -1 : 7 }));
	const valid = ids.map((id) => ({ id, score: 7 }));
	for (const [orm, sourceParams] of [
		[pg, 2],
		[lite, 1],
	] as const) {
		const insert = orm.insert('employees').from(source);
		expect(insert.dump().params).toHaveLength(sourceParams);
		expect(await insert.affectedRows()).toBe(33_766);
		const sums = () =>
			orm
				.select('employees')
				.groupBy(['score'])
				.columns(['score', count().as('total')])
				.orderBy('score')
				.all();
		const rejected = orm.update('employees').batchSet('id', updates);
		expect(rejected.dump().params).toHaveLength(sourceParams);
		await expect(rejected.execute()).rejects.toThrow(/check constraint/i);
		expect(await sums()).toStrictEqual([{ score: 0, total: 33_766n }]);
		expect(
			await orm.update('employees').batchSet('id', valid).affectedRows(),
		).toBe(33_766);
		expect(await sums()).toStrictEqual([{ score: 7, total: 33_766n }]);
		const update = orm
			.update('employees')
			.set({ score: 4 })
			.where(any('id', ids));
		expect(update.dump().params).toHaveLength(2);
		expect(await update.affectedRows()).toBe(33_766);
		const remove = orm.delete('employees').where(
			any(
				'id',
				Array.from({ length: 33_766 }, (_, index) => index + 2),
			),
		);
		expect(remove.dump().params).toHaveLength(1);
		expect(await remove.affectedRows()).toBe(33_765);
		expect(await orm.select('employees').all()).toStrictEqual([
			{ id: 1, score: 4 },
		]);
		const withNull = orm
			.delete('employees')
			.where(not(inArray('id', [2, null])));
		expect(await withNull.affectedRows()).toBe(0);
		expect(
			await orm
				.delete('employees')
				.where(not(inArray('id', [2])))
				.affectedRows(),
		).toBe(1);
		expect(await orm.select('employees').all()).toStrictEqual([]);
	}
}, 25_000);

it('computes chained JSONB text in reads and write filters on both engines', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `CREATE TABLE accounts(id INTEGER PRIMARY KEY, status TEXT NOT NULL);
		CREATE TABLE documents(id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts, payload JSONB);
		INSERT INTO accounts VALUES (1,'old'),(2,'old'),(3,'old'),(4,'old');
		INSERT INTO documents VALUES
			(11,1,'{"child":{"label":"Nested","n":900719925474099300001.0010},"items":[{"label":"Nested"}],"words":["FIRST","NESTED"]}'),
			(22,2,'{"child":{"label":null},"items":[]}'),
			(33,3,NULL),(44,4,'{"child":{"label":"Other"},"items":[{"label":"Other"}]}');`;
	await client.query(setup.replaceAll('CREATE TABLE', 'CREATE TEMP TABLE'));
	database.exec(setup.replace('payload JSONB', 'payload jsonb_text'));
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		accounts: { id, status: 'text' },
		documents: {
			id,
			account_id: ref('accounts'),
			payload: { type: 'jsonb', nullable: true },
		},
	});
	const payload = exprRef('payload');
	const child = op('->', payload, param('child'));
	const label = op('->>', child, param('label'));
	const matches = fn('lower', label).eq(param('nested'));
	const correlated = existsSubquery(
		subquery('documents').where(and(eq('account_id', outerRef('id')), matches)),
	);
	for (const [postgres, adapter] of [
		[
			true,
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		[false, createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const docs = orm.select('documents').columns(['id']).orderBy('id');
		const accounts = orm.select('accounts').columns(['id']).orderBy('id');
		const documentsSql = postgres ? 'pg_temp.documents' : '"main"."documents"';
		const documentId = postgres ? 'documents.id' : '"documents"."id"';
		const order = postgres ? 'ASC' : 'ASC NULLS LAST';
		const orderedDocuments = `FROM ${documentsSql} ORDER BY ${documentId} ${order}`;
		const lowerSql = postgres
			? 'lower((payload -> $1) ->> $2)'
			: '"lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("payload", $1), $2))';
		const upperSql = postgres
			? 'upper((payload -> $1) ->> $2)'
			: '"upper"("dbsp_jsonb_text"("dbsp_jsonb_extract"("payload", $1), $2))';
		const valueAlias = postgres ? 'value' : '"value"';
		const projectedDocument = `SELECT ${documentId}, ${lowerSql} AS ${valueAlias} FROM ${documentsSql} WHERE ${documentId} = $3 ORDER BY ${documentId} ${order}`;
		const arrayLabel = op(
			'->>',
			op('->', op('->', payload, literal('items')), literal(0)),
			literal('label'),
		);
		const arrayTerminal = op(
			'->>',
			op('->', payload, literal('words')),
			literal(-1),
		);
		const selectDocs = `SELECT ${documentId} FROM ${documentsSql}`;
		const whereMatches = postgres
			? 'lower((documents.payload -> $1) ->> $2) = $3'
			: '"lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("documents"."payload", $1), $2)) = $3';
		for (const [query, sql, params, expected] of [
			[
				docs.columns(['id', fn('lower', label).as('value')]),
				`SELECT ${documentId}, ${lowerSql} AS ${valueAlias} ${orderedDocuments}`,
				['child', 'label'],
				[
					{ id: 11, value: 'nested' },
					{ id: 22, value: null },
					{ id: 33, value: null },
					{ id: 44, value: 'other' },
				],
			],
			[
				docs.columns(['id', fn('upper', label).as('value')]),
				`SELECT ${documentId}, ${upperSql} AS ${valueAlias} ${orderedDocuments}`,
				['child', 'label'],
				[
					{ id: 11, value: 'NESTED' },
					{ id: 22, value: null },
					{ id: 33, value: null },
					{ id: 44, value: 'OTHER' },
				],
			],
			[
				docs
					.where(eq('id', 11))
					.columns([
						'id',
						fn('lower', op('->>', child, param('absent'))).as('value'),
					]),
				projectedDocument,
				['child', 'absent', postgres ? 11 : 11n],
				[{ id: 11, value: null }],
			],
			[
				docs
					.where(eq('id', 11))
					.columns([
						'id',
						fn('lower', op('->>', child, param(null))).as('value'),
					]),
				projectedDocument,
				['child', null, postgres ? 11 : 11n],
				[{ id: 11, value: null }],
			],
			[
				docs.where(matches),
				`${selectDocs} WHERE ${whereMatches} ORDER BY ${documentId} ${order}`,
				['child', 'label', 'nested'],
				[{ id: 11 }],
			],
			[
				docs.where(fn('lower', arrayLabel).eq(param('nested'))),
				`${selectDocs} WHERE ${postgres ? "lower(((documents.payload -> 'items') -> 0) ->> 'label')" : `"lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("dbsp_jsonb_extract"("documents"."payload", 'items'), 0), 'label'))`} = $1 ORDER BY ${documentId} ${order}`,
				['nested'],
				[{ id: 11 }],
			],
			[
				docs.where(fn('lower', arrayTerminal).eq(param('nested'))),
				`${selectDocs} WHERE ${postgres ? "lower((documents.payload -> 'words') ->> -1)" : `"lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("documents"."payload", 'words'), -1))`} = $1 ORDER BY ${documentId} ${order}`,
				['nested'],
				[{ id: 11 }],
			],
			[
				docs.where(
					fn('lower', op('->>', child, literal('n'))).eq(
						param('900719925474099300001.0010'),
					),
				),
				`${selectDocs} WHERE ${postgres ? "lower((documents.payload -> $1) ->> 'n')" : `"lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("documents"."payload", $1), 'n'))`} = $2 ORDER BY ${documentId} ${order}`,
				['child', '900719925474099300001.0010'],
				[{ id: 11 }],
			],
			[
				accounts.where(correlated),
				postgres
					? 'SELECT accounts.id FROM pg_temp.accounts WHERE EXISTS (SELECT 1 FROM pg_temp.documents AS documents_sq WHERE documents_sq.account_id = accounts.id AND lower((documents_sq.payload -> $1) ->> $2) = $3) ORDER BY accounts.id ASC'
					: 'SELECT "accounts"."id" FROM "main"."accounts" WHERE EXISTS (SELECT 1 FROM "main"."documents" AS "documents_sq" WHERE "documents_sq"."account_id" = "accounts"."id" AND "lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("documents_sq"."payload", $1), $2)) = $3) ORDER BY "accounts"."id" ASC NULLS LAST',
				['child', 'label', 'nested'],
				[{ id: 1 }],
			],
			[
				orm
					.select('accounts')
					.join('accounts', {
						as: 'owner',
						on: eq('accounts.id', exprRef('owner.id')),
					})
					.columns([exprRef('accounts.id').as('id')])
					.where(correlated)
					.orderBy('accounts.id'),
				postgres
					? 'SELECT accounts.id AS id FROM pg_temp.accounts JOIN pg_temp.accounts AS owner ON accounts.id = owner.id WHERE EXISTS (SELECT 1 FROM pg_temp.documents AS documents_sq WHERE documents_sq.account_id = accounts.id AND lower((documents_sq.payload -> $1) ->> $2) = $3) ORDER BY accounts.id ASC'
					: 'SELECT "accounts"."id" AS "id" FROM "main"."accounts" JOIN "main"."accounts" AS "owner" ON "accounts"."id" = "owner"."id" WHERE EXISTS (SELECT 1 FROM "main"."documents" AS "documents_sq" WHERE "documents_sq"."account_id" = "accounts"."id" AND "lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("documents_sq"."payload", $1), $2)) = $3) ORDER BY "accounts"."id" ASC NULLS LAST',
				['child', 'label', 'nested'],
				[{ id: 1 }],
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
			expect(await query.all()).toStrictEqual(expected);
		}
		const changed = orm
			.update('accounts')
			.set({ status: 'changed' })
			.where(correlated)
			.returning(['id']);
		const updateDump = changed.dump();
		expect([updateDump.sql, updateDump.params]).toStrictEqual([
			postgres
				? 'UPDATE pg_temp.accounts SET status = $1 WHERE EXISTS (SELECT 1 FROM pg_temp.documents AS documents_sq WHERE documents_sq.account_id = accounts.id AND lower((documents_sq.payload -> $2) ->> $3) = $4) RETURNING accounts.id AS id'
				: 'UPDATE "main"."accounts" SET "status" = $1 WHERE EXISTS (SELECT 1 FROM "main"."documents" AS "documents_sq" WHERE "documents_sq"."account_id" = "accounts"."id" AND "lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("documents_sq"."payload", $2), $3)) = $4) RETURNING "accounts"."id" AS "id"',
			['changed', 'child', 'label', 'nested'],
		]);
		expect(await changed.execute()).toStrictEqual([{ id: 1 }]);
		expect(await accounts.columns(['id', 'status']).all()).toStrictEqual([
			{ id: 1, status: 'changed' },
			{ id: 2, status: 'old' },
			{ id: 3, status: 'old' },
			{ id: 4, status: 'old' },
		]);
		const deletion = orm.delete('documents').where(matches).returning(['id']);
		const deleteDump = deletion.dump();
		expect([deleteDump.sql, deleteDump.params]).toStrictEqual([
			`DELETE FROM ${documentsSql} WHERE ${whereMatches} RETURNING ${documentId} AS ${postgres ? 'id' : '"id"'}`,
			['child', 'label', 'nested'],
		]);
		expect(await deletion.execute()).toStrictEqual([{ id: 11 }]);
		expect(await docs.all()).toStrictEqual([
			{ id: 22 },
			{ id: 33 },
			{ id: 44 },
		]);
	}
});

it('preserves typed JSONB and list predicates across both engines', async (test) => {
	const definition = schema({
		document_archive: { id: 'integer', document: 'jsonb' },
		plain_archive: {
			id: 'integer',
			document: { type: 'json', dbType: 'json' },
		},
		documents: {
			id: { type: 'integer', primaryKey: true },
			document: { type: 'jsonb', nullable: true },
			raw: { type: 'json', dbType: 'json', nullable: true },
			items: { type: 'text', dbType: 'text[]', nullable: true },
			desired: { type: 'text', dbType: 'text[]', nullable: true },
			counts: { type: 'bigint', dbType: 'bigint[]', nullable: true },
			numbers: { type: 'integer', dbType: 'integer[]', nullable: true },
			small: { type: 'integer', dbType: 'smallint[]', nullable: true },
			uuids: { type: 'uuid', dbType: 'uuid[]', nullable: true },
			key: { type: 'text', nullable: true },
			active: 'boolean',
			amount: { type: 'decimal', dbType: 'numeric(30,4)' },
			candidate: { type: 'jsonb', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE document_archive (id integer, document jsonb);
	CREATE TEMP TABLE plain_archive (id integer, document json);
	CREATE TEMP TABLE documents (
		id integer PRIMARY KEY, document jsonb, raw json, items text[], desired text[],
		counts bigint[], numbers integer[], small smallint[], uuids uuid[],
		key text, active boolean, amount numeric(30,4), candidate jsonb
	)`);
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	const storedUuid = 'a0a0a0a0-0000-0000-0000-000000000001';
	const otherUuid = 'a0a0a0a0-0000-0000-0000-000000000002';
	const primary = [
		[
			1,
			'{"a.b":"inside","n":900719925474099300001.0010}',
			['A', 'A', null],
			['A'],
			[9007199254740993n, null],
			[2147483647],
			[32767],
			[storedUuid],
			'same',
			true,
			'2.0000',
		],
		[
			2,
			'["a.b",2]',
			['a', 'A ', null],
			['A'],
			[9007199254740992n],
			[-2147483648],
			[-32768],
			[otherUuid],
			'same',
			false,
			'10.0000',
		],
		[
			3,
			'"a.b"',
			[],
			[],
			null,
			[],
			[],
			[],
			'other',
			true,
			'900719925474099300001.0010',
		],
		[4, null, null, null, null, null, null, null, null, true, '9.0000'],
		[
			5,
			'{"child":{"a.b":2}}',
			['A'],
			[],
			null,
			null,
			null,
			null,
			'nested',
			false,
			'11.0000',
		],
		[
			6,
			'{"n":900719925474099300001.001,"a.b":"inside"}',
			['a', 'A'],
			['A'],
			null,
			null,
			null,
			null,
			'last',
			true,
			'7.0000',
		],
	] as const;
	const controls = [
		[7, '{"a.b":"inside","n":900719925474099300002.001}'],
		[8, '{"a.b":"lost","n":900719925474099300001.001,"a.b":"inside"}'],
		[9, '[2,"a.b"]'],
		[10, '[1,1]'],
		[11, '[1]'],
		[12, '"1"'],
		[13, '1'],
		[14, 'null'],
		[15, '{"escaped\\"key":"value","":true}'],
	] as const;
	const seed = database.prepare(
		'INSERT INTO documents (id, document, raw, items, desired, counts, numbers, small, uuids, key, active, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
	);
	const pgSeed =
		'INSERT INTO documents (id, document, raw, items, desired, counts, numbers, small, uuids, key, active, amount) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)';
	const stored = (list: readonly unknown[] | null) =>
		list === null ? null : JSON.stringify(list);
	for (const [
		id,
		doc,
		items,
		desired,
		counts,
		numbers,
		small,
		uuids,
		key,
		active,
		amount,
	] of primary) {
		await client.query(pgSeed, [
			id,
			doc,
			doc,
			items,
			desired,
			counts,
			numbers,
			small,
			uuids,
			key,
			active,
			amount,
		]);
		seed.run(
			id,
			doc,
			doc,
			stored(items),
			stored(desired),
			stored(
				counts?.map((value) => (value === null ? null : String(value))) ?? null,
			),
			stored(numbers),
			stored(small),
			stored(uuids),
			key,
			Number(active),
			amount,
		);
	}
	for (const [id, doc] of controls) {
		const desired = id === 7 ? ['a.b'] : null;
		const key = id === 15 ? 'escaped"key' : 'control';
		await client.query(pgSeed, [
			id,
			doc,
			doc,
			null,
			desired,
			null,
			null,
			null,
			null,
			key,
			false,
			'0.0000',
		]);
		seed.run(
			id,
			doc,
			doc,
			null,
			stored(desired),
			null,
			null,
			null,
			null,
			key,
			0,
			'0.0000',
		);
	}
	for (const [id, value] of [
		[7, '{"a.b":"inside","n":900719925474099300002.001,"extra":true}'],
		[10, '[1.0,1.00]'],
		[11, '[1,1]'],
	] as const) {
		await client.query('UPDATE documents SET candidate = $1 WHERE id = $2', [
			value,
			id,
		]);
		database
			.prepare('UPDATE documents SET candidate = ? WHERE id = ?')
			.run(value, id);
	}
	await client.query(
		"UPDATE documents SET key = CASE id WHEN 9 THEN '2' ELSE 'A.B' END WHERE id IN (7,9)",
	);
	database.exec(
		"UPDATE documents SET key = CASE id WHEN 9 THEN '2' ELSE 'A.B' END WHERE id IN (7,9)",
	);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const rows = (...ids: number[]) => ids.map((id) => ({ id }));
	const doc = exprRef('document');
	const exact = '{"n":900719925474099300001.001000,"a.b":"inside"}';
	const typed = (data: string) => cast(param(data), 'jsonb');
	const same = doc.eq(typed(exact));
	const different = doc.neq(typed(exact));
	const keyed = boolFn('jsonb_exists', doc, param('a.b'));
	const anyKey = boolFn(
		'jsonb_exists_any',
		doc,
		param(['unseen', null, 'a.b']),
	);
	const allKeys = boolFn('jsonb_exists_all', doc, param(['a.b', null, 'n']));
	const docSql = '"documents"."document"';
	const itemsSql = '"documents"."items"';
	const desiredSql = '"documents"."desired"';
	const documentMatch = (source: string, key: string) =>
		`CASE WHEN "json_type"(${source}) = 'object' THEN EXISTS (SELECT 1 FROM "temp"."json_each"(${source}) AS "__dbsp_document_item" WHERE "__dbsp_document_item"."key" = ${key}) ELSE EXISTS (SELECT 1 FROM "temp"."json_each"(${source}) AS "__dbsp_document_item" WHERE "__dbsp_document_item"."type" = 'text' AND "__dbsp_document_item"."value" = ${key}) END`;
	const nullable = (left: string, right: string, sql: string) =>
		`"iif"(${left} IS NULL OR ${right} IS NULL, NULL, ${sql})`;
	const listMatch = (source: string) =>
		`EXISTS (SELECT 1 FROM "temp"."json_each"(${source}) AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value")`;
	const listRequest = (source: string, match: string) =>
		`EXISTS (SELECT 1 FROM "temp"."json_each"(${source}) AS "__dbsp_list_request" WHERE ${match})`;
	const keyRequest = `EXISTS (SELECT 1 FROM "temp"."json_each"($1) AS "__dbsp_document_key" WHERE "__dbsp_document_key"."type" = 'text' AND`;
	const keyValue = '"__dbsp_document_key"."value"';
	const extracted = `"dbsp_jsonb_extract"(${docSql}, 'child')`;
	const authoredKey = (value: string | null) =>
		({
			kind: 'jsonExists',
			field: 'document',
			key: { kind: 'param', value },
		}) as const;
	const nqlKey = pg.nql`documents | where document ? ${'a.b'} | select id | order by id`;
	expect(nqlKey.dump()).toMatchObject({
		sql: 'SELECT documents.id FROM pg_temp.documents WHERE documents.document ? $1 ORDER BY documents.id ASC',
		params: ['a.b'],
	});
	expect(await nqlKey.all()).toStrictEqual(rows(1, 2, 3, 6, 7, 8, 9));
	const nqlPath = pg.nql`documents | where id = 5 | select json_path_text(document, ${'child'}, ${'a.b'}) as value`;
	expect(nqlPath.dump()).toMatchObject({
		sql: 'SELECT documents.document #>> $1 AS value FROM pg_temp.documents WHERE documents.id = $2',
		params: [['child', 'a.b'], 5],
	});
	expect(await nqlPath.all()).toStrictEqual([{ value: '2' }]);
	expect(
		database.prepare('SELECT id FROM documents WHERE document = ?').all(exact),
	).toEqual([]);
	expect(
		database
			.prepare(
				"SELECT id FROM documents WHERE json_extract(document, '$.n') = json_extract(?, '$.n') ORDER BY id",
			)
			.all(exact),
	).toEqual(rows(1, 6, 7, 8));
	expect(
		(
			await client.query(
				'SELECT id FROM documents WHERE document @> $1::jsonb AND document <@ $1::jsonb ORDER BY id',
				['[1]'],
			)
		).rows,
	).toStrictEqual(rows(10, 11));
	for (const orm of [pg, sqlite]) {
		const ids = orm.select('documents').columns(['id']).orderBy('id');
		for (const [condition, postgres, lite, pgParams, liteParams, expected] of [
			[
				same,
				'documents.document = CAST($1 AS jsonb)',
				`"dbsp_jsonb_equal"(${docSql}, $1)`,
				[exact],
				[exact],
				rows(1, 6, 8),
			],
			[
				typed(exact).eq(doc),
				'CAST($1 AS jsonb) = documents.document',
				`"dbsp_jsonb_equal"(${docSql}, $1)`,
				[exact],
				[exact],
				rows(1, 6, 8),
			],
			[
				different,
				'documents.document <> CAST($1 AS jsonb)',
				`NOT ("dbsp_jsonb_equal"(${docSql}, $1))`,
				[exact],
				[exact],
				rows(2, 3, 5, 7, 9, 10, 11, 12, 13, 14, 15),
			],
			[
				{ kind: 'jsonExists', field: 'document', key: 'a.b' } as const,
				'documents.document ? $1',
				nullable(docSql, '$1', documentMatch(docSql, '$1')),
				['a.b'],
				['a.b'],
				rows(1, 2, 3, 6, 7, 8, 9),
			],
			[
				{ kind: 'jsonExists', field: 'document', key: param('a.b') } as const,
				'documents.document ? $1',
				nullable(docSql, '$1', documentMatch(docSql, '$1')),
				['a.b'],
				['a.b'],
				rows(1, 2, 3, 6, 7, 8, 9),
			],
			[
				authoredKey('a.b'),
				'documents.document ? $1',
				nullable(docSql, '$1', documentMatch(docSql, '$1')),
				['a.b'],
				['a.b'],
				rows(1, 2, 3, 6, 7, 8, 9),
			],
			[
				authoredKey(''),
				'documents.document ? $1',
				nullable(docSql, '$1', documentMatch(docSql, '$1')),
				[''],
				[''],
				rows(15),
			],
			[
				not(authoredKey(null)),
				'NOT (documents.document ? $1)',
				`NOT (${nullable(docSql, '$1', documentMatch(docSql, '$1'))})`,
				[null],
				[null],
				[],
			],
			[
				keyed,
				'jsonb_exists(documents.document, $1)',
				nullable(docSql, '$1', documentMatch(docSql, '$1')),
				['a.b'],
				['a.b'],
				rows(1, 2, 3, 6, 7, 8, 9),
			],
			[
				anyKey,
				'jsonb_exists_any(documents.document, $1)',
				nullable(
					docSql,
					'$1',
					`${keyRequest} ${documentMatch(docSql, keyValue)})`,
				),
				[['unseen', null, 'a.b']],
				['["unseen",null,"a.b"]'],
				rows(1, 2, 3, 6, 7, 8, 9),
			],
			[
				allKeys,
				'jsonb_exists_all(documents.document, $1)',
				nullable(
					docSql,
					'$1',
					`NOT (${keyRequest} NOT (${documentMatch(docSql, keyValue)})))`,
				),
				[['a.b', null, 'n']],
				['["a.b",null,"n"]'],
				rows(1, 6, 7, 8),
			],
			[
				boolFn('jsonb_exists', op('->', doc, literal('child')), literal('a.b')),
				`jsonb_exists(documents.document -> 'child', 'a.b')`,
				`(WITH "__dbsp_document_source" AS MATERIALIZED (SELECT ${extracted} AS "document") SELECT ${nullable('"__dbsp_document_source"."document"', "'a.b'", documentMatch('"__dbsp_document_source"."document"', "'a.b'"))} FROM "__dbsp_document_source")`,
				[],
				[],
				rows(5),
			],
			[
				rangeContains('items', param(['A', 'A'])),
				'documents.items @> $1',
				nullable(
					itemsSql,
					'$1',
					`NOT (${listRequest('$1', `NOT (${listMatch(itemsSql)})`)})`,
				),
				[['A', 'A']],
				['["A","A"]'],
				rows(1, 5, 6),
			],
			[
				rangeOverlaps('items', exprRef('desired')),
				'documents.items && documents.desired',
				nullable(
					itemsSql,
					desiredSql,
					listRequest(desiredSql, listMatch(itemsSql)),
				),
				[],
				[],
				rows(1, 6),
			],
			[
				rangeContainedBy('items', cast(param(['A', 'a']), 'text[]')),
				'documents.items <@ CAST($1 AS text[])',
				nullable(
					itemsSql,
					'$1',
					`NOT (${listRequest(itemsSql, `NOT (${listMatch('$1')})`)})`,
				),
				[['A', 'a']],
				['["A","a"]'],
				rows(3, 5, 6),
			],
		] as const) {
			const query = ids.where(condition);
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual(
				orm === pg
					? [
							`SELECT documents.id FROM pg_temp.documents WHERE ${postgres} ORDER BY documents.id ASC`,
							pgParams,
						]
					: [
							`SELECT "documents"."id" FROM "main"."documents" WHERE ${lite} ORDER BY "documents"."id" ASC NULLS LAST`,
							liteParams,
						],
			);
			expect(await query.all()).toStrictEqual(expected);
		}
		for (const [condition, expected] of [
			[doc.eq(typed('["a.b",2]')), rows(2)],
			[doc.eq(typed('[1]')), rows(11)],
			[doc.eq(typed('1')), rows(13)],
			[doc.eq(typed('null')), rows(14)],
			[
				{
					kind: 'comparison',
					field: 'document',
					operator: 'eq',
					value: typed('{"a.b":2}'),
					jsonPath: ['child'],
					jsonMode: 'json',
				} as const,
				rows(5),
			],
			[not(keyed), rows(5, 10, 11, 12, 13, 14, 15)],
			[boolFn('jsonb_exists', doc, param('escaped"key')), rows(15)],
			[not(boolFn('jsonb_exists', doc, param(null))), []],
			[
				not(boolFn('jsonb_exists_any', doc, param([null]))),
				rows(1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15),
			],
			[
				not(boolFn('jsonb_exists_any', doc, param([]))),
				rows(1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15),
			],
			[not(boolFn('jsonb_exists_all', doc, param([]))), []],
			[
				boolFn('jsonb_exists_all', doc, param([])),
				rows(1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15),
			],
			[not(boolFn('jsonb_exists_any', doc, param(null))), []],
			[boolFn('jsonb_exists_any', doc, param(null)), []],
			[not(boolFn('jsonb_exists_all', doc, param(null))), []],
			[boolFn('jsonb_exists_all', doc, param(null)), []],
			[boolFn('jsonb_exists', doc, exprRef('key')), rows(15)],
			[doc.eq(exprRef('candidate')), rows(10)],
			[exprRef('candidate').eq(doc), rows(10)],
			[not(doc.eq(cast(param(null), 'jsonb'))), []],
			[doc.eq(cast(param(null), 'jsonb')), []],
			[rangeContains('items', exprRef('desired')), rows(1, 3, 5, 6)],
			[rangeContainedBy('items', param(['A'])), rows(3, 5)],
			[rangeContains('items', param([null])), []],
			[not(rangeContains('items', param([null]))), rows(1, 2, 3, 5, 6)],
			[rangeOverlaps('items', param(['A '])), rows(2)],
			[rangeContains('items', cast(param(null), 'text[]')), []],
			[not(rangeContains('items', cast(param(null), 'text[]'))), []],
			[rangeOverlaps('counts', param([9007199254740993n])), rows(1)],
			[rangeContains('numbers', param([-2147483648])), rows(2)],
			[rangeOverlaps('small', param([32767])), rows(1)],
			[rangeOverlaps('uuids', param([storedUuid.toUpperCase()])), rows(1)],
		] as const)
			expect(await ids.where(condition).all()).toStrictEqual(expected);
		const firstDocument = '{ "n":900719925474099300001.001, "a.b":"inside" }';
		const secondDocument = '[ "a.b" , 2 ]';
		const alternating = ids.where(
			or(doc.eq(typed(firstDocument)), doc.eq(typed(secondDocument))),
		);
		if (orm === sqlite) {
			const parse = vi.spyOn(JSON, 'parse');
			try {
				expect(await alternating.all()).toStrictEqual(rows(1, 2, 6, 8));
				expect(
					parse.mock.calls
						.filter(
							([value, reviver]) =>
								typeof reviver === 'function' &&
								(value === firstDocument || value === secondDocument),
						)
						.map(([value]) => value),
				).toStrictEqual([firstDocument, secondDocument]);
			} finally {
				parse.mockRestore();
			}
		} else {
			expect(await alternating.all()).toStrictEqual(rows(1, 2, 6, 8));
		}
		const extractedKeys = ids.where(
			boolFn(
				'jsonb_exists_all',
				op('->', doc, literal('child')),
				param(['a.b', null]),
			),
		);
		const staged = '"__dbsp_document_source"."document"';
		const membership = `${keyRequest} NOT (${documentMatch(staged, keyValue)}))`;
		const selected = nullable(staged, '$1', `NOT (${membership})`);
		const keyDump = extractedKeys.dump();
		expect([keyDump.sql, keyDump.params]).toStrictEqual(
			orm === pg
				? [
						"SELECT documents.id FROM pg_temp.documents WHERE jsonb_exists_all(documents.document -> 'child', $1) ORDER BY documents.id ASC",
						[['a.b', null]],
					]
				: [
						`SELECT "documents"."id" FROM "main"."documents" WHERE (WITH "__dbsp_document_source" AS MATERIALIZED (SELECT ${extracted} AS "document") SELECT ${selected} FROM "__dbsp_document_source") ORDER BY "documents"."id" ASC NULLS LAST`,
						['["a.b",null]'],
					],
		);
		expect(await extractedKeys.all()).toStrictEqual(rows(5));
		const read = orm.select('documents');
		const assertOneFunction = (
			dump: { sql: string; params: readonly unknown[] },
			functionSignature: string,
		) => {
			const plan = database
				.prepare(`EXPLAIN ${dump.sql}`)
				.all(
					Object.fromEntries(
						dump.params.map((value, index) => [
							`$${index + 1}`,
							value as SQLInputValue,
						]),
					),
				);
			expect(
				plan.filter(
					({ p4, opcode }) => opcode === 'Function' && p4 === functionSignature,
				),
			).toHaveLength(1);
		};
		const namedExtraction = orm
			.withCte('selected')
			.as(read.columns(['id', op('->', doc, literal('child')).as('payload')]));
		for (const condition of [
			{ kind: 'jsonExists', field: 'payload', key: 'a.b' } as const,
			boolFn('jsonb_exists', exprRef('payload'), param('a.b')),
			boolFn('jsonb_exists_all', exprRef('payload'), param(['a.b', null])),
		]) {
			const query = namedExtraction.query((from) =>
				from.select('selected').columns(['id']).where(condition).orderBy('id'),
			);
			expect(await query.all()).toStrictEqual(rows(5));
			if (orm === sqlite)
				assertOneFunction(query.dump(), 'dbsp_jsonb_extract(2)');
		}
		const oneDocument = read.where(eq('id', 1));
		const namedAssembly = orm
			.withCte('selected')
			.as(
				oneDocument.columns([
					'id',
					fn('jsonb_build_object', literal('item'), doc).as('payload'),
				]),
			)
			.query((from) =>
				from
					.select('selected')
					.columns(['id'])
					.where(boolFn('jsonb_exists', exprRef('payload'), param('item'))),
			);
		expect(await namedAssembly.all()).toStrictEqual(rows(1));
		if (orm === sqlite)
			assertOneFunction(namedAssembly.dump(), 'dbsp_jsonb_normalize(1)');
		expect(
			await oneDocument
				.columns([
					fn('json_build_array', doc),
					fn(
						'pg_catalog.jsonb_build_array',
						literal('{"v":1}'),
						cast(param('{"v":1}'), 'jsonb'),
						cast(param(null), 'jsonb'),
						cast(param(null), 'numeric'),
					),
				])
				.all(),
		).toStrictEqual([
			{
				json_build_array: [{ 'a.b': 'inside', n: 900719925474099300000 }],
				jsonb_build_array: ['{"v":1}', { v: 1 }, null, null],
			},
		]);
		expect(
			await oneDocument
				.columns([
					fn(
						'json_build_object',
						literal('item'),
						cast(param('{"v":1}'), 'json'),
					).as('value'),
				])
				.all(),
		).toStrictEqual([{ value: { item: { v: 1 } } }]);
		const duplicate = oneDocument
			.columns([
				fn(
					'jsonb_build_object',
					literal('k'),
					literal(1),
					literal('k'),
					literal(2),
				).as('value'),
			])
			.dump();
		const duplicateText =
			orm === pg
				? (
						await client.query(
							`SELECT value::text AS value FROM (${duplicate.sql}) AS assembled`,
							[...duplicate.params],
						)
					).rows[0]?.value
				: database
						.prepare(duplicate.sql)
						.get({ $1: duplicate.params[0] as SQLInputValue })?.value;
		expect(duplicateText).toBe('{"k": 2}');
		await expect(
			oneDocument
				.columns([
					fn('json_build_object', cast(param(null), 'text'), literal(2)).as(
						'value',
					),
				])
				.all(),
		).rejects.toThrow(
			orm === pg
				? 'null value not allowed for object key'
				: 'labels must be TEXT',
		);
		const plainValue = fn(
			'json_build_array',
			cast(param('"\\u0000"'), 'json'),
		).as('document');
		const plainSource = read.where(eq('id', 1)).columns(['id', plainValue]);
		expect(await plainSource.all()).toStrictEqual([
			{ id: 1, document: ['\u0000'] },
		]);
		const plainNamed = orm.withCte('plain_item').as(plainSource);
		const savePlain = plainNamed.query((from) =>
			from
				.insert('plain_archive')
				.from('plain_item', { columns: ['id', 'document'] })
				.returning(['id']),
		);
		expect(await savePlain.execute()).toStrictEqual(rows(1));
		expect(await orm.select('plain_archive').all()).toStrictEqual([
			{ id: 1, document: ['\u0000'] },
		]);
		const saveAsJsonb = plainNamed.query((from) =>
			from
				.insert('document_archive')
				.from('plain_item', { columns: ['id', 'document'] })
				.returning(['id']),
		);
		await expect(saveAsJsonb.execute()).rejects.toThrow();
		expect(await orm.select('document_archive').all()).toStrictEqual([]);
		const scalars = read
			.where(eq('id', 1))
			.columns([
				fn(
					'json_build_array',
					literal(1.25),
					cast(param('1.235'), 'numeric'),
					cast(param('true'), 'text'),
				).as('value'),
			]);
		expect(await scalars.all()).toStrictEqual([
			{ value: [1.25, 1.235, 'true'] },
		]);
		const extraction = read
			.where(inArray('id', [1, 2]))
			.columns([
				fn('jsonb_agg', op('->>', doc, literal('n')), aggOrderBy('id')).as(
					'value',
				),
			]);
		expect(await extraction.all()).toStrictEqual([
			{ value: ['900719925474099300001.0010', null] },
		]);
		const wrap = read
			.where(eq('id', 8))
			.columns([fn('json_build_array', doc).as('value')])
			.dump();
		const wrappedDocument =
			orm === pg
				? (
						await client.query(
							`SELECT value::text AS value FROM (${wrap.sql}) AS assembled`,
							[...wrap.params],
						)
					).rows[0]?.value
				: database
						.prepare(wrap.sql)
						.get({ $1: wrap.params[0] as SQLInputValue })?.value;
		expect(wrappedDocument).toBe(
			orm === pg
				? '[{"n": 900719925474099300001.001, "a.b": "inside"}]'
				: '[{"n":900719925474099300001.001,"a.b":"inside"}]',
		);
		const named = orm
			.withCte('selected')
			.as(read.columns(['id', doc.as('payload'), 'key', 'desired']));
		expect(
			await named
				.query((from) =>
					from
						.select('selected')
						.columns(['id'])
						.where(boolFn('jsonb_exists', exprRef('payload'), exprRef('key')))
						.orderBy('id'),
				)
				.all(),
		).toStrictEqual(rows(15));
		expect(
			await named
				.query((from) =>
					from
						.select('selected')
						.columns(['id'])
						.where(exprRef('payload').eq(typed(exact)))
						.orderBy('id'),
				)
				.all(),
		).toStrictEqual(rows(1, 6, 8));
		expect(
			await ids
				.where(boolFn('jsonb_exists_any', doc, exprRef('desired')))
				.all(),
		).toStrictEqual(rows(7));
		const constructed = read
			.where(eq('id', 3))
			.columns([
				fn(
					'jsonb_build_object',
					literal('amount'),
					exprRef('amount'),
					literal('active'),
					exprRef('active'),
					literal('document'),
					doc,
				).as('value'),
			]);
		const constructorDump = constructed.dump();
		expect([constructorDump.sql, constructorDump.params]).toStrictEqual(
			orm === pg
				? [
						"SELECT jsonb_build_object('amount', amount, 'active', active, 'document', document) AS value FROM pg_temp.documents WHERE documents.id = $1",
						[3],
					]
				: [
						`SELECT "dbsp_jsonb_normalize"("json_object"('amount', "json"("documents"."amount"), 'active', "json"("iif"("documents"."active" IS NULL, NULL, "iif"("documents"."active", 'true', 'false'))), 'document', "json"("documents"."document"))) AS "value" FROM "main"."documents" WHERE "documents"."id" = $1`,
						[3n],
					],
		);
		expect(await constructed.all()).toStrictEqual([
			{
				value: { active: true, amount: 900719925474099300000, document: 'a.b' },
			},
		]);
		const exactText =
			orm === pg
				? (
						await client.query(
							`SELECT value::text AS value FROM (${constructorDump.sql}) AS assembled`,
							[...constructorDump.params],
						)
					).rows[0]?.value
				: database.prepare(constructorDump.sql).get({ $1: 3n })?.value;
		expect(exactText).toBe(
			'{"active": true, "amount": 900719925474099300001.0010, "document": "a.b"}',
		);
		expect(
			await read
				.where(eq('id', 4))
				.columns([
					fn('jsonb_build_array', doc, exprRef('active'), literal('true')).as(
						'value',
					),
				])
				.all(),
		).toStrictEqual([{ value: [null, true, 'true'] }]);
		const object = fn(
			'jsonb_object_agg',
			exprRef('key'),
			exprRef('amount'),
			aggOrderBy('amount', 'asc'),
		);
		const objectRows = read
			.where(eq('key', 'same'))
			.columns([object.as('value')]);
		const objectDump = objectRows.dump();
		const amount = '"documents"."amount"';
		const amountSign = `"substr"(${amount}, 1, 1) <> '-'`;
		const magnitude = `"printf"('%06d', "instr"("ltrim"(${amount}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${amount}, '-'), '.', ''), '0')`;
		const amountOrder = `${amountSign} ASC NULLS LAST, "iif"(NOT (${amountSign}), ${magnitude}, NULL) DESC NULLS FIRST, "iif"(${amountSign}, ${magnitude}, NULL) ASC NULLS LAST`;
		const keySql =
			'"iif"("documents"."key" IS NULL, "json_object"("documents"."key", NULL), "documents"."key")';
		expect([objectDump.sql, objectDump.params]).toStrictEqual(
			orm === pg
				? [
						'SELECT jsonb_object_agg(key, amount ORDER BY amount ASC) AS value FROM pg_temp.documents WHERE documents.key = $1',
						['same'],
					]
				: [
						`SELECT "dbsp_jsonb_normalize"("nullif"("json_group_object"(${keySql}, "json"(${amount}) ORDER BY ${amountOrder}), '{}')) AS "value" FROM "main"."documents" WHERE "documents"."key" = $1`,
						['same'],
					],
		);
		expect(await objectRows.all()).toStrictEqual([{ value: { same: 10 } }]);
		const plain = read
			.where(eq('key', 'same'))
			.columns([
				fn(
					'json_object_agg',
					exprRef('key'),
					exprRef('amount'),
					aggOrderBy('amount', 'asc'),
				).as('value'),
			]);
		expect(await plain.all()).toStrictEqual([{ value: { same: 10 } }]);
		const plainDump = plain.dump();
		const plainText =
			orm === pg
				? (
						await client.query(
							`SELECT value::text AS value FROM (${plainDump.sql}) AS assembled`,
							[...plainDump.params],
						)
					).rows[0]?.value
				: database.prepare(plainDump.sql).get({ $1: 'same' })?.value;
		expect(plainText).toBe(
			orm === pg
				? '{ "same" : 2.0000, "same" : 10.0000 }'
				: '{"same":2.0000,"same":10.0000}',
		);
		const empties = read
			.where(eq('id', 99))
			.columns([object.as('object'), fn('json_agg', doc).as('array')]);
		expect(await empties.all()).toStrictEqual([{ object: null, array: null }]);
		const single = read
			.where(eq('id', 4))
			.columns([fn('json_agg', doc).as('array')]);
		expect(await single.all()).toStrictEqual([{ array: [null] }]);
		const filteredEmpty = read.columns([
			object.filter(eq('id', 99)).as('object'),
		]);
		expect(await filteredEmpty.all()).toStrictEqual([{ object: null }]);
		for (const [query, expected] of [
			[empties, { object: null, array: null }],
			[filteredEmpty, { object: null }],
		] as const) {
			const { sql, params } = query.dump();
			const raw =
				orm === pg
					? (await client.query(sql, [...params])).rows[0]
					: {
							...database.prepare(sql).get({ $1: params[0] as SQLInputValue }),
						};
			expect(raw).toStrictEqual(expected);
		}
		const preciseArray = read
			.where(inArray('id', [1, 4, 9]))
			.columns([fn('json_agg', doc, aggOrderBy('id', 'desc'))]);
		expect(await preciseArray.all()).toStrictEqual([
			{
				json_agg: [
					[2, 'a.b'],
					null,
					{ 'a.b': 'inside', n: 900719925474099300000 },
				],
			},
		]);
		const preciseArrayDump = preciseArray.dump();
		const preciseArrayText =
			orm === pg
				? (
						await client.query(
							`SELECT json_agg::text AS value FROM (${preciseArrayDump.sql}) AS assembled`,
							[...preciseArrayDump.params],
						)
					).rows[0]?.value
				: Object.values(
						database
							.prepare(preciseArrayDump.sql)
							.get({ $1: preciseArrayDump.params[0] as SQLInputValue }) ?? {},
					)[0];
		expect(preciseArrayText).toBe(
			orm === pg
				? '[[2, "a.b"], null, {"n": 900719925474099300001.0010, "a.b": "inside"}]'
				: '[[2,"a.b"],null,{"n":900719925474099300001.0010,"a.b":"inside"}]',
		);
		const orderedArray = read
			.where(eq('key', 'same'))
			.columns([
				fn('jsonb_agg', exprRef('active'), aggOrderBy('amount', 'asc')).as(
					'value',
				),
			]);
		expect(await orderedArray.all()).toStrictEqual([{ value: [true, false] }]);
		const nullKey = read.where(inArray('id', [1, 4]));
		expect(
			await nullKey.columns([object.filter(eq('id', 1)).as('value')]).all(),
		).toStrictEqual([{ value: { same: 2 } }]);
		await expect(nullKey.columns([object.as('value')]).all()).rejects.toThrow(
			orm === pg ? /field name must not be null/ : /labels must be TEXT/,
		);
		await expect(
			nullKey
				.columns([
					fn('json_object_agg', exprRef('key'), exprRef('amount')).as('value'),
				])
				.all(),
		).rejects.toThrow(
			orm === pg
				? 'null value not allowed for object key'
				: 'labels must be TEXT',
		);
		const archived = orm
			.withCte('picked')
			.as(
				read
					.columns(['id', 'document'])
					.where(
						or(
							and(same, rangeContains('items', param(['A']))),
							boolFn('jsonb_exists', doc, literal('escaped"key')),
						),
					),
			)
			.query((from) =>
				from
					.insert('document_archive')
					.from('picked', { columns: ['id', 'document'] })
					.returning(['id']),
			);
		const archiveDump = archived.dump();
		const listWhere = (binding: string) =>
			nullable(
				itemsSql,
				binding,
				`NOT (${listRequest(binding, `NOT (${listMatch(itemsSql)})`)})`,
			);
		const idMembership = (binding: string) =>
			`"documents"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"(${binding}))`;
		const keyWhere = (key: string) =>
			nullable(docSql, key, documentMatch(docSql, key));
		expect([archiveDump.sql, archiveDump.params]).toStrictEqual(
			orm === pg
				? [
						`INSERT INTO pg_temp.document_archive (id, document) WITH picked AS (SELECT documents.id, documents.document FROM pg_temp.documents WHERE documents.document = CAST($1 AS jsonb) AND documents.items @> $2 OR jsonb_exists(documents.document, 'escaped"key')) SELECT picked.id, picked.document FROM picked RETURNING document_archive.id AS id`,
						[exact, ['A']],
					]
				: [
						`INSERT INTO "main"."document_archive" ("id", "document") SELECT "__dbsp_input"."id" AS "id", CASE WHEN "__dbsp_input"."document" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."document", 'document', 'jsonb', 'required') ELSE "__dbsp_input"."document" END AS "document" FROM (WITH "picked" AS (SELECT "documents"."id", ${docSql} FROM "main"."documents" WHERE "dbsp_jsonb_equal"(${docSql}, $1) AND ${listWhere('$2')} OR ${keyWhere("'escaped\"key'")}) SELECT "picked"."id", "picked"."document" FROM "picked") AS "__dbsp_input" RETURNING "document_archive"."id" AS "id"`,
						[exact, '["A"]'],
					],
		);
		expect(
			(await archived.execute()).sort((left, right) => left.id - right.id),
		).toStrictEqual(rows(1, 6, 15));
		const convertible = read
			.where(eq('id', 5))
			.columns([
				'id',
				fn(
					'json_build_object',
					literal('child'),
					cast(param('{"a.b":2}'), 'json'),
				).as('document'),
			]);
		const copyPlain = orm
			.withCte('convertible')
			.as(convertible)
			.query((from) =>
				from
					.insert('document_archive')
					.from('convertible', { columns: ['id', 'document'] })
					.returning(['id', 'document']),
			);
		expect(await copyPlain.execute()).toStrictEqual([
			{ id: 5, document: { child: { 'a.b': 2 } } },
		]);
		const joined = read
			.join('document_archive', {
				as: 'copy',
				on: eq('documents.id', exprRef('copy.id')),
			})
			.columns(['id'])
			.orderBy('id');
		for (const keyFilter of [
			{ kind: 'jsonExists', field: 'document', key: 'a.b' } as const,
			boolFn('jsonb_exists', exprRef('documents.document'), literal('a.b')),
		])
			expect(await joined.where(keyFilter).all()).toStrictEqual(rows(1, 6));
		const update = orm
			.update('documents')
			.set({ key: 'updated' })
			.where(
				or(
					and(
						inArray('id', [1, 2, 5]),
						rangeContains('items', param(['A'])),
						boolFn('jsonb_exists', doc, literal('a.b')),
					),
					and(inArray('id', [6, 7]), same),
				),
			)
			.returning(['id', 'key']);
		const updateDump = update.dump();
		expect([updateDump.sql, updateDump.params]).toStrictEqual(
			orm === pg
				? [
						"UPDATE pg_temp.documents SET key = $1 WHERE documents.id = ANY ($2) AND documents.items @> $3 AND jsonb_exists(documents.document, 'a.b') OR documents.id = ANY ($4) AND documents.document = CAST($5 AS jsonb) RETURNING documents.id AS id, documents.key AS key",
						['updated', [1, 2, 5], ['A'], [6, 7], exact],
					]
				: [
						`UPDATE "main"."documents" SET "key" = $1 WHERE ${idMembership('$2')} AND ${listWhere('$3')} AND ${keyWhere("'a.b'")} OR ${idMembership('$4')} AND "dbsp_jsonb_equal"(${docSql}, $5) RETURNING "documents"."id" AS "id", "documents"."key" AS "key"`,
						['updated', '["1","2","5"]', '["A"]', '["6","7"]', exact],
					],
		);
		expect(
			(await update.execute()).sort((left, right) => left.id - right.id),
		).toStrictEqual([
			{ id: 1, key: 'updated' },
			{ id: 6, key: 'updated' },
		]);
		const remove = orm
			.delete('documents')
			.where(
				or(
					and(inArray('id', [6, 7]), same),
					and(
						inArray('id', [2, 3, 5]),
						rangeOverlaps('items', param(['a', 'A'])),
						boolFn('jsonb_exists', doc, literal('a.b')),
					),
				),
			)
			.returning(['id']);
		const removeDump = remove.dump();
		expect([removeDump.sql, removeDump.params]).toStrictEqual(
			orm === pg
				? [
						"DELETE FROM pg_temp.documents WHERE documents.id = ANY ($1) AND documents.document = CAST($2 AS jsonb) OR documents.id = ANY ($3) AND documents.items && $4 AND jsonb_exists(documents.document, 'a.b') RETURNING documents.id AS id",
						[[6, 7], exact, [2, 3, 5], ['a', 'A']],
					]
				: [
						`DELETE FROM "main"."documents" WHERE ${idMembership('$1')} AND "dbsp_jsonb_equal"(${docSql}, $2) OR ${idMembership('$3')} AND ${nullable(itemsSql, '$4', listRequest('$4', listMatch(itemsSql)))} AND ${keyWhere("'a.b'")} RETURNING "documents"."id" AS "id"`,
						['["6","7"]', exact, '["2","3","5"]', '["a","A"]'],
					],
		);
		expect(
			(await remove.execute()).sort((left, right) => left.id - right.id),
		).toStrictEqual(rows(2, 6));
		const nullableDelete = orm
			.delete('documents')
			.where(not(authoredKey(null)))
			.returning(['id']);
		const nullableDump = nullableDelete.dump();
		expect([nullableDump.sql, nullableDump.params]).toStrictEqual(
			orm === pg
				? [
						'DELETE FROM pg_temp.documents WHERE NOT (documents.document ? $1) RETURNING documents.id AS id',
						[null],
					]
				: [
						`DELETE FROM "main"."documents" WHERE NOT (${keyWhere('$1')}) RETURNING "documents"."id" AS "id"`,
						[null],
					],
		);
		expect(await nullableDelete.execute()).toStrictEqual([]);
		expect(await ids.where(inArray('id', [2, 5, 6, 7])).all()).toStrictEqual(
			rows(5, 7),
		);
		if (orm === pg) {
			const detached = ids.where(
				existsSubquery(
					subquery('documents')
						.where(eq('id', outerRef('id')))
						.where(authoredKey('escaped"key')),
				),
			);
			const dump = detached.dump();
			expect([dump.sql, dump.params]).toStrictEqual([
				'SELECT documents.id FROM pg_temp.documents WHERE EXISTS (SELECT 1 FROM pg_temp.documents AS documents_sq WHERE documents_sq.id = documents.id AND documents_sq.document ? $1) ORDER BY documents.id ASC',
				['escaped"key'],
			]);
			expect(await detached.all()).toStrictEqual(rows(15));
		}
		const authoredWrite = (key: string) =>
			and(authoredKey(key), or(eq('id', 15), eq('id', 14)));
		const authoredUpdate = orm
			.update('documents')
			.set({ key: 'authored' })
			.where(authoredWrite('escaped"key'))
			.returning(['id', 'key']);
		const authoredDelete = orm
			.delete('documents')
			.where(authoredWrite(''))
			.returning(['id']);
		for (const [query, pgSql, sqliteSql, params, expected] of [
			[
				authoredUpdate,
				'UPDATE pg_temp.documents SET key = $1 WHERE documents.document ? $2 AND (documents.id = $3 OR documents.id = $4) RETURNING documents.id AS id, documents.key AS key',
				`UPDATE "main"."documents" SET "key" = $1 WHERE ${keyWhere('$2')} AND ("documents"."id" = $3 OR "documents"."id" = $4) RETURNING "documents"."id" AS "id", "documents"."key" AS "key"`,
				['authored', 'escaped"key', ...(orm === pg ? [15, 14] : [15n, 14n])],
				[{ id: 15, key: 'authored' }],
			],
			[
				authoredDelete,
				'DELETE FROM pg_temp.documents WHERE documents.document ? $1 AND (documents.id = $2 OR documents.id = $3) RETURNING documents.id AS id',
				`DELETE FROM "main"."documents" WHERE ${keyWhere('$1')} AND ("documents"."id" = $2 OR "documents"."id" = $3) RETURNING "documents"."id" AS "id"`,
				['', ...(orm === pg ? [15, 14] : [15n, 14n])],
				rows(15),
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([
				orm === pg ? pgSql : sqliteSql,
				params,
			]);
			expect(await query.execute()).toStrictEqual(expected);
		}
	}
	class TaggedKey {
		readonly kind = 'param';
		readonly value = 'a.b';
		get tag() {
			return 'document-key';
		}
	}
	await expect(
		sqlite
			.select('documents')
			.where({ kind: 'jsonExists', field: 'document', key: new TaggedKey() })
			.all(),
	).rejects.toThrow('Use a text argument for SQLite JSONB key existence.');
	const depth = `${'['.repeat(1000)}0${']'.repeat(1000)}`;
	await expect(
		sqlite
			.select('documents')
			.where(eq('id', 1))
			.columns([fn('json_build_array', cast(param(depth), 'json')).as('value')])
			.all(),
	).rejects.toThrow('malformed JSON');
	await expect(
		sqlite
			.select('documents')
			.where(eq('id', 1))
			.columns([fn('json_agg', cast(param(depth), 'json')).as('value')])
			.all(),
	).rejects.toThrow('malformed JSON');
	database.exec(`UPDATE documents SET key = '{"a":{"b":1}}' WHERE id = 5`);
	const prepare = vi.spyOn(database, 'prepare');
	const sqliteRead = sqlite.select('documents');
	const asPlain = sqlite
		.withCte('plain_item')
		.as(
			sqliteRead.columns([
				'id',
				fn('json_build_object', literal('k'), literal(2)).as('document'),
			]),
		);
	await expect(
		asPlain
			.query((from) =>
				from
					.select('plain_item')
					.where(exprRef('document').eq(typed('{"k":2}'))),
			)
			.all(),
	).rejects.toThrow('Plain JSON has no document equality operator');
	const invalidSource = op('->', exprRef('key'), literal('a'));
	for (const query of [
		sqlite
			.update('documents')
			.set({ key: 'Unexpected' })
			.where(
				and(eq('id', 5), boolFn('jsonb_exists', invalidSource, param('b'))),
			),
		sqlite
			.delete('documents')
			.where(and(eq('id', 5), invalidSource.eq(typed('{"b":1}')))),
	])
		await expect(query.execute()).rejects.toThrow('declared JSONB column');
	await expect(
		sqliteRead
			.columns([fn('json_build_array', cast(param(null), 'bogus')).as('value')])
			.all(),
	).rejects.toThrow('Unsupported SQLite type bogus');
	for (const type of ['json', 'date'])
		await expect(
			sqliteRead
				.columns([fn('jsonb_build_array', cast(param(null), type)).as('value')])
				.all(),
		).rejects.toThrow('Bind document data as JSONB');
	await expect(
		sqliteRead
			.columns([
				fn(
					'jsonb_build_object',
					cast(param(null), 'integer'),
					literal('value'),
				).as('value'),
			])
			.all(),
	).rejects.toThrow('Use text JSON object keys');
	await expect(
		sqliteRead
			.columns([fn('json_build_array', literal('bad\u0000text')).as('value')])
			.all(),
	).rejects.toThrow(/text/i);
	await expect(
		sqliteRead
			.columns([fn('jsonb_build_array', exprRef('raw')).as('value')])
			.all(),
	).rejects.toThrow(/json/i);
	await expect(
		sqliteRead.columns(['id', fn('jsonb_agg', doc).as('value')]).all(),
	).rejects.toThrow(/group/i);
	await expect(
		sqliteRead
			.where(rangeContains('numbers', cast(param([1]), 'smallint[]')))
			.all(),
	).rejects.toThrow('Use a related table');
	await expect(
		sqliteRead.where(rangeOverlaps('items', exprRef('uuids'))).all(),
	).rejects.toThrow('Use a related table');
	await expect(sqliteRead.where(doc.eq(param('{}'))).all()).rejects.toThrow(
		'Cast a bound document to JSONB',
	);
	await expect(
		sqliteRead.where(op('=', doc, param('{}'))).all(),
	).rejects.toThrow('Cast a bound document to JSONB');
	for (const plain of [exprRef('raw'), cast(param('{}'), 'json')])
		await expect(sqliteRead.where(op('=', doc, plain)).all()).rejects.toThrow(
			'Plain JSON has no document equality operator.',
		);
	await expect(
		sqliteRead
			.where(boolFn('jsonb_exists', exprRef('raw'), param('a.b')))
			.all(),
	).rejects.toThrow('declared JSONB document');
	await expect(
		sqliteRead.where(boolFn('jsonb_exists_any', doc, exprRef('numbers'))).all(),
	).rejects.toThrow(/text.*list/i);
	await expect(sqliteRead.orderBy('document').all()).rejects.toThrow(
		'Ordering of JSONB document "document"',
	);
	await expect(
		sqliteRead.where(isDistinctFrom('document', typed('{}'))).all(),
	).rejects.toThrow('Use ->>');
	await expect(
		sqlite
			.select('documents')
			.where(exprRef('raw').eq(cast(param('{}'), 'json')))
			.all(),
	).rejects.toThrow('Plain JSON has no document equality operator');
	await expect(
		sqlite
			.select('documents')
			.where(rangeContains('numbers', exprRef('small')))
			.all(),
	).rejects.toThrow('Use a related table');
	for (const [name, type] of [
		['json_build_array', 'json'],
		['jsonb_build_array', 'jsonb'],
	] as const)
		await expect(
			sqliteRead
				.columns([fn(name, cast(param('{a:1}'), type)).as('value')])
				.all(),
		).rejects.toThrow('valid JSON');
	await expect(
		sqlite
			.select('documents')
			.columns([fn('jsonb_agg', distinct('active')).as('value')])
			.all(),
	).rejects.toThrow('without DISTINCT');
	await expect(
		sqliteRead
			.columns([
				fn('jsonb_object_agg', distinct('key'), exprRef('amount')).as('value'),
			])
			.all(),
	).rejects.toThrow('without DISTINCT');
	await expect(
		sqlite
			.select('documents')
			.columns([fn('jsonb_build_array', fn('jsonb_agg', doc)).as('value')])
			.all(),
	).rejects.toThrow('own output');
	await expect(
		sqlite
			.select('documents')
			.columns([
				'active',
				fn('jsonb_build_array', op('->', doc, literal('child'))).as('value'),
			])
			.groupBy(['active'])
			.all(),
	).rejects.toThrow(/group/i);
	await expect(
		sqlite
			.select('documents')
			.columns([
				fn(
					'jsonb_build_array',
					fn('dbsp_jsonb_extract', literal('{}'), literal('child')),
				).as('value'),
			])
			.all(),
	).rejects.toThrow('declared or explicitly cast JSON value');
	expect(prepare).not.toHaveBeenCalled();
});

it('uses the declaring range for typed predicates in reads and ordinary writes', async () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const tables = {
		accounts: { id, payload: 'text', status: 'text' },
		documents: {
			id,
			account_id: ref('accounts', {
				inverse: { name: 'account_documents', many: true },
			}),
			payload: { type: 'jsonb', nullable: true },
			tags: { type: 'text', dbType: 'text[]', nullable: true },
			probe: { type: 'integer', nullable: true },
		},
		labels: { id, account_id: ref('accounts'), payload: 'text' },
	} as const;
	const definition = schema(tables);
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const setup = `CREATE TABLE accounts (id integer PRIMARY KEY, payload text NOT NULL, status text NOT NULL);
		CREATE TABLE documents (id integer PRIMARY KEY, account_id integer REFERENCES accounts, payload JSONB, tags TEXT[], probe integer);
		CREATE TABLE labels (id integer PRIMARY KEY, account_id integer REFERENCES accounts, payload text NOT NULL);
		INSERT INTO accounts VALUES (1,'{}','old'), (2,'{"a.b":true}','old'), (3,'{"a.b":true}','old'), (4,'{}','old');
		INSERT INTO labels VALUES (11,1,'internal'), (44,4,'public');`;
	await client.query(setup.replaceAll('CREATE TABLE', 'CREATE TEMP TABLE'));
	database.exec(
		setup.replace(
			'payload JSONB, tags TEXT[]',
			'payload jsonb_text, tags text',
		),
	);
	const sqliteInsert = database.prepare(
		'INSERT INTO documents VALUES (?, ?, ?, ?, ?)',
	);
	for (const [documentId, owner, payload, tags, probe] of [
		[11, 1, '{"a.b":true,"n":900719925474099300001.0010}', ['A', null], 1],
		[22, 2, '{"child":{"a.b":true},"n":900719925474099300002.001}', ['B'], 2],
		[33, 3, null, null, null],
		[44, 4, '{"a.b":true,"n":900719925474099300002.001}', ['B'], 4],
		[55, 4, '["array-key"]', null, 4],
	] as const) {
		await client.query('INSERT INTO documents VALUES ($1,$2,$3,$4,$5)', [
			documentId,
			owner,
			payload,
			tags,
			probe,
		]);
		sqliteInsert.run(
			documentId,
			owner,
			payload,
			tags === null ? null : JSON.stringify(tags),
			probe,
		);
	}
	const pgAdapter = createPgAdapter(client, {
		borrowedClient: true,
		schemaName: 'pg_temp',
	});
	const sqliteAdapter = createSqliteAdapter(database);
	const pg = createOrm({ schema: definition, adapter: pgAdapter });
	const sqlite = createOrm({ schema: definition, adapter: sqliteAdapter });
	const payload = exprRef('payload');
	const key = (value: string) => boolFn('jsonb_exists', payload, param(value));
	const correlation = eq('account_id', outerRef('id'));
	const exact = '{"n":900719925474099300001.001,"a.b":true}';
	const precise = '900719925474099300001.0010';
	const extractedText = op('->>', payload, literal('n'));
	const list = and(rangeOverlaps('tags', param(['A'])));
	const doc = '"documents_sq"."payload"';
	const jsonKey = (column: string, marker: string) => {
		const items = `FROM "temp"."json_each"(${column}) AS "__dbsp_document_item" WHERE "__dbsp_document_item"`;
		return `"iif"(${column} IS NULL OR ${marker} IS NULL, NULL, CASE WHEN "json_type"(${column}) = 'object' THEN EXISTS (SELECT 1 ${items}."key" = ${marker}) ELSE EXISTS (SELECT 1 ${items}."type" = 'text' AND "__dbsp_document_item"."value" = ${marker}) END)`;
	};
	const listOverlap = (column: string) =>
		`"iif"(${column} IS NULL OR $1 IS NULL, NULL, EXISTS (SELECT 1 FROM "temp"."json_each"($1) AS "__dbsp_list_request" WHERE EXISTS (SELECT 1 FROM "temp"."json_each"(${column}) AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value")))`;
	const pgExists = (condition: string) =>
		`EXISTS (SELECT 1 FROM pg_temp.documents AS documents_sq WHERE documents_sq.account_id = accounts.id AND ${condition})`;
	const sqliteExists = (condition: string) =>
		`EXISTS (SELECT 1 FROM "main"."documents" AS "documents_sq" WHERE "documents_sq"."account_id" = "accounts"."id" AND ${condition})`;
	const pgRelation =
		'SELECT 1 FROM pg_temp.documents AS documents_exists_0 WHERE accounts.id = documents_exists_0.account_id';
	const sqliteRelation =
		'SELECT 1 FROM "main"."documents" AS "documents_exists_0" WHERE "accounts"."id" = "documents_exists_0"."account_id"';
	const readSql = (postgres: boolean, condition: string) =>
		postgres
			? `SELECT accounts.id FROM pg_temp.accounts WHERE ${condition} ORDER BY accounts.id ASC`
			: `SELECT "accounts"."id" FROM "main"."accounts" WHERE ${condition} ORDER BY "accounts"."id" ASC NULLS LAST`;
	const assertRead = async (
		condition: WhereIntent,
		pgWhere: string,
		sqliteWhere: string,
		pgParams: readonly unknown[],
		sqliteParams: readonly unknown[],
		rows: readonly { readonly id: number }[],
	) => {
		for (const orm of [pg, sqlite]) {
			const query = orm
				.select('accounts')
				.columns(['id'])
				.where(condition)
				.orderBy('id');
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([
				readSql(orm === pg, orm === pg ? pgWhere : sqliteWhere),
				orm === pg ? pgParams : sqliteParams,
			]);
			expect(await query.all()).toStrictEqual(rows);
		}
	};
	await assertRead(
		existsSubquery(
			subquery('documents')
				.where(correlation)
				.where({
					kind: 'jsonExists',
					field: 'payload',
					key: { kind: 'param', value: 'a.b' },
				}),
		),
		pgExists('documents_sq.payload ? $1'),
		sqliteExists(jsonKey(doc, '$1')),
		['a.b'],
		['a.b'],
		[{ id: 1 }, { id: 4 }],
	);
	await assertRead(
		existsSubquery(
			subquery('documents').where(and(correlation, key('array-key'))),
		),
		pgExists('jsonb_exists(documents_sq.payload, $1)'),
		sqliteExists(jsonKey(doc, '$1')),
		['array-key'],
		['array-key'],
		[{ id: 4 }],
	);
	await assertRead(
		existsSubquery(
			subquery('documents').where(
				and(correlation, payload.eq(cast(param(exact), 'jsonb'))),
			),
		),
		pgExists('documents_sq.payload = CAST($1 AS jsonb)'),
		sqliteExists(`"dbsp_jsonb_equal"(${doc}, $1)`),
		[exact],
		[exact],
		[{ id: 1 }],
	);
	await assertRead(
		existsSubquery(
			subquery('documents').where(
				and(
					correlation,
					fn('lower', op('->>', payload, param('n'))).eq(param(precise)),
				),
			),
		),
		pgExists('lower(documents_sq.payload ->> $1) = $2'),
		sqliteExists(`"lower"("dbsp_jsonb_text"(${doc}, $1)) = $2`),
		['n', precise],
		['n', precise],
		[{ id: 1 }],
	);
	const inverse = inSubquery(
		'id',
		subquery('documents').select('account_id').where(list),
	);
	await assertRead(
		inverse,
		`EXISTS (${pgRelation} AND documents_exists_0.tags && $1)`,
		`EXISTS (${sqliteRelation} AND ${listOverlap('"documents_exists_0"."tags"')})`,
		[['A']],
		['["A"]'],
		[{ id: 1 }],
	);
	await assertRead(
		not(inverse),
		`NOT (EXISTS (${pgRelation} AND documents_exists_0.tags && $1))`,
		`NOT (EXISTS (${sqliteRelation} AND ${listOverlap('"documents_exists_0"."tags"')}))`,
		[['A']],
		['["A"]'],
		[{ id: 2 }, { id: 3 }, { id: 4 }],
	);
	await assertRead(
		inSubquery('id', subquery('documents').select('probe').where(list)),
		'accounts.id = ANY (SELECT documents_subq_0.probe FROM pg_temp.documents AS documents_subq_0 WHERE documents_subq_0.tags && $1)',
		`"accounts"."id" IN (SELECT "documents_subq_0"."probe" FROM "main"."documents" AS "documents_subq_0" WHERE ${listOverlap('"documents_subq_0"."tags"')})`,
		[['A']],
		['["A"]'],
		[{ id: 1 }],
	);
	await assertRead(
		not(
			inSubquery(
				'id',
				subquery('documents')
					.select('probe')
					.where(or(not(key('a.b')), isNull('payload'))),
			),
		),
		'NOT (accounts.id = ANY (SELECT documents_subq_0.probe FROM pg_temp.documents AS documents_subq_0 WHERE NOT (jsonb_exists(documents_subq_0.payload, $1)) OR documents_subq_0.payload IS NULL))',
		`NOT ("accounts"."id" IN (SELECT "documents_subq_0"."probe" FROM "main"."documents" AS "documents_subq_0" WHERE NOT (${jsonKey('"documents_subq_0"."payload"', '$1')}) OR "documents_subq_0"."payload" IS NULL))`,
		['a.b'],
		['a.b'],
		[],
	);
	await assertRead(
		every(pg.tables.accounts.account_documents, () =>
			fn('coalesce', extractedText).eq(param(precise)),
		),
		`NOT (EXISTS (${pgRelation} AND (COALESCE(documents_exists_0.payload ->> 'n') = $1) IS NOT TRUE))`,
		`NOT (EXISTS (${sqliteRelation} AND ("dbsp_jsonb_text"("documents_exists_0"."payload", 'n') = $1) IS NOT TRUE))`,
		[precise],
		[precise],
		[{ id: 1 }],
	);
	await assertRead(
		and(
			existsSubquery(subquery('documents').where(and(correlation, key('a.b')))),
			existsSubquery(
				subquery('labels').where(and(correlation, eq('payload', 'public'))),
			),
		),
		`${pgExists('jsonb_exists(documents_sq.payload, $1)')} AND EXISTS (SELECT 1 FROM pg_temp.labels AS labels_sq WHERE labels_sq.account_id = accounts.id AND labels_sq.payload = $2)`,
		`${sqliteExists(jsonKey(doc, '$1'))} AND EXISTS (SELECT 1 FROM "main"."labels" AS "labels_sq" WHERE "labels_sq"."account_id" = "accounts"."id" AND "labels_sq"."payload" = $2)`,
		['a.b', 'public'],
		['a.b', 'public'],
		[{ id: 4 }],
	);
	const wrongRange = existsSubquery(
		subquery('accounts').where(
			and(eq('id', outerRef('account_id')), key('a.b')),
		),
	);
	await expect(
		pg.select('documents').where(wrongRange).all(),
	).rejects.toMatchObject({ code: '42883' });
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		sqlite.select('documents').where(wrongRange).all(),
	).rejects.toThrow('Use a declared JSONB document for key existence.');
	expect(prepare).not.toHaveBeenCalled();
	prepare.mockRestore();
	const defaults = schema(tables, undefined, {
		defaultFilters: { documents: and(key('a.b'), gt('id', 0)) },
	});
	const extraction = fn('lower', extractedText).eq(param(precise));
	for (const [orm, adapter] of [
		[pg, pgAdapter],
		[sqlite, sqliteAdapter],
	] as const) {
		const postgres = orm === pg;
		const withDefaults = createOrm({ schema: defaults, adapter });
		const defaultRead = withDefaults
			.select('accounts')
			.columns(['id'])
			.where(
				existsSubquery(withDefaults.select('documents').where(correlation)),
			)
			.orderBy('id');
		const defaultDump = defaultRead.dump();
		expect([defaultDump.sql, defaultDump.params]).toStrictEqual([
			readSql(
				postgres,
				postgres
					? pgExists(
							'jsonb_exists(documents_sq.payload, $1) AND documents_sq.id > $2',
						)
					: sqliteExists(`${jsonKey(doc, '$1')} AND "documents_sq"."id" > $2`),
			),
			postgres ? ['a.b', 0] : ['a.b', 0n],
		]);
		expect(await defaultRead.all()).toStrictEqual([{ id: 1 }, { id: 4 }]);
		const relatedDefault = withDefaults
			.select('accounts')
			.columns(['id'])
			.where(
				none(withDefaults.tables.accounts.account_documents, () => gt('id', 1)),
			)
			.orderBy('id');
		const relatedDump = relatedDefault.dump();
		const relatedPayload = '"documents_exists_0"."payload"';
		expect([relatedDump.sql, relatedDump.params]).toStrictEqual([
			readSql(
				postgres,
				postgres
					? `NOT (EXISTS (${pgRelation} AND jsonb_exists(documents_exists_0.payload, $2) AND documents_exists_0.id > $3 AND documents_exists_0.id > $1))`
					: `NOT (EXISTS (${sqliteRelation} AND ${jsonKey(relatedPayload, '$2')} AND "documents_exists_0"."id" > $3 AND "documents_exists_0"."id" > $1))`,
			),
			postgres ? [1, 'a.b', 0] : [1n, 'a.b', 0n],
		]);
		expect(await relatedDefault.all()).toStrictEqual([{ id: 2 }, { id: 3 }]);
		const update = orm
			.update('accounts')
			.set({ status: 'tagged' })
			.where(
				existsSubquery(
					subquery('documents').where(and(correlation, extraction, key('a.b'))),
				),
			)
			.returning(['id', 'status']);
		const updateDump = update.dump();
		expect([updateDump.sql, updateDump.params]).toStrictEqual([
			postgres
				? `UPDATE pg_temp.accounts SET status = $1 WHERE ${pgExists("lower(documents_sq.payload ->> 'n') = $2 AND jsonb_exists(documents_sq.payload, $3)")} RETURNING accounts.id AS id, accounts.status AS status`
				: `UPDATE "main"."accounts" SET "status" = $1 WHERE ${sqliteExists(`"lower"("dbsp_jsonb_text"(${doc}, 'n')) = $2 AND ${jsonKey(doc, '$3')}`)} RETURNING "accounts"."id" AS "id", "accounts"."status" AS "status"`,
			['tagged', precise, 'a.b'],
		]);
		expect(await update.execute()).toStrictEqual([{ id: 1, status: 'tagged' }]);
		const remove = orm
			.delete('accounts')
			.where(
				not(
					inSubquery(
						'id',
						subquery('documents')
							.select('probe')
							.where(or(extraction, isNull('payload'))),
					),
				),
			)
			.returning(['id']);
		const deleteDump = remove.dump();
		expect([deleteDump.sql, deleteDump.params]).toStrictEqual([
			postgres
				? "DELETE FROM pg_temp.accounts WHERE NOT (accounts.id = ANY (SELECT documents_subq_0.probe FROM pg_temp.documents AS documents_subq_0 WHERE lower(documents_subq_0.payload ->> 'n') = $1 OR documents_subq_0.payload IS NULL)) RETURNING accounts.id AS id"
				: `DELETE FROM "main"."accounts" WHERE NOT ("accounts"."id" IN (SELECT "documents_subq_0"."probe" FROM "main"."documents" AS "documents_subq_0" WHERE "lower"("dbsp_jsonb_text"("documents_subq_0"."payload", 'n')) = $1 OR "documents_subq_0"."payload" IS NULL)) RETURNING "accounts"."id" AS "id"`,
			[precise],
		]);
		expect(await remove.execute()).toStrictEqual([]);
		expect(
			await orm
				.select('accounts')
				.columns(['id', 'status'])
				.orderBy('id')
				.all(),
		).toStrictEqual([
			{ id: 1, status: 'tagged' },
			{ id: 2, status: 'old' },
			{ id: 3, status: 'old' },
			{ id: 4, status: 'old' },
		]);
		const matching = orm
			.delete('documents')
			.where(
				inSubquery('id', subquery('documents').select('id').where(extraction)),
			)
			.returning(['id']);
		const matchingDump = matching.dump();
		expect([matchingDump.sql, matchingDump.params]).toStrictEqual([
			postgres
				? "DELETE FROM pg_temp.documents WHERE documents.id = ANY (SELECT documents_subq_0.id FROM pg_temp.documents AS documents_subq_0 WHERE lower(documents_subq_0.payload ->> 'n') = $1) RETURNING documents.id AS id"
				: `DELETE FROM "main"."documents" WHERE "documents"."id" IN (SELECT "documents_subq_0"."id" FROM "main"."documents" AS "documents_subq_0" WHERE "lower"("dbsp_jsonb_text"("documents_subq_0"."payload", 'n')) = $1) RETURNING "documents"."id" AS "id"`,
			[precise],
		]);
		expect(await matching.execute()).toStrictEqual([{ id: 11 }]);
		expect(
			await orm.select('documents').columns(['id']).orderBy('id').all(),
		).toStrictEqual([{ id: 22 }, { id: 33 }, { id: 44 }, { id: 55 }]);
	}
});

it('uses each engine’s native SQL parameters and raw result types', async () => {
	const definition = schema({ employees: { id: 'integer' } });
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const postgresSql = `SELECT $1::bigint AS wide, $2::integer AS id, true AS enabled,
		DATE '2026-12-28' AS date, '{"ok":true}'::jsonb AS json`;
	const sqliteSql = `SELECT ?1 AS wide, ?2 AS id, 1 AS enabled,
		'2026-12-28' AS date, '{"ok":true}' AS json`;
	const pg = postgres.sql(postgresSql, [9007199254740993n, 7]);
	const lite = sqlite.sql(sqliteSql, [9007199254740993n, 7n], {
		bigintReads: { id: 'number' },
	});
	expect(pg.dump()).toStrictEqual({
		sql: postgresSql,
		params: [9007199254740993n, 7],
	});
	expect(lite.dump()).toStrictEqual({
		sql: sqliteSql,
		params: [9007199254740993n, 7n],
	});
	expect(await pg.all()).toStrictEqual([
		{
			wide: '9007199254740993',
			id: 7,
			enabled: true,
			date: new Date(2026, 11, 28),
			json: { ok: true },
		},
	]);
	expect(await lite.all()).toEqual([
		{
			wide: 9007199254740993n,
			id: 7,
			enabled: 1n,
			date: '2026-12-28',
			json: '{"ok":true}',
		},
	]);
});

it('matches Boolean, UUID and BLOB ordering and bounds', async () => {
	const uuidLow = '00000000-0000-0000-0000-00000000000f';
	const uuidMiddle = '80000000-0000-0000-0000-000000000000';
	const uuidHigh = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
	const definition = schema({
		employees: {
			id: { type: 'integer', primaryKey: true },
			team: 'text',
			enabled: { type: 'boolean', nullable: true },
			address: { type: 'uuid', nullable: true },
			payload: { type: 'string', dbType: 'bytea', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE employees (id int PRIMARY KEY, team text, enabled boolean, address uuid, payload bytea);
		INSERT INTO employees VALUES (1,'a',NULL,NULL,NULL), (2,'a',FALSE,'${uuidLow.toUpperCase()}',decode('7f','hex')),
		(3,'a',TRUE,'${uuidMiddle}',decode('7f00','hex')), (4,'a',NULL,'${uuidHigh}',decode('80','hex')), (5,'a',NULL,NULL,decode('ff','hex'));`);
	database.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, team TEXT, enabled INTEGER, address TEXT, payload BLOB);
		INSERT INTO employees VALUES (1,'a',NULL,NULL,NULL), (2,'a',0,'${uuidLow}',X'7f'),
		(3,'a',1,'${uuidMiddle}',X'7f00'), (4,'a',NULL,'${uuidHigh}',X'80'), (5,'a',NULL,NULL,X'ff');`);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const lite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const blobLow = Buffer.from('7f', 'hex');
	const blobHigh = Buffer.from('80', 'hex');
	for (const [
		field,
		low,
		high,
		sqliteLow,
		sqliteHigh,
		bySort,
		after,
		atOrAfter,
		before,
		atOrBefore,
		inRange,
	] of [
		[
			'enabled',
			false,
			true,
			0n,
			1n,
			[2, 3, 1, 4, 5],
			[3],
			[2, 3],
			[2],
			[2, 3],
			[2, 3],
		],
		[
			'address',
			uuidLow.toUpperCase(),
			uuidMiddle,
			uuidLow,
			uuidMiddle,
			[2, 3, 4, 1, 5],
			[3, 4],
			[2, 3, 4],
			[2],
			[2, 3],
			[2, 3],
		],
		[
			'payload',
			blobLow,
			blobHigh,
			Uint8Array.of(0x7f),
			Uint8Array.of(0x80),
			[2, 3, 4, 5, 1],
			[3, 4, 5],
			[2, 3, 4, 5],
			[2, 3],
			[2, 3, 4],
			[2, 3, 4],
		],
	] as const) {
		for (const [orm, select, column, tie, sqlite] of [
			[
				pg,
				'SELECT employees.id FROM pg_temp.employees',
				`employees.${field}`,
				'employees.id ASC',
				false,
			],
			[
				lite,
				'SELECT "employees"."id" FROM "main"."employees"',
				`"employees"."${field}"`,
				'"employees"."id" ASC NULLS LAST',
				true,
			],
		] as const) {
			const read = orm.select('employees').columns(['id']);
			const sorted = read.orderBy(field).orderBy('id');
			const sortedDump = sorted.dump();
			expect([sortedDump.sql, sortedDump.params]).toStrictEqual([
				`${select} ORDER BY ${column} ASC${sqlite ? ' NULLS LAST' : ''}, ${tie}`,
				[],
			]);
			await expect(sorted.all()).resolves.toStrictEqual(
				bySort.map((id) => ({ id })),
			);
			for (const [operator, condition, bound, expected] of [
				['>', gt(field, low), sqlite ? sqliteLow : low, after],
				['>=', gte(field, low), sqlite ? sqliteLow : low, atOrAfter],
				['<', lt(field, high), sqlite ? sqliteHigh : high, before],
				['<=', lte(field, high), sqlite ? sqliteHigh : high, atOrBefore],
			] as const) {
				const query = read.where(condition).orderBy('id');
				const dump = query.dump();
				expect([dump.sql, dump.params]).toStrictEqual([
					`${select} WHERE ${column} ${operator} $1 ORDER BY ${tie}`,
					[bound],
				]);
				await expect(query.all()).resolves.toStrictEqual(
					expected.map((id) => ({ id })),
				);
			}
			const between = read
				.where({
					kind: 'range',
					field,
					operator: 'between',
					value: { lower: low, upper: high },
				})
				.orderBy('id');
			const rangeDump = between.dump();
			expect([rangeDump.sql, rangeDump.params]).toStrictEqual([
				`${select} WHERE ${column} BETWEEN $1 AND $2 ORDER BY ${tie}`,
				sqlite ? [sqliteLow, sqliteHigh] : [low, high],
			]);
			await expect(between.all()).resolves.toStrictEqual(
				inRange.map((id) => ({ id })),
			);
		}
	}
	for (const orm of [pg, lite]) {
		const read = orm.select('employees');
		await expect(
			read
				.columns([
					'id',
					rowNumber()
						.orderBy('enabled')
						.orderBy('address')
						.orderBy('payload')
						.orderBy('id')
						.as('position'),
				])
				.orderBy('id')
				.all(),
		).resolves.toStrictEqual([
			{ id: 1, position: 5n },
			{ id: 2, position: 1n },
			{ id: 3, position: 2n },
			{ id: 4, position: 3n },
			{ id: 5, position: 4n },
		]);
		await expect(
			read
				.columns(['team', 'id'])
				.distinctOn('team')
				.orderBy('team')
				.orderBy('enabled')
				.orderBy('address')
				.orderBy('payload')
				.all(),
		).resolves.toStrictEqual([{ team: 'a', id: 2 }]);
		const scores = read.columns(['id', 'enabled', 'address', 'payload']);
		await expect(
			scores
				.where(lte('id', 3))
				.unionAll(scores.where(gt('id', 3)))
				.orderBy([
					{ column: 'enabled' },
					{ column: 'address' },
					{ column: 'payload' },
					{ column: 'id' },
				])
				.all(),
		).resolves.toStrictEqual([
			{ id: 2, enabled: false, address: uuidLow, payload: blobLow },
			{
				id: 3,
				enabled: true,
				address: uuidMiddle,
				payload: Buffer.from('7f00', 'hex'),
			},
			{ id: 4, enabled: null, address: uuidHigh, payload: blobHigh },
			{
				id: 5,
				enabled: null,
				address: null,
				payload: Buffer.from('ff', 'hex'),
			},
			{ id: 1, enabled: null, address: null, payload: null },
		]);
	}
	for (const [field, ordinal, positions, winner, ids] of [
		['enabled', 2, [1n, 5n, 4n, 2n, 3n], 3, [3, 2, 1, 4, 5]],
		['address', 3, [1n, 5n, 4n, 3n, 2n], 4, [4, 3, 2, 1, 5]],
		['payload', 4, [1n, 5n, 4n, 3n, 2n], 5, [5, 4, 3, 2, 1]],
	] as const) {
		for (const [orm, sqlite] of [
			[pg, false],
			[lite, true],
		] as const) {
			const read = orm.select('employees');
			const window = read
				.columns([
					'id',
					rowNumber().orderBy(field, 'desc').orderBy('id').as('position'),
				])
				.orderBy('id');
			const pick = read
				.columns(['team', 'id'])
				.distinctOn('team')
				.orderBy('team')
				.orderBy(field, 'desc', { nulls: 'last' })
				.orderBy('id');
			const columns = read.columns(['id', 'enabled', 'address', 'payload']);
			const combined = columns
				.where(lte('id', 3))
				.unionAll(columns.where(gt('id', 3)))
				.orderBy([
					{ column: field, direction: 'desc', nulls: 'last' },
					{ column: 'id' },
				]);
			const compoundSql = sqlite
				? 'SELECT "employees"."id", "employees"."enabled", "employees"."address", "employees"."payload" FROM "main"."employees"'
				: 'SELECT employees.id, employees.enabled, employees.address, employees.payload FROM pg_temp.employees';
			const key = sqlite ? `"employees"."${field}"` : `employees.${field}`;
			expect([window.dump().sql, window.dump().params]).toStrictEqual([
				sqlite
					? `SELECT "employees"."id", "row_number"() OVER (ORDER BY ${key} DESC NULLS FIRST, "employees"."id" ASC NULLS LAST) AS "position" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`
					: `SELECT employees.id, row_number() OVER (ORDER BY ${key} DESC, employees.id ASC) AS position FROM pg_temp.employees ORDER BY employees.id ASC`,
				[],
			]);
			expect([pick.dump().sql, pick.dump().params]).toStrictEqual([
				sqlite
					? `SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY "employees"."team" ORDER BY "employees"."team" ASC NULLS LAST, ${key} DESC NULLS LAST, "employees"."id" ASC NULLS LAST) AS "__dbsp_rank", "employees"."team" AS "__dbsp_order_0", ${key} AS "__dbsp_order_1", "employees"."id" AS "__dbsp_order_2", "employees"."team", "employees"."id" FROM "main"."employees") AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS LAST, "__dbsp_ranked"."__dbsp_order_2" ASC NULLS LAST`
					: `SELECT DISTINCT ON (team) employees.team, employees.id FROM pg_temp.employees ORDER BY employees.team ASC, ${key} DESC NULLS LAST, employees.id ASC`,
				[],
			]);
			expect([combined.dump().sql, combined.dump().params]).toStrictEqual(
				sqlite
					? [
							`${compoundSql} WHERE "employees"."id" <= $1 UNION ALL ${compoundSql} WHERE "employees"."id" > $2 ORDER BY ${ordinal} DESC NULLS LAST, 1 ASC NULLS LAST`,
							[3n, 3n],
						]
					: [
							`${compoundSql} WHERE employees.id <= $1 UNION ALL ${compoundSql} WHERE employees.id > $2 ORDER BY ${field} DESC NULLS LAST, id ASC`,
							[3, 3],
						],
			);
			await expect(window.all()).resolves.toStrictEqual(
				positions.map((position, index) => ({ id: index + 1, position })),
			);
			await expect(pick.all()).resolves.toStrictEqual([
				{ team: 'a', id: winner },
			]);
			expect((await combined.all()).map(({ id }) => id)).toStrictEqual(ids);
		}
	}
});

function stagedDistinctOnSql(
	candidate: string,
	keys: readonly (number | string)[],
	order: readonly (readonly [number | string, string])[],
	outputs: readonly (string | readonly [number | string, string])[] | '*',
): string {
	const stage = '"__dbsp_order_values"';
	const slot = (key: number | string) =>
		`${stage}."${typeof key === 'number' ? `__dbsp_order_value_${key}` : key}"`;
	const terms = order.map(([key, direction]) => `${slot(key)} ${direction}`);
	const sortSlots = order.map(
		([key], index) => `${slot(key)} AS "__dbsp_order_${index}"`,
	);
	const publicSlots =
		outputs === '*'
			? [`${stage}.*`]
			: outputs.map((output, index) => {
					if (output === '*') return `${stage}.*`;
					const [key, name] =
						typeof output === 'string' ? [index, output] : output;
					return `${slot(key)} AS "${name}"`;
				});
	const rank = `"row_number"() OVER (PARTITION BY ${keys.map(slot).join(', ')} ORDER BY ${terms.join(', ')}) AS "__dbsp_rank"`;
	const ranked = `WITH ${stage} AS MATERIALIZED (${candidate}) SELECT ${[rank, ...sortSlots, ...publicSlots].join(', ')} FROM ${stage}`;
	const outerOrder = order.map(
		([, direction], index) =>
			`"__dbsp_ranked"."__dbsp_order_${index}" ${direction}`,
	);
	return `SELECT "__dbsp_ranked".* FROM (${ranked}) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY ${outerOrder.join(', ')}`;
}

it('ranks complete joined, windowed and grouped reads before paging representatives', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `CREATE TABLE teams (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
		INSERT INTO teams VALUES (1, 'red'), (2, 'blue'), (3, 'green');
		CREATE TABLE events (id INTEGER PRIMARY KEY, team INTEGER NOT NULL, bucket INTEGER NOT NULL, amount INTEGER NOT NULL, tag TEXT);
		INSERT INTO events VALUES (1, 1, 0, 2, 'a'), (2, 1, 1, 12, NULL), (3, 1, 1, 10, NULL),
			(4, 2, 0, 1, 'b'), (5, 2, 0, 1, 'b'), (6, 2, 1, 20, NULL),
			(7, 3, 0, 4, NULL), (8, 3, 1, 8, 'c'), (9, 3, 1, 9, 'c'), (10, 3, 0, 7, 'c');`;
	await client.query(setup.replaceAll('CREATE TABLE', 'CREATE TEMP TABLE'));
	database.exec(setup);
	const required = { type: 'integer', nullable: false } as const;
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		events: {
			id,
			team: required,
			bucket: required,
			amount: required,
			tag: { type: 'text', nullable: true },
		},
		teams: { id, label: 'text' },
	});
	const ranked = stagedDistinctOnSql;
	const asc = 'ASC NULLS LAST';
	const desc = 'DESC NULLS FIRST';
	const byScore = [
		[0, asc],
		[3, desc],
		[1, asc],
	] as const;
	const pgJoin =
		'FROM pg_temp.events JOIN pg_temp.teams AS d ON events.team = d.id';
	const sqliteJoin =
		'FROM "main"."events" JOIN "main"."teams" AS "d" ON "events"."team" = "d"."id"';
	const pgGroups =
		'SELECT DISTINCT ON (team) events.team, events.bucket, count(*) AS n, sum(events.amount) AS total FROM pg_temp.events GROUP BY events.team, events.bucket';
	const pgGroupOrder =
		'ORDER BY events.team ASC, total DESC, events.bucket ASC';
	const sqliteGroups =
		'SELECT "events"."team" AS "__dbsp_order_value_0", "events"."bucket" AS "__dbsp_order_value_1", "count"(*) AS "__dbsp_order_value_2", "sum"("events"."amount") AS "__dbsp_order_value_3" FROM "main"."events" GROUP BY "events"."team", "events"."bucket"';
	const groupedRank = (having = '') =>
		ranked(`${sqliteGroups}${having}`, [0], byScore, [
			'team',
			'bucket',
			'n',
			'total',
		]);
	for (const [sqlite, adapter] of [
		[
			false,
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		[true, createSqliteAdapter(database)],
	] as const) {
		const receipt = vi.fn();
		let limitCount = false;
		const hooks = createHookManager()
			.beforeQuery((context) => {
				if (limitCount && context.intent.limit === undefined)
					return { ...context, intent: { ...context.intent, limit: 2 } };
			})
			.afterQuery(({ sql, parameters }) => {
				receipt(sql, parameters);
			});
		const orm = createOrm({ schema: definition, adapter, hooks });
		const events = orm.select('events');
		const joined = events.join('teams', {
			as: 'd',
			on: eq('events.team', exprRef('teams.id')),
		});
		const peers = events.join('events', {
			as: 'peer',
			on: eq('events.team', exprRef('peer.team')),
		});
		const labels = joined
			.columns(['id', exprRef('d.label').as('label')])
			.distinctOn('d.label')
			.orderBy('d.label')
			.orderBy('events.amount', 'desc')
			.orderBy('events.id');
		const grouped = events
			.columns(['team', 'bucket', count().as('n'), sum('amount').as('total')])
			.groupBy(['team', 'bucket'])
			.distinctOn('team')
			.orderBy('team')
			.orderBy('total', 'desc')
			.orderBy('bucket');
		const position = rowNumber()
			.partitionBy('team')
			.orderBy('amount', 'desc')
			.orderBy('id')
			.as('position');
		const labelRows = [
			{ id: 6, label: 'blue' },
			{ id: 9, label: 'green' },
			{ id: 2, label: 'red' },
		];
		const labelsSql = sqlite
			? ranked(
					`SELECT "events"."amount" AS "__dbsp_order_value_2", "events"."id" AS "__dbsp_order_value_0", "d"."label" AS "__dbsp_order_value_1" ${sqliteJoin}`,
					[1],
					[
						[1, asc],
						[2, desc],
						[0, asc],
					],
					['id', 'label'],
				)
			: `SELECT DISTINCT ON (d.label) events.id, d.label AS label ${pgJoin} ORDER BY d.label ASC, events.amount DESC, events.id ASC`;
		for (const [query, sql, params, rows] of [
			[labels, labelsSql, [], labelRows],
			[
				joined
					.columns(['team', 'id'])
					.where(neq('d.label', 'red'))
					.distinctOn('team')
					.orderBy('team')
					.orderBy('events.amount', 'desc')
					.orderBy('events.id')
					.limit(1),
				sqlite
					? `${ranked(
							`SELECT "events"."amount" AS "__dbsp_order_value_2", "events"."team" AS "__dbsp_order_value_0", "events"."id" AS "__dbsp_order_value_1" ${sqliteJoin} WHERE "d"."label" <> $1`,
							[0],
							[
								[0, asc],
								[2, desc],
								[1, asc],
							],
							['team', 'id'],
						)} LIMIT 1`
					: `SELECT DISTINCT ON (team) events.team, events.id ${pgJoin} WHERE d.label <> $1 ORDER BY events.team ASC, events.amount DESC, events.id ASC LIMIT 1`,
				['red'],
				[{ team: 2, id: 6 }],
			],
			[
				peers
					.columns(['id', exprRef('peer.id').as('peer_id')])
					.distinctOn('peer.id')
					.orderBy('peer.id')
					.orderBy('events.id', 'desc')
					.limit(3),
				sqlite
					? `${ranked(
							'SELECT "events"."id" AS "__dbsp_order_value_0", "peer"."id" AS "__dbsp_order_value_1" FROM "main"."events" JOIN "main"."events" AS "peer" ON "events"."team" = "peer"."team"',
							[1],
							[
								[1, asc],
								[0, desc],
							],
							['id', 'peer_id'],
						)} LIMIT 3`
					: 'SELECT DISTINCT ON (peer.id) events.id, peer.id AS peer_id FROM pg_temp.events JOIN pg_temp.events AS peer ON events.team = peer.team ORDER BY peer.id ASC, events.id DESC LIMIT 3',
				[],
				[
					{ id: 3, peer_id: 1 },
					{ id: 3, peer_id: 2 },
					{ id: 3, peer_id: 3 },
				],
			],
			[
				joined
					.columns(['id', exprRef('bucket').as('team')])
					.distinctOn('events.team')
					.orderBy('events.team')
					.orderBy('events.amount', 'desc')
					.orderBy('events.id'),
				sqlite
					? ranked(
							`SELECT "events"."team" AS "__dbsp_order_value_2", "events"."amount" AS "__dbsp_order_value_3", "events"."id" AS "__dbsp_order_value_0", "events"."bucket" AS "__dbsp_order_value_1" ${sqliteJoin}`,
							[2],
							[
								[2, asc],
								[3, desc],
								[0, asc],
							],
							['id', 'team'],
						)
					: `SELECT DISTINCT ON (events.team) events.id, bucket AS team ${pgJoin} ORDER BY events.team ASC, events.amount DESC, events.id ASC`,
				[],
				[
					{ id: 2, team: 1 },
					{ id: 6, team: 1 },
					{ id: 9, team: 1 },
				],
			],
			[
				events
					.join('teams', {
						as: 'd',
						type: 'left',
						on: and(
							eq('events.team', exprRef('teams.id')),
							neq('teams.label', 'red'),
						),
					})
					.columns(['id', exprRef('d.label').as('label')])
					.distinctOn('events.team')
					.orderBy('events.team')
					.orderBy('events.amount', 'desc')
					.orderBy('events.id'),
				sqlite
					? ranked(
							'SELECT "events"."team" AS "__dbsp_order_value_2", "events"."amount" AS "__dbsp_order_value_3", "events"."id" AS "__dbsp_order_value_0", "d"."label" AS "__dbsp_order_value_1" FROM "main"."events" LEFT JOIN "main"."teams" AS "d" ON "events"."team" = "d"."id" AND "d"."label" <> $1',
							[2],
							[
								[2, asc],
								[3, desc],
								[0, asc],
							],
							['id', 'label'],
						)
					: 'SELECT DISTINCT ON (events.team) events.id, d.label AS label FROM pg_temp.events LEFT JOIN pg_temp.teams AS d ON events.team = d.id AND d.label <> $1 ORDER BY events.team ASC, events.amount DESC, events.id ASC',
				['red'],
				[
					{ id: 2, label: null },
					{ id: 6, label: 'blue' },
					{ id: 9, label: 'green' },
				],
			],
			[
				events
					.columns(['team', 'id', position])
					.distinctOn('team')
					.orderBy('team')
					.orderBy('position', 'desc'),
				sqlite
					? ranked(
							'SELECT "events"."team" AS "__dbsp_order_value_0", "events"."id" AS "__dbsp_order_value_1", "row_number"() OVER (PARTITION BY "events"."team" ORDER BY "events"."amount" DESC NULLS FIRST, "events"."id" ASC NULLS LAST) AS "__dbsp_order_value_2" FROM "main"."events"',
							[0],
							[
								[0, asc],
								[2, desc],
							],
							['team', 'id', 'position'],
						)
					: 'SELECT DISTINCT ON (team) events.team, events.id, row_number() OVER (PARTITION BY events.team ORDER BY events.amount DESC, events.id ASC) AS position FROM pg_temp.events ORDER BY events.team ASC, position DESC',
				[],
				[
					{ team: 1, id: 1, position: 3n },
					{ team: 2, id: 5, position: 3n },
					{ team: 3, id: 7, position: 4n },
				],
			],
			[
				grouped.offset(1).limit(1),
				sqlite
					? `${groupedRank()} LIMIT 1 OFFSET 1`
					: `${pgGroups} ${pgGroupOrder} LIMIT 1 OFFSET 1`,
				[],
				[{ team: 2, bucket: 1, n: 1n, total: 20n }],
			],
			[
				grouped.having(and(gt('n', 1), lte('total', 20))).limit(1),
				sqlite
					? `${groupedRank(' HAVING "count"(*) > $1 AND "sum"("events"."amount") <= $2')} LIMIT 1`
					: `${pgGroups} HAVING count(*) > $1 AND sum(events.amount) <= $2 ${pgGroupOrder} LIMIT 1`,
				sqlite ? [1n, 20n] : [1, 20],
				[{ team: 2, bucket: 0, n: 2n, total: 2n }],
			],
			[
				joined
					.columns(['team', 'tag', 'id'])
					.distinctOn('team', 'tag')
					.orderBy('team')
					.orderBy('tag')
					.orderBy('amount', 'desc')
					.orderBy('id'),
				sqlite
					? ranked(
							`SELECT "events"."amount" AS "__dbsp_order_value_3", "events"."team" AS "__dbsp_order_value_0", "events"."tag" AS "__dbsp_order_value_1", "events"."id" AS "__dbsp_order_value_2" ${sqliteJoin}`,
							[0, 1],
							[
								[0, asc],
								[1, asc],
								[3, desc],
								[2, asc],
							],
							['team', 'tag', 'id'],
						)
					: `SELECT DISTINCT ON (team, tag) events.team, events.tag, events.id ${pgJoin} ORDER BY events.team ASC, events.tag ASC, events.amount DESC, events.id ASC`,
				[],
				[
					{ team: 1, tag: 'a', id: 1 },
					{ team: 1, tag: null, id: 2 },
					{ team: 2, tag: 'b', id: 4 },
					{ team: 2, tag: null, id: 6 },
					{ team: 3, tag: 'c', id: 9 },
					{ team: 3, tag: null, id: 7 },
				],
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
			await expect(query.all()).resolves.toStrictEqual(rows);
		}
		for (const [window, sqlitePartition, pgPartition, expected] of [
			[
				rowNumber().partitionBy('team').orderBy('id'),
				'PARTITION BY "events"."team" ',
				'PARTITION BY events.team ',
				3n,
			],
			[rowNumber().orderBy('id'), '', '', 6n],
		] as const) {
			const query = events
				.columns(['team', 'id', window.as('position')])
				.distinctOn('team')
				.orderBy('team')
				.orderBy('amount', 'desc')
				.orderBy('id')
				.offset(1)
				.limit(1);
			const sql = sqlite
				? `${ranked(`SELECT "events"."amount" AS "__dbsp_order_value_3", "events"."team" AS "__dbsp_order_value_0", "events"."id" AS "__dbsp_order_value_1", "row_number"() OVER (${sqlitePartition}ORDER BY "events"."id" ASC NULLS LAST) AS "__dbsp_order_value_2" FROM "main"."events"`, [0], byScore, ['team', 'id', 'position'])} LIMIT 1 OFFSET 1`
				: `SELECT DISTINCT ON (team) events.team, events.id, row_number() OVER (${pgPartition}ORDER BY events.id ASC) AS position FROM pg_temp.events ORDER BY events.team ASC, events.amount DESC, events.id ASC LIMIT 1 OFFSET 1`;
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([sql, []]);
			await expect(query.all()).resolves.toStrictEqual([
				{ team: 2, id: 6, position: expected },
			]);
		}
		const countSql = (sql: string) =>
			sqlite
				? `SELECT "count"(*) AS "_count" FROM (${sql}) AS "_count_subq"`
				: `SELECT count(*) AS _count FROM (${sql}) AS _count_subq`;
		const groupedCount = sqlite
			? groupedRank(' HAVING "count"(*) > $1')
			: `${pgGroups} HAVING count(*) > $1 ${pgGroupOrder}`;
		const havingParams = sqlite ? [1n] : [1];
		receipt.mockClear();
		await expect(
			grouped.having(gt('n', 1)).paginate({ page: 2, perPage: 1 }),
		).resolves.toStrictEqual({
			data: [{ team: 2, bucket: 0, n: 2n, total: 2n }],
			pagination: {
				page: 2,
				perPage: 1,
				total: 3,
				totalPages: 3,
				hasNextPage: true,
				hasPrevPage: true,
			},
		});
		expect(receipt.mock.calls).toStrictEqual([
			[`${groupedCount} LIMIT 1 OFFSET 1`, havingParams],
			[countSql(groupedCount), havingParams],
		]);
		const joinedCount = sqlite
			? ranked(
					`SELECT "events"."team" AS "__dbsp_order_value_0", "events"."id" AS "__dbsp_order_value_1" ${sqliteJoin}`,
					[0],
					[
						[0, asc],
						[1, asc],
					],
					['team', 'id'],
				)
			: `SELECT DISTINCT ON (team) events.team, events.id ${pgJoin} ORDER BY events.team ASC, events.id ASC`;
		const countedJoin = joined
			.columns(['team', 'id'])
			.distinctOn('team')
			.orderBy('team')
			.orderBy('events.id');
		limitCount = true;
		receipt.mockClear();
		await expect(
			countedJoin.paginate({ page: 1, perPage: 1 }),
		).resolves.toStrictEqual({
			data: [{ team: 1, id: 1 }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 2,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
		expect(receipt.mock.calls).toStrictEqual([
			[`${joinedCount} LIMIT 1 OFFSET 0`, []],
			[countSql(`${joinedCount} LIMIT 2`), []],
		]);
		limitCount = false;
		const ungrouped = events
			.columns(['bucket', count().as('n')])
			.groupBy(['bucket'])
			.distinctOn('team');
		const wrongRange = peers
			.columns(['id'])
			.distinctOn('peer.id')
			.orderBy('events.id');
		const wrongWindowKey = events
			.columns(['id', rowNumber().orderBy('id').as('team')])
			.distinctOn('events.team')
			.orderBy('team');
		const shadowedKey = events
			.columns(['id', rowNumber().orderBy('id').as('team')])
			.distinctOn('team')
			.orderBy('events.team');
		await expect(ungrouped.all()).rejects.toThrow(
			sqlite
				? /Include "team" in groupBy/
				: /must appear in the GROUP BY clause/,
		);
		await expect(wrongRange.all()).rejects.toThrow(
			sqlite ? /columns first in ORDER BY/ : /must match initial ORDER BY/,
		);
		await expect(wrongWindowKey.all()).rejects.toThrow(
			sqlite
				? /Qualify both the keys and the matching ORDER BY columns/
				: /must match initial ORDER BY/,
		);
		await expect(shadowedKey.all()).rejects.toThrow(
			sqlite
				? /Qualify the DISTINCT ON key that shares an output name/
				: /must match initial ORDER BY/,
		);
		const qualifiedWindowKey = events
			.columns(['id', rowNumber().orderBy('id').as('events.team')])
			.distinctOn('events.team')
			.orderBy(exprRef('events.team'))
			.orderBy('id');
		const qualifiedWindowSql = sqlite
			? ranked(
					'SELECT "events"."team" AS "__dbsp_order_value_2", "events"."id" AS "__dbsp_order_value_0", "row_number"() OVER (ORDER BY "events"."id" ASC NULLS LAST) AS "__dbsp_order_value_1" FROM "main"."events"',
					[2],
					[
						[2, asc],
						[0, asc],
					],
					['id', 'events.team'],
				)
			: 'SELECT DISTINCT ON (events.team) events.id, row_number() OVER (ORDER BY events.id ASC) AS "events.team" FROM pg_temp.events ORDER BY events.team ASC, events.id ASC';
		const dump = qualifiedWindowKey.dump();
		expect([dump.sql, dump.params]).toStrictEqual([qualifiedWindowSql, []]);
		await expect(qualifiedWindowKey.all()).resolves.toStrictEqual([
			{ id: 1, 'events.team': 1n },
			{ id: 4, 'events.team': 4n },
			{ id: 7, 'events.team': 7n },
		]);
		await expect(countedJoin.cursorPaginate({ limit: 1 })).rejects.toThrow(
			/DISTINCT ON cannot preserve representatives/,
		);
		if (sqlite) {
			const homonymous = peers
				.columns([
					exprRef('events.id').as('rootId'),
					exprRef('peer.id').as('id'),
				])
				.where(
					and(
						neq('events.id', exprRef('peer.id')),
						inArray('events.id', [1, 2]),
						inArray('peer.id', [1, 2]),
					),
				)
				.distinctOn('events.id', 'peer.id')
				.limit(1);
			await expect(
				homonymous.orderBy('id').orderBy(exprRef('events.id')).all(),
			).rejects.toThrow(/Use orderBy\(exprRef/);
			await expect(
				homonymous
					.orderBy(exprRef('events.id'))
					.orderBy(exprRef('peer.id'))
					.all(),
			).resolves.toStrictEqual([{ rootId: 1, id: 2 }]);
			await expect(
				homonymous
					.orderBy(exprRef('peer.id'))
					.orderBy(exprRef('events.id'))
					.all(),
			).resolves.toStrictEqual([{ rootId: 2, id: 1 }]);
			for (const alias of ['team', 'events.team']) {
				const shadow = joined
					.columns(['id', exprRef('bucket').as(alias)])
					.where(inArray('events.id', [2, 4]))
					.distinctOn('events.team', 'events.bucket');
				await expect(
					shadow
						.orderBy(alias)
						.orderBy(exprRef('events.team'))
						.orderBy('events.id')
						.limit(1)
						.all(),
				).rejects.toThrow(/Use orderBy\(exprRef/);
				const explicit = shadow
					.orderBy(exprRef('events.team'))
					.orderBy(exprRef('events.bucket'))
					.orderBy('events.id')
					.limit(1);
				const dump = explicit.dump();
				const sql = ranked(
					`SELECT "events"."team" AS "__dbsp_order_value_2", "events"."id" AS "__dbsp_order_value_0", "events"."bucket" AS "__dbsp_order_value_1" ${sqliteJoin} WHERE "events"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1))`,
					[2, 1],
					[
						[2, asc],
						[1, asc],
						[0, asc],
					],
					['id', alias],
				);
				expect([dump.sql, dump.params]).toStrictEqual([
					`${sql} LIMIT 1`,
					['["2","4"]'],
				]);
				await expect(explicit.all()).resolves.toStrictEqual([
					{ id: 2, [alias]: 1 },
				]);
			}
			const streamed = [];
			const onStart = vi.fn();
			for await (const row of labels.stream({ chunkSize: 1, onStart }))
				streamed.push(row);
			expect(streamed).toStrictEqual(labelRows);
			expect(onStart).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ sql: labelsSql, params: [] }),
			);
		}
		const assigned = batchValues([[1, 2]], ['team'], ['integer'], {
			alias: 'assigned',
		});
		const rankedInputs = batchValues(
			[
				[1, 1, 1, 2],
				[0, 0, 1, 0],
				[11, 12, 13, 14],
			],
			['team', 'bucket', 'id'],
			['integer', 'integer', 'integer'],
			{ alias: 'assigned' },
		);
		const pgBatch =
			'(SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS team, pg_catalog.unnest(CAST($2 AS integer[])) AS bucket, pg_catalog.unnest(CAST($3 AS integer[])) AS id) AS assigned';
		const sqliteBatch =
			'(SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "team", CAST("__dbsp_batch_rows"."value" ->> 1 AS INTEGER) AS "bucket", CAST("__dbsp_batch_rows"."value" ->> 2 AS INTEGER) AS "id" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "assigned"';
		const batchParams = sqlite
			? ['[["1","0","11"],["1","0","12"],["1","1","13"],["2","0","14"]]']
			: [
					[1, 1, 1, 2],
					[0, 0, 1, 0],
					[11, 12, 13, 14],
				];
		for (const [query, sql, params, rows] of [
			[
				events
					.join(assigned, { on: eq('events.team', exprRef('assigned.team')) })
					.columns(['team', 'id'])
					.distinctOn('events.team')
					.orderBy('events.team')
					.orderBy('events.amount', 'desc')
					.orderBy('events.id'),
				sqlite
					? ranked(
							'SELECT "events"."amount" AS "__dbsp_order_value_2", "events"."team" AS "__dbsp_order_value_0", "events"."id" AS "__dbsp_order_value_1" FROM "main"."events" JOIN (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "team" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "assigned" ON "events"."team" = "assigned"."team"',
							[0],
							[
								[0, asc],
								[2, desc],
								[1, asc],
							],
							['team', 'id'],
						)
					: 'SELECT DISTINCT ON (events.team) events.team, events.id FROM pg_temp.events JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS team) AS assigned ON events.team = assigned.team ORDER BY events.team ASC, events.amount DESC, events.id ASC',
				sqlite ? ['[["1"],["2"]]'] : [[1, 2]],
				[
					{ team: 1, id: 2 },
					{ team: 2, id: 6 },
				],
			],
			[
				orm
					.from(rankedInputs)
					.columns(['team', 'bucket', count().as('n')])
					.groupBy(['team', 'bucket'])
					.distinctOn('assigned.team')
					.orderBy('assigned.team')
					.orderBy('n', 'desc')
					.orderBy('assigned.bucket'),
				sqlite
					? ranked(
							`SELECT "assigned"."team" AS "__dbsp_order_value_0", "assigned"."bucket" AS "__dbsp_order_value_1", "count"(*) AS "__dbsp_order_value_2" FROM ${sqliteBatch} GROUP BY "assigned"."team", "assigned"."bucket"`,
							[0],
							[
								[0, asc],
								[2, desc],
								[1, asc],
							],
							['team', 'bucket', 'n'],
						)
					: `SELECT DISTINCT ON (assigned.team) assigned.team, assigned.bucket, count(*) AS n FROM ${pgBatch} GROUP BY assigned.team, assigned.bucket ORDER BY assigned.team ASC, n DESC, assigned.bucket ASC`,
				batchParams,
				[
					{ team: 1, bucket: 0, n: 2n },
					{ team: 2, bucket: 0, n: 1n },
				],
			],
			[
				orm
					.from(rankedInputs)
					.columns([
						'team',
						'id',
						rowNumber().orderBy('assigned.id').as('position'),
					])
					.distinctOn('assigned.team')
					.orderBy('assigned.team')
					.orderBy('assigned.id', 'desc'),
				sqlite
					? ranked(
							`SELECT "assigned"."team" AS "__dbsp_order_value_0", "assigned"."id" AS "__dbsp_order_value_1", "row_number"() OVER (ORDER BY "assigned"."id" ASC NULLS LAST) AS "__dbsp_order_value_2" FROM ${sqliteBatch}`,
							[0],
							[
								[0, asc],
								[1, desc],
							],
							['team', 'id', 'position'],
						)
					: `SELECT DISTINCT ON (assigned.team) assigned.team, assigned.id, row_number() OVER (ORDER BY assigned.id ASC) AS position FROM ${pgBatch} ORDER BY assigned.team ASC, assigned.id DESC`,
				batchParams,
				[
					{ team: 1, id: 13, position: 3n },
					{ team: 2, id: 14, position: 4n },
				],
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
			await expect(query.all()).resolves.toStrictEqual(rows);
		}
	}
});

it('shares the completed view values across the rank, ordering and public projection', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const calls = new Map<string, number>();
	database.function('observed_value', (value, mode) => {
		const key = `${mode}:${value}`;
		const ordinal = (calls.get(key) ?? 0) + 1;
		calls.set(key, ordinal);
		const id = Number(value);
		if (mode === 'key') return BigInt(ordinal === 1 ? 0 : id);
		return BigInt(ordinal === 1 ? id : -id);
	});
	database.exec(`CREATE TABLE input (id INTEGER PRIMARY KEY, team INTEGER NOT NULL);
		INSERT INTO input VALUES (1, 1), (2, 1), (3, 2), (4, 2);
		CREATE VIEW observed AS SELECT id, team, observed_value(id, 'key') AS k,
			observed_value(id, 'score') AS score FROM input;`);
	const id = { type: 'integer', primaryKey: true } as const;
	const integer = { type: 'integer', nullable: false } as const;
	const definition = schema({
		input: { id, team: integer },
		observed: { id, team: integer, k: integer, score: integer },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const joined = orm
		.select('input')
		.join('observed', { as: 'v', on: eq('input.id', exprRef('observed.id')) });
	const byKey = joined.distinctOn('v.k').orderBy('v.k').orderBy('input.id');
	const wildcard = orm
		.select('observed')
		.join('input', { as: 'real', on: eq('observed.id', exprRef('input.id')) })
		.distinctOn('observed.k')
		.orderBy('observed.k')
		.orderBy('observed.id');
	const aliasedWildcard = wildcard.columns([
		exprRef('observed.k').as('namedKey'),
		'*',
		exprRef('real.team').as('inputTeam'),
		exprRef('observed.k').as('copiedKey'),
	]);
	const joinSql =
		'FROM "main"."input" JOIN "main"."observed" AS "v" ON "input"."id" = "v"."id"';
	const asc = 'ASC NULLS LAST';
	const orderByKey = [
		[1, asc],
		[0, asc],
	] as const;
	const keyCalls = { 'key:1': 1, 'key:2': 1, 'key:3': 1, 'key:4': 1 };
	const scoreCalls = { 'score:1': 1, 'score:2': 1, 'score:3': 1, 'score:4': 1 };
	for (const [query, sql, rows, expectedCalls] of [
		[
			byKey.columns(['id', exprRef('v.k').as('k')]),
			stagedDistinctOnSql(
				`SELECT "input"."id" AS "__dbsp_order_value_0", "v"."k" AS "__dbsp_order_value_1" ${joinSql}`,
				[1],
				orderByKey,
				['id', 'k'],
			),
			[{ id: 1, k: 0 }],
			keyCalls,
		],
		[
			byKey.columns(['id']),
			stagedDistinctOnSql(
				`SELECT "v"."k" AS "__dbsp_order_value_1", "input"."id" AS "__dbsp_order_value_0" ${joinSql}`,
				[1],
				orderByKey,
				['id'],
			),
			[{ id: 1 }],
			keyCalls,
		],
		[
			joined
				.columns(['id', 'team', exprRef('v.score').as('score')])
				.distinctOn('input.team')
				.orderBy('input.team')
				.orderBy('v.score', 'desc')
				.orderBy('input.id'),
			stagedDistinctOnSql(
				`SELECT "input"."id" AS "__dbsp_order_value_0", "input"."team" AS "__dbsp_order_value_1", "v"."score" AS "__dbsp_order_value_2" ${joinSql}`,
				[1],
				[
					[1, asc],
					[2, 'DESC NULLS FIRST'],
					[0, asc],
				],
				['id', 'team', 'score'],
			),
			[
				{ id: 2, team: 1, score: 2 },
				{ id: 4, team: 2, score: 4 },
			],
			scoreCalls,
		],
		[
			wildcard,
			stagedDistinctOnSql(
				'SELECT "observed".* FROM "main"."observed" JOIN "main"."input" AS "real" ON "observed"."id" = "real"."id"',
				['k'],
				[
					['k', asc],
					['id', asc],
				],
				'*',
			),
			[{ id: 1, team: 1, k: 0, score: 1 }],
			{ ...keyCalls, ...scoreCalls },
		],
		[
			aliasedWildcard,
			stagedDistinctOnSql(
				'SELECT "real"."team" AS "__dbsp_order_value_2", "observed".* FROM "main"."observed" JOIN "main"."input" AS "real" ON "observed"."id" = "real"."id"',
				['k'],
				[
					['k', asc],
					['id', asc],
				],
				[['k', 'namedKey'], '*', 'inputTeam', ['k', 'copiedKey']],
			),
			[
				{
					namedKey: 0,
					id: 1,
					team: 1,
					k: 0,
					score: 1,
					inputTeam: 1,
					copiedKey: 0,
				},
			],
			{ ...keyCalls, ...scoreCalls },
		],
	] as const) {
		calls.clear();
		const dump = query.dump();
		expect([dump.sql, dump.params]).toStrictEqual([sql, []]);
		await expect(query.all()).resolves.toStrictEqual(rows);
		expect(Object.fromEntries(calls)).toStrictEqual(expectedCalls);
		if (query === aliasedWildcard) {
			calls.clear();
			const streamed = [];
			for await (const row of query.stream()) streamed.push(row);
			expect(streamed).toStrictEqual(rows);
			expect(Object.keys(streamed[0] ?? {})).toStrictEqual([
				'namedKey',
				'id',
				'team',
				'k',
				'score',
				'inputTeam',
				'copiedKey',
			]);
			expect(Object.fromEntries(calls)).toStrictEqual(expectedCalls);
		}
	}
});

it('shares resolved rank columns across equivalent projections and sort keys', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const calls = new Map<number, number>();
	database.function('probe_rank_value', (value, mode) => {
		const id = Number(value);
		const ordinal = (calls.get(id) ?? 0) + 1;
		calls.set(id, ordinal);
		if (mode === 'group') return ordinal === 1 ? (BigInt(id) + 1n) / 2n : 0n;
		return BigInt(ordinal === 1 ? id : -id);
	});
	database.exec(`CREATE TABLE raw (id INTEGER); INSERT INTO raw VALUES (1), (2), (3), (4);
		CREATE VIEW observed AS SELECT id, probe_rank_value(id, 'group') AS k FROM raw;
		CREATE TABLE participants (id INTEGER, team INTEGER); INSERT INTO participants VALUES (1, 1), (2, 1);
		CREATE VIEW scored AS SELECT id, team, probe_rank_value(id, 'score') AS k FROM participants;`);
	const definition = schema({
		observed: { id: 'integer', k: 'integer' },
		scored: { id: 'integer', team: 'integer', k: 'integer' },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const grouped = orm
		.select('observed')
		.columns([exprRef('k').as('key'), count().as('n')])
		.groupBy(['k']);
	await expect(grouped.all()).resolves.toStrictEqual([
		{ key: 1, n: 2n },
		{ key: 2, n: 2n },
	]);
	const ranked = grouped.distinctOn('k').orderBy('k').orderBy('n');
	const projected = grouped
		.columns([
			exprRef('k').as('key'),
			exprRef('observed.k').as('qualified'),
			count().as('n'),
		])
		.distinctOn('observed.k')
		.orderBy(exprRef('observed.k'))
		.orderBy('n');
	const sorted = orm
		.select('scored')
		.columns(['id', 'team', exprRef('k').as('shown'), count().as('n')])
		.groupBy(['id', 'team', 'k'])
		.distinctOn('team')
		.orderBy('team')
		.orderBy('scored.k', 'desc');
	const projectedSort = sorted.columns([
		'id',
		'team',
		exprRef('k').as('shown'),
		exprRef('scored.k').as('qualified'),
		count().as('n'),
	]);
	for (const [query, sql, rows, observed] of [
		[
			ranked,
			stagedDistinctOnSql(
				'SELECT "k" AS "__dbsp_order_value_0", "count"(*) AS "__dbsp_order_value_1" FROM "main"."observed" GROUP BY "observed"."k"',
				[0],
				[
					[0, 'ASC NULLS LAST'],
					[1, 'ASC NULLS LAST'],
				],
				['key', 'n'],
			),
			[
				{ key: 1, n: 2n },
				{ key: 2, n: 2n },
			],
			[
				[1, 1],
				[2, 1],
				[3, 1],
				[4, 1],
			],
		],
		[
			projected,
			stagedDistinctOnSql(
				'SELECT "k" AS "__dbsp_order_value_0", "count"(*) AS "__dbsp_order_value_2" FROM "main"."observed" GROUP BY "observed"."k"',
				[0],
				[
					[0, 'ASC NULLS LAST'],
					[2, 'ASC NULLS LAST'],
				],
				['key', [0, 'qualified'], 'n'],
			),
			[
				{ key: 1, qualified: 1, n: 2n },
				{ key: 2, qualified: 2, n: 2n },
			],
			[
				[1, 1],
				[2, 1],
				[3, 1],
				[4, 1],
			],
		],
		[
			sorted,
			stagedDistinctOnSql(
				'SELECT "scored"."id" AS "__dbsp_order_value_0", "scored"."team" AS "__dbsp_order_value_1", "k" AS "__dbsp_order_value_2", "count"(*) AS "__dbsp_order_value_3" FROM "main"."scored" GROUP BY "scored"."id", "scored"."team", "scored"."k"',
				[1],
				[
					[1, 'ASC NULLS LAST'],
					[2, 'DESC NULLS FIRST'],
				],
				['id', 'team', 'shown', 'n'],
			),
			[{ id: 2, team: 1, shown: 2, n: 1n }],
			[
				[1, 1],
				[2, 1],
			],
		],
		[
			projectedSort,
			stagedDistinctOnSql(
				'SELECT "scored"."id" AS "__dbsp_order_value_0", "scored"."team" AS "__dbsp_order_value_1", "k" AS "__dbsp_order_value_2", "count"(*) AS "__dbsp_order_value_4" FROM "main"."scored" GROUP BY "scored"."id", "scored"."team", "scored"."k"',
				[1],
				[
					[1, 'ASC NULLS LAST'],
					[2, 'DESC NULLS FIRST'],
				],
				['id', 'team', 'shown', [2, 'qualified'], 'n'],
			),
			[{ id: 2, team: 1, shown: 2, qualified: 2, n: 1n }],
			[
				[1, 1],
				[2, 1],
			],
		],
	] as const) {
		calls.clear();
		await expect(query.all()).resolves.toStrictEqual(rows);
		expect(calls).toStrictEqual(new Map(observed));
		const dump = query.dump();
		expect([dump.sql, dump.params]).toStrictEqual([sql, []]);
	}
});

function composedRankSql(
	body: string,
	outputs: readonly string[],
	order: string,
	rank = '__dbsp_rank',
): string {
	const selected = outputs
		.map((field) => `"__dbsp_ranked"."${field}" AS "${field}"`)
		.join(', ');
	return `SELECT ${selected} FROM (${body}) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."${rank}" = 1 ORDER BY ${order}`;
}

async function rankedCompositionFixture() {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `CREATE TABLE teams (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
		INSERT INTO teams VALUES (1, 'red'), (2, 'blue'), (3, 'green');
		CREATE TABLE events (id INTEGER PRIMARY KEY, team INTEGER NOT NULL, amount INTEGER NOT NULL);
		INSERT INTO events VALUES (1,1,2), (2,1,12), (3,1,10), (4,2,1), (5,2,1), (6,2,20), (7,3,4), (8,3,8), (9,3,9), (10,3,7);
		ALTER TABLE events ADD COLUMN priority INTEGER DEFAULT 1;
		UPDATE events SET priority=NULL WHERE id=6;
		ALTER TABLE events ADD COLUMN exact BIGINT;
		UPDATE events SET exact=9007199254740992 + amount;`;
	await client.query(setup.replaceAll('CREATE TABLE', 'CREATE TEMP TABLE'));
	database.exec(setup);
	const id = { type: 'integer', primaryKey: true } as const;
	const integer = { type: 'integer', nullable: false } as const;
	const definition = schema({
		events: {
			id,
			team: integer,
			amount: integer,
			priority: { type: 'integer', nullable: true },
			exact: { type: 'bigint', nullable: false },
		},
		teams: { id, label: 'text' },
	});
	return { client, database, definition };
}

it('composes ranked named producers and receivers with only public output columns', async () => {
	const { client, database, definition } = await rankedCompositionFixture();
	const prepares = vi.spyOn(database, 'prepare');
	const outerOrder =
		'"__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST, "__dbsp_ranked"."__dbsp_order_2" ASC NULLS LAST';
	const rankEvents =
		'SELECT "row_number"() OVER (PARTITION BY "events"."team" ORDER BY "events"."team" ASC NULLS LAST, "events"."amount" DESC NULLS FIRST, "events"."id" ASC NULLS LAST) AS "__dbsp_rank", "events"."team" AS "__dbsp_order_0", "events"."amount" AS "__dbsp_order_1", "events"."id" AS "__dbsp_order_2"';
	const sqliteEventColumns = ['team', 'id', 'amount'];
	const sqliteSourceView =
		'SELECT "events"."team", "events"."id", "events"."amount" FROM "main"."events" WHERE "events"."amount" > $1';
	const sqliteJoinedCandidate =
		'WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "events"."amount" AS "__dbsp_order_value_2", "events"."id" AS "__dbsp_order_value_0", "d"."label" AS "__dbsp_order_value_1" FROM "main"."events" JOIN "main"."teams" AS "d" ON "events"."team" = "d"."id" WHERE "d"."label" <> $1)';
	const sqliteJoinedResult =
		'SELECT "row_number"() OVER (PARTITION BY "__dbsp_order_values"."__dbsp_order_value_1" ORDER BY "__dbsp_order_values"."__dbsp_order_value_1" ASC NULLS LAST, "__dbsp_order_values"."__dbsp_order_value_2" DESC NULLS FIRST, "__dbsp_order_values"."__dbsp_order_value_0" ASC NULLS LAST) AS "__dbsp_rank", "__dbsp_order_values"."__dbsp_order_value_1" AS "__dbsp_order_0", "__dbsp_order_values"."__dbsp_order_value_2" AS "__dbsp_order_1", "__dbsp_order_values"."__dbsp_order_value_0" AS "__dbsp_order_2", "__dbsp_order_values"."__dbsp_order_value_0" AS "id", "__dbsp_order_values"."__dbsp_order_value_1" AS "label" FROM "__dbsp_order_values"';
	const sqliteWindowCandidate =
		'WITH "__dbsp_order_values_" AS MATERIALIZED (SELECT "__DBSP_ORDER_VALUES"."amount" AS "__dbsp_order_value_3", "__DBSP_ORDER_VALUES"."team" AS "__dbsp_order_value_0", "__DBSP_ORDER_VALUES"."id" AS "__dbsp_order_value_1", "row_number"() OVER (ORDER BY "__DBSP_ORDER_VALUES"."id" ASC NULLS LAST) AS "__dbsp_order_value_2" FROM "__DBSP_ORDER_VALUES" WHERE "__DBSP_ORDER_VALUES"."team" <> $2)';
	const sqliteWindowResult =
		'SELECT "row_number"() OVER (PARTITION BY "__dbsp_order_values_"."__dbsp_order_value_0" ORDER BY "__dbsp_order_values_"."__dbsp_order_value_0" ASC NULLS LAST, "__dbsp_order_values_"."__dbsp_order_value_3" DESC NULLS FIRST, "__dbsp_order_values_"."__dbsp_order_value_1" ASC NULLS LAST) AS "__dbsp_rank", "__dbsp_order_values_"."__dbsp_order_value_0" AS "__dbsp_order_0", "__dbsp_order_values_"."__dbsp_order_value_3" AS "__dbsp_order_1", "__dbsp_order_values_"."__dbsp_order_value_1" AS "__dbsp_order_2", "__dbsp_order_values_"."__dbsp_order_value_0" AS "team", "__dbsp_order_values_"."__dbsp_order_value_1" AS "id", "__dbsp_order_values_"."__dbsp_order_value_2" AS "position" FROM "__dbsp_order_values_"';
	const sqliteAggregate =
		'WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "events"."team" AS "__dbsp_order_value_1", "count"(*) AS "__dbsp_order_value_0" FROM "main"."events" GROUP BY "events"."team") SELECT "row_number"() OVER (PARTITION BY "__dbsp_order_values"."__dbsp_order_value_1" ORDER BY "__dbsp_order_values"."__dbsp_order_value_1" ASC NULLS LAST) AS "__dbsp_rank", "__dbsp_order_values"."__dbsp_order_value_1" AS "__dbsp_order_0", "__dbsp_order_values"."__dbsp_order_value_0" AS "n" FROM "__dbsp_order_values"';
	for (const [sqlite, adapter] of [
		[
			false,
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		[true, createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const events = orm.select('events');
		const columns = events.columns(['team', 'id', 'amount']);
		const producer = columns
			.where(gte('amount', 5))
			.distinctOn('team')
			.orderBy('team')
			.orderBy('amount', 'desc')
			.orderBy('id');
		const visible = columns.where(gt('amount', 1));
		const aggregate = events
			.columns([])
			.groupBy(['team'])
			.count({ as: 'n' })
			.distinctOn('events.team')
			.orderBy(exprRef('events.team'));
		const qualified = events
			.columns([exprRef('events.id'), exprRef('amount').as('events.id')])
			.where(gte('amount', 5))
			.distinctOn('events.team')
			.orderBy(exprRef('events.team'))
			.orderBy(exprRef('events.amount'), 'desc')
			.orderBy(exprRef('events.id'));
		const joined = events
			.join('teams', { as: 'd', on: eq('events.team', exprRef('teams.id')) })
			.columns([exprRef('events.id').as('id'), exprRef('d.label').as('label')])
			.where(neq('d.label', 'red'))
			.distinctOn('d.label')
			.orderBy('d.label')
			.orderBy('events.amount', 'desc')
			.orderBy('events.id');
		const aliases = events
			.columns([
				'team',
				'id',
				exprRef('amount').as('__DBSP_RANK'),
				exprRef('id').as('__DBSP_ORDER_0'),
			])
			.distinctOn('team')
			.orderBy('team')
			.orderBy('amount', 'desc')
			.orderBy('id');
		for (const [query, sql, params, rows] of [
			[
				orm
					.withCte('counts')
					.as(aggregate)
					.query((from) => from.select('counts').columns(['n']).orderBy('n')),
				sqlite
					? `WITH "counts" AS (${composedRankSql(sqliteAggregate, ['n'], '"__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST')}) SELECT "counts"."n" FROM "counts" ORDER BY "counts"."n" ASC NULLS LAST`
					: 'WITH counts AS (SELECT DISTINCT ON (events.team) count(*) AS n FROM pg_temp.events GROUP BY events.team ORDER BY events.team ASC) SELECT counts.n FROM counts ORDER BY counts.n ASC',
				[],
				[{ n: 3n }, { n: 3n }, { n: 4n }],
			],
			[
				orm
					.withCte('winners')
					.as(qualified)
					.query((from) =>
						from.select('winners').orderBy(exprRef('winners.events.id')),
					),
				sqlite
					? `WITH "winners" AS (${composedRankSql(`${rankEvents}, "events"."id", "amount" AS "events.id" FROM "main"."events" WHERE "events"."amount" >= $1`, ['id', 'events.id'], outerOrder)}) SELECT "winners"."id", "winners"."events.id" FROM "winners" ORDER BY "winners"."events.id" ASC NULLS LAST`
					: 'WITH winners AS (SELECT DISTINCT ON (events.team) events.id, amount AS "events.id" FROM pg_temp.events WHERE events.amount >= $1 ORDER BY events.team ASC, events.amount DESC, events.id ASC) SELECT winners.* FROM winners ORDER BY winners."events.id" ASC',
				sqlite ? [5n] : [5],
				[
					{ id: 9, 'events.id': 9 },
					{ id: 2, 'events.id': 12 },
					{ id: 6, 'events.id': 20 },
				],
			],
			[
				orm
					.withCte('winners')
					.as(producer)
					.query((from) =>
						from
							.select('winners')
							.columns(['team', 'id', 'amount'])
							.where(gt('id', 2))
							.orderBy('id'),
					),
				sqlite
					? `WITH "winners" AS (${composedRankSql(`${rankEvents}, "events"."team", "events"."id", "events"."amount" FROM "main"."events" WHERE "events"."amount" >= $1`, sqliteEventColumns, outerOrder)}) SELECT "winners"."team", "winners"."id", "winners"."amount" FROM "winners" WHERE "winners"."id" > $2 ORDER BY "winners"."id" ASC NULLS LAST`
					: 'WITH winners AS (SELECT DISTINCT ON (team) events.team, events.id, events.amount FROM pg_temp.events WHERE events.amount >= $1 ORDER BY events.team ASC, events.amount DESC, events.id ASC) SELECT winners.team, winners.id, winners.amount FROM winners WHERE winners.id > $2 ORDER BY winners.id ASC',
				sqlite ? [5n, 2n] : [5, 2],
				[
					{ team: 2, id: 6, amount: 20 },
					{ team: 3, id: 9, amount: 9 },
				],
			],
			[
				orm
					.withCte('visible')
					.as(visible)
					.query((from) =>
						from
							.select('visible')
							.columns(['team', 'id', 'amount'])
							.where(neq('team', 1))
							.distinctOn('team')
							.orderBy('team')
							.orderBy('amount', 'desc')
							.orderBy('id')
							.limit(1),
					),
				sqlite
					? `WITH "visible" AS (${sqliteSourceView}) ${composedRankSql('SELECT "row_number"() OVER (PARTITION BY "visible"."team" ORDER BY "visible"."team" ASC NULLS LAST, "visible"."amount" DESC NULLS FIRST, "visible"."id" ASC NULLS LAST) AS "__dbsp_rank", "visible"."team" AS "__dbsp_order_0", "visible"."amount" AS "__dbsp_order_1", "visible"."id" AS "__dbsp_order_2", "visible"."team", "visible"."id", "visible"."amount" FROM "visible" WHERE "visible"."team" <> $2', sqliteEventColumns, outerOrder)} LIMIT 1`
					: 'WITH visible AS (SELECT events.team, events.id, events.amount FROM pg_temp.events WHERE events.amount > $1) SELECT DISTINCT ON (team) visible.team, visible.id, visible.amount FROM visible WHERE visible.team <> $2 ORDER BY visible.team ASC, visible.amount DESC, visible.id ASC LIMIT 1',
				sqlite ? [1n, 1n] : [1, 1],
				[{ team: 2, id: 6, amount: 20 }],
			],
			[
				orm
					.withCte('__DBSP_ORDER_VALUES')
					.as(visible)
					.query((from) =>
						from
							.select('__DBSP_ORDER_VALUES')
							.columns(['team', 'id', rowNumber().orderBy('id').as('position')])
							.where(neq('team', 3))
							.distinctOn('team')
							.orderBy('team')
							.orderBy('amount', 'desc')
							.orderBy('id'),
					),
				sqlite
					? `WITH "__DBSP_ORDER_VALUES" AS (${sqliteSourceView}) ${composedRankSql(`${sqliteWindowCandidate} ${sqliteWindowResult}`, ['team', 'id', 'position'], outerOrder)}`
					: 'WITH "__DBSP_ORDER_VALUES" AS (SELECT events.team, events.id, events.amount FROM pg_temp.events WHERE events.amount > $1) SELECT DISTINCT ON (team) "__DBSP_ORDER_VALUES".team, "__DBSP_ORDER_VALUES".id, row_number() OVER (ORDER BY "__DBSP_ORDER_VALUES".id ASC) AS position FROM "__DBSP_ORDER_VALUES" WHERE "__DBSP_ORDER_VALUES".team <> $2 ORDER BY "__DBSP_ORDER_VALUES".team ASC, "__DBSP_ORDER_VALUES".amount DESC, "__DBSP_ORDER_VALUES".id ASC',
				sqlite ? [1n, 3n] : [1, 3],
				[
					{ team: 1, id: 2, position: 2n },
					{ team: 2, id: 6, position: 4n },
				],
			],
			[
				orm
					.withCte('incoming')
					.fromUnnest(
						{ id: [1, 2, 3, 4], team: [1, 1, 2, 2], score: [1, 8, 2, 9] },
						{ id: 'int4', team: 'int4', score: 'int4' },
					)
					.query((from) =>
						from
							.select('incoming')
							.columns(['team', 'id', 'score'])
							.where(gt('score', 1))
							.distinctOn('team')
							.orderBy('team')
							.orderBy('score', 'desc')
							.orderBy('id'),
					),
				sqlite
					? `WITH "incoming" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", CAST("__dbsp_batch_rows"."value" ->> 1 AS INTEGER) AS "team", CAST("__dbsp_batch_rows"."value" ->> 2 AS INTEGER) AS "score" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") ${composedRankSql('SELECT "row_number"() OVER (PARTITION BY "incoming"."team" ORDER BY "incoming"."team" ASC NULLS LAST, "incoming"."score" DESC NULLS FIRST, "incoming"."id" ASC NULLS LAST) AS "__dbsp_rank", "incoming"."team" AS "__dbsp_order_0", "incoming"."score" AS "__dbsp_order_1", "incoming"."id" AS "__dbsp_order_2", "incoming"."team", "incoming"."id", "incoming"."score" FROM "incoming" WHERE "incoming"."score" > $2', ['team', 'id', 'score'], outerOrder)}`
					: 'WITH incoming AS (SELECT t.id AS id, t.team AS team, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS team, pg_catalog.unnest(CAST($3 AS int4[])) AS score) AS t) SELECT DISTINCT ON (team) incoming.team, incoming.id, incoming.score FROM incoming WHERE incoming.score > $4 ORDER BY incoming.team ASC, incoming.score DESC, incoming.id ASC',
				sqlite
					? ['[["1","1","1"],["2","1","8"],["3","2","2"],["4","2","9"]]', 1n]
					: [[1, 2, 3, 4], [1, 1, 2, 2], [1, 8, 2, 9], 1],
				[
					{ team: 1, id: 2, score: 8 },
					{ team: 2, id: 4, score: 9 },
				],
			],
			[
				orm
					.withCte('winners')
					.as(joined)
					.query((from) =>
						from
							.select('winners')
							.columns(['id', 'label'])
							.where(gt('id', 5))
							.orderBy('id'),
					),
				sqlite
					? `WITH "winners" AS (${composedRankSql(`${sqliteJoinedCandidate} ${sqliteJoinedResult}`, ['id', 'label'], outerOrder)}) SELECT "winners"."id", "winners"."label" FROM "winners" WHERE "winners"."id" > $2 ORDER BY "winners"."id" ASC NULLS LAST`
					: 'WITH winners AS (SELECT DISTINCT ON (d.label) events.id AS id, d.label AS label FROM pg_temp.events JOIN pg_temp.teams AS d ON events.team = d.id WHERE d.label <> $1 ORDER BY d.label ASC, events.amount DESC, events.id ASC) SELECT winners.id, winners.label FROM winners WHERE winners.id > $2 ORDER BY winners.id ASC',
				sqlite ? ['red', 5n] : ['red', 5],
				[
					{ id: 6, label: 'blue' },
					{ id: 9, label: 'green' },
				],
			],
			[
				orm
					.withCte('winners')
					.as(aliases)
					.query((from) => from.select('winners').orderBy('team')),
				sqlite
					? `WITH "winners" AS (${composedRankSql(`${rankEvents.replaceAll('"__dbsp_', '"__dbsp__')}, "events"."team", "events"."id", "amount" AS "__DBSP_RANK", "id" AS "__DBSP_ORDER_0" FROM "main"."events"`, ['team', 'id', '__DBSP_RANK', '__DBSP_ORDER_0'], outerOrder.replaceAll('"__dbsp_order_', '"__dbsp__order_'), '__dbsp__rank')}) SELECT "winners"."team", "winners"."id", "winners"."__DBSP_RANK", "winners"."__DBSP_ORDER_0" FROM "winners" ORDER BY "winners"."team" ASC NULLS LAST`
					: 'WITH winners AS (SELECT DISTINCT ON (team) events.team, events.id, amount AS "__DBSP_RANK", id AS "__DBSP_ORDER_0" FROM pg_temp.events ORDER BY events.team ASC, events.amount DESC, events.id ASC) SELECT winners.* FROM winners ORDER BY winners.team ASC',
				[],
				[
					{ team: 1, id: 2, __DBSP_RANK: 12, __DBSP_ORDER_0: 2 },
					{ team: 2, id: 6, __DBSP_RANK: 20, __DBSP_ORDER_0: 6 },
					{ team: 3, id: 9, __DBSP_RANK: 9, __DBSP_ORDER_0: 9 },
				],
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
			prepares.mockClear();
			await expect(query.all()).resolves.toStrictEqual(rows);
			if (sqlite)
				expect(
					prepares.mock.calls.filter(
						([statement]) => statement !== 'PRAGMA encoding',
					),
				).toStrictEqual([[sql]]);
		}
	}
});

it('preserves local ranks, global bounds and first-arm types when combining representatives', async () => {
	const { client, database, definition } = await rankedCompositionFixture();
	const sqliteLeftBody =
		'SELECT "row_number"() OVER (PARTITION BY "events"."team" ORDER BY "events"."team" ASC NULLS LAST, "events"."priority" DESC NULLS LAST, "events"."amount" DESC NULLS FIRST, "events"."id" ASC NULLS LAST) AS "__dbsp_rank", "events"."team" AS "__dbsp_order_0", "events"."priority" AS "__dbsp_order_1", "events"."amount" AS "__dbsp_order_2", "events"."id" AS "__dbsp_order_3", "events"."team", "events"."id", "events"."exact" FROM "main"."events" WHERE "events"."amount" >= $1';
	const sqliteRightBody =
		'SELECT "row_number"() OVER (PARTITION BY "events"."team" ORDER BY "events"."team" ASC NULLS LAST, "events"."amount" DESC NULLS FIRST, "events"."id" ASC NULLS LAST) AS "__dbsp_rank", "events"."team" AS "__dbsp_order_0", "events"."amount" AS "__dbsp_order_1", "events"."id" AS "__dbsp_order_2", "team" AS "other_team", "id" AS "other_id", "exact" AS "other_exact" FROM "main"."events" WHERE "events"."amount" <= $2';
	const sqliteLeftOrder =
		'"__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS LAST, "__dbsp_ranked"."__dbsp_order_2" DESC NULLS FIRST, "__dbsp_ranked"."__dbsp_order_3" ASC NULLS LAST';
	const sqliteRightOrder =
		'"__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST, "__dbsp_ranked"."__dbsp_order_2" ASC NULLS LAST';
	const sqliteLeft = `SELECT "__dbsp_operand".* FROM (${composedRankSql(sqliteLeftBody, ['team', 'id', 'exact'], sqliteLeftOrder)} LIMIT 2) AS "__dbsp_operand"`;
	const sqliteRight = `SELECT "__dbsp_operand".* FROM (${composedRankSql(sqliteRightBody, ['other_team', 'other_id', 'other_exact'], sqliteRightOrder)} LIMIT 2 OFFSET 1) AS "__dbsp_operand"`;
	const pgLeft =
		'(SELECT DISTINCT ON (events.team) events.team, events.id, events.exact FROM pg_temp.events WHERE events.amount >= $1 ORDER BY events.team ASC, events.priority DESC NULLS LAST, events.amount DESC, events.id ASC LIMIT 2)';
	const pgRight =
		'(SELECT DISTINCT ON (team) team AS other_team, id AS other_id, exact AS other_exact FROM pg_temp.events WHERE events.amount <= $2 ORDER BY events.team ASC, events.amount DESC, events.id ASC LIMIT 2 OFFSET 1)';
	const prepares = vi.spyOn(database, 'prepare');
	for (const [sqlite, adapter] of [
		[
			false,
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		],
		[true, createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const events = orm.select('events');
		const left = events
			.columns(['team', 'id', 'exact'])
			.where(gte('amount', 1))
			.distinctOn('events.team')
			.orderBy('events.team')
			.orderBy('events.priority', 'desc', { nulls: 'last' })
			.orderBy('events.amount', 'desc')
			.orderBy('events.id')
			.limit(2);
		const right = events
			.columns([
				exprRef('team').as('other_team'),
				exprRef('id').as('other_id'),
				exprRef('exact').as('other_exact'),
			])
			.where(lte('amount', 9))
			.distinctOn('team')
			.orderBy('team')
			.orderBy('amount', 'desc')
			.orderBy('id')
			.offset(1)
			.limit(2);
		const leftSql = sqlite ? sqliteLeft : pgLeft;
		const rightSql = sqlite ? sqliteRight : pgRight;
		const order = sqlite
			? '1 ASC NULLS LAST, 2 ASC NULLS LAST'
			: 'team ASC, id ASC';
		const ordered = [{ column: 'team' }, { column: 'id' }] as const;
		const combined = left.unionAll(right).orderBy([...ordered]);
		const query = combined.offset(1).limit(2);
		const combinedSql = `${leftSql} UNION ALL ${rightSql} ORDER BY ${order}`;
		const sql = `${combinedSql} LIMIT 2 OFFSET 1`;
		const params = sqlite ? [1n, 9n] : [1, 9];
		const dump = query.dump();
		expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
		prepares.mockClear();
		await expect(query.all()).resolves.toStrictEqual([
			{ team: 2, id: 4, exact: 9007199254740993n },
			{ team: 2, id: 4, exact: 9007199254740993n },
		]);
		if (sqlite)
			expect(
				prepares.mock.calls.filter(
					([statement]) => statement !== 'PRAGMA encoding',
				),
			).toStrictEqual([[sql]]);
		const unbounded = combined.dump();
		expect([unbounded.sql, unbounded.params]).toStrictEqual([
			combinedSql,
			params,
		]);
		await expect(combined.all()).resolves.toStrictEqual([
			{ team: 1, id: 2, exact: 9007199254741004n },
			{ team: 2, id: 4, exact: 9007199254740993n },
			{ team: 2, id: 4, exact: 9007199254740993n },
			{ team: 3, id: 9, exact: 9007199254741001n },
		]);
		const twice = [
			{ team: 1, id: 2, exact: 9007199254741004n },
			{ team: 1, id: 2, exact: 9007199254741004n },
			{ team: 2, id: 4, exact: 9007199254740993n },
			{ team: 2, id: 4, exact: 9007199254740993n },
		];
		const identical = left.unionAll(left).orderBy([...ordered]);
		const identicalDump = identical.dump();
		expect([identicalDump.sql, identicalDump.params]).toStrictEqual([
			`${leftSql} UNION ALL ${leftSql.replace('$1', '$2')} ORDER BY ${order}`,
			sqlite ? [1n, 1n] : [1, 1],
		]);
		await expect(identical.all()).resolves.toStrictEqual(twice);
		const nested = combined
			.limit(2)
			.unionAll(left)
			.orderBy([...ordered]);
		const nestedDump = nested.dump();
		const inner = sqlite
			? `SELECT "__dbsp_operand".* FROM (${combinedSql} LIMIT 2) AS "__dbsp_operand"`
			: `(${combinedSql} LIMIT 2)`;
		expect([nestedDump.sql, nestedDump.params]).toStrictEqual([
			`${inner} UNION ALL ${leftSql.replace('$1', '$3')} ORDER BY ${order}`,
			sqlite ? [1n, 9n, 1n] : [1, 9, 1],
		]);
		await expect(nested.all()).resolves.toStrictEqual(twice);
		const reversed = right.unionAll(left).dump();
		expect([reversed.sql, reversed.params]).toStrictEqual([
			`${rightSql.replace('$2', '$1')} UNION ALL ${leftSql.replace('$1', '$2')}`,
			sqlite ? [9n, 1n] : [9, 1],
		]);
		const repeated = query.dump();
		expect([repeated.sql, repeated.params]).toStrictEqual([sql, params]);
	}
});

it('binds ordered scalar BETWEEN bounds inclusively and preserves NULL under negation', async () => {
	const definition = schema({
		employees: {
			id: 'integer',
			score: { type: 'integer', nullable: true },
			hired: { type: 'date', nullable: true },
			amount: { type: 'number', dbType: 'double precision', nullable: true },
			name: { type: 'text', nullable: true },
			wall: { type: 'time', nullable: true },
			civil: {
				type: 'timestamp',
				dbType: 'timestamp without time zone',
				nullable: true,
			},
			instant: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const seed = `INSERT INTO employees (id,score,hired) VALUES (1,9,'2026-01-01'),(2,10,'2026-01-02'),
		(3,15,'2026-01-03'),(4,20,'2026-01-04'),(5,21,'2026-01-05'),(6,NULL,NULL);`;
	const scalarSeed = `
		UPDATE employees SET (amount,name,wall,civil,instant) = (0.5,'A','08:59:59.999999','2026-01-02T08:59:59.999999','2026-01-02T08:59:59.999999Z') WHERE id = 1;
		UPDATE employees SET (amount,name,wall,civil,instant) = (1.5,'Ada','09:00:00.001000','2026-01-02T09:00:00.001000','2026-01-02T09:00:00.001000Z') WHERE id = 2;
		UPDATE employees SET (amount,name,wall,civil,instant) = (2.25,'Bo','10:00:00.000000','2026-01-02T10:00:00.000000','2026-01-02T10:00:00.000000Z') WHERE id = 3;
		UPDATE employees SET (amount,name,wall,civil,instant) = (3.75,'bo','10:00:00.000001','2026-01-02T10:00:00.000001','2026-01-02T10:00:00.000001Z') WHERE id = 4;`;
	await client.query(
		`CREATE TEMP TABLE employees (id INTEGER, score INTEGER, hired DATE, amount DOUBLE PRECISION,
			name TEXT COLLATE "C", wall TIME, civil TIMESTAMP WITHOUT TIME ZONE, instant TIMESTAMPTZ); ${seed} ${scalarSeed}`,
	);
	database.exec(
		`CREATE TABLE employees (id INTEGER, score INTEGER, hired TEXT, amount REAL,
			name TEXT COLLATE BINARY, wall TEXT, civil TEXT, instant TEXT); ${seed} ${scalarSeed}`,
	);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const lowerDate = new Date(2026, 0, 2);
	const upperDate = new Date(2026, 0, 4);
	for (const [field, lower, upper, sqliteBounds, matching, excluded] of [
		['score', 10, 20, [10n, 20n], [2, 3, 4], [1, 5]],
		[
			'hired',
			lowerDate,
			upperDate,
			['2026-01-02', '2026-01-04'],
			[2, 3, 4],
			[1, 5],
		],
		['amount', 1.5, 2.25, [1.5, 2.25], [2, 3], [1, 4]],
		['name', 'Ada', 'Bo', ['Ada', 'Bo'], [2, 3], [1, 4]],
		[
			'wall',
			'09:00:00.001',
			'10:00',
			['09:00:00.001000', '10:00:00.000000'],
			[2, 3],
			[1, 4],
		],
		[
			'civil',
			'2026-01-02 09:00:00.001',
			'2026-01-02 10:00',
			['2026-01-02T09:00:00.001000', '2026-01-02T10:00:00.000000'],
			[2, 3],
			[1, 4],
		],
		[
			'instant',
			'2026-01-02 00:00:00.001-09',
			'2026-01-02 12:00+02',
			['2026-01-02T09:00:00.001000Z', '2026-01-02T10:00:00.000000Z'],
			[2, 3],
			[1, 4],
		],
	] as const) {
		const range = {
			kind: 'range',
			operator: 'between',
			field,
			value: { lower, upper },
		} as const;
		for (const [orm, select, predicate, order, bounds] of [
			[
				pg,
				'SELECT employees.id FROM pg_temp.employees',
				`employees.${field} BETWEEN $1 AND $2`,
				'ORDER BY employees.id ASC',
				[lower, upper],
			],
			[
				sqlite,
				'SELECT "employees"."id" FROM "main"."employees"',
				`"employees"."${field}" BETWEEN $1 AND $2`,
				'ORDER BY "employees"."id" ASC NULLS LAST',
				sqliteBounds,
			],
		] as const) {
			const inside = orm
				.select('employees')
				.columns(['id'])
				.where(range)
				.orderBy('id');
			const outside = orm
				.select('employees')
				.columns(['id'])
				.where(not(range))
				.orderBy('id');
			for (const [query, where, rows] of [
				[inside, predicate, matching.map((id) => ({ id }))],
				[outside, `NOT (${predicate})`, excluded.map((id) => ({ id }))],
			] as const) {
				const dump = query.dump();
				expect([dump.sql, dump.params]).toStrictEqual([
					`${select} WHERE ${where} ${order}`,
					bounds,
				]);
				await expect(query.all()).resolves.toStrictEqual(rows);
			}
		}
	}
});

it('matches window rankings, exact aggregation, extrema and neighbour values', async () => {
	const definition = schema({
		employees: {
			id: { type: 'integer', primaryKey: true },
			team: 'text',
			units: { type: 'integer', nullable: true },
			wide: { type: 'bigint', nullable: true },
			narrow: { type: 'integer', dbType: 'smallint', nullable: true },
			floating: { type: 'number', dbType: 'double precision', nullable: true },
			hired: { type: 'date', nullable: true },
			startedAt: { type: 'date', dbType: 'timestamp' },
			endedAt: { type: 'date', dbType: 'timestamp', nullable: true },
			name: { type: 'text', nullable: true },
			amount: { type: 'decimal', dbType: 'numeric(17,2)', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE employees (id INTEGER PRIMARY KEY, team TEXT COLLATE "C", units INTEGER, wide BIGINT,
		hired DATE, "startedAt" TIMESTAMP, "endedAt" TIMESTAMP, name TEXT COLLATE "C", amount NUMERIC(17,2), narrow SMALLINT, floating DOUBLE PRECISION);
		INSERT INTO employees VALUES
		(1, 'east', 2, 9223372036854775807, '2000-01-02', '2024-01-01 09:00:00', '2024-01-01 11:00:00.123456', 'Ada', 9.00, 2, 0.1),
		(2, 'east', 2, 2, '1999-12-31', '2024-01-01 12:00:00', '2024-01-01 13:15:00', 'Bea', 10.00, 2, 0.2),
		(3, 'east', NULL, NULL, NULL, '2024-01-01 14:00:00', NULL, NULL, NULL, NULL, NULL),
		(4, 'east', -3, -3, '2020-01-01', '2024-01-01 15:00:00', '2024-01-01 16:00:00', 'Bo', 100000000000000.01, -3, -0.05),
		(5, 'west', NULL, NULL, NULL, '2024-01-01 12:00:00', NULL, NULL, NULL, NULL, NULL);`);
	database.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, team TEXT COLLATE BINARY, units INTEGER, wide INTEGER,
		hired TEXT, "startedAt" TEXT, "endedAt" TEXT, name TEXT COLLATE BINARY, amount TEXT, narrow INTEGER, floating REAL);
		INSERT INTO employees VALUES
		(1, 'east', 2, 9223372036854775807, '2000-01-02', '2024-01-01T09:00:00.000000', '2024-01-01T11:00:00.123456', 'Ada', '9.00', 2, 0.1),
		(2, 'east', 2, 2, '1999-12-31', '2024-01-01T12:00:00.000000', '2024-01-01T13:15:00.000000', 'Bea', '10.00', 2, 0.2),
		(3, 'east', NULL, NULL, NULL, '2024-01-01T14:00:00.000000', NULL, NULL, NULL, NULL, NULL),
		(4, 'east', -3, -3, '2020-01-01', '2024-01-01T15:00:00.000000', '2024-01-01T16:00:00.000000', 'Bo', '100000000000000.01', -3, -0.05),
		(5, 'west', NULL, NULL, NULL, '2024-01-01T12:00:00.000000', NULL, NULL, NULL, NULL, NULL);`);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqliteAdapter = createSqliteAdapter(database);
	const sqlite = createOrm({
		schema: definition,
		adapter: sqliteAdapter,
	});
	const rankingRows = [
		{
			id: 1,
			rn: 2n,
			r: 2n,
			d: 2,
			rows: 4n,
			populated: 3n,
			running: 1n,
			mean: '0.33333333333333333333',
			wide: '9223372036854775807',
		},
		{
			id: 2,
			rn: 3n,
			r: 2n,
			d: 2,
			rows: 4n,
			populated: 3n,
			running: 1n,
			mean: '0.33333333333333333333',
			wide: '9223372036854775809',
		},
		{
			id: 3,
			rn: 4n,
			r: 1n,
			d: 1,
			rows: 4n,
			populated: 3n,
			running: 1n,
			mean: '0.33333333333333333333',
			wide: '9223372036854775809',
		},
		{
			id: 4,
			rn: 1n,
			r: 4n,
			d: 3,
			rows: 4n,
			populated: 1n,
			running: -3n,
			mean: '-3.0000000000000000',
			wide: '9223372036854775806',
		},
		{
			id: 5,
			rn: 1n,
			r: 1n,
			d: 1,
			rows: 1n,
			populated: 0n,
			running: null,
			mean: null,
			wide: null,
		},
	];
	const extremaRows = [
		{
			id: 1,
			low: new Date('1999-12-31T00:00:00'),
			high: 'Bo',
			previous: null,
			next: '10.00',
			previousWide: null,
		},
		{
			id: 2,
			low: new Date('1999-12-31T00:00:00'),
			high: 'Bo',
			previous: new Date('2024-01-01T11:00:00.123'),
			next: null,
			previousWide: 9223372036854775807n,
		},
		{
			id: 3,
			low: new Date('1999-12-31T00:00:00'),
			high: 'Bo',
			previous: new Date('2024-01-01T13:15:00.000'),
			next: '100000000000000.01',
			previousWide: 2n,
		},
		{
			id: 4,
			low: new Date('1999-12-31T00:00:00'),
			high: 'Bo',
			previous: null,
			next: null,
			previousWide: null,
		},
		{
			id: 5,
			low: null,
			high: null,
			previous: null,
			next: null,
			previousWide: null,
		},
	];
	const eastPartition = {
		widen: 1n,
		meanSmall: '0.33333333333333333333',
		meanWide: '3074457345618258602',
		low: -3,
		latest: new Date('2024-01-01T15:00:00'),
		peers: 1n,
		groups: 1n,
	};
	const partitionRows = [
		{ id: 1, ...eastPartition },
		{ id: 2, ...eastPartition },
		{ id: 3, ...eastPartition },
		{ id: 4, ...eastPartition },
		{
			id: 5,
			widen: null,
			meanSmall: null,
			meanWide: null,
			low: null,
			latest: new Date('2024-01-01T12:00:00'),
			peers: 1n,
			groups: 1n,
		},
	];
	for (const [orm, rankingSql, extremaSql, partitionSql, cteSql, cteParams] of [
		[
			pg,
			'SELECT employees.id, row_number() OVER (PARTITION BY employees.team ORDER BY employees.units ASC, employees.id ASC) AS rn, rank() OVER (PARTITION BY employees.team ORDER BY employees.units DESC) AS r, dense_rank() OVER (PARTITION BY employees.team ORDER BY employees.units DESC) AS d, count(*) OVER (PARTITION BY employees.team) AS rows, count(employees.units) OVER (PARTITION BY employees.team ORDER BY employees.units ASC) AS populated, sum(employees.units) OVER (PARTITION BY employees.team ORDER BY employees.units ASC) AS running, avg(employees.units) OVER (PARTITION BY employees.team ORDER BY employees.units ASC) AS mean, sum(employees.wide) OVER (PARTITION BY employees.team ORDER BY employees.id ASC) AS wide FROM pg_temp.employees ORDER BY employees.id ASC',
			'SELECT employees.id, min(employees.hired) OVER (PARTITION BY employees.team) AS low, max(employees.name) OVER (PARTITION BY employees.team) AS high, lag(employees."endedAt") OVER (PARTITION BY employees.team ORDER BY employees."startedAt" ASC) AS previous, lead(employees.amount) OVER (PARTITION BY employees.team ORDER BY employees."startedAt" ASC) AS next, lag(employees.wide) OVER (PARTITION BY employees.team ORDER BY employees."startedAt" ASC) AS "previousWide" FROM pg_temp.employees ORDER BY employees.id ASC',
			'SELECT employees.id, sum(employees.narrow) OVER (PARTITION BY employees.team) AS widen, avg(employees.narrow) OVER (PARTITION BY employees.team) AS "meanSmall", avg(employees.wide) OVER (PARTITION BY employees.team) AS "meanWide", min(employees.units) OVER (PARTITION BY employees.team) AS low, max(employees."startedAt") OVER (PARTITION BY employees.team) AS latest, rank() OVER (PARTITION BY employees.team) AS peers, dense_rank() OVER (PARTITION BY employees.team) AS groups FROM pg_temp.employees ORDER BY employees.id ASC',
			'WITH ranked AS (SELECT employees.id, row_number() OVER (PARTITION BY employees.team ORDER BY employees.id ASC) AS rn FROM pg_temp.employees) SELECT ranked.id, ranked.rn FROM ranked WHERE ranked.rn > $1 ORDER BY ranked.id ASC',
			[1],
		],
		[
			sqlite,
			'SELECT "employees"."id", "row_number"() OVER (PARTITION BY "employees"."team" ORDER BY "employees"."units" ASC NULLS LAST, "employees"."id" ASC NULLS LAST) AS "rn", "rank"() OVER (PARTITION BY "employees"."team" ORDER BY "employees"."units" DESC NULLS FIRST) AS "r", "dense_rank"() OVER (PARTITION BY "employees"."team" ORDER BY "employees"."units" DESC NULLS FIRST) AS "d", "count"(*) OVER (PARTITION BY "employees"."team") AS "rows", "count"("employees"."units") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."units" ASC NULLS LAST) AS "populated", "sum"("employees"."units") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."units" ASC NULLS LAST) AS "running", "dbsp_integer_avg"("employees"."units") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."units" ASC NULLS LAST) AS "mean", "dbsp_integer_sum"("employees"."wide") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."id" ASC NULLS LAST) AS "wide" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
			'SELECT "employees"."id", "min"("employees"."hired") OVER (PARTITION BY "employees"."team") AS "low", "max"("employees"."name") OVER (PARTITION BY "employees"."team") AS "high", "lag"("employees"."endedAt") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."startedAt" ASC NULLS LAST) AS "previous", "lead"("employees"."amount") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."startedAt" ASC NULLS LAST) AS "next", "lag"("employees"."wide") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."startedAt" ASC NULLS LAST) AS "previousWide" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
			'SELECT "employees"."id", "sum"("employees"."narrow") OVER (PARTITION BY "employees"."team") AS "widen", "dbsp_integer_avg"("employees"."narrow") OVER (PARTITION BY "employees"."team") AS "meanSmall", "dbsp_integer_avg"("employees"."wide") OVER (PARTITION BY "employees"."team") AS "meanWide", "min"("employees"."units") OVER (PARTITION BY "employees"."team") AS "low", "max"("employees"."startedAt") OVER (PARTITION BY "employees"."team") AS "latest", "rank"() OVER (PARTITION BY "employees"."team") AS "peers", "dense_rank"() OVER (PARTITION BY "employees"."team") AS "groups" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
			'WITH "ranked" AS (SELECT "employees"."id", "row_number"() OVER (PARTITION BY "employees"."team" ORDER BY "employees"."id" ASC NULLS LAST) AS "rn" FROM "main"."employees") SELECT "ranked"."id", "ranked"."rn" FROM "ranked" WHERE "ranked"."rn" > $1 ORDER BY "ranked"."id" ASC NULLS LAST',
			[1n],
		],
	] as const) {
		const read = orm.select('employees');
		const { employees } = orm.tables;
		const rankings = read
			.columns([
				'id',
				rowNumber().partitionBy('team').orderBy('units').orderBy('id').as('rn'),
				rank().partitionBy('team').orderBy('units', 'desc').as('r'),
				denseRank()
					.partitionBy('team')
					.orderBy('units', 'desc')
					.as('d', { js: 'number' }),
				wCount().partitionBy('team').as('rows'),
				wCount('units').partitionBy('team').orderBy('units').as('populated'),
				wSum('units').partitionBy('team').orderBy('units').as('running'),
				wAvg('units').partitionBy('team').orderBy('units').as('mean'),
				wSum('wide').partitionBy('team').orderBy('id').as('wide'),
			])
			.orderBy('id');
		const extrema = read
			.columns([
				'id',
				wMin(employees.hired).partitionBy(employees.team).as('low'),
				wMax(employees.name).partitionBy(employees.team).as('high'),
				lag(employees.endedAt)
					.partitionBy(employees.team)
					.orderBy(employees.startedAt)
					.as('previous'),
				lead(employees.amount)
					.partitionBy(employees.team)
					.orderBy(employees.startedAt)
					.as('next'),
				lag(employees.wide)
					.partitionBy(employees.team)
					.orderBy(employees.startedAt)
					.as('previousWide'),
			])
			.orderBy('id');
		const ranked = orm
			.withCte('ranked')
			.as(
				read.columns([
					'id',
					rowNumber().partitionBy('team').orderBy('id').as('rn'),
				]),
			)
			.query((from) =>
				from
					.select('ranked')
					.columns(['id', 'rn'])
					.where(gt('rn', 1))
					.orderBy('id'),
			);
		const partition = read
			.columns([
				'id',
				wSum('narrow').partitionBy('team').as('widen'),
				wAvg('narrow').partitionBy('team').as('meanSmall'),
				wAvg('wide').partitionBy('team').as('meanWide'),
				wMin('units').partitionBy('team').as('low'),
				wMax('startedAt').partitionBy('team').as('latest'),
				rank().partitionBy('team').as('peers'),
				denseRank().partitionBy('team').as('groups'),
			])
			.orderBy('id');
		for (const [query, expectedSql, params, rows] of [
			[rankings, rankingSql, [], rankingRows],
			[extrema, extremaSql, [], extremaRows],
			[partition, partitionSql, [], partitionRows],
			[
				ranked,
				cteSql,
				cteParams,
				[
					{ id: 2, rn: 2n },
					{ id: 3, rn: 3n },
					{ id: 4, rn: 4n },
				],
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([expectedSql, params]);
			expect(await query.all()).toStrictEqual(rows);
		}
	}
	const decimalTotal = wSum('amount')
		.partitionBy('team')
		.orderBy('id')
		.as('total');
	const postgresDecimal = pg
		.select('employees')
		.columns(['id', decimalTotal])
		.orderBy('id');
	const { sql, params } = postgresDecimal.dump();
	expect([sql, params]).toStrictEqual([
		'SELECT employees.id, sum(employees.amount) OVER (PARTITION BY employees.team ORDER BY employees.id ASC) AS total FROM pg_temp.employees ORDER BY employees.id ASC',
		[],
	]);
	const decimalRows = [
		{ id: 1, total: '9.00' },
		{ id: 2, total: '19.00' },
		{ id: 3, total: '19.00' },
		{ id: 4, total: '100000000000019.01' },
		{ id: 5, total: null },
	];
	await expect(postgresDecimal.all()).resolves.toStrictEqual(decimalRows);
	const liteDecimal = sqlite.select('employees');
	const sqliteDecimal = liteDecimal.columns(['id', decimalTotal]).orderBy('id');
	const decimalDump = sqliteDecimal.dump();
	expect([decimalDump.sql, decimalDump.params]).toStrictEqual([
		'SELECT "employees"."id", "dbsp_decimal_sum"("employees"."amount") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."id" ASC NULLS LAST) AS "total" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		[],
	]);
	await expect(sqliteDecimal.all()).resolves.toStrictEqual(decimalRows);
	const nativeDecimal = database
		.prepare(
			'SELECT id, sum(amount) OVER (PARTITION BY team ORDER BY id) AS total FROM employees ORDER BY id',
		)
		.all();
	expect(nativeDecimal).toEqual([
		{ id: 1, total: 9 },
		{ id: 2, total: 19 },
		{ id: 3, total: 19 },
		{ id: 4, total: 100000000000019.02 },
		{ id: 5, total: null },
	]);
	const decimalMean = wAvg('amount').as('mean');
	const postgresMean = pg
		.select('employees')
		.columns(['id', decimalMean])
		.where(eq('id', 4));
	const meanDump = postgresMean.dump();
	expect([meanDump.sql, meanDump.params]).toStrictEqual([
		'SELECT employees.id, avg(employees.amount) OVER () AS mean FROM pg_temp.employees WHERE employees.id = $1',
		[4],
	]);
	await expect(postgresMean.all()).resolves.toStrictEqual([
		{ id: 4, mean: '100000000000000.0100' },
	]);
	await expect(
		liteDecimal.columns(['id', decimalMean]).where(eq('id', 4)).all(),
	).resolves.toStrictEqual([{ id: 4, mean: '100000000000000.0100' }]);
	expect(
		database
			.prepare(
				'SELECT id, avg(amount) OVER () AS mean FROM employees WHERE id = 4',
			)
			.all(),
	).toEqual([{ id: 4, mean: 100000000000000.02 }]);
	const floatTotal = wSum('floating')
		.partitionBy('team')
		.orderBy('id')
		.as('total');
	const floatMean = wAvg('floating')
		.partitionBy('team')
		.orderBy('id')
		.as('mean');
	const amountRank = rank()
		.partitionBy('team')
		.orderBy('amount')
		.as('position');
	const postgresOrder = pg
		.select('employees')
		.columns(['id', floatTotal, floatMean, amountRank])
		.orderBy('id');
	const orderDump = postgresOrder.dump();
	expect([orderDump.sql, orderDump.params]).toStrictEqual([
		'SELECT employees.id, sum(employees.floating) OVER (PARTITION BY employees.team ORDER BY employees.id ASC) AS total, avg(employees.floating) OVER (PARTITION BY employees.team ORDER BY employees.id ASC) AS mean, rank() OVER (PARTITION BY employees.team ORDER BY employees.amount ASC) AS position FROM pg_temp.employees ORDER BY employees.id ASC',
		[],
	]);
	await expect(postgresOrder.all()).resolves.toStrictEqual([
		{
			id: 1,
			total: 0.1,
			mean: 0.1,
			position: 1n,
		},
		{
			id: 2,
			total: 0.30000000000000004,
			mean: 0.15000000000000002,
			position: 2n,
		},
		{
			id: 3,
			total: 0.30000000000000004,
			mean: 0.15000000000000002,
			position: 4n,
		},
		{
			id: 4,
			total: 0.25000000000000006,
			mean: 0.08333333333333336,
			position: 3n,
		},
		{ id: 5, total: null, mean: null, position: 1n },
	]);
	expect(
		database
			.prepare(`SELECT id, sum(floating) OVER (PARTITION BY team ORDER BY id) AS total,
		avg(floating) OVER (PARTITION BY team ORDER BY id) AS mean, rank() OVER (PARTITION BY team ORDER BY amount ASC NULLS LAST) AS position
		FROM employees ORDER BY id`)
			.all(),
	).toEqual([
		{ id: 1, total: 0.1, mean: 0.1, position: 3 },
		{
			id: 2,
			total: 0.30000000000000004,
			mean: 0.15000000000000002,
			position: 1,
		},
		{
			id: 3,
			total: 0.30000000000000004,
			mean: 0.15000000000000002,
			position: 4,
		},
		{ id: 4, total: 0.25, mean: 0.08333333333333333, position: 2 },
		{ id: 5, total: null, mean: null, position: 1 },
	]);
	await expect(
		liteDecimal.columns(['id', amountRank]).orderBy('id').all(),
	).resolves.toStrictEqual([
		{ id: 1, position: 1n },
		{ id: 2, position: 2n },
		{ id: 3, position: 4n },
		{ id: 4, position: 3n },
		{ id: 5, position: 1n },
	]);
	const prepare = vi.spyOn(database, 'prepare');
	for (const query of [
		liteDecimal.columns(['id', floatTotal]).orderBy('id'),
		liteDecimal.columns(['id', floatMean]).orderBy('id'),
	])
		await expect(query.all()).rejects.toThrow(
			'Use an integer or decimal column for SUM or AVG.',
		);
	expect(prepare).not.toHaveBeenCalled();
});

it('matches declared wildcard column collisions and case-distinct window aliases', async () => {
	const definition = schema({
		employees: { id: 'integer', Position: 'integer' },
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const seed = 'INSERT INTO employees VALUES (1, 20), (2, 10);';
	await client.query(
		`CREATE TEMP TABLE employees (id INTEGER, "Position" INTEGER); ${seed}`,
	);
	database.exec(
		`CREATE TABLE employees (id INTEGER, "Position" INTEGER); ${seed}`,
	);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const pgExecute = vi.spyOn(client, 'query');
	const prepare = vi.spyOn(database, 'prepare');
	for (const orm of [pg, sqlite]) {
		const duplicate = orm
			.select('employees')
			.columns(['*', rowNumber().orderBy('id').as('Position')]);
		await expect(duplicate.all()).rejects.toThrow(
			"conflicting public key 'Position'",
		);
	}
	expect(pgExecute).not.toHaveBeenCalled();
	expect(prepare).not.toHaveBeenCalled();
	for (const [orm, sql, repeatedSql] of [
		[
			pg,
			'SELECT employees.*, row_number() OVER (ORDER BY employees.id ASC) AS position FROM pg_temp.employees ORDER BY position ASC',
			'SELECT employees.id, row_number() OVER (ORDER BY employees.id ASC) AS position FROM pg_temp.employees ORDER BY employees.id ASC',
		],
		[
			sqlite,
			'SELECT "employees".*, "row_number"() OVER (ORDER BY "employees"."id" ASC NULLS LAST) AS "position" FROM "main"."employees" ORDER BY "row_number"() OVER (ORDER BY "employees"."id" ASC NULLS LAST) ASC NULLS LAST',
			'SELECT "employees"."id", "row_number"() OVER (ORDER BY "employees"."id" ASC NULLS LAST) AS "position" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		],
	] as const) {
		const query = orm
			.select('employees')
			.columns(['*', rowNumber().orderBy('id').as('position')])
			.orderBy('position');
		const dump = query.dump();
		expect([dump.sql, dump.params]).toStrictEqual([sql, []]);
		await expect(query.all()).resolves.toStrictEqual([
			{ id: 1, Position: 20, position: 1n },
			{ id: 2, Position: 10, position: 2n },
		]);
		const repeated = orm
			.select('employees')
			.columns(['id', 'id', rowNumber().orderBy('id').as('position')])
			.orderBy('id');
		const repeatedDump = repeated.dump();
		expect([repeatedDump.sql, repeatedDump.params]).toStrictEqual([
			repeatedSql,
			[],
		]);
		await expect(repeated.all()).resolves.toStrictEqual([
			{ id: 1, position: 1n },
			{ id: 2, position: 2n },
		]);
	}
});

it('matches typed scalar functions, date extrema, and computed predicate subqueries', async () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const greaterThan = (addend: number, threshold: number) =>
		op(
			'>',
			op('+', fn('coalesce', exprRef('units')), param(addend)),
			threshold,
		);
	const definition = schema(
		{
			departments: { id },
			employees: {
				id,
				departmentId: ref('departments', {
					as: 'department',
					inverse: 'employees',
				}),
				units: 'integer',
				enabled: { type: 'boolean', nullable: true },
				title: { type: 'text', nullable: true },
				fallback: 'text',
				hired: { type: 'date', nullable: true },
				detail: 'jsonb',
			},
		},
		undefined,
		{ defaultFilters: { employees: greaterThan(4, 4).eq(true) } },
	);
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `
		CREATE TEMP TABLE departments(id INTEGER PRIMARY KEY);
		CREATE TEMP TABLE employees(id INTEGER PRIMARY KEY, "departmentId" INTEGER, units INTEGER,
			enabled BOOLEAN, title TEXT COLLATE "C", fallback TEXT COLLATE "C", hired DATE, detail JSONB);
		INSERT INTO departments VALUES (1), (2), (3);
		INSERT INTO employees VALUES (1,1,1,TRUE,NULL,'ops','1960-06-07','{"short":""}'),
			(2,1,3,FALSE,'ÉİStraße','sales','2024-02-29','{"short":"known"}'),
			(3,2,2,NULL,'Ada','finance',NULL,'{}'), (4,3,-3,NULL,NULL,'support',NULL,'{}');`;
	await client.query(setup);
	database.exec(
		setup
			.replaceAll('TEMP ', '')
			.replaceAll('COLLATE "C"', 'COLLATE BINARY')
			.replace('hired DATE', 'hired TEXT')
			.replace('detail JSONB', 'detail jsonb_text'),
	);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const employees = (orm: typeof sqlite) =>
		orm.withoutDefaultFilters().select('employees');
	const compare = async (
		build: (orm: typeof sqlite) => {
			dump(): { sql: string; params: readonly unknown[] };
			all(): Promise<readonly unknown[]>;
		},
		pgExpected: [string, readonly unknown[]],
		liteExpected: [string, readonly unknown[]],
		rows: readonly unknown[],
		unordered = false,
	) => {
		for (const [orm, expected] of [
			[postgres, pgExpected],
			[sqlite, liteExpected],
		] as const) {
			const query = build(orm);
			const { sql, params } = query.dump();
			expect([sql, params]).toStrictEqual(expected);
			const actual = await query.all();
			if (unordered) {
				expect(actual).toHaveLength(rows.length);
				expect(actual).toEqual(expect.arrayContaining([...rows]));
			} else expect(actual).toStrictEqual(rows);
		}
	};
	const lower = fn('lower', exprRef('title'));
	await compare(
		(orm) =>
			employees(orm)
				.columns([
					'id',
					coalesce(['title'], 'one'),
					fn('coalesce', lower, literal(null), literal('fallback')).as('label'),
					fn('upper', exprRef('title')).as('raised'),
					fn(
						'nullif',
						op('->>', exprRef('detail'), param('short')),
						literal(''),
					).as('detailText'),
					caseWhen(eq('id', 2), param(true))
						.else(exprRef('enabled'))
						.as('visible'),
					op('*', op('+', exprRef('units'), param(1)), -2).as('product'),
				])
				.orderBy('id'),
		[
			`SELECT employees.id, COALESCE(employees.title) AS one, COALESCE(lower(title), NULL, 'fallback') AS label, upper(title) AS raised, nullif(detail ->> $1, '') AS "detailText", CASE WHEN employees.id = $2 THEN $3 ELSE enabled END AS visible, (units + $4) * -2 AS product FROM pg_temp.employees ORDER BY employees.id ASC`,
			['short', 2, true, 1],
		],
		[
			`SELECT "employees"."id", "employees"."title" AS "one", COALESCE("lower"("employees"."title"), NULL, 'fallback') AS "label", "upper"("employees"."title") AS "raised", "nullif"("dbsp_jsonb_text"("detail", $1), '') AS "detailText", CASE WHEN "employees"."id" = $2 THEN $3 ELSE "employees"."enabled" END AS "visible", "dbsp_int32_result"("dbsp_int32_result"("employees"."units" + $4) * -2) AS "product" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`,
			['short', 2n, 1n, 1n],
		],
		[
			{
				id: 1,
				one: null,
				label: 'fallback',
				raised: null,
				detailText: null,
				visible: true,
				product: -4,
			},
			{
				id: 2,
				one: 'ÉİStraße',
				label: 'Éİstraße',
				raised: 'ÉİSTRAßE',
				detailText: 'known',
				visible: true,
				product: -8,
			},
			{
				id: 3,
				one: 'Ada',
				label: 'ada',
				raised: 'ADA',
				detailText: null,
				visible: null,
				product: -6,
			},
			{
				id: 4,
				one: null,
				label: 'fallback',
				raised: null,
				detailText: null,
				visible: null,
				product: 4,
			},
		],
	);
	for (const build of [
		(orm: typeof sqlite) =>
			employees(orm)
				.columns(['id'])
				.coalesce(['title', 'fallback'], 'label')
				.orderBy('id'),
		(orm: typeof sqlite) =>
			employees(orm)
				.columns(['id', coalesce(['title', 'fallback'], 'label')])
				.orderBy('id'),
	]) {
		await compare(
			build,
			[
				'SELECT employees.id, COALESCE(employees.title, employees.fallback) AS label FROM pg_temp.employees ORDER BY employees.id ASC',
				[],
			],
			[
				'SELECT "employees"."id", COALESCE("employees"."title", "employees"."fallback") AS "label" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
				[],
			],
			[
				{ id: 1, label: 'ops' },
				{ id: 2, label: 'ÉİStraße' },
				{ id: 3, label: 'Ada' },
				{ id: 4, label: 'support' },
			],
		);
	}
	await compare(
		(orm) =>
			employees(orm)
				.columns([
					'id',
					fn('coalesce', exprRef('enabled'), param(true)).as('enabled'),
					fn(
						'coalesce',
						caseWhen(eq('id', 4), literal(null)).else(exprRef('units')),
						param(3),
					).as('effective'),
					fn('nullif', exprRef('enabled'), param(true)).as('exceptTrue'),
					fn('nullif', param(2), exprRef('units')).as('exceptTwo'),
					fn('nullif', exprRef('units'), literal(null)).as('present'),
					caseWhen(eq('id', 2), param(false))
						.when(eq('id', 3), literal(null))
						.else(literal(true))
						.as('visible'),
				])
				.orderBy('id'),
		[
			'SELECT employees.id, COALESCE(enabled, $1) AS enabled, COALESCE(CASE WHEN employees.id = $2 THEN NULL ELSE units END, $3) AS effective, nullif(enabled, $4) AS "exceptTrue", nullif($5, units) AS "exceptTwo", nullif(units, NULL) AS present, CASE WHEN employees.id = $6 THEN $7 WHEN employees.id = $8 THEN NULL ELSE true END AS visible FROM pg_temp.employees ORDER BY employees.id ASC',
			[true, 4, 3, true, 2, 2, false, 3],
		],
		[
			'SELECT "employees"."id", COALESCE("employees"."enabled", $1) AS "enabled", COALESCE(CASE WHEN "employees"."id" = $2 THEN NULL ELSE "employees"."units" END, $3) AS "effective", "nullif"("employees"."enabled", $4) AS "exceptTrue", "nullif"($5, "employees"."units") AS "exceptTwo", "nullif"("employees"."units", NULL) AS "present", CASE WHEN "employees"."id" = $6 THEN $7 WHEN "employees"."id" = $8 THEN NULL ELSE 1 END AS "visible" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
			[1n, 4n, 3n, 1n, 2n, 2n, 0n, 3n],
		],
		[
			{
				id: 1,
				enabled: true,
				effective: 1,
				exceptTrue: null,
				exceptTwo: 2,
				present: 1,
				visible: true,
			},
			{
				id: 2,
				enabled: false,
				effective: 3,
				exceptTrue: false,
				exceptTwo: 2,
				present: 3,
				visible: false,
			},
			{
				id: 3,
				enabled: true,
				effective: 2,
				exceptTrue: null,
				exceptTwo: null,
				present: 2,
				visible: null,
			},
			{
				id: 4,
				enabled: true,
				effective: 3,
				exceptTrue: null,
				exceptTwo: 2,
				present: -3,
				visible: true,
			},
		],
	);
	await compare(
		(orm) =>
			employees(orm)
				.columns(['id', fn('coalesce', exprRef('title'))])
				.coalesce(['title'], 'one')
				.where(eq('id', 2)),
		[
			'SELECT employees.id, COALESCE(title), COALESCE(employees.title) AS one FROM pg_temp.employees WHERE employees.id = $1',
			[2],
		],
		[
			'SELECT "employees"."id", "employees"."title", "employees"."title" AS "one" FROM "main"."employees" WHERE "employees"."id" = $1',
			[2n],
		],
		[{ id: 2, coalesce: 'ÉİStraße', one: 'ÉİStraße' }],
	);
	await compare(
		(orm) =>
			orm
				.withCte('na')
				.as(
					employees(orm)
						.columns([
							fn('coalesce', literal(null), literal(null)).as('lhs'),
							fn('nullif', literal(null), literal(null)).as('rhs'),
						])
						.where(eq('id', 1)),
				)
				.query((db) =>
					db
						.select('na')
						.columns([
							fn(
								'coalesce',
								fn('lower', literal(null)),
								fn('lower', exprRef('lhs')),
								literal('left'),
							).as('first'),
							fn(
								'coalesce',
								fn('upper', literal(null)),
								fn('upper', exprRef('rhs')),
								literal('right'),
							).as('second'),
						]),
				),
		[
			"WITH na AS (SELECT COALESCE(NULL, NULL) AS lhs, nullif(NULL, NULL) AS rhs FROM pg_temp.employees WHERE employees.id = $1) SELECT COALESCE(lower(NULL), lower(lhs), 'left') AS first, COALESCE(upper(NULL), upper(rhs), 'right') AS second FROM na",
			[1],
		],
		[
			`WITH "na" AS (SELECT COALESCE(NULL, NULL) AS "lhs", "nullif"(NULL, NULL) AS "rhs" FROM "main"."employees" WHERE "employees"."id" = $1) SELECT COALESCE("lower"(NULL), "lower"("na"."lhs"), 'left') AS "first", COALESCE("upper"(NULL), "upper"("na"."rhs"), 'right') AS "second" FROM "na"`,
			[1n],
		],
		[{ first: 'left', second: 'right' }],
	);
	await compare(
		(orm) =>
			employees(orm)
				.columns(['id'])
				.where(
					or(
						lower.eq('Éİstraße'),
						eq('fallback', fn('lower', literal('FINANCE'))),
					),
				)
				.orderBy('id'),
		[
			"SELECT employees.id FROM pg_temp.employees WHERE lower(employees.title) = $1 OR employees.fallback = lower('FINANCE') ORDER BY employees.id ASC",
			['Éİstraße'],
		],
		[
			`SELECT "employees"."id" FROM "main"."employees" WHERE "lower"("employees"."title") = $1 OR "employees"."fallback" = "lower"('FINANCE') ORDER BY "employees"."id" ASC NULLS LAST`,
			['Éİstraße'],
		],
		[{ id: 2 }, { id: 3 }],
	);
	await compare(
		(orm) =>
			employees(orm)
				.columns(['id', fn('coalesce', literal(1)).as('fixed')])
				.orderBy('fixed')
				.orderBy('id', 'desc'),
		[
			'SELECT employees.id, COALESCE(1) AS fixed FROM pg_temp.employees ORDER BY fixed ASC, employees.id DESC',
			[],
		],
		[
			'SELECT "employees"."id", 1 AS "fixed" FROM "main"."employees" ORDER BY COALESCE(1, NULL) ASC NULLS LAST, "employees"."id" DESC NULLS FIRST',
			[],
		],
		[
			{ id: 4, fixed: 1 },
			{ id: 3, fixed: 1 },
			{ id: 2, fixed: 1 },
			{ id: 1, fixed: 1 },
		],
	);
	await compare(
		(orm) =>
			employees(orm)
				.columns(['id'])
				.orderBy(fn('coalesce', literal(false)))
				.orderBy('id', 'desc'),
		[
			'SELECT employees.id FROM pg_temp.employees ORDER BY COALESCE(false) ASC, employees.id DESC',
			[],
		],
		[
			'SELECT "employees"."id" FROM "main"."employees" ORDER BY COALESCE(0, NULL) ASC NULLS LAST, "employees"."id" DESC NULLS FIRST',
			[],
		],
		[{ id: 4 }, { id: 3 }, { id: 2 }, { id: 1 }],
	);
	const firstHire = new Date(1960, 5, 7);
	const lastHire = new Date(2024, 1, 29);
	const threshold = new Date(1950, 0, 1);
	await compare(
		(orm) =>
			employees(orm)
				.columns([
					'departmentId',
					min('hired').as('earliest'),
					max('hired').as('latest'),
				])
				.groupBy(['departmentId'])
				.orderBy('departmentId'),
		[
			'SELECT employees."departmentId", min(employees.hired) AS earliest, max(employees.hired) AS latest FROM pg_temp.employees GROUP BY employees."departmentId" ORDER BY employees."departmentId" ASC',
			[],
		],
		[
			'SELECT "employees"."departmentId", "min"("employees"."hired") AS "earliest", "max"("employees"."hired") AS "latest" FROM "main"."employees" GROUP BY "employees"."departmentId" ORDER BY "employees"."departmentId" ASC NULLS LAST',
			[],
		],
		[
			{ departmentId: 1, earliest: firstHire, latest: lastHire },
			{ departmentId: 2, earliest: null, latest: null },
			{ departmentId: 3, earliest: null, latest: null },
		],
	);
	await compare(
		(orm) =>
			employees(orm)
				.columns([
					'units',
					min('hired').filter(lt('id', 3)).as('earliest'),
					max('hired').as('latest'),
				])
				.groupBy(['units'])
				.having(gt('earliest', threshold))
				.orderBy('latest', 'desc'),
		[
			'SELECT employees.units, min(employees.hired) FILTER (WHERE employees.id < $1) AS earliest, max(employees.hired) AS latest FROM pg_temp.employees GROUP BY employees.units HAVING min(employees.hired) FILTER (WHERE employees.id < $2) > $3 ORDER BY latest DESC',
			[3, 3, threshold],
		],
		[
			'SELECT "employees"."units", "min"("employees"."hired") FILTER (WHERE "employees"."id" < $1) AS "earliest", "max"("employees"."hired") AS "latest" FROM "main"."employees" GROUP BY "employees"."units" HAVING "min"("employees"."hired") FILTER (WHERE "employees"."id" < $2) > $3 ORDER BY "max"("employees"."hired") DESC NULLS FIRST',
			[3n, 3n, '1950-01-01'],
		],
		[
			{ units: 3, earliest: lastHire, latest: lastHire },
			{ units: 1, earliest: firstHire, latest: firstHire },
		],
	);
	await compare(
		(orm) =>
			orm
				.withCte('dates')
				.as(
					employees(orm)
						.columns(['units', max('hired').as('latest')])
						.groupBy(['units'])
						.having(gt('latest', threshold)),
				)
				.query((from) =>
					from
						.select('dates')
						.columns(['units', 'latest'])
						.orderBy('latest', 'desc'),
				),
		[
			'WITH dates AS (SELECT employees.units, max(employees.hired) AS latest FROM pg_temp.employees GROUP BY employees.units HAVING max(employees.hired) > $1) SELECT dates.units, dates.latest FROM dates ORDER BY dates.latest DESC',
			[threshold],
		],
		[
			'WITH "dates" AS (SELECT "employees"."units", "max"("employees"."hired") AS "latest" FROM "main"."employees" GROUP BY "employees"."units" HAVING "max"("employees"."hired") > $1) SELECT "dates"."units", "dates"."latest" FROM "dates" ORDER BY "dates"."latest" DESC NULLS FIRST',
			['1950-01-01'],
		],
		[
			{ units: 3, latest: lastHire },
			{ units: 1, latest: firstHire },
		],
	);
	await compare(
		(orm) =>
			orm
				.select('departments')
				.columns([
					'id',
					employees(orm)
						.where(eq('departmentId', outerRef('id')))
						.min('hired')
						.asExpr('earliest'),
				])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT min(employees.hired) FROM pg_temp.employees WHERE employees."departmentId" = departments.id) AS earliest FROM pg_temp.departments ORDER BY departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id", (SELECT "min"("employees"."hired") FROM "main"."employees" WHERE "employees"."departmentId" = "departments"."id") AS "earliest" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[],
		],
		[
			{ id: 1, earliest: firstHire },
			{ id: 2, earliest: null },
			{ id: 3, earliest: null },
		],
	);
	await compare(
		(orm) =>
			employees(orm)
				.where(eq('departmentId', 1))
				.columns([min('hired').as('extremum')])
				.unionAll(
					employees(orm)
						.where(eq('departmentId', 2))
						.columns([max('hired').as('latest')]),
				),
		[
			'SELECT min(employees.hired) AS extremum FROM pg_temp.employees WHERE employees."departmentId" = $1 UNION ALL SELECT max(employees.hired) AS latest FROM pg_temp.employees WHERE employees."departmentId" = $2',
			[1, 2],
		],
		[
			'SELECT "min"("employees"."hired") AS "extremum" FROM "main"."employees" WHERE "employees"."departmentId" = $1 UNION ALL SELECT "max"("employees"."hired") AS "latest" FROM "main"."employees" WHERE "employees"."departmentId" = $2',
			[1n, 2n],
		],
		[{ extremum: firstHire }, { extremum: null }],
		true,
	);
	await compare(
		(orm) =>
			employees(orm)
				.columns(['id'])
				.where(gt('id', 0))
				.where(
					existsSubquery(
						orm
							.select('employees')
							.where(eq('departmentId', outerRef('departmentId')))
							.where(lt('units', fn('coalesce', literal(2)))),
					),
				)
				.orderBy('id'),
		[
			'SELECT employees.id FROM pg_temp.employees WHERE employees.id > $1 AND EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq."departmentId" = employees."departmentId" AND employees_sq.units < COALESCE(2) AND ((COALESCE(employees_sq.units) + $2) > 4) = $3) ORDER BY employees.id ASC',
			[0, 4, true],
		],
		[
			`SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" > $1 AND EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."departmentId" = "employees"."departmentId" AND "employees_sq"."units" < 2 AND ("dbsp_int32_result"("employees_sq"."units" + $2) > 4) = $3) ORDER BY "employees"."id" ASC NULLS LAST`,
			[0n, 4n, 1n],
		],
		[{ id: 1 }, { id: 2 }],
	);
	const body = op('<', op('+', fn('coalesce', exprRef('units')), param(8)), 10);
	const departments = (orm: typeof sqlite) =>
		orm.select('departments').columns(['id']).where(gt('id', 0));
	await compare(
		(orm) =>
			departments(orm)
				.where(
					inSubquery(
						'id',
						subquery('employees').select('departmentId').where(body.eq(true)),
					),
				)
				.orderBy('id'),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id > $1 AND EXISTS (SELECT 1 FROM pg_temp.employees AS employees_exists_0 WHERE departments.id = employees_exists_0."departmentId" AND ((COALESCE(employees_exists_0.units) + $4) > 4) = $5 AND ((COALESCE(employees_exists_0.units) + $2) < 10) = $3) ORDER BY departments.id ASC',
			[0, 8, true, 4, true],
		],
		[
			`SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" > $1 AND EXISTS (SELECT 1 FROM "main"."employees" AS "employees_exists_0" WHERE "departments"."id" = "employees_exists_0"."departmentId" AND ("dbsp_int32_result"("employees_exists_0"."units" + $4) > 4) = $5 AND ("dbsp_int32_result"("employees_exists_0"."units" + $2) < 10) = $3) ORDER BY "departments"."id" ASC NULLS LAST`,
			[0n, 8n, 1n, 4n, 1n],
		],
		[{ id: 1 }],
	);
	await compare(
		(orm) =>
			departments(orm)
				.where(
					inSubquery(
						'id',
						orm.select('employees').columns(['departmentId']).where(body),
					),
				)
				.orderBy('id'),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id > $1 AND departments.id = ANY (SELECT employees_subq_0."departmentId" FROM pg_temp.employees AS employees_subq_0 WHERE (COALESCE(employees_subq_0.units) + $2) < 10 AND ((COALESCE(employees_subq_0.units) + $3) > 4) = $4) ORDER BY departments.id ASC',
			[0, 8, 4, true],
		],
		[
			`SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" > $1 AND "departments"."id" IN (SELECT "employees_subq_0"."departmentId" FROM "main"."employees" AS "employees_subq_0" WHERE "dbsp_int32_result"("employees_subq_0"."units" + $2) < 10 AND ("dbsp_int32_result"("employees_subq_0"."units" + $3) > 4) = $4) ORDER BY "departments"."id" ASC NULLS LAST`,
			[0n, 8n, 4n, 1n],
		],
		[{ id: 1 }],
	);
	const innermost = existsSubquery(
		subquery('employees').where(
			gt('units', fn('coalesce', literal(2), param(9))),
		),
	);
	const nested = existsSubquery(subquery('employees').where(innermost));
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.select('departments')
				.columns(['id'])
				.where(eq('id', 1))
				.where(existsSubquery(subquery('employees').where(nested))),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id = $1 AND EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq_1 WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq_2 WHERE employees_sq_2.units > COALESCE(2, $2))))',
			[1, 9],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" = $1 AND EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq_1" WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq_2" WHERE "employees_sq_2"."units" > COALESCE(2, $2))))',
			[1n, 9n],
		],
		[{ id: 1 }],
	);
	for (const [kind, pgSql, liteSql] of [
		[
			'exists',
			'SELECT departments.id FROM pg_temp.departments WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq."departmentId" = departments.id AND ((COALESCE(employees_sq.units) + $1) > 4) = $2) ORDER BY departments.id ASC',
			`SELECT "departments"."id" FROM "main"."departments" WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."departmentId" = "departments"."id" AND ("dbsp_int32_result"("employees_sq"."units" + $1) > 4) = $2) ORDER BY "departments"."id" ASC NULLS LAST`,
		],
		[
			'in',
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id = ANY (SELECT employees_subq_0."departmentId" FROM pg_temp.employees AS employees_subq_0 WHERE ((COALESCE(employees_subq_0.units) + $1) > 4) = $2) ORDER BY departments.id ASC',
			`SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" IN (SELECT "employees_subq_0"."departmentId" FROM "main"."employees" AS "employees_subq_0" WHERE ("dbsp_int32_result"("employees_subq_0"."units" + $1) > 4) = $2) ORDER BY "departments"."id" ASC NULLS LAST`,
		],
	] as const) {
		await compare(
			(orm) =>
				orm
					.select('departments')
					.columns(['id'])
					.where(
						kind === 'exists'
							? existsSubquery(
									subquery('employees').where(
										eq('departmentId', outerRef('id')),
									),
								)
							: inSubquery(
									'id',
									orm.select('employees').columns(['departmentId']),
								),
					)
					.orderBy('id'),
			[pgSql, [4, true]],
			[liteSql, [4n, 1n]],
			[{ id: 1 }, { id: 2 }],
		);
	}
	const realIntermediate = op('*', op('*', literal(2147483647), 2147483647), 3);
	const checkedIntermediate = `"dbsp_int32_result"("dbsp_int32_result"(2147483647 * 2147483647) * 3)`;
	for (const [expression, sql, sqliteSql] of [
		[
			op('*', literal(2147483647), 2),
			'2147483647 * 2',
			'"dbsp_int32_result"(2147483647 * 2)',
		],
		[realIntermediate, '(2147483647 * 2147483647) * 3', checkedIntermediate],
		[
			op('-', realIntermediate, realIntermediate),
			'((2147483647 * 2147483647) * 3) - ((2147483647 * 2147483647) * 3)',
			`"dbsp_int32_result"(${checkedIntermediate} - ${checkedIntermediate})`,
		],
	] as const) {
		const pg = employees(postgres)
			.columns([expression.as('product')])
			.where(eq('id', 1));
		const lite = employees(sqlite)
			.columns([expression.as('product')])
			.where(eq('id', 1));
		expect(pg.dump()).toMatchObject({
			sql: `SELECT ${sql} AS product FROM pg_temp.employees WHERE employees.id = $1`,
			params: [1],
		});
		expect(lite.dump()).toMatchObject({
			sql: `SELECT ${sqliteSql} AS "product" FROM "main"."employees" WHERE "employees"."id" = $1`,
			params: [1n],
		});
		await expect(pg.all()).rejects.toMatchObject({ code: '22003' });
		await expect(lite.all()).rejects.toThrow('integer out of range');
	}
	const roundedComparison = (orm: typeof sqlite) =>
		employees(orm)
			.columns(['id'])
			.where(eq('id', 1))
			.where(op('=', realIntermediate, op('+', realIntermediate, 1)));
	const liteOverflow = roundedComparison(sqlite);
	const pgOverflow = roundedComparison(postgres);
	expect(liteOverflow.dump()).toMatchObject({
		sql: `SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1 AND ${checkedIntermediate} = "dbsp_int32_result"(${checkedIntermediate} + 1)`,
		params: [1n],
	});
	expect(pgOverflow.dump()).toMatchObject({
		sql: 'SELECT employees.id FROM pg_temp.employees WHERE employees.id = $1 AND ((2147483647 * 2147483647) * 3) = (((2147483647 * 2147483647) * 3) + 1)',
		params: [1],
	});
	await expect(liteOverflow.all()).rejects.toThrow('integer out of range');
	await expect(pgOverflow.all()).rejects.toMatchObject({ code: '22003' });
});

it('matches typed named sources in reads, inserts and upserts', async (test) => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		employees: { id },
		archive: { id, label: 'text' },
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(
		'CREATE TEMP TABLE employees(id INT PRIMARY KEY); CREATE TEMP TABLE archive(id INT PRIMARY KEY, label TEXT UNIQUE)',
	);
	database.exec(
		'CREATE TABLE employees(id INT PRIMARY KEY); CREATE TABLE archive(id INT PRIMARY KEY, label TEXT UNIQUE ON CONFLICT FAIL)',
	);
	const seed = `INSERT INTO employees VALUES (1), (2), (3); INSERT INTO archive VALUES (2, 'old')`;
	await client.query(seed);
	database.exec(seed);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const sqlite = engine === 'SQLite';
		const read = () =>
			orm
				.withCte('input', { materialized: true })
				.fromUnnest(
					{
						id: [1, 2],
						counter: [9007199254740992n, 9007199254740993n],
						document: [null, 'null'],
					},
					{ id: 'int4', counter: 'int8', document: 'jsonb' },
				)
				.withCte('display')
				.as((db) =>
					db
						.select('input')
						.columns([
							'id',
							exprRef('input.counter').as('counter', { js: 'string' }),
							'document',
						]),
				)
				.withCte('picked', { materialized: false })
				.as((db) =>
					db
						.select('employees')
						.join('display', {
							as: 'i',
							type: 'left',
							on: eq('employees.id', exprRef('i.id')),
						})
						.columns([
							exprRef('employees.id').as('id'),
							exprRef('i.counter').as('counter'),
							exprRef('i.document').as('document'),
						]),
				);
		const readSql = sqlite
			? `WITH "input" AS MATERIALIZED (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", CAST("__dbsp_batch_rows"."value" ->> 1 AS INTEGER) AS "counter", "__dbsp_batch_rows"."value" ->> 2 AS "document" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows"), "display" AS (SELECT "input"."id", "input"."counter" AS "counter", "input"."document" FROM "input"), "picked" AS NOT MATERIALIZED (SELECT "employees"."id" AS "id", "i"."counter" AS "counter", "i"."document" AS "document" FROM "main"."employees" LEFT JOIN "display" AS "i" ON "employees"."id" = "i"."id")`
			: `WITH input AS MATERIALIZED (SELECT t.id AS id, t.counter AS counter, t.document AS document FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int8[])) AS counter, pg_catalog.unnest(CAST($3 AS jsonb[])) AS document WHERE CASE WHEN NOT ((CAST($3 AS jsonb[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest input: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($3 AS jsonb[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t), display AS (SELECT input.id, input.counter AS counter, input.document FROM input), picked AS NOT MATERIALIZED (SELECT employees.id AS id, i.counter AS counter, i.document AS document FROM pg_temp.employees LEFT JOIN display AS i ON employees.id = i.id)`;
		const readParams = sqlite
			? ['[["1","9007199254740992",null],["2","9007199254740993","null"]]']
			: [
					[1, 2],
					[9007199254740992n, 9007199254740993n],
					[null, 'null'],
				];
		const all = read().query((db) => db.select('picked').orderBy('id'));
		const explicit = read().query((db) =>
			db.select('picked').columns([star()]).orderBy('id'),
		);
		const sqliteReceiver =
			' SELECT "picked"."id", "picked"."counter", "picked"."document" FROM "picked" ORDER BY "picked"."id" ASC NULLS LAST';
		const expectedRows = [
			{ id: 1, counter: '9007199254740992', document: null },
			{ id: 2, counter: '9007199254740993', document: null },
			{ id: 3, counter: null, document: null },
		];
		for (const [query, pgReceiver] of [
			[all, ' SELECT picked.* FROM picked ORDER BY picked.id ASC'],
			[explicit, ' SELECT * FROM picked ORDER BY picked.id ASC'],
		] as const) {
			expect(query.dump().sql).toBe(
				readSql + (sqlite ? sqliteReceiver : pgReceiver),
			);
			expect(query.dump().params).toStrictEqual(readParams);
			expect(await query.all()).toStrictEqual(expectedRows);
		}
		const sqlNull = read().query((db) =>
			db
				.select('picked')
				.columns(['id'])
				.where(isNull('document'))
				.orderBy('id'),
		);
		expect(sqlNull.dump().sql).toBe(
			readSql +
				(sqlite
					? ' SELECT "picked"."id" FROM "picked" WHERE "picked"."document" IS NULL ORDER BY "picked"."id" ASC NULLS LAST'
					: ' SELECT picked.id FROM picked WHERE picked.document IS NULL ORDER BY picked.id ASC'),
		);
		expect(sqlNull.dump().params).toStrictEqual(readParams);
		expect(await sqlNull.all()).toStrictEqual([{ id: 1 }, { id: 3 }]);
		const empty = orm
			.withCte('input', { materialized: false })
			.fromUnnest({ id: [] }, { id: 'int4[] ' })
			.withCte('picked', { materialized: true })
			.as((db) => db.select('input').columns(['id']))
			.query((db) => db.select('picked'));
		expect(empty.dump().sql).toBe(
			sqlite
				? `WITH "input" AS NOT MATERIALIZED (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows"), "picked" AS MATERIALIZED (SELECT "input"."id" FROM "input") SELECT "picked"."id" FROM "picked"`
				: `WITH input AS NOT MATERIALIZED (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t), picked AS MATERIALIZED (SELECT input.id FROM input) SELECT picked.* FROM picked`,
		);
		expect(empty.dump().params).toStrictEqual(sqlite ? ['[]'] : [[]]);
		expect(await empty.all()).toStrictEqual([]);
		const earlier = orm
			.withCte('prior')
			.as(orm.select('employees').columns(['id']).where(gt('id', 1)))
			.withCte('later')
			.fromUnnest({ id: [9] }, { id: 'int4' })
			.query((db) => db.select('prior').orderBy('id'));
		expect(earlier.dump().sql).toBe(
			sqlite
				? `WITH "prior" AS (SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" > $1), "later" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id" FROM "temp"."json_each"($2) AS "__dbsp_batch_rows") SELECT "prior"."id" FROM "prior" ORDER BY "prior"."id" ASC NULLS LAST`
				: 'WITH prior AS (SELECT employees.id FROM pg_temp.employees WHERE employees.id > $1), later AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS t) SELECT prior.* FROM prior ORDER BY prior.id ASC',
		);
		expect(earlier.dump().params).toStrictEqual(
			sqlite ? [1n, '[["9"]]'] : [1, [9]],
		);
		expect(await earlier.all()).toStrictEqual([{ id: 2 }, { id: 3 }]);
		const activeEmployees = orm
			.withCte('input')
			.fromUnnest(
				{ id: [99, 98], employeeId: [1, 2], active: [false, true] },
				{ id: 'int4', employeeId: 'int4', active: 'boolean' },
			)
			.query((db) =>
				db
					.select('employees')
					.join('input', {
						as: 'i',
						on: and(
							eq('employees.id', exprRef('i.employeeId')),
							eq('i.active', true),
						),
					})
					.columns([exprRef('employees.id').as('id')])
					.where(eq('id', 2)),
			);
		expect(activeEmployees.dump().sql).toBe(
			sqlite
				? 'WITH "input" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", CAST("__dbsp_batch_rows"."value" ->> 1 AS INTEGER) AS "employeeId", CAST("__dbsp_batch_rows"."value" ->> 2 AS INTEGER) AS "active" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") SELECT "employees"."id" AS "id" FROM "main"."employees" JOIN "input" AS "i" ON "employees"."id" = "i"."employeeId" AND "i"."active" = $3 WHERE "employees"."id" = $2'
				: 'WITH input AS (SELECT t.id AS id, t."employeeId" AS "employeeId", t.active AS active FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "employeeId", pg_catalog.unnest(CAST($3 AS boolean[])) AS active) AS t) SELECT employees.id AS id FROM pg_temp.employees JOIN input AS i ON employees.id = i."employeeId" AND i.active = $5 WHERE employees.id = $4',
		);
		expect(activeEmployees.dump().params).toStrictEqual(
			sqlite
				? ['[["99","1","0"],["98","2","1"]]', 2n, 1n]
				: [[99, 98], [1, 2], [false, true], 2, true],
		);
		expect(await activeEmployees.all()).toStrictEqual([{ id: 2 }]);

		const write = () =>
			orm
				.withCte('input', { materialized: false })
				.fromUnnest(
					{ id: [2, 3], label: ['updated', 'new'] },
					{ id: 'int4', label: 'text' },
				);
		const insert = write().query((db) =>
			db
				.insert('archive')
				.from('input', { columns: ['id', 'label'] })
				.where(eq('id', 3))
				.returning(['id', 'label']),
		);
		const upsert = write().query((db) =>
			db
				.upsert('archive')
				.from('input', { columns: ['id', 'label'] })
				.where(eq('id', 2))
				.onConflict(['id'])
				.doUpdate()
				.returning(['id', 'label']),
		);
		const writeSql = sqlite
			? `WITH "input" AS NOT MATERIALIZED (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "label" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") SELECT "input"."id", "input"."label" FROM "input" WHERE "input"."id" = $2`
			: `WITH input AS NOT MATERIALIZED (SELECT t.id AS id, t.label AS label FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label) AS t) SELECT input.id, input.label FROM input WHERE input.id = $3`;
		const destination = sqlite
			? 'INSERT INTO "main"."archive" ("id", "label")'
			: 'INSERT INTO pg_temp.archive (id, label)';
		const returning = sqlite
			? 'RETURNING "archive"."id" AS "id", "archive"."label" AS "label"'
			: 'RETURNING archive.id AS id, archive.label AS label';
		expect(insert.dump().sql).toBe(`${destination} ${writeSql} ${returning}`);
		expect(insert.dump().params).toStrictEqual(
			sqlite
				? ['[["2","updated"],["3","new"]]', 3n]
				: [[2, 3], ['updated', 'new'], 3],
		);
		expect(await insert.execute()).toStrictEqual([{ id: 3, label: 'new' }]);
		expect(upsert.dump().sql).toBe(
			sqlite
				? `${destination} WITH "__dbsp_proposals" AS MATERIALIZED (SELECT "__dbsp_input"."id" AS "id", "__dbsp_input"."label" AS "label", "row_number"() OVER () AS "__dbsp_source_position" FROM (${writeSql}) AS "__dbsp_input") SELECT "__dbsp_proposals"."id", "__dbsp_proposals"."label" FROM "__dbsp_proposals" WHERE (SELECT "dbsp_unique_batch_keys"(COALESCE((SELECT "count"(*) FROM "__dbsp_proposals" WHERE "__dbsp_proposals"."id" COLLATE "BINARY" IS NOT NULL GROUP BY "__dbsp_proposals"."id" COLLATE "BINARY" HAVING "count"(*) > 1 LIMIT 1), 1), 'id')) ORDER BY "__dbsp_proposals"."__dbsp_source_position" ON CONFLICT ("id") DO UPDATE SET "label" = "excluded"."label" ${returning}`
				: `${destination} ${writeSql} ON CONFLICT (id) DO UPDATE SET label = excluded.label ${returning}`,
		);
		expect(upsert.dump().params).toStrictEqual(
			sqlite
				? ['[["2","updated"],["3","new"]]', 2n]
				: [[2, 3], ['updated', 'new'], 2],
		);
		expect(await upsert.execute()).toStrictEqual([{ id: 2, label: 'updated' }]);
		const rejected = orm
			.withCte('input')
			.fromUnnest(
				{ id: [4, 5], label: ['valid', 'updated'] },
				{ id: 'int4', label: 'text' },
			)
			.query((db) =>
				db.insert('archive').from('input', { columns: ['id', 'label'] }),
			);
		await expect(rejected.execute()).rejects.toThrow(/unique constraint/i);
		expect(await orm.select('archive').orderBy('id').all()).toStrictEqual([
			{ id: 2, label: 'updated' },
			{ id: 3, label: 'new' },
		]);
	}
});

it('matches bounded recursive walks and complete-row deduplication on both engines', async (test) => {
	const definition = schema(
		{
			categories: {
				id: { type: 'integer', primaryKey: true },
				parent: { type: 'integer', nullable: true },
				level: 'integer',
				tenant: 'integer',
			},
			edges: { source: 'integer', target: 'integer' },
		},
		undefined,
		{ defaultFilters: { categories: eq('tenant', 7) } },
	);
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const data = `TABLE categories (id INTEGER PRIMARY KEY, parent INTEGER, level INTEGER, tenant INTEGER);
		INSERT INTO categories VALUES (10, NULL, 40, 8), (20, 10, 40, 7),
			(21, 10, 40, 7), (22, 10, 40, 8), (30, 20, 40, 7), (40, 30, 40, 7);`;
	const edges = `TABLE edges (source INTEGER, target INTEGER);
		INSERT INTO edges VALUES (1, 2), (1, 3), (2, 4), (3, 4), (4, 2);`;
	await client.query(`CREATE TEMP ${data} CREATE TEMP ${edges}`);
	database.exec(`CREATE ${data} CREATE ${edges}`);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		schemaName: 'pg_temp',
	});
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const sqlite = engine === 'SQLite';
		const orm = createOrm({ schema: definition, adapter });
		const walk = orm
			.recursive('tree', {
				base: orm
					.withoutDefaultFilters()
					.select('categories')
					.where(eq('id', 10))
					.columns(['id', literal(0).as('level')])
					.limit(1),
				step: orm
					.select('categories')
					.join('tree', {
						as: 'previous',
						on: eq('categories.parent', exprRef('previous.id')),
					})
					.columns([
						exprRef('categories.id').as('id'),
						op('+', exprRef('previous.level'), literal(1)).as('level'),
					])
					.where(neq('id', 21)),
				maxDepth: 2,
				depthColumn: 'level',
			})
			.columns(['id', 'level'])
			.where(gt('id', 9))
			.orderBy('level');
		expect(walk.dump()).toMatchObject({
			sql: sqlite
				? 'WITH RECURSIVE "tree" AS (SELECT "__dbsp_recursive_anchor".* FROM (SELECT "categories"."id", 0 AS "level" FROM "main"."categories" WHERE "categories"."id" = $1 LIMIT 1) AS "__dbsp_recursive_anchor" UNION ALL SELECT "categories"."id" AS "id", "dbsp_int32_result"("previous"."level" + 1) AS "level" FROM "main"."categories" JOIN "tree" AS "previous" ON "categories"."parent" = "previous"."id" WHERE "categories"."tenant" = $2 AND "categories"."id" <> $3 AND "previous"."level" < $4) SELECT "tree"."id", "tree"."level" FROM "tree" WHERE "tree"."id" > $5 ORDER BY "tree"."level" ASC NULLS LAST'
				: 'WITH RECURSIVE tree AS ((SELECT categories.id, 0 AS level FROM pg_temp.categories WHERE categories.id = $1 LIMIT 1) UNION ALL SELECT categories.id AS id, previous.level + 1 AS level FROM pg_temp.categories JOIN tree AS previous ON categories.parent = previous.id WHERE categories.tenant = $2 AND categories.id <> $3 AND previous.level < $4) SELECT tree.id, tree.level FROM tree WHERE tree.id > $5 ORDER BY tree.level ASC',
			params: sqlite ? [10n, 7n, 21n, 2, 9n] : [10, 7, 21, 2, 9],
		});
		expect(await walk.all()).toStrictEqual([
			{ id: 10, level: 0 },
			{ id: 20, level: 1 },
			{ id: 30, level: 2 },
		]);
		const graph = createOrm({ model: definition.model, adapter });
		for (const unionAll of [false, true]) {
			const reachable = () =>
				graph.recursive('reach', {
					base: graph
						.withoutDefaultFilters()
						.select('categories')
						.where(eq('id', 10))
						.columns([literal(1).as('id'), literal(0).as('depth')]),
					step: graph
						.select('reach')
						.join('edges', {
							type: 'left',
							on: eq('reach.id', exprRef('edges.source')),
						})
						.where(isNotNull('edges.target'))
						.columns([
							exprRef('edges.target').as('id'),
							op('+', exprRef('reach.depth'), literal(1)).as('depth'),
						]),
					maxDepth: 3,
					unionAll,
				});
			const reached = reachable()
				.columns(['id', 'depth'])
				.orderBy('depth')
				.orderBy('id');
			const union = unionAll ? 'UNION ALL' : 'UNION';
			const graphSql = sqlite
				? `WITH RECURSIVE "reach" AS (SELECT 1 AS "id", 0 AS "depth" FROM "main"."categories" WHERE "categories"."id" = $1 ${union} SELECT "edges"."target" AS "id", "dbsp_int32_result"("reach"."depth" + 1) AS "depth" FROM "reach" LEFT JOIN "main"."edges" AS "edges" ON "reach"."id" = "edges"."source" WHERE "edges"."target" IS NOT NULL AND "reach"."depth" < $2)`
				: `WITH RECURSIVE reach AS (SELECT 1 AS id, 0 AS depth FROM pg_temp.categories WHERE categories.id = $1 ${union} SELECT edges.target AS id, reach.depth + 1 AS depth FROM reach LEFT JOIN pg_temp.edges AS edges ON reach.id = edges.source WHERE edges.target IS NOT NULL AND reach.depth < $2)`;
			expect(reached.dump()).toMatchObject({
				sql: sqlite
					? `${graphSql} SELECT "reach"."id", "reach"."depth" FROM "reach" ORDER BY "reach"."depth" ASC NULLS LAST, "reach"."id" ASC NULLS LAST`
					: `${graphSql} SELECT reach.id, reach.depth FROM reach ORDER BY reach.depth ASC, reach.id ASC`,
				params: sqlite ? [10n, 3] : [10, 3],
			});
			expect(await reached.all()).toStrictEqual(
				unionAll
					? [
							{ id: 1, depth: 0 },
							{ id: 2, depth: 1 },
							{ id: 3, depth: 1 },
							{ id: 4, depth: 2 },
							{ id: 4, depth: 2 },
							{ id: 2, depth: 3 },
							{ id: 2, depth: 3 },
						]
					: [
							{ id: 1, depth: 0 },
							{ id: 2, depth: 1 },
							{ id: 3, depth: 1 },
							{ id: 4, depth: 2 },
							{ id: 2, depth: 3 },
						],
			);
			if (!unionAll) {
				const grouped = reachable()
					.columns(['id', cast(count(), 'int').as('total')])
					.where(gt('id', 1))
					.groupBy(['id', 'depth'])
					.distinct()
					.orderBy('id')
					.limit(2)
					.offset(1);
				expect(grouped.dump()).toMatchObject({
					sql: sqlite
						? `${graphSql} SELECT DISTINCT "reach"."id", CAST("count"(*) AS int) AS "total" FROM "reach" WHERE "reach"."id" > $3 GROUP BY "reach"."id", "reach"."depth" ORDER BY "reach"."id" ASC NULLS LAST LIMIT 2 OFFSET 1`
						: `${graphSql} SELECT DISTINCT reach.id, CAST(count(*) AS int) AS total FROM reach WHERE reach.id > $3 GROUP BY reach.id, reach.depth ORDER BY reach.id ASC LIMIT 2 OFFSET 1`,
					params: sqlite ? [10n, 3, 1n] : [10, 3, 1],
				});
				expect(await grouped.all()).toStrictEqual([
					{ id: 3, total: 1 },
					{ id: 4, total: 1 },
				]);
			}
		}
	}
});

it('matches nullable typed recursive outputs and a correlated step scalar', async (test) => {
	const definition = schema({
		counters: {
			id: { type: 'integer', primaryKey: true },
			successor: { type: 'integer', nullable: true },
			amount: { type: 'bigint', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const data = `TABLE counters (id INTEGER PRIMARY KEY, successor INTEGER, amount BIGINT);
		INSERT INTO counters VALUES (1, 2, 9007199254740993), (2, 3, NULL), (3, NULL, 9007199254740995);`;
	await client.query(`CREATE TEMP ${data}`);
	database.exec(`CREATE ${data}`);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		schemaName: 'pg_temp',
	});
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const sqlite = engine === 'SQLite';
		const orm = createOrm({ schema: definition, adapter });
		const walk = orm
			.recursive('feedback', {
				base: orm
					.select('counters')
					.where(eq('id', 1))
					.columns([
						'id',
						'successor',
						exprRef('counters.amount').as('value', { js: 'string' }),
					]),
				step: orm
					.select('counters')
					.join('feedback', {
						as: 'previous',
						on: eq('counters.id', exprRef('previous.successor')),
					})
					.columns([
						exprRef('counters.id').as('stepId'),
						exprRef('counters.successor').as('stepSuccessor'),
						subquery('counters')
							.where(eq('id', outerRef('previous.successor')))
							.select('amount')
							.asExpr('stepValue', { js: 'string' }),
					]),
			})
			.columns(['id', 'value'])
			.orderBy('id');
		expect(walk.dump()).toMatchObject({
			sql: sqlite
				? 'WITH RECURSIVE "feedback" AS (SELECT "counters"."id", "counters"."successor", "counters"."amount" AS "value" FROM "main"."counters" WHERE "counters"."id" = $1 UNION ALL SELECT "counters"."id" AS "stepId", "counters"."successor" AS "stepSuccessor", (SELECT "amount" FROM (SELECT "amount", "count"(*) OVER () AS "__dbsp_scalar_count" FROM (SELECT "amount" FROM (SELECT "counters_1"."amount" FROM "main"."counters" AS "counters_1" WHERE "counters_1"."id" = "previous"."successor") LIMIT 2)) WHERE CASE WHEN "__dbsp_scalar_count" > 1 THEN "dbsp_many_rows"() ELSE 1 END) AS "stepValue" FROM "main"."counters" JOIN "feedback" AS "previous" ON "counters"."id" = "previous"."successor") SELECT "feedback"."id", "feedback"."value" FROM "feedback" ORDER BY "feedback"."id" ASC NULLS LAST'
				: 'WITH RECURSIVE feedback AS (SELECT counters.id, counters.successor, counters.amount AS value FROM pg_temp.counters WHERE counters.id = $1 UNION ALL SELECT counters.id AS "stepId", counters.successor AS "stepSuccessor", (SELECT counters_1.amount FROM pg_temp.counters AS counters_1 WHERE counters_1.id = previous.successor) AS "stepValue" FROM pg_temp.counters JOIN feedback AS previous ON counters.id = previous.successor) SELECT feedback.id, feedback.value FROM feedback ORDER BY feedback.id ASC',
			params: sqlite ? [1n] : [1],
		});
		expect(await walk.all()).toStrictEqual([
			{ id: 1, value: '9007199254740993' },
			{ id: 2, value: null },
			{ id: 3, value: '9007199254740995' },
		]);
	}
});

it('matches recursive reads over mixed JSONB outputs and locally scoped ordering', async (test) => {
	const definition = schema({
		nodes: {
			id: 'integer',
			parent: { type: 'integer', nullable: true },
			document: 'jsonb',
			price: { type: 'decimal', dbType: 'numeric(24,8)' },
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const seed = `INSERT INTO nodes VALUES (1, NULL, '{"seed":1}', '1.00000000'),
		(2, 1, '{"seed":2}', '2.00000000');`;
	await client.query(
		`CREATE TEMP TABLE nodes(id INT, parent INT, document JSONB, price NUMERIC(24,8)); ${seed}`,
	);
	database.exec(
		`CREATE TABLE nodes(id INT, parent INT, document TEXT, price TEXT); ${seed}`,
	);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		schemaName: 'pg_temp',
	});
	for (const adapter of [pg, createSqliteAdapter(database)]) {
		const sqlite = adapter !== pg;
		const orm = createOrm({ schema: definition, adapter });
		const next = (binding: string) =>
			orm.select('nodes').join(binding, {
				as: 'previous',
				on: eq('nodes.parent', exprRef('previous.id')),
			});
		const json = orm
			.recursive('walk', {
				base: orm
					.select('nodes')
					.where(eq('id', 1))
					.columns(['id', 'document']),
				step: next('walk').columns([
					exprRef('nodes.id').as('id'),
					fn('jsonb_build_object', literal('made'), literal(2)).as('document'),
				]),
			})
			.columns(['id', 'document'])
			.orderBy('id');
		expect(json.dump()).toMatchObject({
			sql: sqlite
				? `WITH RECURSIVE "walk" AS (SELECT "nodes"."id", "nodes"."document" FROM "main"."nodes" WHERE "nodes"."id" = $1 UNION ALL SELECT "nodes"."id" AS "id", "dbsp_jsonb_normalize"("json_object"('made', 2)) AS "document" FROM "main"."nodes" JOIN "walk" AS "previous" ON "nodes"."parent" = "previous"."id") SELECT "walk"."id", "walk"."document" FROM "walk" ORDER BY "walk"."id" ASC NULLS LAST`
				: `WITH RECURSIVE walk AS (SELECT nodes.id, nodes.document FROM pg_temp.nodes WHERE nodes.id = $1 UNION ALL SELECT nodes.id AS id, jsonb_build_object('made', 2) AS document FROM pg_temp.nodes JOIN walk AS previous ON nodes.parent = previous.id) SELECT walk.id, walk.document FROM walk ORDER BY walk.id ASC`,
			params: sqlite ? [1n] : [1],
		});
		expect(await json.all()).toStrictEqual([
			{ id: 1, document: { seed: 1 } },
			{ id: 2, document: { made: 2 } },
		]);
		const name = '__dbsp_order_values';
		const ordered = orm
			.recursive(name, {
				base: orm
					.select('nodes')
					.columns(['id', lag('price').orderBy('id').as('observed')])
					.orderBy('observed')
					.limit(1),
				step: next(name).columns([
					exprRef('nodes.id').as('id'),
					exprRef('previous.observed').as('observed'),
				]),
			})
			.columns(['id', 'observed'])
			.orderBy('id');
		const orderedValue = '"__dbsp_order_values"."__dbsp_order_value_1"';
		const nonnegative = `"substr"(${orderedValue}, 1, 1) <> '-'`;
		const magnitude = `"printf"('%06d', "instr"("ltrim"(${orderedValue}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${orderedValue}, '-'), '.', ''), '0')`;
		expect(ordered.dump()).toMatchObject({
			sql: sqlite
				? `WITH RECURSIVE "__dbsp_order_values" AS (SELECT "__dbsp_recursive_anchor".* FROM (WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "nodes"."id" AS "__dbsp_order_value_0", "lag"("nodes"."price") OVER (ORDER BY "nodes"."id" ASC NULLS LAST) AS "__dbsp_order_value_1" FROM "main"."nodes") SELECT "__dbsp_order_values"."__dbsp_order_value_0" AS "id", ${orderedValue} AS "observed" FROM "__dbsp_order_values" ORDER BY ${nonnegative} ASC NULLS LAST, "iif"(NOT (${nonnegative}), ${magnitude}, NULL) DESC NULLS FIRST, "iif"(${nonnegative}, ${magnitude}, NULL) ASC NULLS LAST LIMIT 1) AS "__dbsp_recursive_anchor" UNION ALL SELECT "nodes"."id" AS "id", "previous"."observed" AS "observed" FROM "main"."nodes" JOIN "__dbsp_order_values" AS "previous" ON "nodes"."parent" = "previous"."id") SELECT "__dbsp_order_values"."id", "__dbsp_order_values"."observed" FROM "__dbsp_order_values" ORDER BY "__dbsp_order_values"."id" ASC NULLS LAST`
				: 'WITH RECURSIVE __dbsp_order_values AS ((SELECT nodes.id, lag(nodes.price) OVER (ORDER BY nodes.id ASC) AS observed FROM pg_temp.nodes ORDER BY observed ASC LIMIT 1) UNION ALL SELECT nodes.id AS id, previous.observed AS observed FROM pg_temp.nodes JOIN __dbsp_order_values AS previous ON nodes.parent = previous.id) SELECT __dbsp_order_values.id, __dbsp_order_values.observed FROM __dbsp_order_values ORDER BY __dbsp_order_values.id ASC',
			params: [],
		});
		expect(await ordered.all()).toStrictEqual([
			{ id: 2, observed: '1.00000000' },
		]);
	}
});

it('matches guarded scalar reads and rejects partial named writes on both engines', async (test) => {
	const id = { type: 'integer', primaryKey: true } as const;
	const amount = { type: 'bigint', nullable: true } as const;
	const definition = schema({
		departments: { id },
		employees: {
			id,
			dep: 'integer',
			amount,
			name: { type: 'text', nullable: true },
			payload: { type: 'string', dbType: 'bytea', nullable: true },
		},
		snapshots: { id, amount },
		generated: { id: { ...id, autoIncrement: true } },
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const seed = `INSERT INTO departments VALUES (1), (2), (3);
		INSERT INTO employees(id, dep, amount) VALUES (1, 1, 9223372036854775807), (2, 3, NULL), (3, 3, NULL);
		INSERT INTO snapshots VALUES (99, 99);`;
	await client.query(`CREATE TEMP TABLE departments(id INT PRIMARY KEY);
		CREATE TEMP TABLE employees(id INT PRIMARY KEY, dep INT, amount BIGINT, payload BYTEA, name TEXT);
		CREATE TEMP TABLE snapshots(id INT PRIMARY KEY, amount BIGINT);
		CREATE TEMP TABLE generated(id INT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY);
		${seed} UPDATE employees SET payload = decode('00ff', 'hex'), name = '007' WHERE id = 1;`);
	database.exec(`CREATE TABLE departments(id INT PRIMARY KEY);
		CREATE TABLE employees(id INT PRIMARY KEY, dep INT, amount INTEGER, payload BLOB, name TEXT);
		CREATE TABLE snapshots(id INT PRIMARY KEY, amount INTEGER);
		CREATE TABLE generated(id INTEGER PRIMARY KEY AUTOINCREMENT);
		${seed} UPDATE employees SET payload = x'00ff', name = '007' WHERE id = 1;`);
	const postgres = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	const guard = (
		field: string,
		body: string,
		countLabel = '__dbsp_scalar_count',
	) =>
		`(SELECT "${field}" FROM (SELECT "${field}", "count"(*) OVER () AS "${countLabel}" FROM (SELECT "${field}" FROM (${body}) LIMIT 2)) WHERE CASE WHEN "${countLabel}" > 1 THEN "dbsp_many_rows"() ELSE 1 END)`;
	const employeeAmount = guard(
		'amount',
		'SELECT "employees"."amount" FROM "main"."employees" WHERE "employees"."dep" = "departments"."id"',
	);
	const employeeBytes = guard(
		'payload',
		'SELECT "employees_1"."payload" FROM "main"."employees" AS "employees_1" WHERE "employees_1"."dep" = "departments"."id"',
	);
	for (const [engine, adapter] of [
		['PostgreSQL', postgres],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const sqlite = engine === 'SQLite';
		const orm = createOrm({ schema: definition, adapter });
		const departments = orm.select('departments');
		const related = () =>
			subquery('employees').where(eq('dep', outerRef('id')));
		const projection = () =>
			[
				'id',
				related().select('amount').asExpr('amount'),
				related().select('payload').asExpr('bytes'),
			] as const;
		const lookup = departments
			.columns(projection())
			.where(lte('id', 2))
			.orderBy('id');
		const selected = sqlite
			? `SELECT "departments"."id", ${employeeAmount} AS "amount", ${employeeBytes} AS "bytes" FROM "main"."departments"`
			: 'SELECT departments.id, (SELECT employees.amount FROM pg_temp.employees WHERE employees.dep = departments.id) AS amount, (SELECT employees_1.payload FROM pg_temp.employees AS employees_1 WHERE employees_1.dep = departments.id) AS bytes FROM pg_temp.departments';
		expect(lookup.dump()).toMatchObject({
			sql: `${selected}${sqlite ? ' WHERE "departments"."id" <= $1 ORDER BY "departments"."id" ASC NULLS LAST' : ' WHERE departments.id <= $1 ORDER BY departments.id ASC'}`,
			params: sqlite ? [2n] : [2],
		});
		expect(await lookup.all()).toStrictEqual([
			{ id: 1, amount: 9223372036854775807n, bytes: Buffer.from([0, 255]) },
			{ id: 2, amount: null, bytes: null },
		]);
		const limited = departments
			.where(eq('id', 1))
			.columns([
				orm
					.select('employees')
					.columns(['id'])
					.orderBy(exprRef('employees.id'), 'desc')
					.limit(1)
					.asExpr('last'),
				related().count().asExpr('n'),
			]);
		expect(limited.dump()).toMatchObject({
			sql: sqlite
				? 'SELECT (SELECT "employees"."id" FROM "main"."employees" ORDER BY "employees"."id" DESC NULLS FIRST LIMIT 1) AS "last", (SELECT "count"(*) FROM "main"."employees" AS "employees_1" WHERE "employees_1"."dep" = "departments"."id") AS "n" FROM "main"."departments" WHERE "departments"."id" = $1'
				: 'SELECT (SELECT employees.id FROM pg_temp.employees ORDER BY employees.id DESC LIMIT 1) AS last, (SELECT count(*) FROM pg_temp.employees AS employees_1 WHERE employees_1.dep = departments.id) AS n FROM pg_temp.departments WHERE departments.id = $1',
			params: sqlite ? [1n] : [1],
		});
		expect(await limited.all()).toStrictEqual([{ last: 3, n: 1n }]);
		const limitedToTwo = departments
			.where(eq('id', 1))
			.columns([
				orm
					.select('employees')
					.columns(['id'])
					.orderBy('id', 'desc')
					.limit(2)
					.asExpr('last'),
			]);
		expect(limitedToTwo.dump()).toMatchObject({
			sql: sqlite
				? `SELECT ${guard('id', 'SELECT "employees"."id" FROM "main"."employees" ORDER BY "employees"."id" DESC NULLS FIRST LIMIT 2')} AS "last" FROM "main"."departments" WHERE "departments"."id" = $1`
				: 'SELECT (SELECT employees.id FROM pg_temp.employees ORDER BY employees.id DESC LIMIT 2) AS last FROM pg_temp.departments WHERE departments.id = $1',
			params: sqlite ? [1n] : [1],
		});
		await expect(limitedToTwo.all()).rejects.toMatchObject({ code: '21000' });
		const filtered = createOrm({
			schema: schema(
				{ departments: { id }, employees: { id, dep: 'integer' } },
				undefined,
				{ defaultFilters: { employees: eq('id', 2) } },
			),
			adapter,
		});
		const issued = filtered
			.withoutDefaultFilters()
			.select('departments')
			.where(eq('id', 3))
			.columns([
				filtered
					.select('employees')
					.where(eq('dep', outerRef('id')))
					.columns(['id'])
					.asExpr('employee'),
			]);
		expect(issued.dump()).toMatchObject({
			sql: sqlite
				? `SELECT ${guard('id', 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1 AND "employees"."dep" = "departments"."id"')} AS "employee" FROM "main"."departments" WHERE "departments"."id" = $2`
				: 'SELECT (SELECT employees.id FROM pg_temp.employees WHERE employees.id = $1 AND employees.dep = departments.id) AS employee FROM pg_temp.departments WHERE departments.id = $2',
			params: sqlite ? [2n, 3n] : [2, 3],
		});
		expect(await issued.all()).toStrictEqual([{ employee: 2 }]);
		const offset = departments.where(eq('id', 1)).columns([
			orm
				.select('employees')
				.columns([
					exprRef('employees.id').as('picked'),
					exprRef('employees.id').as('picked'),
				])
				.orderBy('picked')
				.offset(2)
				.asExpr('last'),
		]);
		expect(offset.dump()).toMatchObject({
			sql: sqlite
				? `SELECT ${guard('picked', 'SELECT "employees"."id" AS "picked" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST LIMIT -1 OFFSET 2')} AS "last" FROM "main"."departments" WHERE "departments"."id" = $1`
				: 'SELECT (SELECT employees.id AS picked FROM pg_temp.employees ORDER BY picked ASC OFFSET 2) AS last FROM pg_temp.departments WHERE departments.id = $1',
			params: sqlite ? [1n] : [1],
		});
		expect(await offset.all()).toStrictEqual([{ last: 3 }]);
		const eqLookup = departments
			.columns(['id'])
			.where(lte('id', 2))
			.where(eq('id', subquery('employees').where(eq('id', 1)).select('id')));
		expect(eqLookup.dump()).toMatchObject({
			sql: sqlite
				? `SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" <= $1 AND "departments"."id" = ${guard('id', 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $2')}`
				: 'SELECT departments.id FROM pg_temp.departments WHERE departments.id <= $1 AND departments.id = (SELECT employees.id FROM pg_temp.employees WHERE employees.id = $2)',
			params: sqlite ? [2n, 1n] : [2, 1],
		});
		expect(await eqLookup.all()).toStrictEqual([{ id: 1 }]);
		const gtLookup = orm
			.withCte('criteria')
			.fromUnnest(
				{ id: [1, 2, 4], floor: [1, 9, 10] },
				{ id: 'int4', floor: 'int4' },
			)
			.query((q) =>
				q
					.select('criteria')
					.columns(['id'])
					.where(
						gt(
							'floor',
							subquery('employees')
								.where(eq('id', outerRef('criteria.id')))
								.select('dep'),
						),
					)
					.orderBy('id'),
			);
		expect(gtLookup.dump()).toMatchObject({
			sql: sqlite
				? `WITH "criteria" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", CAST("__dbsp_batch_rows"."value" ->> 1 AS INTEGER) AS "floor" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") SELECT "criteria"."id" FROM "criteria" WHERE "criteria"."floor" > ${guard('dep', 'SELECT "employees"."dep" FROM "main"."employees" WHERE "employees"."id" = "criteria"."id"')} ORDER BY "criteria"."id" ASC NULLS LAST`
				: 'WITH criteria AS (SELECT t.id AS id, t.floor AS floor FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS floor) AS t) SELECT criteria.id FROM criteria WHERE criteria.floor > (SELECT employees.dep FROM pg_temp.employees WHERE employees.id = criteria.id) ORDER BY criteria.id ASC',
			params: sqlite
				? ['[["1","1"],["2","9"],["4","10"]]']
				: [
						[1, 2, 4],
						[1, 9, 10],
					],
		});
		expect(await gtLookup.all()).toStrictEqual([{ id: 2 }]);
		const dotted = orm.withCte('labeled').as(
			orm
				.select('employees')
				.columns([exprRef('employees.id').as('pay.amount')])
				.where(eq('id', 2)),
		);
		for (const [columns, pgProjection] of [
			[['*'], 'labeled.*'],
			[[], '*'],
			[['pay.amount'], 'labeled."pay.amount"'],
		] as const) {
			const closed = dotted.query((q) =>
				q
					.select('departments')
					.where(eq('id', 1))
					.columns([q.select('labeled').columns(columns).asExpr('amount')]),
			);
			expect(closed.dump()).toMatchObject({
				sql: sqlite
					? `WITH "labeled" AS (SELECT "employees"."id" AS "pay.amount" FROM "main"."employees" WHERE "employees"."id" = $1) SELECT ${guard('pay.amount', 'SELECT "labeled"."pay.amount" FROM "labeled"')} AS "amount" FROM "main"."departments" WHERE "departments"."id" = $2`
					: `WITH labeled AS (SELECT employees.id AS "pay.amount" FROM pg_temp.employees WHERE employees.id = $1) SELECT (SELECT ${pgProjection} FROM labeled) AS amount FROM pg_temp.departments WHERE departments.id = $2`,
				params: sqlite ? [2n, 1n] : [2, 1],
			});
			expect(await closed.all()).toStrictEqual([{ amount: 2 }]);
		}
		const namedFields = orm.withCte('sp').as(
			orm
				.select('employees')
				.where(eq('id', 1))
				.columns(['id', exprRef('name').as('sp.id')]),
		);
		const differentTypes = namedFields.query((q) =>
			q
				.select('departments')
				.where(eq('id', 1))
				.columns([
					subquery('sp').select('sp.id').asExpr('text_value'),
					q
						.select('sp')
						.columns([exprRef('sp.id')])
						.asExpr('integer_value'),
				]),
		);
		const wrongAssignment = namedFields
			.withCte('invalid_keys')
			.as((q) =>
				q
					.select('departments')
					.where(eq('id', 1))
					.columns([subquery('sp').select('sp.id').asExpr('id')]),
			)
			.query((q) =>
				q.insert('generated').from('invalid_keys', { columns: ['id'] }),
			);
		await expect(wrongAssignment.execute()).rejects.toThrow(
			sqlite
				? /Column "id" expects .*integer/i
				: /is of type integer but expression is of type text/,
		);
		expect(await orm.select('generated').all()).toStrictEqual([]);
		expect(await differentTypes.all()).toStrictEqual([
			{ text_value: '007', integer_value: 1 },
		]);
		const named = orm
			.withCte('input')
			.fromUnnest({ v: [9223372036854775807n] }, { v: 'int8' })
			.withCte('source')
			.as((q) =>
				q
					.select('input')
					.columns([
						exprRef('input.v').as('__DBSP_SCALAR_COUNT', { js: 'string' }),
					]),
			);
		const wide = named.query((q) =>
			q
				.select('departments')
				.where(eq('id', 1))
				.columns([
					subquery('source').select('*').asExpr('wide', { js: 'string' }),
				]),
		);
		expect(wide.dump()).toMatchObject({
			sql: sqlite
				? `WITH "input" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "v" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows"), "source" AS (SELECT "input"."v" AS "__DBSP_SCALAR_COUNT" FROM "input") SELECT ${guard('__DBSP_SCALAR_COUNT', 'SELECT "source"."__DBSP_SCALAR_COUNT" FROM "source"', '__dbsp_scalar_count_1')} AS "wide" FROM "main"."departments" WHERE "departments"."id" = $2`
				: 'WITH input AS (SELECT t.v AS v FROM (SELECT pg_catalog.unnest(CAST($1 AS int8[])) AS v) AS t), source AS (SELECT input.v AS "__DBSP_SCALAR_COUNT" FROM input) SELECT (SELECT source.* FROM source) AS wide FROM pg_temp.departments WHERE departments.id = $2',
			params: sqlite
				? ['[["9223372036854775807"]]', 1n]
				: [[9223372036854775807n], 1],
		});
		expect(await wide.all()).toStrictEqual([{ wide: '9223372036854775807' }]);
		if (sqlite) {
			const inherited = named.query((q) =>
				q
					.select('departments')
					.where(eq('id', 1))
					.columns([
						subquery('source').select('*').asExpr('wide'),
						subquery('source').select('*').asExpr('override', { js: 'bigint' }),
					]),
			);
			expect(await inherited.all()).toStrictEqual([
				{ wide: '9223372036854775807', override: 9223372036854775807n },
			]);
		}
		const excess = departments
			.where(eq('id', 3))
			.columns([related().select('amount').asExpr('amount')]);
		await expect(excess.all()).rejects.toMatchObject({ code: '21000' });
		const write = orm
			.withCte('proposal')
			.as(
				departments
					.orderBy('id')
					.columns(['id', related().select('amount').asExpr('amount')]),
			)
			.query((q) =>
				q.insert('snapshots').from('proposal', { columns: ['id', 'amount'] }),
			);
		expect(write.dump()).toMatchObject({
			sql: sqlite
				? `INSERT INTO "main"."snapshots" ("id", "amount") WITH "proposal" AS (SELECT "departments"."id", ${employeeAmount} AS "amount" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST) SELECT "proposal"."id", "proposal"."amount" FROM "proposal"`
				: 'INSERT INTO pg_temp.snapshots (id, amount) WITH proposal AS (SELECT departments.id, (SELECT employees.amount FROM pg_temp.employees WHERE employees.dep = departments.id) AS amount FROM pg_temp.departments ORDER BY departments.id ASC) SELECT proposal.id, proposal.amount FROM proposal',
			params: [],
		});
		await expect(write.execute()).rejects.toMatchObject({ code: '21000' });
		expect(await orm.select('snapshots').all()).toStrictEqual([
			{ id: 99, amount: 99n },
		]);
		if (sqlite) {
			const mutation = orm
				.update('snapshots')
				.set({ amount: 12n })
				.where(eq('id', subquery('snapshots').select('id')));
			const prepare = vi.spyOn(database, 'prepare');
			try {
				await expect(mutation.execute()).rejects.toThrow(
					'Scalar field subquery in this comparison in a SQLite read is not supported yet (#2341). Use an equality or greater-than comparison in a read’s root WHERE, or read the scalar separately.',
				);
				expect(prepare).not.toHaveBeenCalled();
			} finally {
				prepare.mockRestore();
			}
			expect(await orm.select('snapshots').all()).toStrictEqual([
				{ id: 99, amount: 99n },
			]);
		}
		const missingSource = orm
			.withCte('keys')
			.as(
				departments
					.where(eq('id', 2))
					.columns([related().select('id').asExpr('id')]),
			);
		const missing = missingSource.query((q) =>
			q.insert('generated').from('keys', { columns: ['id'] }),
		);
		expect(missing.dump()).toMatchObject({
			sql: sqlite
				? `INSERT INTO "main"."generated" ("id") SELECT CASE WHEN "__dbsp_input"."id" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."id", 'id', 'integer', 'generated') ELSE "__dbsp_input"."id" END AS "id" FROM (WITH "keys" AS (SELECT ${guard('id', 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."dep" = "departments"."id"')} AS "id" FROM "main"."departments" WHERE "departments"."id" = $1) SELECT "keys"."id" FROM "keys") AS "__dbsp_input"`
				: 'INSERT INTO pg_temp.generated (id) WITH keys AS (SELECT (SELECT employees.id FROM pg_temp.employees WHERE employees.dep = departments.id) AS id FROM pg_temp.departments WHERE departments.id = $1) SELECT keys.id FROM keys',
			params: sqlite ? [2n] : [2],
		});
		await expect(missing.execute()).rejects.toThrow(
			sqlite ? /omit the generated column/ : /violates not-null constraint/,
		);
		const missingUpsert = missingSource.query((q) =>
			q
				.upsert('generated')
				.from('keys', { columns: ['id'] })
				.onConflict(['id'])
				.doNothing(),
		);
		expect(missingUpsert.dump()).toMatchObject({
			sql: sqlite
				? `INSERT INTO "main"."generated" ("id") SELECT CASE WHEN "__dbsp_input"."id" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."id", 'id', 'integer', 'generated') ELSE "__dbsp_input"."id" END AS "id" FROM (WITH "keys" AS (SELECT ${guard('id', 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."dep" = "departments"."id"')} AS "id" FROM "main"."departments" WHERE "departments"."id" = $1) SELECT "keys"."id" FROM "keys") AS "__dbsp_input" WHERE 1 ON CONFLICT ("id") DO NOTHING`
				: 'INSERT INTO pg_temp.generated (id) WITH keys AS (SELECT (SELECT employees.id FROM pg_temp.employees WHERE employees.dep = departments.id) AS id FROM pg_temp.departments WHERE departments.id = $1) SELECT keys.id FROM keys ON CONFLICT (id) DO NOTHING',
			params: sqlite ? [2n] : [2],
		});
		await expect(missingUpsert.execute()).rejects.toThrow(
			sqlite ? /omit the generated column/ : /violates not-null constraint/,
		);
		expect(await orm.select('generated').all()).toStrictEqual([]);
	}
});

it('matches aggregate scalars and named reads on PostgreSQL and SQLite', async () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema(
		{
			departments: { id },
			employees: {
				id,
				departmentId: 'integer',
				salary: { type: 'integer', nullable: true },
			},
			quotas: {
				id,
				departmentId: 'integer',
				amount: { type: 'bigint', js: 'string' },
			},
			assignments: {
				id,
				departmentId: 'integer',
				slot: 'integer',
				approved: 'integer',
			},
		},
		undefined,
		{ defaultFilters: { employees: gt('salary', 15) } },
	);
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `
		CREATE TEMP TABLE departments(id INTEGER PRIMARY KEY);
		CREATE TEMP TABLE employees(id INTEGER PRIMARY KEY, "departmentId" INTEGER NOT NULL, salary INTEGER);
		CREATE TEMP TABLE quotas(id INTEGER PRIMARY KEY, "departmentId" INTEGER NOT NULL, amount BIGINT NOT NULL);
		CREATE TEMP TABLE totals("departmentId" INTEGER NOT NULL, n BIGINT, missing INTEGER);
		CREATE TEMP TABLE assignments(id INTEGER PRIMARY KEY, "departmentId" INTEGER NOT NULL, slot INTEGER NOT NULL, approved INTEGER NOT NULL);
		INSERT INTO departments VALUES (1), (2), (3);
		INSERT INTO employees VALUES (1,1,10), (2,1,NULL), (3,1,30), (4,2,20);
		INSERT INTO quotas VALUES (1,1,9223372036854775807), (2,1,1), (3,2,2);
		INSERT INTO totals VALUES (99,99,456);
		INSERT INTO assignments VALUES (1,1,1,0), (2,1,2,1), (3,2,1,1), (4,2,2,0);`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', ''));
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const compare = async (
		build: (orm: typeof sqlite) => {
			dump(): { sql: string; params: readonly unknown[] };
			all(): Promise<readonly unknown[]>;
		},
		pgExpected: [string, readonly unknown[]],
		liteExpected: [string, readonly unknown[]],
		rows: readonly unknown[],
	) => {
		for (const [orm, expected] of [
			[postgres, pgExpected],
			[sqlite, liteExpected],
		] as const) {
			const query = build(orm);
			const { sql, params } = query.dump();
			expect([sql, params]).toStrictEqual(expected);
			expect(await query.all()).toStrictEqual(rows);
		}
	};
	const correlation = eq('departmentId', outerRef('id'));
	const related = () => subquery('employees').where(correlation);
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.select('departments')
				.columns([
					'id',
					related().count().asExpr('n'),
					related().where(gt('salary', 15)).count().asExpr('high'),
				])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT count(*) FROM pg_temp.employees WHERE employees."departmentId" = departments.id) AS n, (SELECT count(*) FROM pg_temp.employees AS employees_1 WHERE employees_1."departmentId" = departments.id AND employees_1.salary > $1) AS high FROM pg_temp.departments ORDER BY departments.id ASC',
			[15],
		],
		[
			'SELECT "departments"."id", (SELECT "count"(*) FROM "main"."employees" WHERE "employees"."departmentId" = "departments"."id") AS "n", (SELECT "count"(*) FROM "main"."employees" AS "employees_1" WHERE "employees_1"."departmentId" = "departments"."id" AND "employees_1"."salary" > $1) AS "high" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[15n],
		],
		[
			{ id: 1, n: 3n, high: 1n },
			{ id: 2, n: 1n, high: 1n },
			{ id: 3, n: 0n, high: 0n },
		],
	);
	await compare(
		(orm) =>
			orm
				.select('departments')
				.columns([
					'id',
					related().count().asExpr('detached'),
					orm.select('employees').where(correlation).count().asExpr('issued'),
					orm
						.withoutDefaultFilters()
						.select('employees')
						.where(correlation)
						.count()
						.asExpr('unfiltered'),
				])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT count(*) FROM pg_temp.employees WHERE employees.salary > $1 AND employees."departmentId" = departments.id) AS detached, (SELECT count(*) FROM pg_temp.employees AS employees_1 WHERE employees_1.salary > $2 AND employees_1."departmentId" = departments.id) AS issued, (SELECT count(*) FROM pg_temp.employees AS employees_2 WHERE employees_2."departmentId" = departments.id) AS unfiltered FROM pg_temp.departments ORDER BY departments.id ASC',
			[15, 15],
		],
		[
			'SELECT "departments"."id", (SELECT "count"(*) FROM "main"."employees" WHERE "employees"."salary" > $1 AND "employees"."departmentId" = "departments"."id") AS "detached", (SELECT "count"(*) FROM "main"."employees" AS "employees_1" WHERE "employees_1"."salary" > $2 AND "employees_1"."departmentId" = "departments"."id") AS "issued", (SELECT "count"(*) FROM "main"."employees" AS "employees_2" WHERE "employees_2"."departmentId" = "departments"."id") AS "unfiltered" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[15n, 15n],
		],
		[
			{ id: 1, detached: 1n, issued: 1n, unfiltered: 3n },
			{ id: 2, detached: 1n, issued: 1n, unfiltered: 1n },
			{ id: 3, detached: 0n, issued: 0n, unfiltered: 0n },
		],
	);
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.select('departments')
				.columns([
					'id',
					related().count().asExpr('detached'),
					orm.select('employees').where(correlation).count().asExpr('issued'),
				])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT count(*) FROM pg_temp.employees WHERE employees."departmentId" = departments.id) AS detached, (SELECT count(*) FROM pg_temp.employees AS employees_1 WHERE employees_1.salary > $1 AND employees_1."departmentId" = departments.id) AS issued FROM pg_temp.departments ORDER BY departments.id ASC',
			[15],
		],
		[
			'SELECT "departments"."id", (SELECT "count"(*) FROM "main"."employees" WHERE "employees"."departmentId" = "departments"."id") AS "detached", (SELECT "count"(*) FROM "main"."employees" AS "employees_1" WHERE "employees_1"."salary" > $1 AND "employees_1"."departmentId" = "departments"."id") AS "issued" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[15n],
		],
		[
			{ id: 1, detached: 3n, issued: 1n },
			{ id: 2, detached: 1n, issued: 1n },
			{ id: 3, detached: 0n, issued: 0n },
		],
	);
	await compare(
		(orm) => {
			const members = related().count().asExpr('n');
			return orm
				.withoutDefaultFilters()
				.select('departments')
				.columns(['id', members, members])
				.orderBy('n')
				.orderBy('id');
		},
		[
			'SELECT departments.id, (SELECT count(*) FROM pg_temp.employees WHERE employees."departmentId" = departments.id) AS n FROM pg_temp.departments ORDER BY n ASC, departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id", (SELECT "count"(*) FROM "main"."employees" WHERE "employees"."departmentId" = "departments"."id") AS "n" FROM "main"."departments" ORDER BY "n" ASC NULLS LAST, "departments"."id" ASC NULLS LAST',
			[],
		],
		[
			{ id: 3, n: 0n },
			{ id: 2, n: 1n },
			{ id: 1, n: 3n },
		],
	);
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.withCte('totals')
				.as(
					orm
						.withoutDefaultFilters()
						.select('employees')
						.columns([exprRef('salary').as('pay.amount')]),
				)
				.query((db) =>
					db
						.select('totals')
						.columns([
							subquery('totals').max('totals.pay.amount').asExpr('highest'),
						])
						.limit(1),
				),
		[
			'WITH totals AS (SELECT salary AS "pay.amount" FROM pg_temp.employees) SELECT (SELECT max(totals_1."pay.amount") FROM totals AS totals_1) AS highest FROM totals LIMIT 1',
			[],
		],
		[
			'WITH "totals" AS (SELECT "salary" AS "pay.amount" FROM "main"."employees") SELECT (SELECT "max"("totals_1"."pay.amount") FROM "totals" AS "totals_1") AS "highest" FROM "totals" LIMIT 1',
			[],
		],
		[{ highest: 30 }],
	);
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.select('employees')
				.columns(['id', 'salary'])
				.where(eq('salary', subquery('employees').max('salary')))
				.orderBy('id'),
		[
			'SELECT employees.id, employees.salary FROM pg_temp.employees WHERE employees.salary = (SELECT max(employees_1.salary) FROM pg_temp.employees AS employees_1) ORDER BY employees.id ASC',
			[],
		],
		[
			'SELECT "employees"."id", "employees"."salary" FROM "main"."employees" WHERE "employees"."salary" = (SELECT "max"("employees_1"."salary") FROM "main"."employees" AS "employees_1") ORDER BY "employees"."id" ASC NULLS LAST',
			[],
		],
		[{ id: 3, salary: 30 }],
	);
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.select('departments')
				.columns(['id', related().max('salary').asExpr('highest')])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT max(employees.salary) FROM pg_temp.employees WHERE employees."departmentId" = departments.id) AS highest FROM pg_temp.departments ORDER BY departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id", (SELECT "max"("employees"."salary") FROM "main"."employees" WHERE "employees"."departmentId" = "departments"."id") AS "highest" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[],
		],
		[
			{ id: 1, highest: 30 },
			{ id: 2, highest: 20 },
			{ id: 3, highest: null },
		],
	);
	const quotas = () => subquery('quotas').where(correlation);
	await compare(
		(orm) =>
			orm
				.select('departments')
				.columns(['id', quotas().sum('amount').asExpr('total')])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT sum(quotas.amount) FROM pg_temp.quotas WHERE quotas."departmentId" = departments.id) AS total FROM pg_temp.departments ORDER BY departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id", (SELECT "dbsp_integer_sum"("quotas"."amount") FROM "main"."quotas" WHERE "quotas"."departmentId" = "departments"."id") AS "total" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[],
		],
		[
			{ id: 1, total: '9223372036854775808' },
			{ id: 2, total: '2' },
			{ id: 3, total: null },
		],
	);
	await compare(
		(orm) =>
			orm
				.select('departments')
				.columns([
					'id',
					quotas().max('amount').asExpr('highest'),
					quotas().max('amount').asExpr('printed', { js: 'string' }),
				])
				.orderBy('id'),
		[
			'SELECT departments.id, (SELECT max(quotas.amount) FROM pg_temp.quotas WHERE quotas."departmentId" = departments.id) AS highest, (SELECT max(quotas_1.amount) FROM pg_temp.quotas AS quotas_1 WHERE quotas_1."departmentId" = departments.id) AS printed FROM pg_temp.departments ORDER BY departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id", (SELECT "max"("quotas"."amount") FROM "main"."quotas" WHERE "quotas"."departmentId" = "departments"."id") AS "highest", (SELECT "max"("quotas_1"."amount") FROM "main"."quotas" AS "quotas_1" WHERE "quotas_1"."departmentId" = "departments"."id") AS "printed" FROM "main"."departments" ORDER BY "departments"."id" ASC NULLS LAST',
			[],
		],
		[
			{ id: 1, highest: 9223372036854775807n, printed: '9223372036854775807' },
			{ id: 2, highest: 2n, printed: '2' },
			{ id: 3, highest: null, printed: null },
		],
	);
	await compare(
		(orm) =>
			orm
				.withCte('totals')
				.as(
					orm
						.select('quotas')
						.columns(['departmentId', sum('amount').as('n')])
						.groupBy(['departmentId']),
				)
				.query((db) =>
					db
						.select('totals')
						.columns(['n', 'departmentId'])
						.orderBy('departmentId'),
				),
		[
			'WITH totals AS (SELECT quotas."departmentId", sum(quotas.amount) AS n FROM pg_temp.quotas GROUP BY quotas."departmentId") SELECT totals.n, totals."departmentId" FROM totals ORDER BY totals."departmentId" ASC',
			[],
		],
		[
			'WITH "totals" AS (SELECT "quotas"."departmentId", "dbsp_integer_sum"("quotas"."amount") AS "n" FROM "main"."quotas" GROUP BY "quotas"."departmentId") SELECT "totals"."n", "totals"."departmentId" FROM "totals" ORDER BY "totals"."departmentId" ASC NULLS LAST',
			[],
		],
		[
			{ n: '9223372036854775808', departmentId: 1 },
			{ n: '2', departmentId: 2 },
		],
	);
	const grouped = (orm: typeof sqlite) =>
		orm
			.withoutDefaultFilters()
			.select('employees')
			.columns(['departmentId', count().as('n')])
			.groupBy(['departmentId']);
	await compare(
		(orm) =>
			orm
				.withCte('totals')
				.as(grouped(orm).where(gt('id', 0)))
				.query((db) =>
					db
						.select('totals')
						.columns(['departmentId', 'n'])
						.where(
							and(
								gt('n', 2n),
								eq(
									'n',
									subquery('totals').where(gt('departmentId', -1)).max('n'),
								),
							),
						)
						.orderBy('departmentId'),
				),
		[
			'WITH totals AS (SELECT employees."departmentId", count(*) AS n FROM pg_temp.employees WHERE employees.id > $1 GROUP BY employees."departmentId") SELECT totals."departmentId", totals.n FROM totals WHERE totals.n > $2 AND totals.n = (SELECT max(totals_1.n) FROM totals AS totals_1 WHERE totals_1."departmentId" > $3) ORDER BY totals."departmentId" ASC',
			[0, 2n, -1],
		],
		[
			'WITH "totals" AS (SELECT "employees"."departmentId", "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" > $1 GROUP BY "employees"."departmentId") SELECT "totals"."departmentId", "totals"."n" FROM "totals" WHERE "totals"."n" > $2 AND "totals"."n" = (SELECT "max"("totals_1"."n") FROM "totals" AS "totals_1" WHERE "totals_1"."departmentId" > $3) ORDER BY "totals"."departmentId" ASC NULLS LAST',
			[0n, 2n, -1n],
		],
		[{ departmentId: 1, n: 3n }],
	);
	const textCount = (orm: typeof sqlite) =>
		orm
			.withoutDefaultFilters()
			.select('employees')
			.columns(['departmentId', count().as('n', { js: 'string' })])
			.groupBy(['departmentId']);
	for (const orm of [postgres, sqlite]) {
		const read = orm
			.withCte('totals')
			.as(textCount(orm))
			.query((db) =>
				db.select('totals').columns(['departmentId', 'n']).where(gt('n', 2n)),
			);
		expect(await read.all()).toStrictEqual([{ departmentId: 1, n: '3' }]);
	}
	await compare(
		(orm) =>
			orm
				.withCte('totals')
				.as(textCount(orm))
				.query((db) =>
					db
						.select('totals')
						.columns([exprRef('n').as('n', { js: 'bigint' }), 'departmentId'])
						.where(gt('n', 2n))
						.orderBy('departmentId'),
				),
		[
			'WITH totals AS (SELECT employees."departmentId", count(*) AS n FROM pg_temp.employees GROUP BY employees."departmentId") SELECT n AS n, totals."departmentId" FROM totals WHERE totals.n > $1 ORDER BY totals."departmentId" ASC',
			[2n],
		],
		[
			'WITH "totals" AS (SELECT "employees"."departmentId", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."departmentId") SELECT "n" AS "n", "totals"."departmentId" FROM "totals" WHERE "totals"."n" > $1 ORDER BY "totals"."departmentId" ASC NULLS LAST',
			[2n],
		],
		[{ n: 3n, departmentId: 1 }],
	);
	await compare(
		(orm) => {
			const unfiltered = orm.withoutDefaultFilters();
			const approvedLatest = unfiltered.select('assignments').where(
				and(
					eq('departmentId', outerRef('departmentId')),
					eq(
						'slot',
						subquery('assignments')
							.where(
								and(
									eq('departmentId', outerRef('departmentId')),
									gt('slot', 0),
								),
							)
							.max('slot'),
					),
					eq('approved', 1),
				),
			);
			return unfiltered
				.withCte('totals')
				.as(grouped(orm).where(lt('id', 5)))
				.query((db) =>
					db
						.select('totals')
						.where(existsSubquery(approvedLatest))
						.columns([
							subquery('employees')
								.where(isNull('salary'))
								.count()
								.asExpr('missing'),
							fn('sum', exprRef('n')).as('approved'),
						]),
				);
		},
		[
			'WITH totals AS (SELECT employees."departmentId", count(*) AS n FROM pg_temp.employees WHERE employees.id < $1 GROUP BY employees."departmentId") SELECT (SELECT count(*) FROM pg_temp.employees WHERE employees.salary IS NULL) AS missing, sum(n) AS approved FROM totals WHERE EXISTS (SELECT 1 FROM pg_temp.assignments AS assignments_sq WHERE assignments_sq."departmentId" = totals."departmentId" AND assignments_sq.slot = (SELECT max(assignments.slot) FROM pg_temp.assignments WHERE assignments."departmentId" = assignments_sq."departmentId" AND assignments.slot > $2) AND assignments_sq.approved = $3)',
			[5, 0, 1],
		],
		[
			'WITH "totals" AS (SELECT "employees"."departmentId", "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" < $1 GROUP BY "employees"."departmentId") SELECT (SELECT "count"(*) FROM "main"."employees" WHERE "employees"."salary" IS NULL) AS "missing", "dbsp_integer_sum"("n") AS "approved" FROM "totals" WHERE EXISTS (SELECT 1 FROM "main"."assignments" AS "assignments_sq" WHERE "assignments_sq"."departmentId" = "totals"."departmentId" AND "assignments_sq"."slot" = (SELECT "max"("assignments"."slot") FROM "main"."assignments" WHERE "assignments"."departmentId" = "assignments_sq"."departmentId" AND "assignments"."slot" > $2) AND "assignments_sq"."approved" = $3)',
			[5n, 0n, 1n],
		],
		[{ missing: 1n, approved: '3' }],
	);
	const maximum = eq('id', subquery('employees').max('id'));
	const inner = existsSubquery(subquery('employees').where(maximum));
	const depthThree = existsSubquery(subquery('employees').where(inner));
	await compare(
		(orm) =>
			orm
				.withoutDefaultFilters()
				.select('departments')
				.columns(['id'])
				.where(depthThree)
				.orderBy('id'),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq_1 WHERE employees_sq_1.id = (SELECT max(employees.id) FROM pg_temp.employees))) ORDER BY departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq_1" WHERE "employees_sq_1"."id" = (SELECT "max"("employees"."id") FROM "main"."employees"))) ORDER BY "departments"."id" ASC NULLS LAST',
			[],
		],
		[{ id: 1 }, { id: 2 }, { id: 3 }],
	);
	const prepare = vi.spyOn(database, 'prepare');
	const depthFour = existsSubquery(subquery('employees').where(depthThree));
	await expect(
		sqlite
			.withoutDefaultFilters()
			.select('departments')
			.columns(['id'])
			.where(depthFour)
			.all(),
	).rejects.toThrow('More than three nested read bodies');
	const missingBindingColumn = sqlite
		.withCte('totals')
		.as(grouped(sqlite))
		.query((db) =>
			db
				.select('totals')
				.columns(['n'])
				// @ts-expect-error Exercise runtime validation of an undeclared named output.
				.where(eq('n', subquery('totals').max('missing'))),
		);
	await expect(missingBindingColumn.all()).rejects.toThrow(
		'Reference to "missing" outside the named outputs of "totals"',
	);
	expect(prepare).not.toHaveBeenCalled();
});

it('matches native and emulated set operators with multiplicities and a whole-result tail', async () => {
	const value = { type: 'integer', nullable: true } as const;
	const definition = schema({ employees: { value }, contractors: { value } });
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const seed = `INSERT INTO employees VALUES (NULL),(NULL),(1),(1),(1),(2);
		INSERT INTO contractors VALUES (NULL),(1),(1),(3);`;
	await client.query(`CREATE TEMP TABLE employees (value INTEGER);
		CREATE TEMP TABLE contractors (value INTEGER); ${seed}`);
	database.exec(`CREATE TABLE employees (value INTEGER);
		CREATE TABLE contractors (value INTEGER); ${seed}`);
	const pgAdapter = createPgAdapter(client, {
		borrowedClient: true,
		schemaName: 'pg_temp',
	});
	const sqliteAdapter = createSqliteAdapter(database);
	const pg = createOrm({ schema: definition, adapter: pgAdapter });
	const sqlite = createOrm({ schema: definition, adapter: sqliteAdapter });
	const pgLeft = 'SELECT employees.value FROM pg_temp.employees';
	const pgRight = 'SELECT value AS renamed FROM pg_temp.contractors';
	const liteLeft = 'SELECT "employees"."value" FROM "main"."employees"';
	const liteRight = 'SELECT "value" AS "renamed" FROM "main"."contractors"';
	const rowsFor = (values: readonly (number | null)[]) =>
		values.map((value) => ({ value }));
	for (const [orm, adapter, leftSql, rightSql, order, native] of [
		[pg, pgAdapter, pgLeft, pgRight, 'ORDER BY value ASC', false],
		[
			sqlite,
			sqliteAdapter,
			liteLeft,
			liteRight,
			'ORDER BY 1 ASC NULLS LAST',
			true,
		],
	] as const) {
		const left = orm.select('employees').columns(['value']);
		const right = orm
			.select('contractors')
			.columns([exprRef('value').as('renamed')]);
		const ctes = `WITH "__dbsp_set_left"("__dbsp_set_value_0") AS (${liteLeft}), "__dbsp_set_right"("__dbsp_set_value_0") AS (${liteRight})`;
		const tagged =
			'SELECT "__dbsp_set_value_0", 0 AS "__dbsp_set_side" FROM "__dbsp_set_left" UNION ALL SELECT "__dbsp_set_value_0", 1 AS "__dbsp_set_side" FROM "__dbsp_set_right"';
		const numberedColumns =
			'SELECT "__dbsp_set_value_0", "__dbsp_set_side", "row_number"() OVER (PARTITION BY "__dbsp_set_value_0", "__dbsp_set_side") AS "__dbsp_set_occurrence", "count"(*) FILTER (WHERE "__dbsp_set_side" = 1) OVER (PARTITION BY "__dbsp_set_value_0") AS "__dbsp_set_right_count"';
		const numbered = `${ctes} ${numberedColumns} FROM (${tagged}) AS "__dbsp_tagged"`;
		const numberedLeft = `SELECT "__dbsp_set_value_0" AS "value" FROM (${numbered}) AS "__dbsp_numbered" WHERE "__dbsp_set_side" = 0 AND "__dbsp_set_occurrence"`;
		for (const [query, operator, values, emulated] of [
			[left.union(right), 'UNION', [1, 2, 3, null]],
			[
				left.unionAll(right),
				'UNION ALL',
				[1, 1, 1, 1, 1, 2, 3, null, null, null],
			],
			[left.intersect(right), 'INTERSECT', [1, null]],
			[left.except(right), 'EXCEPT', [2]],
			[
				left.intersectAll(right),
				'INTERSECT ALL',
				[1, 1, null],
				`${numberedLeft} <= "__dbsp_set_right_count"`,
			],
			[
				left.exceptAll(right),
				'EXCEPT ALL',
				[1, 2, null],
				`${numberedLeft} > "__dbsp_set_right_count"`,
			],
		] as const) {
			const sorted = query.orderBy('value');
			const dump = sorted.dump();
			const body =
				native && emulated ? emulated : `${leftSql} ${operator} ${rightSql}`;
			expect([dump.sql, dump.params]).toStrictEqual([`${body} ${order}`, []]);
			await expect(sorted.all()).resolves.toStrictEqual(rowsFor(values));
		}
		const reversedCtes = `WITH "__dbsp_set_left"("__dbsp_set_value_0") AS (${liteRight}), "__dbsp_set_right"("__dbsp_set_value_0") AS (${liteLeft})`;
		const reversed = `SELECT "__dbsp_set_value_0" AS "renamed" FROM (${reversedCtes} ${numberedColumns} FROM (${tagged}) AS "__dbsp_tagged") AS "__dbsp_numbered" WHERE "__dbsp_set_side" = 0 AND "__dbsp_set_occurrence"`;
		for (const [query, operator, values, emulated] of [
			[right.union(left), 'UNION', [1, 2, 3, null]],
			[
				right.unionAll(left),
				'UNION ALL',
				[1, 1, 1, 1, 1, 2, 3, null, null, null],
			],
			[right.intersect(left), 'INTERSECT', [1, null]],
			[right.except(left), 'EXCEPT', [3]],
			[
				right.intersectAll(left),
				'INTERSECT ALL',
				[1, 1, null],
				`${reversed} <= "__dbsp_set_right_count"`,
			],
			[
				right.exceptAll(left),
				'EXCEPT ALL',
				[3],
				`${reversed} > "__dbsp_set_right_count"`,
			],
		] as const) {
			const sorted = query.orderBy('renamed');
			const dump = sorted.dump();
			const body =
				native && emulated ? emulated : `${rightSql} ${operator} ${leftSql}`;
			expect([dump.sql, dump.params]).toStrictEqual([
				`${body} ${native ? order : 'ORDER BY renamed ASC'}`,
				[],
			]);
			await expect(sorted.all()).resolves.toStrictEqual(
				values.map((renamed) => ({ renamed })),
			);
		}
		const union = left.union(right);
		const body = `${leftSql} UNION ${rightSql}`;
		for (const [query, tail, values] of [
			[
				union.orderBy('value').limit(2).offset(1),
				`${order} LIMIT 2 OFFSET 1`,
				[2, 3],
			],
			[union.orderBy('value').limit(0), `${order} LIMIT 0`, []],
			[
				union.orderBy('value').offset(2),
				`${order}${native ? ' LIMIT -1' : ''} OFFSET 2`,
				[3, null],
			],
			[
				union.orderBy('value', 'asc', { nulls: 'first' }).limit(2),
				`ORDER BY ${native ? '1' : 'value'} ASC NULLS FIRST LIMIT 2`,
				[null, 1],
			],
			[
				union.orderBy('value', 'desc').limit(1),
				native
					? 'ORDER BY 1 DESC NULLS FIRST LIMIT 1'
					: 'ORDER BY value DESC LIMIT 1',
				[null],
			],
			[
				union.orderBy('value', 'desc', { nulls: 'last' }).limit(1),
				`ORDER BY ${native ? '1' : 'value'} DESC NULLS LAST LIMIT 1`,
				[3],
			],
		] as const) {
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual([`${body} ${tail}`, []]);
			await expect(query.all()).resolves.toStrictEqual(rowsFor(values));
		}
		const fromEmployees = (id: number) => left.where(eq('value', id));
		const mixed = fromEmployees(1)
			.union(fromEmployees(2))
			.intersect(fromEmployees(2))
			.orderBy('value');
		const mixedDump = mixed.dump();
		const mixedSql = native
			? 'SELECT "employees"."value" FROM "main"."employees" WHERE "employees"."value" = $1 UNION SELECT "employees"."value" FROM "main"."employees" WHERE "employees"."value" = $2 INTERSECT SELECT "employees"."value" FROM "main"."employees" WHERE "employees"."value" = $3 ORDER BY 1 ASC NULLS LAST'
			: '(SELECT employees.value FROM pg_temp.employees WHERE employees.value = $1 UNION SELECT employees.value FROM pg_temp.employees WHERE employees.value = $2) INTERSECT SELECT employees.value FROM pg_temp.employees WHERE employees.value = $3 ORDER BY value ASC';
		expect([mixedDump.sql, mixedDump.params]).toStrictEqual([
			mixedSql,
			native ? [1n, 2n, 2n] : [1, 2, 2],
		]);
		await expect(mixed.all()).resolves.toStrictEqual([{ value: 2 }]);
		const limited = fromEmployees(1)
			.unionAll(fromEmployees(2))
			.orderBy('value', 'desc')
			.limit(1);
		const third = orm
			.select('contractors')
			.columns(['value'])
			.where(eq('value', 3));
		const leftLimited = limited.union(third).orderBy('value');
		const rightLimited = third.union(fromEmployees(1)).orderBy('value');
		const pgEmployees = `${pgLeft} WHERE employees.value =`;
		const liteEmployees = `${liteLeft} WHERE "employees"."value" =`;
		const pgContractors =
			'SELECT contractors.value FROM pg_temp.contractors WHERE contractors.value =';
		const liteContractors =
			'SELECT "contractors"."value" FROM "main"."contractors" WHERE "contractors"."value" =';
		const groupedRight = adapter.compileSetOperation(
			{
				...fromEmployees(1).intersect(fromEmployees(1)).orderBy('value').intent,
				right: fromEmployees(1).union(fromEmployees(2)).intent,
			},
			definition.model,
		);
		expect([groupedRight.sql, groupedRight.parameters]).toStrictEqual(
			native
				? [
						`${liteEmployees} $1 INTERSECT SELECT "__dbsp_operand".* FROM (${liteEmployees} $2 UNION ${liteEmployees} $3) AS "__dbsp_operand" ${order}`,
						[1n, 1n, 2n],
					]
				: [
						`${pgEmployees} $1 INTERSECT (${pgEmployees} $2 UNION ${pgEmployees} $3) ${order}`,
						[1, 1, 2],
					],
		);
		await expect(adapter.execute(groupedRight)).resolves.toStrictEqual([
			{ value: 1 },
		]);
		const leftDump = leftLimited.dump();
		expect([leftDump.sql, leftDump.params]).toStrictEqual(
			native
				? [
						`SELECT "__dbsp_operand".* FROM (${liteEmployees} $1 UNION ALL ${liteEmployees} $2 ORDER BY 1 DESC NULLS FIRST LIMIT 1) AS "__dbsp_operand" UNION ${liteContractors} $3 ${order}`,
						[1n, 2n, 3n],
					]
				: [
						`(${pgEmployees} $1 UNION ALL ${pgEmployees} $2 ORDER BY value DESC LIMIT 1) UNION ${pgContractors} $3 ${order}`,
						[1, 2, 3],
					],
		);
		await expect(leftLimited.all()).resolves.toStrictEqual([
			{ value: 2 },
			{ value: 3 },
		]);
		const compiled = adapter.compileSetOperation(
			{ ...rightLimited.intent, right: limited.intent },
			definition.model,
		);
		expect([compiled.sql, compiled.parameters]).toStrictEqual(
			native
				? [
						`${liteContractors} $1 UNION SELECT "__dbsp_operand".* FROM (${liteEmployees} $2 UNION ALL ${liteEmployees} $3 ORDER BY 1 DESC NULLS FIRST LIMIT 1) AS "__dbsp_operand" ${order}`,
						[3n, 1n, 2n],
					]
				: [
						`${pgContractors} $1 UNION (${pgEmployees} $2 UNION ALL ${pgEmployees} $3 ORDER BY value DESC LIMIT 1) ${order}`,
						[3, 1, 2],
					],
		);
		await expect(adapter.execute(compiled)).resolves.toStrictEqual([
			{ value: 2 },
			{ value: 3 },
		]);
	}
});

it('matches compound equality for all positions, including Boolean and fixed-scale text storage', async () => {
	const row = {
		id: 'integer',
		enabled: 'boolean',
		name: 'text',
		amount: { type: 'decimal', dbType: 'numeric(5,2)' },
	} as const;
	const definition = schema({ employees: row, contractors: row });
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE employees (id INTEGER, enabled BOOLEAN, name TEXT COLLATE "C", amount NUMERIC(5,2));
		CREATE TEMP TABLE contractors (LIKE employees);
		INSERT INTO employees VALUES (1,TRUE,'Ada',9.00),(1,TRUE,'Ada',10.00),(1,FALSE,'Ada',9.00),(1,TRUE,'ada',9.00);
		INSERT INTO contractors VALUES (1,TRUE,'Ada',9.00),(1,TRUE,'Ada',9.00),(1,TRUE,'Ada',9.00),(1,TRUE,'Ada',9.00);`);
	database.exec(`CREATE TABLE employees (id INTEGER, enabled INTEGER, name TEXT COLLATE BINARY, amount TEXT);
		CREATE TABLE contractors (id INTEGER, enabled INTEGER, name TEXT COLLATE BINARY, amount TEXT);
		INSERT INTO employees VALUES (1,1,'Ada','9.00'),(1,1,'Ada','10.00'),(1,0,'Ada','9.00'),(1,1,'ada','9.00');
		INSERT INTO contractors VALUES (1,1,'Ada','9.00'),(1,1,'Ada','9.00'),(1,1,'Ada','9.00'),(1,1,'Ada','9.00');`);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	for (const [orm, native] of [
		[pg, false],
		[sqlite, true],
	] as const) {
		const columns = ['id', 'enabled', 'name', 'amount'] as const;
		const left = orm.select('employees').columns(columns);
		const right = orm.select('contractors').columns(columns);
		const pgLeft =
			'SELECT employees.id, employees.enabled, employees.name, employees.amount FROM pg_temp.employees';
		const pgRight =
			'SELECT contractors.id, contractors.enabled, contractors.name, contractors.amount FROM pg_temp.contractors';
		const liteLeft =
			'SELECT "employees"."id", "employees"."enabled", "employees"."name", "employees"."amount" FROM "main"."employees"';
		const liteRight =
			'SELECT "contractors"."id", "contractors"."enabled", "contractors"."name", "contractors"."amount" FROM "main"."contractors"';
		const partition =
			'"__dbsp_set_value_0", "__dbsp_set_value_1", "__dbsp_set_value_2", "__dbsp_set_value_3"';
		const ctes = `WITH "__dbsp_set_left"(${partition}) AS (${liteLeft}), "__dbsp_set_right"(${partition}) AS (${liteRight})`;
		const tagged = `SELECT ${partition}, 0 AS "__dbsp_set_side" FROM "__dbsp_set_left" UNION ALL SELECT ${partition}, 1 AS "__dbsp_set_side" FROM "__dbsp_set_right"`;
		const numbered = `${ctes} SELECT ${partition}, "__dbsp_set_side", "row_number"() OVER (PARTITION BY ${partition}, "__dbsp_set_side") AS "__dbsp_set_occurrence", "count"(*) FILTER (WHERE "__dbsp_set_side" = 1) OVER (PARTITION BY ${partition}) AS "__dbsp_set_right_count" FROM (${tagged}) AS "__dbsp_tagged"`;
		const projected = `SELECT "__dbsp_set_value_0" AS "id", "__dbsp_set_value_1" AS "enabled", "__dbsp_set_value_2" AS "name", "__dbsp_set_value_3" AS "amount" FROM (${numbered}) AS "__dbsp_numbered" WHERE "__dbsp_set_side" = 0 AND "__dbsp_set_occurrence"`;
		for (const [query, operator, comparison, rows] of [
			[
				left.intersectAll(right),
				'INTERSECT ALL',
				'<=',
				[{ id: 1, enabled: true, name: 'Ada', amount: '9.00' }],
			],
			[
				left.exceptAll(right),
				'EXCEPT ALL',
				'>',
				[
					{ id: 1, enabled: false, name: 'Ada', amount: '9.00' },
					{ id: 1, enabled: true, name: 'Ada', amount: '10.00' },
					{ id: 1, enabled: true, name: 'ada', amount: '9.00' },
				],
			],
		] as const) {
			const sorted = query.orderBy('enabled').orderBy('name');
			const dump = sorted.dump();
			expect([dump.sql, dump.params]).toStrictEqual([
				native
					? `${projected} ${comparison} "__dbsp_set_right_count" ORDER BY 2 ASC NULLS LAST, 3 ASC NULLS LAST`
					: `${pgLeft} ${operator} ${pgRight} ORDER BY enabled ASC, name ASC`,
				[],
			]);
			await expect(sorted.all()).resolves.toStrictEqual(rows);
		}
	}
});

it('preserves positional names, duplicates and issuer filters in UNION ALL', async () => {
	const definition = schema(
		{
			employees: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('departments', { as: 'department' }),
				active: 'boolean',
				detail: 'jsonb',
				note: { type: 'text', nullable: true },
				given: 'text',
			},
			departments: {
				id: { type: 'integer', primaryKey: true },
				team: 'text',
				label: { type: 'text', nullable: true },
			},
		},
		undefined,
		{ defaultFilters: { employees: eq('active', true) } },
	);
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const seed = `INSERT INTO departments VALUES (1,'A',NULL),(2,'B','blue');
		INSERT INTO employees VALUES (1,1,TRUE,'{}',NULL,'Ada'),(2,1,TRUE,'{}',NULL,'Ada'),
			(3,2,TRUE,'{}','blue','Bob'),(4,1,FALSE,'{"$1":null,"$3":"wrong"}',NULL,'Dan'),
			(5,2,FALSE,'{"$1":"membership missed"}',NULL,'Eve');`;
	await client.query(`CREATE TEMP TABLE departments(id INTEGER, team TEXT, label TEXT);
		CREATE TEMP TABLE employees(id INTEGER, "departmentId" INTEGER, active BOOLEAN, detail JSONB, note TEXT, given TEXT); ${seed}`);
	database.exec(`CREATE TABLE departments(id INTEGER, team TEXT, label TEXT);
		CREATE TABLE employees(id INTEGER, "departmentId" INTEGER, active INTEGER, detail jsonb_text, note TEXT, given TEXT); ${seed}`);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const hookReceipt = vi.fn();
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
		hooks: createHookManager().beforeQuery(({ intent, statement, fixed }) => {
			hookReceipt(intent.from, statement?.kind, fixed);
		}),
	});
	const combined = (orm: typeof sqlite) => {
		const read = orm.select('employees');
		const left = read
			.join('department', { type: 'left' })
			.columns([exprRef('department.label').as('label')])
			.where(lt('employees.id', 4))
			.distinct();
		const middle = orm
			.withoutDefaultFilters()
			.select('employees')
			.columns([op('->>', exprRef('detail'), literal('$1')).as('rightLabel')])
			.where(
				inSubquery(
					'departmentId',
					subquery('departments').select('id').where(eq('team', 'A')),
				),
			)
			.where(eq('active', false));
		const right = read
			.columns([exprRef('note').as('lastLabel')])
			.where(eq('id', 3));
		return left.unionAll(middle).unionAll(right);
	};
	const pg = combined(postgres);
	const lite = combined(sqlite);
	expect([pg.dump().sql, pg.dump().params]).toStrictEqual([
		`(SELECT DISTINCT department.label AS label FROM pg_temp.employees LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id WHERE employees.active = $1 AND employees.id < $2 UNION ALL SELECT detail ->> '$1' AS "rightLabel" FROM pg_temp.employees WHERE employees."departmentId" = ANY (SELECT departments_subq_0.id FROM pg_temp.departments AS departments_subq_0 WHERE departments_subq_0.team = $3) AND employees.active = $4) UNION ALL SELECT note AS "lastLabel" FROM pg_temp.employees WHERE employees.active = $5 AND employees.id = $6`,
		[true, 4, 'A', false, true, 3],
	]);
	expect([lite.dump().sql, lite.dump().params]).toStrictEqual([
		`SELECT DISTINCT "department"."label" AS "label" FROM "main"."employees" LEFT JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" WHERE "employees"."active" = $1 AND "employees"."id" < $2 UNION ALL SELECT "dbsp_jsonb_text"("detail", '$1') AS "rightLabel" FROM "main"."employees" WHERE "employees"."departmentId" IN (SELECT "departments_subq_0"."id" FROM "main"."departments" AS "departments_subq_0" WHERE "departments_subq_0"."team" = $3) AND "employees"."active" = $4 UNION ALL SELECT "note" AS "lastLabel" FROM "main"."employees" WHERE "employees"."active" = $5 AND "employees"."id" = $6`,
		[1n, 4n, 'A', 0n, 1n, 3n],
	]);
	const prepare = vi.spyOn(database, 'prepare');
	for (const query of [pg, lite]) {
		const rows = await query.all();
		expect(
			rows.sort((left, right) =>
				String(left.label).localeCompare(String(right.label)),
			),
		).toStrictEqual([
			{ label: 'blue' },
			{ label: 'blue' },
			{ label: null },
			{ label: null },
		]);
	}
	expect(
		prepare.mock.calls.filter(([sql]) => !sql.startsWith('PRAGMA ')),
	).toStrictEqual([[lite.dump().sql]]);
	prepare.mockRestore();
	expect(hookReceipt).toHaveBeenCalledExactlyOnceWith(
		'employees',
		'setOperation',
		true,
	);
	const reordered = (orm: typeof sqlite) => {
		const read = orm.select('employees');
		return read
			.columns(['given', 'note'])
			.where(eq('id', 3))
			.unionAll(
				read.columns(['note', 'given']).where(eq('given', 'Ada')).distinct(),
			);
	};
	for (const [orm, sql, params] of [
		[
			postgres,
			'SELECT employees.given, employees.note FROM pg_temp.employees WHERE employees.active = $1 AND employees.id = $2 UNION ALL SELECT DISTINCT employees.note, employees.given FROM pg_temp.employees WHERE employees.active = $3 AND employees.given = $4',
			[true, 3, true, 'Ada'],
		],
		[
			sqlite,
			'SELECT "employees"."given", "employees"."note" FROM "main"."employees" WHERE "employees"."active" = $1 AND "employees"."id" = $2 UNION ALL SELECT DISTINCT "employees"."note", "employees"."given" FROM "main"."employees" WHERE "employees"."active" = $3 AND "employees"."given" = $4',
			[1n, 3n, 1n, 'Ada'],
		],
	] as const) {
		const query = reordered(orm);
		expect([query.dump().sql, query.dump().params]).toStrictEqual([
			sql,
			params,
		]);
		const rows = await query.all();
		expect(
			rows.sort((left, right) =>
				String(left.given).localeCompare(String(right.given)),
			),
		).toStrictEqual([
			{ given: 'Bob', note: 'blue' },
			{ given: null, note: 'Ada' },
		]);
	}
	await sqlite.transaction(async (tx) => {
		const arm = tx.select('employees').columns(['id']).where(eq('id', 1));
		const query = arm.unionAll(arm);
		expect([query.dump().sql, query.dump().params]).toStrictEqual([
			'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."active" = $1 AND "employees"."id" = $2 UNION ALL SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."active" = $3 AND "employees"."id" = $4',
			[1n, 1n, 1n, 1n],
		]);
		expect(await query.all()).toStrictEqual([{ id: 1 }, { id: 1 }]);
		expect(await query.first()).toStrictEqual({ id: 1 });
	});
});

const frontier = schema({
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text', default: 'New' },
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'string', dbType: 'varchar(3)' },
		salary: 'integer',
		active: 'boolean',
		hiredAt: 'timestamp',
		meta: { type: 'jsonb', nullable: true },
		departmentId: ref('departments', {
			as: 'department',
			inverse: 'employees',
		}),
		managerId: ref('employees', {
			roles: { parent: 'manager', children: 'reports' },
			nullable: true,
		}),
	},
	tasks: {
		id: { type: 'integer', primaryKey: true },
		title: 'text',
		employeeId: ref('employees', { as: 'employee', inverse: 'tasks' }),
	},
});

function frontierOrm(adapter: Adapter) {
	return createOrm({ schema: frontier, adapter });
}

function portableReads(db: ReturnType<typeof frontierOrm>) {
	const read = () => db.select('employees');
	return {
		'select *': read().orderBy('id'),
		columns: read().columns(['id', 'name']).orderBy('id'),
		'where eq': read().where(eq('name', 'Ann')),
		like: read().where(like('name', 'A%')),
		'legacy like': read().where({
			kind: 'comparison',
			field: 'name',
			operator: 'like',
			value: 'a%',
		} as Parameters<ReturnType<typeof read>['where']>[0]),
		ilike: read().where(like('name', 'a%', true)),
		'in list': read()
			.where(inArray('id', [1, 3]))
			.orderBy('id'),
		'any list': read()
			.where(any('id', [1, 3]))
			.orderBy('id'),
		'bound list': read()
			.where(inArray('id', [param([1, 3])]))
			.orderBy('id'),
		'where boolean': read().where(eq('active', true)).orderBy('id'),
		'jsonb extraction': read()
			.columns([
				'id',
				op('->>', exprRef('meta'), param('wide')).as('value'),
				op('@>', exprRef('meta'), cast(param('{"a":1}'), 'jsonb')).as(
					'matches',
				),
			])
			.where(
				isDistinctFrom(op('->', exprRef('meta'), literal('marker')), null),
			),
		'jsonb containment': read()
			.columns(['id'])
			.where(op('@>', exprRef('meta'), cast(param('{"a":1}'), 'jsonb')))
			.orderBy('id'),
		'and/or/not': read()
			.where(and(gt('salary', 5), or(eq('name', 'Ann'), not(eq('id', 2)))))
			.orderBy('id'),
		isNull: read().where(isNull('managerId')),
		'order/limit/offset': read().orderBy('name', 'desc').limit(2).offset(1),
		'standalone offset': read().orderBy('id').offset(2),
		'implicit nulls ascending': read().orderBy('managerId').orderBy('id'),
		'implicit nulls descending': read()
			.orderBy('managerId', 'desc')
			.orderBy('id'),
		distinct: read()
			.columns(['departmentId'])
			.distinct()
			.orderBy('departmentId'),
		'distinct on': read()
			.columns(['id', 'managerId'])
			.distinctOn('managerId')
			.where(lte('id', 2))
			.orderBy('managerId')
			.orderBy('id', 'desc')
			.limit(1)
			.offset(1),
		'orderBy nulls': read()
			.orderBy('managerId', 'asc', { nulls: 'last' })
			.orderBy('id'),
	};
}

const ann = {
	id: 1,
	name: 'Ann',
	salary: 10,
	active: true,
	hiredAt: new Date('2026-01-01T00:00:00.000Z'),
	meta: { a: 1, wide: 9007199254740992, marker: null },
	departmentId: 1,
	managerId: null,
};
const bob = {
	id: 2,
	name: 'Bob',
	salary: 20,
	active: false,
	hiredAt: new Date('2026-01-02T00:00:00.000Z'),
	meta: null,
	departmentId: 1,
	managerId: 1,
};
const cid = {
	id: 3,
	name: 'Cid',
	salary: 30,
	active: true,
	hiredAt: new Date('2026-01-03T00:00:00.000Z'),
	meta: null,
	departmentId: 2,
	managerId: 1,
};

const baseline = {
	'select *': {
		fields: 'employees.*',
		tail: ' ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [],
		rows: [ann, bob, cid],
	},
	columns: {
		fields: 'employees.id, employees.name',
		tail: ' ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees"."id", "employees"."name" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [],
		rows: [
			{ id: 1, name: 'Ann' },
			{ id: 2, name: 'Bob' },
			{ id: 3, name: 'Cid' },
		],
	},
	'where eq': {
		fields: 'employees.*',
		tail: ' WHERE employees.name = $1',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."name" = $1',
		parameters: ['Ann'],
		rows: [ann],
	},
	like: {
		fields: 'employees.*',
		tail: ' WHERE employees.name LIKE $1',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "glob"($1, "employees"."name")',
		parameters: ['A%'],
		sqliteParameters: ['A*'],
		rows: [ann],
	},
	'legacy like': {
		fields: 'employees.*',
		tail: ' WHERE employees.name LIKE $1',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "glob"($1, "employees"."name")',
		parameters: ['a%'],
		sqliteParameters: ['a*'],
		rows: [],
	},
	ilike: {
		fields: 'employees.*',
		tail: ' WHERE employees.name ILIKE $1',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "glob"($1, "dbsp_unicode_lower"("employees"."name"))',
		parameters: ['a%'],
		sqliteParameters: ['a*'],
		rows: [ann],
	},
	'in list': {
		fields: 'employees.*',
		tail: ' WHERE employees.id = ANY ($1) ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [[1, 3]],
		sqliteParameters: ['["1","3"]'],
		rows: [ann, cid],
	},
	'any list': {
		fields: 'employees.*',
		tail: ' WHERE employees.id = ANY ($1) ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [[1, 3]],
		sqliteParameters: ['["1","3"]'],
		rows: [ann, cid],
	},
	'bound list': {
		fields: 'employees.*',
		tail: ' WHERE employees.id = ANY ($1) ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [[1, 3]],
		sqliteParameters: ['["1","3"]'],
		rows: [ann, cid],
	},
	'where boolean': {
		fields: 'employees.*',
		tail: ' WHERE employees.active = $1 ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."active" = $1 ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [true],
		sqliteParameters: [1n],
		rows: [ann, cid],
	},
	'jsonb extraction': {
		fields:
			'employees.id, meta ->> $1 AS value, meta @> CAST($2 AS jsonb) AS matches',
		tail: " WHERE (employees.meta -> 'marker') IS DISTINCT FROM NULL",
		sqliteSql:
			'SELECT "employees"."id", "dbsp_jsonb_text"("meta", $1) AS "value", "dbsp_jsonb_contains"("meta", $2) AS "matches" FROM "main"."employees" WHERE "dbsp_jsonb_extract"("employees"."meta", \'marker\') IS DISTINCT FROM NULL',
		parameters: ['wide', '{"a":1}'],
		rows: [{ id: 1, value: '9007199254740993', matches: true }],
	},
	'jsonb containment': {
		fields: 'employees.id',
		tail: ' WHERE employees.meta @> CAST($1 AS jsonb) ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees"."id" FROM "main"."employees" WHERE "dbsp_jsonb_contains"("employees"."meta", $1) ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: ['{"a":1}'],
		rows: [{ id: 1 }],
	},
	'and/or/not': {
		fields: 'employees.*',
		tail: ' WHERE employees.salary > $1 AND (employees.name = $2 OR NOT (employees.id = $3)) ORDER BY employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."salary" > $1 AND ("employees"."name" = $2 OR NOT ("employees"."id" = $3)) ORDER BY "employees"."id" ASC NULLS LAST',
		parameters: [5, 'Ann', 2],
		sqliteParameters: [5n, 'Ann', 2n],
		rows: [ann, cid],
	},
	isNull: {
		fields: 'employees.*',
		tail: ' WHERE employees."managerId" IS NULL',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" WHERE "employees"."managerId" IS NULL',
		parameters: [],
		rows: [ann],
	},
	'order/limit/offset': {
		fields: 'employees.*',
		tail: ' ORDER BY employees.name DESC LIMIT 2 OFFSET 1',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."name" DESC NULLS FIRST LIMIT 2 OFFSET 1',
		parameters: [],
		rows: [bob, ann],
	},
	'standalone offset': {
		fields: 'employees.*',
		tail: ' ORDER BY employees.id ASC OFFSET 2',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST LIMIT -1 OFFSET 2',
		parameters: [],
		rows: [cid],
	},
	'implicit nulls ascending': {
		fields: 'employees.*',
		tail: ' ORDER BY employees."managerId" ASC, employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."managerId" ASC NULLS LAST, "employees"."id" ASC NULLS LAST',
		parameters: [],
		rows: [bob, cid, ann],
	},
	'implicit nulls descending': {
		fields: 'employees.*',
		tail: ' ORDER BY employees."managerId" DESC, employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."managerId" DESC NULLS FIRST, "employees"."id" ASC NULLS LAST',
		parameters: [],
		rows: [ann, bob, cid],
	},
	distinct: {
		fields: 'DISTINCT employees."departmentId"',
		tail: ' ORDER BY employees."departmentId" ASC',
		sqliteSql:
			'SELECT DISTINCT "employees"."departmentId" FROM "main"."employees" ORDER BY "employees"."departmentId" ASC NULLS LAST',
		parameters: [],
		rows: [{ departmentId: 1 }, { departmentId: 2 }],
	},
	'distinct on': {
		fields: 'DISTINCT ON ("managerId") employees.id, employees."managerId"',
		tail: ' WHERE employees.id <= $1 ORDER BY employees."managerId" ASC, employees.id DESC LIMIT 1 OFFSET 1',
		sqliteSql:
			'SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY "employees"."managerId" ORDER BY "employees"."managerId" ASC NULLS LAST, "employees"."id" DESC NULLS FIRST) AS "__dbsp_rank", "employees"."managerId" AS "__dbsp_order_0", "employees"."id" AS "__dbsp_order_1", "employees"."id", "employees"."managerId" FROM "main"."employees" WHERE "employees"."id" <= $1) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST LIMIT 1 OFFSET 1',
		parameters: [2],
		sqliteParameters: [2n],
		rows: [{ id: 1, managerId: null }],
	},
	'orderBy nulls': {
		fields: 'employees.*',
		tail: ' ORDER BY employees."managerId" ASC NULLS LAST, employees.id ASC',
		sqliteSql:
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."managerId" ASC NULLS LAST, "employees"."id" ASC NULLS LAST',
		parameters: [],
		rows: [bob, cid, ann],
	},
} satisfies Record<
	keyof ReturnType<typeof portableReads>,
	{
		fields: string;
		tail: string;
		sqliteSql: string;
		parameters: readonly unknown[];
		sqliteParameters?: readonly unknown[];
		rows: readonly unknown[];
	}
>;

it('runs the portable frontier reads and a single insert through both public ORM adapters', async () => {
	const sqlite = openSqliteDatabase();
	onTestFinished(() => sqlite.close());
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE departments (id integer PRIMARY KEY, name text NOT NULL DEFAULT 'New');
			CREATE TEMP TABLE employees (
				id integer PRIMARY KEY, name varchar(3) COLLATE "C", salary integer, active boolean,
				"hiredAt" timestamptz, meta jsonb, "departmentId" integer REFERENCES departments(id),
				"managerId" integer REFERENCES employees(id)
			);
			CREATE TEMP TABLE tasks (id integer PRIMARY KEY, title text, "employeeId" integer REFERENCES employees(id));
			INSERT INTO departments VALUES (1,'Sales'),(2,'Ops');
			INSERT INTO employees VALUES
				(1,'Ann',10,true,'2026-01-01T00:00:00Z','{"a":1,"wide":9007199254740993,"marker":null}',1,null),
				(2,'Bob',20,false,'2026-01-02T00:00:00Z',null,1,1),
				(3,'Cid',30,true,'2026-01-03T00:00:00Z',null,2,1);
			INSERT INTO tasks VALUES (1,'t1',1),(2,'t2',1),(3,'t3',2);
		`);
		sqlite.exec(`
			CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'New');
			CREATE TABLE employees (
				id INTEGER PRIMARY KEY, name TEXT, salary INTEGER, active boolean_integer,
				"hiredAt" timestamptz_text, meta jsonb_text, "departmentId" INTEGER REFERENCES departments(id),
				"managerId" INTEGER REFERENCES employees(id)
			);
			CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, "employeeId" INTEGER REFERENCES employees(id));
			INSERT INTO departments VALUES (1,'Sales'),(2,'Ops');
			INSERT INTO employees VALUES
				(1,'Ann',10,1,'2026-01-01T00:00:00.000000Z','{"a":1,"wide":9007199254740993,"marker":null}',1,null),
				(2,'Bob',20,0,'2026-01-02T00:00:00.000000Z',null,1,1),
				(3,'Cid',30,1,'2026-01-03T00:00:00.000000Z',null,2,1);
			INSERT INTO tasks VALUES (1,'t1',1),(2,'t2',1),(3,'t3',2);
			CREATE TEMP TABLE employees (id INTEGER);
			INSERT INTO temp.employees VALUES (999);
		`);
		const pg = frontierOrm(
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		);
		const lite = frontierOrm(createSqliteAdapter(sqlite));
		const pgReads = portableReads(pg);
		const liteReads = portableReads(lite);
		for (const name of Object.keys(baseline) as (keyof typeof baseline)[]) {
			const { fields, tail, sqliteSql, parameters, rows } = baseline[name];
			const pgQuery = pgReads[name];
			const liteQuery = liteReads[name];
			expect(pgQuery.dump().sql, name).toBe(
				`SELECT ${fields} FROM pg_temp.employees${tail}`,
			);
			expect(liteQuery.dump().sql, name).toBe(sqliteSql);
			expect(pgQuery.dump().params, name).toStrictEqual(parameters);
			expect(liteQuery.dump().params, name).toStrictEqual(
				'sqliteParameters' in baseline[name]
					? baseline[name].sqliteParameters
					: parameters,
			);
			const pgRows = await pgQuery.all();
			expect(pgRows, name).toStrictEqual(rows);
			expect(await liteQuery.all(), name).toStrictEqual(pgRows);
		}
		const sparse = Array<number | null | undefined>(4);
		sparse[0] = 1;
		sparse[2] = undefined;
		sparse[3] = null;
		for (const db of [pg, lite]) {
			expect(
				await db
					.select('employees')
					.where(not(inArray('id', sparse)))
					.all(),
			).toStrictEqual([]);
		}
		for (const [db, insertSql, orderSql, id] of [
			[
				pg,
				'INSERT INTO pg_temp.departments (id) VALUES ($1)',
				'SELECT employees.name AS display FROM pg_temp.employees ORDER BY display DESC',
				9,
			],
			[
				lite,
				'INSERT INTO "main"."departments" ("id") VALUES ($1)',
				'SELECT "employees"."name" AS "display" FROM "main"."employees" ORDER BY "employees"."name" DESC NULLS FIRST',
				9n,
			],
		] as const) {
			const insert = db.insert('departments').values({ id: param(9) });
			expect(insert.dump().sql).toBe(insertSql);
			expect(insert.dump().params).toStrictEqual([id]);
			await insert.execute();
			expect(
				await db.select('departments').where(eq('id', 9)).all(),
			).toStrictEqual([{ id: 9, name: 'New' }]);
			expect(
				await db.select('employees').where(eq('name', 'Ann ')).all(),
			).toStrictEqual([]);
			const projection = await db
				.select('employees')
				.where(eq('id', 2))
				.columns([db.tables.employees.name.as('employee')])
				.all();
			expect(projection).toStrictEqual([{ employee: 'Bob' }]);
			const byAlias = db
				.select('employees')
				.columns([db.tables.employees.name.as('display')])
				.orderBy('display', 'desc');
			expect(byAlias.dump().sql).toBe(orderSql);
			expect(byAlias.dump().params).toStrictEqual([]);
			expect(await byAlias.all()).toStrictEqual([
				{ display: 'Cid' },
				{ display: 'Bob' },
				{ display: 'Ann' },
			]);
		}
		expect(
			lite.select('employees').where(eq('name', 'Ann ')).dump().params,
		).toStrictEqual(['Ann ']);
		const filtered = createOrm({
			schema: schema(frontier.definition, undefined, {
				defaultFilters: { employees: like('name', 'a%') },
			}),
			adapter: createSqliteAdapter(sqlite),
		});
		const combined = filtered.select('employees').where(eq('id', 1));
		expect(combined.dump().sql).toBe(
			'SELECT "employees".* FROM "main"."employees" WHERE "glob"($1, "employees"."name") AND "employees"."id" = $2',
		);
		expect(combined.dump().params).toStrictEqual(['a*', 1n]);
		expect(await combined.all()).toStrictEqual([]);
		const nqlRows = await pg.nql`employees | select id | order by id`.all();
		expect(nqlRows).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		expect(
			await lite.nql`employees | select id | order by id`.all(),
		).toStrictEqual(nqlRows);
		for (const db of [pg, lite]) {
			expect(
				await db.nql`with picked as (employees | select id)
					picked | select id | order by id`.all(),
			).toStrictEqual(nqlRows);
		}
		const prepare = vi.spyOn(sqlite, 'prepare');
		try {
			await expect(
				lite.nql`update employees set id = 4 where id = 3 | select id | bind written
					insert into employees from ghosts | select id`.all(),
			).rejects.toThrow('ghosts');
			expect(prepare).not.toHaveBeenCalled();
		} finally {
			prepare.mockRestore();
		}
		const postgresVersion = (await client.query('SHOW server_version')).rows[0]
			?.server_version;
		const sqliteVersion = sqlite
			.prepare('SELECT sqlite_version() AS version')
			.get()?.version;
		process.stdout.write(
			`SQLite corpus at Node ${process.versions.node}: ${Object.keys(baseline).length} baseline reads and 1 insert. PostgreSQL ${postgresVersion}, SQLite ${sqliteVersion}.\n`,
		);
	} finally {
		client.release(true);
	}
});

it('matches ordinary writes, returned rows and stored rows on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `
		CREATE TEMP TABLE departments(id INTEGER PRIMARY KEY, label TEXT DEFAULT 'Seed');
		CREATE TEMP TABLE employees(id INTEGER PRIMARY KEY, team INTEGER NOT NULL, label TEXT, wide BIGINT NOT NULL);
		CREATE TEMP TABLE assignments(id INTEGER PRIMARY KEY, employee INTEGER NOT NULL);
		INSERT INTO departments(id, label) VALUES (10, 'Sales'), (20, 'Ops');
		INSERT INTO employees VALUES (1, 10, 'A', 1), (2, 20, 'B', 2);
		INSERT INTO assignments VALUES (1, 2);
	`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', ''));
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		departments: {
			id,
			label: { type: 'text', nullable: true, default: 'Declared' },
		},
		employees: {
			id,
			team: 'integer',
			label: { type: 'text', nullable: true },
			wide: { type: 'bigint', js: 'string' },
		},
		assignments: { id, employee: 'integer' },
	});
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			dbCasing: 'preserve',
		}),
	}).withSchema('pg_temp');
	const lite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	type ExpectedStatement = readonly [sql: string, params: readonly unknown[]];
	async function compareRows(
		build: (orm: typeof pg) => {
			dump(): { sql: string; params: readonly unknown[] };
			execute(): Promise<readonly { id: number }[]>;
		},
		postgres: ExpectedStatement,
		sqlite: ExpectedStatement,
		rows: readonly ({ id: number } & Record<string, unknown>)[],
	) {
		for (const [orm, statement] of [
			[pg, postgres],
			[lite, sqlite],
		] as const) {
			const write = build(orm);
			const { sql, params } = write.dump();
			expect([sql, params]).toStrictEqual(statement);
			const returned = await write.execute();
			expect([...returned].sort((a, b) => a.id - b.id)).toStrictEqual(rows);
		}
	}

	await compareRows(
		(orm) =>
			orm.insert('departments').values({ id: 11 }).returning(['id', 'label']),
		[
			'INSERT INTO pg_temp.departments (id) VALUES ($1) RETURNING departments.id AS id, departments.label AS label',
			[11],
		],
		[
			'INSERT INTO "main"."departments" ("id") VALUES ($1) RETURNING "departments"."id" AS "id", "departments"."label" AS "label"',
			[11n],
		],
		[{ id: 11, label: 'Seed' }],
	);
	await compareRows(
		(orm) =>
			orm
				.insert('departments')
				.values([
					{ id: 12, label: undefined },
					{ id: 13, label: null },
				])
				.returning(['id', 'label']),
		[
			'INSERT INTO pg_temp.departments (id, label) VALUES ($1, NULL), ($2, NULL) RETURNING departments.id AS id, departments.label AS label',
			[12, 13],
		],
		[
			'INSERT INTO "main"."departments" ("id", "label") VALUES ($1, NULL), ($2, NULL) RETURNING "departments"."id" AS "id", "departments"."label" AS "label"',
			[12n, 13n],
		],
		[
			{ id: 12, label: null },
			{ id: 13, label: null },
		],
	);
	const mixedRows = [
		{ id: 16, label: 'Seed' },
		{ id: 14, label: null },
		{ id: 15, label: 'Mixed' },
	];
	const mixed = (orm: typeof pg) =>
		orm
			.insert('departments')
			.values([
				{ id: 16 },
				{ id: 14, label: undefined },
				{ id: 15, label: 'Mixed' },
			])
			.returning(['id', 'label']);
	const pgMixed = mixed(pg);
	const liteMixed = mixed(lite);
	expect(pgMixed.dump()).toMatchObject({
		sql: 'INSERT INTO pg_temp.departments (id, label) VALUES ($1, DEFAULT), ($2, NULL), ($3, $4) RETURNING departments.id AS id, departments.label AS label',
		params: [16, 14, 15, 'Mixed'],
	});
	const departmentOutputs =
		' RETURNING "departments"."id" AS "id", "departments"."label" AS "label"';
	expect(liteMixed.dump()).toMatchObject({
		sql: [
			'INSERT INTO "main"."departments" ("id") VALUES ($1)',
			'INSERT INTO "main"."departments" ("id", "label") VALUES ($2, NULL)',
			'INSERT INTO "main"."departments" ("id", "label") VALUES ($3, $4)',
		]
			.map((sql) => sql + departmentOutputs)
			.join(';\n'),
		params: [16n, 14n, 15n, 'Mixed'],
	});
	expect(
		[...(await pgMixed.execute())].sort((left, right) => left.id - right.id),
	).toStrictEqual([
		{ id: 14, label: null },
		{ id: 15, label: 'Mixed' },
		{ id: 16, label: 'Seed' },
	]);
	expect(await liteMixed.execute()).toStrictEqual(mixedRows);
	await compareRows(
		(orm) =>
			orm
				.insert('employees')
				.values([
					{ id: 3, team: 10, label: 'C', wide: '9223372036854775807' },
					{ id: 4, team: 20, label: 'D', wide: '4' },
				])
				.returning(['wide', 'id']),
		[
			'INSERT INTO pg_temp.employees (id, team, label, wide) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) RETURNING employees.wide AS wide, employees.id AS id',
			[3, 10, 'C', '9223372036854775807', 4, 20, 'D', '4'],
		],
		[
			'INSERT INTO "main"."employees" ("id", "team", "label", "wide") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) RETURNING "employees"."wide" AS "wide", "employees"."id" AS "id"',
			[3n, 10n, 'C', 9223372036854775807n, 4n, 20n, 'D', 4n],
		],
		[
			{ id: 3, wide: '9223372036854775807' },
			{ id: 4, wide: '4' },
		],
	);
	await compareRows(
		(orm) =>
			orm
				.update('employees')
				.set({ label: 'M' })
				.where(
					inSubquery(
						'team',
						subquery('departments').select('id').where(eq('label', 'Sales')),
					),
				)
				.returning(['id', 'label']),
		[
			'UPDATE pg_temp.employees SET label = $1 WHERE employees.team = ANY (SELECT departments_subq_0.id FROM pg_temp.departments AS departments_subq_0 WHERE departments_subq_0.label = $2) RETURNING employees.id AS id, employees.label AS label',
			['M', 'Sales'],
		],
		[
			'UPDATE "main"."employees" SET "label" = $1 WHERE "employees"."team" IN (SELECT "departments_subq_0"."id" FROM "main"."departments" AS "departments_subq_0" WHERE "departments_subq_0"."label" = $2) RETURNING "employees"."id" AS "id", "employees"."label" AS "label"',
			['M', 'Sales'],
		],
		[
			{ id: 1, label: 'M' },
			{ id: 3, label: 'M' },
		],
	);
	await compareRows(
		(orm) =>
			orm
				.upsert('employees')
				.values([
					{ id: 1, team: 20, label: 'E', wide: '4' },
					{ id: 2, team: 10, label: 'F', wide: '5' },
				])
				.onConflict(['id'])
				.doUpdate({ label: 'U' }, eq('team', 10))
				.returning(['id', 'team', 'label']),
		[
			'INSERT INTO pg_temp.employees (id, team, label, wide) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) ON CONFLICT (id) DO UPDATE SET label = $9 WHERE employees.team = $10 RETURNING employees.id AS id, employees.team AS team, employees.label AS label',
			[1, 20, 'E', '4', 2, 10, 'F', '5', 'U', 10],
		],
		[
			'INSERT INTO "main"."employees" ("id", "team", "label", "wide") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) ON CONFLICT ("id") DO UPDATE SET "label" = $9 WHERE "employees"."team" = $10 RETURNING "employees"."id" AS "id", "employees"."team" AS "team", "employees"."label" AS "label"',
			[1n, 20n, 'E', 4n, 2n, 10n, 'F', 5n, 'U', 10n],
		],
		[{ id: 1, team: 10, label: 'U' }],
	);
	await compareRows(
		(orm) =>
			orm
				.upsert('employees')
				.values([
					{ id: 1, team: 10, label: 'G', wide: '6' },
					{ id: 5, team: 20, label: 'H', wide: '7' },
				])
				.onConflict(['id'])
				.doUpdate()
				.returning(['id', 'team', 'label']),
		[
			'INSERT INTO pg_temp.employees (id, team, label, wide) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) ON CONFLICT (id) DO UPDATE SET team = excluded.team, label = excluded.label, wide = excluded.wide RETURNING employees.id AS id, employees.team AS team, employees.label AS label',
			[1, 10, 'G', '6', 5, 20, 'H', '7'],
		],
		[
			'INSERT INTO "main"."employees" ("id", "team", "label", "wide") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) ON CONFLICT ("id") DO UPDATE SET "team" = "excluded"."team", "label" = "excluded"."label", "wide" = "excluded"."wide" RETURNING "employees"."id" AS "id", "employees"."team" AS "team", "employees"."label" AS "label"',
			[1n, 10n, 'G', 6n, 5n, 20n, 'H', 7n],
		],
		[
			{ id: 1, team: 10, label: 'G' },
			{ id: 5, team: 20, label: 'H' },
		],
	);
	for (const [orm, expected] of [
		[
			pg,
			[
				'INSERT INTO pg_temp.employees (id, team, label, wide) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12) ON CONFLICT (id) DO NOTHING',
				[6, 10, 'I', '8', 6, 20, 'J', '9', 7, 10, 'K', '10'],
			],
		],
		[
			lite,
			[
				'INSERT INTO "main"."employees" ("id", "team", "label", "wide") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12) ON CONFLICT ("id") DO NOTHING',
				[6n, 10n, 'I', 8n, 6n, 20n, 'J', 9n, 7n, 10n, 'K', 10n],
			],
		],
	] as const) {
		const write = orm
			.upsert('employees')
			.values([
				{ id: 6, team: 10, label: 'I', wide: '8' },
				{ id: 6, team: 20, label: 'J', wide: '9' },
				{ id: 7, team: 10, label: 'K', wide: '10' },
			])
			.onConflict(['id'])
			.doNothing();
		const { sql, params } = write.dump();
		expect([sql, params]).toStrictEqual(expected);
		expect(await write.affectedRows()).toBe(2);
	}
	await compareRows(
		(orm) =>
			orm
				.delete('employees')
				.where(
					existsSubquery(
						subquery('assignments').where(eq('employee', outerRef('id'))),
					),
				)
				.returning(['id', 'label']),
		[
			'DELETE FROM pg_temp.employees WHERE EXISTS (SELECT 1 FROM pg_temp.assignments AS assignments_sq WHERE assignments_sq.employee = employees.id) RETURNING employees.id AS id, employees.label AS label',
			[],
		],
		[
			'DELETE FROM "main"."employees" WHERE EXISTS (SELECT 1 FROM "main"."assignments" AS "assignments_sq" WHERE "assignments_sq"."employee" = "employees"."id") RETURNING "employees"."id" AS "id", "employees"."label" AS "label"',
			[],
		],
		[{ id: 2, label: 'B' }],
	);
	await compareRows(
		(orm) =>
			orm
				.update('employees')
				.set({ label: 'TOP' })
				.where(eq('id', subquery('employees').max('id')))
				.returning(['id', 'label']),
		[
			'UPDATE pg_temp.employees SET label = $1 WHERE employees.id = (SELECT max(employees_1.id) FROM pg_temp.employees AS employees_1) RETURNING employees.id AS id, employees.label AS label',
			['TOP'],
		],
		[
			'UPDATE "main"."employees" SET "label" = $1 WHERE "employees"."id" = (SELECT "max"("employees_1"."id") FROM "main"."employees" AS "employees_1") RETURNING "employees"."id" AS "id", "employees"."label" AS "label"',
			['TOP'],
		],
		[{ id: 7, label: 'TOP' }],
	);
	for (const orm of [pg, lite]) {
		expect(await orm.select('departments').orderBy('id').all()).toStrictEqual([
			{ id: 10, label: 'Sales' },
			{ id: 11, label: 'Seed' },
			{ id: 12, label: null },
			{ id: 13, label: null },
			{ id: 14, label: null },
			{ id: 15, label: 'Mixed' },
			{ id: 16, label: 'Seed' },
			{ id: 20, label: 'Ops' },
		]);
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, team: 10, label: 'G', wide: '6' },
			{ id: 3, team: 10, label: 'M', wide: '9223372036854775807' },
			{ id: 4, team: 20, label: 'D', wide: '4' },
			{ id: 5, team: 20, label: 'H', wide: '7' },
			{ id: 6, team: 10, label: 'I', wide: '8' },
			{ id: 7, team: 10, label: 'TOP', wide: '10' },
		]);
	}
});

it('matches conflict actions on a canonical list key on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema({
		documents: {
			id: { type: 'integer', primaryKey: true },
			tags: { type: 'string', dbType: 'text[]', unique: true },
			note: 'text',
		},
	});
	await client.query(
		'CREATE TEMP TABLE documents (id INT PRIMARY KEY, tags text[] UNIQUE, note TEXT)',
	);
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	const pg = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	}).withSchema('pg_temp');
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const pgInsert =
		"INSERT INTO pg_temp.documents (id, tags, note) VALUES ($1, (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.documents).tags, $2)) SELECT CASE WHEN CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $2 ELSE NULL END), $3) ON CONFLICT (tags)";
	const sqliteInsert =
		'INSERT INTO "main"."documents" ("id", "tags", "note") VALUES ($1, $2, $3) ON CONFLICT ("tags")';
	for (const [orm, insert, params, update] of [
		[
			pg,
			pgInsert,
			[3, ['a', null], 'Candidate'],
			'DO UPDATE SET note = $4 RETURNING documents.id AS id, documents.tags AS tags, documents.note AS note',
		],
		[
			sqlite,
			sqliteInsert,
			[3n, '["a",null]', 'Candidate'],
			'DO UPDATE SET "note" = $4 RETURNING "documents"."id" AS "id", "documents"."tags" AS "tags", "documents"."note" AS "note"',
		],
	] as const) {
		await orm
			.insert('documents')
			.values({ id: 1, tags: ['a', null], note: 'Old' })
			.execute();
		await orm
			.insert('documents')
			.values({ id: 2, tags: ['a'], note: 'Short' })
			.execute();
		const write = orm
			.upsert('documents')
			.values({ id: 3, tags: ['a', null], note: 'Candidate' })
			.onConflict(['tags']);
		const ignored = write.doNothing();
		const ignoredSql = ignored.dump();
		expect([ignoredSql.sql, ignoredSql.params]).toStrictEqual([
			`${insert} DO NOTHING`,
			params,
		]);
		expect(await ignored.affectedRows()).toBe(0);
		const updated = write
			.doUpdate({ note: 'Updated' })
			.returning(['id', 'tags', 'note']);
		const updatedSql = updated.dump();
		expect([updatedSql.sql, updatedSql.params]).toStrictEqual([
			`${insert} ${update}`,
			[...params, 'Updated'],
		]);
		expect(await updated.execute()).toStrictEqual([
			{ id: 1, tags: ['a', null], note: 'Updated' },
		]);
		expect(await orm.select('documents').orderBy('id').all()).toStrictEqual([
			{ id: 1, tags: ['a', null], note: 'Updated' },
			{ id: 2, tags: ['a'], note: 'Short' },
		]);
	}
});

it('matches declared flat joins and direct relation filters on both databases', async () => {
	const definition = schema(
		{
			departments: {
				id: { type: 'bigint', primaryKey: true },
				name: 'text',
				amount: { type: 'decimal', dbType: 'numeric(8,2)' },
				CODE: 'text',
				wide: 'bigint',
			},
			employees: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('departments', {
					as: 'department',
					nullable: true,
				}),
				partner: 'integer',
				code: 'text',
			},
		},
		undefined,
		{ defaultFilters: { departments: like('name', 's%', true) } },
	);
	const lite = openSqliteDatabase();
	onTestFinished(() => lite.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const setup = `
		CREATE TEMP TABLE departments (id BIGINT PRIMARY KEY, name TEXT, amount NUMERIC(8,2), "CODE" TEXT, wide BIGINT);
		CREATE TEMP TABLE employees (id INTEGER PRIMARY KEY, "departmentId" BIGINT REFERENCES departments, "DEPARTMENTNAME" TEXT, partner INTEGER, code TEXT);
		INSERT INTO departments VALUES (1, 'Sales', '2.00', 'target one', 9007199254740993), (2, 'Ops', '10.00', 'target two', 42);
		INSERT INTO employees VALUES (1, 1, 'z', 2, 'root one'), (2, 2, 'a', 1, 'root two'), (3, NULL, 'b', NULL, 'root three');`;
	await client.query(setup);
	lite.exec(setup.replaceAll('TEMP ', '').replace('NUMERIC(8,2)', 'TEXT'));
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		schemaName: 'pg_temp',
	});
	const liteAdapter = createSqliteAdapter(lite);
	const postgres = createOrm({ schema: definition, adapter: pg });
	const sqlite = createOrm({ schema: definition, adapter: liteAdapter });
	const flat = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.join('department', { type: 'left' })
			.columns([
				'*',
				exprRef('department.id').as('relatedId'),
				relationColumn('department', 'name', 'departmentName'),
			])
			.where(gt('id', 0))
			.orderBy('departmentName')
			.orderBy(exprRef('id'), 'desc');
	const explicit = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.join('departments', {
				as: 'd',
				on: and(eq('departmentId', exprRef('d.id')), eq(exprRef('d.id'), 1)),
			})
			.where(eq('d.name', 'Sales'))
			.columns(['id', exprRef('code').as('rootCode'), exprRef('d.id').as('ID')])
			.orderBy('employees.id')
			.orderBy(exprRef('d.id'));
	const related = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.where(exists('department', { where: gt('id', 0n) }))
			.columns(['id'])
			.orderBy('id');
	const flatPg = flat(postgres);
	const flatLite = flat(sqlite);
	const pgDump = flatPg.dump();
	const liteDump = flatLite.dump();
	expect([pgDump.sql, pgDump.params]).toEqual([
		'SELECT employees.*, department.id AS "relatedId", department.name AS "departmentName" FROM pg_temp.employees LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id AND department.name ILIKE $2 WHERE employees.id > $1 ORDER BY "departmentName" ASC, id DESC',
		[0, 's%'],
	]);
	expect([liteDump.sql, liteDump.params]).toEqual([
		'SELECT "employees".*, "department"."id" AS "relatedId", "department"."name" AS "departmentName" FROM "main"."employees" LEFT JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" AND "glob"($2, "dbsp_unicode_lower"("department"."name")) WHERE "employees"."id" > $1 ORDER BY "department"."name" ASC NULLS LAST, "employees"."id" DESC NULLS FIRST',
		[0n, 's*'],
	]);
	for (const query of [flatPg, flatLite]) {
		expect(await query.all()).toEqual([
			{
				id: 1,
				departmentId: 1n,
				DEPARTMENTNAME: 'z',
				partner: 2,
				code: 'root one',
				relatedId: 1n,
				departmentName: 'Sales',
			},
			{
				id: 3,
				departmentId: null,
				DEPARTMENTNAME: 'b',
				partner: null,
				code: 'root three',
				relatedId: null,
				departmentName: null,
			},
			{
				id: 2,
				departmentId: 2n,
				DEPARTMENTNAME: 'a',
				partner: 1,
				code: 'root two',
				relatedId: null,
				departmentName: null,
			},
		]);
	}
	const explicitPg = explicit(postgres);
	const explicitLite = explicit(sqlite);
	const pgExplicit = explicitPg.dump();
	const liteExplicit = explicitLite.dump();
	expect([pgExplicit.sql, pgExplicit.params]).toEqual([
		'SELECT employees.id, code AS "rootCode", d.id AS "ID" FROM pg_temp.employees JOIN pg_temp.departments AS d ON employees."departmentId" = d.id AND d.id = $2 AND d.name ILIKE $3 WHERE d.name = $1 ORDER BY employees.id ASC, d.id ASC',
		['Sales', 1, 's%'],
	]);
	expect([liteExplicit.sql, liteExplicit.params]).toEqual([
		'SELECT "employees"."id", "employees"."code" AS "rootCode", "d"."id" AS "ID" FROM "main"."employees" JOIN "main"."departments" AS "d" ON "employees"."departmentId" = "d"."id" AND "d"."id" = $2 AND "glob"($3, "dbsp_unicode_lower"("d"."name")) WHERE "d"."name" = $1 ORDER BY "employees"."id" ASC NULLS LAST, "d"."id" ASC NULLS LAST',
		['Sales', 1n, 's*'],
	]);
	for (const query of [explicitPg, explicitLite]) {
		expect(await query.all()).toEqual([
			{ id: 1, rootCode: 'root one', ID: 1n },
		]);
	}
	const folded = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.join('employees', {
				as: 'colleague',
				on: eq('partner', exprRef('colleague.id')),
			})
			.columns([
				exprRef('employees.id').as('Rank'),
				exprRef('colleague.id').as('rank'),
			])
			.orderBy('rank');
	const foldedPg = folded(postgres);
	const foldedLite = folded(sqlite);
	for (const query of [foldedPg, foldedLite]) {
		expect(await query.all()).toEqual([
			{ Rank: 2, rank: 1 },
			{ Rank: 1, rank: 2 },
		]);
	}
	expect([foldedPg.dump().sql, foldedPg.dump().params]).toEqual([
		'SELECT employees.id AS "Rank", colleague.id AS rank FROM pg_temp.employees JOIN pg_temp.employees AS colleague ON employees.partner = colleague.id ORDER BY rank ASC',
		[],
	]);
	expect([foldedLite.dump().sql, foldedLite.dump().params]).toEqual([
		'SELECT "employees"."id" AS "Rank", "colleague"."id" AS "rank" FROM "main"."employees" JOIN "main"."employees" AS "colleague" ON "employees"."partner" = "colleague"."id" ORDER BY "colleague"."id" ASC NULLS LAST',
		[],
	]);
	const sameName = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.join('employees', {
				as: 'colleague',
				on: eq('partner', exprRef('colleague.id')),
			})
			.columns(['id', exprRef('colleague.id').as('code')])
			.orderBy('code');
	const sameNamePg = sameName(postgres);
	const sameNameLite = sameName(sqlite);
	const pgAlias = sameNamePg.dump();
	const liteAlias = sameNameLite.dump();
	for (const query of [sameNamePg, sameNameLite]) {
		expect(await query.all()).toEqual([
			{ id: 2, code: 1 },
			{ id: 1, code: 2 },
		]);
	}
	expect([pgAlias.sql, pgAlias.params]).toEqual([
		'SELECT employees.id, colleague.id AS code FROM pg_temp.employees JOIN pg_temp.employees AS colleague ON employees.partner = colleague.id ORDER BY code ASC',
		[],
	]);
	expect([liteAlias.sql, liteAlias.params]).toEqual([
		'SELECT "employees"."id", "colleague"."id" AS "code" FROM "main"."employees" JOIN "main"."employees" AS "colleague" ON "employees"."partner" = "colleague"."id" ORDER BY "colleague"."id" ASC NULLS LAST',
		[],
	]);
	const wide = (orm: typeof sqlite, id: number) =>
		orm
			.withoutDefaultFilters()
			.select('employees')
			.join('department')
			.where(eq('id', id))
			.columns([
				'*',
				exprRef('department.wide').as('wideValue', { js: 'number' }),
			]);
	const widePg = wide(postgres, 1);
	const wideLite = wide(sqlite, 1);
	const pgWide = widePg.dump();
	const liteWide = wideLite.dump();
	expect([pgWide.sql, pgWide.params]).toEqual([
		'SELECT employees.*, department.wide AS "wideValue" FROM pg_temp.employees JOIN pg_temp.departments AS department ON employees."departmentId" = department.id WHERE employees.id = $1',
		[1],
	]);
	expect([liteWide.sql, liteWide.params]).toEqual([
		'SELECT "employees".*, "department"."wide" AS "wideValue" FROM "main"."employees" JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" WHERE "employees"."id" = $1',
		[1n],
	]);
	await expect(widePg.all()).rejects.toMatchObject({
		name: 'RangeError',
		message:
			'PostgreSQL statement executed, but Cannot convert PostgreSQL bigint output "wideValue" to number: outside Number.MAX_SAFE_INTEGER; use js:\'bigint\' or omit js.',
		statementExecuted: true,
	});
	await expect(wideLite.all()).rejects.toMatchObject({
		name: 'RangeError',
		message: expect.stringContaining(
			'column "departments.wide" output key "wideValue" to number: outside Number.MAX_SAFE_INTEGER; use js:\'bigint\' or omit js.',
		),
	});
	for (const orm of [postgres, sqlite]) {
		expect(await wide(orm, 2).all()).toEqual([
			{
				id: 2,
				departmentId: 2n,
				DEPARTMENTNAME: 'a',
				partner: 1,
				code: 'root two',
				wideValue: 42,
			},
		]);
	}
	const pgExists = related(postgres);
	const liteExists = related(sqlite);
	const pgRelated = pgExists.dump();
	const liteRelated = liteExists.dump();
	expect([pgRelated.sql, pgRelated.params]).toEqual([
		'SELECT employees.id FROM pg_temp.employees WHERE EXISTS (SELECT 1 FROM pg_temp.departments AS departments_exists_0 WHERE employees."departmentId" = departments_exists_0.id AND departments_exists_0.name ILIKE $2 AND departments_exists_0.id > $1) ORDER BY employees.id ASC',
		[0n, 's%'],
	]);
	expect([liteRelated.sql, liteRelated.params]).toEqual([
		'SELECT "employees"."id" FROM "main"."employees" WHERE EXISTS (SELECT 1 FROM "main"."departments" AS "departments_exists_0" WHERE "employees"."departmentId" = "departments_exists_0"."id" AND "glob"($2, "dbsp_unicode_lower"("departments_exists_0"."name")) AND "departments_exists_0"."id" > $1) ORDER BY "employees"."id" ASC NULLS LAST',
		[0n, 's*'],
	]);
	for (const query of [pgExists, liteExists]) {
		expect(await query.all()).toEqual([{ id: 1 }]);
	}
});

it('limits flat include rows per parent across direct and nested NQL paths', async () => {
	const definition = schema(
		{
			users: { id: { type: 'integer', primaryKey: true } },
			roles: {
				id: { type: 'integer', primaryKey: true },
				title: 'text',
				active: 'boolean',
			},
			userRoles: {
				id: { type: 'integer', primaryKey: true },
				revision: { type: 'integer', primaryKey: true },
				userId: ref('users', { as: 'user', inverse: 'userRoles' }),
				roleId: ref('roles', { as: 'role' }),
			},
		},
		undefined,
		{
			defaultFilters: {
				roles: eq('active', true),
				userRoles: op('+', 'revision', literal(1)).gt(1),
			},
		},
	);
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `CREATE TEMP TABLE users (id INTEGER PRIMARY KEY);
		CREATE TEMP TABLE roles (id INTEGER PRIMARY KEY, title TEXT NOT NULL, active BOOLEAN NOT NULL);
		CREATE TEMP TABLE "userRoles" (id INTEGER NOT NULL, revision INTEGER NOT NULL,
			"userId" INTEGER NOT NULL, "roleId" INTEGER NOT NULL, PRIMARY KEY (id, revision));
		INSERT INTO users VALUES (1), (2), (3);
		INSERT INTO roles VALUES (1, 'Engineer', true), (2, 'Former engineer', false);
		INSERT INTO "userRoles" VALUES (7, 0, 1, 1), (7, 1, 1, 1), (7, 2, 1, 2), (7, 3, 1, 1), (8, 1, 3, 1);`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', ''));
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const pgFields =
		'SELECT users.id, "userRoles_lat_0".id AS "userRoles.id", "userRoles_lat_0".revision AS "userRoles.revision", "userRoles_lat_0"."userId" AS "userRoles.userId", "userRoles_lat_0"."roleId" AS "userRoles.roleId"';
	const sqliteFields =
		'SELECT "users"."id", "userRoles_lat_0"."id" AS "userRoles.id", "userRoles_lat_0"."revision" AS "userRoles.revision", "userRoles_lat_0"."userId" AS "userRoles.userId", "userRoles_lat_0"."roleId" AS "userRoles.roleId"';
	const pgRoleFields =
		', roles_lat_1.id AS "userRoles.role.id", roles_lat_1.title AS "userRoles.role.title", roles_lat_1.active AS "userRoles.role.active"';
	const sqliteRoleFields =
		', "roles_lat_1"."id" AS "userRoles.role.id", "roles_lat_1"."title" AS "userRoles.role.title", "roles_lat_1"."active" AS "userRoles.role.active"';
	const pgMemberships =
		'FROM pg_temp.users LEFT JOIN LATERAL (SELECT "userRoles_inner_0".id, "userRoles_inner_0".revision, "userRoles_inner_0"."userId", "userRoles_inner_0"."roleId" FROM pg_temp."userRoles" AS "userRoles_inner_0" WHERE "userRoles_inner_0"."userId" = users.id AND ("userRoles_inner_0".revision + 1) > $1';
	const sqliteMemberships =
		'FROM "main"."users" LEFT JOIN "main"."userRoles" AS "userRoles_lat_0" ON ("userRoles_lat_0"."id", "userRoles_lat_0"."revision") IN (SELECT "userRoles_inner_0"."id", "userRoles_inner_0"."revision" FROM "main"."userRoles" AS "userRoles_inner_0" WHERE "userRoles_inner_0"."userId" = "users"."id" AND "dbsp_int32_result"("userRoles_inner_0"."revision" + 1) > $1';
	const pgLimit =
		' ORDER BY "userRoles_inner_0".id ASC NULLS LAST, "userRoles_inner_0".revision ASC NULLS LAST LIMIT';
	const sqliteLimit =
		' ORDER BY "userRoles_inner_0"."id" ASC NULLS LAST, "userRoles_inner_0"."revision" ASC NULLS LAST LIMIT';
	const pgRoles =
		'LEFT JOIN LATERAL (SELECT roles_inner_1.id, roles_inner_1.title, roles_inner_1.active FROM pg_temp.roles AS roles_inner_1 WHERE roles_inner_1.id = "userRoles_lat_0"."roleId" AND roles_inner_1.active = $2 ORDER BY roles_inner_1.id ASC NULLS LAST LIMIT 1) AS roles_lat_1 ON true';
	const sqliteRoles =
		'LEFT JOIN "main"."roles" AS "roles_lat_1" ON "roles_lat_1"."id" IN (SELECT "roles_inner_1"."id" FROM "main"."roles" AS "roles_inner_1" WHERE "roles_inner_1"."id" = "userRoles_lat_0"."roleId" AND "roles_inner_1"."active" = $2 ORDER BY "roles_inner_1"."id" ASC NULLS LAST LIMIT 1)';
	const absence = {
		'userRoles.id': null,
		'userRoles.revision': null,
		'userRoles.userId': null,
		'userRoles.roleId': null,
	};
	const noRole = {
		'userRoles.role.id': null,
		'userRoles.role.title': null,
		'userRoles.role.active': null,
	};
	const engineer = {
		'userRoles.role.id': 1,
		'userRoles.role.title': 'Engineer',
		'userRoles.role.active': true,
	};
	const first = {
		id: 1,
		'userRoles.id': 7,
		'userRoles.revision': 1,
		'userRoles.userId': 1,
		'userRoles.roleId': 1,
		...engineer,
	};
	const second = {
		id: 1,
		'userRoles.id': 7,
		'userRoles.revision': 2,
		'userRoles.userId': 1,
		'userRoles.roleId': 2,
		...noRole,
	};
	const third = {
		id: 1,
		'userRoles.id': 7,
		'userRoles.revision': 3,
		'userRoles.userId': 1,
		'userRoles.roleId': 1,
		...engineer,
	};
	const empty = { id: 2, ...absence, ...noRole };
	const anotherParent = {
		id: 3,
		'userRoles.id': 8,
		'userRoles.revision': 1,
		'userRoles.userId': 3,
		'userRoles.roleId': 1,
		...engineer,
	};
	type FlatRow = { id: number; 'userRoles.revision': number | null };
	const cases = [
		{
			build: (orm: typeof postgres) =>
				orm.nql<FlatRow>`users | select id, userRoles.*, userRoles.role.* | limit userRoles 2 | limit userRoles.role 1 | order by id`,
			pg: [
				`${pgFields}${pgRoleFields} ${pgMemberships}${pgLimit} 2) AS "userRoles_lat_0" ON true ${pgRoles} ORDER BY users.id ASC`,
				[1, true],
			],
			sqlite: [
				`${sqliteFields}${sqliteRoleFields} ${sqliteMemberships}${sqliteLimit} 2) ${sqliteRoles} ORDER BY "users"."id" ASC NULLS LAST`,
				[1n, 1n],
			],
			rootOrder: [1, 1, 2, 3],
			rows: [first, second, empty, anotherParent],
		},
		{
			build: (orm: typeof postgres) =>
				orm.nql<FlatRow>`users | select id, userRoles.*, userRoles.role.* | limit userRoles.role 1 | order by id`,
			pg: [
				`${pgFields}${pgRoleFields} ${pgMemberships}) AS "userRoles_lat_0" ON true ${pgRoles} ORDER BY users.id ASC`,
				[1, true],
			],
			sqlite: [
				`${sqliteFields}${sqliteRoleFields} ${sqliteMemberships}) ${sqliteRoles} ORDER BY "users"."id" ASC NULLS LAST`,
				[1n, 1n],
			],
			rootOrder: [1, 1, 1, 2, 3],
			rows: [first, second, third, empty, anotherParent],
		},
		{
			build: (orm: typeof postgres) =>
				orm.nql<FlatRow>`users | select id, userRoles.* | limit userRoles 0 | order by id`,
			pg: [
				`${pgFields} ${pgMemberships}${pgLimit} 0) AS "userRoles_lat_0" ON true ORDER BY users.id ASC`,
				[1],
			],
			sqlite: [
				`${sqliteFields} ${sqliteMemberships}${sqliteLimit} 0) ORDER BY "users"."id" ASC NULLS LAST`,
				[1n],
			],
			rootOrder: [1, 2, 3],
			rows: [
				{ id: 1, ...absence },
				{ id: 2, ...absence },
				{ id: 3, ...absence },
			],
		},
	];
	for (const { build, pg, sqlite: lite, rootOrder, rows } of cases) {
		for (const [orm, expected] of [
			[postgres, pg],
			[sqlite, lite],
		] as const) {
			const query = build(orm);
			const result = await query.all();
			expect(result.map(({ id }) => id)).toStrictEqual(rootOrder);
			expect(
				[...result].sort(
					(left, right) =>
						left.id - right.id ||
						(left['userRoles.revision'] ?? 0) -
							(right['userRoles.revision'] ?? 0),
				),
			).toStrictEqual(rows);
			const dump = query.dump();
			expect([dump.sql, dump.params]).toStrictEqual(expected);
		}
	}
	const hinted = new ModelIRImpl(
		new Map(definition.model.tables),
		new Map(
			Array.from(definition.model.relations, ([name, relation]) => [
				name,
				name === 'users.userRoles'
					? { ...relation, includeStrategy: 'lateral' as const }
					: relation,
			]),
		),
	);
	const withHint = createOrm({
		model: hinted,
		adapter: createSqliteAdapter(database),
	});
	expect(() =>
		withHint.nql`users | select id, userRoles.* | flat`.dump(),
	).toThrow('Use a JOIN include for an unbounded flat relation.');
	const overflow = 'UPDATE "userRoles" SET revision = 2147483647 WHERE id = 8';
	await client.query(overflow);
	database.exec(overflow);
	for (const orm of [postgres, sqlite]) {
		await expect(
			orm.nql`users | select id, userRoles.* | limit userRoles 2`.all(),
		).rejects.toThrow('integer out of range');
	}
});

it('limits a flat include with composite correlation and scalar decimal identity', async () => {
	const definition = schema(
		{
			projects: {
				accountId: { type: 'integer', primaryKey: true },
				projectId: { type: 'integer', primaryKey: true },
			},
			tasks: {
				id: { type: 'decimal', dbType: 'numeric(8,2)', primaryKey: true },
				accountId: 'integer',
				projectId: 'integer',
				label: 'text',
			},
		},
		{
			tasks: {
				foreignKeys: [
					ref('projects', {
						columns: ['accountId', 'projectId'],
						references: ['accountId', 'projectId'],
						inverse: 'tasks',
					}),
				],
			},
		},
	);
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const setup = `CREATE TEMP TABLE projects ("accountId" INTEGER NOT NULL, "projectId" INTEGER NOT NULL, PRIMARY KEY ("accountId", "projectId"));
		CREATE TEMP TABLE tasks (id NUMERIC(8,2) PRIMARY KEY NOT NULL, "accountId" INTEGER NOT NULL, "projectId" INTEGER NOT NULL, label TEXT NOT NULL, FOREIGN KEY ("accountId", "projectId") REFERENCES projects("accountId", "projectId"));
		INSERT INTO projects VALUES (1, 1), (1, 2);
		INSERT INTO tasks VALUES ('2.00', 1, 1, 'two'), ('10.00', 1, 1, 'ten'), ('1.00', 1, 2, 'one');`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', '').replace('NUMERIC(8,2)', 'TEXT'));
	const key = '"tasks_inner_0"."id"';
	const sign = `"substr"(${key}, 1, 1) <> '-'`;
	const magnitude = `"printf"('%06d', "instr"("ltrim"(${key}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${key}, '-'), '.', ''), '0')`;
	const postgres =
		'SELECT projects."projectId", tasks_lat_0.label AS selected FROM pg_temp.projects LEFT JOIN LATERAL (SELECT tasks_inner_0.label FROM pg_temp.tasks AS tasks_inner_0 WHERE tasks_inner_0."accountId" = projects."accountId" AND tasks_inner_0."projectId" = projects."projectId" ORDER BY tasks_inner_0.id ASC NULLS LAST LIMIT 1) AS tasks_lat_0 ON true ORDER BY projects."projectId" DESC';
	const sqlite = `SELECT "projects"."projectId", "tasks_lat_0"."label" AS "selected" FROM "main"."projects" LEFT JOIN "main"."tasks" AS "tasks_lat_0" ON "tasks_lat_0"."id" IN (SELECT ${key} FROM "main"."tasks" AS "tasks_inner_0" WHERE "tasks_inner_0"."accountId" = "projects"."accountId" AND "tasks_inner_0"."projectId" = "projects"."projectId" ORDER BY ${sign} ASC NULLS LAST, "iif"(NOT (${sign}), ${magnitude}, NULL) DESC NULLS LAST, "iif"(${sign}, ${magnitude}, NULL) ASC NULLS LAST LIMIT 1) ORDER BY "projects"."projectId" DESC NULLS FIRST`;
	for (const [adapter, expectedSql] of [
		[
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
			postgres,
		],
		[createSqliteAdapter(database), sqlite],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const query = orm.nql`projects | select projectId, tasks.label as selected | limit tasks 1 | order by projectId desc`;
		expect(await query.all()).toStrictEqual([
			{ projectId: 2, selected: 'one' },
			{ projectId: 1, selected: 'two' },
		]);
		const { sql, params } = query.dump();
		expect([sql, params]).toStrictEqual([expectedSql, []]);
	}
});

it('returns related records beside a named source, DISTINCT and a set operation on both databases', async () => {
	const definition = schema({
		authors: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			profile: { type: 'jsonb', nullable: true },
		},
		books: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('authors', { as: 'author', inverse: 'books' }),
			title: 'text',
			price: { type: 'decimal', dbType: 'numeric(8,2)', nullable: true },
			weight: { type: 'decimal', dbType: 'numeric', nullable: true },
			seen: { type: 'timestamp', nullable: true },
		},
	});
	const lite = openSqliteDatabase();
	onTestFinished(() => lite.close());
	for (const sql of generateDDL(definition.model)) lite.exec(sql);
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	await client.query(`
		CREATE TEMP TABLE authors (id INTEGER PRIMARY KEY, name TEXT, profile JSONB);
		CREATE TEMP TABLE books (id INTEGER PRIMARY KEY, "authorId" INTEGER REFERENCES authors, title TEXT,
			price NUMERIC(8,2), weight NUMERIC, seen TIMESTAMPTZ);`);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(lite),
	});
	// Authors 1 and 3 have the same name and equal books. Author 4 has none.
	for (const orm of [postgres, sqlite]) {
		await orm
			.insert('authors')
			.values([
				{ id: 1, name: 'Ada', profile: { rank: 1 } },
				{ id: 2, name: 'Bea', profile: null },
				{ id: 3, name: 'Ada', profile: { rank: 3 } },
				{ id: 4, name: 'Ada', profile: null },
			])
			.execute();
		await orm
			.insert('books')
			.values([
				{
					id: 10,
					authorId: 1,
					title: 'A',
					price: '1.5',
					weight: '1.5',
					seen: param('2024-01-01T00:30:00+01:00'),
				},
				{
					id: 11,
					authorId: 1,
					title: 'B',
					price: '2',
					weight: null,
					seen: null,
				},
				{
					id: 12,
					authorId: 2,
					title: 'C',
					price: null,
					weight: null,
					seen: null,
				},
				{
					id: 13,
					authorId: 3,
					title: 'A',
					price: '1.50',
					weight: '1.50',
					seen: param('2023-12-31T23:30:00Z'),
				},
				{
					id: 14,
					authorId: 3,
					title: 'B',
					price: '2',
					weight: null,
					seen: null,
				},
			])
			.execute();
	}
	type Orm = typeof sqlite;
	const fields = (...names: string[]) =>
		({ type: 'fields', fields: names }) as const;
	const known = (orm: Orm) =>
		orm
			.withCte('known')
			.as(orm.select('authors').columns(['id']).where(gt('id', 1)));
	const cases: readonly {
		form: string;
		query: (orm: Orm) => {
			dump(): { sql: string; params: readonly unknown[] };
			all(): PromiseLike<readonly unknown[]>;
		};
		pg: readonly [string, readonly unknown[]];
		lite: readonly [string, readonly unknown[]];
		rows: readonly unknown[];
		unordered?: true;
	}[] = [
		{
			form: 'a to-many include beside the named source',
			query: (orm) =>
				known(orm).query((from) =>
					from
						.select('authors')
						.columns(['id', exprRef('k.id').as('knownId')])
						.include('books', {
							select: fields('title', 'price'),
							orderBy: [{ field: 'id', direction: 'desc' }],
							limit: 1,
						})
						.join('known', { as: 'k', on: eq('authors.id', exprRef('k.id')) })
						.orderBy('authors.id')
						.limit(2),
				),
			pg: [
				"WITH known AS (SELECT authors.id FROM pg_temp.authors WHERE authors.id > $1) SELECT authors.id, k.id AS \"knownId\", COALESCE((SELECT json_agg(__lim.__row ORDER BY __lim.__key0 DESC) FROM (SELECT jsonb_build_object('title', __t__.title, 'price', CAST(__t__.price AS text)) AS __row, __t__.id AS __key0 FROM pg_temp.books AS __t__ WHERE __t__.\"authorId\" = authors.id ORDER BY __t__.id DESC LIMIT 1) AS __lim), '[]'::json) AS books_json FROM pg_temp.authors JOIN known AS k ON authors.id = k.id ORDER BY authors.id ASC LIMIT 2",
				[1],
			],
			lite: [
				'WITH "known" AS (SELECT "authors"."id" FROM "main"."authors" WHERE "authors"."id" > $1) SELECT "authors"."id", "k"."id" AS "knownId", COALESCE((SELECT "json_group_array"("json"("__lim"."__row") ORDER BY "__lim"."__key0" DESC NULLS FIRST) FROM (SELECT "json_object"(\'title\', "__t__"."title", \'price\', "__t__"."price") AS "__row", "__t__"."id" AS "__key0" FROM "main"."books" AS "__t__" WHERE "__t__"."authorId" = "authors"."id" ORDER BY "__t__"."id" DESC NULLS FIRST LIMIT 1) AS "__lim"), \'[]\') AS "books_json" FROM "main"."authors" JOIN "known" AS "k" ON "authors"."id" = "k"."id" ORDER BY "authors"."id" ASC NULLS LAST LIMIT 2',
				[1n],
			],
			rows: [
				{ id: 2, knownId: 2, books: [{ title: 'C', price: null }] },
				{ id: 3, knownId: 3, books: [{ title: 'B', price: '2.00' }] },
			],
		},
		{
			form: 'a to-one JOIN include with its own parameter',
			query: (orm) =>
				known(orm).query((from) =>
					from
						.select('books')
						.columns(['id'])
						.include('author', {
							select: fields('name'),
							join: 'left',
							where: eq('name', 'Ada'),
						})
						.join('known', {
							as: 'k',
							on: eq('books.authorId', exprRef('k.id')),
						})
						.where(lt('books.id', 14))
						.orderBy('books.id'),
				),
			pg: [
				'WITH known AS (SELECT authors.id FROM pg_temp.authors WHERE authors.id > $1) SELECT books.id, author.name AS "author.name", author.id AS __dbsp_presence_author FROM pg_temp.books JOIN known AS k ON books."authorId" = k.id LEFT JOIN pg_temp.authors AS author ON books."authorId" = author.id WHERE books.id < $2 AND author.name = $3 ORDER BY books.id ASC',
				[1, 14, 'Ada'],
			],
			lite: [
				'WITH "known" AS (SELECT "authors"."id" FROM "main"."authors" WHERE "authors"."id" > $1) SELECT "books"."id", "author"."name" AS "author.name", "author"."id" AS "__dbsp_presence_author" FROM "main"."books" JOIN "known" AS "k" ON "books"."authorId" = "k"."id" LEFT JOIN "main"."authors" AS "author" ON "books"."authorId" = "author"."id" WHERE "books"."id" < $2 AND "author"."name" = $3 ORDER BY "books"."id" ASC NULLS LAST',
				[1n, 14n, 'Ada'],
			],
			rows: [{ id: 13, author: { name: 'Ada' } }],
		},
		{
			form: 'a flat include over a named source in NQL',
			query: (orm) =>
				orm.nql`with known as (authors | where id > ${1} | select id, books.title as title | flat)
				authors | where id in (known | where title = ${'B'} | select id) | select id, books.title | flat | order by id, books.title`,
			pg: [
				'WITH known AS (SELECT authors.id, books.title AS title FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" WHERE authors.id > $1) SELECT authors.id, books.title AS "books.title" FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" WHERE authors.id = ANY (SELECT known_subq_1.id FROM known AS known_subq_1 WHERE known_subq_1.title = $2) ORDER BY authors.id ASC, books.title ASC',
				[1, 'B'],
			],
			lite: [
				'WITH "known" AS (SELECT "authors"."id", "books"."title" AS "title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" WHERE "authors"."id" > $1) SELECT "authors"."id", "books"."title" AS "books.title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" WHERE "authors"."id" IN (SELECT "known_subq_1"."id" FROM "known" AS "known_subq_1" WHERE "known_subq_1"."title" = $2) ORDER BY "authors"."id" ASC NULLS LAST, "books"."title" ASC NULLS LAST',
				[1n, 'B'],
			],
			rows: [
				{ id: 3, 'books.title': 'A' },
				{ id: 3, 'books.title': 'B' },
			],
		},
		{
			form: 'DISTINCT over equal related rows',
			query: (orm) =>
				orm
					.select('authors')
					.columns(['name'])
					.distinct()
					.include('books', { select: fields('title', 'price', 'seen') })
					.orderBy('name'),
			pg: [
				"SELECT DISTINCT authors.name, CAST(COALESCE((SELECT json_agg(jsonb_build_object('title', __t__.title, 'price', CAST(__t__.price AS text), 'seen', CAST(ROW(CAST(pg_typeof(COALESCE(__t__.seen, NULL)) AS oid), __t__.seen) AS text)) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.books AS __t__ WHERE __t__.\"authorId\" = authors.id), '[]'::json) AS pg_catalog.jsonb) AS books_json FROM pg_temp.authors ORDER BY authors.name ASC",
				[],
			],
			lite: [
				'SELECT DISTINCT "authors"."name", COALESCE((SELECT "json_group_array"("json_object"(\'title\', "__t__"."title", \'price\', "__t__"."price", \'seen\', "__t__"."seen") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."books" AS "__t__" WHERE "__t__"."authorId" = "authors"."id"), \'[]\') AS "books_json" FROM "main"."authors" ORDER BY "authors"."name" ASC NULLS LAST',
				[],
			],
			rows: [
				{
					name: 'Ada',
					books: [
						{
							title: 'A',
							price: '1.50',
							seen: new Date('2023-12-31T23:30:00.000Z'),
						},
						{ title: 'B', price: '2.00', seen: null },
					],
				},
				{ name: 'Ada', books: [] },
				{ name: 'Bea', books: [{ title: 'C', price: null, seen: null }] },
			],
			unordered: true,
		},
		{
			form: 'DISTINCT over decimals of another spelling',
			query: (orm) =>
				orm
					.select('authors')
					.columns(['name'])
					.distinct()
					.include('books', { select: fields('weight') })
					.orderBy('name'),
			pg: [
				"SELECT DISTINCT authors.name, CAST(COALESCE((SELECT json_agg(jsonb_build_object('weight', CAST(__t__.weight AS text)) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.books AS __t__ WHERE __t__.\"authorId\" = authors.id), '[]'::json) AS pg_catalog.jsonb) AS books_json FROM pg_temp.authors ORDER BY authors.name ASC",
				[],
			],
			lite: [
				'SELECT DISTINCT "authors"."name", COALESCE((SELECT "json_group_array"("json_object"(\'weight\', "__t__"."weight") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."books" AS "__t__" WHERE "__t__"."authorId" = "authors"."id"), \'[]\') AS "books_json" FROM "main"."authors" ORDER BY "authors"."name" ASC NULLS LAST',
				[],
			],
			rows: [
				{ name: 'Ada', books: [{ weight: '1.5' }, { weight: null }] },
				{ name: 'Ada', books: [{ weight: '1.50' }, { weight: null }] },
				{ name: 'Ada', books: [] },
				{ name: 'Bea', books: [{ weight: null }] },
			],
			unordered: true,
		},
		{
			form: 'DISTINCT over a document beside its key',
			query: (orm) =>
				orm
					.select('books')
					.columns(['authorId'])
					.distinct()
					.include('author', { select: fields('profile') })
					.orderBy('authorId', 'desc')
					.limit(2),
			pg: [
				'SELECT DISTINCT books."authorId", CAST(COALESCE((SELECT json_agg(jsonb_build_object(\'profile\', __t__.profile) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.authors AS __t__ WHERE __t__.id = books."authorId"), \'[]\'::json) AS pg_catalog.jsonb) AS author_json FROM pg_temp.books ORDER BY books."authorId" DESC LIMIT 2',
				[],
			],
			lite: [
				'SELECT DISTINCT "books"."authorId", COALESCE((SELECT "json_group_array"("json_object"(\'profile\', "__t__"."profile") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."authors" AS "__t__" WHERE "__t__"."id" = "books"."authorId"), \'[]\') AS "author_json" FROM "main"."books" ORDER BY "books"."authorId" DESC NULLS FIRST LIMIT 2',
				[],
			],
			rows: [
				{ authorId: 3, author: { profile: { rank: 3 } } },
				{ authorId: 2, author: { profile: null } },
			],
		},
		{
			form: 'DISTINCT ON with a JSON include',
			query: (orm) =>
				orm
					.select('authors')
					.columns(['id', 'name'])
					.distinctOn('name')
					.orderBy('name')
					.orderBy('id', 'desc')
					.include('books', { select: fields('title') }),
			pg: [
				"SELECT DISTINCT ON (name) authors.id, authors.name, COALESCE((SELECT json_agg(jsonb_build_object('title', __t__.title) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.books AS __t__ WHERE __t__.\"authorId\" = authors.id), '[]'::json) AS books_json FROM pg_temp.authors ORDER BY authors.name ASC, authors.id DESC",
				[],
			],
			lite: [
				'SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY "authors"."name" ORDER BY "authors"."name" ASC NULLS LAST, "authors"."id" DESC NULLS FIRST) AS "__dbsp_rank", "authors"."name" AS "__dbsp_order_0", "authors"."id" AS "__dbsp_order_1", "authors"."id", "authors"."name", COALESCE((SELECT "json_group_array"("json_object"(\'title\', "__t__"."title") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."books" AS "__t__" WHERE "__t__"."authorId" = "authors"."id"), \'[]\') AS "books_json" FROM "main"."authors") AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST',
				[],
			],
			rows: [
				{ id: 4, name: 'Ada', books: [] },
				{ id: 2, name: 'Bea', books: [{ title: 'C' }] },
			],
		},
		{
			form: 'DISTINCT ON with a JOIN include',
			query: (orm) =>
				orm
					.select('books')
					.columns(['id', 'authorId'])
					.distinctOn('authorId')
					.orderBy('authorId')
					.orderBy('id', 'desc')
					.include('author', { select: fields('name'), join: 'left' })
					.limit(2)
					.offset(1),
			pg: [
				'SELECT DISTINCT ON ("authorId") books.id, books."authorId", author.name AS "author.name", author.id AS __dbsp_presence_author FROM pg_temp.books LEFT JOIN pg_temp.authors AS author ON books."authorId" = author.id ORDER BY books."authorId" ASC, books.id DESC LIMIT 2 OFFSET 1',
				[],
			],
			lite: [
				'SELECT "__dbsp_ranked".* FROM (WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "books"."id" AS "__dbsp_order_value_0", "books"."authorId" AS "__dbsp_order_value_1", "author"."name" AS "__dbsp_order_value_2", "author"."id" AS "__dbsp_order_value_3" FROM "main"."books" LEFT JOIN "main"."authors" AS "author" ON "books"."authorId" = "author"."id") SELECT "row_number"() OVER (PARTITION BY "__dbsp_order_values"."__dbsp_order_value_1" ORDER BY "__dbsp_order_values"."__dbsp_order_value_1" ASC NULLS LAST, "__dbsp_order_values"."__dbsp_order_value_0" DESC NULLS FIRST) AS "__dbsp_rank", "__dbsp_order_values"."__dbsp_order_value_1" AS "__dbsp_order_0", "__dbsp_order_values"."__dbsp_order_value_0" AS "__dbsp_order_1", "__dbsp_order_values"."__dbsp_order_value_0" AS "id", "__dbsp_order_values"."__dbsp_order_value_1" AS "authorId", "__dbsp_order_values"."__dbsp_order_value_2" AS "author.name", "__dbsp_order_values"."__dbsp_order_value_3" AS "__dbsp_presence_author" FROM "__dbsp_order_values") AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST LIMIT 2 OFFSET 1',
				[],
			],
			rows: [
				{ id: 12, authorId: 2, author: { name: 'Bea' } },
				{ id: 14, authorId: 3, author: { name: 'Ada' } },
			],
		},
		{
			form: 'a flat include in both arms of UNION ALL',
			query: (orm) =>
				orm.nql`authors | where id > ${2} | select id, books.title | flat
				| union all (books | where id = ${10} | select id, author.name | flat)`,
			pg: [
				'SELECT authors.id, books.title AS "books.title" FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" WHERE authors.id > $1 UNION ALL SELECT books.id, author.name AS "author.name" FROM pg_temp.books JOIN pg_temp.authors AS author ON books."authorId" = author.id WHERE books.id = $2',
				[2, 10],
			],
			lite: [
				'SELECT "authors"."id", "books"."title" AS "books.title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" WHERE "authors"."id" > $1 UNION ALL SELECT "books"."id", "author"."name" AS "author.name" FROM "main"."books" JOIN "main"."authors" AS "author" ON "books"."authorId" = "author"."id" WHERE "books"."id" = $2',
				[2n, 10n],
			],
			rows: [
				{ id: 3, 'books.title': 'A' },
				{ id: 3, 'books.title': 'B' },
				{ id: 4, 'books.title': null },
				{ id: 10, 'books.title': 'Ada' },
			],
			unordered: true,
		},
		{
			form: 'a flat include in both arms of UNION',
			query: (orm) =>
				orm.nql`authors | select name, books.price | flat
				| union (authors | where id = 2 | select name, books.price | flat)`,
			pg: [
				'SELECT authors.name, books.price AS "books.price" FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" UNION SELECT authors.name, books.price AS "books.price" FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" WHERE authors.id = $1',
				[2],
			],
			lite: [
				'SELECT "authors"."name", "books"."price" AS "books.price" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" UNION SELECT "authors"."name", "books"."price" AS "books.price" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" WHERE "authors"."id" = $1',
				[2n],
			],
			rows: [
				{ name: 'Ada', 'books.price': null },
				{ name: 'Ada', 'books.price': '1.50' },
				{ name: 'Ada', 'books.price': '2.00' },
				{ name: 'Bea', 'books.price': null },
			],
			unordered: true,
		},
		{
			form: 'a flat include in both arms of EXCEPT',
			query: (orm) =>
				orm.nql`authors | select id, books.title | flat
				| except (authors | where id < 3 | select id, books.title | flat)`,
			pg: [
				'SELECT authors.id, books.title AS "books.title" FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" EXCEPT SELECT authors.id, books.title AS "books.title" FROM pg_temp.authors LEFT JOIN pg_temp.books AS books ON authors.id = books."authorId" WHERE authors.id < $1',
				[3],
			],
			lite: [
				'SELECT "authors"."id", "books"."title" AS "books.title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" EXCEPT SELECT "authors"."id", "books"."title" AS "books.title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books" ON "authors"."id" = "books"."authorId" WHERE "authors"."id" < $1',
				[3n],
			],
			rows: [
				{ id: 3, 'books.title': 'A' },
				{ id: 3, 'books.title': 'B' },
				{ id: 4, 'books.title': null },
			],
			unordered: true,
		},
		{
			form: 'a limited flat include in both arms',
			query: (orm) =>
				orm.nql`authors | select id, books.title | flat | limit books 1
				| union all (authors | where id = 1 | select id, books.title | flat | limit books 1)`,
			pg: [
				'SELECT authors.id, books_lat_0.title AS "books.title" FROM pg_temp.authors LEFT JOIN LATERAL (SELECT books_inner_0.title FROM pg_temp.books AS books_inner_0 WHERE books_inner_0."authorId" = authors.id ORDER BY books_inner_0.id ASC NULLS LAST LIMIT 1) AS books_lat_0 ON true UNION ALL SELECT authors.id, books_lat_0.title AS "books.title" FROM pg_temp.authors LEFT JOIN LATERAL (SELECT books_inner_0.title FROM pg_temp.books AS books_inner_0 WHERE books_inner_0."authorId" = authors.id ORDER BY books_inner_0.id ASC NULLS LAST LIMIT 1) AS books_lat_0 ON true WHERE authors.id = $1',
				[1],
			],
			lite: [
				'SELECT "authors"."id", "books_lat_0"."title" AS "books.title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books_lat_0" ON "books_lat_0"."id" IN (SELECT "books_inner_0"."id" FROM "main"."books" AS "books_inner_0" WHERE "books_inner_0"."authorId" = "authors"."id" ORDER BY "books_inner_0"."id" ASC NULLS LAST LIMIT 1) UNION ALL SELECT "authors"."id", "books_lat_0"."title" AS "books.title" FROM "main"."authors" LEFT JOIN "main"."books" AS "books_lat_0" ON "books_lat_0"."id" IN (SELECT "books_inner_0"."id" FROM "main"."books" AS "books_inner_0" WHERE "books_inner_0"."authorId" = "authors"."id" ORDER BY "books_inner_0"."id" ASC NULLS LAST LIMIT 1) WHERE "authors"."id" = $1',
				[1n],
			],
			rows: [
				{ id: 1, 'books.title': 'A' },
				{ id: 2, 'books.title': 'C' },
				{ id: 3, 'books.title': 'A' },
				{ id: 4, 'books.title': null },
				{ id: 1, 'books.title': 'A' },
			],
			unordered: true,
		},
	];
	for (const { form, query, pg, lite: native, rows, unordered } of cases) {
		const compared = (found: readonly unknown[]) =>
			unordered
				? [...found].sort((a, b) =>
						inspect(a, { sorted: true }) < inspect(b, { sorted: true })
							? -1
							: 1,
					)
				: found;
		for (const [orm, sql] of [
			[postgres, pg],
			[sqlite, native],
		] as const) {
			const read = query(orm);
			const dump = read.dump();
			expect([dump.sql, dump.params], form).toStrictEqual(sql);
			expect(compared(await read.all()), form).toStrictEqual(compared(rows));
		}
	}
	// The same rules at the other entry points. Rows without an order are sorted.
	const title = { select: fields('title') } as const;
	const positions: readonly [
		string,
		(orm: Orm) => { all(): PromiseLike<readonly unknown[]> },
		readonly unknown[],
	][] = [
		[
			'an include without a join to the named source',
			(orm) =>
				known(orm).query((from) =>
					from
						.select('authors')
						.columns(['id'])
						.include('books', title)
						.where(inSubquery('id', subquery('known').select('id'))),
				),
			[
				{ id: 2, books: [{ title: 'C' }] },
				{ id: 3, books: [{ title: 'A' }, { title: 'B' }] },
				{ id: 4, books: [] },
			],
		],
		[
			'a bare root column beside fromUnnest() with the same name',
			(orm) =>
				orm
					.withCte('picked')
					.fromUnnest(
						{ id: [99], authorId: [2] },
						{ id: 'int4', authorId: 'int4' },
					)
					.query((from) =>
						from
							.select('authors')
							.columns(['id'])
							.join('picked', {
								on: eq('authors.id', exprRef('picked.authorId')),
							})
							.include('books', title),
					),
			[{ id: 2, books: [{ title: 'C' }] }],
		],
		[
			'a bare root column in a joined producer',
			(orm) =>
				orm
					.withCte('joined')
					.as(
						orm
							.select('books')
							.columns(['id'])
							.join('authors', {
								on: eq('books.authorId', exprRef('authors.id')),
							})
							.where(eq('authors.id', 3)),
					)
					.query((from) => from.select('joined')),
			[{ id: 13 }, { id: 14 }],
		],
		[
			'nested rows in the receiver of an NQL WITH',
			(orm) =>
				orm.nql`with known as (authors | where id = 3 | select id)
					authors | where id in (known | select id) | select id, books.title`,
			[{ id: 3, books: [{ title: 'A' }, { title: 'B' }] }],
		],
		[
			'a limited flat include in both reads of an NQL WITH',
			(orm) =>
				orm.nql`with firsts as (authors | select id, books.title as title | flat | limit books 1)
					authors | where id in (firsts | where title = ${'A'} | select id) | select id, books.title | flat | limit books 1`,
			[
				{ id: 1, 'books.title': 'A' },
				{ id: 3, 'books.title': 'A' },
			],
		],
		[
			'the rows of a limited flat include in a producer',
			(orm) =>
				orm.nql`with firsts as (authors | select id, books.title as title | flat | limit books 1)
					firsts | select id, title`,
			[
				{ id: 1, title: 'A' },
				{ id: 2, title: 'C' },
				{ id: 3, title: 'A' },
				{ id: 4, title: null },
			],
		],
		[
			'INTERSECT keeps one copy of a related row',
			(orm) =>
				orm.nql`authors | select name, books.title | flat
					| intersect (authors | where id in (1, 3) | select name, books.title | flat)`,
			[
				{ name: 'Ada', 'books.title': 'A' },
				{ name: 'Ada', 'books.title': 'B' },
			],
		],
		[
			'INTERSECT ALL keeps the copies of a related row',
			(orm) =>
				orm.nql`authors | select name, books.title | flat
					| intersect all (authors | where id in (1, 3) | select name, books.title | flat)`,
			[
				{ name: 'Ada', 'books.title': 'A' },
				{ name: 'Ada', 'books.title': 'A' },
				{ name: 'Ada', 'books.title': 'B' },
				{ name: 'Ada', 'books.title': 'B' },
			],
		],
		[
			'a flat include in an arm that reads a binding',
			(orm) =>
				orm.nql`authors | where name = ${'Bea'} | select id | bind picked
					authors | where id in (picked | select id) | select id, books.title | flat
					| union all (authors | where id = ${4} | select id, books.title | flat)`,
			[
				{ id: 2, 'books.title': 'C' },
				{ id: 4, 'books.title': null },
			],
		],
		[
			'EXCEPT ALL counts each related row',
			(orm) =>
				orm.nql`authors | select name, books.title | flat
					| except all (authors | where id = 1 | select name, books.title | flat)`,
			[
				{ name: 'Ada', 'books.title': 'A' },
				{ name: 'Ada', 'books.title': 'B' },
				{ name: 'Ada', 'books.title': null },
				{ name: 'Bea', 'books.title': 'C' },
			],
		],
		[
			'a set operation over a binding with flat rows',
			(orm) =>
				orm.nql`authors | where id < 3 | select id, books.title as title | flat | limit books 1 | bind heads
					heads | select id, title | union all (heads | where id = 1 | select id, title)`,
			[
				{ id: 1, title: 'A' },
				{ id: 1, title: 'A' },
				{ id: 2, title: 'C' },
			],
		],
		[
			'DISTINCT with nested rows in NQL',
			(orm) => orm.nql`authors | select distinct name, books.title`,
			[
				{ name: 'Ada', books: [] },
				{ name: 'Ada', books: [{ title: 'A' }, { title: 'B' }] },
				{ name: 'Bea', books: [{ title: 'C' }] },
			],
		],
		[
			'DISTINCT ON with a document and without its key',
			(orm) =>
				orm
					.select('books')
					.columns(['title'])
					.distinctOn('title')
					.orderBy('title')
					.orderBy('id', 'desc')
					.include('author', { select: fields('profile') }),
			[
				{ title: 'A', author: { profile: { rank: 3 } } },
				{ title: 'B', author: { profile: { rank: 3 } } },
				{ title: 'C', author: { profile: null } },
			],
		],
	];
	for (const [form, query, rows] of positions)
		for (const orm of [postgres, sqlite]) {
			const found = [...(await query(orm).all())].map((row) =>
				inspect(row, { sorted: true, depth: 5 }),
			);
			expect(found.sort(), form).toStrictEqual(
				rows.map((row) => inspect(row, { sorted: true, depth: 5 })).sort(),
			);
		}
	// The output id is the key and the order, beside a joined table with an id.
	for (const orm of [postgres, sqlite])
		expect(
			await orm
				.select('books')
				.columns(['id'])
				.distinctOn('id')
				.orderBy('id', 'desc')
				.limit(2)
				.include('author', { join: 'left', select: fields('name') })
				.all(),
		).toStrictEqual([
			{ id: 14, author: { name: 'Ada' } },
			{ id: 13, author: { name: 'Ada' } },
		]);
});

it('reads a schema with its relations from PostgreSQL and from a SQLite file', async () => {
	const definition = schema(
		{
			users: {
				id: { type: 'integer', primaryKey: true },
				name: { type: 'text', unique: true },
				phase: { type: 'text', dbType: { enum: 'phase' } },
				manager_id: ref('users', {
					nullable: true,
					roles: { parent: 'boss', children: 'team' },
				}),
			},
			posts: {
				id: { type: 'bigint', primaryKey: true },
				author_id: ref('users', { as: 'author', inverse: 'authored' }),
				editor_id: ref('users', {
					as: 'editor',
					inverse: 'edited',
					nullable: true,
				}),
				price: { type: 'decimal', dbType: 'numeric(8,2)' },
				posted: { type: 'timestamp', nullable: true },
			},
		},
		{
			posts: {
				checkConstraints: [{ name: 'priced', expression: 'id <> 0' }],
				uniqueConstraints: [
					{ name: 'posts_pair', columns: ['author_id', 'posted'] },
				],
			},
		},
		undefined,
		{ enums: { phase: ['new', 'kept'] } },
	);
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-read-back-'));
	onTestFinished(() => rmSync(directory, { recursive: true }));
	const lite = openSqliteDatabase(join(directory, 'first.db'));
	onTestFinished(() => lite.close());
	for (const sql of generateDDL(definition.model)) lite.exec(sql);
	const pool = await getTestPool();
	await pool.query('CREATE SCHEMA read_back');
	onTestFinished(async () => {
		await pool.query('DROP SCHEMA read_back CASCADE');
	});
	for (const sql of generatePgDDL(
		createPgPhysicalModel({
			mode: 'logical',
			model: definition.model,
			schema: 'read_back',
		}),
	))
		await pool.query(sql);
	for (const adapter of [
		createPgAdapter(pool, { schemaName: 'read_back' }),
		createSqliteAdapter(lite),
	]) {
		const read = await getSchemaFromDb(adapter);
		// Nothing of this schema is left out on either database.
		expect(read.warnings).toBeUndefined();
		expect(read.extras).toEqual({ enums: { phase: ['new', 'kept'] } });
		expect(read.constraints).toMatchObject({
			posts: {
				checkConstraints: [{ name: 'priced' }],
				uniqueConstraints: [{ columns: ['author_id', 'posted'] }],
			},
		});
		expect([...read.model.relations.keys()].sort()).toEqual([
			'posts.author',
			'posts.editor',
			'users.ancestors',
			'users.author_posts',
			'users.descendants',
			'users.editor_posts',
			'users.manager',
			'users.managers',
		]);
		const orm = createOrm({ schema: read, adapter });
		await orm
			.insert('users')
			.values([
				{ id: 1, name: 'Ada', phase: 'kept', manager_id: null },
				{ id: 2, name: 'Bea', phase: 'new', manager_id: 1 },
			])
			.execute();
		await orm
			.insert('posts')
			.values({
				id: 9007199254740993n,
				author_id: 2,
				editor_id: 1,
				price: '1.5',
				posted: param('2024-01-01T00:30:00+01:00'),
			})
			.execute();
		// An enum sorts in its declared order.
		const rows = await orm
			.select('users')
			.orderBy('phase')
			.include('manager')
			.include('author_posts')
			.include('editor_posts', { select: { type: 'fields', fields: ['id'] } })
			.all();
		expect(rows).toStrictEqual([
			{
				id: 2,
				name: 'Bea',
				phase: 'new',
				manager_id: 1,
				manager: { id: 1, name: 'Ada', phase: 'kept', manager_id: null },
				author_posts: [
					{
						id: 9007199254740993n,
						author_id: 2,
						editor_id: 1,
						price: '1.50',
						posted: new Date('2023-12-31T23:30:00.000Z'),
					},
				],
				editor_posts: [],
			},
			{
				id: 1,
				name: 'Ada',
				phase: 'kept',
				manager_id: null,
				manager: null,
				author_posts: [],
				editor_posts: [{ id: 9007199254740993n }],
			},
		]);
		await expect(
			orm
				.insert('posts')
				.values({ id: 0n, author_id: 1, price: '1' })
				.execute(),
		).rejects.toThrow('priced');
		expect(
			Object.fromEntries(
				Object.entries(read.definition).map(([table, columns]) => [
					table,
					Object.keys(columns),
				]),
			),
		).toEqual({
			posts: ['id', 'author_id', 'editor_id', 'price', 'posted'],
			users: ['id', 'name', 'phase', 'manager_id'],
		});
		const users = await getSchemaFromDb(adapter, { exclude: ['p*'] });
		expect(users.tableNames).toEqual(['users']);
		expect([...users.model.relations.keys()].sort()).toEqual([
			'users.ancestors',
			'users.descendants',
			'users.manager',
			'users.managers',
		]);
	}
	// The schema creates a second file, which gives the same schema again.
	const first = await getSchemaFromDb(createSqliteAdapter(lite));
	const copy = openSqliteDatabase(join(directory, 'second.db'));
	onTestFinished(() => copy.close());
	const declared = schema(
		first.definition,
		first.constraints,
		undefined,
		first.extras,
	);
	for (const sql of generateDDL(declared.model)) copy.exec(sql);
	const second = await getSchemaFromDb(createSqliteAdapter(copy));
	// SQLite lists the indexes of a table in the reverse order of their creation.
	const parts = ({ definition, constraints, extras }: typeof first) => ({
		definition,
		extras,
		posts: {
			...constraints?.posts,
			indexes: [...(constraints?.posts?.indexes ?? [])].reverse(),
		},
	});
	expect({ ...parts(second), posts: second.constraints?.posts }).toStrictEqual(
		parts(first),
	);
	for (const file of [lite, copy]) {
		const { changes, refusals } = compareSchemata(
			declared.model,
			introspect(file),
		);
		expect({ changes, refusals }).toEqual({ changes: [], refusals: [] });
	}
});

it('refuses a nullable component of a SQLite flat include key before preparing SQL', async () => {
	const definition = schema({
		parents: { id: { type: 'integer', primaryKey: true } },
		children: {
			id: { type: 'integer', primaryKey: true },
			revision: { type: 'integer', primaryKey: true, nullable: true },
			parentId: ref('parents', { inverse: 'children' }),
			label: 'text',
		},
	});
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	database.exec(`CREATE TABLE parents (id INTEGER PRIMARY KEY);
		CREATE TABLE children (id INTEGER NOT NULL, revision INTEGER, "parentId" INTEGER NOT NULL REFERENCES parents(id), label TEXT NOT NULL, PRIMARY KEY (id, revision));
		INSERT INTO parents VALUES (1);
		INSERT INTO children VALUES (7, NULL, 1, 'selected');`);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	expect(await orm.nql`parents | select id, children.*`.all()).toStrictEqual([
		{
			id: 1,
			children: [{ id: 7, revision: null, parentId: 1, label: 'selected' }],
		},
	]);
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		orm.nql`parents | select id, children.* | limit children 1`.all(),
	).rejects.toThrow(
		'Declare a non-null primary key on the direct target or use a separate typed SELECT',
	);
	expect(prepare).not.toHaveBeenCalled();
});

it('matches nested membership and correlated presence on both databases', async () => {
	const definition = schema(
		{
			departments: { id: { type: 'integer', primaryKey: true } },
			employees: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('departments', {
					inverse: 'employees',
					nullable: true,
				}),
			},
			tasks: {
				id: { type: 'integer', primaryKey: true },
				employeeId: { type: 'integer', nullable: true },
				score: 'integer',
			},
			labels: { id: { type: 'integer', primaryKey: true }, active: 'boolean' },
		},
		undefined,
		{ defaultFilters: { employees: gt('id', 1) } },
	);
	const lite = openSqliteDatabase();
	onTestFinished(() => lite.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const setup = `
		CREATE TEMP TABLE departments(id INTEGER PRIMARY KEY);
		CREATE TEMP TABLE employees(id INTEGER PRIMARY KEY, "departmentId" INTEGER REFERENCES departments);
		CREATE TEMP TABLE tasks(id INTEGER PRIMARY KEY, "employeeId" INTEGER, score INTEGER);
		CREATE TEMP TABLE labels(id INTEGER PRIMARY KEY, active BOOLEAN);
		INSERT INTO departments VALUES (1), (2), (3);
		INSERT INTO employees VALUES (1, 1), (2, 2), (3, 3), (4, NULL);
		INSERT INTO tasks VALUES (1, 1, 1), (2, 2, 2), (3, NULL, 1), (4, 4, 1);
		INSERT INTO labels VALUES (1, TRUE), (2, FALSE);`;
	await client.query(setup);
	lite.exec(setup.replaceAll('TEMP ', ''));
	lite.exec(`CREATE TEMP TABLE employees(id INTEGER PRIMARY KEY, "departmentId" INTEGER);
		INSERT INTO temp.employees VALUES(55, 1);`);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(lite),
	});
	const root = (orm: typeof sqlite) =>
		orm.select('departments').columns(['id']).orderBy('id');
	const labels = subquery('labels').select('id').where(eq('active', true));
	const tasks = subquery('tasks')
		.select('employeeId')
		.where(inSubquery('score', labels));
	const departments = subquery('employees')
		.select('departmentId')
		.where(inSubquery('id', tasks));
	const membership = inSubquery('id', departments);
	const correlation = eq('departmentId', outerRef('id'));
	const firstEmployee = and(correlation, lt('id', 2));
	const compare = async (
		build: (orm: typeof sqlite) => ReturnType<typeof root>,
		pgExpected: [string, readonly unknown[]],
		liteExpected: [string, readonly unknown[]],
		rows: { id: number }[],
	) => {
		for (const [orm, expected] of [
			[postgres, pgExpected],
			[sqlite, liteExpected],
		] as const) {
			const query = build(orm);
			const { sql, params } = query.dump();
			expect(await query.all()).toEqual(rows);
			expect([sql, params]).toEqual(expected);
		}
	};
	await compare(
		(orm) =>
			root(orm.withoutDefaultFilters()).where(and(gt('id', 0), membership)),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id > $1 AND EXISTS (SELECT 1 FROM pg_temp.employees AS employees_exists_0 WHERE departments.id = employees_exists_0."departmentId" AND employees_exists_0.id = ANY (SELECT tasks_subq_1."employeeId" FROM pg_temp.tasks AS tasks_subq_1 WHERE tasks_subq_1.score = ANY (SELECT labels_subq_2.id FROM pg_temp.labels AS labels_subq_2 WHERE labels_subq_2.active = $2))) ORDER BY departments.id ASC',
			[0, true],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" > $1 AND EXISTS (SELECT 1 FROM "main"."employees" AS "employees_exists_0" WHERE "departments"."id" = "employees_exists_0"."departmentId" AND "employees_exists_0"."id" IN (SELECT "tasks_subq_1"."employeeId" FROM "main"."tasks" AS "tasks_subq_1" WHERE "tasks_subq_1"."score" IN (SELECT "labels_subq_2"."id" FROM "main"."labels" AS "labels_subq_2" WHERE "labels_subq_2"."active" = $2))) ORDER BY "departments"."id" ASC NULLS LAST',
			[0n, 1n],
		],
		[{ id: 1 }],
	);
	await compare(
		(orm) =>
			root(orm.withoutDefaultFilters()).where(
				and(gt('id', 0), not(membership)),
			),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id > $1 AND NOT (departments.id = ANY (SELECT employees_subq_0."departmentId" FROM pg_temp.employees AS employees_subq_0 WHERE employees_subq_0.id = ANY (SELECT tasks_subq_1."employeeId" FROM pg_temp.tasks AS tasks_subq_1 WHERE tasks_subq_1.score = ANY (SELECT labels_subq_2.id FROM pg_temp.labels AS labels_subq_2 WHERE labels_subq_2.active = $2)))) ORDER BY departments.id ASC',
			[0, true],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" > $1 AND NOT ("departments"."id" IN (SELECT "employees_subq_0"."departmentId" FROM "main"."employees" AS "employees_subq_0" WHERE "employees_subq_0"."id" IN (SELECT "tasks_subq_1"."employeeId" FROM "main"."tasks" AS "tasks_subq_1" WHERE "tasks_subq_1"."score" IN (SELECT "labels_subq_2"."id" FROM "main"."labels" AS "labels_subq_2" WHERE "labels_subq_2"."active" = $2)))) ORDER BY "departments"."id" ASC NULLS LAST',
			[0n, 1n],
		],
		[],
	);
	await compare(
		(orm) =>
			root(orm).where(
				and(
					lt('id', 3),
					not(existsSubquery(subquery('employees').where(firstEmployee))),
				),
			),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id < $1 AND NOT (EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq."departmentId" = departments.id AND employees_sq.id < $2 AND employees_sq.id > $3)) ORDER BY departments.id ASC',
			[3, 2, 1],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" < $1 AND NOT (EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."departmentId" = "departments"."id" AND "employees_sq"."id" < $2 AND "employees_sq"."id" > $3)) ORDER BY "departments"."id" ASC NULLS LAST',
			[3n, 2n, 1n],
		],
		[{ id: 1 }, { id: 2 }],
	);
	await compare(
		(orm) =>
			root(orm).where(
				and(
					lt('id', 3),
					not(
						existsSubquery(
							orm
								.withoutDefaultFilters()
								.select('employees')
								.where(firstEmployee),
						),
					),
				),
			),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE departments.id < $1 AND NOT (EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq."departmentId" = departments.id AND employees_sq.id < $2)) ORDER BY departments.id ASC',
			[3, 2],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE "departments"."id" < $1 AND NOT (EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."departmentId" = "departments"."id" AND "employees_sq"."id" < $2)) ORDER BY "departments"."id" ASC NULLS LAST',
			[3n, 2n],
		],
		[{ id: 2 }],
	);
	await compare(
		(orm) =>
			root(orm).where(
				existsSubquery(
					orm.withoutDefaultFilters().select('employees').where(correlation),
				),
			),
		[
			'SELECT departments.id FROM pg_temp.departments WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq."departmentId" = departments.id) ORDER BY departments.id ASC',
			[],
		],
		[
			'SELECT "departments"."id" FROM "main"."departments" WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."departmentId" = "departments"."id") ORDER BY "departments"."id" ASC NULLS LAST',
			[],
		],
		[{ id: 1 }, { id: 2 }, { id: 3 }],
	);
});

it('matches grouped and implicit aggregates on both databases', async () => {
	const definition = schema({
		employees: {
			id: 'integer',
			team: 'text',
			units: { type: 'integer', nullable: true },
			quota: { type: 'bigint', js: 'string', nullable: true },
			active: 'boolean',
			label: 'text',
			pay: { type: 'decimal', dbType: 'numeric(8,2)' },
			details: { type: 'jsonb', nullable: true },
			tags: { type: 'text', dbType: 'text[]', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const insert = `INSERT INTO employees VALUES
		(1, 'Zulu', 9999, 9223372036854775807, TRUE, 'Zulu', '0.30', '{"score":1}'),
		(2, 'Zulu', 10000, 9223372036854775806, TRUE, 'alpha', '0.30', NULL),
		(3, 'alpha', 1, 1, TRUE, 'Ada', '0.20', '{}'),
		(4, 'alpha', 0, 0, FALSE, 'Al', '0.20', NULL),
		(5, 'alpha', 0, 0, TRUE, 'Bo', '0.30', NULL),
		(6, 'empty', NULL, NULL, FALSE, 'Be', '0.30', '{"flag":false}')`;
	await client.query(
		'CREATE TEMP TABLE employees (id INTEGER, team TEXT COLLATE "C", units INTEGER, quota BIGINT, active BOOLEAN, label TEXT COLLATE "C", pay NUMERIC(8,2), details JSONB)',
	);
	await client.query(insert);
	database.exec(
		'CREATE TABLE employees (id INTEGER, team TEXT, units INTEGER, quota INTEGER, active INTEGER, label TEXT, pay TEXT, details jsonb_text)',
	);
	database.exec(insert);
	await client.query(
		"ALTER TABLE employees ADD COLUMN tags TEXT[]; UPDATE employees SET tags = ARRAY['tag'] WHERE id IN (1,5)",
	);
	database.exec(
		`ALTER TABLE employees ADD COLUMN tags TEXT; UPDATE employees SET tags = '["tag"]' WHERE id IN (1,5)`,
	);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const cases = (orm: typeof sqlite) => {
		const read = orm.select('employees');
		const empty = read.where(eq('id', 0));
		return {
			group: read
				.columns([
					'team',
					count().as('n'),
					sum('units').as('total'),
					avg('units').as('mean'),
					min('label').as('low'),
					max('label').as('high'),
					sum('quota').as('wide'),
					min('quota').as('minQuota'),
				])
				.groupBy(['team'])
				.orderBy('team'),
			filtered: read
				.columns([
					'team',
					count(distinct('units'))
						.filter(and(eq('active', true), like('label', 'A%')))
						.as('n'),
				])
				.groupBy(['team'])
				.having(gt('n', '0'))
				.orderBy('n')
				.limit(1)
				.offset(0),
			direct: read
				.columns([
					'team',
					fn('count', star()).as('n', { js: 'number' }),
					fn('sum', 'units').as('total'),
					fn('min', exprRef('units')).as('low'),
					fn('max', exprRef('label')).as('high'),
				])
				.groupBy(['team'])
				.having(fn('count', star()).gte('2'))
				.orderBy(fn('count', star()), 'desc')
				.limit(1),
			collision: read
				.columns([exprRef('team').as('label'), count().as('team')])
				.groupBy(['team'])
				.orderBy('team', 'desc')
				.limit(1)
				.offset(1),
			directLiteral: read
				.columns(['team', count().as('n')])
				.groupBy(['team'])
				.having(fn('count', star()).gt(literal('2'))),
			boolOrder: read
				.columns(['active', count().as('n')])
				.groupBy(['active'])
				.orderBy('active'),
			aggregateRight: read
				.columns(['team', count().as('n'), sum('units').as('s')])
				.groupBy(['team'])
				.having(gt('n', exprRef('s'))),
			boundLeft: read
				.columns(['team', count().as('n')])
				.groupBy(['team'])
				.having(param('+1').lt(count().filter(eq('active', true))))
				.orderBy('team'),
			bigLeft: read
				.columns(['team', max('quota').as('largest')])
				.groupBy(['team'])
				.having(param('9223372036854775807').lte(max('quota')))
				.orderBy('team'),
			literalLeft: read
				.columns(['team', count().as('n')])
				.groupBy(['team'])
				.having(literal(2).lt(count()))
				.orderBy('team'),
			nonProjectedSort: read
				.columns(['team'])
				.groupBy(['team'])
				.orderBy(count(), 'desc'),
			nullArgument: read
				.columns(['team', sum('quota').as('total')])
				.groupBy(['team'])
				.having(isDistinctFrom('total', param(null)))
				.orderBy('team'),
			distinctOrder: read
				.columns(['team', count().as('n')])
				.groupBy(['team'])
				.distinct()
				.orderBy(count(), 'desc'),
			empty: empty.columns([
				count().as('n'),
				sum('units').as('total'),
				avg('units').as('mean'),
				min('units').as('low'),
				max('quota').as('high'),
			]),
			explicitEmpty: empty.columns(['team', count().as('n')]).groupBy(['team']),
			filteredEmpty: empty.columns([count().as('n')]).having(gt('n', '0')),
			trueEmpty: empty.columns([count().as('n')]).having(eq('n', '0')),
			limitZero: empty
				.columns([count().as('n')])
				.having(eq('n', '0'))
				.limit(0),
			pagedEmpty: empty.columns([count().as('n')]).offset(1),
			nullMean: read
				.columns(['team', avg('units').as('mean')])
				.groupBy(['team'])
				.having(eq('mean', null)),
			decimalGroups: read
				.columns(['pay', count().as('n')])
				.groupBy(['pay'])
				.orderBy('n', 'desc'),
			readTypes: read
				.columns([
					count().as('n', { js: 'number' }),
					sum('units').as('total', { js: 'string' }),
					avg('units').as('mean', { js: 'number' }),
					min('quota').as('wide'),
					min('quota').as('asText', { js: 'string' }),
				])
				.where(eq('team', 'Zulu'))
				.having(gt('total', '-1')),
			builder: read.count().sum('units').min('units').max('units'),
			groupedBuilder: read
				.groupBy(['team'])
				.count()
				.sum('units')
				.avg('units')
				.min('units')
				.max('quota')
				.orderBy('team'),
			implicitNames: read.columns([
				fn('sum', 'quota'),
				fn('count', distinct('units')),
			]),
			countTypes: read.columns([
				count('details').as('docs'),
				count(distinct('pay')).as('prices'),
				count(distinct('active')).as('flags'),
				count(distinct('label')).as('labels'),
			]),
			genericCounts: read.columns([
				fn('count', 'tags').as('tagged'),
				fn('sum', exprRef('units')).as('total'),
				fn('min', 'units').as('low'),
				fn('max', 'units').as('high'),
				fn('min', distinct('units')).as('uniqueLow'),
				fn('max', distinct('units')).as('uniqueHigh'),
			]),
			genericFilter: read.columns([
				fn('count', star())
					.filter(and(eq('active', true), like('label', 'A%')))
					.as('n'),
			]),
			scalarHaving: read
				.columns(['team', count().as('n')])
				.groupBy(['team'])
				.having(eq('team', 'alpha')),
			havingAggregateLeft: read
				.columns(['units', count().as('n')])
				.groupBy(['units'])
				.having(gt('n', exprRef('units')))
				.orderBy('units'),
			havingAggregateRight: read
				.columns(['units', count().as('n')])
				.groupBy(['units'])
				.having(lt('units', exprRef('n')))
				.orderBy('units'),
			distinctQualifiedOrder: read
				.columns(['team', sum('units').as('n')])
				.groupBy(['team'])
				.distinct()
				.orderBy(fn('sum', 'units')),
		};
	};
	const pgCases = cases(postgres);
	const sqliteCases = cases(sqlite);
	const expected = {
		group: {
			pg: [
				'SELECT employees.team, count(*) AS n, sum(employees.units) AS total, avg(employees.units) AS mean, min(employees.label) AS low, max(employees.label) AS high, sum(employees.quota) AS wide, min(employees.quota) AS "minQuota" FROM pg_temp.employees GROUP BY employees.team ORDER BY employees.team ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n", "sum"("employees"."units") AS "total", "dbsp_integer_avg"("employees"."units") AS "mean", "min"("employees"."label") AS "low", "max"("employees"."label") AS "high", "dbsp_integer_sum"("employees"."quota") AS "wide", "min"("employees"."quota") AS "minQuota" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "employees"."team" ASC NULLS LAST',
				[],
			],
			rows: [
				{
					team: 'Zulu',
					n: 2n,
					total: 19999n,
					mean: '9999.5000000000000000',
					low: 'Zulu',
					high: 'alpha',
					wide: '18446744073709551613',
					minQuota: 9223372036854775806n,
				},
				{
					team: 'alpha',
					n: 3n,
					total: 1n,
					mean: '0.33333333333333333333',
					low: 'Ada',
					high: 'Bo',
					wide: '1',
					minQuota: 0n,
				},
				{
					team: 'empty',
					n: 1n,
					total: null,
					mean: null,
					low: 'Be',
					high: 'Be',
					wide: null,
					minQuota: null,
				},
			],
		},
		filtered: {
			pg: [
				'SELECT employees.team, count(DISTINCT employees.units) FILTER (WHERE employees.active = $1 AND employees.label LIKE $2) AS n FROM pg_temp.employees GROUP BY employees.team HAVING count(DISTINCT employees.units) FILTER (WHERE employees.active = $3 AND employees.label LIKE $4) > $5 ORDER BY n ASC LIMIT 1 OFFSET 0',
				[true, 'A%', true, 'A%', '0'],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(DISTINCT "employees"."units") FILTER (WHERE "employees"."active" = $1 AND "glob"($2, "employees"."label")) AS "n" FROM "main"."employees" GROUP BY "employees"."team" HAVING "count"(DISTINCT "employees"."units") FILTER (WHERE "employees"."active" = $3 AND "glob"($4, "employees"."label")) > $5 ORDER BY "count"(DISTINCT "employees"."units") FILTER (WHERE "employees"."active" = $1 AND "glob"($2, "employees"."label")) ASC NULLS LAST LIMIT 1 OFFSET 0',
				[1n, 'A*', 1n, 'A*', 0n],
			],
			rows: [{ team: 'alpha', n: 1n }],
		},
		direct: {
			pg: [
				'SELECT employees.team, count(*) AS n, sum(units) AS total, min(units) AS low, max(label) AS high FROM pg_temp.employees GROUP BY employees.team HAVING count(*) >= $1 ORDER BY count(*) DESC LIMIT 1',
				['2'],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n", "sum"("units") AS "total", "min"("units") AS "low", "max"("label") AS "high" FROM "main"."employees" GROUP BY "employees"."team" HAVING "count"(*) >= $1 ORDER BY "count"(*) DESC NULLS FIRST LIMIT 1',
				[2n],
			],
			rows: [{ team: 'alpha', n: 3, total: 1n, low: 0, high: 'Bo' }],
		},
		collision: {
			pg: [
				'SELECT team AS label, count(*) AS team FROM pg_temp.employees GROUP BY employees.team ORDER BY team DESC LIMIT 1 OFFSET 1',
				[],
			],
			sqlite: [
				'SELECT "team" AS "label", "count"(*) AS "team" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "count"(*) DESC NULLS FIRST LIMIT 1 OFFSET 1',
				[],
			],
			rows: [{ label: 'Zulu', team: 2n }],
		},
		directLiteral: {
			pg: [
				"SELECT employees.team, count(*) AS n FROM pg_temp.employees GROUP BY employees.team HAVING count(*) > '2'",
				[],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."team" HAVING "count"(*) > $1',
				[2n],
			],
			rows: [{ team: 'alpha', n: 3n }],
		},
		boolOrder: {
			pg: [
				'SELECT employees.active, count(*) AS n FROM pg_temp.employees GROUP BY employees.active ORDER BY employees.active ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."active", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."active" ORDER BY "employees"."active" ASC NULLS LAST',
				[],
			],
			rows: [
				{ active: false, n: 2n },
				{ active: true, n: 4n },
			],
		},
		aggregateRight: {
			pg: [
				'SELECT employees.team, count(*) AS n, sum(employees.units) AS s FROM pg_temp.employees GROUP BY employees.team HAVING count(*) > sum(employees.units)',
				[],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n", "sum"("employees"."units") AS "s" FROM "main"."employees" GROUP BY "employees"."team" HAVING "count"(*) > "sum"("employees"."units")',
				[],
			],
			rows: [{ team: 'alpha', n: 3n, s: 1n }],
		},
		boundLeft: {
			pg: [
				'SELECT employees.team, count(*) AS n FROM pg_temp.employees GROUP BY employees.team HAVING $1 < count(*) FILTER (WHERE employees.active = $2) ORDER BY employees.team ASC',
				['+1', true],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."team" HAVING $1 < "count"(*) FILTER (WHERE "employees"."active" = $2) ORDER BY "employees"."team" ASC NULLS LAST',
				[1n, 1n],
			],
			rows: [
				{ team: 'Zulu', n: 2n },
				{ team: 'alpha', n: 3n },
			],
		},
		bigLeft: {
			pg: [
				'SELECT employees.team, max(employees.quota) AS largest FROM pg_temp.employees GROUP BY employees.team HAVING $1 <= max(employees.quota) ORDER BY employees.team ASC',
				['9223372036854775807'],
			],
			sqlite: [
				'SELECT "employees"."team", "max"("employees"."quota") AS "largest" FROM "main"."employees" GROUP BY "employees"."team" HAVING $1 <= "max"("employees"."quota") ORDER BY "employees"."team" ASC NULLS LAST',
				[9223372036854775807n],
			],
			rows: [{ team: 'Zulu', largest: 9223372036854775807n }],
		},
		literalLeft: {
			pg: [
				'SELECT employees.team, count(*) AS n FROM pg_temp.employees GROUP BY employees.team HAVING 2 < count(*) ORDER BY employees.team ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."team" HAVING $1 < "count"(*) ORDER BY "employees"."team" ASC NULLS LAST',
				[2n],
			],
			rows: [{ team: 'alpha', n: 3n }],
		},
		nonProjectedSort: {
			pg: [
				'SELECT employees.team FROM pg_temp.employees GROUP BY employees.team ORDER BY count(*) DESC',
				[],
			],
			sqlite: [
				'SELECT "employees"."team" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "count"(*) DESC NULLS FIRST',
				[],
			],
			rows: [{ team: 'alpha' }, { team: 'Zulu' }, { team: 'empty' }],
		},
		nullArgument: {
			pg: [
				'SELECT employees.team, sum(employees.quota) AS total FROM pg_temp.employees GROUP BY employees.team HAVING sum(employees.quota) IS DISTINCT FROM $1 ORDER BY employees.team ASC',
				[null],
			],
			sqlite: [
				'SELECT "employees"."team", "dbsp_integer_sum"("employees"."quota") AS "total" FROM "main"."employees" GROUP BY "employees"."team" HAVING "dbsp_integer_sum"("employees"."quota") IS DISTINCT FROM $1 ORDER BY "employees"."team" ASC NULLS LAST',
				[null],
			],
			rows: [
				{ team: 'Zulu', total: '18446744073709551613' },
				{ team: 'alpha', total: '1' },
			],
		},
		distinctOrder: {
			pg: [
				'SELECT DISTINCT employees.team, count(*) AS n FROM pg_temp.employees GROUP BY employees.team ORDER BY count(*) DESC',
				[],
			],
			sqlite: [
				'SELECT DISTINCT "employees"."team", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "count"(*) DESC NULLS FIRST',
				[],
			],
			rows: [
				{ team: 'alpha', n: 3n },
				{ team: 'Zulu', n: 2n },
				{ team: 'empty', n: 1n },
			],
		},
		empty: {
			pg: [
				'SELECT count(*) AS n, sum(employees.units) AS total, avg(employees.units) AS mean, min(employees.units) AS low, max(employees.quota) AS high FROM pg_temp.employees WHERE employees.id = $1',
				[0],
			],
			sqlite: [
				'SELECT "count"(*) AS "n", "sum"("employees"."units") AS "total", "dbsp_integer_avg"("employees"."units") AS "mean", "min"("employees"."units") AS "low", "max"("employees"."quota") AS "high" FROM "main"."employees" WHERE "employees"."id" = $1',
				[0n],
			],
			rows: [{ n: 0n, total: null, mean: null, low: null, high: null }],
		},
		explicitEmpty: {
			pg: [
				'SELECT employees.team, count(*) AS n FROM pg_temp.employees WHERE employees.id = $1 GROUP BY employees.team',
				[0],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" = $1 GROUP BY "employees"."team"',
				[0n],
			],
			rows: [],
		},
		filteredEmpty: {
			pg: [
				'SELECT count(*) AS n FROM pg_temp.employees WHERE employees.id = $1 HAVING count(*) > $2',
				[0, '0'],
			],
			sqlite: [
				'SELECT "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" = $1 HAVING "count"(*) > $2',
				[0n, 0n],
			],
			rows: [],
		},
		trueEmpty: {
			pg: [
				'SELECT count(*) AS n FROM pg_temp.employees WHERE employees.id = $1 HAVING count(*) = $2',
				[0, '0'],
			],
			sqlite: [
				'SELECT "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" = $1 HAVING "count"(*) = $2',
				[0n, 0n],
			],
			rows: [{ n: 0n }],
		},
		limitZero: {
			pg: [
				'SELECT count(*) AS n FROM pg_temp.employees WHERE employees.id = $1 HAVING count(*) = $2 LIMIT 0',
				[0, '0'],
			],
			sqlite: [
				'SELECT "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" = $1 HAVING "count"(*) = $2 LIMIT 0',
				[0n, 0n],
			],
			rows: [],
		},
		pagedEmpty: {
			pg: [
				'SELECT count(*) AS n FROM pg_temp.employees WHERE employees.id = $1 OFFSET 1',
				[0],
			],
			sqlite: [
				'SELECT "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."id" = $1 LIMIT -1 OFFSET 1',
				[0n],
			],
			rows: [],
		},
		nullMean: {
			pg: [
				'SELECT employees.team, avg(employees.units) AS mean FROM pg_temp.employees GROUP BY employees.team HAVING avg(employees.units) IS NULL',
				[],
			],
			sqlite: [
				'SELECT "employees"."team", "dbsp_integer_avg"("employees"."units") AS "mean" FROM "main"."employees" GROUP BY "employees"."team" HAVING "dbsp_integer_avg"("employees"."units") IS NULL',
				[],
			],
			rows: [{ team: 'empty', mean: null }],
		},
		decimalGroups: {
			pg: [
				'SELECT employees.pay, count(*) AS n FROM pg_temp.employees GROUP BY employees.pay ORDER BY n DESC',
				[],
			],
			sqlite: [
				'SELECT "employees"."pay", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."pay" ORDER BY "count"(*) DESC NULLS FIRST',
				[],
			],
			rows: [
				{ pay: '0.30', n: 4n },
				{ pay: '0.20', n: 2n },
			],
		},
		readTypes: {
			pg: [
				'SELECT count(*) AS n, sum(employees.units) AS total, avg(employees.units) AS mean, min(employees.quota) AS wide, min(employees.quota) AS "asText" FROM pg_temp.employees WHERE employees.team = $1 HAVING sum(employees.units) > $2',
				['Zulu', '-1'],
			],
			sqlite: [
				'SELECT "count"(*) AS "n", "sum"("employees"."units") AS "total", "dbsp_integer_avg"("employees"."units") AS "mean", "min"("employees"."quota") AS "wide", "min"("employees"."quota") AS "asText" FROM "main"."employees" WHERE "employees"."team" = $1 HAVING "sum"("employees"."units") > $2',
				['Zulu', -1n],
			],
			rows: [
				{
					n: 2,
					total: '19999',
					mean: 9999.5,
					wide: 9223372036854775806n,
					asText: '9223372036854775806',
				},
			],
		},
		builder: {
			pg: [
				'SELECT count(*), sum(employees.units), min(employees.units), max(employees.units) FROM pg_temp.employees',
				[],
			],
			sqlite: [
				'SELECT "count"(*), "sum"("employees"."units"), "min"("employees"."units"), "max"("employees"."units") FROM "main"."employees"',
				[],
			],
			rows: [{ count: 6n, sum: 20000n, min: 0, max: 10000 }],
		},
		groupedBuilder: {
			pg: [
				'SELECT employees.team, count(*), sum(employees.units), avg(employees.units), min(employees.units), max(employees.quota) FROM pg_temp.employees GROUP BY employees.team ORDER BY employees.team ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*), "sum"("employees"."units"), "dbsp_integer_avg"("employees"."units"), "min"("employees"."units"), "max"("employees"."quota") FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "employees"."team" ASC NULLS LAST',
				[],
			],
			rows: [
				{
					team: 'Zulu',
					count: 2n,
					sum: 19999n,
					avg: '9999.5000000000000000',
					min: 9999,
					max: 9223372036854775807n,
				},
				{
					team: 'alpha',
					count: 3n,
					sum: 1n,
					avg: '0.33333333333333333333',
					min: 0,
					max: 1n,
				},
				{
					team: 'empty',
					count: 1n,
					sum: null,
					avg: null,
					min: null,
					max: null,
				},
			],
		},
		implicitNames: {
			pg: [
				'SELECT sum(quota), count(DISTINCT units) FROM pg_temp.employees',
				[],
			],
			sqlite: [
				'SELECT "dbsp_integer_sum"("quota"), "count"(DISTINCT "units") FROM "main"."employees"',
				[],
			],
			rows: [{ sum: '18446744073709551614', count: 4n }],
		},
		countTypes: {
			pg: [
				'SELECT count(employees.details) AS docs, count(DISTINCT employees.pay) AS prices, count(DISTINCT employees.active) AS flags, count(DISTINCT employees.label) AS labels FROM pg_temp.employees',
				[],
			],
			sqlite: [
				'SELECT "count"("employees"."details") AS "docs", "count"(DISTINCT "employees"."pay") AS "prices", "count"(DISTINCT "employees"."active") AS "flags", "count"(DISTINCT "employees"."label") AS "labels" FROM "main"."employees"',
				[],
			],
			rows: [{ docs: 3n, prices: 2n, flags: 2n, labels: 6n }],
		},
		genericCounts: {
			pg: [
				'SELECT count(tags) AS tagged, sum(units) AS total, min(units) AS low, max(units) AS high, min(DISTINCT units) AS "uniqueLow", max(DISTINCT units) AS "uniqueHigh" FROM pg_temp.employees',
				[],
			],
			sqlite: [
				'SELECT "count"("tags") AS "tagged", "sum"("units") AS "total", "min"("units") AS "low", "max"("units") AS "high", "min"(DISTINCT "units") AS "uniqueLow", "max"(DISTINCT "units") AS "uniqueHigh" FROM "main"."employees"',
				[],
			],
			rows: [
				{
					tagged: 2n,
					total: 20000n,
					low: 0,
					high: 10000,
					uniqueLow: 0,
					uniqueHigh: 10000,
				},
			],
		},
		genericFilter: {
			pg: [
				'SELECT count(*) FILTER (WHERE employees.active = $1 AND employees.label LIKE $2) AS n FROM pg_temp.employees',
				[true, 'A%'],
			],
			sqlite: [
				'SELECT "count"(*) FILTER (WHERE "employees"."active" = $1 AND "glob"($2, "employees"."label")) AS "n" FROM "main"."employees"',
				[1n, 'A*'],
			],
			rows: [{ n: 1n }],
		},
		scalarHaving: {
			pg: [
				'SELECT employees.team, count(*) AS n FROM pg_temp.employees GROUP BY employees.team HAVING employees.team = $1',
				['alpha'],
			],
			sqlite: [
				'SELECT "employees"."team", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."team" HAVING "employees"."team" = $1',
				['alpha'],
			],
			rows: [{ team: 'alpha', n: 3n }],
		},
		havingAggregateLeft: {
			pg: [
				'SELECT employees.units, count(*) AS n FROM pg_temp.employees GROUP BY employees.units HAVING count(*) > employees.units ORDER BY employees.units ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."units", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."units" HAVING "count"(*) > "employees"."units" ORDER BY "employees"."units" ASC NULLS LAST',
				[],
			],
			rows: [{ units: 0, n: 2n }],
		},
		havingAggregateRight: {
			pg: [
				'SELECT employees.units, count(*) AS n FROM pg_temp.employees GROUP BY employees.units HAVING employees.units < count(*) ORDER BY employees.units ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."units", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."units" HAVING "employees"."units" < "count"(*) ORDER BY "employees"."units" ASC NULLS LAST',
				[],
			],
			rows: [{ units: 0, n: 2n }],
		},
		distinctQualifiedOrder: {
			pg: [
				'SELECT DISTINCT employees.team, sum(employees.units) AS n FROM pg_temp.employees GROUP BY employees.team ORDER BY sum(units) ASC',
				[],
			],
			sqlite: [
				'SELECT DISTINCT "employees"."team", "sum"("employees"."units") AS "n" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "sum"("units") ASC NULLS LAST',
				[],
			],
			rows: [
				{ team: 'alpha', n: 1n },
				{ team: 'Zulu', n: 19999n },
				{ team: 'empty', n: null },
			],
		},
	} satisfies Record<
		keyof typeof pgCases,
		{
			pg: [string, unknown[]];
			sqlite: [string, unknown[]];
			rows: readonly unknown[];
		}
	>;
	for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
		for (const [engine, query] of [
			['pg', pgCases[key]],
			['sqlite', sqliteCases[key]],
		] as const) {
			const { sql, params } = query.dump();
			expect([sql, params], `${engine} ${key}`).toStrictEqual(
				expected[key][engine],
			);
			expect(await query.all(), `${engine} ${key}`).toStrictEqual(
				expected[key].rows,
			);
		}
	}
	const inexact = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.columns([sum('quota').as('total', { js: 'number' })]);
	const pgInexact = inexact(postgres);
	const sqliteInexact = inexact(sqlite);
	expect([pgInexact.dump().sql, pgInexact.dump().params]).toStrictEqual([
		'SELECT sum(employees.quota) AS total FROM pg_temp.employees',
		[],
	]);
	expect([sqliteInexact.dump().sql, sqliteInexact.dump().params]).toStrictEqual(
		[
			'SELECT "dbsp_integer_sum"("employees"."quota") AS "total" FROM "main"."employees"',
			[],
		],
	);
	for (const query of [pgInexact, sqliteInexact]) {
		await expect(query.all()).rejects.toThrow(
			'value is not exactly representable as a JavaScript number',
		);
	}
	const projected = count().filter(eq('active', true)).as('n');
	const filteredDistinct = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.columns(['team', projected])
			.groupBy(['team'])
			.distinct();
	const pgDirectSort = filteredDistinct(postgres).orderBy(projected);
	expect([pgDirectSort.dump().sql, pgDirectSort.dump().params]).toStrictEqual([
		'SELECT DISTINCT employees.team, count(*) FILTER (WHERE employees.active = $1) AS n FROM pg_temp.employees GROUP BY employees.team ORDER BY count(*) FILTER (WHERE employees.active = $2) ASC',
		[true, true],
	]);
	await expect(pgDirectSort.all()).rejects.toMatchObject({
		code: '42P10',
	});
	expect(() => filteredDistinct(sqlite).orderBy(projected).dump()).toThrow(
		'Include the ORDER BY aggregate in the SELECT DISTINCT projection.',
	);
	const pgAliasSort = filteredDistinct(postgres).orderBy('n').orderBy('team');
	const sqliteAliasSort = filteredDistinct(sqlite).orderBy('n').orderBy('team');
	expect([pgAliasSort.dump().sql, pgAliasSort.dump().params]).toStrictEqual([
		'SELECT DISTINCT employees.team, count(*) FILTER (WHERE employees.active = $1) AS n FROM pg_temp.employees GROUP BY employees.team ORDER BY n ASC, employees.team ASC',
		[true],
	]);
	expect([
		sqliteAliasSort.dump().sql,
		sqliteAliasSort.dump().params,
	]).toStrictEqual([
		'SELECT DISTINCT "employees"."team", "count"(*) FILTER (WHERE "employees"."active" = $1) AS "n" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "count"(*) FILTER (WHERE "employees"."active" = $1) ASC NULLS LAST, "employees"."team" ASC NULLS LAST',
		[1n],
	]);
	for (const query of [pgAliasSort, sqliteAliasSort]) {
		expect(await query.all()).toStrictEqual([
			{ team: 'empty', n: 0n },
			{ team: 'Zulu', n: 2n },
			{ team: 'alpha', n: 2n },
		]);
	}
});

it('matches aggregates over joined columns on both databases', async () => {
	const definition = schema({
		employees: {
			id: 'integer',
			departmentId: ref('departments', { as: 'department', nullable: true }),
			reviewerDepartmentId: ref('departments', { as: 'reviewerDepartment' }),
			label: 'text',
			units: 'integer',
		},
		departments: { id: 'bigint', label: 'text', units: 'bigint' },
	});
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const setup = `
		CREATE TEMP TABLE departments (id BIGINT PRIMARY KEY, label TEXT, units BIGINT);
		CREATE TEMP TABLE employees (id INTEGER PRIMARY KEY, "departmentId" BIGINT, label TEXT, units INTEGER, "reviewerDepartmentId" BIGINT);
		INSERT INTO departments VALUES (1, 'Ops', 9223372036854775807), (2, 'Sales', 2);
		INSERT INTO employees VALUES (1, 1, 'root', 4, 2), (2, 1, 'root', 5, 1), (3, 2, 'root', 6, 1), (4, NULL, 'root', 7, 2);
	`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', ''));
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const joined = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.join('department', { type: 'left' })
			.groupBy(['department.label']);
	const grouped = (orm: typeof sqlite) =>
		joined(orm)
			.columns([
				exprRef('department.label').as('team'),
				sum('department.units').as('total'),
				avg('department.units').as('mean'),
				count('department.units').as('n'),
				cast(count(), 'int').as('rowCount'),
			])
			.orderBy('team');
	const filtered = (orm: typeof sqlite) =>
		joined(orm)
			.columns([
				exprRef('department.label').as('team'),
				count().filter(gt('department.units', 9223372036854775806n)).as('n'),
			])
			.having(gt('n', '0'))
			.orderBy('n');
	const pgGroup = grouped(postgres);
	const sqliteGroup = grouped(sqlite);
	expect([pgGroup.dump().sql, pgGroup.dump().params]).toStrictEqual([
		'SELECT department.label AS team, sum(department.units) AS total, avg(department.units) AS mean, count(department.units) AS n, CAST(count(*) AS int) AS "rowCount" FROM pg_temp.employees LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id GROUP BY department.label ORDER BY team ASC',
		[],
	]);
	expect([sqliteGroup.dump().sql, sqliteGroup.dump().params]).toStrictEqual([
		'SELECT "department"."label" AS "team", "dbsp_integer_sum"("department"."units") AS "total", "dbsp_integer_avg"("department"."units") AS "mean", "count"("department"."units") AS "n", CAST("count"(*) AS int) AS "rowCount" FROM "main"."employees" LEFT JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" GROUP BY "department"."label" ORDER BY "department"."label" ASC NULLS LAST',
		[],
	]);
	for (const query of [pgGroup, sqliteGroup]) {
		expect(await query.all()).toStrictEqual([
			{
				team: 'Ops',
				total: '18446744073709551614',
				mean: '9223372036854775807',
				n: 2n,
				rowCount: 2,
			},
			{
				team: 'Sales',
				total: '2',
				mean: '2.0000000000000000',
				n: 1n,
				rowCount: 1,
			},
			{ team: null, total: null, mean: null, n: 0n, rowCount: 1 },
		]);
	}
	const pgFilter = filtered(postgres);
	const sqliteFilter = filtered(sqlite);
	expect([pgFilter.dump().sql, pgFilter.dump().params]).toStrictEqual([
		'SELECT department.label AS team, count(*) FILTER (WHERE department.units > $1) AS n FROM pg_temp.employees LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id GROUP BY department.label HAVING count(*) FILTER (WHERE department.units > $2) > $3 ORDER BY n ASC',
		[9223372036854775806n, 9223372036854775806n, '0'],
	]);
	expect([sqliteFilter.dump().sql, sqliteFilter.dump().params]).toStrictEqual([
		'SELECT "department"."label" AS "team", "count"(*) FILTER (WHERE "department"."units" > $1) AS "n" FROM "main"."employees" LEFT JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" GROUP BY "department"."label" HAVING "count"(*) FILTER (WHERE "department"."units" > $2) > $3 ORDER BY "count"(*) FILTER (WHERE "department"."units" > $1) ASC NULLS LAST',
		[9223372036854775806n, 9223372036854775806n, 0n],
	]);
	for (const query of [pgFilter, sqliteFilter]) {
		expect(await query.all()).toStrictEqual([{ team: 'Ops', n: 2n }]);
	}
	const direct = (orm: typeof sqlite) =>
		joined(orm)
			.columns([
				exprRef('department.label').as('team'),
				fn('sum', exprRef('department.units')).as('total'),
			])
			.having(fn('count', exprRef('department.units')).gt(0n))
			.orderBy('team');
	const pgDirect = direct(postgres);
	const sqliteDirect = direct(sqlite);
	expect([pgDirect.dump().sql, pgDirect.dump().params]).toStrictEqual([
		'SELECT department.label AS team, sum(department.units) AS total FROM pg_temp.employees LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id GROUP BY department.label HAVING count(department.units) > $1 ORDER BY team ASC',
		[0n],
	]);
	expect([sqliteDirect.dump().sql, sqliteDirect.dump().params]).toStrictEqual([
		'SELECT "department"."label" AS "team", "dbsp_integer_sum"("department"."units") AS "total" FROM "main"."employees" LEFT JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" GROUP BY "department"."label" HAVING "count"("department"."units") > $1 ORDER BY "department"."label" ASC NULLS LAST',
		[0n],
	]);
	for (const query of [pgDirect, sqliteDirect]) {
		expect(await query.all()).toStrictEqual([
			{ team: 'Ops', total: '18446744073709551614' },
			{ team: 'Sales', total: '2' },
		]);
	}
	const sameTable = (orm: typeof sqlite) =>
		joined(orm)
			.join('reviewerDepartment', { type: 'left' })
			.columns([
				exprRef('reviewerDepartment.label').as('reviewer'),
				count().as('n'),
			]);
	await expect(sameTable(postgres).all()).rejects.toMatchObject({
		code: '42803',
	});
	expect(() => sameTable(sqlite).dump()).toThrow(
		'Include "label" in groupBy() or select it through an aggregate.',
	);
	const twoRanges = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.join('department', { type: 'left' })
			.join('reviewerDepartment', { type: 'left' })
			.columns([
				exprRef('department.label').as('team'),
				exprRef('reviewerDepartment.label').as('reviewer'),
				count().as('n'),
			])
			.groupBy(['department.label', 'reviewerDepartment.label'])
			.orderBy('team')
			.orderBy('reviewer');
	const pgTwoRanges = twoRanges(postgres);
	const sqliteTwoRanges = twoRanges(sqlite);
	expect([pgTwoRanges.dump().sql, pgTwoRanges.dump().params]).toStrictEqual([
		'SELECT department.label AS team, "reviewerDepartment".label AS reviewer, count(*) AS n FROM pg_temp.employees LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id LEFT JOIN pg_temp.departments AS "reviewerDepartment" ON employees."reviewerDepartmentId" = "reviewerDepartment".id GROUP BY department.label, "reviewerDepartment".label ORDER BY team ASC, reviewer ASC',
		[],
	]);
	expect([
		sqliteTwoRanges.dump().sql,
		sqliteTwoRanges.dump().params,
	]).toStrictEqual([
		'SELECT "department"."label" AS "team", "reviewerDepartment"."label" AS "reviewer", "count"(*) AS "n" FROM "main"."employees" LEFT JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" LEFT JOIN "main"."departments" AS "reviewerDepartment" ON "employees"."reviewerDepartmentId" = "reviewerDepartment"."id" GROUP BY "department"."label", "reviewerDepartment"."label" ORDER BY "department"."label" ASC NULLS LAST, "reviewerDepartment"."label" ASC NULLS LAST',
		[],
	]);
	for (const query of [pgTwoRanges, sqliteTwoRanges]) {
		expect(await query.all()).toStrictEqual([
			{ team: 'Ops', reviewer: 'Ops', n: 1n },
			{ team: 'Ops', reviewer: 'Sales', n: 1n },
			{ team: 'Sales', reviewer: 'Ops', n: 1n },
			{ team: null, reviewer: 'Sales', n: 1n },
		]);
	}
});

it('matches computed CASE, int32 and count outputs on both databases', async () => {
	const definition = schema({
		employees: {
			id: 'integer',
			team: 'text',
			starting: { type: 'integer', nullable: true },
			ending: 'integer',
			units: 'integer',
		},
	});
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const insert =
		"INSERT INTO employees VALUES (1,'A',1,5,3),(2,'A',0,2,-3),(3,'B',NULL,4,-2),(4,'B',2,3,2)";
	await client.query(
		'CREATE TEMP TABLE employees(id INT, team TEXT COLLATE "C", starting INT, ending INT, units INT)',
	);
	await client.query(insert);
	database.exec(
		'CREATE TABLE employees(id INTEGER, team TEXT, starting INTEGER, ending INTEGER, units INTEGER)',
	);
	database.exec(insert);
	database.exec('CREATE INDEX employees_units_ix ON employees(units, id)');
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const span = op(
		'+',
		op('-', exprRef('ending'), exprRef('starting')),
		param(1),
	);
	const stage = caseWhen(eq('team', 'A'), literal("Ada's \\ team"))
		.when(gt('units', 0), literal('positive'))
		.toExpr();
	const priority = caseWhen(eq('team', 'A'), 1).else(0);
	const remainder = fn('mod', exprRef('units'), 2);
	const cases = (orm: typeof sqlite) => {
		const read = orm.select('employees');
		return {
			caseProjection: read.columns(['id', stage.as('stage')]).orderBy('id'),
			caseTextFilterSort: read
				.columns(['id', stage.as('stage')])
				.where(stage.neq(literal('none')))
				.orderBy('stage')
				.orderBy('id'),
			caseExplicitNull: read
				.columns([
					'id',
					caseWhen(eq('id', 3), null).else(literal('active')).as('stage'),
				])
				.orderBy('id'),
			typedBranchCase: read
				.columns([
					'id',
					caseWhen(eq('team', 'A'), literal(2)).else(param(10)).as('priority'),
				])
				.orderBy('priority')
				.orderBy('id')
				.limit(1),
			computedWhen: read
				.columns([
					'id',
					caseWhen(and(lt('units', span), eq('team', 'A')), 1)
						.else(0)
						.as('priority'),
				])
				.orderBy('id'),
			caseWhere: read.columns(['id']).where(priority.eq(1)).orderBy('id'),
			caseAliasSort: read
				.columns([exprRef('id').as('employee'), priority.as('id')])
				.orderBy('id')
				.orderBy('employee')
				.limit(1),
			caseSubquerySort: read
				.columns(['id'])
				.where(
					inSubquery(
						'id',
						subquery('employees').select('id').where(gt('units', 0)),
					),
				)
				.orderBy(priority)
				.orderBy('id'),
			span: read
				.columns(['id', span.as('span')])
				.where(span.gte(2))
				.orderBy(span, 'desc'),
			spanBoolean: read
				.columns(['id'])
				.where(op('>=', span, param(3)).eq(true))
				.orderBy('id'),
			directInt: read
				.columns(['id'])
				.where(op('>=', exprRef('units'), param(3)).eq(true)),
			wrappedComparisonValue: read
				.columns(['id'])
				.where(
					op(
						'=',
						op('=', op('>=', exprRef('units'), param(3)), param(true)),
						param(false),
					),
				)
				.orderBy('id'),
			literalComparison: read
				.columns(['id'])
				.where(op('>', literal(10), param(2)))
				.where(eq('id', 1)),
			qualifiedJoin: read
				.join('employees', {
					as: 'peer',
					type: 'inner',
					on: eq('peer.id', ref('employees.ending')),
				})
				.columns([
					exprRef('employees.id').as('id'),
					op('+', exprRef('peer.units'), 1).as('increment'),
				])
				.orderBy('id'),
			groupedWhereRight: read
				.columns(['team', count().as('n')])
				.where(lt('units', span))
				.groupBy(['team'])
				.orderBy('team'),
			spanHaving: read
				.columns(['starting', 'ending', count().as('n')])
				.groupBy(['starting', 'ending'])
				.having(span.gte(3))
				.orderBy('starting'),
			computedHavingAgainstAggregate: read
				.columns(['starting', min('ending').as('lo')])
				.groupBy(['starting'])
				.having(lt('lo', op('+', exprRef('starting'), 3)))
				.orderBy('starting'),
			computedHavingAgainstCount: read
				.columns(['units', count().as('n')])
				.groupBy(['units'])
				.having(lt('n', op('+', exprRef('units'), 1)))
				.orderBy('units'),
			remainder: read
				.columns([
					'id',
					remainder.as('remainder'),
					fn('mod', exprRef('units'), -2).as('negativeDivisor'),
				])
				.orderBy('id'),
			remainderWhere: read
				.columns(['id'])
				.where(op('=', remainder, 0))
				.orderBy('id'),
			countGroup: read
				.columns([
					'team',
					cast(count(), 'int').as('n'),
					cast(fn('count', literal(1)), 'int').as('nOne'),
				])
				.groupBy(['team'])
				.orderBy('team'),
			countImplicit: read.columns([
				cast(count(), 'INT'),
				cast(fn('count', literal(1)), 'int').as('nOne'),
			]),
			implicitLabels: read
				.columns([stage, span, remainder])
				.orderBy('id')
				.limit(1),
		};
	};
	const pgCases = cases(postgres);
	const sqliteCases = cases(sqlite);
	const expected = {
		caseProjection: {
			pg: [
				"SELECT employees.id, CASE WHEN employees.team = $1 THEN E'Ada''s \\\\ team' WHEN employees.units > $2 THEN 'positive' END AS stage FROM pg_temp.employees ORDER BY employees.id ASC",
				['A', 0],
			],
			sqlite: [
				'SELECT "employees"."id", CASE WHEN "employees"."team" = $1 THEN \'Ada\'\'s \\ team\' WHEN "employees"."units" > $2 THEN \'positive\' END AS "stage" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
				['A', 0n],
			],
			rows: [
				{ id: 1, stage: "Ada's \\ team" },
				{ id: 2, stage: "Ada's \\ team" },
				{ id: 3, stage: null },
				{ id: 4, stage: 'positive' },
			],
		},
		caseWhere: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE CASE WHEN employees.team = $1 THEN 1 ELSE 0 END = $2 ORDER BY employees.id ASC',
				['A', 1],
			],
			sqlite: [
				'SELECT "employees"."id" FROM "main"."employees" WHERE CASE WHEN "employees"."team" = $1 THEN 1 ELSE 0 END = $2 ORDER BY "employees"."id" ASC NULLS LAST',
				['A', 1n],
			],
			rows: [{ id: 1 }, { id: 2 }],
		},
		caseTextFilterSort: {
			pg: [
				"SELECT employees.id, CASE WHEN employees.team = $1 THEN E'Ada''s \\\\ team' WHEN employees.units > $2 THEN 'positive' END AS stage FROM pg_temp.employees WHERE CASE WHEN employees.team = $3 THEN E'Ada''s \\\\ team' WHEN employees.units > $4 THEN 'positive' END <> 'none' ORDER BY stage ASC, employees.id ASC",
				['A', 0, 'A', 0],
			],
			sqlite: [
				'SELECT "employees"."id", CASE WHEN "employees"."team" = $1 THEN \'Ada\'\'s \\ team\' WHEN "employees"."units" > $2 THEN \'positive\' END AS "stage" FROM "main"."employees" WHERE CASE WHEN "employees"."team" = $3 THEN \'Ada\'\'s \\ team\' WHEN "employees"."units" > $4 THEN \'positive\' END <> \'none\' ORDER BY CASE WHEN "employees"."team" = $1 THEN \'Ada\'\'s \\ team\' WHEN "employees"."units" > $2 THEN \'positive\' END ASC NULLS LAST, "employees"."id" ASC NULLS LAST',
				['A', 0n, 'A', 0n],
			],
			rows: [
				{ id: 1, stage: "Ada's \\ team" },
				{ id: 2, stage: "Ada's \\ team" },
				{ id: 4, stage: 'positive' },
			],
		},
		caseExplicitNull: {
			pg: [
				"SELECT employees.id, CASE WHEN employees.id = $1 THEN NULL ELSE 'active' END AS stage FROM pg_temp.employees ORDER BY employees.id ASC",
				[3],
			],
			sqlite: [
				'SELECT "employees"."id", CASE WHEN "employees"."id" = $1 THEN NULL ELSE \'active\' END AS "stage" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
				[3n],
			],
			rows: [
				{ id: 1, stage: 'active' },
				{ id: 2, stage: 'active' },
				{ id: 3, stage: null },
				{ id: 4, stage: 'active' },
			],
		},
		typedBranchCase: {
			pg: [
				'SELECT employees.id, CASE WHEN employees.team = $1 THEN 2 ELSE $2 END AS priority FROM pg_temp.employees ORDER BY priority ASC, employees.id ASC LIMIT 1',
				['A', 10],
			],
			sqlite: [
				'SELECT "employees"."id", CASE WHEN "employees"."team" = $1 THEN 2 ELSE $2 END AS "priority" FROM "main"."employees" ORDER BY CASE WHEN "employees"."team" = $1 THEN 2 ELSE $2 END ASC NULLS LAST, "employees"."id" ASC NULLS LAST LIMIT 1',
				['A', 10n],
			],
			rows: [{ id: 1, priority: 2 }],
		},
		computedWhen: {
			pg: [
				'SELECT employees.id, CASE WHEN employees.units < ((employees.ending - employees.starting) + $1) AND employees.team = $2 THEN 1 ELSE 0 END AS priority FROM pg_temp.employees ORDER BY employees.id ASC',
				[1, 'A'],
			],
			sqlite: [
				`SELECT "employees"."id", CASE WHEN "employees"."units" < "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $1) AND "employees"."team" = $2 THEN 1 ELSE 0 END AS "priority" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`,
				[1n, 'A'],
			],
			rows: [
				{ id: 1, priority: 1 },
				{ id: 2, priority: 1 },
				{ id: 3, priority: 0 },
				{ id: 4, priority: 0 },
			],
		},
		caseAliasSort: {
			pg: [
				'SELECT id AS employee, CASE WHEN employees.team = $1 THEN 1 ELSE 0 END AS id FROM pg_temp.employees ORDER BY id ASC, employee ASC LIMIT 1',
				['A'],
			],
			sqlite: [
				'SELECT "id" AS "employee", CASE WHEN "employees"."team" = $1 THEN 1 ELSE 0 END AS "id" FROM "main"."employees" ORDER BY CASE WHEN "employees"."team" = $1 THEN 1 ELSE 0 END ASC NULLS LAST, "employees"."id" ASC NULLS LAST LIMIT 1',
				['A'],
			],
			rows: [{ employee: 3, id: 0 }],
		},
		caseSubquerySort: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE employees.id = ANY (SELECT employees_subq_0.id FROM pg_temp.employees AS employees_subq_0 WHERE employees_subq_0.units > $1) ORDER BY CASE WHEN employees.team = $2 THEN 1 ELSE 0 END ASC, employees.id ASC',
				[0, 'A'],
			],
			sqlite: [
				'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" IN (SELECT "employees_subq_0"."id" FROM "main"."employees" AS "employees_subq_0" WHERE "employees_subq_0"."units" > $1) ORDER BY CASE WHEN "employees"."team" = $2 THEN 1 ELSE 0 END ASC NULLS LAST, "employees"."id" ASC NULLS LAST',
				[0n, 'A'],
			],
			rows: [{ id: 4 }, { id: 1 }],
		},
		span: {
			pg: [
				'SELECT employees.id, (ending - starting) + $1 AS span FROM pg_temp.employees WHERE ((employees.ending - employees.starting) + $2) >= $3 ORDER BY (ending - starting) + $4 DESC',
				[1, 1, 2, 1],
			],
			sqlite: [
				`SELECT "employees"."id", "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $1) AS "span" FROM "main"."employees" WHERE "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $2) >= $3 ORDER BY "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $4) DESC NULLS FIRST`,
				[1n, 1n, 2n, 1n],
			],
			rows: [
				{ id: 1, span: 5 },
				{ id: 2, span: 3 },
				{ id: 4, span: 2 },
			],
		},
		spanBoolean: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE (((employees.ending - employees.starting) + $1) >= $2) = $3 ORDER BY employees.id ASC',
				[1, 3, true],
			],
			sqlite: [
				`SELECT "employees"."id" FROM "main"."employees" WHERE ("dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $1) >= $2) = $3 ORDER BY "employees"."id" ASC NULLS LAST`,
				[1n, 3n, 1n],
			],
			rows: [{ id: 1 }, { id: 2 }],
		},
		directInt: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE (employees.units >= $1) = $2',
				[3, true],
			],
			sqlite: [
				'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."units" >= $1 AND $2',
				[3n, 1n],
			],
			rows: [{ id: 1 }],
		},
		wrappedComparisonValue: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE ((employees.units >= $1) = $2) = $3 ORDER BY employees.id ASC',
				[3, true, false],
			],
			sqlite: [
				'SELECT "employees"."id" FROM "main"."employees" WHERE (("employees"."units" >= $1) = $2) = $3 ORDER BY "employees"."id" ASC NULLS LAST',
				[3n, 1n, 0n],
			],
			rows: [{ id: 2 }, { id: 3 }, { id: 4 }],
		},
		literalComparison: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE 10 > $1 AND employees.id = $2',
				[2, 1],
			],
			sqlite: [
				'SELECT "employees"."id" FROM "main"."employees" WHERE 10 > $1 AND "employees"."id" = $2',
				[2n, 1n],
			],
			rows: [{ id: 1 }],
		},
		qualifiedJoin: {
			pg: [
				'SELECT employees.id AS id, peer.units + 1 AS increment FROM pg_temp.employees JOIN pg_temp.employees AS peer ON peer.id = employees.ending ORDER BY id ASC',
				[],
			],
			sqlite: [
				`SELECT "employees"."id" AS "id", "dbsp_int32_result"("peer"."units" + 1) AS "increment" FROM "main"."employees" JOIN "main"."employees" AS "peer" ON "peer"."id" = "employees"."ending" ORDER BY "employees"."id" ASC NULLS LAST`,
				[],
			],
			rows: [
				{ id: 2, increment: -2 },
				{ id: 3, increment: 3 },
				{ id: 4, increment: -1 },
			],
		},
		groupedWhereRight: {
			pg: [
				'SELECT employees.team, count(*) AS n FROM pg_temp.employees WHERE employees.units < ((employees.ending - employees.starting) + $1) GROUP BY employees.team ORDER BY employees.team ASC',
				[1],
			],
			sqlite: [
				`SELECT "employees"."team", "count"(*) AS "n" FROM "main"."employees" WHERE "employees"."units" < "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $1) GROUP BY "employees"."team" ORDER BY "employees"."team" ASC NULLS LAST`,
				[1n],
			],
			rows: [{ team: 'A', n: 2n }],
		},
		spanHaving: {
			pg: [
				'SELECT employees.starting, employees.ending, count(*) AS n FROM pg_temp.employees GROUP BY employees.starting, employees.ending HAVING ((employees.ending - employees.starting) + $1) >= $2 ORDER BY employees.starting ASC',
				[1, 3],
			],
			sqlite: [
				`SELECT "employees"."starting", "employees"."ending", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."starting", "employees"."ending" HAVING "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $1) >= $2 ORDER BY "employees"."starting" ASC NULLS LAST`,
				[1n, 3n],
			],
			rows: [
				{ starting: 0, ending: 2, n: 1n },
				{ starting: 1, ending: 5, n: 1n },
			],
		},
		computedHavingAgainstAggregate: {
			pg: [
				'SELECT employees.starting, min(employees.ending) AS lo FROM pg_temp.employees GROUP BY employees.starting HAVING min(employees.ending) < (employees.starting + 3) ORDER BY employees.starting ASC',
				[],
			],
			sqlite: [
				`SELECT "employees"."starting", "min"("employees"."ending") AS "lo" FROM "main"."employees" GROUP BY "employees"."starting" HAVING "min"("employees"."ending") < "dbsp_int32_result"("employees"."starting" + 3) ORDER BY "employees"."starting" ASC NULLS LAST`,
				[],
			],
			rows: [
				{ starting: 0, lo: 2 },
				{ starting: 2, lo: 3 },
			],
		},
		computedHavingAgainstCount: {
			pg: [
				'SELECT employees.units, count(*) AS n FROM pg_temp.employees GROUP BY employees.units HAVING count(*) < (employees.units + 1) ORDER BY employees.units ASC',
				[],
			],
			sqlite: [
				`SELECT "employees"."units", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."units" HAVING "count"(*) < "dbsp_int32_result"("employees"."units" + 1) ORDER BY "employees"."units" ASC NULLS LAST`,
				[],
			],
			rows: [
				{ units: 2, n: 1n },
				{ units: 3, n: 1n },
			],
		},
		remainder: {
			pg: [
				'SELECT employees.id, mod(units, 2) AS remainder, mod(units, -2) AS "negativeDivisor" FROM pg_temp.employees ORDER BY employees.id ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."id", "employees"."units" % 2 AS "remainder", "employees"."units" % -2 AS "negativeDivisor" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
				[],
			],
			rows: [
				{ id: 1, remainder: 1, negativeDivisor: 1 },
				{ id: 2, remainder: -1, negativeDivisor: -1 },
				{ id: 3, remainder: 0, negativeDivisor: 0 },
				{ id: 4, remainder: 0, negativeDivisor: 0 },
			],
		},
		remainderWhere: {
			pg: [
				'SELECT employees.id FROM pg_temp.employees WHERE mod(employees.units, 2) = 0 ORDER BY employees.id ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."id" FROM "main"."employees" WHERE ("employees"."units" % 2) = 0 ORDER BY "employees"."id" ASC NULLS LAST',
				[],
			],
			rows: [{ id: 3 }, { id: 4 }],
		},
		countGroup: {
			pg: [
				'SELECT employees.team, CAST(count(*) AS int) AS n, CAST(count(1) AS int) AS "nOne" FROM pg_temp.employees GROUP BY employees.team ORDER BY employees.team ASC',
				[],
			],
			sqlite: [
				'SELECT "employees"."team", CAST("count"(*) AS int) AS "n", CAST("count"(1) AS int) AS "nOne" FROM "main"."employees" GROUP BY "employees"."team" ORDER BY "employees"."team" ASC NULLS LAST',
				[],
			],
			rows: [
				{ team: 'A', n: 2, nOne: 2 },
				{ team: 'B', n: 2, nOne: 2 },
			],
		},
		countImplicit: {
			pg: [
				'SELECT CAST(count(*) AS INT), CAST(count(1) AS int) AS "nOne" FROM pg_temp.employees',
				[],
			],
			sqlite: [
				'SELECT CAST("count"(*) AS INT), CAST("count"(1) AS int) AS "nOne" FROM "main"."employees"',
				[],
			],
			rows: [{ count: 4, nOne: 4 }],
		},
		implicitLabels: {
			pg: [
				"SELECT CASE WHEN employees.team = $1 THEN E'Ada''s \\\\ team' WHEN employees.units > $2 THEN 'positive' END, (ending - starting) + $3, mod(units, 2) FROM pg_temp.employees ORDER BY employees.id ASC LIMIT 1",
				['A', 0, 1],
			],
			sqlite: [
				`SELECT CASE WHEN "employees"."team" = $1 THEN 'Ada''s \\ team' WHEN "employees"."units" > $2 THEN 'positive' END, "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $3), "employees"."units" % 2 FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST LIMIT 1`,
				['A', 0n, 1n],
			],
			rows: [{ case: "Ada's \\ team", '?column?': 5, mod: 1 }],
		},
	};
	const directPlan = database
		.prepare(`EXPLAIN QUERY PLAN ${sqliteCases.directInt.dump().sql}`)
		.all({ $1: 3n, $2: 1n })
		.map(({ detail }) => detail);
	expect(directPlan).toStrictEqual([
		'SEARCH main.employees USING COVERING INDEX employees_units_ix (units>?)',
	]);
	database.exec(
		'CREATE INDEX employees_units_plus_one_ix ON employees (units + 1)',
	);
	const unguardedPlan = database
		.prepare('EXPLAIN QUERY PLAN SELECT id FROM employees WHERE units + 1 = 4')
		.all();
	expect(unguardedPlan.map(({ detail }) => detail)).toStrictEqual([
		'SEARCH employees USING INDEX employees_units_plus_one_ix (<expr>=?)',
	]);
	const indexed = sqlite.select('employees').columns(['id']);
	const checked = indexed.where(
		op('+', exprRef('units'), literal(1)).eq(param(4)),
	);
	const plain = indexed.where(eq('units', 3));
	for (const [query, sql, params, planDetail] of [
		[
			checked,
			`SELECT "employees"."id" FROM "main"."employees" WHERE "dbsp_int32_result"("employees"."units" + 1) = $1`,
			[4n],
			'SCAN main.employees USING COVERING INDEX employees_units_ix',
		],
		[
			plain,
			'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."units" = $1',
			[3n],
			'SEARCH main.employees USING COVERING INDEX employees_units_ix (units=?)',
		],
	] as const) {
		const dump = query.dump();
		expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
		const plan = database
			.prepare(`EXPLAIN QUERY PLAN ${dump.sql}`)
			.all({ $1: params[0] });
		expect(plan.map(({ detail }) => detail)).toStrictEqual([planDetail]);
		expect(await query.all()).toStrictEqual([{ id: 1 }]);
	}
	for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
		for (const [engine, query] of [
			['pg', pgCases[key]],
			['sqlite', sqliteCases[key]],
		] as const) {
			const { sql, params } = query.dump();
			expect([sql, params], `${key} ${engine}`).toStrictEqual(
				expected[key][engine],
			);
			expect(await query.all(), `${key} ${engine}`).toStrictEqual(
				expected[key].rows,
			);
		}
	}
	const bounds =
		"INSERT INTO employees VALUES (5,'C',0,2147483647,2147483647), (7,'D',0,-2147483648,-2147483648)";
	await client.query(bounds);
	database.exec(bounds);
	for (const orm of [postgres, sqlite]) {
		const projected = orm
			.select('employees')
			.columns(['id', op('+', exprRef('units'), literal(0)).as('checked')])
			.where(inArray('id', [5, 7]))
			.orderBy('id');
		const dump = projected.dump();
		expect([dump.sql, dump.params]).toStrictEqual(
			orm === postgres
				? [
						'SELECT employees.id, units + 0 AS checked FROM pg_temp.employees WHERE employees.id = ANY ($1) ORDER BY employees.id ASC',
						[[5, 7]],
					]
				: [
						`SELECT "employees"."id", "dbsp_int32_result"("employees"."units" + 0) AS "checked" FROM "main"."employees" WHERE "employees"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) ORDER BY "employees"."id" ASC NULLS LAST`,
						['["5","7"]'],
					],
		);
		expect(await projected.all()).toStrictEqual([
			{ id: 5, checked: 2147483647 },
			{ id: 7, checked: -2147483648 },
		]);
	}
	const oneMore = op('+', exprRef('units'), 1);
	const boundary = (orm: typeof sqlite) => {
		const read = orm.select('employees');
		return {
			filter: read.columns(['id']).where(oneMore.gt(2147483647)).orderBy('id'),
			sort: read
				.columns(['id'])
				.where(eq('team', 'C'))
				.orderBy(oneMore, 'desc')
				.limit(1),
			intermediate: read
				.columns([op('-', oneMore, 1).as('units')])
				.where(eq('id', 5)),
			having: read
				.columns(['units', count().as('n')])
				.groupBy(['units'])
				.having(oneMore.gt(2147483647)),
			output: read.columns([oneMore.as('units')]).where(eq('id', 5)),
			underflow: read
				.columns([op('-', exprRef('units'), 1).as('units')])
				.where(eq('id', 7)),
		};
	};
	const pgBoundary = boundary(postgres);
	for (const [query, sql, params] of [
		[
			pgBoundary.filter,
			'SELECT employees.id FROM pg_temp.employees WHERE (employees.units + 1) > $1 ORDER BY employees.id ASC',
			[2147483647],
		],
		[
			pgBoundary.sort,
			'SELECT employees.id FROM pg_temp.employees WHERE employees.team = $1 ORDER BY units + 1 DESC LIMIT 1',
			['C'],
		],
		[
			pgBoundary.intermediate,
			'SELECT (units + 1) - 1 AS units FROM pg_temp.employees WHERE employees.id = $1',
			[5],
		],
		[
			pgBoundary.having,
			'SELECT employees.units, count(*) AS n FROM pg_temp.employees GROUP BY employees.units HAVING (employees.units + 1) > $1',
			[2147483647],
		],
		[
			pgBoundary.output,
			'SELECT units + 1 AS units FROM pg_temp.employees WHERE employees.id = $1',
			[5],
		],
		[
			pgBoundary.underflow,
			'SELECT units - 1 AS units FROM pg_temp.employees WHERE employees.id = $1',
			[7],
		],
	] as const) {
		expect([query.dump().sql, query.dump().params]).toStrictEqual([
			sql,
			params,
		]);
		await expect(query.all()).rejects.toMatchObject({ code: '22003' });
	}
	database.exec("INSERT INTO employees VALUES (6,'D',0.5,3.5,3)");
	await sqlite.transaction(async (tx) => {
		const reads = boundary(tx);
		for (const [query, sql, params] of [
			[
				reads.output,
				`SELECT "dbsp_int32_result"("employees"."units" + 1) AS "units" FROM "main"."employees" WHERE "employees"."id" = $1`,
				[5n],
			],
			[
				reads.underflow,
				`SELECT "dbsp_int32_result"("employees"."units" - 1) AS "units" FROM "main"."employees" WHERE "employees"."id" = $1`,
				[7n],
			],
		] as const) {
			expect([query.dump().sql, query.dump().params]).toStrictEqual([
				sql,
				params,
			]);
			await expect(query.all()).rejects.toThrow(/^integer out of range$/);
		}
		const real = tx
			.select('employees')
			.columns([span.as('span')])
			.where(eq('id', 6));
		expect([real.dump().sql, real.dump().params]).toStrictEqual([
			`SELECT "dbsp_int32_result"("dbsp_int32_result"("employees"."ending" - "employees"."starting") + $1) AS "span" FROM "main"."employees" WHERE "employees"."id" = $2`,
			[1n, 6n],
		]);
		await expect(real.all()).rejects.toThrow(/^integer out of range$/);
		for (const [query, sql, params] of [
			[
				reads.filter,
				`SELECT "employees"."id" FROM "main"."employees" WHERE "dbsp_int32_result"("employees"."units" + 1) > $1 ORDER BY "employees"."id" ASC NULLS LAST`,
				[2147483647n],
			],
			[
				reads.sort,
				`SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."team" = $1 ORDER BY "dbsp_int32_result"("employees"."units" + 1) DESC NULLS FIRST LIMIT 1`,
				['C'],
			],
			[
				reads.intermediate,
				`SELECT "dbsp_int32_result"("dbsp_int32_result"("employees"."units" + 1) - 1) AS "units" FROM "main"."employees" WHERE "employees"."id" = $1`,
				[5n],
			],
			[
				reads.having,
				`SELECT "employees"."units", "count"(*) AS "n" FROM "main"."employees" GROUP BY "employees"."units" HAVING "dbsp_int32_result"("employees"."units" + 1) > $1`,
				[2147483647n],
			],
		] as const) {
			expect([query.dump().sql, query.dump().params]).toStrictEqual([
				sql,
				params,
			]);
			await expect(query.all()).rejects.toThrow(/^integer out of range$/);
		}
	});
});

it('matches computed update and delete filters and rolls back an overflowing update', async () => {
	const definition = schema(
		{
			employees: {
				id: { type: 'integer', primaryKey: true },
				label: { type: 'text', nullable: true },
				units: { type: 'integer', nullable: true },
				details: { type: 'jsonb', nullable: true },
			},
			teams: { id: { type: 'integer', primaryKey: true }, label: 'text' },
		},
		undefined,
		{
			defaultFilters: {
				employees: fn('lower', exprRef('label')).eq(param('ops')),
			},
		},
	);
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const setup = `CREATE TEMP TABLE employees(id INTEGER PRIMARY KEY, label TEXT COLLATE "C", units INTEGER, details JSONB);
		CREATE TEMP TABLE teams(id INTEGER PRIMARY KEY, label TEXT);
		INSERT INTO employees VALUES (1,'Ada',2,'{"team":"OPS"}'), (2,'BO',4,'{"team":"SALES"}'),
			(3,NULL,2147483647,NULL), (4,'aDA',-1,'{"team":"OPS"}'), (5,'aDa',NULL,'{"team":"OPS"}');
		INSERT INTO teams VALUES (1,'First'), (3,'Third'), (4,'Fourth'), (5,'Fifth');`;
	await client.query(setup);
	database.exec(
		setup
			.replaceAll('TEMP ', '')
			.replace('COLLATE "C"', 'COLLATE BINARY')
			.replace('details JSONB', 'details jsonb_text'),
	);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	for (const filteredOrm of [postgres, sqlite]) {
		const orm = filteredOrm.withoutDefaultFilters();
		const postgresMode = filteredOrm === postgres;
		const expectDump = (
			dump: { sql: string; params: readonly unknown[] },
			sql: string,
			params: readonly unknown[],
		) => expect([dump.sql, dump.params]).toStrictEqual([sql, params]);
		const relation = postgresMode ? 'pg_temp.employees' : '"main"."employees"';
		const id = postgresMode ? 'employees.id' : '"employees"."id"';
		const label = postgresMode ? 'employees.label' : '"employees"."label"';
		const target = postgresMode ? 'label' : '"label"';
		const lower = postgresMode ? 'lower' : '"lower"';
		const returning = postgresMode
			? 'employees.id AS id, employees.label AS label'
			: '"employees"."id" AS "id", "employees"."label" AS "label"';
		const read = orm.select('employees');
		const matches = fn('lower', exprRef('label')).eq(param('ada'));
		expect(
			await read.columns(['id']).where(matches).orderBy('id').all(),
		).toStrictEqual([{ id: 1 }, { id: 4 }, { id: 5 }]);
		const update = orm
			.update('employees')
			.set({ label: 'Selected' })
			.where(matches)
			.returning(['id', 'label']);
		expectDump(
			update.dump(),
			`UPDATE ${relation} SET ${target} = $1 WHERE ${lower}(${label}) = $2 RETURNING ${returning}`,
			['Selected', 'ada'],
		);
		expect((await update.execute()).sort((a, b) => a.id - b.id)).toStrictEqual([
			{ id: 1, label: 'Selected' },
			{ id: 4, label: 'Selected' },
			{ id: 5, label: 'Selected' },
		]);
		const nonselected = not(
			fn('lower', exprRef('label')).eq(param('selected')),
		);
		expect(
			await read.columns(['id']).where(nonselected).orderBy('id').all(),
		).toStrictEqual([{ id: 2 }]);
		const remove = orm
			.delete('employees')
			.where(nonselected)
			.returning(['id', 'label']);
		expectDump(
			remove.dump(),
			`DELETE FROM ${relation} WHERE NOT (${lower}(${label}) = $1) RETURNING ${returning}`,
			['selected'],
		);
		expect(await remove.execute()).toStrictEqual([{ id: 2, label: 'BO' }]);
		const extract = orm
			.update('employees')
			.set({ label: 'Ops' })
			.where(
				fn('lower', op('->>', exprRef('details'), literal('team'))).eq(
					param('ops'),
				),
			)
			.returning(['id', 'label']);
		const extracted = postgresMode
			? "employees.details ->> 'team'"
			: `"dbsp_jsonb_text"("employees"."details", 'team')`;
		expectDump(
			extract.dump(),
			`UPDATE ${relation} SET ${target} = $1 WHERE ${lower}(${extracted}) = $2 RETURNING ${returning}`,
			['Ops', 'ops'],
		);
		expect((await extract.execute()).sort((a, b) => a.id - b.id)).toStrictEqual(
			[
				{ id: 1, label: 'Ops' },
				{ id: 4, label: 'Ops' },
				{ id: 5, label: 'Ops' },
			],
		);
		const boundExtract = orm
			.update('employees')
			.set({ label: 'Ops' })
			.where(
				fn('lower', op('->>', exprRef('details'), param('team'))).eq(
					param('ops'),
				),
			)
			.returning(['id', 'label']);
		expectDump(
			boundExtract.dump(),
			postgresMode
				? 'UPDATE pg_temp.employees SET label = $1 WHERE lower(employees.details ->> $2) = $3 RETURNING employees.id AS id, employees.label AS label'
				: 'UPDATE "main"."employees" SET "label" = $1 WHERE "lower"("dbsp_jsonb_text"("employees"."details", $2)) = $3 RETURNING "employees"."id" AS "id", "employees"."label" AS "label"',
			['Ops', 'team', 'ops'],
		);
		expect(
			(await boundExtract.execute()).sort((a, b) => a.id - b.id),
		).toStrictEqual([
			{ id: 1, label: 'Ops' },
			{ id: 4, label: 'Ops' },
			{ id: 5, label: 'Ops' },
		]);
		const sameEmployee = filteredOrm
			.select('employees')
			.where(eq('id', outerRef('id')));
		const correlated = filteredOrm
			.update('teams')
			.set({ label: 'Nested' })
			.where(lt('id', op('+', literal(3), literal(1))))
			.where(existsSubquery(sameEmployee))
			.returning(['id', 'label']);
		expectDump(
			correlated.dump(),
			postgresMode
				? 'UPDATE pg_temp.teams SET label = $1 WHERE teams.id < (3 + 1) AND EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq.id = teams.id AND lower(employees_sq.label) = $2) RETURNING teams.id AS id, teams.label AS label'
				: 'UPDATE "main"."teams" SET "label" = $1 WHERE "teams"."id" < "dbsp_int32_result"(3 + 1) AND EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."id" = "teams"."id" AND "lower"("employees_sq"."label") = $2) RETURNING "teams"."id" AS "id", "teams"."label" AS "label"',
			['Nested', 'ops'],
		);
		expect(await correlated.execute()).toStrictEqual([
			{ id: 1, label: 'Nested' },
		]);
		expect(
			await orm.select('teams').columns(['id', 'label']).orderBy('id').all(),
		).toStrictEqual([
			{ id: 1, label: 'Nested' },
			{ id: 3, label: 'Third' },
			{ id: 4, label: 'Fourth' },
			{ id: 5, label: 'Fifth' },
		]);
		const nested = orm
			.update('employees')
			.set({ label: 'Nested' })
			.where(eq('id', 1))
			.where(
				existsSubquery(
					subquery('employees').where(
						fn('lower', exprRef('label')).eq(param('ops')),
					),
				),
			)
			.returning(['id', 'label']);
		const alias = postgresMode ? 'employees_sq' : '"employees_sq"';
		expectDump(
			nested.dump(),
			`UPDATE ${relation} SET ${target} = $1 WHERE ${id} = $2 AND EXISTS (SELECT 1 FROM ${relation} AS ${alias} WHERE ${lower}(${alias}.${target}) = $3) RETURNING ${returning}`,
			['Nested', postgresMode ? 1 : 1n, 'ops'],
		);
		expect(await nested.execute()).toStrictEqual([{ id: 1, label: 'Nested' }]);
		const correlatedMember = orm
			.update('teams')
			.set({ label: 'Membership' })
			.where(
				inSubquery(
					'id',
					subquery('employees')
						.select('id')
						.where(eq('id', outerRef('id')))
						.where(fn('lower', exprRef('label')).eq(param('nested')))
						.where(op('-', exprRef('units'), literal(1)).gt(param(0))),
				),
			)
			.returning(['id', 'label']);
		expectDump(
			correlatedMember.dump(),
			postgresMode
				? 'UPDATE pg_temp.teams SET label = $1 WHERE teams.id = ANY (SELECT employees_subq_0.id FROM pg_temp.employees AS employees_subq_0 WHERE employees_subq_0.id = teams.id AND lower(employees_subq_0.label) = $2 AND (employees_subq_0.units - 1) > $3) RETURNING teams.id AS id, teams.label AS label'
				: 'UPDATE "main"."teams" SET "label" = $1 WHERE "teams"."id" IN (SELECT "employees_subq_0"."id" FROM "main"."employees" AS "employees_subq_0" WHERE "employees_subq_0"."id" = "teams"."id" AND "lower"("employees_subq_0"."label") = $2 AND "dbsp_int32_result"("employees_subq_0"."units" - 1) > $3) RETURNING "teams"."id" AS "id", "teams"."label" AS "label"',
			['Membership', 'nested', postgresMode ? 0 : 0n],
		);
		expect(await correlatedMember.execute()).toStrictEqual([
			{ id: 1, label: 'Membership' },
		]);
		expect(
			await orm.select('teams').columns(['id', 'label']).orderBy('id').all(),
		).toStrictEqual([
			{ id: 1, label: 'Membership' },
			{ id: 3, label: 'Third' },
			{ id: 4, label: 'Fourth' },
			{ id: 5, label: 'Fifth' },
		]);
		const nullDistinct = orm
			.update('employees')
			.set({ label: null })
			.where(inArray('id', [1, 3]))
			.where(isDistinctFrom(fn('lower', exprRef('label')), param('nested')))
			.returning(['id', 'label']);
		expectDump(
			nullDistinct.dump(),
			postgresMode
				? 'UPDATE pg_temp.employees SET label = NULL WHERE employees.id = ANY ($1) AND lower(employees.label) IS DISTINCT FROM $2 RETURNING employees.id AS id, employees.label AS label'
				: 'UPDATE "main"."employees" SET "label" = NULL WHERE "employees"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) AND "lower"("employees"."label") IS DISTINCT FROM $2 RETURNING "employees"."id" AS "id", "employees"."label" AS "label"',
			postgresMode ? [[1, 3], 'nested'] : ['["1","3"]', 'nested'],
		);
		expect(await nullDistinct.execute()).toStrictEqual([
			{ id: 3, label: null },
		]);
		const nullableUnits = subquery('employees')
			.select('units')
			.where(fn('lower', exprRef('label')).eq(param('ops')));
		const outsideUnits = not(inSubquery('id', nullableUnits));
		const checkedDelete = orm
			.delete('employees')
			.where(outsideUnits)
			.returning(['id']);
		const membershipAlias = postgresMode
			? 'employees_subq_0'
			: '"employees_subq_0"';
		const unitsName = postgresMode ? 'units' : '"units"';
		const member = `SELECT ${membershipAlias}.${unitsName} FROM ${relation} AS ${membershipAlias} WHERE ${lower}(${membershipAlias}.${target}) = $1`;
		const membership = postgresMode
			? `${id} = ANY (${member})`
			: `${id} IN (${member})`;
		const returnId = postgresMode
			? 'employees.id AS id'
			: '"employees"."id" AS "id"';
		expectDump(
			checkedDelete.dump(),
			`DELETE FROM ${relation} WHERE NOT (${membership}) RETURNING ${returnId}`,
			['ops'],
		);
		expect(await read.columns(['id']).where(outsideUnits).all()).toStrictEqual(
			[],
		);
		expect(await checkedDelete.execute()).toStrictEqual([]);
		const stored = [
			{ id: 1, label: 'Nested' },
			{ id: 3, label: null },
			{ id: 4, label: 'Ops' },
			{ id: 5, label: 'Ops' },
		];
		const readStored = () => read.columns(['id', 'label']).orderBy('id').all();
		const expectOverflow = async (result: Promise<unknown>) => {
			if (postgresMode)
				await expect(result).rejects.toMatchObject({ code: '22003' });
			else await expect(result).rejects.toThrow(/^integer out of range$/);
			expect(await readStored()).toStrictEqual(stored);
		};
		const increment = op('+', exprRef('units'), literal(1));
		const overflow = orm
			.update('employees')
			.set({ label: 'Overflow' })
			.where(increment.gt(param(0)))
			.returning(['id']);
		const incrementSql = postgresMode
			? '(employees.units + 1)'
			: `"dbsp_int32_result"("employees"."units" + 1)`;
		expectDump(
			overflow.dump(),
			`UPDATE ${relation} SET ${target} = $1 WHERE ${incrementSql} > $2 RETURNING ${returnId}`,
			['Overflow', postgresMode ? 0 : 0n],
		);
		await expectOverflow(overflow.execute());
		const coalesced = op(
			'+',
			fn('coalesce', exprRef('units'), literal(0)),
			literal(1),
		);
		const coalescedUpdate = orm
			.update('employees')
			.set({ label: 'Overflow' })
			.where(coalesced.gt(param(0)))
			.returning(['id']);
		await expectOverflow(coalescedUpdate.execute());
		const units = exprRef('units');
		const checkedBranch = op(
			'+',
			caseWhen(eq('id', 3), units).else(literal(null)),
			literal(1),
		);
		const rightValue = op('+', literal(1), units);
		const unitsSql = postgresMode ? 'employees.units' : '"employees"."units"';
		const guarded = (expression: string) =>
			postgresMode ? `(${expression})` : `"dbsp_int32_result"(${expression})`;
		const threshold = postgresMode ? 1 : 1n;
		const noReturning = orm
			.update('employees')
			.set({ label: 'Overflow' })
			.where(rightValue.gt(param(1)));
		expectDump(
			noReturning.dump(),
			`UPDATE ${relation} SET ${target} = $1 WHERE ${guarded(`1 + ${unitsSql}`)} > $2`,
			['Overflow', threshold],
		);
		await expectOverflow(noReturning.affectedRows());
		const branchDelete = orm
			.delete('employees')
			.where(checkedBranch.gt(param(1)));
		expectDump(
			branchDelete.dump(),
			`DELETE FROM ${relation} WHERE ${guarded(`CASE WHEN ${id} = $1 THEN ${unitsSql} ELSE NULL END + 1`)} > $2`,
			[postgresMode ? 3 : 3n, threshold],
		);
		await expectOverflow(branchDelete.affectedRows());
		const nestedIncrement = op('+', exprRef('units'), literal(1));
		const nestedOverflow = orm
			.update('employees')
			.set({ label: 'Overflow' })
			.where(
				existsSubquery(
					subquery('employees')
						.where(eq('id', outerRef('id')))
						.where(op('-', nestedIncrement, literal(1)).gt(param(1))),
				),
			)
			.returning(['id']);
		expectDump(
			nestedOverflow.dump(),
			postgresMode
				? 'UPDATE pg_temp.employees SET label = $1 WHERE EXISTS (SELECT 1 FROM pg_temp.employees AS employees_sq WHERE employees_sq.id = employees.id AND ((employees_sq.units + 1) - 1) > $2) RETURNING employees.id AS id'
				: 'UPDATE "main"."employees" SET "label" = $1 WHERE EXISTS (SELECT 1 FROM "main"."employees" AS "employees_sq" WHERE "employees_sq"."id" = "employees"."id" AND "dbsp_int32_result"("dbsp_int32_result"("employees_sq"."units" + 1) - 1) > $2) RETURNING "employees"."id" AS "id"',
			['Overflow', threshold],
		);
		await expectOverflow(nestedOverflow.execute());
		for (const [aggregate, name] of [
			[min('units'), 'min'],
			[max('units'), 'max'],
		] as const) {
			const sqlName = postgresMode ? name : `"${name}"`;
			const countSql = postgresMode ? 'count(*) AS n' : '"count"(*) AS "n"';
			const grouped = read
				.columns(['id', count().as('n')])
				.groupBy(['id'])
				.having(op('+', aggregate, literal(1)).gt(param(1)));
			expectDump(
				grouped.dump(),
				`SELECT ${id}, ${countSql} FROM ${relation} GROUP BY ${id} HAVING ${guarded(`${sqlName}(${unitsSql}) + 1`)} > $1`,
				[threshold],
			);
			await expectOverflow(grouped.all());
		}
		expect(
			await read
				.where(eq('id', 5))
				.columns([
					increment.as('next'),
					op('-', increment, literal(1)).as('same'),
				])
				.all(),
		).toStrictEqual([{ next: null, same: null }]);
		expect(await readStored()).toStrictEqual(stored);
		await orm
			.update('employees')
			.set({ units: 4 })
			.where(eq('id', 5))
			.execute();
		expect(
			(await checkedDelete.execute()).sort((a, b) => a.id - b.id),
		).toStrictEqual([{ id: 1 }, { id: 3 }, { id: 5 }]);
		expect(await readStored()).toStrictEqual([{ id: 4, label: 'Ops' }]);
	}
});

it('calculates with every numeric type and chooses between typed values on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	await client.query("SET TIME ZONE 'UTC'");
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema({
		sales: {
			id: { type: 'integer', primaryKey: true },
			team: { type: 'text', nullable: true },
			small: { type: 'integer', dbType: 'smallint', nullable: true },
			units: { type: 'integer', nullable: true },
			wide: { type: 'bigint', nullable: true },
			price: { type: 'decimal', dbType: 'numeric(10,2)', nullable: true },
			rate: { type: 'decimal', nullable: true },
			weight: {
				type: 'number',
				dbType: 'double precision',
				nullable: true,
			},
			day: { type: 'date', nullable: true },
			opens: { type: 'time', nullable: true },
			civil: { type: 'timestamp', dbType: 'timestamp', nullable: true },
			instant: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
			token: { type: 'uuid', nullable: true },
		},
		bounds: {
			id: { type: 'integer', primaryKey: true },
			amount: 'decimal',
			weight: { type: 'number', dbType: 'double precision' },
		},
	});
	for (const statement of generatePgDDL(
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'pg_temp',
			model: definition.model,
		}),
	))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const empty = {
		team: null,
		small: null,
		units: null,
		wide: null,
		price: null,
		rate: null,
		weight: null,
		day: null,
		opens: null,
		civil: null,
		instant: null,
		token: null,
	};
	const token = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
	const otherToken = 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22';
	const rows = [
		{
			id: 1,
			team: 'sales',
			small: 2,
			units: 7,
			wide: 9007199254740993n,
			price: '10.50',
			rate: '0.25',
			weight: 1.5,
			day: '2024-01-31',
			opens: '09:30:00.000001',
			civil: '2024-01-31T09:30:00.123456',
			instant: '2024-01-31T09:30:00.123456Z',
			token,
		},
		{
			...empty,
			id: 2,
			small: -3,
			units: -7,
			wide: -5n,
			price: '-3.10',
			rate: '3',
			weight: -0.1,
		},
		{ ...empty, id: 3 },
		{
			...empty,
			id: 4,
			small: 32767,
			units: 2147483647,
			wide: 9223372036854775807n,
			price: '99999999.99',
			rate: '123456789012345678901234567890.123',
			weight: 1e300,
		},
	];
	// A numeric of 131,072 digits, the most it can have, whose double has one more.
	const greatest = `9${'0'.repeat(131071)}`;
	for (const orm of [postgres, sqlite]) {
		await orm.insert('sales').values(rows).execute();
		await orm
			.insert('bounds')
			.values({ id: 1, amount: greatest, weight: 2 })
			.execute();
	}

	const chosen = (
		column: ReturnType<typeof exprRef>,
		fallback: ReturnType<typeof literal>,
	) => caseWhen(gt('units', 0), column).else(fallback);
	const when = (result: string, fallback: string, bound = '$1') =>
		`CASE WHEN "sales"."units" > ${bound} THEN ${result} ELSE ${fallback} END`;
	const leastSmall = op('-', op('*', exprRef('small'), param(-1)), param(1));
	const leastSmallSql = `"dbsp_integer_arithmetic"("dbsp_integer_arithmetic"("sales"."small", '*', $1, 16), '-', $2, 16)`;
	const leastWide = op('-', op('*', exprRef('wide'), literal(-1)), literal(1));
	const leastWideSql = `"dbsp_integer_arithmetic"("dbsp_integer_arithmetic"("sales"."wide", '*', -1, 64), '-', 1, 64)`;
	const values = [
		// Integers keep the wider type, truncate toward zero and check every result.
		[
			op('/', exprRef('units'), literal(2)),
			`"dbsp_integer_arithmetic"("sales"."units", '/', 2, 32)`,
			[3, -3, null, 1073741823],
		],
		[
			op('%', exprRef('units'), param(4)),
			`"dbsp_integer_arithmetic"("sales"."units", '%', $1, 32)`,
			[3, -3, null, 3],
			[4n],
		],
		[
			op('-', exprRef('units'), literal('5')),
			`"dbsp_int32_result"("sales"."units" - 5)`,
			[2, -12, null, 2147483642],
		],
		[
			fn('mod', exprRef('small'), param(2)),
			`"dbsp_integer_arithmetic"("sales"."small", '%', $1, 16)`,
			[0, -1, null, 1],
			[2n],
		],
		[
			op('*', exprRef('small'), literal(2)),
			`"dbsp_int32_result"("sales"."small" * 2)`,
			[4, -6, null, 65534],
		],
		[
			op('-', exprRef('wide'), exprRef('small')),
			`"dbsp_integer_arithmetic"("sales"."wide", '-', "sales"."small", 64)`,
			[9007199254740991n, -2n, null, 9223372036854743040n],
		],
		[
			op('/', exprRef('wide'), literal(3)),
			`"dbsp_integer_arithmetic"("sales"."wide", '/', 3, 64)`,
			[3002399751580331n, -1n, null, 3074457345618258602n],
		],
		[
			op('*', op('/', exprRef('wide'), literal(4)), literal(3)),
			`"dbsp_integer_arithmetic"("dbsp_integer_arithmetic"("sales"."wide", '/', 4, 64), '*', 3, 64)`,
			[6755399441055744n, -3n, null, 6917529027641081853n],
		],
		[
			op('+', op('-', exprRef('wide'), literal(2)), literal(2)),
			`"dbsp_integer_arithmetic"("dbsp_integer_arithmetic"("sales"."wide", '-', 2, 64), '+', 2, 64)`,
			[9007199254740993n, -5n, null, 9223372036854775807n],
		],
		// The least value of each width is a result like another.
		[leastSmall, leastSmallSql, [-3, 2, null, -32768], [-1n, 1n]],
		[
			op('-', op('*', exprRef('units'), literal(-1)), literal(1)),
			`"dbsp_int32_result"("dbsp_int32_result"("sales"."units" * -1) - 1)`,
			[-8, 6, null, -2147483648],
		],
		[
			leastWide,
			leastWideSql,
			[-9007199254740994n, 4n, null, -9223372036854775808n],
		],
		[
			op('%', leastSmall, param(-1)),
			`"dbsp_integer_arithmetic"(${leastSmallSql}, '%', $3, 16)`,
			[0, 0, null, 0],
			[-1n, 1n, -1n],
		],
		[
			op('%', leastWide, literal(-1)),
			`"dbsp_integer_arithmetic"(${leastWideSql}, '%', -1, 64)`,
			[0n, 0n, null, 0n],
		],
		[
			op('/', exprRef('units'), fn('nullif', exprRef('id'), exprRef('id'))),
			`"dbsp_integer_arithmetic"("sales"."units", '/', "nullif"("sales"."id", "sales"."id"), 32)`,
			[null, null, null, null],
		],
		// Decimals stay exact, and a quotient takes PostgreSQL's number of digits.
		[
			op('*', exprRef('price'), exprRef('units')),
			`"dbsp_decimal_arithmetic"("sales"."price", '*', CAST("sales"."units" AS text))`,
			['73.50', '21.70', null, '214748364678525163.53'],
		],
		[
			op('*', exprRef('price'), param('1.1')),
			`"dbsp_decimal_arithmetic"("sales"."price", '*', $1)`,
			['11.550', '-3.410', null, '109999999.989'],
			['1.1'],
		],
		[
			op('/', exprRef('price'), exprRef('rate')),
			`"dbsp_decimal_arithmetic"("sales"."price", '/', "sales"."rate")`,
			[
				'42.0000000000000000',
				'-1.03333333333333333333',
				null,
				'0.0000000000000000000008100000072090000656',
			],
		],
		[
			op('%', exprRef('price'), literal(3)),
			`"dbsp_decimal_arithmetic"("sales"."price", '%', CAST(3 AS text))`,
			['1.50', '-0.10', null, '0.99'],
		],
		[
			op('%', exprRef('price'), literal(0.4)),
			`"dbsp_decimal_arithmetic"("sales"."price", '%', '0.4')`,
			['0.10', '-0.30', null, '0.39'],
		],
		[
			op('%', exprRef('price'), literal(0.333)),
			`"dbsp_decimal_arithmetic"("sales"."price", '%', '0.333')`,
			['0.177', '-0.103', null, '0.090'],
		],
		[
			fn('mod', exprRef('price'), literal(3)),
			`"dbsp_decimal_arithmetic"("sales"."price", '%', CAST(3 AS text))`,
			['1.50', '-0.10', null, '0.99'],
		],
		[
			op('/', exprRef('id'), literal(0.6)),
			`"dbsp_decimal_arithmetic"(CAST("sales"."id" AS text), '/', '0.6')`,
			[
				'1.6666666666666667',
				'3.3333333333333333',
				'5.0000000000000000',
				'6.6666666666666667',
			],
		],
		[
			op('/', exprRef('id'), literal(-0.6)),
			`"dbsp_decimal_arithmetic"(CAST("sales"."id" AS text), '/', '-0.6')`,
			[
				'-1.6666666666666667',
				'-3.3333333333333333',
				'-5.0000000000000000',
				'-6.6666666666666667',
			],
		],
		// A double precision operand makes the result double precision.
		[
			op('/', exprRef('weight'), literal(3)),
			`"dbsp_float_arithmetic"("sales"."weight", '/', 3)`,
			[0.5, -0.03333333333333333, null, 3.3333333333333335e299],
		],
		[
			op('*', exprRef('weight'), exprRef('price')),
			`"dbsp_float_arithmetic"("sales"."weight", '*', "sales"."price")`,
			[15.75, 0.31000000000000005, null, 9.999999999e307],
		],
		[
			op('*', exprRef('weight'), literal(0)),
			`"dbsp_float_arithmetic"("sales"."weight", '*', 0)`,
			[0, -0, null, 0],
		],
		[
			op('*', exprRef('weight'), param(2)),
			`"dbsp_float_arithmetic"("sales"."weight", '*', $1)`,
			[3, -0.2, null, 2e300],
			[2],
		],
		[
			op('+', exprRef('weight'), literal(0.2)),
			`"dbsp_float_arithmetic"("sales"."weight", '+', '0.2')`,
			[1.7, 0.1, null, 1e300],
		],
		[
			op('-', exprRef('weight'), literal(0.2)),
			`"dbsp_float_arithmetic"("sales"."weight", '-', '0.2')`,
			[1.3, -0.30000000000000004, null, 1e300],
		],
		[
			op(
				'/',
				exprRef('weight'),
				fn('nullif', exprRef('weight'), exprRef('weight')),
			),
			`"dbsp_float_arithmetic"("sales"."weight", '/', "nullif"("sales"."weight", "sales"."weight"))`,
			[null, null, null, null],
		],
		// CASE, COALESCE and NULLIF take the common type of their values.
		[
			chosen(exprRef('wide'), exprRef('units')),
			when('"sales"."wide"', '"sales"."units"'),
			[9007199254740993n, -7n, null, 9223372036854775807n],
			[0n],
		],
		[
			chosen(exprRef('price'), exprRef('units')),
			when('"sales"."price"', 'CAST("sales"."units" AS text)'),
			['10.50', '-7', null, '99999999.99'],
			[0n],
		],
		[
			chosen(exprRef('weight'), exprRef('price')),
			when('"sales"."weight"', '"dbsp_float_value"("sales"."price")'),
			[1.5, -3.1, null, 1e300],
			[0n],
		],
		[
			chosen(exprRef('day'), param('2020-02-29')),
			when('"sales"."day"', '$2'),
			[
				new Date('2024-01-31'),
				new Date('2020-02-29'),
				new Date('2020-02-29'),
				null,
			],
			[0n, '2020-02-29'],
		],
		[
			chosen(exprRef('opens'), literal('18:00')),
			when('"sales"."opens"', `'18:00:00.000000'`),
			['09:30:00.000001', '18:00:00', '18:00:00', null],
			[0n],
		],
		[
			chosen(exprRef('civil'), literal(null)),
			when('"sales"."civil"', 'NULL'),
			[new Date('2024-01-31T09:30:00.123Z'), null, null, null],
			[0n],
		],
		[
			chosen(exprRef('instant'), param('2024-02-01T00:00:00+02:00')),
			when('"sales"."instant"', '$2'),
			[
				new Date('2024-01-31T09:30:00.123Z'),
				new Date('2024-01-31T22:00:00Z'),
				new Date('2024-01-31T22:00:00Z'),
				null,
			],
			[0n, '2024-01-31T22:00:00.000000Z'],
		],
		[
			chosen(exprRef('token'), param(otherToken)),
			when('"sales"."token"', '$2'),
			[token, otherToken, otherToken, null],
			[0n, otherToken],
		],
		[
			caseWhen(gt('units', 0), literal(null)).else(literal(null)),
			when('NULL', 'NULL'),
			[null, null, null, null],
			[0n],
		],
		[
			fn(
				'coalesce',
				fn('nullif', exprRef('small'), literal(2)),
				exprRef('wide'),
			),
			'COALESCE("nullif"("sales"."small", 2), "sales"."wide")',
			[9007199254740993n, -3n, null, 32767n],
		],
		[
			fn('coalesce', exprRef('token'), param(token.toUpperCase())),
			'COALESCE("sales"."token", $1)',
			[token, token, token, token],
			[token],
		],
		[
			fn('coalesce', exprRef('price'), literal(0)),
			'COALESCE("sales"."price", CAST(0 AS text))',
			['10.50', '-3.10', '0', '99999999.99'],
		],
		[
			fn('nullif', exprRef('price'), literal(10.5)),
			`"dbsp_decimal_nullif"("sales"."price", '10.5')`,
			[null, '-3.10', null, '99999999.99'],
		],
		[
			fn('nullif', exprRef('units'), literal(7.5)),
			`"dbsp_decimal_nullif"(CAST("sales"."units" AS text), '7.5')`,
			['7', '-7', null, '2147483647'],
		],
		[
			fn('nullif', exprRef('price'), literal(null)),
			`"dbsp_decimal_nullif"("sales"."price", NULL)`,
			['10.50', '-3.10', null, '99999999.99'],
		],
		[
			fn('nullif', exprRef('price'), exprRef('weight')),
			`"nullif"("dbsp_float_value"("sales"."price"), "sales"."weight")`,
			[10.5, -3.1, null, 99999999.99],
		],
		// Two spellings of one instant are equal, and a microsecond is a difference.
		[
			fn(
				'nullif',
				exprRef('instant'),
				param('2024-01-31T10:30:00.123456+01:00'),
			),
			'"nullif"("sales"."instant", $1)',
			[null, null, null, null],
			['2024-01-31T09:30:00.123456Z'],
		],
		[
			fn(
				'nullif',
				exprRef('instant'),
				param('2024-01-31T10:30:00.123457+01:00'),
			),
			'"nullif"("sales"."instant", $1)',
			[new Date('2024-01-31T09:30:00.123Z'), null, null, null],
			['2024-01-31T09:30:00.123457Z'],
		],
		[
			fn('nullif', exprRef('small'), exprRef('wide')),
			'"nullif"("sales"."small", "sales"."wide")',
			[2, -3, null, 32767],
		],
	] as const;
	for (const [expression, sql, expected, params = []] of values) {
		const query = (orm: typeof sqlite) =>
			orm
				.select('sales')
				.columns(['id', expression.as('value')])
				.orderBy('id');
		const dump = query(sqlite).dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`SELECT "sales"."id", ${sql} AS "value" FROM "main"."sales" ORDER BY "sales"."id" ASC NULLS LAST`,
			params,
		]);
		const result = expected.map((value, index) => ({ id: index + 1, value }));
		expect(await query(postgres).all(), sql).toStrictEqual(result);
		expect(await query(sqlite).all(), sql).toStrictEqual(result);
	}

	const total = op('*', exprRef('price'), exprRef('units'));
	const totalSql = `"dbsp_decimal_arithmetic"("sales"."price", '*', CAST("sales"."units" AS text))`;
	const exactPrice = op('*', exprRef('price'), literal(1));
	const exactPriceSql = `"dbsp_decimal_arithmetic"("sales"."price", '*', CAST(1 AS text))`;
	const filters = [
		[
			exactPrice.gt(param('-11.00')),
			`"dbsp_decimal_compare"(${exactPriceSql}, $1) > 0`,
			[1, 2, 4],
			['-11.00'],
		],
		[
			exactPrice.gt(param('-4.00')),
			`"dbsp_decimal_compare"(${exactPriceSql}, $1) > 0`,
			[1, 2, 4],
			['-4.00'],
		],
		[
			exactPrice.gt(param('10.49')),
			`"dbsp_decimal_compare"(${exactPriceSql}, $1) > 0`,
			[1, 4],
			['10.49'],
		],
		[
			total.gt(param('21.7')),
			`"dbsp_decimal_compare"(${totalSql}, $1) > 0`,
			[1, 4],
			['21.7'],
		],
		[
			gt('price', op('/', exprRef('units'), param(2))),
			`"dbsp_decimal_compare"("sales"."price", CAST("dbsp_integer_arithmetic"("sales"."units", '/', $1, 32) AS text)) > 0`,
			[1],
			[2n],
		],
		[
			op('*', exprRef('weight'), literal(2)).gte(param(3)),
			`"dbsp_float_arithmetic"("sales"."weight", '*', 2) >= $1`,
			[1, 4],
			[3],
		],
		[
			fn('coalesce', exprRef('day'), param('2022-01-01')).gt('2022-12-31'),
			'COALESCE("sales"."day", $1) > $2',
			[1],
			['2022-01-01', '2022-12-31'],
		],
		[
			op('/', exprRef('wide'), literal(5)).eq(-1),
			`"dbsp_integer_arithmetic"("sales"."wide", '/', 5, 64) = $1`,
			[2],
			[-1n],
		],
	] as const;
	for (const [condition, sql, expected, params] of filters) {
		const query = (orm: typeof sqlite) =>
			orm.select('sales').columns(['id']).where(condition).orderBy('id');
		const dump = query(sqlite).dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`SELECT "sales"."id" FROM "main"."sales" WHERE ${sql} ORDER BY "sales"."id" ASC NULLS LAST`,
			params,
		]);
		for (const orm of [postgres, sqlite])
			expect(await query(orm).all(), sql).toStrictEqual(
				expected.map((id) => ({ id })),
			);
	}

	for (const orm of [postgres, sqlite]) {
		const sales = orm.select('sales');
		// Text order would put 109999999.989 before 11.550.
		expect(
			await sales
				.columns(['id', op('*', exprRef('price'), literal(1.1)).as('value')])
				.orderBy('value', 'desc')
				.all(),
		).toStrictEqual([
			{ id: 3, value: null },
			{ id: 4, value: '109999999.989' },
			{ id: 1, value: '11.550' },
			{ id: 2, value: '-3.410' },
		]);
		expect(await sales.columns(['id']).orderBy(total).all()).toStrictEqual([
			{ id: 2 },
			{ id: 1 },
			{ id: 4 },
			{ id: 3 },
		]);
		// A decimal condition of CASE filters and sorts by value too.
		const cheap = caseWhen(lt('price', '9'), literal(1)).else(literal(0));
		expect(
			await sales.columns(['id']).where(cheap.eq(0)).orderBy('id').all(),
		).toStrictEqual([{ id: 1 }, { id: 3 }, { id: 4 }]);
		expect(
			await sales.columns(['id']).orderBy(cheap, 'desc').orderBy('id').all(),
		).toStrictEqual([{ id: 2 }, { id: 1 }, { id: 3 }, { id: 4 }]);
		expect(
			await sales
				.columns(['id'])
				.where(
					gt(
						'units',
						caseWhen(gt('price', '9'), literal(6)).else(literal(100)),
					),
				)
				.orderBy('id')
				.all(),
		).toStrictEqual([{ id: 1 }, { id: 4 }]);
		expect(
			await sales
				.columns(['id'])
				.where(
					existsSubquery(
						subquery('sales').where(
							and(
								eq('id', outerRef('id')),
								op('*', exprRef('price'), literal(2)).gt(param('9')),
							),
						),
					),
				)
				.orderBy('id')
				.all(),
		).toStrictEqual([{ id: 1 }, { id: 4 }]);
		// NULLIF takes away the divisor that would fail.
		expect(
			await sales
				.columns([
					'id',
					op(
						'/',
						exprRef('rate'),
						fn('nullif', op('-', exprRef('id'), literal(1)), literal(0)),
					).as('share', { js: 'number' }),
				])
				.where(lt('id', 4))
				.orderBy('id')
				.all(),
		).toStrictEqual([
			{ id: 1, share: null },
			{ id: 2, share: 3 },
			{ id: 3, share: null },
		]);
		expect(
			await orm
				.withCte('totals')
				.as(sales.columns(['id', total.as('total')]))
				.query((db) => db.select('totals').columns([sum('total').as('sum')]))
				.all(),
		).toStrictEqual([{ sum: '214748364678525258.73' }]);
		expect(
			await sales
				.columns([total.as('total')])
				.where(eq('id', 1))
				.unionAll(sales.columns(['rate']).where(eq('id', 2)))
				.orderBy('total')
				.all(),
		).toStrictEqual([{ total: '3' }, { total: '73.50' }]);
		// One row has a team, and three rows have none.
		for (const condition of [
			op('+', count(), literal(1)).gt(2),
			op('/', count(), literal(2.5)).gt(literal(0.5)),
		])
			expect(
				await sales
					.columns(['team', count().as('n')])
					.groupBy(['team'])
					.having(condition)
					.all(),
			).toStrictEqual([{ team: null, n: 3n }]);
		// As text, 10.50 is smaller than 9.
		expect(
			await sales
				.columns(['price'])
				.groupBy(['price'])
				.having(caseWhen(gt('price', '9'), literal(1)).else(literal(0)).eq(1))
				.orderBy('price')
				.all(),
		).toStrictEqual([{ price: '10.50' }, { price: '99999999.99' }]);
		expect(
			await sales
				.columns(['price'])
				.groupBy(['price'])
				.having(
					gt(count(), caseWhen(gt('price', '9'), literal(0)).else(literal(1))),
				)
				.orderBy('price')
				.all(),
		).toStrictEqual([{ price: '10.50' }, { price: '99999999.99' }]);
		// A CASE of NULLs is text for the read that uses it.
		expect(
			await orm
				.withCte('empty')
				.as(
					sales
						.columns([
							'id',
							caseWhen(gt('units', 0), literal(null))
								.else(literal(null))
								.as('value'),
						])
						.where(eq('id', 1)),
				)
				.query((db) =>
					db
						.select('empty')
						.columns([
							fn('upper', fn('coalesce', exprRef('value'), literal('none'))).as(
								'value',
							),
						]),
				)
				.all(),
		).toStrictEqual([{ value: 'NONE' }]);
		// As text, a quotient that starts with 3051 would come before 5.25.
		expect(
			await orm.nql`sales | where id != 3 | select id, price / small as part | bind parts
				parts | select id | order by part`.all(),
		).toStrictEqual([{ id: 2 }, { id: 1 }, { id: 4 }]);
		// Two decimals compare when their difference has one digit too many.
		const bounds = orm.select('bounds');
		const opposite = op('*', exprRef('amount'), literal(-1));
		expect(
			await bounds.columns(['id']).where(gt('amount', opposite)).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(
			await bounds
				.columns([fn('nullif', exprRef('amount'), opposite).as('value')])
				.all(),
		).toStrictEqual([{ value: greatest }]);
		await expect(
			bounds
				.columns([op('*', exprRef('amount'), literal(2)).as('value')])
				.all(),
		).rejects.toThrow(
			orm === postgres
				? 'value overflows numeric format'
				: 'numeric value out of range',
		);
		await expect(
			bounds
				.columns([op('*', exprRef('weight'), exprRef('amount')).as('value')])
				.all(),
		).rejects.toThrow('is out of range for type double precision');
		expect(
			await orm.nql`sales | where price > units / 2 | select id, units / 2 as half, price / 4 as part | order by id`.all(),
		).toStrictEqual([{ id: 1, half: 3, part: '2.6250000000000000' }]);

		for (const [failing, message] of [
			[
				op('/', exprRef('units'), op('-', exprRef('id'), 2)),
				'division by zero',
			],
			[op('%', exprRef('wide'), literal(0)), 'division by zero'],
			[op('/', exprRef('price'), literal(0)), 'division by zero'],
			[op('%', exprRef('price'), literal(0)), 'division by zero'],
			[op('/', exprRef('weight'), literal(0)), 'division by zero'],
			[op('*', exprRef('wide'), literal(2)), 'bigint out of range'],
			// The least smallint and the least bigint, divided by -1.
			[op('/', leastSmall, param(-1)), 'smallint out of range'],
			[op('/', leastWide, literal(-1)), 'bigint out of range'],
			// NULLIF keeps the type of its first value for the next calculation.
			[
				op('+', fn('nullif', exprRef('small'), exprRef('wide')), param(1)),
				'smallint out of range',
			],
			// A decimal that is not zero and has no double.
			[
				op('*', exprRef('weight'), op('*', exprRef('price'), param('1e-400'))),
				'is out of range for type double precision',
			],
			[op('+', exprRef('small'), exprRef('small')), 'smallint out of range'],
			[op('+', exprRef('wide'), literal(1)), 'bigint out of range'],
			[
				op('/', op('-', op('*', exprRef('units'), -1), 1), literal(-1)),
				'integer out of range',
			],
			[
				op('*', exprRef('weight'), exprRef('weight')),
				'value out of range: overflow',
			],
			[
				op('/', literal(1e-300), op('*', exprRef('weight'), literal(1))),
				'value out of range: underflow',
			],
			[
				op('*', op('*', exprRef('weight'), literal(1e-300)), literal(1e-300)),
				'value out of range: underflow',
			],
		] as const)
			await expect(
				sales.columns([failing.as('value')]).all(),
				message,
			).rejects.toThrow(message);

		// The first row is calculated before the second one fails.
		await expect(
			orm
				.update('sales')
				.set({
					units: op('/', literal(10), op('-', exprRef('id'), literal(2))),
				})
				.where(gt('id', 0))
				.execute(),
		).rejects.toThrow('division by zero');
		expect(
			await sales.columns(['id', 'units']).orderBy('id').all(),
		).toStrictEqual([
			{ id: 1, units: 7 },
			{ id: 2, units: -7 },
			{ id: 3, units: null },
			{ id: 4, units: 2147483647 },
		]);

		const updated = await orm
			.update('sales')
			.set({
				units: op('/', exprRef('units'), literal(2)),
				wide: op('%', exprRef('wide'), literal(10)),
				price: op('/', exprRef('price'), exprRef('small')),
				weight: op('*', exprRef('price'), literal(2)),
				day: caseWhen(gt('units', 10), param('2024-03-01')).else(
					exprRef('day'),
				),
				opens: fn('coalesce', exprRef('opens'), literal('18:00')),
				civil: fn('coalesce', exprRef('civil'), param('2020-02-29T12:00:00')),
				instant: fn(
					'coalesce',
					exprRef('instant'),
					param('2020-02-29T12:00:00+02:00'),
				),
				token: fn('coalesce', exprRef('token'), param(token)),
			})
			.where(total.gt(0))
			.returning(['id', 'units', 'wide', 'price', 'weight', 'day'])
			.execute();
		expect(updated.sort((a, b) => a.id - b.id)).toStrictEqual([
			{
				id: 1,
				units: 3,
				wide: 3n,
				price: '5.25',
				weight: 21,
				day: new Date('2024-01-31'),
			},
			{ id: 2, units: -3, wide: -5n, price: '1.03', weight: -6.2, day: null },
			{
				id: 4,
				units: 1073741823,
				wide: 7n,
				price: '3051.85',
				weight: 199999999.98,
				day: new Date('2024-03-01'),
			},
		]);
		const replaced = {
			opens: '18:00:00',
			civil: new Date('2020-02-29T12:00:00Z'),
			instant: new Date('2020-02-29T10:00:00Z'),
			token,
		};
		expect(
			await sales
				.columns(['id', 'day', 'opens', 'civil', 'instant', 'token'])
				.orderBy('id')
				.all(),
		).toStrictEqual([
			{
				id: 1,
				day: new Date('2024-01-31'),
				opens: '09:30:00.000001',
				civil: new Date('2024-01-31T09:30:00.123Z'),
				instant: new Date('2024-01-31T09:30:00.123Z'),
				token,
			},
			{ id: 2, day: null, ...replaced },
			{
				id: 3,
				day: null,
				opens: null,
				civil: null,
				instant: null,
				token: null,
			},
			{ id: 4, day: new Date('2024-03-01'), ...replaced },
		]);
		expect(
			await sales
				.columns(['id'])
				.where(
					and(
						eq('opens', '09:30:00.000001'),
						eq('civil', '2024-01-31T09:30:00.123456'),
						eq('instant', '2024-01-31T09:30:00.123456Z'),
					),
				)
				.all(),
		).toStrictEqual([{ id: 1 }]);
		// A bigint that fits is an integer, and NQL divides in an assignment.
		expect(
			await orm
				.update('sales')
				.set({ units: op('*', exprRef('wide'), literal(5)) })
				.where(eq('id', 1))
				.returning(['units'])
				.execute(),
		).toStrictEqual([{ units: 15 }]);
		expect(
			await orm.nql`update sales set price = price / small where id = 1 | select id, price`.all(),
		).toStrictEqual([{ id: 1, price: '2.63' }]);
	}
});

it('selects an expression without a table and pins a connection on both databases', async () => {
	// A pinned connection of its own needs the pool, and so a real schema.
	const pool = await getTestPool();
	const schemaName = 'sqlite_pinned';
	await pool.query(
		`DROP SCHEMA IF EXISTS ${schemaName} CASCADE; CREATE SCHEMA ${schemaName}`,
	);
	onTestFinished(async () => {
		await pool.query(`DROP SCHEMA ${schemaName} CASCADE`);
	});
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema(
		{
			books: {
				id: { type: 'integer', primaryKey: true },
				title: 'text',
				price: { type: 'decimal', dbType: 'numeric(10,2)' },
			},
		},
		{},
		{ defaultFilters: { books: neq('title', 'hidden') } },
	);
	for (const statement of generatePgDDL(
		createPgPhysicalModel({
			mode: 'logical',
			schema: schemaName,
			model: definition.model,
		}),
	))
		await pool.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(pool, { schemaName }),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	for (const orm of [postgres, sqlite])
		await orm
			.insert('books')
			.values([
				{ id: 1, title: 'a', price: '10.50' },
				{ id: 2, title: 'b', price: '9.00' },
				{ id: 3, title: 'hidden', price: '1.00' },
			])
			.execute();

	const books = subquery('books');
	for (const [expression, sql, params, expected] of [
		[literal(42).as('v'), '42 AS "v"', [], { v: 42 }],
		[param('x').as('v'), '$1 AS "v"', ['x'], { v: 'x' }],
		[param(null).as('v'), '$1 AS "v"', [null], { v: null }],
		[param('x'), '$1', ['x'], { '?column?': 'x' }],
		[cast(param(null), 'int').as('v'), '$1 AS "v"', [null], { v: null }],
		[cast(param(true), 'boolean').as('v'), '$1 AS "v"', [1n], { v: true }],
		[cast(param(5), 'smallint').as('v'), '$1 AS "v"', [5n], { v: 5 }],
		[cast(param(1.5), 'float8').as('v'), '$1 AS "v"', [1.5], { v: 1.5 }],
		[cast(param('abc'), 'text').as('v'), '$1 AS "v"', ['abc'], { v: 'abc' }],
		[cast(param(null), 'TEXT').as('v'), '$1 AS "v"', [null], { v: null }],
		// The nearest double, as on PostgreSQL.
		[
			cast(cast(param(9007199254740993n), 'bigint'), 'float8').as('v'),
			'"dbsp_float_value"($1) AS "v"',
			[9007199254740993n],
			{ v: 9007199254740992 },
		],
		// A timestamp without a time zone leaves the offset out.
		[
			cast(param('2024-01-31T12:34:56+02:00'), 'timestamp').as('v'),
			'$1 AS "v"',
			['2024-01-31T12:34:56.000000'],
			{ v: new Date('2024-01-31T12:34:56Z') },
		],
		[
			books.where(eq('id', 99)).max('price').asExpr('v'),
			'(SELECT "dbsp_decimal_max"("books"."price") FROM "main"."books" WHERE "books"."title" <> $1 AND "books"."id" = $2) AS "v"',
			['hidden', 99n],
			{ v: null },
		],
		[
			cast(param('A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'), 'uuid').as('v'),
			'$1 AS "v"',
			['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
			{ v: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' },
		],
		[
			cast(param('09:30'), 'time').as('v'),
			'$1 AS "v"',
			['09:30:00.000000'],
			{ v: '09:30:00' },
		],
		[
			cast(param('2024-01-31T12:34:56+02:00'), 'timestamptz').as('v'),
			'$1 AS "v"',
			['2024-01-31T10:34:56.000000Z'],
			{ v: new Date('2024-01-31T10:34:56Z') },
		],
		[cast(param(5), 'int').as('v'), '$1 AS "v"', [5n], { v: 5 }],
		[cast(param(5), 'bigint').as('v'), '$1 AS "v"', [5n], { v: 5n }],
		[
			cast(param('1.50'), 'numeric').as('v'),
			'$1 AS "v"',
			['1.50'],
			{ v: '1.50' },
		],
		[
			cast(literal('2024-01-31'), 'date').as('v'),
			`'2024-01-31' AS "v"`,
			[],
			{ v: new Date('2024-01-31') },
		],
		[
			op('+', literal(1), literal(2)),
			'"dbsp_int32_result"(1 + 2)',
			[],
			{ '?column?': 3 },
		],
		[
			op('/', literal(1.5), param(2)).as('v'),
			`"dbsp_decimal_arithmetic"('1.5', '/', $1) AS "v"`,
			['2'],
			{ v: '0.75000000000000000000' },
		],
		[fn('upper', literal('a')), `"upper"('a')`, [], { upper: 'A' }],
		[
			fn('coalesce', param(null), param('z')).as('v'),
			'COALESCE($1, $2) AS "v"',
			[null, 'z'],
			{ v: 'z' },
		],
		[
			books.count().asExpr('v'),
			'(SELECT "count"(*) FROM "main"."books" WHERE "books"."title" <> $1) AS "v"',
			['hidden'],
			{ v: 2n },
		],
	] as const) {
		const dump = sqlite.selectExpression(expression);
		expect([dump.sql, dump.parameters]).toStrictEqual([
			`SELECT ${sql}`,
			params,
		]);
		for (const orm of [postgres, sqlite])
			expect(
				await orm.selectExpression(expression).execute(),
				sql,
			).toStrictEqual([expected]);
	}
	for (const orm of [postgres, sqlite]) {
		// The same casts in a read of a table.
		expect(
			await orm
				.select('books')
				.columns([
					cast(exprRef('id'), 'bigint').as('wide'),
					cast(exprRef('id'), 'numeric').as('exact'),
					cast(exprRef('price'), 'float8').as('double'),
					cast(exprRef('price'), 'numeric').as('same'),
					cast(exprRef('title'), 'text').as('title'),
				])
				.where(eq('id', 1))
				.all(),
		).toStrictEqual([
			{ wide: 1n, exact: '1', double: 10.5, same: '10.50', title: 'a' },
		]);
		// As text, 10.50 comes before 9.00.
		expect(
			await orm
				.select('books')
				.columns(['id'])
				.orderBy(cast(exprRef('price'), 'numeric'))
				.limit(1)
				.all(),
		).toStrictEqual([{ id: 2 }]);
		expect(
			await orm
				.update('books')
				.set({ price: cast(exprRef('id'), 'numeric') })
				.where(eq('id', 2))
				.returning(['price'])
				.execute(),
		).toStrictEqual([{ price: '2.00' }]);
		expect(() => orm.selectExpression(exprRef('title')).sql).toThrow(
			"selectExpression() cannot read column 'title'",
		);

		const ids = async (on: typeof orm) =>
			(await on.select('books').orderBy('id').all()).map(({ id }) => id);
		const add = (on: typeof orm, id: number) =>
			on.insert('books').values({ id, title: 't', price: '1.00' }).execute();
		const failure = new Error('stop');
		let kept: typeof orm | undefined;
		// Each statement commits by itself. A transaction inside undoes only its own.
		await expect(
			orm.withPinnedConnection(async (pinned) => {
				kept = pinned;
				expect(pinned.inTransaction).toBe(false);
				await add(pinned, 4);
				await expect(
					pinned.transaction(async (tx) => {
						await add(tx, 5);
						throw failure;
					}),
				).rejects.toBe(failure);
				await pinned.transaction((tx) => add(tx, 6));
				expect(await ids(pinned)).toStrictEqual([1, 2, 4, 6]);
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(await ids(orm)).toStrictEqual([1, 2, 4, 6]);
		await expect(kept?.select('books').all()).rejects.toThrow(
			/pinned connection .*has ended\./,
		);
		expect(await orm.withPinnedConnection(ids)).toStrictEqual([1, 2, 4, 6]);
	}
});

it('numbers a named source, names a conflict key, copies a table and walks UUID keys on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const person = {
		id: { type: 'integer', primaryKey: true },
		email: { type: 'text', unique: true },
		team: 'text',
		badge: 'integer',
		note: { type: 'text', nullable: true },
	} as const;
	const definition = schema(
		{
			people: person,
			// A copy goes by name, so the order of the declarations differs.
			archive: Object.fromEntries(
				Object.entries(person).reverse(),
			) as unknown as typeof person,
			wider: { ...person, extra: { type: 'text', nullable: true } },
			tokens: { id: { type: 'integer', primaryKey: true } },
			receipts: { person: 'integer' },
			nodes: {
				id: { type: 'uuid', primaryKey: true },
				parentId: ref('nodes', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		},
		{
			people: {
				primaryKey: { columns: ['id'], name: 'people_key' },
				uniqueConstraints: [
					{ columns: ['team', 'badge'], name: 'people_badge' },
				],
				indexes: [
					{ columns: ['badge', 'email'], name: 'people_lookup', unique: true },
				],
			},
		},
		{ defaultFilters: { people: neq('team', 'hidden') } },
	);
	for (const statement of generatePgDDL(
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'pg_temp',
			model: definition.model,
		}),
	))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	await client.query(`CREATE FUNCTION pg_temp.audit() RETURNS trigger LANGUAGE plpgsql
		AS 'BEGIN INSERT INTO pg_temp.receipts VALUES (new.id); RETURN new; END';
		CREATE TRIGGER audit AFTER UPDATE OF id ON pg_temp.people
			FOR EACH ROW EXECUTE FUNCTION pg_temp.audit()`);
	database.exec(`CREATE TRIGGER audit AFTER UPDATE OF id ON people
		BEGIN INSERT INTO receipts VALUES (new.id); END`);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			managedTransactions: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});

	const numbered = (orm: typeof sqlite) =>
		orm
			.withCte('wanted')
			.fromUnnest({ id: [2, 1, 2] }, { id: 'int4' })
			.withIndex('position')
			.query((db) =>
				db
					.select('wanted')
					.join('people', { as: 'p', on: eq('p.id', exprRef('wanted.id')) })
					.columns([
						exprRef('wanted.position').as('position'),
						exprRef('p.email').as('email'),
					])
					.orderBy('position'),
			);
	expect(numbered(sqlite).dump()).toMatchObject({
		sql: 'WITH "wanted" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."key" AS "position" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") SELECT "wanted"."position" AS "position", "p"."email" AS "email" FROM "wanted" JOIN "main"."people" AS "p" ON "p"."id" = "wanted"."id" AND "p"."team" <> $2 ORDER BY "wanted"."position" ASC NULLS LAST',
		params: ['[["2"],["1"],["2"]]', 'hidden'],
	});
	const named = (orm: typeof sqlite, constraint: string, team: string) =>
		orm
			.upsert('people')
			.values({ id: 1, email: 'free@x', team: 'free', badge: 99 })
			.onConflictConstraint(constraint)
			.doUpdate({ team })
			.returning(['id', 'team']);
	for (const [constraint, columns] of [
		['people_key', '"id"'],
		['people_email_key', '"email"'],
		['people_badge', '"team", "badge"'],
	] as const)
		expect(named(sqlite, constraint, 'x').dump().sql).toBe(
			`INSERT INTO "main"."people" ("id", "email", "team", "badge") VALUES ($1, $2, $3, $4) ON CONFLICT (${columns}) DO UPDATE SET "team" = $5 RETURNING "people"."id" AS "id", "people"."team" AS "team"`,
		);

	const ids = {
		root: '00000000-0000-0000-0000-00000000000f',
		first: '00000000-0000-0000-0000-00000000000a',
		second: 'f0000000-0000-0000-0000-00000000000b',
		leaf: '00000000-0000-0000-0000-00000000000c',
	};
	for (const orm of [postgres, sqlite]) {
		await orm
			.insert('people')
			.values([
				{ id: 1, email: 'ada@x', team: 'sales', badge: 7, note: null },
				{ id: 2, email: 'bea@x', team: 'sales', badge: 8, note: 'b' },
				{ id: 3, email: 'cid@x', team: 'hidden', badge: 7, note: 'c' },
			])
			.execute();
		expect(await numbered(orm).all()).toStrictEqual([
			{ position: 0n, email: 'bea@x' },
			{ position: 1n, email: 'ada@x' },
			{ position: 2n, email: 'bea@x' },
		]);
		expect(
			await orm
				.withCte('wanted')
				.fromUnnest({ id: [] as number[] }, { id: 'int4' })
				.withIndex('position')
				.query((db) => db.select('wanted').columns(['position']))
				.all(),
		).toStrictEqual([]);
		// The position is the badge that each write stores.
		const placed = (team: string) =>
			orm
				.withCte('wanted')
				.fromUnnest(
					{ id: [21, 20], email: ['u@x', 't@x'], team: [team, team] },
					{ id: 'int4', email: 'text', team: 'text' },
				)
				.withIndex('badge');
		const fields = ['id', 'email', 'team', 'badge'] as const;
		const byBadge = (rows: readonly { badge: number }[]) =>
			[...rows].sort((a, b) => a.badge - b.badge);
		expect(
			byBadge(
				await placed('temp')
					.query((db) =>
						db
							.insert('people')
							.from('wanted', { columns: [...fields] })
							.returning(['id', 'badge']),
					)
					.execute(),
			),
		).toStrictEqual([
			{ id: 21, badge: 0 },
			{ id: 20, badge: 1 },
		]);
		const upserted = placed('moved').query((db) =>
			db
				.upsert('people')
				.from('wanted', { columns: [...fields] })
				.onConflictConstraint('people_key')
				.doUpdate()
				.returning(['id', 'team', 'badge']),
		);
		expect(byBadge(await upserted.execute())).toStrictEqual([
			{ id: 21, team: 'moved', badge: 0 },
			{ id: 20, team: 'moved', badge: 1 },
		]);
		await orm.delete('people').where(eq('team', 'moved')).execute();
		// Each name is the only key in conflict, so another key would insert or fail.
		expect(await named(orm, 'people_key', 'first').execute()).toStrictEqual([
			{ id: 1, team: 'first' },
		]);
		expect(
			await orm
				.upsert('people')
				.values({ id: 9, email: 'ada@x', team: 'sales', badge: 9 })
				.onConflictConstraint('people_email_key')
				.doUpdate({ team: 'second' })
				.returning(['id', 'team'])
				.execute(),
		).toStrictEqual([{ id: 1, team: 'second' }]);
		expect(
			await orm
				.upsert('people')
				.values({ id: 9, email: 'new@x', team: 'sales', badge: 8 })
				.onConflictConstraint('people_badge')
				.doNothing()
				.returning(['id'])
				.execute(),
		).toStrictEqual([]);
		for (const name of ['people_absent', 'people_lookup', 'pk_people'])
			await expect(
				(async () => named(orm, name, 'x').execute())(),
				name,
			).rejects.toThrow(name);
		expect(
			await orm
				.upsert('people')
				.values({ id: 30, email: 'free@x', team: 'free', badge: 30 })
				.onConflictConstraint('people_badge')
				.doNothing()
				.returning(['id'])
				.execute(),
		).toStrictEqual([{ id: 30 }]);
		expect(
			await orm
				.delete('people')
				.where(eq('id', 30))
				.returning(['email'])
				.execute(),
		).toStrictEqual([{ email: 'free@x' }]);
		// The address is in conflict, and it is not the key that the write names.
		await expect(
			orm.transaction((tx) =>
				tx
					.upsert('people')
					.values({ id: 9, email: 'ada@x', team: 'sales', badge: 9 })
					.onConflictConstraint('people_badge')
					.doNothing()
					.execute(),
			),
		).rejects.toThrow(/unique/i);

		// The assignment of the key that nobody wrote fires a trigger on that key.
		const row = { id: 1, email: 'ada@x', team: 'second', badge: 7 };
		await orm
			.upsert('people')
			.values(row)
			.onConflictConstraint('people_key')
			.doUpdate()
			.execute();
		const receipts = orm.select('receipts').orderBy('person');
		expect(await receipts.all()).toStrictEqual([
			{ person: 1 },
			{ person: 20 },
			{ person: 21 },
		]);
		await orm
			.withCte('same')
			.as(
				orm
					.select('people')
					.columns([...fields])
					.where(eq('id', 1)),
			)
			.query((db) =>
				db
					.upsert('people')
					.from('same', { columns: [...fields] })
					.onConflictConstraint('people_key')
					.doUpdate(),
			)
			.execute();
		expect(await receipts.all()).toStrictEqual([
			{ person: 1 },
			{ person: 1 },
			{ person: 20 },
			{ person: 21 },
		]);
		await orm.insert('tokens').values({ id: 1 }).execute();
		expect(
			await orm
				.upsert('tokens')
				.values({ id: 1 })
				.onConflictConstraint('pk_tokens')
				.doUpdate()
				.returning(['id'])
				.execute(),
		).toStrictEqual([{ id: 1 }]);

		expect(
			await orm.nql`insert into archive from people limit ${0} | select id`.all(),
		).toStrictEqual([]);
		// The copy reads the table as a read does, with its default filter.
		expect(
			await orm.nql`insert into archive from people where id > ${1} | select id, email, note`.all(),
		).toStrictEqual([{ id: 2, email: 'bea@x', note: 'b' }]);
		expect(await orm.select('archive').all()).toStrictEqual([
			{ id: 2, email: 'bea@x', team: 'sales', badge: 8, note: 'b' },
		]);
		await orm
			.update('people')
			.set({ note: 'changed' })
			.where(eq('id', 2))
			.execute();
		const copied = await orm.nql`upsert into archive on id from people
			| select id, team, note`.all();
		expect(
			[...(copied as { id: number }[])].sort((a, b) => a.id - b.id),
		).toStrictEqual([
			{ id: 1, team: 'second', note: null },
			{ id: 2, team: 'sales', note: 'changed' },
		]);
		const program =
			await orm.nql`update people set note = 'last' where id = 1 | select id | bind written
			delete from archive where id in (written) | select id | bind removed
			insert into archive from people where id in (written) | select id, note`.all();
		expect(program).toStrictEqual([{ id: 1, note: 'last' }]);
		// The name of a binding may be the one that the copy would take.
		expect(
			await orm.nql`people | where id = 1 | select id | bind __DBSP_SOURCE
			upsert into archive on id from people where id in (__DBSP_SOURCE) | select id | bind kept
			update people set note = 'kept' where id in (kept) | select id, note`.all(),
		).toStrictEqual([{ id: 1, note: 'kept' }]);
		await expect(
			orm.nql`insert into wider from people | select id`.all(),
		).rejects.toThrow('Use a binding with an explicit projection.');
		await expect(
			orm.nql`insert into nodes from people | select id`.all(),
		).rejects.toThrow('Use a binding with an explicit projection.');

		await orm
			.insert('nodes')
			.values([
				{ id: ids.root, parentId: null },
				{ id: ids.second, parentId: ids.root },
				{ id: ids.first, parentId: ids.root },
				{ id: ids.leaf, parentId: ids.second.toUpperCase() },
			])
			.execute();
		const walk = {
			recursive: true,
			flat: true,
			omitSelf: true,
			select: { type: 'fields', fields: ['id'] },
		} as const;
		expect(
			await orm
				.select('nodes')
				.columns(['id'])
				.where(eq('id', ids.root))
				.include('children', { ...walk, direction: 'descendants' })
				.all(),
		).toStrictEqual([
			{
				id: ids.root,
				children: [
					{ id: ids.first, depth: 1 },
					{ id: ids.second, depth: 1 },
					{ id: ids.leaf, depth: 2 },
				],
			},
		]);
		expect(
			await orm
				.select('nodes')
				.columns(['id'])
				.where(eq('id', ids.root))
				.include('children', {
					...walk,
					direction: 'descendants',
					maxDepth: 1,
				})
				.first(),
		).toStrictEqual({
			id: ids.root,
			children: [
				{ id: ids.first, depth: 1 },
				{ id: ids.second, depth: 1 },
			],
		});
		expect(
			await orm
				.select('nodes')
				.columns(['id'])
				.where(eq('id', ids.leaf))
				.include('parent', { ...walk, direction: 'ancestors' })
				.all(),
		).toStrictEqual([
			{
				id: ids.leaf,
				parent: [
					{ id: ids.second, depth: 1 },
					{ id: ids.root, depth: 2 },
				],
			},
		]);
	}
	// A file can hold a key in another spelling. Its branch ends there.
	database.exec(`PRAGMA foreign_keys = OFF;
		INSERT INTO nodes VALUES ('00000000-0000-0000-0000-00000000000d', '${ids.first.toUpperCase()}');
		PRAGMA foreign_keys = ON`);
	const below = (id: string) =>
		sqlite
			.select('nodes')
			.columns(['id'])
			.where(eq('id', id))
			.include('children', {
				recursive: true,
				flat: true,
				omitSelf: true,
				direction: 'descendants',
				select: { type: 'fields', fields: ['id'] },
			})
			.all();
	expect(await below(ids.first)).toStrictEqual([
		{ id: ids.first, children: [] },
	]);
	expect(await below(ids.root)).toStrictEqual([
		{
			id: ids.root,
			children: [
				{ id: ids.first, depth: 1 },
				{ id: ids.second, depth: 1 },
				{ id: ids.leaf, depth: 2 },
			],
		},
	]);
});

it('groups by dates, times, timestamps and UUIDs on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	await client.query("SET TIME ZONE 'UTC'");
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema({
		visits: {
			id: { type: 'integer', primaryKey: true },
			day: { type: 'date', nullable: true },
			clock: { type: 'time', nullable: true },
			civil: { type: 'timestamp', dbType: 'timestamp', nullable: true },
			instant: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
			token: { type: 'uuid', nullable: true },
		},
		// The default and the typed write below are the same value in two spellings.
		stamps: {
			id: { type: 'integer', primaryKey: true },
			day: { type: 'date', default: { sql: "'2024-01-31'" } },
			clock: { type: 'time', default: { sql: "'09:30'" } },
			civil: {
				type: 'timestamp',
				dbType: 'timestamp',
				default: { sql: "'2024-01-31 09:30:00'" },
			},
			instant: {
				type: 'timestamp',
				dbType: 'timestamptz',
				default: { sql: "'2024-01-31 23:30:00-02:00'" },
			},
			token: {
				type: 'uuid',
				default: { sql: "'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'" },
			},
		},
		copies: {
			id: { type: 'integer', primaryKey: true },
			day: 'date',
			clock: 'time',
			civil: { type: 'timestamp', dbType: 'timestamp' },
			instant: { type: 'timestamp', dbType: 'timestamptz' },
			token: 'uuid',
		},
	});
	for (const statement of generatePgDDL(
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'pg_temp',
			model: definition.model,
		}),
	))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const first = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
	const second = 'f0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
	const none = {
		day: null,
		clock: null,
		civil: null,
		instant: null,
		token: null,
	};
	// Rows 1 and 2 write the same values in two spellings. Row 3 differs by little.
	const rows = [
		{
			id: 1,
			day: '2024-01-31',
			clock: '09:30',
			civil: '2024-01-31T09:30:00',
			instant: '2024-01-31T23:30:00-02:00',
			token: first,
		},
		{
			id: 2,
			day: new Date('2024-01-31T00:00:00Z'),
			clock: '09:30:00.000000',
			civil: '2024-01-31T09:30:00.000000',
			instant: '2024-02-01T01:30:00.000Z',
			token: first.toUpperCase(),
		},
		{
			id: 3,
			day: '2024-02-01',
			clock: '09:30:00.000001',
			civil: '2024-01-31T09:30:00.001',
			instant: '2024-02-01T01:30:00.001Z',
			token: second,
		},
		{ id: 4, ...none },
		{ id: 5, ...none },
	];
	for (const orm of [postgres, sqlite]) {
		await orm.insert('visits').values(rows).execute();
		await orm.insert('stamps').values({ id: 1 }).execute();
		await orm
			.insert('stamps')
			.values({
				id: 2,
				day: new Date('2024-01-31'),
				clock: '09:30:00',
				civil: new Date('2024-01-31T09:30:00Z'),
				instant: new Date('2024-02-01T01:30:00Z'),
				token: first,
			})
			.execute();
		const stamps = orm.select('stamps');
		for (const field of [
			'day',
			'clock',
			'civil',
			'instant',
			'token',
		] as const) {
			expect(
				await stamps
					.columns([count().as('n')])
					.groupBy([field])
					.all(),
				field,
			).toStrictEqual([{ n: 2n }]);
			const key = stamps.columns([field]);
			expect(
				await key
					.where(eq('id', 2))
					.except(key.where(eq('id', 1)))
					.all(),
				field,
			).toStrictEqual([]);
		}
		await orm.nql`insert into copies from stamps | select id`.all();
		expect(await orm.select('copies').orderBy('id').all()).toStrictEqual(
			[1, 2].map((id) => ({
				id,
				day: new Date('2024-01-31'),
				clock: '09:30:00',
				civil: new Date('2024-01-31T09:30:00Z'),
				instant: new Date('2024-02-01T01:30:00Z'),
				token: first,
			})),
		);
	}
	for (const [field, same, next] of [
		['day', new Date('2024-01-31'), new Date('2024-02-01')],
		['clock', '09:30:00', '09:30:00.000001'],
		[
			'civil',
			new Date('2024-01-31T09:30:00Z'),
			new Date('2024-01-31T09:30:00.001Z'),
		],
		[
			'instant',
			new Date('2024-02-01T01:30:00Z'),
			new Date('2024-02-01T01:30:00.001Z'),
		],
		['token', first, second],
	] as const) {
		const column = `"visits"."${field}"`;
		const grouped = sqlite
			.select('visits')
			.columns([field, count().as('n')])
			.groupBy([field])
			.orderBy(field, 'desc');
		expect(grouped.dump()).toMatchObject({
			sql: `SELECT ${column}, "count"(*) AS "n" FROM "main"."visits" GROUP BY ${column} ORDER BY ${column} DESC NULLS FIRST`,
			params: [],
		});
		for (const orm of [postgres, sqlite]) {
			const visits = orm.select('visits');
			const groups = visits.columns([field, count().as('n')]).groupBy([field]);
			expect(await groups.orderBy(field, 'desc').all(), field).toStrictEqual([
				{ [field]: null, n: 2n },
				{ [field]: next, n: 1n },
				{ [field]: same, n: 2n },
			]);
			// The bound is written as row 1 writes it.
			expect(
				await groups.having(gt(field, rows[0]?.[field] ?? null)).all(),
				field,
			).toStrictEqual([{ [field]: next, n: 1n }]);
			expect(
				await groups
					.having(and(eq(field, rows[1]?.[field] ?? null), count().gt(1)))
					.all(),
				field,
			).toStrictEqual([{ [field]: same, n: 2n }]);
			expect(
				await orm.nql`visits | group by ${nqlRaw(field)} | select ${nqlRaw(field)}, count(*) as n | order by ${nqlRaw(field)}`.all(),
				field,
			).toStrictEqual([
				{ [field]: same, n: 2n },
				{ [field]: next, n: 1n },
				{ [field]: null, n: 2n },
			]);
			expect(
				await visits.columns([count(distinct(field)).as('n')]).all(),
				field,
			).toStrictEqual([{ n: 2n }]);
			const keys = visits.columns([field]);
			expect(
				await keys
					.union(keys.where(eq('id', 3)))
					.orderBy(field)
					.all(),
				field,
			).toStrictEqual([
				{ [field]: same },
				{ [field]: next },
				{ [field]: null },
			]);
			const two = keys.where(lt('id', 3));
			const some = keys.where(inArray('id', [1, 2, 4]));
			const few = keys.where(inArray('id', [2, 4]));
			for (const [read, expected] of [
				[keys.intersect(some), [same, null]],
				[keys.intersectAll(some), [same, same, null]],
				[keys.except(few), [next]],
				[keys.exceptAll(few), [same, next, null]],
				[two.except(few), []],
			] as const)
				expect(await read.orderBy(field).all(), field).toStrictEqual(
					expected.map((value) => ({ [field]: value })),
				);
			// Each step finds the same key again, so only its equality ends the walk.
			expect(
				await orm
					.recursive('walk', {
						base: visits.where(eq('id', 1)).columns([field]),
						step: orm
							.select('visits')
							.join('walk', {
								on: eq(`visits.${field}`, exprRef(`walk.${field}`)),
							})
							.columns([exprRef(`visits.${field}`).as(field)]),
						unionAll: false,
					})
					.columns([field])
					.all(),
				field,
			).toStrictEqual([{ [field]: same }]);
		}
	}
});

it('aggregates calculations, calculates from aggregates and compares mixed numbers on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const definition = schema({
		sales: {
			id: { type: 'integer', primaryKey: true },
			team: { type: 'text', nullable: true },
			small: { type: 'integer', dbType: 'smallint', nullable: true },
			units: { type: 'integer', nullable: true },
			wide: { type: 'bigint', nullable: true },
			price: { type: 'decimal', dbType: 'numeric(10,2)', nullable: true },
			weight: {
				type: 'number',
				dbType: 'double precision',
				nullable: true,
			},
			day: { type: 'date', nullable: true },
		},
		ledger: {
			id: { type: 'integer', primaryKey: true },
			wide: 'bigint',
			amount: { type: 'decimal', dbType: 'numeric(20,2)' },
			rate: { type: 'number', dbType: 'double precision' },
			huge: { type: 'decimal', nullable: true },
		},
	});
	for (const statement of generatePgDDL(
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'pg_temp',
			model: definition.model,
		}),
	))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const sale = (
		id: number,
		team: string | null,
		small: number | null,
		units: number | null,
		wide: bigint | null,
		price: string | null,
		weight: number | null,
		day: string | null,
	) => ({ id, team, small, units, wide, price, weight, day });
	for (const orm of [postgres, sqlite]) {
		// A double has one value for both amounts.
		await orm
			.insert('ledger')
			.values([
				{
					id: 1,
					wide: 9007199254740993n,
					amount: '9007199254740992.00',
					rate: 9007199254740992,
					huge: null,
				},
				{
					id: 2,
					wide: 9007199254740993n,
					amount: '9007199254740993.00',
					rate: 9007199254740994,
					huge: `1${'0'.repeat(309)}`,
				},
			])
			.execute();
		expect(
			await orm
				.select('ledger')
				.columns(['id'])
				.where(eq('amount', exprRef('wide')))
				.all(),
		).toStrictEqual([{ id: 2 }]);
		expect(
			await orm
				.select('ledger')
				.columns(['id'])
				.where(eq('wide', exprRef('rate')))
				.all(),
		).toStrictEqual([{ id: 1 }]);
		await expect(
			orm
				.select('ledger')
				.columns(['id'])
				.where(gt('huge', exprRef('rate')))
				.all(),
		).rejects.toThrow('is out of range for type double precision');
		await orm
			.insert('sales')
			.values([
				sale(1, 'A', 2, 7, 9007199254740993n, '10.50', 10.5, '2024-01-31'),
				sale(2, 'A', -3, 3, 4n, '3.00', 3, null),
				sale(3, 'A', null, -2, -9n, '9.99', 1e300, '2023-05-01'),
				sale(4, 'B', 5, 0, 9223372036854775807n, '0.10', 0.1, null),
				sale(5, 'B', 6, null, null, null, null, null),
			])
			.execute();
	}

	const product = op('*', exprRef('price'), exprRef('units'));
	const productSql = `"dbsp_decimal_arithmetic"("sales"."price", '*', CAST("sales"."units" AS text))`;
	const earned = caseWhen(gt('units', 0), exprRef('price')).else(literal(0));
	const folds = [
		// The input keeps its exact type, and a NULL input is left out.
		[
			fn('sum', product),
			`"dbsp_decimal_sum"(${productSql})`,
			['62.52', '0.00'],
		],
		[
			fn('avg', product),
			`"dbsp_decimal_avg"(${productSql})`,
			['20.8400000000000000', '0.00000000000000000000'],
		],
		[
			fn('min', product),
			`"dbsp_decimal_min"(${productSql})`,
			['-19.98', '0.00'],
		],
		[
			fn('max', product),
			`"dbsp_decimal_max"(${productSql})`,
			['73.50', '0.00'],
		],
		[fn('count', product), `"count"(${productSql})`, [3n, 1n]],
		[
			fn('sum', op('/', exprRef('units'), literal(2))),
			`"sum"("dbsp_integer_arithmetic"("sales"."units", '/', 2, 32))`,
			[3n, 0n],
		],
		[
			fn('avg', op('/', exprRef('units'), literal(2))),
			`"dbsp_integer_avg"("dbsp_integer_arithmetic"("sales"."units", '/', 2, 32))`,
			['1.00000000000000000000', '0.00000000000000000000'],
		],
		[
			fn('sum', op('-', exprRef('wide'), literal(1))),
			`"dbsp_integer_sum"("dbsp_integer_arithmetic"("sales"."wide", '-', 1, 64))`,
			['9007199254740985', '9223372036854775806'],
		],
		[
			fn('max', fn('coalesce', exprRef('day'), param('2020-02-29'))),
			`"max"(COALESCE("sales"."day", $1))`,
			[new Date('2024-01-31'), new Date('2020-02-29')],
			['2020-02-29'],
		],
		[
			fn('sum', fn('nullif', exprRef('units'), literal(7))),
			`"sum"("nullif"("sales"."units", 7))`,
			[1n, 0n],
		],
		[
			fn('avg', exprRef('units')),
			`"dbsp_integer_avg"("units")`,
			['2.6666666666666667', '0.00000000000000000000'],
		],
		[
			fn('sum', earned),
			`"dbsp_decimal_sum"(CASE WHEN "sales"."units" > $1 THEN "sales"."price" ELSE CAST(0 AS text) END)`,
			['13.50', '0'],
			[0n],
		],
		[
			fn('sum', product).filter(gt('units', 2)),
			`"dbsp_decimal_sum"(${productSql}) FILTER (WHERE "sales"."units" > $1)`,
			['82.50', null],
			[2n],
		],
		// An aggregate is an operand like a column.
		[
			op('/', sum('units'), count()),
			`"dbsp_integer_arithmetic"("sum"("sales"."units"), '/', "count"(*), 64)`,
			[2n, 0n],
		],
		[
			op('/', sum('price'), count('units')),
			`"dbsp_decimal_arithmetic"("dbsp_decimal_sum"("sales"."price"), '/', CAST("count"("sales"."units") AS text))`,
			['7.8300000000000000', '0.10000000000000000000'],
		],
		[
			op('/', fn('sum', product), fn('nullif', sum('units'), literal(0))),
			`"dbsp_decimal_arithmetic"("dbsp_decimal_sum"(${productSql}), '/', CAST("nullif"("sum"("sales"."units"), 0) AS text))`,
			['7.8150000000000000', null],
		],
		[
			fn('coalesce', sum('units').filter(gt('units', 5)), literal(0)),
			`COALESCE("sum"("sales"."units") FILTER (WHERE "sales"."units" > $1), 0)`,
			[7n, 0n],
			[5n],
		],
		[
			caseWhen(eq('team', 'A'), sum('price')).else(literal(0)),
			`CASE WHEN "sales"."team" = $1 THEN "dbsp_decimal_sum"("sales"."price") ELSE CAST(0 AS text) END`,
			['23.49', '0'],
			['A'],
		],
	] as const;
	for (const [fold, sql, expected, params = []] of folds) {
		const query = (orm: typeof sqlite) =>
			orm
				.select('sales')
				.columns(['team', fold.as('value')])
				.groupBy(['team'])
				.orderBy('team');
		const dump = query(sqlite).dump();
		expect([dump.sql, dump.params]).toStrictEqual([
			`SELECT "sales"."team", ${sql} AS "value" FROM "main"."sales" GROUP BY "sales"."team" ORDER BY "sales"."team" ASC NULLS LAST`,
			params,
		]);
		const rows = expected.map((value, index) => ({
			team: index === 0 ? 'A' : 'B',
			value,
		}));
		expect(await query(postgres).all(), sql).toStrictEqual(rows);
		expect(await query(sqlite).all(), sql).toStrictEqual(rows);
	}

	// Each comparison takes the wider type, so text or a rounded number would differ.
	const comparisons = [
		[
			gt('price', exprRef('units')),
			`"dbsp_decimal_compare"("sales"."price", CAST("sales"."units" AS text)) > 0`,
			[1, 3, 4],
		],
		[
			lte('small', exprRef('price')),
			`"dbsp_decimal_compare"(CAST("sales"."small" AS text), "sales"."price") <= 0`,
			[1, 2],
		],
		[
			eq('units', exprRef('price')),
			`"dbsp_decimal_compare"(CAST("sales"."units" AS text), "sales"."price") = 0`,
			[2],
		],
		[
			neq('price', exprRef('weight')),
			`"dbsp_float_value"("sales"."price") != "sales"."weight"`,
			[3],
		],
		[
			lt('units', exprRef('weight')),
			`"dbsp_float_value"("sales"."units") < "sales"."weight"`,
			[1, 3, 4],
		],
		[
			gt('weight', exprRef('price')),
			`"sales"."weight" > "dbsp_float_value"("sales"."price")`,
			[3],
		],
		[
			caseWhen(gt('price', exprRef('units')), literal(1))
				.else(literal(0))
				.eq(1),
			`CASE WHEN "dbsp_decimal_compare"("sales"."price", CAST("sales"."units" AS text)) > 0 THEN 1 ELSE 0 END = $1`,
			[1, 3, 4],
		],
	] as const;
	for (const [condition, sql, expected] of comparisons) {
		const query = (orm: typeof sqlite) =>
			orm.select('sales').columns(['id']).where(condition).orderBy('id');
		expect(query(sqlite).dump().sql).toBe(
			`SELECT "sales"."id" FROM "main"."sales" WHERE ${sql} ORDER BY "sales"."id" ASC NULLS LAST`,
		);
		for (const orm of [postgres, sqlite])
			expect(await query(orm).all(), sql).toStrictEqual(
				expected.map((id) => ({ id })),
			);
	}

	for (const orm of [postgres, sqlite]) {
		const teams = orm.select('sales').columns(['team']).groupBy(['team']);
		// As text, 10.50 is smaller than 9.99.
		expect(
			await orm
				.select('sales')
				.columns(['price', count().as('n')])
				.groupBy(['price'])
				.having(gt('price', '9.985'))
				.orderBy('price')
				.all(),
		).toStrictEqual([
			{ price: '9.99', n: 1n },
			{ price: '10.50', n: 1n },
		]);
		expect(
			await teams.having(fn('sum', product).gt(param('9.5'))).all(),
		).toStrictEqual([{ team: 'A' }]);
		// All the rows of the team give 62.52.
		expect(
			await teams
				.having(fn('sum', product).filter(gt('units', 5)).gt(param('70')))
				.all(),
		).toStrictEqual([{ team: 'A' }]);
		expect(
			await orm
				.select('sales')
				.columns(['id'])
				.groupBy(['id', 'price', 'units'])
				.having(gt('price', exprRef('units')))
				.orderBy('id')
				.all(),
		).toStrictEqual([{ id: 1 }, { id: 3 }, { id: 4 }]);
		// As text, 73.50 comes before 9.00.
		const totals = orm
			.select('sales')
			.columns(['id', op('*', fn('sum', product), literal(1)).as('total')])
			.groupBy(['id']);
		for (const sorted of [
			totals.orderBy('total'),
			totals.orderBy(fn('sum', product)),
		])
			expect((await sorted.all()).map(({ id }) => id)).toStrictEqual([
				3, 4, 2, 1, 5,
			]);
		// An aggregate in a condition alone makes one group of all the rows.
		expect(
			await orm
				.select('sales')
				.columns([
					caseWhen(op('/', sum('units'), count()).gt(0), literal(7))
						.else(literal(0))
						.as('value'),
				])
				.all(),
		).toStrictEqual([{ value: 7 }]);
		expect(
			await teams
				.having(op('/', fn('sum', earned), count()).gt(literal(4.4)))
				.all(),
		).toStrictEqual([{ team: 'A' }]);
		expect(
			await orm
				.select('sales')
				.columns(['team', op('*', fn('sum', product), literal(-1)).as('loss')])
				.groupBy(['team'])
				.orderBy('loss')
				.all(),
		).toStrictEqual([
			{ team: 'A', loss: '-62.52' },
			{ team: 'B', loss: '0.00' },
		]);
		expect(
			await orm
				.select('sales')
				.columns([
					fn('coalesce', fn('sum', product), literal(0)).as('total', {
						js: 'number',
					}),
				])
				.where(eq('id', 99))
				.all(),
		).toStrictEqual([{ total: 0 }]);
		expect(
			await orm.nql`sales | where price > units | group by team
				| select team, sum(price * units) as total, sum(price) / count(*) as mean | order by team`.all(),
		).toStrictEqual([
			{ team: 'A', total: '53.52', mean: '10.2450000000000000' },
			{ team: 'B', total: '0.00', mean: '0.10000000000000000000' },
		]);
		await expect(
			orm
				.select('sales')
				.columns([
					op('/', sum('price'), sum('units').filter(eq('id', 4))).as('v'),
				])
				.all(),
		).rejects.toThrow('division by zero');
		// SQLite alone would compare the amount as a double, and find no row.
		const exact = eq('amount', exprRef('wide'));
		expect(
			await orm
				.update('ledger')
				.set({ rate: 1 })
				.where(exact)
				.returning(['id', 'rate'])
				.execute(),
		).toStrictEqual([{ id: 2, rate: 1 }]);
		await orm.delete('ledger').where(exact).execute();
		expect(await orm.select('ledger').columns(['id']).all()).toStrictEqual([
			{ id: 1 },
		]);
	}
});

it('matches computed UPDATE assignments and their stored values on both databases', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE products (id INTEGER PRIMARY KEY, price NUMERIC,
		fixed NUMERIC(5,2), stock INTEGER, reserve INTEGER, name TEXT, short_name VARCHAR(2))`);
	database.exec(`CREATE TABLE products (id INTEGER PRIMARY KEY, price TEXT,
		fixed TEXT, stock INTEGER, reserve INTEGER, name TEXT, short_name TEXT)`);
	const rows = `INSERT INTO products VALUES
		(1, '9007199254740993.0001', '1.24', 4, 0, 'a  ', 'ok'),
		(2, NULL, '-1.25', -3, 0, NULL, 'no')`;
	await client.query(rows);
	database.exec(rows);
	const definition = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			price: 'decimal',
			fixed: { type: 'decimal', dbType: 'numeric(5,2)' },
			stock: 'integer',
			reserve: 'integer',
			name: 'text',
			short_name: { type: 'text', dbType: 'varchar(2)' },
		},
	});
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const columns = [
		'id',
		'price',
		'fixed',
		'stock',
		'reserve',
		'short_name',
	] as const;
	const wide = {
		id: 1,
		price: '9907919180215092.200110',
		fixed: '1.25',
		stock: 7,
		reserve: 8,
		short_name: 'A ',
	};
	const nullable = {
		id: 2,
		price: null,
		fixed: '-1.38',
		stock: -5,
		reserve: -6,
		short_name: 'NA',
	};
	const pgReturning =
		' RETURNING products.id AS id, products.price AS price, products.fixed AS fixed, products.stock AS stock, products.reserve AS reserve, products.short_name AS short_name';
	const sqliteReturning =
		' RETURNING "products"."id" AS "id", "products"."price" AS "price", "products"."fixed" AS "fixed", "products"."stock" AS "stock", "products"."reserve" AS "reserve", "products"."short_name" AS "short_name"';
	for (const orm of [postgres, sqlite]) {
		const update = orm
			.update('products')
			.set({
				price: op('-', op('*', exprRef('price'), param('1.10')), literal(0.1)),
				fixed: op(
					'+',
					op('+', exprRef('fixed'), literal(0.004)),
					literal(0.004),
				),
				stock: op('+', exprRef('stock'), param(3)),
				reserve: op('*', exprRef('stock'), literal(2)),
				short_name: fn('upper', exprRef('name')),
			})
			.where(eq('id', 1))
			.returning(columns);
		expect(update.dump()).toMatchObject(
			orm === postgres
				? {
						sql:
							'UPDATE pg_temp.products SET price = (products.price * $1) - 0.1,fixed = (products.fixed + 0.004) + 0.004,stock = products.stock + $2,reserve = products.stock * 2,short_name = upper(products.name) WHERE products.id = $3' +
							pgReturning,
						params: ['1.10', 3, 1],
					}
				: {
						sql: [
							'UPDATE "main"."products" SET ',
							`"price" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("dbsp_decimal_arithmetic"("products"."price", '*', $1), '-', '0.1'), 'price', 'numeric', 'nullable'),`,
							`"fixed" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("dbsp_decimal_arithmetic"("products"."fixed", '+', '0.004'), '+', '0.004'), 'fixed', 'numeric(5,2)', 'nullable'),`,
							`"stock" = "dbsp_batch_assignment"("dbsp_int32_result"("products"."stock" + $2), 'stock', 'integer', 'nullable'),`,
							`"reserve" = "dbsp_batch_assignment"("dbsp_int32_result"("products"."stock" * 2), 'reserve', 'integer', 'nullable'),`,
							`"short_name" = "dbsp_batch_assignment"("upper"("products"."name"), 'short_name', 'varchar(2)', 'nullable')`,
							' WHERE "products"."id" = $3',
							sqliteReturning,
						].join(''),
						params: ['1.10', 3n, 1n],
					},
		);
		expect(await update.execute()).toStrictEqual([wide]);
		const tagged = orm.nql`update products set price = price * 1.10, fixed = fixed * 1.1,
			stock = stock - 2, reserve = stock * 2, short_name = upper(coalesce(name, 'na'))
			where id = 2 | select id, price, fixed, stock, reserve, short_name`;
		expect(tagged.dump()).toMatchObject(
			orm === postgres
				? {
						sql:
							"UPDATE pg_temp.products SET price = products.price * 1.10,fixed = products.fixed * 1.1,stock = products.stock - 2,reserve = products.stock * 2,short_name = upper(COALESCE(products.name, 'na')) WHERE products.id = $1" +
							pgReturning,
						params: [2],
					}
				: {
						sql: [
							'UPDATE "main"."products" SET ',
							`"price" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("products"."price", '*', '1.10'), 'price', 'numeric', 'nullable'),`,
							`"fixed" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("products"."fixed", '*', '1.1'), 'fixed', 'numeric(5,2)', 'nullable'),`,
							`"stock" = "dbsp_batch_assignment"("dbsp_int32_result"("products"."stock" - 2), 'stock', 'integer', 'nullable'),`,
							`"reserve" = "dbsp_batch_assignment"("dbsp_int32_result"("products"."stock" * 2), 'reserve', 'integer', 'nullable'),`,
							`"short_name" = "dbsp_batch_assignment"("upper"(COALESCE("products"."name", 'na')), 'short_name', 'varchar(2)', 'nullable')`,
							' WHERE "products"."id" = $1',
							sqliteReturning,
						].join(''),
						params: [2n],
					},
		);
		expect(await tagged.all()).toStrictEqual([nullable]);
		expect(await orm.select('products').orderBy('id').all()).toStrictEqual([
			{ ...wide, name: 'a  ' },
			{ ...nullable, name: null },
		]);
	}
});

it('rounds maximum-scale UPDATE intermediates and rolls back invalid assignments', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE products (id INTEGER PRIMARY KEY, price NUMERIC,
		fixed NUMERIC(5,2), shadow NUMERIC, stock INTEGER, name TEXT, short_name VARCHAR(2))`);
	database.exec(`CREATE TABLE products (id INTEGER PRIMARY KEY, price TEXT,
		fixed TEXT, shadow TEXT, stock INTEGER, name TEXT, short_name TEXT)`);
	const scalePrefix = `0.${'0'.repeat(16_379)}`;
	const seed = `INSERT INTO products VALUES (2,'1.2500','1.24','0',-3,NULL,'no'),
		(3,'${scalePrefix}0005','999.99','0',2147483647,'long','ok'),
		(4,'-${scalePrefix}0005','0.00','0',5,'tiny','ok')`;
	await client.query(seed);
	database.exec(seed);
	const definition = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			price: 'decimal',
			fixed: { type: 'decimal', dbType: 'numeric(5,2)' },
			shadow: 'decimal',
			stock: 'integer',
			name: 'text',
			short_name: { type: 'text', dbType: 'varchar(2)' },
		},
	});
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const exact = { price: `${scalePrefix}0010`, shadow: `${scalePrefix}0005` };
	const negative = {
		price: `-${scalePrefix}0010`,
		shadow: `-${scalePrefix}0005`,
	};
	const stored = [
		{
			id: 2,
			price: '1.2500',
			fixed: '1.24',
			shadow: '0',
			stock: -3,
			name: null,
			short_name: 'no',
		},
		{
			id: 3,
			...exact,
			fixed: '999.99',
			stock: 2147483647,
			name: 'long',
			short_name: 'ok',
		},
		{
			id: 4,
			...negative,
			fixed: '0.00',
			stock: 5,
			name: 'tiny',
			short_name: 'ok',
		},
	];
	for (const orm of [postgres, sqlite]) {
		for (const [id, sqliteId, expected] of [
			[3, 3n, exact],
			[4, 4n, negative],
		] as const) {
			const scale = orm.nql`update products set price = price * 0.1 * 10, shadow = price * (0.1 * 10)
				where id = ${id} | select price, shadow`;
			expect(scale.dump()).toMatchObject(
				orm === postgres
					? {
							sql: 'UPDATE pg_temp.products SET price = (products.price * 0.1) * 10,shadow = products.price * (0.1 * 10) WHERE products.id = $1 RETURNING products.price AS price, products.shadow AS shadow',
							params: [id],
						}
					: {
							sql: [
								'UPDATE "main"."products" SET ',
								`"price" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("dbsp_decimal_arithmetic"("products"."price", '*', '0.1'), '*', CAST(10 AS text)), 'price', 'numeric', 'nullable'),`,
								`"shadow" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("products"."price", '*', "dbsp_decimal_arithmetic"('0.1', '*', CAST(10 AS text))), 'shadow', 'numeric', 'nullable')`,
								' WHERE "products"."id" = $1 RETURNING "products"."price" AS "price", "products"."shadow" AS "shadow"',
							].join(''),
							params: [sqliteId],
						},
			);
			expect(await scale.all()).toStrictEqual([expected]);
		}
		const failures = [
			[
				orm.nql`update products set price = price + (stock * 2 - stock) where id >= 2 | select id`,
				'integer out of range',
			],
			[
				orm.nql`update products set fixed = fixed + 0.005 where id >= 2 | select id`,
				orm === postgres
					? 'numeric field overflow'
					: 'fixed: expected a valid numeric(5,2) assignment',
			],
			[
				orm.nql`update products set short_name = upper(coalesce(name, 'na')) where id >= 2 | select id`,
				orm === postgres
					? 'value too long for type character varying(2)'
					: 'short_name: expected a valid varchar(2) assignment',
			],
		] as const;
		for (const [write, message] of failures) {
			await expect(write.all()).rejects.toThrow(message);
			expect(await orm.select('products').orderBy('id').all()).toStrictEqual(
				stored,
			);
		}
	}
});

it('validates UPDATE CASE predicates and copies compatible declared columns', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const seed = `INSERT INTO products VALUES (1, 4, 8, '100.0000000000000001', 'long'),
		(2, 5, 2, '1.2500', 'other')`;
	await client.query(`CREATE TEMP TABLE products (id INTEGER PRIMARY KEY, stock INTEGER,
		reserve SMALLINT, price NUMERIC, name TEXT); ${seed}`);
	database.exec(`CREATE TABLE products (id INTEGER PRIMARY KEY, stock INTEGER,
		reserve INTEGER, price TEXT, name TEXT); ${seed}`);
	const definition = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			stock: { type: 'integer', nullable: true },
			reserve: { type: 'integer', dbType: 'smallint' },
			price: 'decimal',
			name: 'text',
		},
	});
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const quotient = (
		orm: typeof postgres,
	) => orm.nql`update products set stock = case when price > 100 / 5 then 1 else 0 end
		where id = 1 | select id, stock`;
	const fluentQuotient = (orm: typeof postgres) =>
		orm
			.update('products')
			.set({
				stock: caseWhen(
					gt('price', op('/', literal(100), literal(5))),
					literal(1),
				).else(literal(0)),
			})
			.where(eq('id', 1))
			.returning(['id', 'stock']);
	const unscaledMembership = (
		orm: typeof postgres,
	) => orm.nql`update products set stock = case when price in (1.25) then 1 else 0 end
		where id = 2 | select id, stock`;
	const rejecting = [
		[
			unscaledMembership(sqlite),
			() => unscaledMembership(sqlite).all(),
			'Comparison or ordering of decimal column',
		],
	] as const;
	const prepare = vi.spyOn(database, 'prepare');
	try {
		for (const [write, execute, problem] of rejecting) {
			expect(() => write.dump()).toThrow(problem);
			await expect(execute()).rejects.toThrow(problem);
		}
		const incompatible = sqlite
			.update('products')
			.set({ stock: ref('name') })
			.where(eq('id', 1));
		expect(() => incompatible.dump()).toThrow('Column "stock" expects integer');
		await expect(incompatible.execute()).rejects.toThrow(
			'Column "stock" expects integer',
		);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		prepare.mockRestore();
	}
	const initialFirst = {
		id: 1,
		stock: 4,
		reserve: 8,
		price: '100.0000000000000001',
		name: 'long',
	};
	const initialSecond = {
		id: 2,
		stock: 5,
		reserve: 2,
		price: '1.2500',
		name: 'other',
	};
	expect(await sqlite.select('products').orderBy('id').all()).toStrictEqual([
		initialFirst,
		initialSecond,
	]);
	expect(quotient(postgres).dump()).toMatchObject({
		sql: 'UPDATE pg_temp.products SET stock = CASE WHEN products.price > (100 / 5) THEN 1 ELSE 0 END WHERE products.id = $1 RETURNING products.id AS id, products.stock AS stock',
		params: [1],
	});
	expect(quotient(sqlite).dump()).toMatchObject({
		sql: `UPDATE "main"."products" SET "stock" = "dbsp_batch_assignment"(CASE WHEN "dbsp_decimal_compare"("products"."price", CAST("dbsp_integer_arithmetic"(100, '/', 5, 32) AS text)) > 0 THEN 1 ELSE 0 END, 'stock', 'integer', 'nullable') WHERE "products"."id" = $1 RETURNING "products"."id" AS "id", "products"."stock" AS "stock"`,
		params: [1n],
	});
	for (const orm of [postgres, sqlite]) {
		// Text order would put the price of 100.00 before the quotient, 20.
		expect(await quotient(orm).all()).toStrictEqual([{ id: 1, stock: 1 }]);
		expect(await fluentQuotient(orm).execute()).toStrictEqual([
			{ id: 1, stock: 1 },
		]);
	}
	expect(unscaledMembership(postgres).dump()).toMatchObject({
		sql: 'UPDATE pg_temp.products SET stock = CASE WHEN products.price = ANY ($1) THEN 1 ELSE 0 END WHERE products.id = $2 RETURNING products.id AS id, products.stock AS stock',
		params: [[1.25], 2],
	});
	expect(await unscaledMembership(postgres).all()).toStrictEqual([
		{ id: 2, stock: 1 },
	]);
	const valueSign = `"substr"("products"."price", 1, 1) <> '-'`;
	const limitSign = `"substr"($1, 1, 1) <> '-'`;
	const valueKey = `"printf"('%06d', "instr"("ltrim"("products"."price", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("products"."price", '-'), '.', ''), '0')`;
	const limitKey = `"printf"('%06d', "instr"("ltrim"($1, '-') || '.', '.')) || "rtrim"("replace"("ltrim"($1, '-'), '.', ''), '0')`;
	for (const orm of [postgres, sqlite]) {
		const typed = orm.nql`update products set stock = case when price > 20 then 1 else 0 end where id = 1 | select id, stock`;
		expect(typed.dump()).toMatchObject(
			orm === postgres
				? {
						sql: 'UPDATE pg_temp.products SET stock = CASE WHEN products.price > $1 THEN 1 ELSE 0 END WHERE products.id = $2 RETURNING products.id AS id, products.stock AS stock',
						params: [20, 1],
					}
				: {
						sql: `UPDATE "main"."products" SET "stock" = "dbsp_batch_assignment"(CASE WHEN "iif"((${valueSign}) <> (${limitSign}), (${valueSign}) > (${limitSign}), "iif"(${valueSign}, (${valueKey}) > (${limitKey}), (${limitKey}) > (${valueKey}))) THEN 1 ELSE 0 END, 'stock', 'integer', 'nullable') WHERE "products"."id" = $2 RETURNING "products"."id" AS "id", "products"."stock" AS "stock"`,
						params: ['20', 1n],
					},
		);
		expect(await typed.all()).toStrictEqual([{ id: 1, stock: 1 }]);
		const copy = orm
			.update('products')
			.set({ stock: ref('reserve') })
			.where(eq('id', 1))
			.returning(['id', 'stock']);
		expect(copy.dump()).toMatchObject(
			orm === postgres
				? {
						sql: 'UPDATE pg_temp.products SET stock = products.reserve WHERE products.id = $1 RETURNING products.id AS id, products.stock AS stock',
						params: [1],
					}
				: {
						sql: 'UPDATE "main"."products" SET "stock" = "products"."reserve" WHERE "products"."id" = $1 RETURNING "products"."id" AS "id", "products"."stock" AS "stock"',
						params: [1n],
					},
		);
		expect(await copy.execute()).toStrictEqual([{ id: 1, stock: 8 }]);
		expect(await orm.select('products').where(eq('id', 1)).all()).toStrictEqual(
			[{ ...initialFirst, stock: 8 }],
		);
	}
});

it('preserves integer types and NULL handling in decimal UPDATE operands', async () => {
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const seed = `INSERT INTO products VALUES (1, 7, 2, '1.2500'), (2, NULL, 2, '1.2500'),
		(3, 4, 2, '1.2500'), (4, 4, 32767, '1.2500'), (5, 4, 2, '1.2500'), (6, 4, 2, '1.2500')`;
	await client.query(`CREATE TEMP TABLE products (id INT PRIMARY KEY, stock INT,
		reserve SMALLINT, price NUMERIC); ${seed}`);
	database.exec(`CREATE TABLE products (id INT PRIMARY KEY, stock INT,
		reserve INT, price TEXT); ${seed}`);
	const definition = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			stock: { type: 'integer', nullable: true },
			reserve: { type: 'integer', dbType: 'smallint' },
			price: { type: 'decimal', nullable: true },
		},
	});
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const nullif = (orm: typeof postgres, id: number) =>
		orm
			.update('products')
			.set({
				price: op(
					'+',
					exprRef('price'),
					fn('nullif', exprRef('stock'), literal(7)),
				),
			})
			.where(eq('id', id))
			.returning(['id', 'price']);
	const coalesced = (orm: typeof postgres, id: number) => orm.nql`
		update products set price = price + coalesce(stock, 5) where id = ${id} | select id, price`;
	const smallint = (orm: typeof postgres) => orm.nql`
		update products set price = price + reserve where id = 3 | select id, price`;
	const overflowing = (orm: typeof postgres) => orm.nql`
		update products set price = price + (reserve + reserve) where id = 4 | select id, price`;
	const cases = [
		[
			1,
			1n,
			null,
			nullif,
			'nullif(products.stock, 7)',
			'"nullif"("products"."stock", 7)',
		],
		[
			5,
			5n,
			'5.2500',
			nullif,
			'nullif(products.stock, 7)',
			'"nullif"("products"."stock", 7)',
		],
		[
			2,
			2n,
			'6.2500',
			coalesced,
			'COALESCE(products.stock, 5)',
			'COALESCE("products"."stock", 5)',
		],
		[
			6,
			6n,
			'5.2500',
			coalesced,
			'COALESCE(products.stock, 5)',
			'COALESCE("products"."stock", 5)',
		],
		[3, 3n, '3.2500', smallint, 'products.reserve', '"products"."reserve"'],
	] as const;
	for (const [id, sqliteId, price, build, pgOperand, sqliteOperand] of cases) {
		for (const orm of [postgres, sqlite]) {
			const query = build(orm, id);
			const { sql, params } = query.dump();
			expect([sql, params]).toStrictEqual(
				orm === postgres
					? [
							`UPDATE pg_temp.products SET price = products.price + ${pgOperand} WHERE products.id = $1 RETURNING products.id AS id, products.price AS price`,
							[id],
						]
					: [
							`UPDATE "main"."products" SET "price" = "dbsp_batch_assignment"("dbsp_decimal_arithmetic"("products"."price", '+', CAST(${sqliteOperand} AS text)), 'price', 'numeric', 'nullable') WHERE "products"."id" = $1 RETURNING "products"."id" AS "id", "products"."price" AS "price"`,
							[sqliteId],
						],
			);
			expect(
				await ('execute' in query ? query.execute() : query.all()),
			).toStrictEqual([{ id, price }]);
		}
	}
	await expect(overflowing(postgres).all()).rejects.toMatchObject({
		code: '22003',
	});
	await expect(overflowing(sqlite).all()).rejects.toThrow(
		'smallint out of range',
	);
	for (const orm of [postgres, sqlite]) {
		expect(await orm.select('products').orderBy('id').all()).toStrictEqual([
			{ id: 1, stock: 7, reserve: 2, price: null },
			{ id: 2, stock: null, reserve: 2, price: '6.2500' },
			{ id: 3, stock: 4, reserve: 2, price: '3.2500' },
			{ id: 4, stock: 4, reserve: 32767, price: '1.2500' },
			{ id: 5, stock: 4, reserve: 2, price: '5.2500' },
			{ id: 6, stock: 4, reserve: 2, price: '5.2500' },
		]);
	}
});

it('matches PostgreSQL integer operand types in computed HAVING comparisons', async () => {
	const definition = schema({
		employees: {
			units: 'integer',
			small: { type: 'integer', dbType: 'smallint' },
			whole: 'bigint',
		},
	});
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const seed =
		'INSERT INTO employees VALUES (1,32767,2147483649), (3,2,2147483650), (5,0,2147483648)';
	await client.query(
		'CREATE TEMP TABLE employees(units integer, small smallint, whole bigint)',
	);
	await client.query(seed);
	database.exec(
		'CREATE TABLE employees(units INTEGER, small INTEGER, whole INTEGER)',
	);
	database.exec(seed);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const grouped = (orm: typeof sqlite) =>
		orm
			.select('employees')
			.columns(['units'])
			.groupBy(['units'])
			.orderBy('units');
	const valid = [
		{
			comparison: op('>', min('small'), literal(32768)),
			pg: [
				'SELECT employees.units FROM pg_temp.employees GROUP BY employees.units HAVING ((min(employees.small) > 32768) = ((employees.units + 1) > 2)) = $1 ORDER BY employees.units ASC',
				[true],
			],
			sqlite: [
				`SELECT "employees"."units" FROM "main"."employees" GROUP BY "employees"."units" HAVING (("min"("employees"."small") > 32768) = ("dbsp_int32_result"("employees"."units" + 1) > 2)) = $1 ORDER BY "employees"."units" ASC NULLS LAST`,
				[1n],
			],
			rows: [{ units: 1 }],
		},
		{
			comparison: op('>', max('whole'), param(2147483648)),
			pg: [
				'SELECT employees.units FROM pg_temp.employees GROUP BY employees.units HAVING ((max(employees.whole) > $1) = ((employees.units + 1) > 2)) = $2 ORDER BY employees.units ASC',
				[2147483648, true],
			],
			sqlite: [
				`SELECT "employees"."units" FROM "main"."employees" GROUP BY "employees"."units" HAVING (("max"("employees"."whole") > $1) = ("dbsp_int32_result"("employees"."units" + 1) > 2)) = $2 ORDER BY "employees"."units" ASC NULLS LAST`,
				[2147483648n, 1n],
			],
			rows: [{ units: 3 }],
		},
		{
			comparison: op('<', param(2147483648n), max('whole')),
			pg: [
				'SELECT employees.units FROM pg_temp.employees GROUP BY employees.units HAVING (($1 < max(employees.whole)) = ((employees.units + 1) > 2)) = $2 ORDER BY employees.units ASC',
				[2147483648n, true],
			],
			sqlite: [
				`SELECT "employees"."units" FROM "main"."employees" GROUP BY "employees"."units" HAVING (($1 < "max"("employees"."whole")) = ("dbsp_int32_result"("employees"."units" + 1) > 2)) = $2 ORDER BY "employees"."units" ASC NULLS LAST`,
				[2147483648n, 1n],
			],
			rows: [{ units: 3 }],
		},
		{
			comparison: op('>', max('whole'), literal(2147483648)),
			pg: [
				'SELECT employees.units FROM pg_temp.employees GROUP BY employees.units HAVING ((max(employees.whole) > 2147483648) = ((employees.units + 1) > 2)) = $1 ORDER BY employees.units ASC',
				[true],
			],
			sqlite: [
				`SELECT "employees"."units" FROM "main"."employees" GROUP BY "employees"."units" HAVING (("max"("employees"."whole") > 2147483648) = ("dbsp_int32_result"("employees"."units" + 1) > 2)) = $1 ORDER BY "employees"."units" ASC NULLS LAST`,
				[1n],
			],
			rows: [{ units: 3 }],
		},
	];
	const outOfRange = [
		[op('>', min('small'), param(32768)), '16-bit'],
		[op('<', param(32768), min('small')), '16-bit'],
		[op('>', max('units'), param(2147483648)), '32-bit'],
		[op('>', max('whole'), param(9223372036854775808n)), '64-bit'],
	] as const;
	const having = (
		orm: typeof sqlite,
		comparison:
			| (typeof valid)[number]['comparison']
			| (typeof outOfRange)[number][0],
	) =>
		grouped(orm).having(
			op('=', comparison, op('>', op('+', exprRef('units'), 1), 2)).eq(true),
		);
	for (const example of valid) {
		for (const [engine, orm] of [
			['pg', postgres],
			['sqlite', sqlite],
		] as const) {
			const query = having(orm, example.comparison);
			const { sql, params } = query.dump();
			expect([sql, params]).toStrictEqual(example[engine]);
			expect(await query.all()).toStrictEqual(example.rows);
		}
	}
	for (const [comparison, width] of outOfRange) {
		await expect(having(postgres, comparison).all()).rejects.toMatchObject({
			code: '22003',
		});
		expect(() => having(sqlite, comparison).dump()).toThrow(
			`Use a valid signed ${width} integer value in this expression.`,
		);
	}
});

it('matches signed average rounding and UTF-8 extrema on both databases', async () => {
	const definition = schema({
		samples: { team: 'text', units: 'integer', label: 'text' },
	});
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	const insert = `
		INSERT INTO samples VALUES
		('negative',0,'𐀀'), ('negative',-1,''), ('negative',-1,'𐀀'),
		('positive',0,''), ('positive',1,'𐀀'), ('positive',1,'')
	`;
	await client.query(
		'CREATE TEMP TABLE samples (team TEXT COLLATE "C", units INTEGER, label TEXT COLLATE "C")',
	);
	await client.query(insert);
	database.exec('CREATE TABLE samples (team TEXT, units INTEGER, label TEXT)');
	database.exec(insert);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const build = (orm: typeof sqlite) =>
		orm
			.select('samples')
			.columns([
				'team',
				avg('units').as('mean'),
				min('label').as('low'),
				max('label').as('high'),
			])
			.groupBy(['team'])
			.orderBy('team');
	const pg = build(postgres);
	const lite = build(sqlite);
	expect([pg.dump().sql, pg.dump().params]).toStrictEqual([
		'SELECT samples.team, avg(samples.units) AS mean, min(samples.label) AS low, max(samples.label) AS high FROM pg_temp.samples GROUP BY samples.team ORDER BY samples.team ASC',
		[],
	]);
	expect([lite.dump().sql, lite.dump().params]).toStrictEqual([
		'SELECT "samples"."team", "dbsp_integer_avg"("samples"."units") AS "mean", "min"("samples"."label") AS "low", "max"("samples"."label") AS "high" FROM "main"."samples" GROUP BY "samples"."team" ORDER BY "samples"."team" ASC NULLS LAST',
		[],
	]);
	for (const query of [pg, lite]) {
		expect(await query.all()).toStrictEqual([
			{
				team: 'negative',
				mean: '-0.66666666666666666667',
				low: '\uE000',
				high: '\u{10000}',
			},
			{
				team: 'positive',
				mean: '0.66666666666666666667',
				low: '\uE000',
				high: '\u{10000}',
			},
		]);
	}
});

it('matches accents, code points and escaped LIKE patterns on both databases', async () => {
	const definition = schema({ labels: { id: 'integer', name: 'text' } });
	const lite = openSqliteDatabase();
	onTestFinished(() => lite.close());
	const client = await (await getTestPool()).connect();
	onTestFinished(() => client.release(true));
	await client.query(
		'CREATE TEMP TABLE labels (id integer primary key, name text COLLATE pg_unicode_fast)',
	);
	lite.exec('CREATE TABLE labels (id INTEGER PRIMARY KEY, name TEXT)');
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(lite),
	});
	const labels = [
		'École',
		'ΟΣ',
		'İ',
		'🦊',
		'Straße',
		'A_Fox',
		'Aq_Fox',
		'[?]*',
		'a\\fox',
	];
	for (const db of [postgres, sqlite]) {
		for (const [index, name] of labels.entries())
			await db
				.insert('labels')
				.values({ id: index + 1, name })
				.execute();
	}
	const inputs = [
		{ id: 1, pattern: 'é%', ci: true, glob: 'é*', found: true },
		{ id: 2, pattern: 'ος', ci: true, glob: 'ος', found: true },
		{ id: 2, pattern: 'οσ', ci: true, glob: 'οσ', found: false },
		{ id: 3, pattern: '_', ci: true, glob: '?', found: false },
		{ id: 4, pattern: '_', ci: true, glob: '?', found: true },
		{ id: 4, pattern: '_', ci: false, glob: '?', found: true },
		{ id: 5, pattern: 'STRASSE', ci: true, glob: 'strasse', found: false },
		{ id: 6, pattern: 'A\\_%', ci: true, glob: 'a_*', found: true },
		{
			id: 6,
			pattern: 'AQ_%',
			ci: false,
			escape: 'Q',
			glob: 'A_*',
			found: true,
		},
		{ id: 6, pattern: 'AQ_%', ci: true, escape: 'Q', glob: 'a_*', found: true },
		{
			id: 7,
			pattern: 'AQ_%',
			ci: true,
			escape: 'Q',
			glob: 'a_*',
			found: false,
		},
		{ id: 8, pattern: '[?]*', ci: false, glob: '[[][?]][*]', found: true },
		{
			id: 9,
			pattern: 'a\\%',
			ci: false,
			escape: '',
			glob: 'a\\*',
			found: true,
		},
	];
	for (const {
		id,
		pattern,
		ci,
		escape: escapeCharacter,
		glob,
		found,
	} of inputs) {
		const predicate = like('name', pattern, {
			caseInsensitive: ci,
			...(escapeCharacter !== undefined && { escape: escapeCharacter }),
		});
		const pgRead = postgres
			.select('labels')
			.where(eq('id', id))
			.where(predicate);
		const liteRead = sqlite
			.select('labels')
			.where(eq('id', id))
			.where(predicate);
		const hasEscape = escapeCharacter !== undefined;
		const pgSql = `SELECT labels.* FROM pg_temp.labels WHERE labels.id = $1 AND labels.name ${ci ? 'ILIKE' : 'LIKE'} $2${hasEscape ? ' ESCAPE $3' : ''}`;
		const pgParams = hasEscape ? [id, pattern, escapeCharacter] : [id, pattern];
		// #1245 tracks the PostgreSQL compiler's explicit ILIKE escape.
		const nativeEscapeControl = ci && hasEscape;
		if (!nativeEscapeControl) {
			expect(pgRead.dump().sql).toBe(pgSql);
			expect(pgRead.dump().params).toStrictEqual(pgParams);
		}
		expect(liteRead.dump().sql).toBe(
			ci
				? 'SELECT "labels".* FROM "main"."labels" WHERE "labels"."id" = $1 AND "glob"($2, "dbsp_unicode_lower"("labels"."name"))'
				: 'SELECT "labels".* FROM "main"."labels" WHERE "labels"."id" = $1 AND "glob"($2, "labels"."name")',
		);
		expect(liteRead.dump().params).toStrictEqual([BigInt(id), glob]);
		const rows = found ? [{ id, name: labels[id - 1] }] : [];
		const pgRows = nativeEscapeControl
			? (await client.query(pgSql, pgParams)).rows
			: await pgRead.all();
		expect(pgRows).toStrictEqual(rows);
		expect(await liteRead.all()).toStrictEqual(rows);
	}
	lite.exec(
		'CREATE VIEW folded_labels AS SELECT dbsp_unicode_lower(name) AS name FROM labels',
	);
	expect(() => lite.prepare('SELECT name FROM folded_labels').all()).toThrow(
		'unsafe use of dbsp_unicode_lower()',
	);
});

it('serializes queue claims across SQLite connections and matches serial PostgreSQL claims', async () => {
	const definition = schema({
		jobs: { id: { type: 'integer', primaryKey: true } },
		claims: { jobId: { type: 'integer', primaryKey: true } },
	});
	const pool = await getTestPool();
	await pool.query('CREATE SCHEMA sqlite_queue_corpus');
	onTestFinished(async () => {
		await pool.query('DROP SCHEMA sqlite_queue_corpus CASCADE');
	});
	await pool.query(
		'CREATE TABLE sqlite_queue_corpus.jobs (id integer PRIMARY KEY); ' +
			'CREATE TABLE sqlite_queue_corpus.claims ("jobId" integer PRIMARY KEY); ' +
			'INSERT INTO sqlite_queue_corpus.jobs VALUES (1), (2);',
	);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(pool, { schemaName: 'sqlite_queue_corpus' }),
	});
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-corpus-queue-'));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'queue.sqlite');
	const first = openSqliteDatabase(path);
	onTestFinished(() => first.close());
	first.exec(
		'CREATE TABLE jobs (id INTEGER PRIMARY KEY); CREATE TABLE claims ("jobId" INTEGER PRIMARY KEY); INSERT INTO jobs VALUES (1), (2)',
	);
	const second = openSqliteDatabase(path);
	onTestFinished(() => second.close());
	const one = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(first),
	});
	const two = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(second),
	});
	async function claim(tx: typeof one) {
		const taken = await tx.select('claims').columns(['jobId']).all();
		const [job] = await tx
			.select('jobs')
			.where(
				not(
					inArray(
						'id',
						taken.map(({ jobId }) => jobId),
					),
				),
			)
			.orderBy('id')
			.limit(1)
			.forUpdate()
			.skipLocked()
			.all();
		if (!job) throw new Error('Expected an unclaimed job.');
		await tx.insert('claims').values({ jobId: job.id }).execute();
		return job;
	}
	const pgRows = [
		await postgres.transaction(claim),
		await postgres.transaction(claim),
	];
	expect(pgRows).toStrictEqual([{ id: 1 }, { id: 2 }]);
	const transactions = new EventEmitter();
	const firstClaimed = once(transactions, 'claimed');
	const release = once(transactions, 'release');
	const firstTransaction = one.transaction(async (tx) => {
		const job = await claim(tx);
		transactions.emit('claimed');
		await release;
		return job;
	});
	onTestFinished(async () => {
		transactions.emit('release');
		await Promise.allSettled([firstTransaction]);
	});
	await Promise.race([firstClaimed, firstTransaction]);

	const secondTried = once(transactions, 'writerAdmission');
	const exec = second.exec.bind(second);
	vi.spyOn(second, 'exec').mockImplementation((sql) => {
		if (sql === 'BEGIN IMMEDIATE') transactions.emit('writerAdmission');
		exec(sql);
	});
	const secondStarted = vi.fn(claim);
	const secondTransaction = two.transaction(secondStarted, {
		lockTimeoutMs: 2000,
	});
	onTestFinished(async () => {
		transactions.emit('release');
		await Promise.allSettled([secondTransaction]);
	});
	await Promise.race([secondTried, secondTransaction]);
	expect(secondStarted).not.toHaveBeenCalled();
	transactions.emit('release');
	expect(
		await Promise.all([firstTransaction, secondTransaction]),
	).toStrictEqual(pgRows);
	expect(await one.select('claims').orderBy('jobId').all()).toStrictEqual([
		{ jobId: 1 },
		{ jobId: 2 },
	]);
});

it('enforces an inferred foreign primary key and its SET NULL actions on both engines', async (test) => {
	const definition = schema({
		employees: { id: { type: 'integer', primaryKey: true } },
		memos: {
			employee_id: ref('employees', {
				inverse: 'memo',
				unique: true,
				nullable: true,
				onDelete: 'SET NULL',
				onUpdate: 'SET NULL',
			}),
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const physical = createPgPhysicalModel({
		mode: 'logical',
		schema: 'pg_temp',
		model: definition.model,
	});
	for (const statement of generatePgDDL(physical))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	expect(
		database
			.prepare(
				"SELECT name FROM pragma_table_info('memos') WHERE pk > 0 ORDER BY pk",
			)
			.all()
			.map(({ name }) => name),
	).toStrictEqual(['employee_id']);
	const fixture = `INSERT INTO employees VALUES (1); INSERT INTO memos VALUES (1);`;
	await client.query(fixture);
	database.exec(fixture);
	for (const statement of [
		'INSERT INTO memos VALUES (NULL)',
		'DELETE FROM employees WHERE id = 1',
		'UPDATE employees SET id = 2 WHERE id = 1',
	]) {
		await expect(client.query(statement)).rejects.toMatchObject({
			code: '23502',
			table: 'memos',
			column: 'employee_id',
		});
		expect(() => database.exec(statement)).toThrow(
			'NOT NULL constraint failed: memos.employee_id',
		);
	}
	for (const [select, expected] of [
		['SELECT id FROM employees', [{ id: 1 }]],
		['SELECT employee_id FROM memos', [{ employee_id: 1 }]],
	] as const) {
		expect((await client.query(select)).rows).toStrictEqual(expected);
		expect(
			database
				.prepare(select)
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual(expected);
	}
});

it('preserves declared values and microsecond comparisons through typed writes and reads', async () => {
	const definition = schema({
		measurements: { reading: { type: 'number', dbType: 'double precision' } },
		payments: {
			id: { type: 'integer', primaryKey: true },
			active: 'boolean',
			day: 'date',
			civil: { type: 'timestamp', dbType: 'timestamp' },
			instant: 'timestamp',
			clock: 'time',
			lowest: 'bigint',
			highest: { type: 'bigint', js: 'string' },
			amount: { type: 'decimal', dbType: 'numeric(24,4)', nullable: true },
			bytes: { type: 'string', dbType: 'bytea' },
			uuid: 'uuid',
			tags: { type: 'text', dbType: 'text[]' },
			counts: { type: 'bigint', dbType: 'int8[]' },
			doc: 'jsonb',
			raw: { type: 'json', dbType: 'json' },
			remark: { type: 'text', nullable: true },
		},
	});
	const sqlite = openSqliteDatabase();
	onTestFinished(() => sqlite.close());
	const client = await (await getTestPool()).connect();
	try {
		vi.stubEnv('TZ', 'America/New_York');
		await client.query(`
			SET TIME ZONE 'UTC';
			CREATE TEMP TABLE measurements (reading double precision);
			CREATE TEMP TABLE payments (
				id integer PRIMARY KEY, active boolean, day date, civil timestamp, instant timestamptz,
				clock time, lowest bigint, highest bigint, amount numeric(24,4), bytes bytea, uuid uuid,
				tags text[], counts bigint[], doc jsonb, raw json, remark text
			);
		`);
		sqlite.exec(`
			CREATE TABLE measurements (reading REAL);
			CREATE TABLE payments (
				id INTEGER PRIMARY KEY, active boolean_integer, day date_text, civil timestamp_text,
				instant timestamptz_text, clock time_text, lowest BIGINT, highest BIGINT, amount decimal_text(24,4),
				bytes BLOB, uuid uuid_text, tags list_text_text, counts list_text_i8, doc jsonb_text, raw json_text, remark TEXT
			)
		`);
		const pg = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				schemaName: 'pg_temp',
			}),
		});
		const lite = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(sqlite),
		});
		const insertZero = lite.insert('measurements').values({ reading: -0 });
		expect(insertZero.dump().sql).toBe(
			'INSERT INTO "main"."measurements" ("reading") VALUES ($1)',
		);
		expect(insertZero.dump().params).toStrictEqual([0]);
		await insertZero.execute();
		await pg.insert('measurements').values({ reading: -0 }).execute();
		for (const db of [pg, lite]) {
			expect(await db.select('measurements').all()).toStrictEqual([
				{ reading: 0 },
			]);
		}
		const values = {
			id: 1,
			active: false,
			day: new Date('2026-03-08T02:00:00.000Z'),
			civil: param('2026-03-08T02:30:00.123456-07:00'),
			instant: param('2026-03-08T02:30:00.123456-07:00'),
			clock: '24:00',
			lowest: -9223372036854775808n,
			highest: 9223372036854775807n,
			amount: '12345678901234567890.12',
			bytes: Uint8Array.of(87, 0, 255, 42).subarray(1, 3),
			uuid: 'A0A0A0A0-0000-0000-0000-000000000001',
			tags: ['01', '', null, '{braces}', 'a,b'],
			counts: [-9223372036854775808n, null, 9223372036854775807n],
			doc: '[-0,-1e-500]',
			raw: '[-0]',
			remark: null,
		};
		const row = {
			id: 1,
			active: false,
			day: new Date('2026-03-07T05:00:00.000Z'),
			civil: new Date('2026-03-08T07:30:00.123Z'),
			instant: new Date('2026-03-08T09:30:00.123Z'),
			clock: '24:00:00',
			lowest: -9223372036854775808n,
			highest: '9223372036854775807',
			amount: '12345678901234567890.1200',
			bytes: Buffer.of(0, 255),
			uuid: 'a0a0a0a0-0000-0000-0000-000000000001',
			tags: ['01', '', null, '{braces}', 'a,b'],
			counts: [-9223372036854775808n, null, 9223372036854775807n],
			doc: [0, -0],
			raw: [-0],
			remark: null,
		};
		const sqliteInsert = lite.insert('payments').values(values);
		expect(sqliteInsert.dump().sql).toBe(
			'INSERT INTO "main"."payments" ("id", "active", "day", "civil", "instant", "clock", "lowest", "highest", "amount", "bytes", "uuid", "tags", "counts", "doc", "raw", "remark") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL)',
		);
		expect(sqliteInsert.dump().params).toStrictEqual([
			1n,
			0n,
			'2026-03-07',
			'2026-03-08T02:30:00.123456',
			'2026-03-08T09:30:00.123456Z',
			'24:00:00.000000',
			-9223372036854775808n,
			9223372036854775807n,
			'12345678901234567890.1200',
			Uint8Array.of(0, 255),
			'a0a0a0a0-0000-0000-0000-000000000001',
			'["01","",null,"{braces}","a,b"]',
			'["-9223372036854775808",null,"9223372036854775807"]',
			'[-0,-1e-500]',
			'[-0]',
		]);
		await sqliteInsert.execute();
		await pg.insert('payments').values(values).execute();
		const typedMembership = (db: typeof pg) =>
			db
				.select('payments')
				.where(inArray('lowest', [values.lowest]))
				.where(inArray('bytes', [values.bytes]));
		const sqliteMembership = typedMembership(lite);
		expect(sqliteMembership.dump().sql).toBe(
			'SELECT "payments".* FROM "main"."payments" WHERE "payments"."lowest" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) AND "payments"."bytes" IN (SELECT "unhex"("value") FROM "temp"."json_each"($2))',
		);
		expect(sqliteMembership.dump().params).toStrictEqual([
			'["-9223372036854775808"]',
			'["00ff"]',
		]);
		expect(await typedMembership(pg).all()).toStrictEqual([row]);
		expect(await sqliteMembership.all()).toStrictEqual([row]);
		for (const db of [pg, lite]) {
			expect(
				await db
					.select('payments')
					.where(gt('instant', param('2026-03-08T09:30:00.123455Z')))
					.all(),
			).toStrictEqual([row]);
			expect(
				await db
					.select('payments')
					.where(eq('day', values.day))
					.where(eq('uuid', values.uuid))
					.all(),
			).toStrictEqual([row]);
			expect(
				await db
					.select('payments')
					.where(eq('instant', param('2026-03-08T09:30:00.123455Z')))
					.all(),
			).toStrictEqual([]);
			const { lowest, highest } = db.tables.payments;
			expect(
				await db
					.select('payments')
					.columns([lowest.as('floor'), highest.as('ceiling')])
					.all(),
			).toStrictEqual([
				{ floor: -9223372036854775808n, ceiling: '9223372036854775807' },
			]);
		}
		expect(
			sqlite
				.prepare('SELECT day, civil, instant, clock FROM main.payments')
				.all(),
		).toEqual([
			{
				day: '2026-03-07',
				civil: '2026-03-08T02:30:00.123456',
				instant: '2026-03-08T09:30:00.123456Z',
				clock: '24:00:00.000000',
			},
		]);
		for (const [db, missingAmountSql] of [
			[
				pg,
				'SELECT payments.id FROM pg_temp.payments WHERE payments.amount IS NULL ORDER BY payments.id ASC',
			],
			[
				lite,
				'SELECT "payments"."id" FROM "main"."payments" WHERE "payments"."amount" IS NULL ORDER BY "payments"."id" ASC NULLS LAST',
			],
		] as const) {
			await db
				.insert('payments')
				.values({ ...values, id: 2, amount: null })
				.execute();
			const missingAmount = db
				.select('payments')
				.columns(['id'])
				.where(eq('amount', null))
				.orderBy('id');
			expect(missingAmount.dump().sql).toBe(missingAmountSql);
			expect(missingAmount.dump().params).toStrictEqual([]);
			expect(await missingAmount.all()).toStrictEqual([{ id: 2 }]);
		}
		for (const db of [pg, lite]) {
			const read = db.select('payments').columns(['id']);
			expect(await read.where(eq('amount', param(null))).all()).toStrictEqual(
				[],
			);
			expect(await read.orderBy('amount').all()).toStrictEqual([
				{ id: 1 },
				{ id: 2 },
			]);
		}
		for (const [db, postgres] of [
			[pg, true],
			[lite, false],
		] as const) {
			await db
				.insert('payments')
				.values({
					...values,
					id: 3,
					active: true,
					day: new Date('2026-03-08T07:00:00.000Z'),
					civil: param('2026-03-08T02:30:00.123457'),
					instant: param('2026-03-08T09:30:00.123457Z'),
					clock: '23:59:59.999999',
					highest: 9223372036854775806n,
					amount: '12345678901234567890.1201',
					uuid: 'b0a0a0a0-0000-0000-0000-000000000001',
					remark: 'done',
				})
				.execute();
			const payment = db
				.select('payments')
				.columns(['id'])
				.where(inArray('id', [1, 3]));
			for (const [key, direction, token, firstId, secondId] of [
				['active', 'asc', { active: false, id: 1 }, 1, 3],
				['day', 'asc', { day: '2026-03-07', id: 1 }, 1, 3],
				['civil', 'asc', { civil: '2026-03-08T02:30:00.123456', id: 1 }, 1, 3],
				[
					'instant',
					'asc',
					{
						instant: postgres
							? '2026-03-08T09:30:00.123456+00:00'
							: '2026-03-08T09:30:00.123456Z',
						id: 1,
					},
					1,
					3,
				],
				[
					'clock',
					'desc',
					{ clock: postgres ? '24:00:00' : '24:00:00.000000', id: 1 },
					1,
					3,
				],
				[
					'highest',
					'desc',
					['bigint-v1', { highest: '9223372036854775807', id: 1 }, ['highest']],
					1,
					3,
				],
				['amount', 'asc', { amount: '12345678901234567890.1200', id: 1 }, 1, 3],
				[
					'uuid',
					'asc',
					{ uuid: 'a0a0a0a0-0000-0000-0000-000000000001', id: 1 },
					1,
					3,
				],
				['remark', 'asc', { remark: 'done', id: 3 }, 3, 1],
			] as const) {
				const read = payment.orderBy(key, direction).orderBy('id', 'desc');
				const first = await read.cursorPaginate({ limit: 1 });
				expect(first.data, key).toStrictEqual([{ id: firstId }]);
				expect(first.nextCursor, key).toBe(
					Buffer.from(JSON.stringify(token)).toString('base64'),
				);
				if (key === 'instant') vi.stubEnv('TZ', 'UTC');
				try {
					const resumed = await read.cursorPaginate({
						limit: 1,
						cursor: first.nextCursor,
					});
					expect(resumed.data, key).toStrictEqual([{ id: secondId }]);
				} finally {
					if (key === 'instant') vi.stubEnv('TZ', 'America/New_York');
				}
			}
			await db
				.insert('measurements')
				.values([
					{ reading: 1.0000000000000002 },
					{ reading: 1.0000000000000004 },
				])
				.execute();
			const ordered = db
				.select('measurements')
				.where(gt('reading', 1))
				.orderBy('reading');
			const first = await ordered.cursorPaginate({ limit: 1 });
			expect(first.data).toStrictEqual([{ reading: 1.0000000000000002 }]);
			expect(first.nextCursor).toBe(
				Buffer.from('{"reading":1.0000000000000002}').toString('base64'),
			);
			expect(
				(await ordered.cursorPaginate({ limit: 1, cursor: first.nextCursor }))
					.data,
			).toStrictEqual([{ reading: 1.0000000000000004 }]);
			await expect(payment.orderBy('bytes').cursorPaginate()).rejects.toThrow(
				'No exact cursor transport',
			);
		}
		await expect(
			lite.select('payments').orderBy('doc').cursorPaginate(),
		).rejects.toThrow('Ordering of JSONB document "doc"');
	} finally {
		vi.unstubAllEnvs();
		client.release(true);
	}
});

it('reads JSON paths of joined and named sources and uses extracted text as a key on both engines', async (test) => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		customers: { id, name: 'text', profile: { type: 'jsonb', nullable: true } },
		orders: {
			id,
			customerId: ref('customers', { as: 'customer', inverse: 'orders' }),
			details: { type: 'jsonb', nullable: true },
			tags: { type: 'text', dbType: 'text[]', nullable: true },
		},
	});
	const fixture = `INSERT INTO customers VALUES
			(1, 'Ada', '{"address":{"city":"Paris"},"level":1,"tags":["new","vip"]}'),
			(2, 'Bea', '{"address":{"city":"Évry"},"level":1.0,"tags":[]}'),
			(3, 'Cid', '{"address":{"city":null},"level":9007199254740993}'),
			(4, 'Dan', NULL), (5, 'Eve', '{"level":9}'),
			(6, 'Fay', '{"address":{"city":"paris"},"level":10,"tags":["old"]}');
		INSERT INTO orders (id, "customerId", details) VALUES (1, 1, '{"city":"Lyon"}'), (2, 1, '{"city":"Paris"}'),
			(3, 2, '{"city":""}'), (4, 3, NULL), (5, 4, '{"city":null}'), (6, 6, '{"city":"lyon"}');`;
	const city = <const C extends string>(column: C) =>
		op('->>', op('->', exprRef(column), literal('address')), literal('city'));
	const text = <const C extends string>(column: C, key: string) =>
		op('->>', exprRef(column), literal(key));
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const physical = createPgPhysicalModel({
		mode: 'logical',
		schema: 'pg_temp',
		model: definition.model,
	});
	for (const statement of generatePgDDL(physical))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	await client.query(fixture);
	database.exec(fixture);
	await client.query("UPDATE orders SET tags = '{gift}' WHERE id < 3");
	database.exec(`UPDATE orders SET tags = '["gift"]' WHERE id < 3`);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const cases = [
			[
				orm
					.select('orders')
					.join('customer', { as: 'buyer' })
					.columns([
						exprRef('orders.id').as('id'),
						city('buyer.profile').as('city'),
						text('orders.details', 'city').as('sentTo'),
					])
					.where(text('buyer.profile', 'level').eq('1'))
					.orderBy('orders.id'),
				{
					PostgreSQL: `SELECT orders.id AS id, (buyer.profile -> 'address') ->> 'city' AS city, orders.details ->> 'city' AS "sentTo" FROM pg_temp.orders JOIN pg_temp.customers AS buyer ON orders."customerId" = buyer.id WHERE (buyer.profile ->> 'level') = $1 ORDER BY orders.id ASC`,
					SQLite: `SELECT "orders"."id" AS "id", "dbsp_jsonb_text"("dbsp_jsonb_extract"("buyer"."profile", 'address'), 'city') AS "city", "dbsp_jsonb_text"("orders"."details", 'city') AS "sentTo" FROM "main"."orders" JOIN "main"."customers" AS "buyer" ON "orders"."customerId" = "buyer"."id" WHERE "dbsp_jsonb_text"("buyer"."profile", 'level') = $1 ORDER BY "orders"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: ['1'], SQLite: ['1'] },
				[
					{ id: 1, city: 'Paris', sentTo: 'Lyon' },
					{ id: 2, city: 'Paris', sentTo: 'Paris' },
				],
			],
			[
				orm
					.select('orders')
					.join('customer', { as: 'buyer' })
					.columns([
						exprRef('orders.id').as('id'),
						fn(
							'coalesce',
							city('buyer.profile'),
							text('details', 'city'),
							literal('none'),
						).as('city'),
					])
					.orderBy(city('buyer.profile'), 'desc')
					.orderBy('orders.id'),
				{
					PostgreSQL: `SELECT orders.id AS id, COALESCE((buyer.profile -> 'address') ->> 'city', details ->> 'city', 'none') AS city FROM pg_temp.orders JOIN pg_temp.customers AS buyer ON orders."customerId" = buyer.id ORDER BY (buyer.profile -> 'address') ->> 'city' DESC, orders.id ASC`,
					SQLite: `SELECT "orders"."id" AS "id", COALESCE("dbsp_jsonb_text"("dbsp_jsonb_extract"("buyer"."profile", 'address'), 'city'), "dbsp_jsonb_text"("details", 'city'), 'none') AS "city" FROM "main"."orders" JOIN "main"."customers" AS "buyer" ON "orders"."customerId" = "buyer"."id" ORDER BY "dbsp_jsonb_text"("dbsp_jsonb_extract"("buyer"."profile", 'address'), 'city') DESC NULLS FIRST, "orders"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ id: 4, city: 'none' },
					{ id: 5, city: 'none' },
					{ id: 3, city: 'Évry' },
					{ id: 6, city: 'paris' },
					{ id: 1, city: 'Paris' },
					{ id: 2, city: 'Paris' },
				],
			],
			[
				orm
					.select('orders')
					.join('customer', { as: 'buyer' })
					.columns([
						exprRef('buyer.name').as('name'),
						fn('count', text('orders.details', 'city')).as('n'),
						fn('max', text('orders.details', 'city')).as('last'),
					])
					.groupBy(['buyer.name'])
					.having(fn('count', text('orders.details', 'city')).gt(0))
					.orderBy('buyer.name'),
				{
					PostgreSQL: `SELECT buyer.name AS name, count(orders.details ->> 'city') AS n, max(orders.details ->> 'city') AS last FROM pg_temp.orders JOIN pg_temp.customers AS buyer ON orders."customerId" = buyer.id GROUP BY buyer.name HAVING count(orders.details ->> 'city') > $1 ORDER BY buyer.name ASC`,
					SQLite: `SELECT "buyer"."name" AS "name", "count"("dbsp_jsonb_text"("orders"."details", 'city')) AS "n", "max"("dbsp_jsonb_text"("orders"."details", 'city')) AS "last" FROM "main"."orders" JOIN "main"."customers" AS "buyer" ON "orders"."customerId" = "buyer"."id" GROUP BY "buyer"."name" HAVING "count"("dbsp_jsonb_text"("orders"."details", 'city')) > $1 ORDER BY "buyer"."name" ASC NULLS LAST`,
				},
				{ PostgreSQL: [0], SQLite: [0n] },
				[
					{ name: 'Ada', n: 2n, last: 'Paris' },
					{ name: 'Bea', n: 1n, last: '' },
					{ name: 'Fay', n: 1n, last: 'lyon' },
				],
			],
			[
				orm
					.withCte('places')
					.as(
						orm
							.select('orders')
							.join('customer', { as: 'buyer' })
							.columns([city('buyer.profile').as('city')]),
					)
					.query((read) =>
						read
							.select('places')
							.columns(['city', count().as('n')])
							.groupBy(['city'])
							.orderBy('city'),
					),
				{
					PostgreSQL: `WITH places AS (SELECT (buyer.profile -> 'address') ->> 'city' AS city FROM pg_temp.orders JOIN pg_temp.customers AS buyer ON orders."customerId" = buyer.id) SELECT places.city, count(*) AS n FROM places GROUP BY places.city ORDER BY places.city ASC`,
					SQLite: `WITH "places" AS (SELECT "dbsp_jsonb_text"("dbsp_jsonb_extract"("buyer"."profile", 'address'), 'city') AS "city" FROM "main"."orders" JOIN "main"."customers" AS "buyer" ON "orders"."customerId" = "buyer"."id") SELECT "places"."city", "count"(*) AS "n" FROM "places" GROUP BY "places"."city" ORDER BY "places"."city" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ city: 'Paris', n: 2n },
					{ city: 'paris', n: 1n },
					{ city: 'Évry', n: 1n },
					{ city: null, n: 2n },
				],
			],
			[
				orm
					.withCte('people')
					.as(orm.select('customers').columns(['id', 'profile']))
					.query((read) =>
						read
							.select('people')
							.columns(['id', fn('lower', city('profile')).as('city')])
							.where(fn('lower', city('profile')).eq('paris'))
							.orderBy(city('profile'))
							.orderBy('id'),
					),
				{
					PostgreSQL: `WITH people AS (SELECT customers.id, customers.profile FROM pg_temp.customers) SELECT people.id, lower((profile -> 'address') ->> 'city') AS city FROM people WHERE lower((people.profile -> 'address') ->> 'city') = $1 ORDER BY (profile -> 'address') ->> 'city' ASC, people.id ASC`,
					SQLite: `WITH "people" AS (SELECT "customers"."id", "customers"."profile" FROM "main"."customers") SELECT "people"."id", "lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("profile", 'address'), 'city')) AS "city" FROM "people" WHERE "lower"("dbsp_jsonb_text"("dbsp_jsonb_extract"("people"."profile", 'address'), 'city')) = $1 ORDER BY "dbsp_jsonb_text"("dbsp_jsonb_extract"("profile", 'address'), 'city') ASC NULLS LAST, "people"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: ['paris'], SQLite: ['paris'] },
				[
					{ id: 1, city: 'paris' },
					{ id: 6, city: 'paris' },
				],
			],
			[
				orm
					.withCte('people')
					.as(
						orm
							.select('customers')
							.columns([
								'id',
								op('->', exprRef('profile'), literal('address')).as('address'),
							]),
					)
					.query(() =>
						orm
							.select('orders')
							.join('people', {
								as: 'who',
								on: eq('orders.customerId', exprRef('who.id')),
							})
							.columns([
								exprRef('orders.id').as('id'),
								fn('coalesce', text('who.address', 'city'), literal('none')).as(
									'city',
								),
							])
							.orderBy('orders.id'),
					),
				{
					PostgreSQL: `WITH people AS (SELECT customers.id, profile -> 'address' AS address FROM pg_temp.customers) SELECT orders.id AS id, COALESCE(who.address ->> 'city', 'none') AS city FROM pg_temp.orders JOIN people AS who ON orders."customerId" = who.id ORDER BY orders.id ASC`,
					SQLite: `WITH "people" AS (SELECT "customers"."id", "dbsp_jsonb_extract"("profile", 'address') AS "address" FROM "main"."customers") SELECT "orders"."id" AS "id", COALESCE("dbsp_jsonb_text"("who"."address", 'city'), 'none') AS "city" FROM "main"."orders" JOIN "people" AS "who" ON "orders"."customerId" = "who"."id" ORDER BY "orders"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ id: 1, city: 'Paris' },
					{ id: 2, city: 'Paris' },
					{ id: 3, city: 'Évry' },
					{ id: 4, city: 'none' },
					{ id: 5, city: 'none' },
					{ id: 6, city: 'paris' },
				],
			],
			[
				orm
					.select('customers')
					.columns([
						op(
							'->>',
							op('->', exprRef('profile'), literal('tags')),
							literal(-1),
						).as('value'),
					])
					.union(
						orm
							.select('orders')
							.join('customer', { as: 'buyer' })
							.columns([text('buyer.profile', 'level').as('value')]),
					)
					.orderBy('value'),
				{
					PostgreSQL: `SELECT (profile -> 'tags') ->> -1 AS value FROM pg_temp.customers UNION SELECT buyer.profile ->> 'level' AS value FROM pg_temp.orders JOIN pg_temp.customers AS buyer ON orders."customerId" = buyer.id ORDER BY value ASC`,
					SQLite: `SELECT "dbsp_jsonb_text"("dbsp_jsonb_extract"("profile", 'tags'), -1) AS "value" FROM "main"."customers" UNION SELECT "dbsp_jsonb_text"("buyer"."profile", 'level') AS "value" FROM "main"."orders" JOIN "main"."customers" AS "buyer" ON "orders"."customerId" = "buyer"."id" ORDER BY 1 ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ value: '1' },
					{ value: '1.0' },
					{ value: '10' },
					{ value: '9007199254740993' },
					{ value: 'old' },
					{ value: 'vip' },
					{ value: null },
				],
			],
			[
				orm
					.select('orders')
					.join('customer', { as: 'buyer' })
					.columns([city('buyer.profile').as('city')])
					.distinct()
					.orderBy('city'),
				{
					PostgreSQL: `SELECT DISTINCT (buyer.profile -> 'address') ->> 'city' AS city FROM pg_temp.orders JOIN pg_temp.customers AS buyer ON orders."customerId" = buyer.id ORDER BY city ASC`,
					SQLite: `SELECT DISTINCT "dbsp_jsonb_text"("dbsp_jsonb_extract"("buyer"."profile", 'address'), 'city') AS "city" FROM "main"."orders" JOIN "main"."customers" AS "buyer" ON "orders"."customerId" = "buyer"."id" ORDER BY "dbsp_jsonb_text"("dbsp_jsonb_extract"("buyer"."profile", 'address'), 'city') ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ city: 'Paris' },
					{ city: 'paris' },
					{ city: 'Évry' },
					{ city: null },
				],
			],
			[
				orm
					.select('orders')
					.columns(['id', text('details', 'city').as('city')])
					.include('customer', {
						join: 'left',
						select: { type: 'fields', fields: ['name'] },
					})
					.where(text('details', 'city').eq('Paris')),
				{
					PostgreSQL: `SELECT orders.id, details ->> 'city' AS city, customer.name AS "customer.name", customer.id AS __dbsp_presence_customer FROM pg_temp.orders LEFT JOIN pg_temp.customers AS customer ON orders."customerId" = customer.id WHERE (orders.details ->> 'city') = $1`,
					SQLite: `SELECT "orders"."id", "dbsp_jsonb_text"("details", 'city') AS "city", "customer"."name" AS "customer.name", "customer"."id" AS "__dbsp_presence_customer" FROM "main"."orders" LEFT JOIN "main"."customers" AS "customer" ON "orders"."customerId" = "customer"."id" WHERE "dbsp_jsonb_text"("orders"."details", 'city') = $1`,
				},
				{ PostgreSQL: ['Paris'], SQLite: ['Paris'] },
				[{ id: 2, city: 'Paris', customer: { name: 'Ada' } }],
			],
			[
				orm.nql`customers | select profile ->> 'level' as level | bind levels
levels | group by level | select level, count(*) as n | order by level`,
				{
					PostgreSQL:
						'WITH levels AS (SELECT customers.profile ->> $1 AS level FROM pg_temp.customers) SELECT levels.level, count(*) AS n FROM levels GROUP BY levels.level ORDER BY levels.level ASC',
					SQLite:
						'WITH "levels" AS (SELECT "dbsp_jsonb_text"("customers"."profile", $1) AS "level" FROM "main"."customers") SELECT "levels"."level", "count"(*) AS "n" FROM "levels" GROUP BY "levels"."level" ORDER BY "levels"."level" ASC NULLS LAST',
				},
				{ PostgreSQL: ['level'], SQLite: ['level'] },
				[
					{ level: '1', n: 1n },
					{ level: '1.0', n: 1n },
					{ level: '10', n: 1n },
					{ level: '9', n: 1n },
					{ level: '9007199254740993', n: 1n },
					{ level: null, n: 1n },
				],
			],
			[
				orm.nql`orders | group by customerId | select customerId, max(details ->> 'city') as last | order by customerId`,
				{
					PostgreSQL:
						'SELECT orders."customerId", max(orders.details ->> $1) AS last FROM pg_temp.orders GROUP BY orders."customerId" ORDER BY orders."customerId" ASC',
					SQLite:
						'SELECT "orders"."customerId", "max"("dbsp_jsonb_text"("orders"."details", $1)) AS "last" FROM "main"."orders" GROUP BY "orders"."customerId" ORDER BY "orders"."customerId" ASC NULLS LAST',
				},
				{ PostgreSQL: ['city'], SQLite: ['city'] },
				[
					{ customerId: 1, last: 'Paris' },
					{ customerId: 2, last: '' },
					{ customerId: 3, last: null },
					{ customerId: 4, last: null },
					{ customerId: 6, last: 'lyon' },
				],
			],
			[
				orm
					.select('customers')
					.join('orders', {
						as: 'sent',
						on: and(
							eq('sent.customerId', exprRef('customers.id')),
							op('=', text('sent.details', 'city'), literal('Lyon')),
						),
					})
					.columns([exprRef('customers.id').as('id')])
					.where(
						op('@>', exprRef('sent.tags'), cast(param(['gift']), 'text[]')),
					)
					.where(
						op(
							'@>',
							exprRef('customers.profile'),
							cast(param('{"level":1}'), 'jsonb'),
						),
					)
					.where(
						boolFn('jsonb_exists', exprRef('sent.details'), param('city')),
					),
				{
					PostgreSQL: `SELECT customers.id AS id FROM pg_temp.customers JOIN pg_temp.orders AS sent ON sent."customerId" = customers.id AND (sent.details ->> 'city') = 'Lyon' WHERE sent.tags @> CAST($1 AS text[]) AND customers.profile @> CAST($2 AS jsonb) AND jsonb_exists(sent.details, $3)`,
					SQLite: `SELECT "customers"."id" AS "id" FROM "main"."customers" JOIN "main"."orders" AS "sent" ON "sent"."customerId" = "customers"."id" AND "dbsp_jsonb_text"("sent"."details", 'city') = 'Lyon' WHERE "iif"("sent"."tags" IS NULL OR $1 IS NULL, NULL, NOT (EXISTS (SELECT 1 FROM "temp"."json_each"($1) AS "__dbsp_list_request" WHERE NOT (EXISTS (SELECT 1 FROM "temp"."json_each"("sent"."tags") AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value"))))) AND "dbsp_jsonb_contains"("customers"."profile", $2) AND "iif"("sent"."details" IS NULL OR $3 IS NULL, NULL, CASE WHEN "json_type"("sent"."details") = 'object' THEN EXISTS (SELECT 1 FROM "temp"."json_each"("sent"."details") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."key" = $3) ELSE EXISTS (SELECT 1 FROM "temp"."json_each"("sent"."details") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."type" = 'text' AND "__dbsp_document_item"."value" = $3) END)`,
				},
				{
					PostgreSQL: [['gift'], '{"level":1}', 'city'],
					SQLite: ['["gift"]', '{"level":1}', 'city'],
				},
				[{ id: 1 }],
			],
			[
				orm
					.select('customers')
					.join('orders', { as: 'sent', type: 'left' })
					.columns([
						exprRef('customers.id').as('id'),
						op('->', exprRef('customers.profile'), literal('address')).as(
							'address',
						),
						text('sent.details', 'city').as('sentTo'),
					])
					.orderBy('customers.id')
					.orderBy('sent.id'),
				{
					PostgreSQL: `SELECT customers.id AS id, customers.profile -> 'address' AS address, sent.details ->> 'city' AS "sentTo" FROM pg_temp.customers LEFT JOIN pg_temp.orders AS sent ON customers.id = sent."customerId" ORDER BY customers.id ASC, sent.id ASC`,
					SQLite: `SELECT "customers"."id" AS "id", "dbsp_jsonb_extract"("customers"."profile", 'address') AS "address", "dbsp_jsonb_text"("sent"."details", 'city') AS "sentTo" FROM "main"."customers" LEFT JOIN "main"."orders" AS "sent" ON "customers"."id" = "sent"."customerId" ORDER BY "customers"."id" ASC NULLS LAST, "sent"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ id: 1, address: { city: 'Paris' }, sentTo: 'Lyon' },
					{ id: 1, address: { city: 'Paris' }, sentTo: 'Paris' },
					{ id: 2, address: { city: 'Évry' }, sentTo: '' },
					{ id: 3, address: { city: null }, sentTo: null },
					{ id: 4, address: null, sentTo: null },
					{ id: 5, address: null, sentTo: null },
					{ id: 6, address: { city: 'paris' }, sentTo: 'lyon' },
				],
			],
			[
				orm
					.select('customers')
					.join('orders', { as: 'sent' })
					.columns([exprRef('sent.id').as('id')])
					.where({
						kind: 'comparison',
						field: 'sent.details',
						jsonPath: ['city'],
						jsonMode: 'text',
						operator: 'eq',
						value: 'Paris',
					})
					.where({
						kind: 'like',
						field: 'sent.details',
						jsonPath: ['city'],
						pattern: 'P%',
					})
					.where({
						kind: 'jsonContains',
						field: 'sent.details',
						value: { city: 'Paris' },
					})
					.where({ kind: 'jsonExists', field: 'sent.details', key: 'city' })
					.where({
						kind: 'range',
						field: 'sent.tags',
						operator: 'contains',
						operandRole: 'array',
						value: ['gift'],
					}),
				{
					PostgreSQL:
						'SELECT sent.id AS id FROM pg_temp.customers JOIN pg_temp.orders AS sent ON customers.id = sent."customerId" WHERE (sent.details ->> $1) = $2 AND sent.details ->> $3 LIKE $4 AND sent.details @> $5 AND sent.details ? $6 AND sent.tags @> $7',
					SQLite: `SELECT "sent"."id" AS "id" FROM "main"."customers" JOIN "main"."orders" AS "sent" ON "customers"."id" = "sent"."customerId" WHERE "dbsp_jsonb_text"("sent"."details", $1) = $2 AND "glob"($4, "dbsp_jsonb_text"("sent"."details", $3)) AND "dbsp_jsonb_contains"("sent"."details", $5) AND "iif"("sent"."details" IS NULL OR $6 IS NULL, NULL, CASE WHEN "json_type"("sent"."details") = 'object' THEN EXISTS (SELECT 1 FROM "temp"."json_each"("sent"."details") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."key" = $6) ELSE EXISTS (SELECT 1 FROM "temp"."json_each"("sent"."details") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."type" = 'text' AND "__dbsp_document_item"."value" = $6) END) AND "iif"("sent"."tags" IS NULL OR $7 IS NULL, NULL, NOT (EXISTS (SELECT 1 FROM "temp"."json_each"($7) AS "__dbsp_list_request" WHERE NOT (EXISTS (SELECT 1 FROM "temp"."json_each"("sent"."tags") AS "__dbsp_list_item" WHERE "__dbsp_list_item"."value" = "__dbsp_list_request"."value")))))`,
				},
				{
					PostgreSQL: [
						'city',
						'Paris',
						'city',
						'P%',
						{ city: 'Paris' },
						'city',
						['gift'],
					],
					SQLite: [
						'city',
						'Paris',
						'city',
						'P*',
						'{"city":"Paris"}',
						'city',
						'["gift"]',
					],
				},
				[{ id: 2 }],
			],
			[
				orm
					.withCte('people')
					.as(orm.select('customers').columns(['id', 'profile']))
					.query(() =>
						orm
							.select('orders')
							.join('people', {
								as: 'who',
								on: and(
									eq('orders.customerId', exprRef('who.id')),
									op('=', text('who.profile', 'level'), literal('10')),
								),
							})
							.columns([exprRef('orders.id').as('id')]),
					),
				{
					PostgreSQL: `WITH people AS (SELECT customers.id, customers.profile FROM pg_temp.customers) SELECT orders.id AS id FROM pg_temp.orders JOIN people AS who ON orders."customerId" = who.id AND (who.profile ->> 'level') = '10'`,
					SQLite: `WITH "people" AS (SELECT "customers"."id", "customers"."profile" FROM "main"."customers") SELECT "orders"."id" AS "id" FROM "main"."orders" JOIN "people" AS "who" ON "orders"."customerId" = "who"."id" AND "dbsp_jsonb_text"("who"."profile", 'level') = '10'`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 6 }],
			],
			[
				orm
					.select('customers')
					.columns(['id'])
					.orderBy(text('profile', 'level')),
				{
					PostgreSQL: `SELECT customers.id FROM pg_temp.customers ORDER BY profile ->> 'level' ASC`,
					SQLite: `SELECT "customers"."id" FROM "main"."customers" ORDER BY "dbsp_jsonb_text"("profile", 'level') ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 1 }, { id: 2 }, { id: 6 }, { id: 5 }, { id: 3 }, { id: 4 }],
			],
			[
				orm
					.select('orders')
					.columns([fn('min', text('details', 'city')).as('first')])
					.where(gt('id', 3)),
				{
					PostgreSQL: `SELECT min(details ->> 'city') AS first FROM pg_temp.orders WHERE orders.id > $1`,
					SQLite: `SELECT "min"("dbsp_jsonb_text"("details", 'city')) AS "first" FROM "main"."orders" WHERE "orders"."id" > $1`,
				},
				{ PostgreSQL: [3], SQLite: [3n] },
				[{ first: 'lyon' }],
			],
			[
				orm.nql`orders | where id < 3 | select min(details ->> 'city') as first`,
				{
					PostgreSQL:
						'SELECT min(orders.details ->> $1) AS first FROM pg_temp.orders WHERE orders.id < $2',
					SQLite:
						'SELECT "min"("dbsp_jsonb_text"("orders"."details", $1)) AS "first" FROM "main"."orders" WHERE "orders"."id" < $2',
				},
				{ PostgreSQL: ['city', 3], SQLite: ['city', 3n] },
				[{ first: 'Lyon' }],
			],
			[
				orm
					.withCte('levels')
					.as(
						orm.select('orders').columns([text('details', 'city').as('city')]),
					)
					.query((read) =>
						read.select('levels').columns([count(distinct('city')).as('n')]),
					),
				{
					PostgreSQL: `WITH levels AS (SELECT details ->> 'city' AS city FROM pg_temp.orders) SELECT count(DISTINCT levels.city) AS n FROM levels`,
					SQLite: `WITH "levels" AS (SELECT "dbsp_jsonb_text"("details", 'city') AS "city" FROM "main"."orders") SELECT "count"(DISTINCT "levels"."city") AS "n" FROM "levels"`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ n: 4n }],
			],
			[
				orm
					.select('customers')
					.columns([
						op('->>', exprRef('profile'), param(1)).as('key'),
						op(
							'->>',
							op('->', exprRef('profile'), literal('tags')),
							param(1),
						).as('bound'),
						op(
							'->>',
							op('->', exprRef('profile'), literal('tags')),
							literal(1),
						).as('element'),
					])
					.where(eq('id', 1)),
				{
					PostgreSQL: `SELECT profile ->> $1 AS key, (profile -> 'tags') ->> $2 AS bound, (profile -> 'tags') ->> 1 AS element FROM pg_temp.customers WHERE customers.id = $3`,
					SQLite: `SELECT "dbsp_jsonb_text"("profile", $1) AS "key", "dbsp_jsonb_text"("dbsp_jsonb_extract"("profile", 'tags'), $2) AS "bound", "dbsp_jsonb_text"("dbsp_jsonb_extract"("profile", 'tags'), 1) AS "element" FROM "main"."customers" WHERE "customers"."id" = $3`,
				},
				{ PostgreSQL: [1, 1, 1], SQLite: ['1', '1', 1n] },
				[{ key: null, bound: null, element: 'vip' }],
			],
		] as const;
		for (const [query, sql, params, rows] of cases) {
			expect(query.dump()).toMatchObject({
				sql: sql[engine],
				params: params[engine],
			});
			expect(await query.all(), sql[engine]).toStrictEqual(rows);
		}
	}
});

it('chooses whole JSONB documents with COALESCE and CASE on both engines', async (test) => {
	const definition = schema({
		notes: {
			id: { type: 'integer', primaryKey: true },
			body: { type: 'jsonb', nullable: true },
			draft: { type: 'jsonb', nullable: true },
		},
		sources: { id: { type: 'integer', primaryKey: true }, kind: 'jsonb' },
	});
	const fixture = `INSERT INTO notes VALUES (1, '{"a":1.0}', '{"b":2}'), (2, NULL, '{"b":[1]}'),
		(3, 'null', '{"b":3}'), (4, NULL, NULL);
		INSERT INTO sources VALUES (1, '{"k":"on"}'), (3, '{"k":"off","b":1}'), (5, '{"b":3.0}');`;
	const missing = cast(param('{"none":true}'), 'jsonb');
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const physical = createPgPhysicalModel({
		mode: 'logical',
		schema: 'pg_temp',
		model: definition.model,
	});
	for (const statement of generatePgDDL(physical))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	await client.query(fixture);
	database.exec(fixture);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const cases = [
			[
				orm
					.select('notes')
					.columns([
						'id',
						fn(
							'coalesce',
							exprRef('body'),
							op('->', exprRef('draft'), literal('b')),
							missing,
						).as('value'),
					])
					.orderBy('id'),
				{
					PostgreSQL: `SELECT notes.id, COALESCE(body, draft -> 'b', CAST($1 AS jsonb)) AS value FROM pg_temp.notes ORDER BY notes.id ASC`,
					SQLite: `SELECT "notes"."id", COALESCE("notes"."body", "dbsp_jsonb_extract"("draft", 'b'), $1) AS "value" FROM "main"."notes" ORDER BY "notes"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: ['{"none":true}'], SQLite: ['{"none":true}'] },
				[
					{ id: 1, value: { a: 1 } },
					{ id: 2, value: [1] },
					{ id: 3, value: null },
					{ id: 4, value: { none: true } },
				],
			],
			[
				orm
					.select('notes')
					.columns([
						'id',
						fn('coalesce', exprRef('body'), param({ c: 1 }), literal('[]')).as(
							'value',
						),
					])
					.orderBy('id'),
				{
					PostgreSQL: `SELECT notes.id, COALESCE(body, $1, '[]') AS value FROM pg_temp.notes ORDER BY notes.id ASC`,
					SQLite: `SELECT "notes"."id", COALESCE("notes"."body", $1, '[]') AS "value" FROM "main"."notes" ORDER BY "notes"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [{ c: 1 }], SQLite: ['{"c":1}'] },
				[
					{ id: 1, value: { a: 1 } },
					{ id: 2, value: { c: 1 } },
					{ id: 3, value: null },
					{ id: 4, value: { c: 1 } },
				],
			],
			[
				orm
					.select('notes')
					.columns([
						'id',
						caseWhen(gt('id', 2), exprRef('draft'))
							.else(literal('{"old":true}'))
							.as('value'),
					])
					.orderBy('id'),
				{
					PostgreSQL: `SELECT notes.id, CASE WHEN notes.id > $1 THEN draft ELSE '{"old":true}' END AS value FROM pg_temp.notes ORDER BY notes.id ASC`,
					SQLite: `SELECT "notes"."id", CASE WHEN "notes"."id" > $1 THEN "notes"."draft" ELSE '{"old":true}' END AS "value" FROM "main"."notes" ORDER BY "notes"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [2], SQLite: [2n] },
				[
					{ id: 1, value: { old: true } },
					{ id: 2, value: { old: true } },
					{ id: 3, value: { b: 3 } },
					{ id: 4, value: null },
				],
			],
			[
				orm
					.select('notes')
					.columns([
						missing.as('value'),
						fn('count', fn('coalesce', exprRef('body'), exprRef('draft'))).as(
							'n',
						),
					]),
				{
					PostgreSQL:
						'SELECT CAST($1 AS jsonb) AS value, count(COALESCE(body, draft)) AS n FROM pg_temp.notes',
					SQLite:
						'SELECT $1 AS "value", "count"(COALESCE("notes"."body", "notes"."draft")) AS "n" FROM "main"."notes"',
				},
				{ PostgreSQL: ['{"none":true}'], SQLite: ['{"none":true}'] },
				[{ value: { none: true }, n: 3n }],
			],
			[
				orm
					.withCte('current')
					.as(
						orm
							.select('notes')
							.columns([
								'id',
								fn('coalesce', exprRef('body'), exprRef('draft')).as('value'),
							]),
					)
					.query((read) =>
						read
							.select('current')
							.columns([
								'id',
								op('->>', exprRef('value'), literal('b')).as('b'),
							])
							.where(boolFn('jsonb_exists', exprRef('value'), param('b'))),
					),
				{
					PostgreSQL: `WITH current AS (SELECT notes.id, COALESCE(body, draft) AS value FROM pg_temp.notes) SELECT current.id, value ->> 'b' AS b FROM current WHERE jsonb_exists(current.value, $1)`,
					SQLite: `WITH "current" AS (SELECT "notes"."id", COALESCE("notes"."body", "notes"."draft") AS "value" FROM "main"."notes") SELECT "current"."id", "dbsp_jsonb_text"("value", 'b') AS "b" FROM "current" WHERE (WITH "__dbsp_document_source" AS MATERIALIZED (SELECT "current"."value" AS "document") SELECT "iif"("__dbsp_document_source"."document" IS NULL OR $1 IS NULL, NULL, CASE WHEN "json_type"("__dbsp_document_source"."document") = 'object' THEN EXISTS (SELECT 1 FROM "temp"."json_each"("__dbsp_document_source"."document") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."key" = $1) ELSE EXISTS (SELECT 1 FROM "temp"."json_each"("__dbsp_document_source"."document") AS "__dbsp_document_item" WHERE "__dbsp_document_item"."type" = 'text' AND "__dbsp_document_item"."value" = $1) END) FROM "__dbsp_document_source")`,
				},
				{ PostgreSQL: ['b'], SQLite: ['b'] },
				[{ id: 2, b: '[1]' }],
			],
			[
				orm.nql`notes | select id, coalesce(body, '{}') as value, case when id = 1 then body else draft end as picked | order by id`,
				{
					PostgreSQL:
						'SELECT notes.id, COALESCE(notes.body, $1) AS value, CASE WHEN notes.id = $2 THEN notes.body ELSE notes.draft END AS picked FROM pg_temp.notes ORDER BY notes.id ASC',
					SQLite:
						'SELECT "notes"."id", COALESCE("notes"."body", $1) AS "value", CASE WHEN "notes"."id" = $2 THEN "notes"."body" ELSE "notes"."draft" END AS "picked" FROM "main"."notes" ORDER BY "notes"."id" ASC NULLS LAST',
				},
				{ PostgreSQL: ['{}', 1], SQLite: ['{}', 1n] },
				[
					{ id: 1, value: { a: 1 }, picked: { a: 1 } },
					{ id: 2, value: {}, picked: { b: [1] } },
					{ id: 3, value: null, picked: { b: 3 } },
					{ id: 4, value: {}, picked: null },
				],
			],
			[
				orm
					.select('notes')
					.columns(['id'])
					.where(
						existsSubquery(
							subquery('sources').where(eq('kind', outerRef('draft'))),
						),
					),
				{
					PostgreSQL:
						'SELECT notes.id FROM pg_temp.notes WHERE EXISTS (SELECT 1 FROM pg_temp.sources AS sources_sq WHERE sources_sq.kind = notes.draft)',
					SQLite:
						'SELECT "notes"."id" FROM "main"."notes" WHERE EXISTS (SELECT 1 FROM "main"."sources" AS "sources_sq" WHERE "dbsp_jsonb_equal"("sources_sq"."kind", "notes"."draft"))',
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 3 }],
			],
			[
				orm
					.select('notes')
					.columns(['id', caseWhen(gt('id', 1), exprRef('draft')).as('value')])
					.where(lt('id', 3))
					.orderBy('id'),
				{
					PostgreSQL:
						'SELECT notes.id, CASE WHEN notes.id > $1 THEN draft END AS value FROM pg_temp.notes WHERE notes.id < $2 ORDER BY notes.id ASC',
					SQLite:
						'SELECT "notes"."id", CASE WHEN "notes"."id" > $1 THEN "notes"."draft" END AS "value" FROM "main"."notes" WHERE "notes"."id" < $2 ORDER BY "notes"."id" ASC NULLS LAST',
				},
				{ PostgreSQL: [1, 3], SQLite: [1n, 3n] },
				[
					{ id: 1, value: null },
					{ id: 2, value: { b: [1] } },
				],
			],
		] as const;
		for (const [query, sql, params, rows] of cases) {
			expect(query.dump()).toMatchObject({
				sql: sql[engine],
				params: params[engine],
			});
			expect(await query.all(), sql[engine]).toStrictEqual(rows);
		}
		await orm
			.update('notes')
			.set({ body: fn('coalesce', exprRef('body'), param('{"d": [1.0]}')) })
			.where(gt('id', 1))
			.execute();
		await orm
			.upsert('notes')
			.values([
				{ id: 1, draft: null },
				{ id: 3, draft: null },
			])
			.onConflict(['id'])
			.doUpdate(
				{ draft: { e: 1 } },
				inSubquery(
					'id',
					subquery('sources')
						.select('id')
						.where(op('->>', exprRef('kind'), literal('k')).eq('on')),
				),
			)
			.execute();
		expect(await orm.select('notes').orderBy('id').all()).toStrictEqual([
			{ id: 1, body: { a: 1 }, draft: { e: 1 } },
			{ id: 2, body: { d: [1] }, draft: { b: [1] } },
			{ id: 3, body: null, draft: { b: 3 } },
			{ id: 4, body: { d: [1] }, draft: null },
		]);
		expect(
			await orm.selectExpression(missing.as('value')).execute(),
		).toStrictEqual([{ value: { none: true } }]);
	}
});

it('casts and compares the text of a JSON field on both engines', async (test) => {
	const definition = schema({
		items: {
			id: { type: 'integer', primaryKey: true },
			code: { type: 'text', nullable: true },
			listed: { type: 'decimal', dbType: 'numeric(10,2)', nullable: true },
			stock: { type: 'integer', nullable: true },
			details: { type: 'jsonb', nullable: true },
		},
	});
	const fixture = `INSERT INTO items VALUES
		(1, 'A', '12.00', 7, '{"sku":"A","price":12,"units":" 7 ","sold":true,"old":"A"}'),
		(2, 'B', '1.50', 2, '{"sku":"x","price":1.50,"units":"-3","sold":"off","old":"y"}'),
		(3, 'C', NULL, NULL, '{"sku":"C","price":"1e2","units":"0012","sold":"1","old":"B"}'),
		(4, NULL, '9.00', 9, '{"price":null}'), (5, 'E', '0.10', 1, NULL);`;
	const text = <const K extends string>(key: K) =>
		op('->>', exprRef('details'), literal(key));
	const price = cast(text('price'), 'numeric');
	const units = cast(text('units'), 'int');
	const sold = cast(text('sold'), 'boolean');
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const physical = createPgPhysicalModel({
		mode: 'logical',
		schema: 'pg_temp',
		model: definition.model,
	});
	for (const statement of generatePgDDL(physical))
		await client.query(statement);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	await client.query(fixture);
	database.exec(fixture);
	const pg = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const [engine, adapter] of [
		['PostgreSQL', pg],
		['SQLite', createSqliteAdapter(database)],
	] as const) {
		const orm = createOrm({ schema: definition, adapter });
		const cases = [
			[
				orm
					.select('items')
					.columns([
						'id',
						price.as('price'),
						units.as('units'),
						sold.as('sold'),
						cast(text('units'), 'bigint').as('wide'),
					])
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id, CAST(details ->> 'price' AS numeric) AS price, CAST(details ->> 'units' AS int) AS units, CAST(details ->> 'sold' AS boolean) AS sold, CAST(details ->> 'units' AS bigint) AS wide FROM pg_temp.items ORDER BY items.id ASC`,
					SQLite: `SELECT "items"."id", "dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric') AS "price", "dbsp_text_cast"("dbsp_jsonb_text"("details", 'units'), 'integer') AS "units", "dbsp_text_cast"("dbsp_jsonb_text"("details", 'sold'), 'boolean') AS "sold", "dbsp_text_cast"("dbsp_jsonb_text"("details", 'units'), 'bigint') AS "wide" FROM "main"."items" ORDER BY "items"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{ id: 1, price: '12', units: 7, sold: true, wide: 7n },
					{ id: 2, price: '1.50', units: -3, sold: false, wide: -3n },
					{ id: 3, price: '100', units: 12, sold: true, wide: 12n },
					{ id: 4, price: null, units: null, sold: null, wide: null },
					{ id: 5, price: null, units: null, sold: null, wide: null },
				],
			],
			[
				orm
					.select('items')
					.columns([
						fn('sum', price).as('total'),
						fn('avg', price).as('mean'),
						fn('min', price).as('low'),
						fn('max', price).as('high'),
						fn('sum', units).as('units'),
						fn('sum', op('*', price, units)).as('value'),
					]),
				{
					PostgreSQL: `SELECT sum(CAST(details ->> 'price' AS numeric)) AS total, avg(CAST(details ->> 'price' AS numeric)) AS mean, min(CAST(details ->> 'price' AS numeric)) AS low, max(CAST(details ->> 'price' AS numeric)) AS high, sum(CAST(details ->> 'units' AS int)) AS units, sum(CAST(details ->> 'price' AS numeric) * CAST(details ->> 'units' AS int)) AS value FROM pg_temp.items`,
					SQLite: `SELECT "dbsp_decimal_sum"("dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric')) AS "total", "dbsp_decimal_avg"("dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric')) AS "mean", "dbsp_decimal_min"("dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric')) AS "low", "dbsp_decimal_max"("dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric')) AS "high", "sum"("dbsp_text_cast"("dbsp_jsonb_text"("details", 'units'), 'integer')) AS "units", "dbsp_decimal_sum"("dbsp_decimal_arithmetic"("dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric'), '*', CAST("dbsp_text_cast"("dbsp_jsonb_text"("details", 'units'), 'integer') AS text))) AS "value" FROM "main"."items"`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[
					{
						total: '113.50',
						mean: '37.8333333333333333',
						low: '1.50',
						high: '100',
						units: 16n,
						value: '1279.50',
					},
				],
			],
			[
				orm
					.select('items')
					.columns(['id'])
					.where(price.gt('1.5'))
					.orderBy(price, 'desc')
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id FROM pg_temp.items WHERE CAST(items.details ->> 'price' AS numeric) > $1 ORDER BY CAST(details ->> 'price' AS numeric) DESC, items.id ASC`,
					SQLite: `WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "dbsp_text_cast"("dbsp_jsonb_text"("details", 'price'), 'numeric') AS "__dbsp_order_value_1", "items"."id" AS "__dbsp_order_value_0" FROM "main"."items" WHERE "dbsp_decimal_compare"("dbsp_text_cast"("dbsp_jsonb_text"("items"."details", 'price'), 'numeric'), $1) > 0) SELECT "__dbsp_order_values"."__dbsp_order_value_0" AS "id" FROM "__dbsp_order_values" ORDER BY "substr"("__dbsp_order_values"."__dbsp_order_value_1", 1, 1) <> '-' DESC NULLS FIRST, "iif"(NOT ("substr"("__dbsp_order_values"."__dbsp_order_value_1", 1, 1) <> '-'), "printf"('%06d', "instr"("ltrim"("__dbsp_order_values"."__dbsp_order_value_1", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("__dbsp_order_values"."__dbsp_order_value_1", '-'), '.', ''), '0'), NULL) ASC NULLS LAST, "iif"("substr"("__dbsp_order_values"."__dbsp_order_value_1", 1, 1) <> '-', "printf"('%06d', "instr"("ltrim"("__dbsp_order_values"."__dbsp_order_value_1", '-') || '.', '.')) || "rtrim"("replace"("ltrim"("__dbsp_order_values"."__dbsp_order_value_1", '-'), '.', ''), '0'), NULL) DESC NULLS FIRST, "__dbsp_order_values"."__dbsp_order_value_0" ASC NULLS LAST`,
				},
				{ PostgreSQL: ['1.5'], SQLite: ['1.5'] },
				[{ id: 3 }, { id: 1 }],
			],
			[
				orm
					.select('items')
					.columns(['id', units.as('units')])
					.where(sold.eq(true))
					.orderBy(units),
				{
					PostgreSQL: `SELECT items.id, CAST(details ->> 'units' AS int) AS units FROM pg_temp.items WHERE CAST(items.details ->> 'sold' AS boolean) = $1 ORDER BY CAST(details ->> 'units' AS int) ASC`,
					SQLite: `SELECT "items"."id", "dbsp_text_cast"("dbsp_jsonb_text"("details", 'units'), 'integer') AS "units" FROM "main"."items" WHERE "dbsp_text_cast"("dbsp_jsonb_text"("items"."details", 'sold'), 'boolean') = $1 ORDER BY "dbsp_text_cast"("dbsp_jsonb_text"("details", 'units'), 'integer') ASC NULLS LAST`,
				},
				{ PostgreSQL: [true], SQLite: [1n] },
				[
					{ id: 1, units: 7 },
					{ id: 3, units: 12 },
				],
			],
			[
				orm
					.select('items')
					.columns(['id'])
					.where(price.eq(exprRef('listed')))
					.where(units.lte(exprRef('stock')))
					.orderBy(sold)
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id FROM pg_temp.items WHERE CAST(items.details ->> 'price' AS numeric) = items.listed AND CAST(items.details ->> 'units' AS int) <= items.stock ORDER BY CAST(details ->> 'sold' AS boolean) ASC, items.id ASC`,
					SQLite: `SELECT "items"."id" FROM "main"."items" WHERE "dbsp_decimal_compare"("dbsp_text_cast"("dbsp_jsonb_text"("items"."details", 'price'), 'numeric'), "items"."listed") = 0 AND "dbsp_text_cast"("dbsp_jsonb_text"("items"."details", 'units'), 'integer') <= "items"."stock" ORDER BY "dbsp_text_cast"("dbsp_jsonb_text"("details", 'sold'), 'boolean') ASC NULLS LAST, "items"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 2 }, { id: 1 }],
			],
			[
				orm
					.select('items')
					.columns(['id'])
					.where(text('sku').eq(exprRef('code')))
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id FROM pg_temp.items WHERE (items.details ->> 'sku') = items.code ORDER BY items.id ASC`,
					SQLite: `SELECT "items"."id" FROM "main"."items" WHERE "dbsp_jsonb_text"("items"."details", 'sku') = "items"."code" ORDER BY "items"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 1 }, { id: 3 }],
			],
			[
				orm
					.select('items')
					.columns(['id'])
					.where(gt('code', text('old')))
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id FROM pg_temp.items WHERE items.code > (items.details ->> 'old') ORDER BY items.id ASC`,
					SQLite: `SELECT "items"."id" FROM "main"."items" WHERE "items"."code" > "dbsp_jsonb_text"("items"."details", 'old') ORDER BY "items"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 3 }],
			],
			[
				orm
					.select('items')
					.columns(['id'])
					.where(op('<>', text('sku'), text('old')))
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id FROM pg_temp.items WHERE (items.details ->> 'sku') <> (items.details ->> 'old') ORDER BY items.id ASC`,
					SQLite: `SELECT "items"."id" FROM "main"."items" WHERE "dbsp_jsonb_text"("items"."details", 'sku') <> "dbsp_jsonb_text"("items"."details", 'old') ORDER BY "items"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 2 }, { id: 3 }],
			],
			[
				orm
					.select('items')
					.columns(['id'])
					.where(
						inSubquery(
							'id',
							subquery('items')
								.select('id')
								.where(text('sku').eq(exprRef('code'))),
						),
					)
					.orderBy('id'),
				{
					PostgreSQL: `SELECT items.id FROM pg_temp.items WHERE items.id = ANY (SELECT items_subq_0.id FROM pg_temp.items AS items_subq_0 WHERE (items_subq_0.details ->> 'sku') = items_subq_0.code) ORDER BY items.id ASC`,
					SQLite: `SELECT "items"."id" FROM "main"."items" WHERE "items"."id" IN (SELECT "items_subq_0"."id" FROM "main"."items" AS "items_subq_0" WHERE "dbsp_jsonb_text"("items_subq_0"."details", 'sku') = "items_subq_0"."code") ORDER BY "items"."id" ASC NULLS LAST`,
				},
				{ PostgreSQL: [], SQLite: [] },
				[{ id: 1 }, { id: 3 }],
			],
			[
				orm.nql`items | where details ->> 'sku' = code | select id | order by id`,
				{
					PostgreSQL:
						'SELECT items.id FROM pg_temp.items WHERE (items.details ->> $1) = items.code ORDER BY items.id ASC',
					SQLite:
						'SELECT "items"."id" FROM "main"."items" WHERE "dbsp_jsonb_text"("items"."details", $1) = "items"."code" ORDER BY "items"."id" ASC NULLS LAST',
				},
				{ PostgreSQL: ['sku'], SQLite: ['sku'] },
				[{ id: 1 }, { id: 3 }],
			],
		] as const;
		for (const [query, sql, params, rows] of cases) {
			expect(query.dump()).toMatchObject({
				sql: sql[engine],
				params: params[engine],
			});
			expect(await query.all(), sql[engine]).toStrictEqual(rows);
		}
		for (const [type, written, value] of [
			['int', '\t-12\n', -12],
			['int', '2147483647', 2147483647],
			['int', '2147483648', undefined],
			['int', '12.0', undefined],
			['int', '1e3', undefined],
			['int', '', undefined],
			['int', '12abc', undefined],
			['int', 'true', undefined],
			['smallint', '32767', 32767],
			['smallint', '32768', undefined],
			['bigint', '9223372036854775807', 9223372036854775807n],
			['bigint', '-9223372036854775808', -9223372036854775808n],
			['bigint', '9223372036854775808', undefined],
			['numeric', ' .50 ', '0.50'],
			['numeric', '9007199254740993.25', '9007199254740993.25'],
			['numeric', '-0', '0'],
			['numeric', '', undefined],
			['numeric', '1,5', undefined],
			['numeric', '1e131072', undefined],
			['boolean', false, false],
			['boolean', '0', false],
			['boolean', ' YE ', true],
			['boolean', 'of', false],
			['boolean', 'o', undefined],
			['boolean', '', undefined],
			['boolean', '2', undefined],
		] as const) {
			await orm
				.update('items')
				.set({ code: String(written), details: { v: written } })
				.where(eq('id', 5))
				.execute();
			const read = orm
				.select('items')
				.columns([
					cast(text('v'), type).as('v'),
					cast(exprRef('code'), type).as('column'),
				])
				.where(eq('id', 5))
				.all();
			if (value === undefined)
				await expect(read, `${type} ${written}`).rejects.toThrow(
					engine === 'SQLite'
						? `Cannot cast ${JSON.stringify(written)} to ${type === 'int' ? 'integer' : type}: it is not a valid value of this type.`
						: /invalid input syntax|out of range|overflows/,
				);
			else
				expect(await read, `${type} ${written}`).toStrictEqual([
					{ v: value, column: value },
				]);
		}
		await orm
			.update('items')
			.set({ details: { units: '12.0' } })
			.where(eq('id', 5))
			.execute();
		await expect(
			orm.update('items').set({ stock: units }).where(gte('id', 3)).execute(),
		).rejects.toThrow('12.0');
		expect(
			await orm
				.select('items')
				.columns(['id', 'stock'])
				.where(gte('id', 3))
				.orderBy('id')
				.all(),
		).toStrictEqual([
			{ id: 3, stock: null },
			{ id: 4, stock: 9 },
			{ id: 5, stock: 1 },
		]);
		await orm
			.update('items')
			.set({ code: text('old'), listed: price, stock: units })
			.where(text('sku').eq(exprRef('code')))
			.execute();
		await orm
			.update('items')
			.set({ details: op('->', exprRef('details'), literal('old')) })
			.where(eq('id', 2))
			.execute();
		expect(
			await orm.select('items').where(lte('id', 3)).orderBy('id').all(),
		).toStrictEqual([
			{
				id: 1,
				code: 'A',
				listed: '12.00',
				stock: 7,
				details: { sku: 'A', price: 12, units: ' 7 ', sold: true, old: 'A' },
			},
			{ id: 2, code: 'B', listed: '1.50', stock: 2, details: 'y' },
			{
				id: 3,
				code: 'B',
				listed: '100.00',
				stock: 12,
				details: { sku: 'C', price: '1e2', units: '0012', sold: '1', old: 'B' },
			},
		]);
	}
});
