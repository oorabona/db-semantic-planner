import { createPgAdapter, PgAdapter } from '@dbsp/adapter-pgsql';
import {
	batchValues,
	cast,
	createHookManager,
	createOrm,
	eq,
	exprRef,
	fn,
	gt,
	lag,
	literal,
	lte,
	ModelIRImpl,
	not,
	ResultHydrator,
	raw,
	ref,
	rowNumber,
	schema,
	star,
	subquery,
} from '@dbsp/core';
import type {
	CompiledNqlQuery,
	CompiledQuery,
	CompileOptions,
	PlanReport,
} from '@dbsp/types';
import pg from 'pg';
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
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'cursor_pages_e2e';
const SORT_COLUMN = 'k'.repeat(62);
const id = { type: 'integer', primaryKey: true } as const;
const model = schema({
	aliasKeys: {
		id,
		[SORT_COLUMN]: 'integer',
		score: 'integer',
		code: { type: 'text', dbType: '"bigserial"' },
	},
	authors: { id, label: 'text' },
	snapshots: { id, payload: 'jsonb' },
	shadow: { id, label: 'text' },
	tasks: { id, done: { type: 'boolean', nullable: true } },
	nodes: {
		id,
		parentId: ref('nodes', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
	posts: {
		id,
		title: { type: 'text', nullable: true },
		score: 'integer',
		int4: 'integer',
		createdAt: { type: 'timestamp', dbType: 'timestamptz' },
		localStamp: 'timestamp',
		sequence: { type: 'bigint', dbType: '"int8"' },
		amount: 'decimal',
		rating: { type: 'number', dbType: 'double precision', nullable: true },
		authorId: ref('authors', { as: 'author' }),
		editorId: ref('authors', { as: 'editor' }),
	},
});

type Submission = { sql: string; parameters: readonly unknown[] };
const submitted: Submission[] = [];

beforeAll(async () => {
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`
		CREATE TABLE authors (id integer PRIMARY KEY, label text NOT NULL);
		CREATE DOMAIN "bigserial" AS text;
		CREATE TABLE alias_keys (
			id integer PRIMARY KEY, "${SORT_COLUMN}" integer NOT NULL, score integer NOT NULL,
			code ${SCHEMA}."bigserial" NOT NULL, flag pg_catalog."char" NOT NULL
		);
		INSERT INTO alias_keys VALUES (1, 1, 20, 'alpha', 'a'), (2, 2, 30, 'beta', 'b'), (3, 3, 10, 'gamma', 'c');
		CREATE TABLE snapshots (id integer PRIMARY KEY, payload jsonb NOT NULL);
		CREATE TABLE shadow (id integer PRIMARY KEY, label text, __dbsp_cursor_0 integer);
		INSERT INTO shadow VALUES (1, 'a', 1111), (2, 'b', 2222);
		CREATE TABLE tasks (id integer PRIMARY KEY, done boolean);
		INSERT INTO tasks VALUES (1, true), (2, false), (3, NULL), (4, true), (5, false);
		CREATE FUNCTION __dbsp_cursor_0() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 9';
		CREATE TABLE nodes (id integer PRIMARY KEY, parent_id integer REFERENCES nodes(id));
		CREATE TABLE posts (
			id integer PRIMARY KEY, title text, score integer NOT NULL,
			int4 integer NOT NULL, created_at timestamptz NOT NULL,
			local_stamp timestamp NOT NULL, sequence bigint NOT NULL, amount numeric NOT NULL,
			rating double precision, author_id integer, editor_id integer
		);
		INSERT INTO authors VALUES (1, 'z'), (2, 'a'), (3, 'd'), (4, 'b');
		INSERT INTO nodes VALUES (1, NULL), (2, NULL), (3, 1), (4, 2);
		INSERT INTO posts VALUES
			(1, 'a', 30, 6, '2026-01-01 00:00:00.000100+00', '2026-01-01 00:00:00.000100', 9007199254740993, 9007199254740993.00001, 1.0000000000000002, 1, 4),
			(2, 'b', 2, 7, '2026-01-01 00:00:00.000200+00', '2026-01-01 00:00:00.000200', 9007199254740994, 9007199254740993.00002, 1.0000000000000004, 2, 3),
			(3, NULL, 10, 8, '2026-01-01 00:00:00.001000+00', '2026-01-01 00:00:00.001000', 9007199254740995, 'NaN', 'NaN', 3, 2),
			(4, NULL, 40, 9, '2026-01-01 00:00:00.002000+00', '2026-01-01 00:00:00.002000', 9007199254740996, 'Infinity', 'Infinity', 4, 1),
			(5, 'b', 20, 10, '2026-01-01 00:00:00.000200+00', '2026-01-01 00:00:00.000200', 9007199254740997, 9007199254740993.00005, NULL, 1, 4);
	`,
	);
	const pool = await getTestPool();
	const instrumented = new WeakSet<object>();
	pool.on('acquire', (client) => {
		if (instrumented.has(client)) return;
		instrumented.add(client);
		const query = client.query.bind(client);
		client.query = ((...args: Parameters<typeof query>) => {
			const [request, values] = args;
			const input = request as unknown as
				| string
				| { text: string; values?: unknown[] };
			const text = typeof input === 'string' ? input : input.text;
			if (typeof text === 'string') {
				submitted.push({
					sql: text,
					parameters:
						typeof input === 'string'
							? Array.isArray(values)
								? values
								: []
							: (input.values ?? []),
				});
			}
			return Reflect.apply(query, client, args);
		}) as typeof client.query;
	});
});

beforeEach(() => {
	submitted.length = 0;
});
afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

async function orm(hooks?: ReturnType<typeof createHookManager>) {
	const adapter = createPgAdapter(await getTestPool(), {
		dbCasing: 'snake_case',
	});
	return createOrm({
		schema: model,
		adapter,
		...(hooks && { hooks }),
	}).withSchema(SCHEMA);
}

function token(value: Record<string, unknown>): string {
	return Buffer.from(JSON.stringify(value)).toString('base64');
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe('#1131 cursor pagination on PostgreSQL', () => {
	it.each([
		['asc', undefined, [1, 2, 5, 3, 4]],
		['asc', 'first', [3, 4, 1, 2, 5]],
		['asc', 'last', [1, 2, 5, 3, 4]],
		['desc', undefined, [3, 4, 2, 5, 1]],
		['desc', 'first', [3, 4, 2, 5, 1]],
		['desc', 'last', [2, 5, 1, 3, 4]],
	] as const)(
		'uses %s/%s for forward and backward seeks and unselected keys',
		async (direction, nulls, expected) => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id'])
				.orderBy('title', direction, nulls ? { nulls } : {})
				.orderBy('id');
			const a = await read.cursorPaginate({ limit: 2 });
			expect(a.data).toEqual(expected.slice(0, 2).map((id) => ({ id })));
			const b = await read.cursorPaginate({ cursor: a.nextCursor, limit: 2 });
			const c = await read.cursorPaginate({ cursor: b.nextCursor, limit: 2 });
			expect([...a.data, ...b.data, ...c.data]).toEqual(
				expected.map((id) => ({ id })),
			);
			expect(c.nextCursor).toBeNull();
			const lastPage = await read.cursorPaginate({
				limit: 2,
				direction: 'backward',
			});
			const previous = await read.cursorPaginate({
				cursor: lastPage.prevCursor,
				limit: 2,
				direction: 'backward',
			});
			const firstPage = await read.cursorPaginate({
				cursor: previous.prevCursor,
				limit: 2,
				direction: 'backward',
			});
			expect(lastPage.data).toEqual(expected.slice(3, 5).map((id) => ({ id })));
			expect(previous.data).toEqual(expected.slice(1, 3).map((id) => ({ id })));
			expect(firstPage.data).toEqual(
				expected.slice(0, 1).map((id) => ({ id })),
			);
			const backFromForward = await read.cursorPaginate({
				cursor: b.prevCursor,
				limit: 2,
				direction: 'backward',
			});
			expect(backFromForward.data).toEqual(a.data);
			const forwardFromBack = await read.cursorPaginate({
				cursor: previous.nextCursor,
				limit: 2,
			});
			expect(forwardFromBack.data).toEqual(lastPage.data);
		},
	);

	it('returns cursors that agree with the flags, in both directions', async () => {
		const db = await orm();
		const read = db
			.select('posts')
			.columns(['id'])
			.where(lte('id', 4))
			.orderBy('id');
		const middle = {
			data: [{ id: 2 }, { id: 3 }],
			nextCursor: token({ id: 3 }),
			prevCursor: token({ id: 2 }),
			hasNextPage: true,
			hasPrevPage: true,
		};
		const first = {
			data: [{ id: 1 }, { id: 2 }],
			nextCursor: token({ id: 2 }),
			prevCursor: null,
			hasNextPage: true,
			hasPrevPage: false,
		};
		const last = {
			data: [{ id: 3 }, { id: 4 }],
			nextCursor: null,
			prevCursor: token({ id: 3 }),
			hasNextPage: false,
			hasPrevPage: true,
		};
		const backward = (cursor: string | null, limit = 2) =>
			read.cursorPaginate({ cursor, limit, direction: 'backward' });

		expect(await backward(null)).toEqual(last);
		expect(await backward(last.prevCursor)).toEqual(first);
		expect(await backward(token({ id: 4 }))).toEqual(middle);
		expect(await read.cursorPaginate({ limit: 2 })).toEqual(first);
		expect(
			await read.cursorPaginate({ cursor: first.nextCursor, limit: 2 }),
		).toEqual(last);
		expect(
			await read.cursorPaginate({ cursor: token({ id: 1 }), limit: 2 }),
		).toEqual(middle);
		// One row anchors both cursors.
		expect(await backward(token({ id: 3 }), 1)).toEqual({
			data: [{ id: 2 }],
			nextCursor: token({ id: 2 }),
			prevCursor: token({ id: 2 }),
			hasNextPage: true,
			hasPrevPage: true,
		});
		const empty = { data: [], nextCursor: null, prevCursor: null };
		expect(await backward(token({ id: 1 }))).toEqual({
			...empty,
			hasNextPage: true,
			hasPrevPage: false,
		});
		expect(
			await read.cursorPaginate({ cursor: token({ id: 4 }), limit: 2 }),
		).toEqual({ ...empty, hasNextPage: false, hasPrevPage: true });
		expect(await backward(null, 0)).toEqual({
			...empty,
			hasNextPage: false,
			hasPrevPage: true,
		});
		const only = {
			data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
			nextCursor: null,
			prevCursor: null,
			hasNextPage: false,
			hasPrevPage: false,
		};
		expect(await backward(null, 4)).toEqual(only);
		expect(await read.cursorPaginate({ limit: 4 })).toEqual(only);
	});

	it('uses false when the last NULL has no advancing key', async () => {
		const db = await orm();
		const page = await db
			.select('posts')
			.columns(['id'])
			.where(lte('id', 3))
			.orderBy('title')
			.cursorPaginate({ cursor: token({ title: null }), limit: 1 });
		expect(page.data).toEqual([]);
		expect(submitted).toEqual([
			{
				sql: `SELECT posts.id, posts.title AS __dbsp_cursor_0 FROM ${SCHEMA}.posts WHERE posts.id <= $1 AND false ORDER BY posts.title ASC NULLS LAST LIMIT 2`,
				parameters: [3],
			},
		]);
	});

	it('uses an exact qualified source and keeps all public columns for the implicit projection', async () => {
		const db = await orm();
		const read = db.select('posts').orderBy(db.tables.posts.id);
		const first = await read.cursorPaginate({ limit: 2 });
		const second = await read.cursorPaginate({
			limit: 2,
			cursor: first.nextCursor,
		});
		expect(first.data).toEqual([
			{
				id: 1,
				title: 'a',
				score: 30,
				int4: 6,
				createdAt: new Date('2026-01-01T00:00:00.000Z'),
				localStamp: new Date(2026, 0, 1),
				sequence: 9007199254740993n,
				amount: '9007199254740993.00001',
				rating: 1.0000000000000002,
				authorId: 1,
				editorId: 4,
			},
			{
				id: 2,
				title: 'b',
				score: 2,
				int4: 7,
				createdAt: new Date('2026-01-01T00:00:00.000Z'),
				localStamp: new Date(2026, 0, 1),
				sequence: 9007199254740994n,
				amount: '9007199254740993.00002',
				rating: 1.0000000000000004,
				authorId: 2,
				editorId: 3,
			},
		]);
		expect(second.data).toEqual([
			{
				id: 3,
				title: null,
				score: 10,
				int4: 8,
				createdAt: new Date('2026-01-01T00:00:00.001Z'),
				localStamp: new Date(2026, 0, 1, 0, 0, 0, 1),
				sequence: 9007199254740995n,
				amount: 'NaN',
				rating: NaN,
				authorId: 3,
				editorId: 2,
			},
			{
				id: 4,
				title: null,
				score: 40,
				int4: 9,
				createdAt: new Date('2026-01-01T00:00:00.002Z'),
				localStamp: new Date(2026, 0, 1, 0, 0, 0, 2),
				sequence: 9007199254740996n,
				amount: 'Infinity',
				rating: Infinity,
				authorId: 4,
				editorId: 1,
			},
		]);
	});

	it('keeps the correct occurrence when two joins read the same table', async () => {
		const db = await orm();
		const read = db
			.select('posts')
			.join('author')
			.join('editor')
			.columns(['id'])
			.orderBy('editor.label')
			.orderBy('posts.id');
		const first = await read.cursorPaginate({ limit: 2 });
		const second = await read.cursorPaginate({
			limit: 2,
			cursor: first.nextCursor,
		});
		expect(first.data).toEqual([{ id: 3 }, { id: 1 }]);
		expect(second.data).toEqual([{ id: 5 }, { id: 2 }]);
		expect(submitted[1]).toEqual({
			sql: `SELECT posts.id, editor.label AS __dbsp_cursor_0, CAST(posts.id AS text) AS __dbsp_cursor_1 FROM ${SCHEMA}.posts JOIN ${SCHEMA}.authors AS author ON posts.author_id = author.id JOIN ${SCHEMA}.authors AS editor ON posts.editor_id = editor.id WHERE editor.label > $1 OR editor.label IS NULL OR editor.label = $1 AND posts.id > $2 ORDER BY editor.label ASC NULLS LAST, posts.id ASC NULLS LAST LIMIT 3`,
			parameters: ['b', 1],
		});
	});

	it('resolves a bare order that has only one source in a declared join', async () => {
		const db = await orm();
		const read = db
			.select('posts')
			.join('author')
			.columns(['id'])
			.orderBy(exprRef('title'))
			.orderBy('posts.id');
		const first = await read.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ id: 1 }]);
		expect(
			(await read.cursorPaginate({ limit: 2, cursor: first.nextCursor })).data,
		).toEqual([{ id: 2 }, { id: 5 }]);
		await expect(
			db
				.select('posts')
				.join('author')
				.columns(['title'])
				.orderBy(exprRef('id'))
				.cursorPaginate(),
		).rejects.toThrow("Use orderBy(exprRef('table.column'))");
		expect(submitted).toHaveLength(2);
	});

	it('preserves PostgreSQL ambiguity when a joined physical column is outside the model', async () => {
		const db = await orm();
		await expect(
			db.transaction(async (tx) => {
				await tx
					.sql(`ALTER TABLE ${SCHEMA}.authors ADD COLUMN title text`)
					.execute();
				return tx
					.select('posts')
					.join('author')
					.columns(['id'])
					.orderBy(exprRef('title'))
					.cursorPaginate({ limit: 1 });
			}),
		).rejects.toMatchObject({ code: '42702' });
	});

	it('uses the alias already resolved for a direct expression on a joined source', async () => {
		const db = await orm();
		const read = db
			.select('posts')
			.join('author')
			.columns(['id'])
			.orderBy(exprRef('authors.label'))
			.orderBy('posts.id');
		const first = await read.cursorPaginate({ limit: 1 });
		const second = await read.cursorPaginate({
			limit: 1,
			cursor: first.nextCursor,
		});
		expect(first.data).toEqual([{ id: 2 }]);
		expect(second.data).toEqual([{ id: 4 }]);
		expect(submitted[1]).toEqual({
			sql: `SELECT posts.id, author.label AS __dbsp_cursor_0, CAST(posts.id AS text) AS __dbsp_cursor_1 FROM ${SCHEMA}.posts JOIN ${SCHEMA}.authors AS author ON posts.author_id = author.id WHERE author.label > $1 OR author.label IS NULL OR author.label = $1 AND posts.id > $2 ORDER BY author.label ASC NULLS LAST, posts.id ASC NULLS LAST LIMIT 2`,
			parameters: ['a', 2],
		});
	});

	it('matches unqualified references to an unambiguous single source', async () => {
		const db = await orm();
		for (const read of [
			db.select('posts').columns(['id']).orderBy(exprRef('id')),
			db
				.select('posts')
				.columns([exprRef('id').as('id')])
				.orderBy('id'),
		]) {
			const a = await read.cursorPaginate({ limit: 1 });
			expect(a.data).toEqual([{ id: 1 }]);
			expect(
				(await read.cursorPaginate({ limit: 1, cursor: a.nextCursor })).data,
			).toEqual([{ id: 2 }]);
		}
	});

	it('keeps public fields that share a private slot label', async () => {
		const db = await orm();
		const starRead = db.select('shadow').orderBy('id');
		const a = await starRead.cursorPaginate({ limit: 1 });
		expect(a.data).toEqual([{ id: 1, label: 'a', __dbsp_cursor_0: 1111 }]);
		expect(
			(await starRead.cursorPaginate({ limit: 1, cursor: a.nextCursor })).data,
		).toEqual([{ id: 2, label: 'b', __dbsp_cursor_0: 2222 }]);
		const namedRead = db
			.select('shadow')
			.columns([fn(`${SCHEMA}.__dbsp_cursor_0`), 'id'])
			.orderBy('id');
		const b = await namedRead.cursorPaginate({ limit: 1 });
		expect(b.data).toEqual([{ id: 1, __dbsp_cursor_0: 9 }]);
		expect(
			(await namedRead.cursorPaginate({ limit: 1, cursor: b.nextCursor })).data,
		).toEqual([{ id: 2, __dbsp_cursor_0: 9 }]);
	});

	it.each([false, true])(
		'preserves public driver parsing (binary=%s) without changing the PostgreSQL bookmark (#1613)',
		async (binary) => {
			const connectionString = process.env.DATABASE_URL;
			const parsedIds: number[] = [];
			const parsedText: [field: number, value: string][] = [];
			let textFields = 0;
			const poolOptions: pg.PoolConfig & { binary: boolean } = {
				...(connectionString !== undefined && { connectionString }),
				binary,
				max: 1,
				types: {
					getTypeParser(oid, format) {
						const parse = pg.types.getTypeParser(oid, format);
						if (oid === 23)
							return (value: string) => {
								const id = Number(parse(value));
								parsedIds.push(id);
								return id * (format === 'binary' ? 3 : 2);
							};
						if (oid === 25) {
							const field = ++textFields;
							return (value: string) => {
								const text = String(parse(value));
								parsedText.push([field, text]);
								return `${field}:${text}`;
							};
						}
						return parse;
					},
				},
			};
			const pool = new pg.Pool(poolOptions);
			try {
				const client = await pool.connect();
				const query = vi.spyOn(client, 'query');
				client.release();
				const adapter = createPgAdapter(pool, { dbCasing: 'snake_case' });
				const db = createOrm({ schema: model, adapter }).withSchema(SCHEMA);
				const read = db
					.select('posts')
					.columns(['id', 'title', exprRef('title').as('label')])
					.where(lte('id', 4))
					.orderBy('id');
				expect(await read.all()).toEqual(
					binary
						? [
								{ id: 3, title: '1:a', label: '2:a' },
								{ id: 6, title: '1:b', label: '2:b' },
								{ id: 9, title: null, label: null },
								{ id: 12, title: null, label: null },
							]
						: [
								{ id: 2, title: '1:a', label: '2:a' },
								{ id: 4, title: '1:b', label: '2:b' },
								{ id: 6, title: null, label: null },
								{ id: 8, title: null, label: null },
							],
				);
				expect(query).toHaveBeenCalledTimes(1);
				expect(parsedIds).toEqual([1, 2, 3, 4]);
				expect(parsedText).toEqual([
					[1, 'a'],
					[2, 'a'],
					[1, 'b'],
					[2, 'b'],
				]);
				parsedIds.length = 0;
				parsedText.length = 0;
				textFields = 0;
				query.mockClear();
				const first = await read.cursorPaginate({ limit: 1 });
				expect(first.data).toEqual([
					{ id: binary ? 3 : 2, title: '1:a', label: '2:a' },
				]);
				expect(first.nextCursor).toBe(token({ id: 1 }));
				expect(query).toHaveBeenCalledTimes(1);
				expect(parsedIds.filter((value) => value === 1)).toEqual([1]);
				expect(parsedText.filter(([, value]) => value === 'a')).toEqual([
					[1, 'a'],
					[2, 'a'],
				]);
				expect(parsedText.every(([field]) => field <= 2)).toBe(true);
				parsedIds.length = 0;
				parsedText.length = 0;
				textFields = 0;
				query.mockClear();
				const second = await read.cursorPaginate({
					limit: 1,
					cursor: first.nextCursor,
				});
				expect(second.data).toEqual([
					{ id: binary ? 6 : 4, title: '1:b', label: '2:b' },
				]);
				expect(query).toHaveBeenCalledTimes(1);
				expect(parsedIds.filter((value) => value === 2)).toEqual([2]);
				expect(parsedText).toEqual([
					[1, 'b'],
					[2, 'b'],
				]);
			} finally {
				await pool.end();
			}
		},
	);

	it('keeps cursor positions when a PostgreSQL adapter scopes a copy of the compile options', async () => {
		class ScopedAdapter extends PgAdapter {
			override compile<T>(
				plan: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			): CompiledQuery<T> {
				return super.compile<T>(plan, { ...options, schemaName: SCHEMA });
			}
		}
		const adapter = new ScopedAdapter(await getTestPool(), {
			dbCasing: 'snake_case',
		});
		const db = createOrm({ schema: model, adapter });
		const read = db.select('posts').columns(['id']).orderBy('id');
		const first = await read.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ id: 1 }]);
		expect(
			(await read.cursorPaginate({ limit: 1, cursor: first.nextCursor })).data,
		).toEqual([{ id: 2 }]);
	});

	it('keeps the comparison value of a quoted bigint through DISTINCT', async () => {
		const db = await orm();
		const read = db
			.select('posts')
			.columns(['sequence'])
			.distinct()
			.orderBy('sequence');
		const first = await read.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ sequence: 9007199254740993n }]);
		expect(
			(await read.cursorPaginate({ limit: 1, cursor: first.nextCursor })).data,
		).toEqual([{ sequence: 9007199254740994n }]);
	});

	it.each([
		['amount', '"numeric"', { type: 'decimal' }],
		['localStamp', '"timestamp"', { type: 'timestamp' }],
		['rating', 'pg_catalog."float8"', { type: 'number', nullable: true }],
	] as const)(
		'paginates a declared %s column spelled %s',
		async (key, dbType, column) => {
			const definition = schema({
				...model.definition,
				posts: {
					...model.definition.posts,
					[key]: { ...column, dbType },
				},
			});
			const adapter = createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
			});
			const db = createOrm({ schema: definition, adapter }).withSchema(SCHEMA);
			const read = db
				.select('posts')
				.columns(['id'])
				.orderBy(key)
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 1 });
			expect(first.data).toEqual([{ id: 1 }]);
			expect(
				(await read.cursorPaginate({ limit: 1, cursor: first.nextCursor }))
					.data,
			).toEqual([{ id: 2 }]);
		},
	);

	it('keeps cursor rows ordinary documents when a before-mutation hook edits a payload', async () => {
		const receipts: number[] = [];
		const db = await orm(
			createHookManager().beforeMutation((ctx) => {
				const payload = (ctx.data as { payload: { id: number } }).payload;
				receipts.push(payload.id);
				payload.id = 42;
				return ctx;
			}),
		);
		const read = db.select('posts').columns(['id']).orderBy('id');
		const ordinary = (await read.all())[0]!;
		const paginated = (await read.cursorPaginate({ limit: 1 })).data[0]!;
		for (const [id, payload] of [
			[1, ordinary],
			[2, paginated],
		] as const) {
			await db.insert('snapshots').values({ id, payload }).execute();
		}
		expect(receipts).toEqual([1, 1]);
		expect(await db.select('snapshots').orderBy('id').all()).toEqual([
			{ id: 1, payload: { id: 42 } },
			{ id: 2, payload: { id: 42 } },
		]);
		expect(ordinary).toEqual({ id: 1 });
		expect(paginated).toEqual({ id: 1 });
	});

	it('captures a root key independently of joined or server-inferred output labels', async () => {
		const db = await orm();
		const joined = db
			.select('posts')
			.join('author')
			.columns([exprRef('author.id')])
			.orderBy('posts.id', 'desc');
		const first = await joined.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ id: 1 }]);
		expect(first.nextCursor).toBe(token({ 'posts.id': 5 }));
		expect(
			(await joined.cursorPaginate({ limit: 1, cursor: first.nextCursor }))
				.data,
		).toEqual([{ id: 4 }]);
		const castRead = db
			.select('posts')
			.columns([cast(literal(1), 'integer'), 'id'])
			.orderBy('int4');
		const castFirst = await castRead.cursorPaginate({ limit: 2 });
		expect(
			(
				await castRead.cursorPaginate({
					limit: 2,
					cursor: castFirst.nextCursor,
				})
			).data,
		).toEqual([
			{ id: 3, int4: 1 },
			{ id: 4, int4: 1 },
		]);
		const combined = db
			.select('posts')
			.join('author')
			.columns([star()])
			.orderBy('id');
		await expect(combined.all()).rejects.toThrow(
			/result projection cannot be decoded/,
		);
		await expect(combined.cursorPaginate({ limit: 2 })).rejects.toThrow(
			/result projection cannot be decoded/,
		);
	});

	it('refuses aliases masking another source, including dotted aliases, before submission', async () => {
		const guidance =
			"Use orderBy(exprRef('table.column')) with a supported source column";
		const db = await orm();
		const query = db
			.select('posts')
			.columns([exprRef('score').as('posts.id'), 'id']);
		await expect(query.orderBy('posts.id').cursorPaginate()).rejects.toThrow(
			guidance,
		);
		await expect(
			query.orderBy(db.tables.posts.id).cursorPaginate(),
		).rejects.toThrow(guidance);
		const common = db.select('posts').columns([exprRef('score').as('id')]);
		await expect(common.orderBy('id').cursorPaginate()).rejects.toThrow(
			guidance,
		);
		await expect(
			db
				.select('posts')
				.columns([cast(exprRef('score'), 'text')])
				.orderBy('score')
				.cursorPaginate(),
		).rejects.toThrow(guidance);
		await expect(
			db
				.select('posts')
				.columns(['id'])
				.groupBy(['id', 'int4'])
				.sum('score', 'int4')
				.orderBy('int4')
				.cursorPaginate(),
		).rejects.toThrow(guidance);
		expect(submitted).toEqual([]);
		const direct = query.orderBy(exprRef('posts.id'));
		const a = await direct.cursorPaginate({ limit: 2 });
		expect(
			(
				await direct.cursorPaginate({ limit: 2, cursor: a.nextCursor })
			).data.map((r) => r.id),
		).toEqual([3, 4]);
		const same = await db
			.select('posts')
			.columns([exprRef('posts.id').as('id')])
			.orderBy('id')
			.cursorPaginate({ limit: 2 });
		expect(same.data).toEqual([{ id: 1 }, { id: 2 }]);
	});

	it('refuses a sort alias over 63 UTF-8 bytes before submitting the cursor page', async () => {
		const db = await orm();
		const read = db
			.select('aliasKeys')
			.columns(['id', exprRef('score').as(`${SORT_COLUMN}é`)])
			.orderBy(exprRef(SORT_COLUMN));
		expect((await read.all()).map(({ id }) => id)).toEqual([3, 1, 2]);
		expect(submitted).toHaveLength(1);
		await expect(read.cursorPaginate({ limit: 1 })).rejects.toThrow(
			/sort alias.*63 UTF-8 bytes/i,
		);
		expect(submitted).toHaveLength(1);
	});

	it('paginates a bare source order when a long projection alias cannot capture it', async () => {
		const db = await orm();
		const unrelated = `id${'z'.repeat(63)}`;
		const read = db
			.select('aliasKeys')
			.columns(['id', exprRef('score').as(unrelated)])
			.orderBy(exprRef('id'));
		expect((await read.all())[0]).toEqual({ id: 1, [unrelated]: 20 });
		const first = await read.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ id: 1, [unrelated]: 20 }]);
		expect(
			(await read.cursorPaginate({ limit: 1, cursor: first.nextCursor })).data,
		).toEqual([{ id: 2, [unrelated]: 30 }]);
	});

	it('refuses cursor transport for a quoted user type named like a serial keyword', async () => {
		const db = await orm();
		await expect(
			db.select('aliasKeys').columns(['id']).orderBy('code').cursorPaginate({
				limit: 1,
			}),
		).rejects.toThrow(/No exact cursor transport for 'code'/);
		expect(submitted).toEqual([]);
	});

	it('refuses cursor transport for the introspected internal catalog char', async () => {
		const adapter = createPgAdapter(await getTestPool());
		const catalog = await adapter.introspect({
			schema: SCHEMA,
			include: ['alias_keys'],
		});
		const fromCatalog = createOrm({ model: catalog, adapter }).withSchema(
			SCHEMA,
		);
		const read = fromCatalog
			.select('alias_keys')
			.columns(['id'])
			.orderBy('flag');
		expect(await read.all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		const beforePagination = submitted.length;
		await expect(read.cursorPaginate({ limit: 1 })).rejects.toThrow(
			/No exact cursor transport for 'flag'/,
		);
		expect(submitted).toHaveLength(beforePagination);
	});

	it('never submits the page for a missing cursor key or unsupported order', async () => {
		const db = await orm();
		const read = db.select('posts').orderBy('title').orderBy('id');
		for (const cursor of [
			'',
			token({}),
			token({ title: 'a' }),
			token({ title: 'a', id: {} }),
			`${token({ title: 'a', id: 1 })}!`,
		]) {
			await expect(read.cursorPaginate({ cursor })).rejects.toThrow(/cursor/i);
		}
		for (const order of [1, fn('abs', exprRef('score'))] as const) {
			await expect(
				db.select('posts').orderBy(order).cursorPaginate(),
			).rejects.toThrow("Use orderBy(exprRef('table.column'))");
		}
		await expect(
			db.select('posts').orderBy('undeclared').cursorPaginate(),
		).rejects.toThrow(
			"Declared column 'posts.undeclared' is absent from the physical model",
		);
		expect(submitted).toEqual([]);
		await db.transaction(async (tx) => {
			const single = tx.select('posts').columns(['id']).orderBy('id');
			const before = submitted.length;
			await expect(
				single.cursorPaginate({ cursor: token({}) }),
			).rejects.toThrow(/missing.*id/i);
			expect(submitted).toHaveLength(before);
			expect((await single.cursorPaginate({ limit: 1 })).data).toEqual([
				{ id: 1 },
			]);
			expect(submitted.slice(before)).toEqual([
				{
					sql: `SELECT posts.id, CAST(posts.id AS text) AS __dbsp_cursor_0 FROM ${SCHEMA}.posts ORDER BY posts.id ASC NULLS LAST LIMIT 2`,
					parameters: [],
				},
			]);
		});
	});

	it('captures only the page and its original values before reversing and replacing hook rows', async () => {
		const receipts: unknown[] = [];
		const db = await orm(
			createHookManager().afterQuery(<R>(_ctx: unknown, rows: R): R => {
				receipts.push(structuredClone(rows));
				return [...(rows as { id: number }[])]
					.reverse()
					.map(({ id }) => ({ id: -id })) as R;
			}),
		);
		const read = db
			.select('posts')
			.columns(['id'])
			.include('author')
			.where(lte('id', 4))
			.orderBy('id');
		const first = await read.cursorPaginate({ limit: 2 });
		const second = await read.cursorPaginate({
			limit: 2,
			cursor: first.nextCursor,
		});
		expect(first.data).toEqual([{ id: -2 }, { id: -1 }]);
		expect(second.data).toEqual([{ id: -4 }, { id: -3 }]);
		expect(receipts).toEqual([
			[
				{ id: 1, author: { id: 1, label: 'z' } },
				{ id: 2, author: { id: 2, label: 'a' } },
			],
			[
				{ id: 3, author: { id: 3, label: 'd' } },
				{ id: 4, author: { id: 4, label: 'b' } },
			],
		]);
	});

	describe('window projections', () => {
		it('keeps the value each row has in the complete query, in both directions', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id', rowNumber().orderBy('id').as('rank')])
				.where(lte('id', 4))
				.orderBy('id');
			const complete = await read.all();
			expect(complete).toEqual([
				{ id: 1, rank: '1' },
				{ id: 2, rank: '2' },
				{ id: 3, rank: '3' },
				{ id: 4, rank: '4' },
			]);
			submitted.length = 0;

			const first = await read.cursorPaginate({ limit: 2 });
			const last = await read.cursorPaginate({
				limit: 2,
				cursor: first.nextCursor,
			});
			const back = await read.cursorPaginate({
				limit: 2,
				cursor: last.prevCursor,
				direction: 'backward',
			});

			expect(first.data).toEqual(complete.slice(0, 2));
			expect(last).toEqual({
				data: complete.slice(2),
				nextCursor: null,
				prevCursor: token({ id: 3 }),
				hasNextPage: false,
				hasPrevPage: true,
			});
			expect(back.data).toEqual(complete.slice(0, 2));
			expect(submitted).toEqual([
				{
					sql: `SELECT posts.id, row_number() OVER (ORDER BY posts.id ASC) AS rank, CAST(posts.id AS text) AS __dbsp_cursor_0 FROM ${SCHEMA}.posts WHERE posts.id <= $1 ORDER BY posts.id ASC NULLS LAST LIMIT 3`,
					parameters: [4],
				},
				{
					sql: `SELECT __dbsp_page.* FROM (SELECT posts.id, row_number() OVER (ORDER BY posts.id ASC) AS rank, CAST(posts.id AS text) AS __dbsp_cursor_0, posts.id AS __dbsp_sort_0 FROM ${SCHEMA}.posts WHERE posts.id <= $1) AS __dbsp_page WHERE __dbsp_page.__dbsp_sort_0 > $2 ORDER BY __dbsp_page.__dbsp_sort_0 ASC NULLS LAST LIMIT 3`,
					parameters: [4, 2],
				},
				{
					sql: `SELECT __dbsp_page.* FROM (SELECT posts.id, row_number() OVER (ORDER BY posts.id ASC) AS rank, CAST(posts.id AS text) AS __dbsp_cursor_0, posts.id AS __dbsp_sort_0 FROM ${SCHEMA}.posts WHERE posts.id <= $1) AS __dbsp_page WHERE __dbsp_page.__dbsp_sort_0 < $2 ORDER BY __dbsp_page.__dbsp_sort_0 DESC NULLS FIRST LIMIT 3`,
					parameters: [4, 3],
				},
			]);
		});

		it('sorts and seeks on nullable keys that are not selected', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id', lag('id').orderBy('id').as('previous')])
				.orderBy('title', 'desc', { nulls: 'last' })
				.orderBy('id');
			const complete = await read.all();
			expect(complete).toEqual([
				{ id: 2, previous: 1 },
				{ id: 5, previous: 4 },
				{ id: 1, previous: null },
				{ id: 3, previous: 2 },
				{ id: 4, previous: 3 },
			]);
			const a = await read.cursorPaginate({ limit: 2 });
			const b = await read.cursorPaginate({ limit: 2, cursor: a.nextCursor });
			const c = await read.cursorPaginate({ limit: 2, cursor: b.nextCursor });
			expect([...a.data, ...b.data, ...c.data]).toEqual(complete);
			const back = await read.cursorPaginate({
				limit: 2,
				cursor: c.prevCursor,
				direction: 'backward',
			});
			expect(back.data).toEqual(b.data);
		});

		it('numbers groups over the complete query', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['title', rowNumber().orderBy('title').as('rank')])
				.groupBy(['title'])
				.orderBy('title');
			const first = await read.cursorPaginate({ limit: 2 });
			const last = await read.cursorPaginate({
				limit: 2,
				cursor: first.nextCursor,
			});
			expect([...first.data, ...last.data]).toEqual([
				{ title: 'a', rank: '1' },
				{ title: 'b', rank: '2' },
				{ title: null, rank: '3' },
			]);
		});

		it('numbers only the groups that HAVING keeps', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns([
					'title',
					rowNumber().orderBy('title').as('rank'),
					fn('count', star()).as('n'),
				])
				.groupBy(['title'])
				.having(gt(fn('count', star()), 1))
				.orderBy('title');
			const first = await read.cursorPaginate({ limit: 1 });
			const last = await read.cursorPaginate({
				limit: 1,
				cursor: first.nextCursor,
			});
			expect(first.data).toEqual([{ title: 'b', rank: '1', n: '2' }]);
			expect(last.data).toEqual([{ title: null, rank: '2', n: '2' }]);
		});

		it('compares a floating sort key as a number', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id', rowNumber().orderBy('id').as('rank')])
				.orderBy('rating');
			let page = await read.cursorPaginate({ limit: 1 });
			expect(page.data).toEqual([{ id: 1, rank: '1' }]);
			for (const id of [2, 4, 3, 5]) {
				page = await read.cursorPaginate({ limit: 1, cursor: page.nextCursor });
				expect(page.data).toEqual([{ id, rank: String(id) }]);
			}
			expect(page.nextCursor).toBeNull();
		});

		it('sorts on a key of a joined table', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.join('author')
				.columns(['id', rowNumber().orderBy('id').as('rank')])
				.orderBy('author.id')
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 2 });
			const second = await read.cursorPaginate({
				limit: 2,
				cursor: first.nextCursor,
			});
			expect(first.data).toEqual([
				{ id: 1, rank: '1' },
				{ id: 5, rank: '5' },
			]);
			expect(second.data).toEqual([
				{ id: 2, rank: '2' },
				{ id: 3, rank: '3' },
			]);
		});

		it('keeps a public field named like a private sort column', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id', rowNumber().orderBy('id').as('__dbsp_sort_0')])
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 4 });
			expect(
				(await read.cursorPaginate({ limit: 4, cursor: first.nextCursor }))
					.data,
			).toEqual([{ id: 5, __dbsp_sort_0: '5' }]);
		});

		it('numbers rows within their partition', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns([
					'id',
					rowNumber().partitionBy('title').orderBy('id').as('rank'),
				])
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 4 });
			expect(
				(await read.cursorPaginate({ limit: 4, cursor: first.nextCursor }))
					.data,
			).toEqual([{ id: 5, rank: '2' }]);
		});

		it.each([
			'row_number() OVER (ORDER BY posts.id)',
			'row_number() over(ORDER BY posts.id)',
			'row_number() OVER /* by id */ (ORDER BY posts.id)',
			'row_number() OVER -- by id\n (ORDER BY posts.id)',
		])('keeps the value of a window written as raw SQL: %s', async (sql) => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id', raw(sql, 'rank')])
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 4 });
			expect(
				(await read.cursorPaginate({ limit: 4, cursor: first.nextCursor }))
					.data,
			).toEqual([{ id: 5, rank: '5' }]);
		});

		it('keeps a scalar subquery beside a window', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns([
					'id',
					rowNumber().orderBy('id').as('rank'),
					subquery('authors').count().asExpr('authors'),
				])
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 4 });
			expect(
				(await read.cursorPaginate({ limit: 4, cursor: first.nextCursor }))
					.data,
			).toEqual([{ id: 5, rank: '5', authors: '4' }]);
		});

		it("keeps the plain query for abs(score) and the raw text 'over'", async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns([
					'id',
					fn('abs', exprRef('score')).as('size'),
					raw("'over'", 'label'),
				])
				.orderBy('id');
			const cursor = token({ id: 4 });
			expect((await read.cursorPaginate({ limit: 1, cursor })).data).toEqual([
				{ id: 5, size: 20, label: 'over' },
			]);
			expect(submitted).toEqual([
				{
					sql: `SELECT posts.id, abs(score) AS size, 'over' AS label, CAST(posts.id AS text) AS __dbsp_cursor_0 FROM ${SCHEMA}.posts WHERE posts.id > $1 ORDER BY posts.id ASC NULLS LAST LIMIT 2`,
					parameters: [4],
				},
			]);
		});

		it('keeps a recursive inclusion beside a window', async () => {
			const db = await orm();
			const read = db
				.select('nodes')
				.columns(['id', rowNumber().orderBy('id').as('rank')])
				.where(lte('id', 2))
				.orderBy('id')
				.include('children', { recursive: true, direction: 'descendants' });
			const complete = await read.all();
			const first = await read.cursorPaginate({ limit: 1 });
			const last = await read.cursorPaginate({
				limit: 1,
				cursor: first.nextCursor,
			});
			expect(last.data).toMatchObject([
				{ id: 2, rank: '2', children: [{ id: 2, children: [{ id: 4 }] }] },
			]);
			expect([...first.data, ...last.data]).toEqual(complete);
		});

		it('keeps every column of a star and an included relation', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns([star(), rowNumber().orderBy('id').as('rank')])
				.include('author')
				.orderBy('id');
			const complete = await read.all();
			const first = await read.cursorPaginate({ limit: 3 });
			const last = await read.cursorPaginate({
				limit: 3,
				cursor: first.nextCursor,
			});
			expect(complete).toHaveLength(5);
			expect([...first.data, ...last.data]).toEqual(complete);
			expect(last.data[0]).toMatchObject({
				id: 4,
				score: 40,
				rank: '4',
				author: { id: 4, label: 'b' },
			});
		});
	});

	it('keeps the cursor of a page whose rows a hook removed', async () => {
		const db = await orm(
			createHookManager().afterQuery(<R>(_ctx: unknown, rows: R): R => {
				return (rows as { id: number }[]).filter(({ id }) => id > 3) as R;
			}),
		);
		const read = db
			.select('posts')
			.columns(['id'])
			.where(lte('id', 4))
			.orderBy('id');
		const first = await read.cursorPaginate({ limit: 2 });
		expect(first).toEqual({
			data: [],
			nextCursor: token({ id: 2 }),
			prevCursor: null,
			hasNextPage: true,
			hasPrevPage: false,
		});
		expect(
			(await read.cursorPaginate({ limit: 2, cursor: first.nextCursor })).data,
		).toEqual([{ id: 4 }]);
		expect(
			await read.cursorPaginate({
				limit: 1,
				cursor: token({ id: 4 }),
				direction: 'backward',
			}),
		).toEqual({
			data: [],
			nextCursor: token({ id: 3 }),
			prevCursor: token({ id: 3 }),
			hasNextPage: true,
			hasPrevPage: true,
		});
	});

	it('uses the seek and default filter of the root supplied by a before-query hook', async () => {
		const filtered = schema(model.definition, undefined, {
			defaultFilters: { authors: eq('id', 2), posts: not(eq('id', 3)) },
		});
		const hooks = createHookManager().beforeQuery((ctx) => ({
			...ctx,
			intent: {
				...ctx.intent,
				from: 'posts',
				select: { type: 'fields', fields: ['id', 'title'] },
				orderBy: [
					{ field: 'score', direction: 'desc' },
					{ field: 'id', direction: 'asc' },
				],
				where: not(eq('id', 2)),
			},
		}));
		const adapter = createPgAdapter(await getTestPool(), {
			dbCasing: 'snake_case',
		});
		const db = createOrm({ schema: filtered, adapter, hooks }).withSchema(
			SCHEMA,
		);
		const read = db.select('authors').columns(['id']).orderBy('id');
		const a = await read.cursorPaginate({ limit: 2 });
		const b = await read.cursorPaginate({ limit: 2, cursor: a.nextCursor });
		expect(a.data).toEqual([
			{ id: 4, title: null },
			{ id: 1, title: 'a' },
		]);
		expect(b.data).toEqual([{ id: 5, title: 'b' }]);
		expect(submitted[1]).toEqual({
			sql: `SELECT posts.id, posts.title, CAST(posts.score AS text) AS __dbsp_cursor_0, CAST(posts.id AS text) AS __dbsp_cursor_1 FROM ${SCHEMA}.posts WHERE NOT (posts.id = $1) AND NOT (posts.id = $2) AND (posts.score < $3 OR posts.score = $3 AND posts.id > $4) ORDER BY posts.score DESC NULLS FIRST, posts.id ASC NULLS LAST LIMIT 3`,
			parameters: [3, 2, 30, 1],
		});
	});

	it('hydrates recursive inclusions only from retained page rows', async () => {
		const db = await orm();
		const read = db
			.select('nodes')
			.where(lte('id', 2))
			.orderBy('id')
			.include('children', { recursive: true, direction: 'descendants' });
		const hydrate = ResultHydrator.prototype.hydrateIncludes;
		const receipts: number[][] = [];
		const spy = vi
			.spyOn(ResultHydrator.prototype, 'hydrateIncludes')
			.mockImplementation(function (
				this: ResultHydrator,
				rows,
				report,
				compiled,
			) {
				receipts.push((rows as { id: number }[]).map(({ id }) => id));
				hydrate.call(this, rows, report, compiled);
			});
		const page = await read
			.cursorPaginate({ limit: 1 })
			.finally(() => spy.mockRestore());
		expect(page.hasNextPage).toBe(true);
		expect(page.data).toEqual([
			{
				id: 1,
				parentId: null,
				children: [
					{
						id: 1,
						parentId: null,
						children: [{ id: 3, parentId: 1, children: [] }],
					},
				],
			},
		]);
		expect(receipts).toEqual([[1]]);
	});

	it('does not use a hydrated include as the cursor key with the same public name', async () => {
		// A model supplied directly can expose a relation under a column name.
		const relations = new Map(
			Array.from(model.model.relations, ([key, relation]) => {
				if (key === 'posts.author') {
					return ['posts.title', { ...relation, name: 'title' }];
				}
				if (key === 'authors.author_posts') {
					return ['authors.title_posts', { ...relation, name: 'title_posts' }];
				}
				return [key, relation];
			}),
		);
		const withTitle = new ModelIRImpl(new Map(model.model.tables), relations);
		const adapter = createPgAdapter(await getTestPool(), {
			dbCasing: 'snake_case',
		});
		const db = createOrm({ model: withTitle, adapter }).withSchema(SCHEMA);
		const read = db
			.select('posts')
			.columns(['id'])
			.include('title')
			.orderBy('title')
			.orderBy('id');
		const a = await read.cursorPaginate({ limit: 2 });
		expect(a.data).toEqual([
			{ id: 1, title: { id: 1, label: 'z' } },
			{ id: 2, title: { id: 2, label: 'a' } },
		]);
		const b = await read.cursorPaginate({ limit: 2, cursor: a.nextCursor });
		expect(b.data.map(({ id }) => id)).toEqual([5, 3]);
	});

	it('keeps overlapping reads of one builder independent', async () => {
		const started = deferred();
		const release = deferred();
		const db = await orm(
			createHookManager().beforeQuery(async (ctx) => {
				if (ctx.intent.limit === 2) {
					started.resolve();
					await release.promise;
				}
				return ctx;
			}),
		);
		const read = db.select('posts').columns(['id']).orderBy('id');
		const pending = read.cursorPaginate({ limit: 1, cursor: token({ id: 1 }) });
		await started.promise;
		const other = read
			.cursorPaginate({
				limit: 2,
				cursor: token({ id: 4 }),
				direction: 'backward',
			})
			.finally(() => release.resolve());
		const [firstResult, secondResult] = await Promise.all([pending, other]);
		expect(secondResult.data).toEqual([{ id: 2 }, { id: 3 }]);
		expect(firstResult.data).toEqual([{ id: 2 }]);
		expect(submitted.map(({ parameters }) => parameters)).toEqual([[4], [1]]);
		expect((await read.cursorPaginate({ limit: 2 })).data).toEqual([
			{ id: 1 },
			{ id: 2 },
		]);
	});

	it.each(['createdAt', 'localStamp', 'sequence', 'amount'] as const)(
		'keeps an exact %s through a page boundary',
		async (key) => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id'])
				.orderBy(key)
				.orderBy('id');
			const a = await read.cursorPaginate({ limit: 1 });
			const b = await read.cursorPaginate({ limit: 1, cursor: a.nextCursor });
			expect(a.data).toEqual([{ id: 1 }]);
			expect(b.data).toEqual([{ id: 2 }]);
			if (key === 'createdAt') {
				const tied = await read.cursorPaginate({
					limit: 1,
					cursor: b.nextCursor,
				});
				expect(tied.data).toEqual([{ id: 5 }]);
			}
		},
	);

	it('resumes the descending timestamp and ID order across a timestamp tie', async () => {
		const db = await orm();
		const first = await db
			.select('posts')
			.columns(['id'])
			.where(eq('title', 'b'))
			.orderBy('createdAt', 'desc')
			.orderBy('id', 'desc')
			.cursorPaginate({ limit: 1 });
		const second = await db
			.select('posts')
			.columns(['id'])
			.where(eq('title', 'b'))
			.orderBy('createdAt', 'desc')
			.orderBy('id', 'desc')
			.cursorPaginate({ limit: 1, cursor: first.nextCursor });
		expect(first.data).toEqual([{ id: 5 }]);
		expect(second.data).toEqual([{ id: 2 }]);
		expect(second.nextCursor).toBeNull();
	});

	it('resumes from a boolean key, true, false or NULL', async () => {
		const db = await orm();
		const read = db
			.select('tasks')
			.columns(['id'])
			.orderBy('done')
			.orderBy('id');
		const positions = [
			{ done: false, id: 2 },
			{ done: false, id: 5 },
			{ done: true, id: 1 },
			{ done: true, id: 4 },
		];
		let cursor: string | null = null;
		for (const position of positions) {
			const page = await read.cursorPaginate({ limit: 1, cursor });
			expect(page.data).toEqual([{ id: position.id }]);
			expect(page.nextCursor).toBe(token(position));
			cursor = page.nextCursor;
		}
		const last = await read.cursorPaginate({ limit: 1, cursor });
		expect(last.data).toEqual([{ id: 3 }]);
		expect(last.nextCursor).toBeNull();
		expect(last.prevCursor).toBe(token({ done: null, id: 3 }));
	});

	it('counts the groups of the scoped schema for offset pages', async () => {
		const db = await orm();
		const read = db
			.select('tasks')
			.columns(['id'])
			.groupBy(['id'])
			.orderBy('id');
		expect(await read.paginate({ page: 2, perPage: 3 })).toEqual({
			data: [{ id: 4 }, { id: 5 }],
			pagination: {
				page: 2,
				perPage: 3,
				total: 5,
				totalPages: 2,
				hasNextPage: false,
				hasPrevPage: true,
			},
		});
	});

	it('keeps a PostgreSQL floating value exact at lower output precision', async () => {
		const db = await orm();
		await db.transaction(async (tx) => {
			await tx.sql('SET LOCAL extra_float_digits = 0').execute();
			const read = tx.select('posts').columns(['id']).orderBy('rating');
			let page = await read.cursorPaginate({ limit: 1 });
			expect(page.data).toEqual([{ id: 1 }]);
			for (const id of [2, 4, 3, 5]) {
				page = await read.cursorPaginate({ limit: 1, cursor: page.nextCursor });
				expect(page.data).toEqual([{ id }]);
			}
			expect(page.nextCursor).toBeNull();
		});
	});

	it('accepts complete legacy scalar and tagged bigint bookmarks', async () => {
		const db = await orm();
		const ids = db.select('posts').columns(['id']);
		expect(
			(
				await ids.orderBy('id').cursorPaginate({
					limit: 1,
					cursor: token({ id: 1 }),
				})
			).data,
		).toEqual([{ id: 2 }]);
		const legacyBigint = Buffer.from(
			JSON.stringify([
				'bigint-v1',
				{ sequence: '9007199254740993' },
				['sequence'],
			]),
		).toString('base64');
		expect(
			(
				await ids.orderBy('sequence').cursorPaginate({
					limit: 1,
					cursor: legacyBigint,
				})
			).data,
		).toEqual([{ id: 2 }]);
		expect(submitted.map(({ parameters }) => parameters)).toEqual([
			[1],
			[9007199254740993n],
		]);
	});

	it('admits a declared ordered column with a local join', async () => {
		const db = await orm();
		const values = batchValues(
			[
				[1, 3, 4],
				[40, 30, 20],
			],
			['wanted', 'position'],
			['integer', 'integer'],
			{ alias: 'batch' },
		);
		const query = db
			.select('posts')
			.join(values, { on: eq('posts.id', ref('batch.wanted')), type: 'inner' })
			.columns(['id']);
		const read = query.orderBy('id');
		const first = await read.cursorPaginate({ limit: 2 });
		expect(first.data).toEqual([{ id: 1 }, { id: 3 }]);
		expect(
			(await read.cursorPaginate({ limit: 2, cursor: first.nextCursor })).data,
		).toEqual([{ id: 4 }]);
		const previous = submitted.length;
		await expect(
			query.orderBy('batch.position').cursorPaginate(),
		).rejects.toThrow(/source column/);
		expect(submitted).toHaveLength(previous);
	});

	it('requires DISTINCT to retain its cardinality, while direct DISTINCT and grouped keys paginate', async () => {
		const db = await orm();
		const grouped = db
			.select('posts')
			.groupBy(['title'])
			.count('id', 'n')
			.orderBy('title');
		const a = await grouped.cursorPaginate({ limit: 1 });
		expect(
			(await grouped.cursorPaginate({ limit: 1, cursor: a.nextCursor })).data,
		).toEqual([{ title: 'b', n: '2' }]);
		const direct = db
			.select('posts')
			.columns(['title'])
			.distinct()
			.orderBy('title');
		const first = await direct.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ title: 'a' }]);
		expect(
			(await direct.cursorPaginate({ limit: 2, cursor: first.nextCursor }))
				.data,
		).toEqual([{ title: 'b' }, { title: null }]);
		const previous = submitted.length;
		for (const read of [
			db
				.select('posts')
				.columns(['title', 'id'])
				.distinctOn('title')
				.orderBy('title')
				.orderBy('id'),
			db
				.select('posts')
				.columns(['title', lag('id').orderBy('id').as('previous')])
				.distinct()
				.orderBy('title'),
			db.select('posts').columns(['title']).distinct().orderBy('id'),
		]) {
			await expect(read.cursorPaginate()).rejects.toThrow(/DISTINCT/);
		}
		expect(submitted).toHaveLength(previous);
	});

	it('accepts a direct bare projection of the DISTINCT sort column', async () => {
		const db = await orm();
		const read = db
			.select('posts')
			.columns([exprRef('id')])
			.distinct()
			.orderBy('id');
		const first = await read.cursorPaginate({ limit: 1 });
		expect(first.data).toEqual([{ id: 1 }]);
		expect(
			(await read.cursorPaginate({ limit: 1, cursor: first.nextCursor })).data,
		).toEqual([{ id: 2 }]);
	});
});

