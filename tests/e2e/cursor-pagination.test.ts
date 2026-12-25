import { createPgAdapter, nextval, PgAdapter } from '@dbsp/adapter-pgsql';
import {
	and,
	batchValues,
	cast,
	createHookManager,
	createOrm,
	eq,
	exists,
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
	relationColumn,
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

	it('pages by the relation that has the SQL name of the root (#2130)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			// The relation sorts the rows in the reverse order of the root.
			await client.query(`
				CREATE TEMP TABLE people (id integer PRIMARY KEY, score integer);
				CREATE TEMP TABLE user_profiles (
					id integer PRIMARY KEY,
					score integer,
					person_id integer
				);
				INSERT INTO people VALUES (1, 30), (2, 20), (3, 10);
				INSERT INTO user_profiles VALUES (1, 1, 1), (2, 2, 2), (3, 3, 3);
			`);
			const read = createOrm({
				schema: schema({
					people: { id, score: 'integer' },
					userProfiles: {
						id,
						score: 'integer',
						personId: ref('people', { as: 'user_profiles' }),
					},
				}),
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					dbCasing: 'snake_case',
				}),
			})
				.select('userProfiles')
				.columns(['id'])
				.join('user_profiles', { as: 'p' })
				.orderBy('user_profiles.score')
				.orderBy('id');
			const first = await read.cursorPaginate({ limit: 2 });
			const second = await read.cursorPaginate({
				limit: 2,
				cursor: first.nextCursor,
			});
			expect(first.data).toEqual([{ id: 3 }, { id: 2 }]);
			expect(second.data).toEqual([{ id: 1 }]);
		} finally {
			client.release(true);
		}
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
				// A `binary: true` pool answers in text too: the same text parsers run.
				expect(await read.all()).toEqual([
					{ id: 2, title: '1:a', label: '2:a' },
					{ id: 4, title: '1:b', label: '2:b' },
					{ id: 6, title: null, label: null },
					{ id: 8, title: null, label: null },
				]);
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
				expect(first.data).toEqual([{ id: 2, title: '1:a', label: '2:a' }]);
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
				expect(second.data).toEqual([{ id: 4, title: '1:b', label: '2:b' }]);
				expect(second.nextCursor).toBe(token({ id: 2 }));
				expect(second.prevCursor).toBe(token({ id: 2 }));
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
			// @ts-expect-error not a column of posts
			db.select('posts').orderBy('undeclared').cursorPaginate(),
		).rejects.toThrow("Table 'posts' has no column 'undeclared'");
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
				{ id: 1, rank: 1n },
				{ id: 2, rank: 2n },
				{ id: 3, rank: 3n },
				{ id: 4, rank: 4n },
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
				{ title: 'a', rank: 1n },
				{ title: 'b', rank: 2n },
				{ title: null, rank: 3n },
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
			expect(first.data).toEqual([{ title: 'b', rank: 1n, n: 2n }]);
			expect(last.data).toEqual([{ title: null, rank: 2n, n: 2n }]);
		});

		it('compares a floating sort key as a number', async () => {
			const db = await orm();
			const read = db
				.select('posts')
				.columns(['id', rowNumber().orderBy('id').as('rank')])
				.orderBy('rating');
			let page = await read.cursorPaginate({ limit: 1 });
			expect(page.data).toEqual([{ id: 1, rank: 1n }]);
			for (const id of [2, 4, 3, 5]) {
				page = await read.cursorPaginate({ limit: 1, cursor: page.nextCursor });
				expect(page.data).toEqual([{ id, rank: BigInt(id) }]);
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
				{ id: 1, rank: 1n },
				{ id: 5, rank: 5n },
			]);
			expect(second.data).toEqual([
				{ id: 2, rank: 2n },
				{ id: 3, rank: 3n },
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
			).toEqual([{ id: 5, __dbsp_sort_0: 5n }]);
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
			).toEqual([{ id: 5, rank: 2n }]);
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
			).toEqual([{ id: 5, rank: 5n }]);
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
			).toEqual([{ id: 5, rank: 5n, authors: 4n }]);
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
				{ id: 2, rank: 2n, children: [{ id: 2, children: [{ id: 4 }] }] },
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
				rank: 4n,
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
				if (key === 'authors.posts') {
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
		expect(a.data).toEqual([{ title: 'a', n: 1n }]);
		expect(
			(await grouped.cursorPaginate({ limit: 1, cursor: a.nextCursor })).data,
		).toEqual([{ title: 'b', n: 2n }]);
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

describe('paginate() totals count the rows the read returns', () => {
	const staffTables = {
		units: { id, name: 'text', budget: { type: 'bigint', js: 'number' } },
		staff: {
			id,
			name: 'text',
			office: 'integer',
			unitId: ref('units', {
				as: 'unit',
				inverse: { name: 'members', many: true },
				nullable: true,
			}),
			gone: 'boolean',
		},
	} as const;
	const STAFF = `FROM ${SCHEMA}.staff`;

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`
			CREATE TABLE units (id integer PRIMARY KEY, name text NOT NULL, budget bigint NOT NULL);
			INSERT INTO units VALUES (1, 'Sales', 10), (2, 'Support', 20), (3, 'Legal', 30);
			CREATE TABLE staff (
				id integer PRIMARY KEY, name text NOT NULL, office integer NOT NULL,
				unit_id integer REFERENCES units(id), gone boolean NOT NULL
			);
			INSERT INTO staff VALUES
				(1, 'Ada', 1, 1, false), (2, 'Bob', 1, 1, false), (3, 'Cid', 2, 2, false),
				(4, 'Dan', 2, NULL, false), (5, 'Eve', 1, 1, true);
			CREATE SEQUENCE staff_seq;
		`,
		);
	});

	async function staffOrm(
		options: {
			hooks?: ReturnType<typeof createHookManager>;
			hideGone?: boolean;
			compileCache?: boolean;
		} = {},
	) {
		return createOrm({
			schema: schema(
				staffTables,
				undefined,
				options.hideGone
					? { defaultFilters: { staff: eq('gone', false) } }
					: undefined,
			),
			adapter: createPgAdapter(await getTestPool(), { dbCasing: 'snake_case' }),
			...(options.hooks && { hooks: options.hooks }),
			...(options.compileCache && { compileCache: true }),
		}).withSchema(SCHEMA);
	}
	const officeOne = () =>
		createHookManager().beforeQuery((ctx) => ({
			...ctx,
			intent: { ...ctx.intent, where: eq('office', 1) },
		}));
	const laterPeer = {
		as: 'peer',
		on: and(eq('id', exprRef('peer.id')), gt(exprRef('peer.id'), 1)),
	};

	it('counts the rows of a distinct read', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['office'])
			.distinct()
			.orderBy('office');
		expect(await read.paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ office: 1 }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 2,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the distinct values of a nullable column, NULL included', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['unitId'])
			.distinct()
			.orderBy('unitId');
		expect(await read.paginate({ page: 1, perPage: 2 })).toEqual({
			data: [{ unitId: 1 }, { unitId: 2 }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the distinct pairs of two columns, each changing the total, NULL included', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['unitId', 'gone'])
			.distinct()
			.orderBy('unitId')
			.orderBy('gone');
		expect(await read.paginate({ page: 1, perPage: 2 })).toEqual({
			data: [
				{ unitId: 1, gone: false },
				{ unitId: 1, gone: true },
			],
			pagination: {
				page: 1,
				perPage: 2,
				total: 4,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the rows of a distinctOn read', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id', 'office'])
			.distinctOn('office')
			.orderBy('office')
			.orderBy('id')
			.paginate({ page: 1, perPage: 1 });
		expect(page).toEqual({
			data: [{ id: 1, office: 1 }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 2,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts a distinctOn read ordered by its key and then an expression', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id', 'office'])
			.distinctOn('office')
			.orderBy('office')
			.orderBy(fn('lower', exprRef('name')))
			.paginate({ page: 1, perPage: 1 });
		expect(page).toEqual({
			data: [{ id: 1, office: 1 }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 2,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the rows a set-returning column adds under distinctOn', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns([
				'office',
				fn('generate_series', literal(1), literal(3)).as('n'),
			])
			.distinctOn('office')
			.orderBy('office')
			.paginate({ page: 1, perPage: 2 });
		expect(page).toEqual({
			data: [
				{ office: 1, n: 1 },
				{ office: 1, n: 2 },
			],
			pagination: {
				page: 1,
				perPage: 2,
				total: 6,
				totalPages: 3,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the rows a set-returning column adds', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id', fn('generate_series', literal(1), literal(2)).as('n')])
			.orderBy('id')
			.paginate({ page: 1, perPage: 4 });
		expect(page).toEqual({
			data: [
				{ id: 1, n: 1 },
				{ id: 1, n: 2 },
				{ id: 2, n: 1 },
				{ id: 2, n: 2 },
			],
			pagination: {
				page: 1,
				perPage: 4,
				total: 10,
				totalPages: 3,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the groups of a column other than the primary key, NULL group included', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['unitId'])
			.groupBy(['unitId'])
			.orderBy('unitId');
		expect(await read.paginate({ page: 2, perPage: 2 })).toEqual({
			data: [{ unitId: null }],
			pagination: {
				page: 2,
				perPage: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: false,
				hasPrevPage: true,
			},
		});
	});

	it('counts the groups a having on an aggregate alias keeps', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['office'])
			.count('id', 'n')
			.groupBy(['office'])
			.having(gt('n', 2));
		expect(await read.paginate({ page: 1, perPage: 2 })).toEqual({
			data: [{ office: 1, n: 3n }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 1,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: false,
			},
		});
	});

	it('counts the one row of an aggregate read, on every page', async () => {
		const db = await staffOrm();
		const read = () => db.select('staff').count('id', 'n');
		expect(await read().paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ n: 5n }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 1,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: false,
			},
		});
		expect(await read().paginate({ page: 2, perPage: 1 })).toEqual({
			data: [],
			pagination: {
				page: 2,
				perPage: 1,
				total: 1,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: true,
			},
		});
	});

	it('counts the rows a declared relation join multiplies', async () => {
		const db = await staffOrm();
		const read = db
			.select('units')
			.columns(['id'])
			.join('members')
			.orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 3 })).toEqual({
			data: [{ id: 1 }, { id: 1 }, { id: 1 }],
			pagination: {
				page: 1,
				perPage: 3,
				total: 4,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts only the rows an inner include keeps', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id'])
			.include('unit', { join: 'inner' })
			.orderBy('id')
			.paginate({ page: 1, perPage: 2 });
		expect(page).toEqual({
			data: [
				{ id: 1, unit: { id: 1, name: 'Sales', budget: 10 } },
				{ id: 2, unit: { id: 1, name: 'Sales', budget: 10 } },
			],
			pagination: {
				page: 1,
				perPage: 2,
				total: 4,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts only the rows an inner include with a where keeps', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id'])
			.include('unit', { join: 'inner', where: eq('name', 'Sales') })
			.orderBy('id')
			.paginate({ page: 2, perPage: 2 });
		expect(page).toEqual({
			data: [{ id: 5, unit: { id: 1, name: 'Sales', budget: 10 } }],
			pagination: {
				page: 2,
				perPage: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: false,
				hasPrevPage: true,
			},
		});
	});

	it('counts one row per parent of a to-many include', async () => {
		const db = await staffOrm();
		const page = await db
			.select('units')
			.include('members')
			.orderBy('id')
			.paginate({ page: 1, perPage: 2 });
		expect(page.pagination).toEqual({
			page: 1,
			perPage: 2,
			total: 3,
			totalPages: 2,
			hasNextPage: true,
			hasPrevPage: false,
		});
		expect(
			// The string include() API does not type the included relation.
			(page.data as unknown as { id: number; members: { id: number }[] }[]).map(
				(unit) => [unit.id, unit.members.map((member) => member.id)],
			),
		).toEqual([
			[1, [1, 2, 5]],
			[2, [3]],
		]);
	});

	it('counts one row per member of a lateral to-many include, its flat rows', async () => {
		const db = await staffOrm();
		const page = await db
			.select('units')
			.columns(['id'])
			.include('members')
			.orderBy('id')
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.paginate({ page: 1, perPage: 3 });
		expect(page.pagination).toEqual({
			page: 1,
			perPage: 3,
			total: 5,
			totalPages: 2,
			hasNextPage: true,
			hasPrevPage: false,
		});
		expect(
			(page.data as unknown as { id: number; members: { id: number } }[])
				.map((row) => [row.id, row.members.id])
				.sort(([, a], [, b]) => (a as number) - (b as number)),
		).toEqual([
			[1, 1],
			[1, 2],
			[1, 5],
		]);
	});

	it('counts the rows a join keeps', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['id'])
			.join('staff', laterPeer)
			.orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 2 })).toEqual({
			data: [{ id: 2 }, { id: 3 }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 4,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the rows a beforeQuery hook keeps', async () => {
		const db = await staffOrm({ hooks: officeOne() });
		const read = db.select('staff').columns(['id']).orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 2 })).toEqual({
			data: [{ id: 1 }, { id: 2 }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts the rows a beforeQuery hook and a join both keep', async () => {
		const db = await staffOrm({ hooks: officeOne() });
		const read = db
			.select('staff')
			.columns(['id'])
			.join('staff', laterPeer)
			.orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 2 })).toEqual({
			data: [{ id: 2 }, { id: 5 }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 2,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: false,
			},
		});
	});

	it('counts the groups left by a beforeQuery hook', async () => {
		const db = await staffOrm({ hooks: officeOne() });
		const read = db.select('staff').columns(['office']).groupBy(['office']);
		expect(await read.paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ office: 1 }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 1,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: false,
			},
		});
	});

	it('counts the rows a default filter and an inner include keep', async () => {
		const db = await staffOrm({ hideGone: true });
		const page = await db
			.select('staff')
			.columns(['id'])
			.include('unit', { join: 'inner' })
			.orderBy('id')
			.paginate({ page: 2, perPage: 2 });
		expect(page.pagination).toEqual({
			page: 2,
			perPage: 2,
			total: 3,
			totalPages: 2,
			hasNextPage: false,
			hasPrevPage: true,
		});
		expect(page.data.map((row) => row.id)).toEqual([3]);
	});

	it('applies the default filter to the count after a hook replaces the where', async () => {
		const db = await staffOrm({ hideGone: true, hooks: officeOne() });
		const read = db
			.select('staff')
			.columns(['id'])
			.where(eq('id', 4))
			.orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ id: 1 }],
			pagination: {
				page: 1,
				perPage: 1,
				total: 2,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('locks the page rows and counts without a lock', async () => {
		const db = await staffOrm();
		await db.transaction(async (tx) => {
			submitted.length = 0;
			const page = await tx
				.select('staff')
				.columns(['id'])
				.orderBy('id')
				.forUpdate()
				.paginate({ page: 1, perPage: 2 });
			expect(page).toEqual({
				data: [{ id: 1 }, { id: 2 }],
				pagination: {
					page: 1,
					perPage: 2,
					total: 5,
					totalPages: 3,
					hasNextPage: true,
					hasPrevPage: false,
				},
			});
			expect(submitted.map((entry) => entry.sql)).toEqual([
				`SELECT staff.id ${STAFF} ORDER BY staff.id ASC LIMIT 2 OFFSET 0 FOR UPDATE`,
				`SELECT count(*) AS _count FROM (SELECT staff.id ${STAFF}) AS _count_subq`,
			]);
		});
	});

	it('skips a locked row in the page and counts it in the total', async () => {
		const pool = await getTestPool();
		const holder = await pool.connect();
		try {
			await holder.query('BEGIN');
			await holder.query(`SELECT id ${STAFF} WHERE id = 1 FOR UPDATE`);
			const db = await staffOrm();
			const page = await db.transaction((tx) =>
				tx
					.select('staff')
					.columns(['id'])
					.orderBy('id')
					.forUpdate()
					.skipLocked()
					.paginate({ page: 1, perPage: 2 }),
			);
			expect(page).toEqual({
				data: [{ id: 2 }, { id: 3 }],
				pagination: {
					page: 1,
					perPage: 2,
					total: 5,
					totalPages: 3,
					hasNextPage: true,
					hasPrevPage: false,
				},
			});
		} finally {
			await holder.query('ROLLBACK').then(
				() => holder.release(),
				(error: Error) => {
					holder.release(error);
					throw error;
				},
			);
		}
	});

	it.each([
		['read committed', 6],
		['repeatable read', 5],
	] as const)(
		'counts at its own snapshot under %s',
		async (isolationLevel, total) => {
			const pool = await getTestPool();
			let reads = 0;
			const hooks = createHookManager().beforeQuery(async (ctx) => {
				reads += 1;
				if (reads === 2)
					await pool.query(
						`INSERT INTO ${SCHEMA}.staff VALUES (6, 'Fay', 2, 2, false)`,
					);
				return ctx;
			});
			const db = await staffOrm({ hooks });
			try {
				const page = await db.transaction(
					(tx) =>
						tx
							.select('staff')
							.columns(['id'])
							.orderBy('id')
							.paginate({ page: 1, perPage: 10 }),
					{ isolationLevel },
				);
				expect(page.data).toEqual([
					{ id: 1 },
					{ id: 2 },
					{ id: 3 },
					{ id: 4 },
					{ id: 5 },
				]);
				expect(page.pagination.total).toBe(total);
				const { rows } = await pool.query(
					`SELECT count(*)::int AS n FROM ${SCHEMA}.staff`,
				);
				expect(rows).toEqual([{ n: 6 }]);
			} finally {
				await pool.query(`DELETE FROM ${SCHEMA}.staff WHERE id = 6`);
			}
		},
	);

	it('keeps an ordering expression in the count, and leaves out the column keys', async () => {
		const db = await staffOrm();
		const byMax = await db
			.select('staff')
			.columns([literal(1).as('x')])
			.orderBy(fn('max', exprRef('id')))
			.paginate({ page: 1, perPage: 2 });
		expect(byMax).toEqual({
			data: [{ x: 1 }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 1,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: false,
			},
		});
		expect(submitted[1]?.sql).toBe(
			`SELECT count(*) AS _count FROM (SELECT 1 AS x ${STAFF} ORDER BY max(id) ASC) AS _count_subq`,
		);
		submitted.length = 0;
		await db
			.select('staff')
			.orderBy('office')
			.orderBy('id')
			.paginate({ page: 1, perPage: 2 });
		expect(submitted[1]?.sql).toBe(
			`SELECT count(*) AS _count FROM (SELECT staff.* ${STAFF}) AS _count_subq`,
		);
	});

	it('gives the count hook a bigint total beside a relation column named _count', async () => {
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (!ctx.sql?.includes('_count_subq')) return rows;
			const [count] = rows as unknown as { _count: bigint }[];
			return [
				{ _count: (count as { _count: bigint })._count + 1n },
			] as typeof rows;
		});
		const db = await staffOrm({ hooks });
		const page = await db
			.select('staff')
			.join('unit')
			.columns([relationColumn('unit', 'budget', '_count')])
			.orderBy('id')
			.paginate({ page: 1, perPage: 5 });
		expect(page.data).toEqual([
			{ _count: 10 },
			{ _count: 10 },
			{ _count: 20 },
			{ _count: 10 },
		]);
		expect(page.pagination.total).toBe(5);
	});

	it('evaluates a nextval column for every counted row', async () => {
		const db = await staffOrm();
		await db
			.select('staff')
			.columns(['id', nextval(`${SCHEMA}.staff_seq`).as('n')])
			.orderBy('id')
			.paginate({ page: 1, perPage: 2 });
		const pool = await getTestPool();
		const { rows } = await pool.query(
			`SELECT last_value FROM ${SCHEMA}.staff_seq`,
		);
		expect(rows).toEqual([{ last_value: '7' }]);
	});

	it('runs one statement with withCount: false', async () => {
		const db = await staffOrm();
		await db
			.select('staff')
			.orderBy('id')
			.paginate({ page: 1, perPage: 2, withCount: false });
		expect(submitted.map((entry) => entry.sql)).toEqual([
			`SELECT staff.* ${STAFF} ORDER BY staff.id ASC LIMIT 2 OFFSET 0`,
		]);
	});

	it('replaces the read limit and offset with the page and counts without them', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id'])
			.orderBy('id')
			.limit(2)
			.offset(1)
			.paginate({ page: 1, perPage: 10 });
		expect(page).toEqual({
			data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
			pagination: {
				page: 1,
				perPage: 10,
				total: 5,
				totalPages: 1,
				hasNextPage: false,
				hasPrevPage: false,
			},
		});
	});

	it.each([
		['the read first', true],
		['the page first', false],
	])(
		'gives the rows and the total of one unordered read with the compile cache, %s',
		async (_label, readFirst) => {
			const db = await staffOrm({ compileCache: true });
			const read = () => db.select('staff').columns(['office']).distinct();
			const offices = (rows: { office: number }[]) =>
				rows.map((row) => row.office).sort();
			if (readFirst) expect(offices(await read().all())).toEqual([1, 2]);
			const page = await read().paginate({ page: 1, perPage: 2 });
			expect(offices(page.data)).toEqual([1, 2]);
			expect(page.pagination.total).toBe(2);
			expect(offices(await read().all())).toEqual([1, 2]);
		},
	);

	const pageOf = (
		page: number,
		perPage: number,
		total: number,
		totalPages: number,
	) => ({
		page,
		perPage,
		total,
		totalPages,
		hasNextPage: page < totalPages,
		hasPrevPage: page > 1,
	});

	it('counts the rows a where keeps, and none when it keeps none', async () => {
		const db = await staffOrm();
		const read = (id?: number) =>
			db
				.select('staff')
				.columns(['id'])
				.where(id === undefined ? eq('office', 2) : eq('id', id))
				.orderBy('id');
		expect(await read().paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ id: 3 }],
			pagination: pageOf(1, 1, 2, 2),
		});
		expect(await read(99).paginate({ page: 1, perPage: 1 })).toEqual({
			data: [],
			pagination: pageOf(1, 1, 0, 0),
		});
	});

	it('counts the parents an exists keeps', async () => {
		const db = await staffOrm();
		const read = db
			.select('units')
			.columns(['id'])
			.where(exists('members'))
			.orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ id: 1 }],
			pagination: pageOf(1, 1, 2, 2),
		});
	});

	it('counts the rows an explicit join multiplies', async () => {
		const db = await staffOrm();
		const read = db
			.select('staff')
			.columns(['id'])
			.join('staff', { as: 'peer', on: eq('office', exprRef('peer.office')) })
			.orderBy('id');
		expect(await read.paginate({ page: 1, perPage: 3 })).toEqual({
			data: [{ id: 1 }, { id: 1 }, { id: 1 }],
			pagination: pageOf(1, 3, 13, 5),
		});
	});

	it.each([
		['asc', 4],
		['desc', 9],
	] as const)(
		'counts the rows of the row distinctOn keeps with the id %s',
		async (direction, total) => {
			const db = await staffOrm();
			const page = await db
				.select('staff')
				.columns([
					'office',
					fn('generate_series', literal(1), exprRef('id')).as('n'),
				])
				.distinctOn('office')
				.orderBy('office')
				.orderBy('id', direction)
				.paginate({ page: 1, perPage: 10 });
			expect(page.pagination).toEqual(pageOf(1, 10, total, 1));
			expect(page.data).toHaveLength(total);
		},
	);

	it('counts the one row of an aggregate column without a groupBy', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns([fn('count', literal(1)).as('n')])
			.paginate({ page: 1, perPage: 2 });
		expect(page.pagination).toEqual(pageOf(1, 2, 1, 1));
	});

	it('counts the rows a left include keeps without their relation', async () => {
		const db = await staffOrm();
		const page = await db
			.select('staff')
			.columns(['id'])
			.include('unit', { join: 'left' })
			.orderBy('id')
			.paginate({ page: 2, perPage: 2 });
		expect(page).toEqual({
			data: [
				{ id: 3, unit: { id: 2, name: 'Support', budget: 20 } },
				{ id: 4, unit: null },
			],
			pagination: pageOf(2, 2, 5, 3),
		});
	});

	it('applies the default filter to the count of a plain read and of a joined read', async () => {
		const db = await staffOrm({ hideGone: true });
		expect(
			await db
				.select('staff')
				.columns(['id'])
				.orderBy('id')
				.paginate({ page: 1, perPage: 3 }),
		).toEqual({
			data: [{ id: 1 }, { id: 2 }, { id: 3 }],
			pagination: pageOf(1, 3, 4, 2),
		});
		expect(
			await db
				.select('staff')
				.columns(['id'])
				.join('staff', laterPeer)
				.orderBy('id')
				.paginate({ page: 1, perPage: 2 }),
		).toEqual({ data: [{ id: 2 }, { id: 3 }], pagination: pageOf(1, 2, 3, 2) });
	});

	it.each([
		[{ limit: 2 }, 2, 1],
		[{ offset: 1 }, 4, 1],
		[{ limit: 0 }, 0, 0],
	] as const)(
		'applies the bounds %o a hook sets on the count',
		async (bounds, total, totalPages) => {
			const hooks = createHookManager().beforeQuery((ctx) =>
				ctx.intent.limit === undefined
					? { ...ctx, intent: { ...ctx.intent, ...bounds } }
					: ctx,
			);
			const db = await staffOrm({ hooks });
			const page = await db
				.select('staff')
				.columns(['id'])
				.orderBy('id')
				.paginate({ page: 1, perPage: 10 });
			expect(page).toEqual({
				data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
				pagination: pageOf(1, 10, total, totalPages),
			});
		},
	);

	it('locks a later page and counts without a lock', async () => {
		const db = await staffOrm();
		await db.transaction(async (tx) => {
			submitted.length = 0;
			const page = await tx
				.select('staff')
				.columns(['id'])
				.orderBy('id')
				.forUpdate()
				.paginate({ page: 2, perPage: 2 });
			expect(page).toEqual({
				data: [{ id: 3 }, { id: 4 }],
				pagination: pageOf(2, 2, 5, 3),
			});
			expect(submitted.map((entry) => entry.sql)).toEqual([
				`SELECT staff.id ${STAFF} ORDER BY staff.id ASC LIMIT 2 OFFSET 2 FOR UPDATE`,
				`SELECT count(*) AS _count FROM (SELECT staff.id ${STAFF}) AS _count_subq`,
			]);
		});
	});

	it('counts every row when the default filters are off for the read', async () => {
		const db = (await staffOrm({ hideGone: true })).withoutDefaultFilters();
		expect(
			await db
				.select('staff')
				.columns(['id'])
				.orderBy('id')
				.paginate({ page: 1, perPage: 3 }),
		).toEqual({
			data: [{ id: 1 }, { id: 2 }, { id: 3 }],
			pagination: {
				page: 1,
				perPage: 3,
				total: 5,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('leaves out of the total a filter a hook adds only to reads with a limit', async () => {
		const hooks = createHookManager().beforeQuery((ctx) =>
			ctx.intent.limit === undefined
				? ctx
				: { ...ctx, intent: { ...ctx.intent, where: eq('office', 1) } },
		);
		const db = await staffOrm({ hooks });
		expect(
			await db
				.select('staff')
				.columns(['id'])
				.orderBy('id')
				.paginate({ page: 1, perPage: 2 }),
		).toEqual({
			data: [{ id: 1 }, { id: 2 }],
			pagination: {
				page: 1,
				perPage: 2,
				total: 5,
				totalPages: 3,
				hasNextPage: true,
				hasPrevPage: false,
			},
		});
	});

	it('counts through the expression ordering of a distinctOn, a left include and a json_agg include', async () => {
		const db = await staffOrm();
		const sqlOfCount = async (read: {
			paginate: (o: { page: number; perPage: number }) => Promise<unknown>;
		}) => {
			submitted.length = 0;
			await read.paginate({ page: 1, perPage: 1 });
			return submitted[1]?.sql;
		};
		expect(
			await sqlOfCount(
				db
					.select('staff')
					.columns(['id', 'office'])
					.distinctOn('office')
					.orderBy('office')
					.orderBy(fn('lower', exprRef('name'))),
			),
		).toBe(
			`SELECT count(*) AS _count FROM (SELECT DISTINCT ON (office) staff.id, staff.office ${STAFF} ORDER BY staff.office ASC, lower(name) ASC) AS _count_subq`,
		);
		expect(
			await sqlOfCount(
				db
					.select('staff')
					.columns(['id'])
					.include('unit', { join: 'left' })
					.orderBy('id'),
			),
		).toBe(
			`SELECT count(*) AS _count FROM (SELECT staff.id, unit.id AS "unit.id", unit.name AS "unit.name", unit.budget AS "unit.budget", unit.id AS __dbsp_presence_unit ${STAFF} LEFT JOIN ${SCHEMA}.units AS unit ON staff.unit_id = unit.id) AS _count_subq`,
		);
		expect(
			await sqlOfCount(db.select('units').include('members').orderBy('id')),
		).toBe(
			`SELECT count(*) AS _count FROM (SELECT units.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'office', __t__.office, 'unitId', __t__.unit_id, 'gone', __t__.gone) ORDER BY __t__.id ASC NULLS LAST) FROM ${SCHEMA}.staff AS __t__ WHERE __t__.unit_id = units.id), '[]'::json) AS members_json FROM ${SCHEMA}.units) AS _count_subq`,
		);
	});
});