it('uses one lookahead for a public page size of zero', async () => {
	const db = await orm();
	const page = await db
		.select('posts')
		.columns(['id'])
		.orderBy('id')
		.cursorPaginate({ limit: 0 });
	expect(page).toEqual({
		data: [],
		nextCursor: null,
		prevCursor: null,
		hasNextPage: true,
		hasPrevPage: false,
	});
	expect(submitted).toEqual([
		{
			sql: `SELECT posts.id, CAST(posts.id AS text) AS __dbsp_cursor_0 FROM ${SCHEMA}.posts ORDER BY posts.id ASC NULLS LAST LIMIT 1`,
			parameters: [],
		},
	]);
});

function limitHooks(cap: number, offset: number, bound: boolean) {
	const form = (value: number) =>
		bound ? ({ kind: 'param', value } as const) : value;
	return createHookManager().beforeQuery((ctx) => ({
		...ctx,
		intent: { ...ctx.intent, limit: form(cap), offset: form(offset) },
	}));
}

describe.each([false, true])(
	'effective pagination limits (bound=%s)',
	(bound) => {
		it('refuses OFFSET 1 before any paginated SELECT', async () => {
			const db = await orm(limitHooks(3, 1, bound));
			const read = db.select('posts').columns(['id']).orderBy('id');
			await expect(read.cursorPaginate({ limit: 2 })).rejects.toThrow(/OFFSET/);
			expect(submitted).toEqual([]);
		});

		it.each([3, 4])(
			'uses one lookahead and advances both pages with cap %s and OFFSET 0',
			async (cap) => {
				const db = await orm(limitHooks(cap, 0, bound));
				const read = db
					.select('posts')
					.columns(['id'])
					.where(lte('id', 4))
					.orderBy(db.tables.posts.id);
				const a = await read.cursorPaginate({ limit: 2 });
				const b = await read.cursorPaginate({ limit: 2, cursor: a.nextCursor });
				expect(a.data).toEqual([{ id: 1 }, { id: 2 }]);
				expect(b.data).toEqual([{ id: 3 }, { id: 4 }]);
				expect(
					submitted.map(({ sql }) => sql.slice(sql.lastIndexOf('LIMIT '))),
				).toEqual(['LIMIT 3', 'LIMIT 3']);
			},
		);

		it('preserves a zero cap without acquiring lookahead', async () => {
			const db = await orm(limitHooks(0, 0, bound));
			const read = db
				.select('posts')
				.columns(['id'])
				.orderBy(db.tables.posts.id);
			expect(await read.cursorPaginate({ limit: 2 })).toEqual({
				data: [],
				nextCursor: null,
				prevCursor: null,
				hasNextPage: false,
				hasPrevPage: false,
			});
			expect(submitted[0]?.sql).toMatch(/LIMIT 0$/);
		});

		it.each([-1, 1.5, Number.NaN])(
			'refuses the cap %s of a hook before dispatch',
			async (cap) => {
				const db = await orm(limitHooks(cap, 0, bound));
				await expect(
					db.select('posts').orderBy('id').cursorPaginate({ limit: 2 }),
				).rejects.toThrow(
					'SQL LIMIT and OFFSET must be non-negative safe integers',
				);
				expect(submitted).toEqual([]);
			},
		);

		it('refuses a positive cap below the required lookahead before dispatch', async () => {
			const db = await orm(limitHooks(2, 0, bound));
			await expect(
				db.select('posts').orderBy('id').cursorPaginate({ limit: 2 }),
			).rejects.toThrow(/lookahead/);
			expect(submitted).toEqual([]);
		});
	},
);

it('allows the SQL of the hook itself before refusing the paginated statement', async () => {
	const adapter = createPgAdapter(await getTestPool(), {
		dbCasing: 'snake_case',
	});
	const receipts: unknown[] = [];
	const hooks = createHookManager().beforeQuery(async (ctx) => {
		receipts.push(
			await adapter.executeRaw(
				`SELECT id FROM ${SCHEMA}.authors WHERE id = $1`,
				[1],
			),
		);
		return {
			...ctx,
			intent: { ...ctx.intent, offset: { kind: 'param', value: 1 } },
		};
	});
	const errors: unknown[] = [];
	let received: unknown;
	const db = createOrm({
		schema: model,
		adapter,
		hooks: hooks.onError((ctx) => {
			errors.push([receipts.length, ctx.phase, 'sql' in ctx]);
			received = ctx.error;
			return undefined;
		}),
	}).withSchema(SCHEMA);
	const refusal = await db
		.select('posts')
		.orderBy('id')
		.cursorPaginate()
		.catch((error: unknown) => error);
	expect(refusal).toMatchObject({ message: expect.stringMatching(/OFFSET/) });
	expect(errors).toEqual([[1, 'prepare', false]]);
	expect(received).toBe(refusal);
	expect(receipts).toEqual([[{ id: 1 }]]);
	expect(submitted).toEqual([
		{
			sql: `SELECT id FROM ${SCHEMA}.authors WHERE id = $1`,
			parameters: [1],
		},
	]);
});
