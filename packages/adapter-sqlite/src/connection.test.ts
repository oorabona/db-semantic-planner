import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { constants, DatabaseSync, StatementSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import {
	aggOrderBy,
	avg,
	batchValues,
	cast,
	createHookManager,
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	getSchemaFromDb,
	gt,
	gte,
	InvalidOperationError,
	inSubquery,
	isNull,
	literal,
	manyToMany,
	max,
	min,
	NotYetSupportedError,
	nqlRaw,
	op,
	outerRef,
	param,
	type QueryHookContext,
	ref,
	SubqueryExpression,
	schema,
	subquery,
	sum,
} from '@dbsp/core';
import type { Adapter } from '@dbsp/types';
import { getLoadablePath } from 'sqlite-vec';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
	createSqliteAdapter,
	generateDDL,
	openSqliteDatabase,
} from './index.js';
import { openNativeDatabase } from './native-open.js';
import { assertNativeStreamClose } from './native-stream.js';
import * as statementExecutor from './statement.js';
import { ownedExtensionPaths } from './worker-port.js';

const employees = schema({
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
	},
});

test('loads SQLite libraries during worker startup and leaves their functions available', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp sqlite vector '));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const supplied = getLoadablePath();
	const library = join(directory, basename(supplied));
	copyFileSync(supplied, library);
	const opened = openNativeDatabase(':memory:', 0, [library]);
	try {
		expect(() => opened.loadExtension(library)).toThrow(
			'extension loading is not allowed',
		);
	} finally {
		opened.close();
	}
	const built = await import('@dbsp/adapter-sqlite');
	const paths = [library];
	const adapter = built.createSqliteAdapter(
		join(directory, 'documents.sqlite'),
		{ extensions: paths },
	);
	paths[0] = join(directory, 'unused.sqlite-extension');
	try {
		expect(await adapter.executeRaw('SELECT vec_version() AS version')).toEqual(
			[{ version: 'v0.1.9' }],
		);
		await expect(
			adapter.executeRaw('SELECT load_extension(?)', [library]),
		).rejects.toThrow('not authorized');
		expect(
			await adapter.executeRaw('SELECT vec_length(vec_f32(?)) AS dimensions', [
				'[1,2]',
			]),
		).toEqual([{ dimensions: 2n }]);
	} finally {
		await adapter.close();
	}
	for (const options of [undefined, { extensions: [] }]) {
		const ordinary = built.createSqliteAdapter(':memory:', options);
		try {
			expect(await ordinary.executeRaw('SELECT 1 AS value')).toEqual([
				{ value: 1n },
			]);
		} finally {
			await ordinary.close();
		}
	}
	const borrowed = new DatabaseSync(':memory:', { allowExtension: true });
	try {
		borrowed.loadExtension(library);
		borrowed.enableLoadExtension(false);
		expect(
			await built
				.createSqliteAdapter(borrowed)
				.executeRaw('SELECT vec_version() AS version'),
		).toEqual([{ version: 'v0.1.9' }]);
		expect(() =>
			Reflect.apply(built.createSqliteAdapter, undefined, [
				borrowed,
				{ extensions: [library] },
			]),
		).toThrow('on the borrowed connection');
		expect(() =>
			Reflect.apply(built.createSqliteAdapter, undefined, [
				borrowed,
				{ extensions: [] },
			]),
		).toThrow('on the borrowed connection');
	} finally {
		borrowed.close();
	}
	for (const invalidPath of [
		'',
		'./vec0',
		'C:vec0.dll',
		join(directory, 'bad\0path'),
		directory + sep,
	])
		expect(() =>
			built.createSqliteAdapter(':memory:', { extensions: [invalidPath] }),
		).toThrow('absolute local paths');
	expect(() =>
		Reflect.apply(built.createSqliteAdapter, undefined, [
			':memory:',
			{ extensions: { 0: library, length: 1 } },
		]),
	).toThrow('list of library paths');
	if (process.platform === 'win32')
		expect(() =>
			built.createSqliteAdapter(':memory:', { extensions: ['\\vec0.dll'] }),
		).toThrow('absolute local paths');
	for (const malformed of [
		'C:vec0.dll',
		'\\vec0.dll',
		'\\\\server\\share\\vec0.dll',
		'\\\\?\\C:\\SQLite\\vec0.dll',
		'C:\\SQLite\\vec<0>.dll',
		'C:\\SQLite\\vec\n0.dll',
		'C:\\',
		'C:\\SQLite\\',
		'C:\\SQLite\\NUL.dll',
	])
		expect(() => ownedExtensionPaths([malformed], 'win32')).toThrow(
			'absolute local paths',
		);
	expect(
		ownedExtensionPaths(['D:/SQLite libraries/vec0.dll'], 'win32'),
	).toStrictEqual(['D:/SQLite libraries/vec0.dll']);
});

test('starts on a file that another connection locks once the lock is gone', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-locked-start-'));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'employees.sqlite');
	const database = openSqliteDatabase(path);
	onTestFinished(() => database.close());
	database.exec(
		"CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO employees VALUES (1, 'Ada')",
	);
	const { createSqliteAdapter: openOwned } = await import(
		'@dbsp/adapter-sqlite'
	);
	database.exec(
		'CREATE TABLE readings (id INTEGER PRIMARY KEY, level REAL); INSERT INTO readings VALUES (1, 0.1), (2, 0.2), (3, 0.3)',
	);
	const readings = schema({
		readings: {
			id: { type: 'integer', primaryKey: true },
			level: { type: 'number', dbType: 'double precision' },
		},
	});
	database.exec('BEGIN EXCLUSIVE');
	const open = (filename: string) => {
		const adapter = openOwned(filename);
		onTestFinished(() => adapter.close());
		return adapter;
	};
	const [asked, waiting, unused] = [open(path), open(path), open(path)];
	// Each call that meets the lock fails, and no call ends the adapter.
	for (let call = 0; call < 2; call++)
		await expect(
			createOrm({ schema: employees, adapter: asked })
				.select('employees')
				.all(),
		).rejects.toThrow('database is locked');
	// The lock wait of a transaction does not cover the start: this one would last a minute.
	const work = vi.fn(async () => 'done');
	const waited = () =>
		createOrm({ schema: employees, adapter: asked }).transaction(work, {
			lockTimeoutMs: 60_000,
		});
	await expect(waited()).rejects.toThrow('database is locked');
	expect(work).not.toHaveBeenCalled();
	await unused.close();
	database.exec('COMMIT');
	// The second adapter has no call before the lock is gone.
	for (const adapter of [asked, waiting])
		await expect(
			createOrm({ schema: readings, adapter })
				.select('readings')
				.columns([
					fn('sum', exprRef('level'), aggOrderBy('id')).as('total'),
					fn('avg', exprRef('level'), aggOrderBy('id')).as('mean'),
				])
				.all(),
		).resolves.toStrictEqual([
			{ total: 0.6000000000000001, mean: 0.20000000000000004 },
		]);
	expect(await waited()).toBe('done');
	// The start does not wait for a call: it makes the file.
	const fresh = join(directory, 'fresh.sqlite');
	open(fresh);
	await vi.waitFor(() => expect(existsSync(fresh)).toBe(true), 3_000);
}, 20_000);

test('denies later library loading and rejects writes when SQLite startup fails', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-vector-startup-'));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'documents.sqlite');
	const database = openSqliteDatabase(path);
	try {
		database.exec('CREATE TABLE documents (id INTEGER PRIMARY KEY);');
	} finally {
		database.close();
	}
	const { createSqliteAdapter: openOwned } = await import(
		'@dbsp/adapter-sqlite'
	);
	const library = getLoadablePath();
	const missing = join(directory, 'missing-first-library');
	const other = join(directory, 'missing-second-library');
	const reversedIterator = [other, missing];
	reversedIterator[Symbol.iterator] = () => [missing, other].values();
	const failures = [
		{ extensions: [library, missing], first: missing },
		{ extensions: [missing, other], first: missing },
		{ extensions: reversedIterator, first: other },
	];
	for (const { extensions, first } of failures) {
		const adapter = openOwned(path, { extensions });
		try {
			await expect(
				adapter.executeRaw('INSERT INTO documents VALUES (1)'),
			).rejects.toThrow(basename(first));
		} finally {
			await expect(adapter.close()).rejects.toThrow(basename(first));
		}
	}
	const reopened = new DatabaseSync(path, { readOnly: true });
	try {
		expect(reopened.prepare('SELECT id FROM documents').all()).toStrictEqual(
			[],
		);
	} finally {
		reopened.close();
	}
	for (const options of [undefined, { extensions: [] }]) {
		const adapter = openOwned(':memory:', options);
		try {
			await expect(
				adapter.executeRaw('SELECT load_extension(?)', [library]),
			).rejects.toThrow('not authorized');
		} finally {
			await adapter.close();
		}
	}
});

test('preserves both SQLite library loading and connection cleanup errors', () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-open-cleanup-'));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const nativeClose = DatabaseSync.prototype.close;
	const close = vi
		.spyOn(DatabaseSync.prototype, 'close')
		.mockImplementation(function (this: DatabaseSync) {
			nativeClose.call(this);
			throw new Error('injected close error');
		});
	try {
		expect(() =>
			openNativeDatabase(':memory:', 0, [join(directory, 'missing-library')]),
		).toThrow(
			expect.objectContaining({
				name: 'AggregateError',
				errors: [
					expect.objectContaining({
						message: expect.stringContaining('missing-library'),
					}),
					expect.objectContaining({ message: 'injected close error' }),
				],
			}),
		);
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		close.mockRestore();
	}
});

test('preserves the cause of missing SQLite vector functions across the worker', async () => {
	const built = await import('@dbsp/adapter-sqlite');
	const adapter = built.createSqliteAdapter(':memory:');
	try {
		const definition = schema({
			documents: {
				id: { type: 'integer', primaryKey: true },
				embedding: { type: 'json', dbType: 'vector(2)' },
			},
		});
		await built.migrateSqlite(adapter, { schema: definition });
		const orm = createOrm({ schema: definition, adapter });
		const read = orm
			.select('documents')
			.columns(['id', built.l2Distance('embedding', [1, 0]).as('rank')]);
		const cause = {
			code: 'ERR_SQLITE_ERROR',
			message: 'no such function: vec_distance_l2',
		};
		const missing = {
			message: expect.stringContaining('Load sqlite-vec'),
			cause,
		};
		await expect(read.all()).rejects.toMatchObject(missing);
		await expect(read.explain()).rejects.toMatchObject(missing);
		await expect(read.stream().next()).rejects.toMatchObject(missing);
		await expect(
			adapter.executeRaw('SELECT vec_distance_l2(NULL, NULL)'),
		).rejects.toMatchObject(cause);
		await expect(orm.select('documents').all()).resolves.toStrictEqual([]);
	} finally {
		await adapter.close();
	}
});

test('scores the largest declared SQLite vectors through an owned worker', async () => {
	const built = await import('@dbsp/adapter-sqlite');
	const adapter = built.createSqliteAdapter(':memory:', {
		extensions: [getLoadablePath()],
	});
	try {
		const definition = schema({
			documents: {
				id: { type: 'integer', primaryKey: true },
				embedding: { type: 'json', dbType: 'vector(16000)' },
			},
		});
		await built.migrateSqlite(adapter, { schema: definition });
		const orm = createOrm({ schema: definition, adapter });
		const query = new Array<number>(16_000).fill(0);
		const distant = query.slice();
		distant[15_999] = 1;
		await orm
			.insert('documents')
			.values([
				{ id: 1, embedding: query },
				{ id: 2, embedding: distant },
			])
			.execute();
		expect(
			await orm
				.select('documents')
				.columns(['id', built.l2Distance('embedding', query).as('distance')])
				.orderBy('distance')
				.all(),
		).toStrictEqual([
			{ id: 1, distance: 0 },
			{ id: 2, distance: 1 },
		]);
	} finally {
		await adapter.close();
	}
});

test('shares worker and borrowed FTS5 results and rebuilds scores after indexed writes', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-fts5-'));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'search.sqlite');
	const definition = schema({
		documents: { id: { type: 'integer', primaryKey: true }, body: 'text' },
	});
	const borrowed = openSqliteDatabase(path);
	try {
		borrowed.exec(`
			BEGIN;
			CREATE TABLE documents (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
			INSERT INTO documents VALUES (1, 'ridge trail'), (2, 'city lake');
			CREATE VIRTUAL TABLE documents_search USING fts5(body, content='documents', content_rowid='id');
			CREATE TRIGGER documents_insert AFTER INSERT ON documents BEGIN
				INSERT INTO documents_search(rowid, body) VALUES (new.id, new.body);
			END;
			CREATE TRIGGER documents_update AFTER UPDATE ON documents BEGIN
				INSERT INTO documents_search(documents_search, rowid, body) VALUES ('delete', old.id, old.body);
				INSERT INTO documents_search(rowid, body) VALUES (new.id, new.body);
			END;
			CREATE TRIGGER documents_delete AFTER DELETE ON documents BEGIN
				INSERT INTO documents_search(documents_search, rowid, body) VALUES ('delete', old.id, old.body);
			END;
			INSERT INTO documents_search(documents_search) VALUES ('rebuild');
			COMMIT;
		`);
		const built = await import('@dbsp/adapter-sqlite');
		const { fts5Match, fts5Score } = built;
		const worker = built.createSqliteAdapter(path);
		try {
			const orm = createOrm({ schema: definition, adapter: worker });
			const local = createOrm({
				schema: definition,
				adapter: built.createSqliteAdapter(borrowed),
			});
			const options = {
				table: 'documents_search',
				key: 'id',
				query: 'trail',
			} as const;
			const search = orm
				.select('documents')
				.columns(['id', fts5Score(options).as('rank')])
				.where(fts5Match(options))
				.orderBy('rank');
			expect(await search.all()).toStrictEqual([{ id: 1, rank: -0.000001 }]);
			expect(
				await local
					.select('documents')
					.columns(['id', fts5Score(options).as('rank')])
					.where(fts5Match(options))
					.orderBy('rank')
					.all(),
			).toStrictEqual([{ id: 1, rank: -0.000001 }]);
			await orm
				.insert('documents')
				.values({ id: 3, body: 'ridge trail trail' })
				.execute();
			const inserted = await search.all();
			expect(inserted).toStrictEqual([
				{ id: 3, rank: -0.0000012727272727272726 },
				{ id: 1, rank: -0.0000010620689655172414 },
			]);
			await orm
				.update('documents')
				.set({ body: 'waterfront' })
				.where(eq('id', 1))
				.execute();
			expect((await search.all()).map(({ id }) => id)).toStrictEqual([3]);
			expect(
				await orm
					.select('documents')
					.columns(['id'])
					.where(fts5Match({ ...options, query: 'waterfront' }))
					.all(),
			).toStrictEqual([{ id: 1 }]);
			await orm.delete('documents').where(eq('id', 3)).execute();
			expect(await search.all()).toStrictEqual([]);
			await orm.insert('documents').values({ id: 3, body: 'marsh' }).execute();
			expect(await search.all()).toStrictEqual([]);
		} finally {
			await worker.close();
		}
	} finally {
		borrowed.close();
	}
});

function createTable(database: DatabaseSync) {
	database.exec(
		"CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT DEFAULT 'New')",
	);
}

function latch() {
	let release: () => void = () => {
		throw new Error('Uninitialized latch');
	};
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

test('prepares raw SQL verbatim and returns native SQLite values', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: employees, adapter });
	const prepare = vi.spyOn(database, 'prepare');
	const sql = ` -- keep spacing and this comment\n SELECT ?3 AS reordered, ';' AS punctuation,
		?1 AS digits, CAST(?1 AS TEXT) AS digitText, ?2 AS data, ?6 AS missing, ?5 AS real, 1 AS flag,
		'2026-12-28' AS date, '{"active":true}' AS json, ?4 AS explicitNull;
		-- keep this trailing comment`;
	const bytes = Uint8Array.of(1, 2);
	const statement = orm.sql(
		sql,
		[9007199254740993n, bytes, 'Ada', null, 1.25],
		{
			bigintReads: { flag: 'number', digits: 'string' },
		},
	);
	expect(statement.dump()).toStrictEqual({
		sql,
		params: [9007199254740993n, Uint8Array.of(1, 2), 'Ada', null, 1.25],
	});
	expect(prepare).not.toHaveBeenCalled();
	const result = statement.all();
	bytes.fill(9);
	expect(await result).toEqual([
		{
			reordered: 'Ada',
			punctuation: ';',
			digits: 9007199254740993n,
			digitText: '9007199254740993',
			data: Uint8Array.of(1, 2),
			missing: null,
			real: 1.25,
			flag: 1,
			date: '2026-12-28',
			json: '{"active":true}',
			explicitNull: null,
		},
	]);
	expect(
		prepare.mock.calls.filter(([text]) => text !== 'PRAGMA encoding'),
	).toStrictEqual([[sql]]);
	expect(await adapter.executeRaw('SELECT ? AS missing, 1 AS flag')).toEqual([
		{ missing: null, flag: 1n },
	]);
	await expect(
		orm.sql("INSERT INTO employees VALUES (99, 'Ignored'); SELECT 1").all(),
	).rejects.toThrow('SQLite raw SQL accepts one statement at a time.');
	expect(
		database.prepare('SELECT id FROM employees ORDER BY id').all(),
	).toStrictEqual([]);
	const foreignBytes: unknown = runInNewContext('Uint8Array.of(65, 66)');
	const customIterator = Uint8Array.of(67, 68);
	Object.defineProperty(customIterator, Symbol.iterator, {
		value: function* () {
			yield 100;
		},
	});
	expect(
		await orm
			.sql('SELECT hex(?) AS first, hex(?) AS second', [
				foreignBytes,
				customIterator,
			])
			.all(),
	).toEqual([{ first: '4142', second: '4344' }]);
	prepare.mockClear();
	for (const value of [
		true,
		new Date('2026-12-28'),
		Uint16Array.of(257),
		undefined,
		Infinity,
		-Infinity,
		NaN,
	]) {
		await expect(orm.sql('SELECT ?', [value]).all()).rejects.toThrow(
			'raw SQL parameters must be null, strings, finite numbers, bigint or Uint8Array',
		);
	}
	expect(prepare).not.toHaveBeenCalled();
	expect(
		await orm
			.sql('INSERT INTO employees VALUES (?, ?) RETURNING id', [1, 'Bea'])
			.execute(),
	).toBeUndefined();
	expect(
		await orm
			.sql('UPDATE employees SET name = ? RETURNING id, name', ['Bo'])
			.all(),
	).toEqual([{ id: 1n, name: 'Bo' }]);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, name: 'Bo' },
	]);
});

test.each(['direct', 'worker'] as const)(
	'executes one complete SQLite DDL statement on a %s connection',
	async (mode) => {
		const { adapter, dispose } = await connectionFixture(mode, (database) => {
			createTable(database);
			database.exec('CREATE TABLE audit (id INTEGER PRIMARY KEY)');
		});
		onTestFinished(dispose);
		await adapter.executeRaw('INSERT INTO audit VALUES (9007199254740993)');
		await adapter.executeRaw('DELETE FROM audit');
		await adapter.executeDDL(
			'\uFEFF;; /* before */ CREATE TABLE "élèves" ("key;🔑" INTEGER); -- after\n;',
		);
		expect(
			(
				await adapter.executeRaw<{ name: string }>(
					'PRAGMA main.table_xinfo("élèves")',
				)
			).map(({ name }) => name),
		).toStrictEqual(['key;🔑']);
		await adapter.executeDDL(`CREATE TRIGGER employee_audit AFTER INSERT ON employees BEGIN
			INSERT INTO audit VALUES (new.id);
			UPDATE audit SET id = id + 10;
		END; /* end of input`);
		await adapter.executeRaw(
			"INSERT INTO employees (id, name) VALUES (2, 'Ada')",
		);
		expect(await adapter.executeRaw('SELECT id FROM audit')).toEqual([
			{ id: 12n },
		]);
		await expect(
			adapter.executeDDL?.(
				'CREATE TABLE unexpected (id INTEGER); PRAGMA foreign_keys = OFF;',
			),
		).rejects.toThrow('accepts one schema statement');
		await expect(
			adapter.executeDDL?.('/* before */ PRAGMA foreign_keys = OFF'),
		).rejects.toThrow('Use CREATE, ALTER or DROP');
		await expect(
			adapter.executeDDL?.('CREATE TABLE unexpected (id INTEGER); /*'),
		).rejects.toThrow('accepts one schema statement');
		await expect(
			adapter.transaction(async (scoped) => {
				await scoped.executeDDL?.('DROP TABLE "élèves"');
				expect(
					await scoped.executeRaw(
						"SELECT name FROM main.sqlite_schema WHERE name = 'élèves'",
					),
				).toStrictEqual([]);
				throw new Error('rollback after DDL');
			}),
		).rejects.toThrow('rollback after DDL');
		expect(await adapter.executeRaw('PRAGMA foreign_keys')).toEqual([
			{ foreign_keys: 1n },
		]);
		expect(
			await adapter.executeRaw(
				"SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name",
			),
		).toEqual([{ name: 'audit' }, { name: 'employees' }, { name: 'élèves' }]);
	},
);

test('reads, sizes and drops SQLite indexes through table helpers', async () => {
	const { adapter, database, path, dispose } = await connectionFixture(
		'worker',
		(database) => {
			database.exec(`PRAGMA page_size = 4096;
			CREATE TABLE orders (id TEXT PRIMARY KEY NOT NULL, code TEXT UNIQUE, note TEXT) WITHOUT ROWID;
			CREATE TABLE shipments (id INTEGER PRIMARY KEY, code TEXT);
			CREATE INDEX shipment_code ON shipments(code);
			INSERT INTO orders VALUES ('a', 'ABC', 'first');`);
		},
	);
	onTestFinished(dispose);
	const definition = schema({
		orders: {
			id: { type: 'text', primaryKey: true },
			code: 'text',
			note: 'text',
		},
	});
	const orm = createOrm({ schema: definition, adapter });
	const { indexes, storageSize } = orm.tables.orders;
	const create = {
		name: 'Orders_Code',
		columns: [{ expression: 'lower(code)' }],
		ifNotExists: true,
	};
	expect(adapter.generateCreateIndex('orders', 'main', create)).toBe(
		'CREATE INDEX IF NOT EXISTS "main"."Orders_Code" ON "orders" ((lower(code)));',
	);
	await indexes.create(create);
	await indexes.create(create);
	await expect(indexes.create({ ...create, columns: [] })).rejects.toThrow(
		'at least one',
	);
	await expect(
		indexes.create({ ...create, dialectOptions: { concurrently: true } }),
	).rejects.toThrow('does not support dialect options');
	const listed = await indexes.list();
	expect(listed).toStrictEqual([
		{
			id: expect.any(String),
			name: 'Orders_Code',
			definition: 'CREATE INDEX "Orders_Code" ON "orders" ((lower(code)))',
			unique: false,
			method: 'btree',
		},
		{
			id: expect.any(String),
			name: 'sqlite_autoindex_orders_2',
			definition: '',
			unique: true,
			method: 'btree',
		},
	]);
	const [initial, implicit] = listed;
	if (!initial || !implicit) throw new Error('Expected both live indexes.');
	expect(await indexes.list({ namePattern: 'Orders\\_%' })).toStrictEqual([
		initial,
	]);
	expect(await indexes.list({ namePattern: 'orders%' })).toStrictEqual([]);
	expect(await indexes.exists('orders_code')).toBe(true);
	expect(await indexes.exists('shipment_code')).toBe(false);
	expect(await storageSize()).toBe(12288);
	await expect(
		indexes.drop('shipment_code', { ifExists: true }),
	).rejects.toThrow('belongs to table "shipments"');
	await expect(indexes.drop(implicit)).rejects.toThrow(
		'belongs to a constraint',
	);
	await indexes.drop('absent', { ifExists: true });

	const external = openSqliteDatabase(path);
	onTestFinished(() => external.close());
	external.exec('CREATE TABLE dbstat (name TEXT)');
	expect(await storageSize()).toBe(12288);
	await adapter.executeDDL?.('CREATE TEMP VIEW dbstat AS SELECT 1 AS shadow');
	await expect(storageSize()).rejects.toThrow(
		'Rename the dbstat table or view',
	);
	await adapter.executeDDL?.('DROP VIEW temp.dbstat');
	external.exec(
		'DROP INDEX Orders_Code; CREATE INDEX "Orders_Code" ON "orders" (note)',
	);
	await expect(indexes.drop(initial)).rejects.toThrow(
		'Call indexes.list() again',
	);
	expect(await indexes.exists('Orders_Code')).toBe(true);
	external.exec(
		'DROP INDEX Orders_Code; CREATE INDEX "Orders_Code" ON "orders" ((lower(code))); CREATE TABLE unrelated (id INTEGER)',
	);
	await indexes.drop(initial);
	expect(await indexes.list()).toStrictEqual([implicit]);
	await orm.ddl.dropIndex('shipment_code');
	expect(
		database
			.prepare(
				"SELECT name FROM main.sqlite_schema WHERE name IN ('Orders_Code', 'shipment_code')",
			)
			.all(),
	).toStrictEqual([]);
});

test('truncates and verifies SQLite nullability through table helpers', async () => {
	const { database, adapter, dispose } = await connectionFixture(
		'direct',
		(database) => {
			database.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT, guarded TEXT NOT NULL ON CONFLICT IGNORE);
			CREATE TABLE redundant (id INTEGER PRIMARY KEY, code TEXT NOT NULL NOT NULL);
			CREATE TABLE related (id INTEGER PRIMARY KEY, owner INTEGER REFERENCES related(id) ON DELETE RESTRICT);
			CREATE TABLE counter (id INTEGER PRIMARY KEY AUTOINCREMENT);
			INSERT INTO related VALUES (1, NULL), (2, 1);
			INSERT INTO counter DEFAULT VALUES;
			INSERT INTO orders (note, guarded) VALUES ('first', 'ok');`);
		},
	);
	onTestFinished(dispose);
	const definition = schema({
		orders: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			note: { type: 'text', nullable: true },
			guarded: 'text',
		},
		redundant: { id: { type: 'integer', primaryKey: true }, code: 'text' },
		related: {
			id: { type: 'integer', primaryKey: true },
			owner: { type: 'integer', nullable: true },
		},
	});
	const orm = createOrm({ schema: definition, adapter });
	const orders = orm.tables.orders;
	database.setAuthorizer((_action, name) =>
		name === 'table_list' ? constants.SQLITE_DENY : constants.SQLITE_OK,
	);
	try {
		await expect(orders.storageSize()).rejects.toThrow(
			'did not expose the live table list',
		);
	} finally {
		database.setAuthorizer(null);
	}
	await orders.alterColumn('guarded', { setNotNull: true });
	class DefaultChange {
		readonly setNotNull = true;
		get setDefault() {
			return 'default note';
		}
	}
	await expect(orders.alterColumn('note', new DefaultChange())).rejects.toThrow(
		'migrateSqlite()',
	);
	database.exec("INSERT INTO orders (note, guarded) VALUES ('ignored', NULL)");
	expect(await orm.select('orders').all()).toStrictEqual([
		{ id: 1, note: 'first', guarded: 'ok' },
	]);
	await orders.alterColumn('note', { setNotNull: true });
	await expect(
		orm.insert('orders').values({ note: null, guarded: 'ok' }).execute(),
	).rejects.toThrow('NOT NULL constraint failed');
	await orders.alterColumn('note', { setNotNull: false });
	await orm.insert('orders').values({ note: null, guarded: 'ok' }).execute();
	await expect(
		orders.alterColumn('note', { setNotNull: true }),
	).rejects.toThrow('constraint failed');
	expect(
		database
			.prepare('PRAGMA main.table_xinfo(orders)')
			.all()
			.map(({ name, notnull }) => [name, notnull]),
	).toStrictEqual([
		['id', 0],
		['note', 0],
		['guarded', 1],
	]);
	expect(await orm.select('orders').orderBy('id').all()).toStrictEqual([
		{ id: 1, note: 'first', guarded: 'ok' },
		{ id: 3, note: null, guarded: 'ok' },
	]);
	await expect(
		orm.tables.redundant.alterColumn('code', { setNotNull: false }),
	).rejects.toThrow('could not change the nullability');
	expect(
		database
			.prepare("SELECT sql FROM main.sqlite_schema WHERE name = 'redundant'")
			.get(),
	).toStrictEqual(
		expect.objectContaining({
			sql: 'CREATE TABLE redundant (id INTEGER PRIMARY KEY, code TEXT NOT NULL NOT NULL)',
		}),
	);
	expect(() =>
		database.exec('INSERT INTO redundant (id, code) VALUES (1, NULL)'),
	).toThrow('NOT NULL constraint failed');
	await expect(orm.tables.related.truncate()).rejects.toThrow(
		'FOREIGN KEY constraint failed',
	);
	expect(await orm.select('related').orderBy('id').all()).toStrictEqual([
		{ id: 1, owner: null },
		{ id: 2, owner: 1 },
	]);
	await expect(orders.vacuum()).rejects.toThrow('Use executeRaw() with VACUUM');
	await expect(orders.truncate({ cascade: true })).rejects.toThrow(
		'explicit DELETE',
	);

	database.exec(
		'CREATE TABLE dependent (id INTEGER PRIMARY KEY REFERENCES orders(id))',
	);
	await expect(orders.truncate()).rejects.toThrow(
		'foreign key from "dependent"',
	);
	database.exec(
		'DROP TABLE dependent; CREATE TEMP TRIGGER deny_truncate AFTER DELETE ON main.orders BEGIN SELECT 1; END',
	);
	await expect(orders.truncate()).rejects.toThrow(
		'DELETE trigger "deny_truncate"',
	);
	database.exec('DROP TRIGGER temp.deny_truncate');
	const before = await orm.select('orders').orderBy('id').all();
	await expect(
		orm.transaction((scoped) => scoped.tables.orders.truncate(), {
			readOnly: true,
		}),
	).rejects.toThrow('readonly database');
	expect(await orm.select('orders').orderBy('id').all()).toStrictEqual(before);
	await expect(
		orm.transaction(async (scoped) => {
			await scoped.tables.orders.truncate({ restartIdentity: true });
			expect(await scoped.select('orders').all()).toStrictEqual([]);
			throw new Error('rollback after truncate');
		}),
	).rejects.toThrow('rollback after truncate');
	expect(await orm.select('orders').orderBy('id').all()).toStrictEqual(before);
	await orders.truncate();
	await orm
		.insert('orders')
		.values({ note: 'continued', guarded: 'ok' })
		.execute();
	expect(await orm.select('orders').all()).toStrictEqual([
		{ id: 4, note: 'continued', guarded: 'ok' },
	]);
	database.exec(`
		CREATE TABLE high_key (id INTEGER PRIMARY KEY);
		INSERT INTO high_key VALUES (9007199254740993);
	`);
	await orders.truncate({ restartIdentity: true });
	await orm
		.insert('orders')
		.values({ note: 'restarted', guarded: 'ok' })
		.execute();
	expect(await orm.select('orders').all()).toStrictEqual([
		{ id: 1, note: 'restarted', guarded: 'ok' },
	]);
	database.exec('INSERT INTO counter DEFAULT VALUES');
	expect(
		await adapter.executeRaw('SELECT id FROM counter ORDER BY id'),
	).toEqual([{ id: 1n }, { id: 2n }]);
});

test('requires readable index and sequence metadata on a borrowed connection', async () => {
	const { database, adapter, dispose } = await connectionFixture(
		'direct',
		(database) => {
			database.exec(`PRAGMA page_size = 4096;
			CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT);
			CREATE INDEX order_code ON orders(code);
			INSERT INTO orders (code) VALUES ('kept');`);
		},
	);
	onTestFinished(dispose);
	const definition = schema({
		orders: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			code: 'text',
		},
	});
	const orm = createOrm({ schema: definition, adapter });
	const { indexes, storageSize, truncate } = orm.tables.orders;
	const ordersIndex = {
		id: expect.any(String),
		name: 'order_code',
		definition: 'CREATE INDEX order_code ON orders(code)',
		unique: false,
		method: 'btree',
	};
	expect(await storageSize()).toBe(8192);
	const hide = (table: string, field: string) => {
		database.setAuthorizer((action, name, column) =>
			action === constants.SQLITE_READ &&
			name === table &&
			column?.toLowerCase() === field
				? constants.SQLITE_IGNORE
				: constants.SQLITE_OK,
		);
	};
	try {
		hide('sqlite_master', 'rowid');
		expect(await indexes.list()).toStrictEqual([ordersIndex]);

		hide('sqlite_master', 'tbl_name');
		await expect(storageSize()).rejects.toThrow('could not read');
		await expect(indexes.list()).rejects.toThrow('could not read');

		for (const field of ['name', 'type']) {
			hide('sqlite_master', field);
			await expect(indexes.exists('order_code')).rejects.toThrow(
				'could not read',
			);
			await expect(
				indexes.drop('order_code', { ifExists: true }),
			).rejects.toThrow('could not read');
		}

		hide('sqlite_master', 'name');
		await expect(truncate({ restartIdentity: true })).rejects.toThrow(
			'could not read',
		);
		hide('sqlite_sequence', 'name');
		await expect(truncate({ restartIdentity: true })).rejects.toThrow(
			'could not read',
		);
	} finally {
		database.setAuthorizer(null);
	}
	expect(await indexes.list()).toStrictEqual([ordersIndex]);
	expect(await orm.select('orders').all()).toStrictEqual([
		{ id: 1, code: 'kept' },
	]);
	expect(
		await adapter.executeRaw(
			"SELECT name, seq FROM main.sqlite_sequence WHERE name = 'orders'",
		),
	).toEqual([{ name: 'orders', seq: 1n }]);
});

test('reads storage one B-tree at a time for the requested SQLite table', async () => {
	const { database, adapter, dispose } = await connectionFixture(
		'direct',
		(database) => {
			database.exec(`PRAGMA page_size = 4096;
			CREATE TABLE orders (id INTEGER PRIMARY KEY, code TEXT);
			CREATE INDEX order_code ON orders(code);
			CREATE TABLE archive (contents BLOB);
			INSERT INTO orders VALUES (1, 'active');
			INSERT INTO archive VALUES (zeroblob(12000));`);
		},
	);
	onTestFinished(dispose);
	const orm = createOrm({
		schema: schema({
			orders: { id: { type: 'integer', primaryKey: true }, code: 'text' },
		}),
		adapter,
	});
	const prepare = vi.spyOn(database, 'prepare');
	expect(await orm.tables.orders.storageSize()).toBe(8192);
	const statement = prepare.mock.results.flatMap(({ type, value }) =>
		type === 'return' && value.columns()[0]?.name === 'bytes'
			? [value.sourceSQL as string]
			: [],
	)[0];
	prepare.mockRestore();
	if (!statement) throw new Error('Expected the SQLite storage statement.');
	const plan = database
		.prepare(`EXPLAIN QUERY PLAN ${statement}`)
		.all('orders', 'orders');
	expect(
		plan
			.map(({ detail }) => detail)
			.filter(
				(detail) =>
					typeof detail === 'string' && detail.includes('VIRTUAL TABLE INDEX'),
			),
	).toStrictEqual(['SCAN stat VIRTUAL TABLE INDEX 0x7:']);
});

test('refuses ambiguous index inputs on a borrowed SQLite connection', async () => {
	const database = new DatabaseSync(':memory:', {
		enableDoubleQuotedStringLiterals: true,
	});
	onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE orders (id INTEGER PRIMARY KEY, code TEXT, "odd`code" TEXT)',
	);
	const definition = schema({
		orders: {
			id: { type: 'integer', primaryKey: true },
			code: 'text',
			'odd`code': 'text',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const { indexes } = orm.tables.orders;
	await expect(
		indexes.create({ name: 'mistyped', columns: ['typo'] }),
	).rejects.toThrow('no such column');
	const legacy = {
		name: 'wrong_null_policy',
		columns: ['code'],
		unique: true,
		nullsNotDistinct: true,
	};
	await expect(indexes.create(legacy)).rejects.toThrow(
		'does not support dialect options',
	);
	class PartialIndex {
		readonly name = 'unexpected_partial';
		readonly columns = ['code'];
		readonly unique = true;
		get where() {
			return 'code IS NOT NULL';
		}
	}
	await expect(indexes.create(new PartialIndex())).rejects.toThrow(
		'does not support dialect options',
	);
	expect(await indexes.list()).toStrictEqual([]);
	await indexes.create({
		name: 'literal_name',
		columns: ['odd`code'],
		unique: true,
	});
	expect(
		database.prepare("PRAGMA main.index_info('literal_name')").all(),
	).toEqual([{ seqno: 0, cid: 2, name: 'odd`code' }]);
	expect(await indexes.list()).toStrictEqual([
		{
			id: expect.any(String),
			name: 'literal_name',
			definition:
				'CREATE UNIQUE INDEX "literal_name" ON "orders" (`odd``code`)',
			unique: true,
			method: 'btree',
		},
	]);
});

test('verifies live trigger owners before truncating the main SQLite table', async () => {
	const { database, adapter, dispose } = await connectionFixture(
		'direct',
		(database) => {
			createTable(database);
			database.exec(`CREATE TABLE audit (id INTEGER);
			CREATE TRIGGER record_delete AFTER DELETE ON employees BEGIN INSERT INTO audit VALUES(old.id); END;
			INSERT INTO employees VALUES (1, 'Ada');`);
		},
	);
	onTestFinished(dispose);
	const orm = createOrm({ schema: employees, adapter });
	const hiddenOwner = vi.fn();
	database.setAuthorizer((action, name, column) => {
		if (
			action === constants.SQLITE_READ &&
			name === 'sqlite_master' &&
			column === 'tbl_name'
		) {
			hiddenOwner();
			return constants.SQLITE_IGNORE;
		}
		return constants.SQLITE_OK;
	});
	try {
		await expect(orm.tables.employees.truncate()).rejects.toThrow(
			'could not verify the live trigger inventory',
		);
	} finally {
		database.setAuthorizer(null);
	}
	expect(hiddenOwner).toHaveBeenCalled();
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, name: 'Ada' },
	]);
	expect(database.prepare('SELECT id FROM audit').all()).toStrictEqual([]);
	database.exec(`DROP TRIGGER main.record_delete;
		CREATE TEMP TABLE employees (id INTEGER);
		INSERT INTO temp.employees VALUES (2);
		CREATE TEMP TRIGGER begin AFTER DELETE ON temp.employees BEGIN INSERT INTO audit VALUES(old.id); END;`);
	await orm.tables.employees.truncate();
	expect(await orm.select('employees').all()).toStrictEqual([]);
	expect(database.prepare('SELECT id FROM temp.employees').all()).toEqual([
		{ id: 2 },
	]);
	expect(database.prepare('SELECT id FROM audit').all()).toStrictEqual([]);
});

test.each(['SET NULL', 'SET DEFAULT'] as const)(
	'refuses a self-referencing SQLite truncate with ON DELETE %s before an update can run',
	async (action) => {
		const { database, adapter, dispose } = await connectionFixture(
			'direct',
			(database) => {
				database.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, manager INTEGER REFERENCES employees(id) ON DELETE ${action});
				CREATE TABLE audit (id INTEGER);
				CREATE TRIGGER record_update AFTER UPDATE ON employees BEGIN INSERT INTO audit VALUES (new.id); END;
				INSERT INTO employees VALUES (1, NULL), (2, 1);`);
			},
		);
		onTestFinished(dispose);
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				manager: { type: 'integer', nullable: true },
			},
		});
		const orm = createOrm({ schema: definition, adapter });
		await expect(orm.tables.employees.truncate()).rejects.toThrow(
			`ON DELETE ${action} can fire UPDATE trigger "record_update"`,
		);
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, manager: null },
			{ id: 2, manager: 1 },
		]);
		expect(database.prepare('SELECT id FROM audit').all()).toStrictEqual([]);
		database.exec('DROP TRIGGER record_update');
		await orm.tables.employees.truncate();
		expect(await orm.select('employees').all()).toStrictEqual([]);
		expect(database.prepare('SELECT id FROM audit').all()).toStrictEqual([]);
	},
);

const rawTransactionEndings = [
	{
		sql: 'ROLLBACK',
		rows: [],
		cause: undefined,
	},
	{
		sql: 'COMMIT',
		rows: [{ id: 1n }],
		cause: undefined,
	},
	{
		sql: "INSERT INTO employees VALUES (2, 'Trigger')",
		rows: [],
		cause: expect.objectContaining({ message: 'native rollback receipt' }),
	},
] as const;

test.each(
	rawTransactionEndings.flatMap((ending) =>
		(['direct', 'worker'] as const).map((mode) => ({ ...ending, mode })),
	),
)(
	'propagates the same transaction loss after $sql on a $mode connection',
	async ({ sql, rows, cause, mode }) => {
		const fixture = await connectionFixture(mode, (database) => {
			createTable(database);
			database.exec(`CREATE TRIGGER stop_write BEFORE INSERT ON employees WHEN new.id = 2
		BEGIN SELECT RAISE(ROLLBACK, 'native rollback receipt'); END`);
		});
		onTestFinished(() => fixture.dispose());
		const { database, adapter } = fixture;
		const orm = createOrm({
			schema: employees,
			adapter,
		});
		const nativePrepare = database.prepare.bind(database);
		const causes: unknown[] = [];
		const prepare =
			mode === 'direct'
				? vi.spyOn(database, 'prepare').mockImplementation((text) => {
						const statement = nativePrepare(text);
						if (text === sql) {
							const all = statement.all.bind(statement);
							vi.spyOn(statement, 'all').mockImplementation((...params) => {
								try {
									return all(...params);
								} catch (error) {
									causes.push(error);
									throw error;
								}
							});
						}
						return statement;
					})
				: undefined;
		const nativeRequests =
			mode === 'worker' ? vi.spyOn(Worker.prototype, 'postMessage') : undefined;
		onTestFinished(() => nativeRequests?.mockRestore());
		let lost: unknown;
		let readAfterScope: (() => Promise<unknown>) | undefined;
		let rawAfterScope: (() => Promise<unknown>) | undefined;
		const outer = await orm
			.transaction(async (tx) => {
				expect(tx.inTransaction).toBe(true);
				await tx
					.sql('INSERT INTO employees VALUES (?, ?)', [1, 'Witness'])
					.execute();
				const end = tx
					.transaction(async (child) => {
						expect(child.inTransaction).toBe(true);
						readAfterScope = () => child.select('employees').all();
						rawAfterScope = () => child.sql('SELECT 7 AS expired').all();
						const ended = child
							.sql(sql)
							.execute()
							.catch((error: unknown) => error);
						const queued = child
							.sql('SELECT 5 AS queued')
							.all()
							.catch((error: unknown) => error);
						const read = child.select('employees').columns(['name']);
						const queuedRead = read.all().catch((error: unknown) => error);
						const queuedPlan = read.explain().catch((error: unknown) => error);
						lost = await ended;
						expect(child.inTransaction).toBe(false);
						expect(lost).toMatchObject({
							message: expect.stringContaining(
								'the data is already whatever your statement made it',
							),
						});
						expect((lost as Error).cause).toEqual(cause);
						if (prepare) expect((lost as Error).cause).toBe(causes[0]);
						expect(await queued).toBe(lost);
						expect(await queuedRead).toBe(lost);
						expect(await queuedPlan).toBe(lost);
					})
					.catch((error: unknown) => error);
				const sibling = tx
					.sql('SELECT 6 AS sibling')
					.all()
					.catch((error: unknown) => error);
				expect(await end).toBe(lost);
				expect(await sibling).toBe(lost);
				expect(tx.inTransaction).toBe(false);
				await expect(tx.select('employees').all()).rejects.toBe(lost);
				return 'caught';
			})
			.catch((error: unknown) => error);
		expect(outer).toBe(lost);
		await expect(readAfterScope?.()).rejects.toBe(lost);
		await expect(rawAfterScope?.()).rejects.toBe(lost);
		const readSql = 'SELECT "employees"."name" FROM "main"."employees"';
		const submitted =
			prepare?.mock.calls.map(([text]) => text) ??
			nativeRequests?.mock.calls.flatMap(([message]) =>
				message.command === 'statement' ? [message.args[1].sql] : [],
			);
		expect(submitted).toContain(sql);
		if (prepare) expect(causes).toHaveLength(cause === undefined ? 0 : 1);
		expect(submitted).not.toContain('SELECT 5 AS queued');
		expect(submitted).not.toContain('SELECT 6 AS sibling');
		expect(submitted).not.toContain('SELECT 7 AS expired');
		expect(submitted).not.toContain(readSql);
		expect(submitted).not.toContain(`EXPLAIN QUERY PLAN ${readSql}`);
		expect(await orm.sql('SELECT id FROM employees').all()).toEqual(rows);
	},
);

test('reports raw transaction loss when the callback returns with work queued', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	let ending: Promise<unknown> | undefined;
	let queued: Promise<unknown> | undefined;
	const outer = await orm
		.transaction(async (tx) => {
			ending = tx
				.sql('COMMIT')
				.execute()
				.catch((error: unknown) => error);
			queued = tx
				.sql("INSERT INTO employees VALUES (1, 'Too late')")
				.execute()
				.catch((error: unknown) => error);
		})
		.catch((error: unknown) => error);
	expect(outer).toMatchObject({
		message: expect.stringContaining('raw SQL inside a scope'),
	});
	expect(await ending).toBe(outer);
	expect(await queued).toBe(outer);
	expect(await orm.select('employees').all()).toStrictEqual([]);
});

test.each([false, true])(
	'closes the typed write scope after a native rollback (returning: %s)',
	async (returning) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		createTable(database);
		database.exec(`CREATE TRIGGER stop_write BEFORE INSERT ON employees WHEN new.id = 2
		BEGIN SELECT RAISE(ROLLBACK, 'typed rollback receipt'); END`);
		const nativePrepare = database.prepare.bind(database);
		let nativeCause: unknown;
		function capture<Args extends unknown[], Result>(
			step: (...params: Args) => Result,
		) {
			return (...params: Args): Result => {
				try {
					return step(...params);
				} catch (error) {
					nativeCause = error;
					throw error;
				}
			};
		}
		vi.spyOn(database, 'prepare').mockImplementation((sql) => {
			const statement = nativePrepare(sql);
			if (sql.startsWith('INSERT INTO "main"."employees"')) {
				if (returning) {
					const all = statement.all.bind(statement);
					vi.spyOn(statement, 'all').mockImplementation(capture(all));
				} else {
					const run = statement.run.bind(statement);
					vi.spyOn(statement, 'run').mockImplementation(capture(run));
				}
			}
			return statement;
		});
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		let terminal: unknown;
		const transaction = orm.transaction(async (tx) => {
			await tx
				.insert('employees')
				.values({ id: 1, name: 'Rolled back' })
				.execute();
			const insert = tx.insert('employees').values({ id: 2, name: 'Trigger' });
			const writing = returning
				? insert.returning(['id']).execute()
				: insert.execute();
			const read = tx
				.select('employees')
				.all()
				.catch((error: unknown) => error);
			const nativeError = await writing.catch((error: unknown) => error);
			expect(nativeError).toMatchObject({ message: 'typed rollback receipt' });
			expect(nativeError).toBe(nativeCause);
			expect(tx.inTransaction).toBe(false);
			terminal = await read;
			expect(terminal).toMatchObject({
				message: 'SQLite ended this transaction before it could finish.',
			});
			expect((terminal as Error).cause).toBe(nativeError);
		});
		const rejected = await transaction.catch((error: unknown) => error);
		expect(rejected).toBe(terminal);
		await expect(orm.select('employees').all()).resolves.toStrictEqual([]);
	},
);

test('keeps callback failures and leaves root native transactions and settings with the caller', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	const failure = new Error('callback receipt');
	await expect(
		orm.transaction(async (tx) => {
			await tx
				.sql('INSERT INTO employees VALUES (?, ?)', [1, 'Rolled back'])
				.execute();
			throw failure;
		}),
	).rejects.toBe(failure);
	await expect(
		orm.transaction(async (tx) => {
			await expect(tx.sql('ROLLBACK').execute()).rejects.toThrow(
				'raw SQL inside a scope',
			);
			throw failure;
		}),
	).rejects.toBe(failure);
	database.exec('BEGIN');
	await expect(orm.select('employees').all()).rejects.toThrow(
		'End the caller’s SQLite transaction',
	);
	await expect(orm.sql('ROLLBACK').execute()).rejects.toThrow(
		'End the caller’s SQLite transaction',
	);
	database.exec('ROLLBACK');
	expect(await orm.select('employees').all()).toStrictEqual([]);

	await orm.sql('PRAGMA foreign_keys=OFF').execute();
	expect(await orm.sql('PRAGMA foreign_keys').all()).toEqual([
		{ foreign_keys: 0n },
	]);
	expect(() => createSqliteAdapter(database)).toThrow(
		'Run PRAGMA foreign_keys = ON',
	);
	await orm.sql('PRAGMA foreign_keys=ON').execute();
	expect(await orm.sql('PRAGMA foreign_keys').all()).toEqual([
		{ foreign_keys: 1n },
	]);
	await orm.transaction(
		async (tx) => {
			await expect(
				tx.sql("INSERT INTO employees VALUES (1, 'Denied')").execute(),
			).rejects.toThrow('readonly');
			await tx.sql('PRAGMA query_only=OFF').execute();
			await tx.sql("INSERT INTO employees VALUES (2, 'Allowed')").execute();
		},
		{ readOnly: true },
	);
	expect(await orm.sql('PRAGMA query_only').all()).toEqual([
		{ query_only: 0n },
	]);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 2, name: 'Allowed' },
	]);
	await orm.transaction(async (tx) => {
		const locked = tx.select('employees').forUpdate();
		await tx.sql('PRAGMA query_only=ON').execute();
		await expect(locked.all()).rejects.toThrow(
			'SQLite connection is read-only',
		);
		await tx.sql('PRAGMA query_only=OFF').execute();
		expect(await locked.all()).toStrictEqual([{ id: 2, name: 'Allowed' }]);
		await tx.sql('PRAGMA query_only=ON').execute();
		await expect(locked.all()).rejects.toThrow(
			'SQLite connection is read-only',
		);
		await tx.sql('PRAGMA query_only=OFF').execute();
		expect(await locked.all()).toStrictEqual([{ id: 2, name: 'Allowed' }]);
	});

	const authorizer = vi.fn((action: number) =>
		action === constants.SQLITE_DELETE
			? constants.SQLITE_DENY
			: constants.SQLITE_OK,
	);
	database.setAuthorizer(authorizer);
	await expect(orm.sql('DELETE FROM employees').execute()).rejects.toThrow(
		'not authorized',
	);
	expect(authorizer.mock.calls).toContainEqual([
		constants.SQLITE_DELETE,
		'employees',
		null,
		'main',
		null,
	]);
	authorizer.mockClear();
	await orm.sql('SELECT 1').all();
	await expect(orm.sql('DELETE FROM employees').execute()).rejects.toThrow(
		'not authorized',
	);
	expect(authorizer.mock.calls).toContainEqual([
		constants.SQLITE_DELETE,
		'employees',
		null,
		'main',
		null,
	]);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 2, name: 'Allowed' },
	]);
});

async function openOwnedFixture(path: string) {
	return (await import('@dbsp/adapter-sqlite')).createSqliteAdapter(path);
}

async function connectionFixture(
	mode: 'direct' | 'worker',
	initialize: (database: DatabaseSync) => void,
	options?: { readonly file?: true },
) {
	const directory =
		mode === 'worker' || options?.file
			? mkdtempSync(join(tmpdir(), 'dbsp-owned-sqlite-'))
			: undefined;
	const path = directory ? join(directory, 'owned.sqlite') : ':memory:';
	const database = openSqliteDatabase(path);
	let owned: Awaited<ReturnType<typeof openOwnedFixture>> | undefined;
	try {
		initialize(database);
		owned = mode === 'worker' ? await openOwnedFixture(path) : undefined;
		// Its start reads the file, so it must be over before the test writes there.
		await owned?.executeRaw('SELECT 1');
		return {
			database,
			path,
			owned,
			adapter: owned ?? createSqliteAdapter(database),
			async dispose() {
				try {
					await owned?.close();
				} finally {
					database.close();
					if (directory) rmSync(directory, { recursive: true, force: true });
				}
			},
		};
	} catch (error) {
		await owned?.close().catch(() => undefined);
		database.close();
		if (directory) rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

test.each(['direct', 'worker'] as const)(
	'decodes wide, deeply nested and nullable include values on a %s connection',
	async (mode) => {
		const previousZone = process.env.TZ;
		process.env.TZ = 'America/New_York';
		onTestFinished(() => {
			if (previousZone === undefined) delete process.env.TZ;
			else process.env.TZ = previousZone;
		});
		const id = { type: 'integer', primaryKey: true } as const;
		const wide = Object.fromEntries(
			Array.from({ length: 1010 }, (_, index) => [
				`field${index}`,
				{ type: 'text', nullable: true } as const,
			]),
		);
		const definition = schema({
			parents: { id },
			children: {
				id: { type: 'bigint', primaryKey: true },
				parentId: ref('parents', { inverse: 'children', unique: true }),
				count: { type: 'bigint', js: 'number' },
				amount: { type: 'decimal', dbType: 'numeric(24,8)' },
				bytes: { type: 'string', dbType: 'bytea', nullable: true },
				document: 'jsonb',
				...wide,
			},
			details: {
				id,
				childId: ref('children', { inverse: 'detail', unique: true }),
				due: 'date',
			},
		});
		const document = `${'['.repeat(1000)}null${']'.repeat(1000)}`;
		const fixture = await connectionFixture(mode, (database) => {
			for (const statement of generateDDL(definition.model))
				database.exec(statement);
			database.exec('INSERT INTO parents VALUES (1), (2), (3)');
			const insert = database.prepare(
				'INSERT INTO children (id, parentId, count, amount, bytes, document) VALUES (?, ?, ?, ?, ?, ?)',
			);
			insert.run(
				9007199254740992n,
				1,
				41n,
				'1234567890123456.12345677',
				null,
				document,
			);
			insert.run(
				9007199254740993n,
				2,
				42n,
				'1234567890123456.12345678',
				Buffer.alloc(0),
				'null',
			);
			database.exec(
				"INSERT INTO details VALUES (7, 9007199254740992, '2026-01-03')",
			);
		});
		onTestFinished(() => fixture.dispose());
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		const query = orm
			.select('parents')
			.orderBy('id')
			.include('children.detail');
		const nullable = Object.fromEntries(
			Object.keys(wide).map((name) => [name, null]),
		);
		const first = {
			id: 9007199254740992n,
			parentId: 1,
			count: 41,
			amount: '1234567890123456.12345677',
			bytes: null,
			document: JSON.parse(document),
			...nullable,
		};
		const second = {
			id: 9007199254740993n,
			parentId: 2,
			count: 42,
			amount: '1234567890123456.12345678',
			bytes: Buffer.alloc(0),
			document: null,
			...nullable,
		};
		const detail = {
			id: 7,
			childId: 9007199254740992n,
			due: new Date('2026-01-03T05:00:00Z'),
		};
		expect(await orm.select('details').all()).toStrictEqual([detail]);
		expect(await query.all()).toStrictEqual([
			{ id: 1, children: { ...first, detail } },
			{ id: 2, children: { ...second, detail: null } },
			{ id: 3, children: null },
		]);
		await orm.transaction(async (tx) => {
			const read = tx
				.select('parents')
				.orderBy('id')
				.include('children.detail');
			expect(await read.paginate({ page: 2, perPage: 1 })).toStrictEqual({
				data: [{ id: 2, children: { ...second, detail: null } }],
				pagination: {
					page: 2,
					perPage: 1,
					total: 3,
					totalPages: 3,
					hasNextPage: true,
					hasPrevPage: true,
				},
			});
			const start = await read.cursorPaginate({ limit: 1 });
			expect(start.data).toStrictEqual([
				{ id: 1, children: { ...first, detail } },
			]);
			expect(start.nextCursor).toBe(Buffer.from('{"id":1}').toString('base64'));
			expect(
				await read.cursorPaginate({ cursor: start.nextCursor, limit: 1 }),
			).toStrictEqual({
				data: [{ id: 2, children: { ...second, detail: null } }],
				nextCursor: Buffer.from('{"id":2}').toString('base64'),
				prevCursor: Buffer.from('{"id":2}').toString('base64'),
				hasNextPage: true,
				hasPrevPage: true,
			});
		});
		const streamed = [];
		for await (const row of query.stream({ chunkSize: 1 })) streamed.push(row);
		expect(streamed).toStrictEqual([
			{ id: 1, children_json: [{ ...first, detail: [detail] }] },
			{ id: 2, children_json: [{ ...second, detail: [] }] },
			{ id: 3, children_json: [] },
		]);
	},
);

test.each(['direct', 'worker'] as const)(
	'refuses unsupported %s includes before opening a statement',
	async (mode) => {
		const id = { type: 'integer', primaryKey: true } as const;
		const definition = schema(
			{
				employees: {
					id,
					profileId: ref('profiles', { as: 'profile', inverse: 'employees' }),
				},
				profiles: {
					id,
					note: 'text',
					details: { type: 'jsonb', nullable: true },
				},
				audit: { id, profileId: 'integer' },
				places: {
					zone: { type: 'integer', primaryKey: true },
					code: { type: 'integer', primaryKey: true },
					raw: { type: 'json', dbType: 'json', nullable: true },
				},
				desks: { id, zone: 'integer', code: 'integer' },
				owners: { id, doc: 'jsonb' },
				pets: {
					name: 'text',
					keeper_json: ref('owners', { as: 'keeper', inverse: 'pets' }),
				},
				tags: { id },
				employeeTags: { employeeId: ref('employees'), tagId: ref('tags') },
			},
			{
				desks: {
					foreignKeys: [
						ref('places', {
							columns: ['zone', 'code'],
							references: ['zone', 'code'],
							as: 'place',
							inverse: 'desks',
						}),
					],
				},
			},
			{
				relations: {
					employees: {
						tags: manyToMany('tags', {
							through: 'employeeTags',
							sourceForeignKey: ['employeeId'],
							targetForeignKey: ['tagId'],
							inverse: 'employees',
						}),
					},
				},
			},
		);
		const fixture = await connectionFixture(mode, (database) => {
			for (const statement of generateDDL(definition.model))
				database.exec(statement);
			database.exec(
				"INSERT INTO profiles VALUES (9, 'example', NULL); INSERT INTO employees VALUES (1, 9); INSERT INTO audit VALUES (1, 9)",
			);
		});
		onTestFinished(() => fixture.dispose());
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		const prepare =
			mode === 'direct' ? vi.spyOn(fixture.database, 'prepare') : undefined;
		const worker =
			mode === 'worker' ? vi.spyOn(Worker.prototype, 'postMessage') : undefined;
		onTestFinished(() => {
			prepare?.mockRestore();
			worker?.mockRestore();
		});
		const root = orm.select('employees').columns(['id']);
		const correlatedWhere = eq('profileId', outerRef('profiles.id'));
		const correlatedExists = new SubqueryExpression({
			type: 'select',
			from: 'audit',
			where: correlatedWhere,
		});
		const correlatedBody = subquery('audit')
			.select('profileId')
			.where(correlatedWhere);
		for (const [query, expected] of [
			[
				root.include('tags'),
				{
					constructor: NotYetSupportedError,
					issue: 787,
					construct: "many-to-many traversal 'employees.tags'",
					position: 'include',
				},
			],
			[
				root.include('profile', { join: 'left', where: exists('employees') }),
				{
					constructor: NotYetSupportedError,
					issue: 892,
					construct: 'relation predicate exists()',
					position: 'include where at include[0](profile)',
				},
			],
			[
				root.include('profile', {
					join: 'left',
					where: existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'profiles',
							where: exists('employees'),
						}),
					),
				}),
				{
					constructor: NotYetSupportedError,
					issue: 892,
					construct: 'relation predicate exists()',
					position: 'include where at include[0](profile)',
				},
			],
			[
				root.include('profile', { where: eq('note', 'example') }),
				{
					constructor: NotYetSupportedError,
					issue: 892,
					construct: 'include where',
					position: 'json_agg include at include[0](profile)',
				},
			],
			[
				root.include('profile', {
					join: 'left',
					where: inSubquery('id', correlatedBody),
				}),
				{
					constructor: NotYetSupportedError,
					issue: 1079,
					construct: 'a correlated IN subquery body',
					position: 'include where',
				},
			],
			[
				root.include('profile', {
					join: 'left',
					where: existsSubquery(correlatedExists),
				}),
				{
					constructor: NotYetSupportedError,
					issue: 1079,
					construct: 'a correlated existsSubquery() body',
					position: 'include where',
				},
			],
			[
				root.include('profile', {
					join: 'left',
					where: {
						kind: 'notExistsSubquery',
						subquery: correlatedExists.toIntent(),
					},
				}),
				{
					constructor: NotYetSupportedError,
					issue: 1079,
					construct: 'a correlated notExistsSubquery() body',
					position: 'include where',
				},
			],
			[
				root.include('profile', {
					join: 'left',
					where: {
						kind: 'subquery',
						field: 'id',
						operator: 'eq',
						subquery: correlatedBody.build().toIntent(),
					},
				}),
				{
					constructor: NotYetSupportedError,
					issue: 1079,
					construct: 'a correlated scalar subquery body',
					position: 'include where',
				},
			],
			[
				root.distinct().include('profile'),
				{
					constructor: NotYetSupportedError,
					issue: 2341,
					construct: 'DISTINCT on document "details" of include "profile"',
				},
			],
			[
				// The column with the name of the key is one of the joined table.
				orm
					.select('employees')
					.join('audit', { on: eq('employees.id', exprRef('audit.id')) })
					.columns([exprRef('audit.profileId')])
					.distinct()
					.include('profile'),
				{
					constructor: NotYetSupportedError,
					issue: 2341,
					construct: 'DISTINCT on document "details" of include "profile"',
				},
			],
			[
				// One of the two columns of the key.
				orm.select('desks').columns(['zone']).distinct().include('place'),
				{
					constructor: NotYetSupportedError,
					issue: 2341,
					construct: 'DISTINCT on document "raw" of include "place"',
					message: expect.stringContaining(
						'Select the relation key (zone, code) beside the include',
					),
				},
			],
			[
				// The output of the include has the name of the key that is not selected.
				orm.select('pets').columns(['name']).distinct().include('keeper'),
				{
					constructor: NotYetSupportedError,
					issue: 2341,
					construct: 'DISTINCT on document "doc" of include "keeper"',
					message: expect.stringContaining(
						'Select the relation key (keeper_json) under another name beside the include',
					),
				},
			],
			[
				root.distinct().include('profile', { join: 'left' }),
				{
					constructor: InvalidOperationError,
					message: expect.stringContaining(
						"cannot use 'join' with aggregation, groupBy or DISTINCT",
					),
				},
			],
			[
				orm
					.select('profiles')
					.columns(['note'])
					.distinct()
					.include('employees', {
						select: { type: 'fields', fields: ['id'] },
						include: [{ relation: 'profile' }],
					}),
				{
					constructor: NotYetSupportedError,
					issue: 2341,
					construct: 'DISTINCT on document "details" of include "employees"',
				},
			],
		] as const) {
			await expect(query.all()).rejects.toMatchObject(expected);
			await expect(query.stream().next()).rejects.toMatchObject(expected);
		}
		const typed = root.include('profile');
		for (const query of [typed.unionAll(root), root.unionAll(typed)])
			await expect(query.all()).rejects.toMatchObject({
				name: 'InvalidOperationError',
				message:
					'Invalid SQLite read: Include in a set-operation arm is not supported. Use | flat in NQL, or read the relation in a separate typed SELECT.',
			});
		await expect(
			orm
				.withCte('selected')
				.as(typed)
				.query((from) => from.select('selected').columns(['id']))
				.all(),
		).rejects.toMatchObject({
			construct: 'Include in a named read',
			issue: 2341,
		});
		const lateral = root.withPlanOptions({ defaultIncludeStrategy: 'lateral' });
		await expect(
			lateral
				.include('profile', { select: { type: 'fields', fields: ['note'] } })
				.all(),
		).rejects.toThrow("select must select all columns with 'lateral' strategy");
		await expect(
			lateral
				.include('profile', { orderBy: [{ field: 'id', direction: 'asc' }] })
				.all(),
		).rejects.toThrow("orderBy requires limit with 'lateral' strategy");
		await expect(
			lateral
				.include('profile', { where: eq('note', 'example') })
				.stream()
				.next(),
		).rejects.toMatchObject({
			constructor: NotYetSupportedError,
			construct: 'include where',
			position: 'lateral include at include[0](profile)',
			issue: 892,
		});
		await expect(
			orm
				.select('profiles')
				.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
				.include('employees')
				.all(),
		).rejects.toMatchObject({
			constructor: InvalidOperationError,
			message: expect.stringContaining(
				"Include include[0](employees) cannot use 'lateral', the defaultIncludeStrategy, for a to-many relation: a lateral join gives flat rows, not the list that nested output needs. Remove that default.",
			),
		});
		const folded = root
			.join('audit', { as: 'PROFILE', on: eq('PROFILE.id', 1) })
			.include('profile', { join: 'left' });
		await expect(folded.all()).rejects.toThrow(
			'compare equal. Choose a different join alias.',
		);
		await expect(folded.stream().next()).rejects.toThrow(
			'compare equal. Choose a different join alias.',
		);
		expect(prepare?.mock.calls ?? []).toStrictEqual([]);
		expect(worker?.mock.calls ?? []).toStrictEqual([]);
		const control = root.include('profile', {
			join: 'left',
			where: inSubquery(
				'id',
				subquery('audit').select('profileId').where(eq('id', 1)),
			),
		});
		expect(await control.all()).toStrictEqual([
			{ id: 1, profile: { id: 9, note: 'example', details: null } },
		]);
		const rows = [];
		for await (const row of control.stream()) rows.push(row);
		expect(rows).toStrictEqual([
			{
				id: 1,
				'profile.id': 9,
				'profile.note': 'example',
				'profile.details': null,
				__dbsp_presence_profile: 9,
			},
		]);
		const note = { select: { type: 'fields', fields: ['note'] } } as const;
		expect(await root.distinct().include('profile', note).all()).toStrictEqual([
			{ id: 1, profile: { note: 'example' } },
		]);
		expect(
			await orm
				.withCte('selected')
				.as(root)
				.query((from) =>
					from
						.select('employees')
						.columns(['id'])
						.join('selected', {
							on: eq('employees.id', exprRef('selected.id')),
						})
						.include('profile', note),
				)
				.all(),
		).toStrictEqual([{ id: 1, profile: { note: 'example' } }]);
		expect(
			await orm.nql`employees | select id, profile.note | flat
				| union all (employees | select id, profile.note | flat)`.all(),
		).toStrictEqual([
			{ id: 1, 'profile.note': 'example' },
			{ id: 1, 'profile.note': 'example' },
		]);
		// All columns of the root hold the key of the relation.
		expect(
			await orm.select('employees').distinct().include('profile').all(),
		).toStrictEqual([
			{
				id: 1,
				profileId: 9,
				profile: { id: 9, note: 'example', details: null },
			},
		]);
		await orm
			.insert('places')
			.values({ zone: 1, code: 2, raw: [3] })
			.execute();
		await orm.insert('desks').values({ id: 5, zone: 1, code: 2 }).execute();
		const desks = orm
			.select('desks')
			.columns(['zone', 'code'])
			.distinct()
			.include('place');
		expect(await desks.all()).toStrictEqual([
			{ zone: 1, code: 2, place: { zone: 1, code: 2, raw: [3] } },
		]);
		const streamed = [];
		for await (const row of desks.stream()) streamed.push(row);
		expect(streamed).toStrictEqual([
			{ zone: 1, code: 2, place_json: [{ zone: 1, code: 2, raw: [3] }] },
		]);
		if (prepare) expect(prepare).toHaveBeenCalled();
		if (worker)
			expect(worker.mock.calls.map(([message]) => message.command)).toContain(
				'openReadStream',
			);
	},
);

test.each(['direct', 'worker'] as const)(
	'distinguishes duplicate include transport from a hydration destination on a %s connection',
	async (mode) => {
		const id = { type: 'integer', primaryKey: true } as const;
		const definition = schema({
			employees: { id, profileId: ref('profiles', { as: 'profile' }) },
			drivers: { id, profileId: ref('profiles', { as: 'profile' }) },
			profiles: { id, note: 'text' },
		});
		const fixture = await connectionFixture(mode, (database) => {
			for (const statement of generateDDL(definition.model))
				database.exec(statement);
			database.exec(`ALTER TABLE employees RENAME TO physical_employees;
				CREATE VIEW employees AS SELECT id, profileId,
					json_extract('invalid JSON', '$.name') AS profile_json FROM physical_employees;
				ALTER TABLE drivers ADD COLUMN profile TEXT;
				INSERT INTO profiles VALUES (9, 'example');
				INSERT INTO physical_employees VALUES (1, 9);
				INSERT INTO drivers VALUES (1, 9, 'physical wildcard');`);
		});
		onTestFinished(() => fixture.dispose());
		expect(() =>
			fixture.database.prepare('SELECT profile_json FROM employees').all(),
		).toThrow('malformed JSON');
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		const ordinary = orm.select('employees');
		const duplicate = ordinary.include('profile');
		await expect(duplicate.all()).rejects.toThrow(
			'Duplicate SQLite output "profile_json".',
		);
		await expect(duplicate.stream().next()).rejects.toThrow(
			'Duplicate SQLite output "profile_json".',
		);
		await expect(duplicate.where(eq('id', 99)).all()).rejects.toThrow(
			'Duplicate SQLite output "profile_json".',
		);
		await expect(duplicate.where(eq('id', 99)).stream().next()).rejects.toThrow(
			'Duplicate SQLite output "profile_json".',
		);
		const destination = orm.select('drivers').include('profile');
		await expect(destination.all()).rejects.toThrow(
			'Include hydration would overwrite public key "profile".',
		);
		const rows = [];
		for await (const row of destination.stream()) rows.push(row);
		expect(rows).toStrictEqual([
			{
				id: 1,
				profileId: 9,
				profile: 'physical wildcard',
				profile_json: [{ id: 9, note: 'example' }],
			},
		]);
	},
);

test.each(['direct', 'worker'] as const)(
	'closes a %s stream on break or abort and releases its native reader lock',
	async (mode) => {
		const fixture = await connectionFixture(
			mode,
			(database) =>
				database.exec(`
			CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT);
			INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea'), (3, 'Cid');
		`),
			{ file: true },
		);
		const other = openSqliteDatabase(fixture.path);
		const orm = createOrm({ schema: employees, adapter: fixture.adapter });
		const query = orm.select('employees').columns(['id', 'name']).orderBy('id');
		const update = other.prepare(
			"UPDATE employees SET name = 'Bird' WHERE id = 2",
		);
		const expectedSql =
			'SELECT "employees"."id", "employees"."name" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST';
		const onStart = vi.fn();
		try {
			const received = [];
			for await (const row of query.stream({ chunkSize: 1, onStart })) {
				received.push(row);
				expect(() => update.run()).toThrow('database is locked');
				await expect(query.all()).rejects.toThrow(
					'Finish or close the active SQLite stream',
				);
				break;
			}
			expect(received).toStrictEqual([{ id: 1, name: 'Ada' }]);
			expect(onStart).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ sql: expectedSql, params: [] }),
			);
			expect(update.run().changes).toBe(1);

			const controller = new AbortController();
			controller.signal.addEventListener('abort', (event) =>
				event.stopImmediatePropagation(),
			);
			const aborted = query.stream({ chunkSize: 1, signal: controller.signal });
			expect(await aborted.next()).toStrictEqual({
				done: false,
				value: { id: 1, name: 'Ada' },
			});
			expect(() => update.run()).toThrow('database is locked');
			const reason = new Error('stop paused stream');
			controller.abort(reason);
			await vi.waitFor(() => expect(update.run().changes).toBe(1));
			await expect(aborted.next()).rejects.toBe(reason);

			const finalBlock = new AbortController();
			const buffered = query.stream({ signal: finalBlock.signal });
			expect(await buffered.next()).toStrictEqual({
				done: false,
				value: { id: 1, name: 'Ada' },
			});
			expect(update.run().changes).toBe(1);
			finalBlock.abort(reason);
			await expect(buffered.next()).rejects.toBe(reason);
			expect(await query.all()).toStrictEqual([
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Bird' },
				{ id: 3, name: 'Cid' },
			]);
		} finally {
			other.close();
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'keeps %s streams within the transaction scope and closes an admitted leak',
	async (mode) => {
		const fixture = await connectionFixture(mode, createTable);
		const orm = createOrm({ schema: employees, adapter: fixture.adapter });
		const query = orm.select('employees').orderBy('id');
		try {
			await orm.transaction(async (tx) => {
				await tx.insert('employees').values({ id: 1, name: 'Ada' }).execute();
				const stream = tx.select('employees').stream({ chunkSize: 1 });
				expect(await stream.next()).toStrictEqual({
					done: false,
					value: { id: 1, name: 'Ada' },
				});
				await expect(tx.select('employees').all()).rejects.toThrow(
					'Finish or close the active SQLite stream',
				);
				if (fixture.owned)
					await expect(fixture.owned.close()).rejects.toThrow(
						'Use the SQLite transaction callback’s tx',
					);
				expect(await stream.return?.()).toStrictEqual({
					done: true,
					value: undefined,
				});
				await tx.insert('employees').values({ id: 2, name: 'Bea' }).execute();
			});
			let leaked: ReturnType<typeof query.stream> | undefined;
			await expect(
				orm.transaction(async (tx) => {
					await tx.insert('employees').values({ id: 3, name: 'Cid' }).execute();
					leaked = tx
						.select('employees')
						.orderBy('id')
						.stream({ chunkSize: 1 });
					await leaked.next();
				}),
			).rejects.toThrow(
				'Await SQLite transaction work before returning from its callback',
			);
			await expect(leaked?.next()).rejects.toThrow(
				'This SQLite transaction has ended',
			);
			expect(await query.all()).toStrictEqual([
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Bea' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test.each([
	['return', 'resolves'],
	['return', 'rejects'],
	['abort', 'resolves'],
	['abort then return', 'resolves'],
] as const)(
	'%s closes before native admission when the pending stream hook later %s',
	async (action, outcome) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		createTable(database);
		database.exec("INSERT INTO employees VALUES (1, 'Ada')");
		const adapter = createSqliteAdapter(database);
		const compile = vi.spyOn(adapter, 'compile');
		const prepare = vi.spyOn(database, 'prepare');
		const started = latch();
		const resume = latch();
		const before = vi.fn(async (context: QueryHookContext) => {
			started.release();
			await resume.ready;
			if (outcome === 'rejects') throw new Error('Pending query hook failed');
			return context;
		});
		const onError = vi.fn();
		const orm = createOrm({
			schema: employees,
			adapter,
			hooks: createHookManager().beforeQuery(before).onError(onError),
		});
		const query = orm.select('employees');
		const stopped = query.stream();
		const onStart = vi.fn();
		const reason = new Error('Already stopped');
		await expect(
			query.stream({ signal: AbortSignal.abort(reason), onStart }).next(),
		).rejects.toBe(reason);
		await expect(
			query.stream({ statementTimeoutMs: 1 }).next(),
		).rejects.toThrow('statementTimeoutMs');
		await stopped.return?.();
		expect(await stopped.next()).toStrictEqual({
			done: true,
			value: undefined,
		});
		expect(before).not.toHaveBeenCalled();
		const controller = new AbortController();
		controller.signal.addEventListener(
			'abort',
			(event) => event.stopImmediatePropagation(),
			{ once: true },
		);
		const stream = query.stream({
			onStart,
			...(action !== 'return' && { signal: controller.signal }),
		});
		const pending = stream.next().catch((error: unknown) => error);
		try {
			await started.ready;
			if (action === 'return') {
				expect(await stream.return?.()).toStrictEqual({
					done: true,
					value: undefined,
				});
				expect(
					await Promise.race([
						pending,
						setTimeout(1000, 'hook is still pending'),
					]),
				).toStrictEqual({ done: true, value: undefined });
				resume.release();
				expect(await stream.next()).toStrictEqual({
					done: true,
					value: undefined,
				});
			} else {
				controller.abort(reason);
				if (action === 'abort then return') await stream.return?.();
				expect(await Promise.race([pending, setTimeout(1000, undefined)])).toBe(
					reason,
				);
				resume.release();
				if (action === 'abort')
					await expect(stream.next()).rejects.toBe(reason);
			}
		} finally {
			resume.release();
			await pending;
			await setImmediate();
		}
		expect(before).toHaveBeenCalledOnce();
		expect(onError).not.toHaveBeenCalled();
		expect(onStart).not.toHaveBeenCalled();
		expect(compile).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
	},
);

test('cancels a queued stream while the previous transaction still owns the handle', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const hold = latch();
	const entered = latch();
	const messages = vi.spyOn(Worker.prototype, 'postMessage');
	const owner = orm.transaction(async (tx) => {
		await tx.insert('employees').values({ id: 1, name: 'Ada' }).execute();
		entered.release();
		await hold.ready;
	});
	try {
		await Promise.race([entered.ready, owner]);
		const reason = new Error('Cancel before admission');
		const controller = new AbortController();
		const pending = orm
			.select('employees')
			.stream({ signal: controller.signal })
			.next()
			.catch((error: unknown) => error);
		await setImmediate();
		controller.abort(reason);
		expect(await Promise.race([pending, setTimeout(1000, undefined)])).toBe(
			reason,
		);
		hold.release();
		await owner;
		expect(await orm.select('employees').all()).toStrictEqual([
			{ id: 1, name: 'Ada' },
		]);
		expect(
			messages.mock.calls.some(
				([message]) => message.command === 'openReadStream',
			),
		).toBe(false);
	} finally {
		hold.release();
		await owner.catch(() => undefined);
		messages.mockRestore();
		await fixture.dispose();
	}
});

test.each(['return', 'abort'] as const)(
	'does not deliver a buffered row when %s wins before public next resolves',
	async (action) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		createTable(database);
		database.exec("INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea')");
		const adapter = createSqliteAdapter(database);
		const nativeStream = adapter.stream.bind(adapter);
		const orm = createOrm({ schema: employees, adapter });
		const query = orm.select('employees').orderBy('id');
		const controller = new AbortController();
		const reason = new Error('Cancel before delivering the buffered row');
		const cursor = query.stream({ signal: controller.signal });
		const buffered = latch();
		const deliver = latch();
		vi.spyOn(adapter, 'stream').mockImplementation((query, options) => {
			const iterator = nativeStream(query, options);
			const next = iterator.next.bind(iterator);
			vi.spyOn(iterator, 'next')
				.mockImplementationOnce(next)
				.mockImplementationOnce(async () => {
					const row = await next();
					buffered.release();
					await deliver.ready;
					return row;
				});
			return iterator;
		});
		expect(await cursor.next()).toStrictEqual({
			done: false,
			value: { id: 1, name: 'Ada' },
		});
		const pending = cursor.next().catch((error: unknown) => error);
		await buffered.ready;
		try {
			if (action === 'return') await cursor.return?.();
			else controller.abort(reason);
		} finally {
			deliver.release();
		}
		if (action === 'return') {
			expect(await pending).toStrictEqual({ done: true, value: undefined });
		} else {
			expect(await pending).toBe(reason);
		}
		expect(await query.all()).toStrictEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Bea' },
		]);
	},
);

test('caps worker stream pulls without stepping the next block in advance', async () => {
	const fixture = await connectionFixture('worker', (database) =>
		database.exec(`
		CREATE TABLE records(id INTEGER PRIMARY KEY, source TEXT);
		WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM seq WHERE id < 514)
		INSERT INTO records SELECT id, CASE WHEN id = 514 THEN 'bad JSON' ELSE '{"name":"Ada"}' END FROM seq;
		CREATE VIEW employees AS SELECT id, json_extract(source, '$.name') AS name FROM records;
	`),
	);
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const messages = vi.spyOn(Worker.prototype, 'postMessage');
	const commands = () =>
		messages.mock.calls.map(([message]) => [message.command, ...message.args]);
	const query = orm.select('employees').columns(['id', 'name']).orderBy('id');
	const iterator = query.stream({ chunkSize: 4096 });
	try {
		expect(await iterator.next()).toStrictEqual({
			done: false,
			value: { id: 1, name: 'Ada' },
		});
		await setImmediate();
		expect(
			commands().filter(([command]) => command === 'pullReadStream'),
		).toStrictEqual([['pullReadStream', 512]]);
		for (let id = 2; id <= 512; id++)
			expect(await iterator.next()).toStrictEqual({
				done: false,
				value: { id, name: 'Ada' },
			});
		await expect(iterator.next()).rejects.toThrow('malformed JSON');
		expect(commands().map(([command]) => command)).toEqual([
			'openReadStream',
			'pullReadStream',
			'pullReadStream',
			'closeReadStream',
		]);
		expect(await query.where(eq('id', 1)).all()).toStrictEqual([
			{ id: 1, name: 'Ada' },
		]);
		const singleRow = query.where(gt('id', 512)).stream({ chunkSize: 1 });
		expect(await singleRow.next()).toStrictEqual({
			done: false,
			value: { id: 513, name: 'Ada' },
		});
		await expect(singleRow.next()).rejects.toThrow('malformed JSON');
	} finally {
		messages.mockRestore();
		await fixture.dispose();
	}
});

test('limits the bytes of each block of a raw stream', async () => {
	const fixture = await connectionFixture('worker', () => {});
	const messages = vi.spyOn(Worker.prototype, 'postMessage');
	try {
		const sizes = [];
		for await (const { b } of fixture.adapter.streamRaw<{ b: Uint8Array }>(
			'SELECT zeroblob(65536) AS b UNION ALL SELECT zeroblob(65536) UNION ALL SELECT zeroblob(1)',
		))
			sizes.push(b.length);
		expect(sizes).toStrictEqual([65536, 65536, 1]);
		expect(
			messages.mock.calls.filter(
				([message]) => message.command === 'pullReadStream',
			),
		).toHaveLength(3);
	} finally {
		messages.mockRestore();
		await fixture.dispose();
	}
});

test('streams typed worker projections with the issued SQL and hook-filtered bindings', async () => {
	const definition = schema(
		{
			employees: {
				id: 'integer',
				wide: 'bigint',
				amount: { type: 'decimal', dbType: 'numeric(24,8)' },
				bytes: { type: 'string', dbType: 'bytea' },
				hired: 'date',
				active: 'boolean',
			},
		},
		undefined,
		{ defaultFilters: { employees: eq('active', true) } },
	);
	const fixture = await connectionFixture('worker', (database) =>
		database.exec(`
			CREATE TABLE employees(id INT, wide BIGINT, amount TEXT, bytes BLOB, hired TEXT, active INT);
			INSERT INTO employees VALUES
				(1, 9007199254740993, '1234567890123456.12345678', X'00FF', '2026-01-02', 1),
				(2, 1, '1.00000000', X'00', '2026-01-02', 0);
		`),
	);
	const sent = vi.spyOn(Worker.prototype, 'postMessage');
	try {
		const before = vi.fn();
		const after = vi.fn();
		const onStart = vi.fn();
		const orm = createOrm({
			schema: definition,
			adapter: fixture.adapter,
			hooks: createHookManager()
				.beforeQuery((context) => {
					before(context.isStreaming);
					return {
						...context,
						intent: { ...context.intent, where: gte('id', 0) },
					};
				})
				.afterQuery(after),
		});
		const records = orm
			.select('employees')
			.columns([
				'id',
				'wide',
				'amount',
				'bytes',
				'hired',
				'active',
				exprRef('id').as('echo'),
			])
			.where(eq('id', 2));
		const expected = {
			id: 1,
			wide: 9007199254740993n,
			amount: '1234567890123456.12345678',
			bytes: Buffer.from([0, 255]),
			hired: new Date('2026-01-02T00:00:00.000Z'),
			active: true,
		};
		const rows = [];
		for await (const row of records.stream({ chunkSize: 1, onStart }))
			rows.push(row);
		expect(rows).toStrictEqual([{ ...expected, echo: 1 }]);
		expect(before).toHaveBeenCalledExactlyOnceWith(true);
		expect(after).not.toHaveBeenCalled();
		const sql =
			'SELECT "employees"."id", "employees"."wide", "employees"."amount", "employees"."bytes", "employees"."hired", "employees"."active", "id" AS "echo" FROM "main"."employees" WHERE "employees"."active" = $1 AND "employees"."id" >= $2';
		expect(onStart).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ sql, params: [1n, 0n] }),
		);
		expect(sent.mock.calls.map(([message]) => message)).toContainEqual(
			expect.objectContaining({
				command: 'openReadStream',
				args: [
					false,
					expect.objectContaining({ sql, parameters: { $1: 1n, $2: 0n } }),
				],
			}),
		);
		const plain = createOrm({ schema: definition, adapter: fixture.adapter });
		const wildcard = plain.select('employees').stream();
		expect(await wildcard.next()).toStrictEqual({
			done: false,
			value: expected,
		});
		expect(await wildcard.next()).toStrictEqual({
			done: true,
			value: undefined,
		});
	} finally {
		sent.mockRestore();
		await fixture.dispose();
	}
});

test('skips preparing the SELECT when a sent stream request is already canceled', async () => {
	const fixture = await connectionFixture('worker', (database) =>
		database.exec(
			'CREATE VIEW employees AS SELECT id, name FROM missing_employees',
		),
	);
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const controller = new AbortController();
	const reason = new Error('Cancel before the worker opens the stream');
	let callbackId: number | undefined;
	let response: unknown;
	const send = Worker.prototype.postMessage;
	const emit = Worker.prototype.emit;
	const sent = vi
		.spyOn(Worker.prototype, 'postMessage')
		.mockImplementation(function (this: Worker, message, ...args) {
			if (message.command === 'openReadStream') {
				callbackId = message.id;
				controller.abort(reason);
			}
			return send.call(this, message, ...args);
		});
	const received = vi
		.spyOn(Worker.prototype, 'emit')
		.mockImplementation(function (this: Worker, event, ...args) {
			if (
				callbackId !== undefined &&
				event === 'message' &&
				args[0]?.id === callbackId
			)
				response = args[0];
			return emit.call(this, event, ...args);
		});
	try {
		const stream = orm.select('employees').columns(['id', 'name']).stream({
			signal: controller.signal,
		});
		await expect(stream.next()).rejects.toBe(reason);
		expect(response).toMatchObject({ kind: 'result' });
		expect(sent.mock.calls.map(([message]) => message.command)).not.toContain(
			'pullReadStream',
		);
	} finally {
		sent.mockRestore();
		received.mockRestore();
		await fixture.dispose();
	}
});

test('shares the cancellation state with the worker before a native pull', async () => {
	const fixture = await connectionFixture('worker', (database) =>
		database.exec(`
		CREATE TABLE records(id INTEGER PRIMARY KEY);
		INSERT INTO records VALUES (1), (2);
		CREATE VIEW employees AS SELECT id, json_extract('bad JSON', '$.name') AS name FROM records;
	`),
	);
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const send = Worker.prototype.postMessage;
	const emit = Worker.prototype.emit;
	let pullId: number | undefined;
	let nativeReply: unknown;
	const controller = new AbortController();
	const reason = new Error('Cancel before the worker steps');
	const sent = vi
		.spyOn(Worker.prototype, 'postMessage')
		.mockImplementation(function (this: Worker, message, ...args) {
			if (message.command === 'pullReadStream') {
				pullId = message.id;
				controller.abort(reason);
			}
			return send.call(this, message, ...args);
		});
	const received = vi
		.spyOn(Worker.prototype, 'emit')
		.mockImplementation(function (this: Worker, event, ...args) {
			if (event === 'message' && args[0]?.id === pullId && pullId !== undefined)
				nativeReply = args[0];
			return emit.call(this, event, ...args);
		});
	try {
		const iterator = orm
			.select('employees')
			.orderBy('id')
			.stream({ signal: controller.signal });
		await expect(iterator.next()).rejects.toBe(reason);
		expect(nativeReply).toMatchObject({
			kind: 'result',
			value: { rows: [] },
		});
	} finally {
		sent.mockRestore();
		received.mockRestore();
		await fixture.dispose();
	}
});

test('does not step a second borrowed row after a native callback fires the signal', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const controller = new AbortController();
	const reason = new Error('Cancel during SQLite step');
	const seen = vi.fn((id: unknown) => {
		if (id === 1) controller.abort(reason);
		return 'Ada';
	});
	database.function('read_employee', seen);
	database.exec(`CREATE TABLE records(id INTEGER PRIMARY KEY);
		INSERT INTO records VALUES (1), (2);
		CREATE VIEW employees AS SELECT id, read_employee(id) AS name FROM records;`);
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	await expect(
		orm
			.select('employees')
			.orderBy('id')
			.stream({ signal: controller.signal })
			.next(),
	).rejects.toBe(reason);
	expect(seen).toHaveBeenCalledExactlyOnceWith(1);
});

test.each(['times out', 'acquires the lock'] as const)(
	'cancels a worker stream before SELECT when writer admission %s',
	async (outcome) => {
		const fixture = await connectionFixture('worker', createTable);
		const orm = createOrm({ schema: employees, adapter: fixture.adapter });
		const nativeSend = Worker.prototype.postMessage;
		const controller = new AbortController();
		const reason = new Error('Cancel blocked writer');
		let release: ReturnType<typeof globalThis.setTimeout> | undefined;
		const calls = vi
			.spyOn(Worker.prototype, 'postMessage')
			.mockImplementation(function (this: Worker, message, ...args) {
				if (message.command === 'beginWriter') {
					controller.abort(reason);
					if (outcome === 'acquires the lock')
						release = globalThis.setTimeout(
							() => fixture.database.exec('ROLLBACK'),
							10,
						);
				}
				return nativeSend.call(this, message, ...args);
			});
		fixture.database.exec('BEGIN IMMEDIATE');
		try {
			await expect(
				orm
					.select('employees')
					.forUpdate()
					.stream({ signal: controller.signal, lockTimeoutMs: 40 })
					.next(),
			).rejects.toBe(reason);
			expect(calls.mock.calls.map(([message]) => message.command)).toContain(
				'beginWriter',
			);
			expect(
				calls.mock.calls.map(([message]) => message.command),
			).not.toContain('openReadStream');
			if (outcome === 'times out') fixture.database.exec('ROLLBACK');
			else expect(fixture.database.isTransaction).toBe(false);
			expect(await orm.select('employees').all()).toStrictEqual([]);
		} finally {
			globalThis.clearTimeout(release);
			if (fixture.database.isTransaction) fixture.database.exec('ROLLBACK');
			calls.mockRestore();
			await fixture.dispose();
		}
	},
);

test('does not request a writer lock after cancellation during the root preflight', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const controller = new AbortController();
	const reason = new Error('Cancel before writer admission');
	const send = Worker.prototype.postMessage;
	const emit = Worker.prototype.emit;
	let checkId: number | undefined;
	const sent = vi
		.spyOn(Worker.prototype, 'postMessage')
		.mockImplementation(function (this: Worker, message, ...args) {
			if (message.command === 'checkRoot') checkId = message.id;
			return send.call(this, message, ...args);
		});
	const received = vi
		.spyOn(Worker.prototype, 'emit')
		.mockImplementation(function (this: Worker, event, ...args) {
			if (
				checkId !== undefined &&
				event === 'message' &&
				args[0]?.id === checkId
			)
				controller.abort(reason);
			return emit.call(this, event, ...args);
		});
	try {
		await expect(
			orm
				.select('employees')
				.forUpdate()
				.stream({ signal: controller.signal, lockTimeoutMs: 200 })
				.next(),
		).rejects.toBe(reason);
		const commands = sent.mock.calls.map(([message]) => message.command);
		expect(commands).toContain('checkRoot');
		expect(commands).not.toContain('beginWriter');
		expect(commands).not.toContain('openReadStream');
	} finally {
		sent.mockRestore();
		received.mockRestore();
		await fixture.dispose();
	}
});

test('finalizes the borrowed statement once when abort and return overlap', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	database.exec("INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea')");
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	const query = orm.select('employees').orderBy('id');
	const sql = query.dump().sql;
	const shutdown = vi.fn();
	const nativePrepare = database.prepare.bind(database);
	vi.spyOn(database, 'prepare').mockImplementation((text) => {
		const statement = nativePrepare(text);
		if (text === sql) {
			assertNativeStreamClose(statement);
			const close = statement.close.bind(statement);
			vi.spyOn(statement, 'close').mockImplementation(() => {
				shutdown();
				close();
			});
		}
		return statement;
	});
	const controller = new AbortController();
	const reason = new Error('Cancel read');
	const stream = query.stream({ chunkSize: 1, signal: controller.signal });
	expect(await stream.next()).toStrictEqual({
		done: false,
		value: { id: 1, name: 'Ada' },
	});
	controller.abort(reason);
	await stream.return?.();
	await stream.return?.();
	expect(shutdown).toHaveBeenCalledOnce();
	expect(await query.all()).toStrictEqual([
		{ id: 1, name: 'Ada' },
		{ id: 2, name: 'Bea' },
	]);
});

test('reports the same cleanup failure to an in-flight next and return', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE VIEW employees AS SELECT 1 AS id, close_during_step() AS name',
	);
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	const query = orm.select('employees').columns(['id', 'name']);
	const sql = query.dump().sql;
	const stream = query.stream({ chunkSize: 1 });
	let closing: Promise<unknown> | undefined;
	database.function('close_during_step', () => {
		closing = stream.return?.().catch((error: unknown) => error);
		return 'Ada';
	});
	const closeError = new Error('Native close failed during a return');
	const nativePrepare = database.prepare.bind(database);
	vi.spyOn(database, 'prepare').mockImplementation((text) => {
		const statement = nativePrepare(text);
		if (text === sql) {
			assertNativeStreamClose(statement);
			vi.spyOn(statement, 'close').mockImplementation(() => {
				throw closeError;
			});
		}
		return statement;
	});
	const failure = await stream.next().catch((error: unknown) => error);
	expect(failure).toMatchObject({ errors: [closeError] });
	expect(await closing).toBe(failure);
});

test('reports a rejected stream commit after rolling back the transaction', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	database.exec("INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea')");
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	database.setAuthorizer((action, command) =>
		action === constants.SQLITE_TRANSACTION && command === 'COMMIT'
			? constants.SQLITE_DENY
			: constants.SQLITE_OK,
	);
	const query = orm.select('employees').orderBy('id');
	const stream = query.stream({ chunkSize: 1, readOnly: false });
	expect(await stream.next()).toStrictEqual({
		done: false,
		value: { id: 1, name: 'Ada' },
	});
	await expect(stream.return?.()).rejects.toThrow('not authorized');
	expect(database.isTransaction).toBe(false);
	expect(await query.all()).toStrictEqual([
		{ id: 1, name: 'Ada' },
		{ id: 2, name: 'Bea' },
	]);
});

test('waits for a rejected commit before settling a buffered public stream read', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	createTable(database);
	database.exec("INSERT INTO employees VALUES (1, 'Ada')");
	database.setAuthorizer((action, command) =>
		action === constants.SQLITE_TRANSACTION && command === 'COMMIT'
			? constants.SQLITE_DENY
			: constants.SQLITE_OK,
	);
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: employees, adapter });
	const nativeStream = adapter.stream.bind(adapter);
	const buffered = latch();
	const deliver = latch();
	const close = latch();
	vi.spyOn(adapter, 'stream').mockImplementation((query, options) => {
		const iterator = nativeStream(query, options);
		const next = iterator.next.bind(iterator);
		const finish = iterator.return?.bind(iterator);
		vi.spyOn(iterator, 'next').mockImplementationOnce(async () => {
			const row = await next();
			buffered.release();
			await deliver.ready;
			return row;
		});
		vi.spyOn(iterator, 'return').mockImplementation(async (value) => {
			await close.ready;
			return (await finish?.(value)) ?? { done: true, value: undefined };
		});
		return iterator;
	});
	const query = orm.select('employees');
	const cursor = query.stream({ chunkSize: 1, readOnly: false });
	const pending = cursor.next().catch((error: unknown) => error);
	await buffered.ready;
	const closing = cursor.return?.().catch((error: unknown) => error);
	deliver.release();
	try {
		expect(await Promise.race([pending, setImmediate('still closing')])).toBe(
			'still closing',
		);
	} finally {
		close.release();
		await closing;
	}
	const failure = await closing;
	expect(failure).toHaveProperty('message', 'not authorized');
	expect(await pending).toBe(failure);
	expect(database.isTransaction).toBe(false);
	expect(await query.all()).toStrictEqual([{ id: 1, name: 'Ada' }]);
});

test.each(['return', 'throw'] as const)(
	'rolls back with the abort reason when an earlier abort listener calls %s',
	async (action) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		const controller = new AbortController();
		const reason = new Error('Cancel during SQLite step');
		const thrown = new Error('Explicit iterator throw');
		database.function('cancel_during_step', () => {
			controller.abort(reason);
			return 'Ada';
		});
		database.exec(
			'CREATE VIEW employees AS SELECT 1 AS id, cancel_during_step() AS name',
		);
		const transactions: (string | null)[] = [];
		database.setAuthorizer((operation, command) => {
			if (operation === constants.SQLITE_TRANSACTION) {
				transactions.push(command);
				if (command === 'COMMIT') return constants.SQLITE_DENY;
			}
			return constants.SQLITE_OK;
		});
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const cursor = orm.select('employees').columns(['id', 'name']).stream({
			chunkSize: 1,
			readOnly: false,
			signal: controller.signal,
		});
		let closing: Promise<unknown> | undefined;
		controller.signal.addEventListener('abort', () => {
			closing = (
				action === 'return' ? cursor.return?.() : cursor.throw?.(thrown)
			)?.catch((error: unknown) => error);
		});
		await expect(cursor.next()).rejects.toBe(reason);
		if (action === 'return')
			expect(await closing).toStrictEqual({ done: true, value: undefined });
		else expect(await closing).toBe(thrown);
		expect(transactions).toStrictEqual(['BEGIN', 'ROLLBACK']);
		expect(database.isTransaction).toBe(false);
	},
);

test('preserves cancellation during the table check and rolls back a locking stream', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	createTable(database);
	database.exec("INSERT INTO employees VALUES (1, 'Ada')");
	const controller = new AbortController();
	const reason = new Error('Cancel during SQLite lock check');
	const transactions: (string | null)[] = [];
	database.setAuthorizer((operation, name) => {
		if (operation === constants.SQLITE_TRANSACTION) transactions.push(name);
		if (operation === constants.SQLITE_DELETE && name === 'employees') {
			controller.abort(reason);
			return constants.SQLITE_DENY;
		}
		return constants.SQLITE_OK;
	});
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	const query = orm.select('employees');
	await expect(
		query.forUpdate().stream({ signal: controller.signal }).next(),
	).rejects.toBe(reason);
	expect(transactions).toStrictEqual(['BEGIN', 'ROLLBACK']);
	expect(database.isTransaction).toBe(false);
	expect(await query.all()).toStrictEqual([{ id: 1, name: 'Ada' }]);
});

test.each(['opening', 'paused'] as const)(
	'invalidates a %s borrowed stream handle when native finalization fails',
	async (phase) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		createTable(database);
		database.exec("INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea')");
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const query = orm.select('employees').orderBy('id');
		const sql = query.dump().sql;
		const nativePrepare = database.prepare.bind(database);
		const closeError = new Error('Native close failed');
		const openError = new Error('Could not open cursor');
		const controller = new AbortController();
		const cancelled = new Error('Cancel read');
		vi.spyOn(database, 'prepare').mockImplementation((text) => {
			const statement = nativePrepare(text);
			if (text === sql) {
				assertNativeStreamClose(statement);
				vi.spyOn(statement, 'close').mockImplementation(() => {
					throw closeError;
				});
				if (phase === 'opening')
					vi.spyOn(statement, 'iterate').mockImplementation(() => {
						controller.abort(cancelled);
						throw openError;
					});
			}
			return statement;
		});
		const stream = query.stream({ chunkSize: 1, signal: controller.signal });
		if (phase === 'paused') {
			await stream.next();
			controller.abort(cancelled);
			const cleanup = await stream.return?.().catch((error: unknown) => error);
			expect(cleanup).toMatchObject({ errors: [cancelled, closeError] });
			await expect(query.all()).rejects.toBe(cleanup);
		} else {
			await expect(stream.next()).rejects.toMatchObject({
				errors: [
					cancelled,
					expect.objectContaining({ errors: [openError, closeError] }),
				],
			});
			await expect(query.all()).rejects.toMatchObject({
				errors: [openError, closeError],
			});
		}
	},
);

test('a concurrent return can close a borrowed cursor before a pending step fails', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	database.exec("INSERT INTO employees VALUES (1, 'Ada')");
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
	const query = orm.select('employees');
	const sql = query.dump().sql;
	const cursor = query.stream();
	const nativePrepare = database.prepare.bind(database);
	let closing: ReturnType<NonNullable<typeof cursor.return>> | undefined;
	vi.spyOn(database, 'prepare').mockImplementation((text) => {
		const statement = nativePrepare(text);
		if (text === sql) {
			const iterate = statement.iterate.bind(statement);
			vi.spyOn(statement, 'iterate').mockImplementation((...parameters) => {
				const rows = iterate(...parameters);
				vi.spyOn(rows, 'next').mockImplementation(() => {
					closing = cursor.return?.();
					throw new Error('Pending SQLite step failed');
				});
				return rows;
			});
		}
		return statement;
	});
	expect(await cursor.next()).toStrictEqual({ done: true, value: undefined });
	expect(await closing).toStrictEqual({ done: true, value: undefined });
	expect(await query.all()).toStrictEqual([{ id: 1, name: 'Ada' }]);
});

test.each(['close', 'worker exit'] as const)(
	'drains a connection during a paused stream after %s',
	async (outcome) => {
		const fixture = await connectionFixture('worker', (database) => {
			createTable(database);
			database.exec("INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea')");
		});
		const { owned } = fixture;
		if (!owned) throw new Error('Expected an owned adapter.');
		const orm = createOrm({ schema: employees, adapter: owned });
		const nativeSend = Worker.prototype.postMessage;
		const observed: { worker?: Worker } = {};
		const transport = vi
			.spyOn(Worker.prototype, 'postMessage')
			.mockImplementation(function (this: Worker, ...args) {
				observed.worker = this;
				return nativeSend.apply(this, args);
			});
		try {
			const stream = orm
				.select('employees')
				.orderBy('id')
				.stream({ chunkSize: 1 });
			expect(await stream.next()).toStrictEqual({
				done: false,
				value: { id: 1, name: 'Ada' },
			});
			if (!observed.worker)
				throw new Error('Expected a worker holding a stream.');
			if (outcome === 'worker exit') await observed.worker.terminate();
			const timedOut = Symbol('worker stream close timed out');
			const failure = await Promise.race([
				owned.close().catch((error: unknown) => error),
				setTimeout(1000, timedOut),
			]);
			expect(failure).not.toBe(timedOut);
			if (outcome === 'worker exit') {
				expect(failure).toMatchObject({
					message: expect.stringContaining('SQLite worker failed'),
				});
				await expect(stream.next()).rejects.toBe(failure);
			} else {
				expect(failure).toBeUndefined();
				await expect(stream.next()).rejects.toThrow(
					'This SQLite adapter is closing or closed',
				);
			}
		} finally {
			transport.mockRestore();
			await fixture.dispose().catch(() => undefined);
		}
	},
);

test('keeps the cancellation reason if the worker exits before acknowledging close', async () => {
	const fixture = await connectionFixture('worker', (database) => {
		createTable(database);
		database.exec("INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea')");
	});
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const send = Worker.prototype.postMessage;
	const transport = vi
		.spyOn(Worker.prototype, 'postMessage')
		.mockImplementation(function (this: Worker, message, ...args) {
			if (message.command === 'closeReadStream') {
				void this.terminate();
				return;
			}
			return send.call(this, message, ...args);
		});
	try {
		const controller = new AbortController();
		const reason = new Error('Cancel read before worker exit');
		const stream = orm
			.select('employees')
			.orderBy('id')
			.stream({ chunkSize: 1, signal: controller.signal });
		expect(await stream.next()).toStrictEqual({
			done: false,
			value: { id: 1, name: 'Ada' },
		});
		controller.abort(reason);
		await expect(stream.next()).rejects.toMatchObject({
			errors: [
				reason,
				expect.objectContaining({
					message: expect.stringContaining('SQLite worker failed'),
				}),
			],
		});
	} finally {
		transport.mockRestore();
		await fixture.dispose().catch(() => undefined);
	}
});

test.each(['direct', 'worker'] as const)(
	'delivers the earlier row of a %s block before a typed conversion fails',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE employees(id INTEGER PRIMARY KEY, amount INTEGER);
			INSERT INTO employees VALUES (1, 7), (2, 9007199254740993);
		`),
		);
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				amount: { type: 'bigint', js: 'number' },
			},
		});
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		try {
			await orm.transaction(async (tx) => {
				const query = tx.select('employees').orderBy('id');
				const iterator = query.stream();
				expect(await iterator.next()).toStrictEqual({
					done: false,
					value: { id: 1, amount: 7 },
				});
				await expect(iterator.next()).rejects.toThrow(
					'outside Number.MAX_SAFE_INTEGER',
				);
				expect(await query.where(eq('id', 1)).all()).toStrictEqual([
					{ id: 1, amount: 7 },
				]);
			});
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'registers all decimal aggregate functions on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) => {
			database.exec(`CREATE TABLE prices (amount decimal_text(5,2));
				INSERT INTO prices VALUES ('2.00'), ('10.00'), (NULL)`);
		});
		onTestFinished(() => fixture.dispose());
		const orm = createOrm({
			schema: schema({
				prices: {
					amount: { type: 'decimal', dbType: 'numeric(5,2)', nullable: true },
				},
			}),
			adapter: fixture.adapter,
		});
		const read = orm
			.select('prices')
			.columns([
				sum('amount').as('total'),
				avg('amount').as('mean'),
				min('amount').as('low'),
				max('amount').as('high'),
			]);
		expect(await read.all()).toStrictEqual([
			{
				total: '12.00',
				mean: '6.0000000000000000',
				low: '2.00',
				high: '10.00',
			},
		]);
	},
);

test.each(['direct', 'worker'] as const)(
	'uses typed JSONB equality and construction on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) => {
			database.exec(`CREATE TABLE documents (id INTEGER, document jsonb_text);
				INSERT INTO documents VALUES (1, '[1,2]'), (2, '[2,1]');`);
		});
		onTestFinished(() => fixture.dispose());
		const orm = createOrm({
			schema: schema({ documents: { id: 'integer', document: 'jsonb' } }),
			adapter: fixture.adapter,
		});
		const document = exprRef('document');
		const read = orm
			.select('documents')
			.columns([
				'id',
				fn(
					'jsonb_build_object',
					literal('document'),
					document,
					literal('matched'),
					literal(true),
				).as('result'),
			])
			.where(document.eq(cast(param('[2.0,1.00]'), 'jsonb')));
		expect(await read.all()).toStrictEqual([
			{ id: 2, result: { document: [2, 1], matched: true } },
		]);
	},
);

test.each(['direct', 'worker'] as const)(
	'checks int32 intermediates on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) => {
			database.exec(`CREATE TABLE employees (id INTEGER, units INTEGER);
				INSERT INTO employees VALUES (1, 2147483647), (2, NULL), (3, 5);`);
		});
		onTestFinished(() => fixture.dispose());
		const orm = createOrm({
			schema: schema({
				employees: {
					id: 'integer',
					units: { type: 'integer', nullable: true },
				},
			}),
			adapter: fixture.adapter,
		});
		const signatures = await orm
			.sql<{ narg: bigint; flags: bigint }>(
				'SELECT narg, flags FROM pragma_function_list WHERE name = ?',
				['dbsp_int32_result'],
			)
			.all();
		expect(
			signatures.map(({ narg, flags }) => [narg, flags & 0x800n]),
		).toStrictEqual([[1n, 0x800n]]);
		const result = op('-', op('+', exprRef('units'), 1), 1).as('same');
		const read = orm.select('employees').columns([result]);
		await expect(read.where(eq('id', 1)).all()).rejects.toThrow(
			/^integer out of range$/,
		);
		expect(await read.where(gt('id', 1)).orderBy('id').all()).toStrictEqual([
			{ same: null },
			{ same: 5 },
		]);
	},
);

test.each(['direct', 'worker'] as const)(
	'runs raw SQL and plans through the %s connection queue',
	async (mode) => {
		const fixture = await connectionFixture(mode, createTable);
		const orm = createOrm({ schema: employees, adapter: fixture.adapter });
		const transport =
			mode === 'worker' ? vi.spyOn(Worker.prototype, 'postMessage') : undefined;
		try {
			for (const sql of ['BEGIN IMMEDIATE', 'SAVEPOINT manual']) {
				await expect(orm.sql(sql).execute()).rejects.toThrow(
					'SQLite rolled back the transaction opened by raw SQL. Use transaction()',
				);
				expect(await orm.select('employees').all()).toStrictEqual([]);
			}
			await expect(
				orm.transaction(async (tx) => {
					await tx
						.sql('INSERT INTO employees VALUES (?, ?)', [1n, 'Ada'])
						.execute();
					await tx.sql('COMMIT').execute();
				}),
			).rejects.toThrow('The raw statement ended this SQLite transaction');
			transport?.mockClear();
			const sql =
				'SELECT id, name, ? AS blob, 9007199254740993 AS large, 1.25 AS decimal, NULL AS absent FROM employees';
			expect(await orm.sql(sql, [Uint8Array.of(0, 1, 255)]).all()).toEqual([
				{
					id: 1n,
					name: 'Ada',
					blob: Uint8Array.of(0, 1, 255),
					large: 9007199254740993n,
					decimal: 1.25,
					absent: null,
				},
			]);
			if (transport) {
				expect(transport).toHaveBeenCalledTimes(1);
				expect(transport.mock.calls[0]?.[0]).toMatchObject({
					command: 'statement',
					args: [false, { kind: 'raw', sql }],
				});
				transport.mockClear();
			}
			const query = orm.select('employees').where(eq('id', 1));
			const detail =
				'SEARCH main.employees USING INTEGER PRIMARY KEY (rowid=?)';
			expect(await query.explain()).toBe(detail);
			expect(await query.explain({ format: 'json' })).toEqual([
				{ id: 2, parent: 0, notused: 33, detail },
			]);
			if (transport) {
				expect(transport).toHaveBeenCalledTimes(2);
				for (const [message] of transport.mock.calls) {
					expect(message).toMatchObject({
						command: 'statement',
						args: [false, { kind: 'plan', parameters: { $1: 1n } }],
					});
				}
				transport.mockClear();
			}
			expect(await query.all()).toStrictEqual([{ id: 1, name: 'Ada' }]);
			if (transport) {
				expect(transport).toHaveBeenCalledTimes(1);
				expect(transport.mock.calls[0]?.[0]).toMatchObject({
					command: 'statement',
					args: [false, { kind: 'compiled' }],
				});
				transport.mockClear();
			}
			const update = orm
				.update('employees')
				.set({ name: 'Bea' })
				.where(eq('id', 1));
			expect(await update.affectedRows()).toBe(1);
			if (transport) {
				expect(transport).toHaveBeenCalledTimes(1);
				expect(transport.mock.calls[0]?.[0]).toMatchObject({
					command: 'statement',
					args: [false, { kind: 'compiled', rows: false, savepoint: true }],
				});
				transport.mockClear();
			}
			expect(
				await orm
					.insert('employees')
					.values({ id: 2, name: 'Cid' })
					.affectedRows(),
			).toBe(1);
			if (transport) {
				expect(transport).toHaveBeenCalledTimes(1);
				expect(transport.mock.calls[0]?.[0]).toMatchObject({
					command: 'statement',
					args: [false, { kind: 'compiled', rows: false }],
				});
				expect(transport.mock.calls[0]?.[0].args[1]).not.toHaveProperty(
					'savepoint',
				);
			}
		} finally {
			transport?.mockRestore();
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'orders root transactions and standalone statements on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, createTable);
		const { database, adapter, owned } = fixture;
		const release = latch();
		const prepare =
			mode === 'direct' ? vi.spyOn(database, 'prepare') : undefined;
		const nativeRequests =
			mode === 'worker' ? vi.spyOn(Worker.prototype, 'postMessage') : undefined;
		try {
			const orm = createOrm({
				schema: employees,
				adapter,
			});
			const other = createOrm({
				schema: employees,
				adapter: owned ?? createSqliteAdapter(database),
			});
			const entered = latch();
			const events: string[] = [];
			const first = orm.transaction(async (tx) => {
				await tx
					.insert('employees')
					.values({ id: 1, name: 'Rolled back' })
					.execute();
				events.push('first');
				entered.release();
				await release.ready;
				throw new Error('Cancel first');
			});
			await Promise.race([entered.ready, first]);
			const second = other.transaction(async (tx) => {
				events.push('second');
				await tx
					.insert('employees')
					.values({ id: 2, name: 'Committed' })
					.execute();
			});
			const read = orm.select('employees');
			const standalone = read.all().then((rows) => {
				events.push('standalone');
				return rows;
			});
			const raw = orm
				.sql('SELECT id FROM employees')
				.all()
				.then((rows) => {
					events.push('raw');
					return rows;
				});
			const plan = read.explain().then((description) => {
				events.push('plan');
				return description;
			});
			const settingSql = 'PRAGMA query_only=ON';
			const settingSubmitted = () =>
				prepare
					? prepare.mock.calls.some(([sql]) => sql === settingSql)
					: nativeRequests?.mock.calls.some(
							([message]) =>
								message.command === 'statement' &&
								message.args[1].sql === settingSql,
						);
			const setting = orm.sql(settingSql).execute();
			let analysisRefusal: unknown;
			const analysis = read
				.explain({ analyze: true })
				.catch((error: unknown) => {
					analysisRefusal = error;
				});
			await setImmediate();
			const beforeRelease = [...events];
			const beforeReleaseRefusal = analysisRefusal;
			const settingBeforeRelease = settingSubmitted();
			release.release();
			await expect(first).rejects.toThrow('Cancel first');
			await second;
			await analysis;
			expect(await standalone).toStrictEqual([{ id: 2, name: 'Committed' }]);
			expect(await raw).toEqual([{ id: 2n }]);
			await expect(plan).resolves.toEqual(expect.stringMatching(/\S/));
			await setting;
			expect(settingBeforeRelease).toBe(false);
			expect(settingSubmitted()).toBe(true);
			expect(beforeRelease).toStrictEqual(['first']);
			expect(beforeReleaseRefusal).toMatchObject({
				message: expect.stringContaining('Omit analyze: true'),
			});
			expect(events).toStrictEqual([
				'first',
				'second',
				'standalone',
				'raw',
				'plan',
			]);
			expect(database.prepare('SELECT id, name FROM employees').all()).toEqual([
				{ id: 2, name: 'Committed' },
			]);
		} finally {
			prepare?.mockRestore();
			nativeRequests?.mockRestore();
			release.release();
			await fixture.dispose();
		}
	},
);

test('uses the caller’s foreign-key setting and restores the original read-only flag', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY REFERENCES parent)',
	);
	const orm = createOrm({
		schema: schema({ child: { id: { type: 'integer', primaryKey: true } } }),
		adapter: createSqliteAdapter(database),
	});
	await orm.sql('PRAGMA foreign_keys=OFF').execute();
	await orm.insert('child').values({ id: 1 }).execute();
	await orm.sql('PRAGMA foreign_keys=ON').execute();
	await expect(orm.insert('child').values({ id: 2 }).execute()).rejects.toThrow(
		'FOREIGN KEY constraint failed',
	);
	expect(await orm.select('child').all()).toStrictEqual([{ id: 1 }]);
	await orm.sql('PRAGMA query_only=ON').execute();
	await orm.transaction(
		async (tx) => {
			await tx.sql('PRAGMA query_only=OFF').execute();
			expect(await tx.sql('PRAGMA query_only').all()).toEqual([
				{ query_only: 0n },
			]);
		},
		{ readOnly: true },
	);
	expect(await orm.sql('PRAGMA query_only').all()).toEqual([
		{ query_only: 1n },
	]);
});

test.each(['direct', 'worker'] as const)(
	'returns the affected rows of each queued write on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, createTable);
		try {
			const orm = createOrm({ schema: employees, adapter: fixture.adapter });
			const projected = orm
				.insert('employees')
				.values([
					{ id: 1, name: 'A' },
					{ id: 2, name: 'B' },
				])
				.returning(['id']);
			const plain = orm.insert('employees').values({ id: 3, name: 'C' });
			await expect(
				Promise.all([projected.affectedRows(), plain.affectedRows()]),
			).resolves.toStrictEqual([2, 1]);
			await expect(
				orm.select('employees').orderBy('id').all(),
			).resolves.toStrictEqual([
				{ id: 1, name: 'A' },
				{ id: 2, name: 'B' },
				{ id: 3, name: 'C' },
			]);
			const purged = orm.delete('employees').where(eq('name', 'missing'));
			await expect(purged.affectedRows()).resolves.toBe(0);
			const updated = orm.updateAll('employees').set({ name: 'B' });
			await expect(updated.affectedRows()).resolves.toBe(3);
			await expect(
				orm.select('employees').orderBy('id').all(),
			).resolves.toStrictEqual([
				{ id: 1, name: 'B' },
				{ id: 2, name: 'B' },
				{ id: 3, name: 'B' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test('consumes the native transaction receipt without reading the handle again', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	let transactionReads = 0;
	const observed = new Proxy(database, {
		get(target, property) {
			if (property === 'isTransaction') transactionReads++;
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(observed),
	});
	const execute = statementExecutor.executeSqliteStatement;
	let readsAtReceipt = 0;
	const executor = vi
		.spyOn(statementExecutor, 'executeSqliteStatement')
		.mockImplementation((handle, request) => {
			const receipt = execute(handle, request);
			readsAtReceipt = transactionReads;
			return receipt;
		});
	try {
		await orm.transaction(async (tx) => {
			transactionReads = 0;
			expect(await tx.sql('SELECT 1 AS value').all()).toEqual([{ value: 1n }]);
			expect(readsAtReceipt).toBe(2);
			expect(transactionReads).toBe(readsAtReceipt);
		});
	} finally {
		executor.mockRestore();
	}
});

test('serializes sibling savepoints, retaining parent work when one child rolls back', async () => {
	const database = openSqliteDatabase();
	const release = latch();
	try {
		createTable(database);
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const childStarted = latch();
		const events: string[] = [];
		await orm.transaction(async (tx) => {
			const parentWrite = tx
				.insert('employees')
				.values({ id: 1, name: 'Parent' })
				.execute();
			const first = tx.transaction(async (child) => {
				expect(await child.select('employees').all()).toStrictEqual([
					{ id: 1, name: 'Parent' },
				]);
				await child
					.insert('employees')
					.values({ id: 2, name: 'Child rollback' })
					.execute();
				events.push('first');
				childStarted.release();
				await release.ready;
				throw new Error('Cancel child');
			});
			await Promise.race([childStarted.ready, first]);
			const second = tx.transaction(async (child) => {
				events.push('second');
				expect(
					await child.select('employees').orderBy('id').all(),
				).toStrictEqual([{ id: 1, name: 'Parent' }]);
				await child
					.insert('employees')
					.values({ id: 3, name: 'Child commit' })
					.execute();
			});
			const parentAfter = tx
				.insert('employees')
				.values({ id: 4, name: 'Parent after' })
				.execute();
			await setImmediate();
			const beforeRelease = [...events];
			release.release();
			await expect(first).rejects.toThrow('Cancel child');
			await Promise.all([parentWrite, second, parentAfter]);
			expect(beforeRelease).toStrictEqual(['first']);
		});
		expect(events).toStrictEqual(['first', 'second']);
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, name: 'Parent' },
			{ id: 3, name: 'Child commit' },
			{ id: 4, name: 'Parent after' },
		]);
	} finally {
		release.release();
		database.close();
	}
});

test.each(['direct', 'worker'] as const)(
	'invalidates queued savepoints after a native rollback on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(
				'CREATE TABLE employees (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK, name TEXT)',
			),
		);
		try {
			const orm = createOrm({
				schema: employees,
				adapter: fixture.adapter,
			});
			const exec =
				mode === 'direct' ? vi.spyOn(fixture.database, 'exec') : undefined;
			let enteredSibling = false;
			await expect(
				orm.transaction(async (tx) => {
					await tx
						.insert('employees')
						.values({ id: 1, name: 'Parent' })
						.execute();
					const first = tx.transaction(async (child) => {
						await expect(
							child
								.insert('employees')
								.values({ id: 1, name: 'Conflict' })
								.execute(),
						).rejects.toThrow('UNIQUE constraint failed');
						expect(child.inTransaction).toBe(false);
					});
					const pending = tx.transaction(async (child) => {
						enteredSibling = true;
						await child
							.insert('employees')
							.values({ id: 2, name: 'Must not run' })
							.execute();
					});
					const results = await Promise.allSettled([first, pending]);
					expect(results.map((result) => result.status)).toStrictEqual([
						'rejected',
						'rejected',
					]);
				}),
			).rejects.toThrow('SQLite ended this transaction');
			expect(enteredSibling).toBe(false);
			if (exec)
				expect(
					exec.mock.calls.filter(([sql]) => sql.startsWith('SAVEPOINT')),
				).toHaveLength(1);
			expect(await orm.select('employees').all()).toStrictEqual([]);
			await orm.transaction(async (tx) => {
				await tx
					.insert('employees')
					.values({ id: 3, name: 'New transaction' })
					.execute();
			});
			expect(await orm.select('employees').all()).toStrictEqual([
				{ id: 3, name: 'New transaction' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'keeps a %s connection for a pinned callback, whose statements commit by themselves',
	async (mode) => {
		const fixture = await connectionFixture(mode, createTable);
		const orm = createOrm({ schema: employees, adapter: fixture.adapter });
		const add = (on: typeof orm, id: number) =>
			on
				.insert('employees')
				.values({ id, name: `n${id}` })
				.execute();
		const ids = async (on: typeof orm) =>
			(await on.select('employees').orderBy('id').all()).map(({ id }) => id);
		const entered = latch();
		const proceed = latch();
		try {
			const order: string[] = [];
			const pinnedWork = orm.withPinnedConnection(async (pinned) => {
				expect(pinned.inTransaction).toBe(false);
				entered.release();
				await proceed.ready;
				await add(pinned, 1);
				await expect(orm.select('employees').all()).rejects.toThrow(
					'Use the ORM that the SQLite withPinnedConnection() gives its callback for this connection.',
				);
				if (fixture.owned)
					await expect(fixture.owned.close()).rejects.toThrow(
						'Use the ORM that the SQLite withPinnedConnection() gives its callback',
					);
				await expect(
					pinned.transaction(async (tx) => {
						expect(tx.inTransaction).toBe(true);
						await add(tx, 2);
						await expect(pinned.select('employees').all()).rejects.toThrow(
							'Use the current SQLite transaction callback’s tx.',
						);
						throw new Error('undo');
					}),
				).rejects.toThrow('undo');
				await pinned.withPinnedConnection((inner) => add(inner, 3));
				await pinned.transaction(async (tx) => {
					await add(tx, 4);
					await tx.withPinnedConnection(async (inner) => {
						expect(inner.inTransaction).toBe(true);
						await add(inner, 5);
					});
				});
				// What outlives a transaction still runs in the callback, and would wait for it.
				const ended = latch();
				let late: Promise<unknown> | undefined;
				await pinned.transaction(async () => {
					late = ended.ready.then(() => orm.select('employees').all());
				});
				ended.release();
				await expect(late).rejects.toThrow(
					'Use the SQLite transaction callback’s tx for this connection.',
				);
				const streamed: number[] = [];
				for await (const { id } of pinned
					.select('employees')
					.orderBy('id')
					.stream())
					streamed.push(id);
				expect(streamed).toStrictEqual([1, 3, 4, 5]);
				order.push('pinned');
				return 'done';
			});
			await Promise.race([entered.ready, pinnedWork]);
			// What comes from elsewhere waits for the end of the callback.
			const outside = ids(orm).then((found) => {
				order.push('outside');
				return found;
			});
			await setImmediate();
			proceed.release();
			expect(await pinnedWork).toBe('done');
			expect(await outside).toStrictEqual([1, 3, 4, 5]);
			expect(order).toStrictEqual(['pinned', 'outside']);

			// An error keeps what each statement did, and gives the connection back.
			const failure = new Error('stop');
			let kept: typeof orm | undefined;
			await expect(
				orm.withPinnedConnection(async (pinned) => {
					kept = pinned;
					await add(pinned, 6);
					throw failure;
				}),
			).rejects.toBe(failure);
			expect(await ids(orm)).toStrictEqual([1, 3, 4, 5, 6]);
			await expect(kept?.select('employees').all()).rejects.toThrow(
				'This SQLite pinned connection has ended.',
			);

			const callback = vi.fn(async () => {});
			await expect(
				orm.withPinnedConnection(callback, {
					signal: new AbortController().signal,
				}),
			).rejects.toThrow('check the signal in the callback');
			expect(callback).not.toHaveBeenCalled();
			await expect(
				orm.transaction(async (tx) => {
					await tx.withPinnedConnection((inner) => add(inner, 8));
					throw failure;
				}),
			).rejects.toBe(failure);
			expect(await ids(orm)).toStrictEqual([1, 3, 4, 5, 6]);

			const cacheSize = (on: typeof orm) => on.sql('PRAGMA cache_size').all();
			let leaked: AsyncIterableIterator<{ id: number }> | undefined;
			await orm.withPinnedConnection(async (pinned) => {
				await pinned.sql('PRAGMA cache_size = -1234').execute();
				await expect(
					pinned.transaction((tx) => add(tx, 9), { readOnly: true }),
				).rejects.toThrow('attempt to write a readonly database');
				expect(
					await pinned.select('employees').where(eq('id', 6)).forUpdate().all(),
				).toStrictEqual([{ id: 6, name: 'n6' }]);
				const locked = [];
				for await (const row of pinned
					.select('employees')
					.where(eq('id', 1))
					.forUpdate()
					.stream())
					locked.push(row);
				expect(locked).toStrictEqual([{ id: 1, name: 'n1' }]);

				// Each of them takes the writer, which this setting refuses.
				await pinned.sql('PRAGMA query_only = ON').execute();
				const job = pinned.select('employees').where(eq('id', 1)).forUpdate();
				for (const taken of [job.all(), job.stream().next()])
					await expect(taken).rejects.toThrow(
						'Use a writable SQLite connection for forUpdate().',
					);
				await pinned.sql('PRAGMA query_only = OFF').execute();

				const { employees: table } = pinned.tables;
				const needsTransaction =
					'a pinned connection runs a transfer inside a transaction()';
				await expect(csvText(table.exportCsv())).rejects.toThrow(
					needsTransaction,
				);
				await expect(
					table.importCsv(csvFile('id,name\n7,x\n')),
				).rejects.toThrow(needsTransaction);
				await table.truncate();
				expect(
					await pinned.transaction((tx) =>
						tx.tables.employees.importCsv(csvFile('id,name\n7,x\n')),
					),
				).toBe(1);
				expect(
					await pinned.transaction((tx) =>
						csvText(tx.tables.employees.exportCsv()),
					),
				).toBe('id,name\n7,x\n');

				leaked = pinned.select('employees').stream();
				expect((await leaked.next()).value).toStrictEqual({ id: 7, name: 'x' });
			});
			await expect(leaked?.next()).rejects.toThrow(
				'This SQLite pinned connection has ended.',
			);
			expect(await ids(orm)).toStrictEqual([7]);
			// A setting of the connection stays.
			expect(await cacheSize(orm)).toEqual([{ cache_size: -1234n }]);
		} finally {
			proceed.release();
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'never commits on a %s connection what a callback did not await without saying so',
	async (mode) => {
		const fixture = await connectionFixture(mode, createTable);
		const orm = createOrm({ schema: employees, adapter: fixture.adapter });
		const add = (on: typeof orm, id: number) =>
			on
				.insert('employees')
				.values({ id, name: `n${id}` })
				.execute();
		const ids = async (on: typeof orm) =>
			(await on.select('employees').orderBy('id').all()).map(({ id }) => id);
		const inPinned =
			'Await the transactions of a SQLite pinned connection before returning from its callback.';
		const inTransaction =
			'Await SQLite transaction work before returning from its callback.';
		const committed = ' What it did not await can have been committed.';
		const failure = new Error('stop');
		const proceed = latch();
		/** A transaction that has written its row, and waits. */
		const running = async (on: typeof orm, id: number) => {
			const written = latch();
			const work = on
				.transaction(async (tx) => {
					await add(tx, id);
					written.release();
					await proceed.ready;
				})
				.catch((error: unknown) => error);
			await written.ready;
			void setImmediate().then(proceed.release);
			return { work };
		};
		try {
			const behind = vi.fn(async () => {});
			let work: Promise<unknown> | undefined;
			for (const [callback, message] of [
				[
					async (pinned) => {
						// The callback ends while SQLite opens the transaction.
						void pinned.transaction(behind);
					},
					inPinned,
				],
				[
					async (pinned) => {
						void pinned.withPinnedConnection(behind);
					},
					inPinned,
				],
				// It runs, so it is undone.
				[
					async (pinned) => {
						({ work } = await running(pinned, 3));
						// It waits behind the first one, so it does not start.
						void pinned.transaction(behind);
					},
					inPinned,
				],
				// It has committed, so the caller learns it.
				[
					async (pinned) => {
						// A pinned callback that has begun goes on.
						const begun = latch();
						void pinned.withPinnedConnection(async (inner) => {
							begun.release();
							await setImmediate();
							await add(inner, 2);
						});
						await begun.ready;
					},
					inPinned + committed,
				],
				[
					async (pinned) => {
						void pinned.transaction((tx) => add(tx, 4));
						expect(await ids(pinned)).toStrictEqual([2, 4]);
					},
					inPinned + committed,
				],
				[
					async (pinned) => {
						void pinned.transaction((tx) => add(tx, 5));
						await ids(pinned);
						throw failure;
					},
					`The callback of a SQLite pinned connection failed.${committed}`,
				],
			] as readonly (readonly [(on: typeof orm) => Promise<void>, string])[]) {
				const error = await orm
					.withPinnedConnection(callback)
					.catch((reason: unknown) => reason);
				expect(error).toHaveProperty('message', message);
				expect((error as Error).cause).toBe(
					message.startsWith('The callback') ? failure : undefined,
				);
			}
			expect(behind).not.toHaveBeenCalled();
			expect(await work).toHaveProperty(
				'message',
				'This SQLite pinned connection has ended.',
			);
			expect(await ids(orm)).toStrictEqual([2, 4, 5]);
			await expect(
				orm.withPinnedConnection(async (pinned) => {
					void pinned.transaction((tx) => add(tx, 6));
					throw failure;
				}),
			).rejects.toBe(failure);

			// The error of the work that failed is the cause.
			await expect(
				orm.withPinnedConnection(async (pinned) => {
					void pinned.transaction(async () => {
						throw failure;
					});
					await ids(pinned);
				}),
			).rejects.toMatchObject({ message: inPinned, cause: failure });
			for (const around of ['transaction', 'withPinnedConnection'] as const)
				for (const start of ['transaction', 'withPinnedConnection'] as const) {
					const entered = latch();
					await expect(
						orm[around](async (on) => {
							void on[start](async () => {
								entered.release();
								await setTimeout(5);
								throw failure;
							});
							// The work fails after this callback has returned.
							await entered.ready;
						}),
						`${start} in ${around}`,
					).rejects.toMatchObject({ cause: failure });
				}

			// Inside a transaction, every statement of the callback belongs to it.
			for (const forget of [
				(on: typeof orm) => add(on, 7),
				(on: typeof orm) => on.transaction((tx) => add(tx, 8)),
			])
				await expect(
					orm.transaction((tx) =>
						tx.withPinnedConnection(async (pinned) => {
							void forget(pinned);
						}),
					),
				).rejects.toThrow(inTransaction);
			await expect(
				orm.transaction(async (tx) => {
					void tx.withPinnedConnection((pinned) => add(pinned, 7));
					expect(await ids(tx)).toStrictEqual([2, 4, 5, 7]);
				}),
			).rejects.toThrow(inTransaction);
			expect(await ids(orm)).toStrictEqual([2, 4, 5]);

			// Outside one, a statement commits by itself before the connection goes back.
			await orm.withPinnedConnection(async (pinned) => {
				void add(pinned, 9);
			});
			expect(await ids(orm)).toStrictEqual([2, 4, 5, 9]);

			// A handler counts as waiting, once the transaction has ended.
			await orm.withPinnedConnection(async (pinned) => {
				void pinned.transaction((tx) => add(tx, 10)).catch(() => {});
				expect(await ids(pinned)).toStrictEqual([2, 4, 5, 9, 10]);
			});

			// What the connection refuses is not left behind.
			expect(
				await orm.withPinnedConnection(async (pinned) => {
					const reader = pinned.select('employees').stream({ chunkSize: 1 });
					await reader.next();
					for (const refused of [
						pinned.withPinnedConnection(behind),
						pinned.transaction(behind),
					])
						await expect(refused).rejects.toThrow(
							'Finish or close the active SQLite stream',
						);
					await reader.return?.();
					return 'kept';
				}),
			).toBe('kept');
			expect(behind).not.toHaveBeenCalled();
		} finally {
			proceed.release();
			await fixture.dispose();
		}
	},
);

test('puts a connection that stays read-only after a raw stream out of use', async () => {
	for (const [sql, causes] of [
		['SELECT 1 AS n', ['SQLite connection settings could not be restored.']],
		['SELECT absent', ['no such column: absent', 'not authorized']],
	] as const) {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		const adapter = createSqliteAdapter(database);
		database.setAuthorizer((action, name, value) =>
			action === constants.SQLITE_PRAGMA &&
			name === 'query_only' &&
			value === '0'
				? constants.SQLITE_DENY
				: constants.SQLITE_OK,
		);
		const read = async () => {
			for await (const _ of adapter.streamRaw(sql));
		};
		const failure = await read().catch((error: unknown) => error);
		expect(failure, sql).toBeInstanceOf(AggregateError);
		expect(
			(failure as AggregateError).errors.map(({ message }) => message),
		).toStrictEqual(causes);
		await expect(adapter.executeRaw('SELECT 1')).rejects.toBe(failure);
	}
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	const adapter = createSqliteAdapter(database);
	const reader = adapter.streamRaw('SELECT 1 AS n');
	await reader.next();
	const close = vi
		.spyOn(
			StatementSync.prototype as StatementSync & { close(): void },
			'close',
		)
		.mockImplementationOnce(() => {
			throw new Error('not closed');
		});
	onTestFinished(() => close.mockRestore());
	await expect(reader.return?.()).rejects.toThrow('cleanup failed');
	// The setting goes back all the same.
	expect(database.prepare('PRAGMA query_only').get()).toEqual({
		query_only: 0,
	});
});

test('closes an owned connection after the pinned callback that holds it', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const orm = createOrm({ schema: employees, adapter: fixture.adapter });
	const entered = latch();
	const proceed = latch();
	const closing = 'This SQLite adapter is closing or closed.';
	try {
		const held = orm.withPinnedConnection(async (pinned) => {
			await pinned.insert('employees').values({ id: 1, name: 'Ada' }).execute();
			const reader = pinned.select('employees').stream();
			await reader.next();
			entered.release();
			await proceed.ready;
			// The open reader stops, and no other one opens.
			await expect(reader.next()).rejects.toThrow(closing);
			await expect(pinned.select('employees').stream().next()).rejects.toThrow(
				closing,
			);
			return pinned.select('employees').all();
		});
		await Promise.race([entered.ready, held]);
		const closed = vi.fn();
		const close = fixture.owned?.close().then(closed);
		await setTimeout(20);
		expect(closed).not.toHaveBeenCalled();
		proceed.release();
		expect(await held).toStrictEqual([{ id: 1, name: 'Ada' }]);
		await close;
		await expect(orm.withPinnedConnection(async () => {})).rejects.toThrow(
			closing,
		);
	} finally {
		proceed.release();
		await fixture.dispose();
	}
});

test.each(['direct', 'worker'] as const)(
	'streams the rows of a raw read on a %s connection as a raw read gives them',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, photo BLOB);
				INSERT INTO employees VALUES (1, 'Ada', x'01'), (2, NULL, NULL), (9007199254740993, 'Cid', x'')`),
		);
		const { adapter } = fixture;
		const read =
			'SELECT id, name, photo, id / 2.0 AS half FROM employees WHERE id > ? ORDER BY id';
		const collect = async (
			...call: Parameters<typeof adapter.streamRaw>
		): Promise<unknown[]> => {
			const rows = [];
			for await (const row of adapter.streamRaw(...call)) rows.push(row);
			return rows;
		};
		try {
			const expected = [
				{ id: 2n, name: null, photo: null, half: 1 },
				{
					id: 9007199254740993n,
					name: 'Cid',
					photo: new Uint8Array(),
					half: 4503599627370496,
				},
			];
			const queryOnly = () =>
				adapter.executeRaw('SELECT query_only FROM pragma_query_only');
			expect(await collect('SELECT query_only FROM pragma_query_only')).toEqual(
				[{ query_only: 1n }],
			);
			expect(await queryOnly()).toEqual([{ query_only: 0n }]);
			expect(await collect(read, [1], { chunkSize: 1 })).toEqual(expected);
			expect(await collect('SELECT ?2 AS a, ?1 AS b', [1, 2])).toEqual([
				{ a: 2, b: 1 },
			]);
			expect(await collect(read, [9007199254740993n])).toStrictEqual([]);
			expect(() => adapter.streamRaw(read, [1], { chunkSize: 0 })).toThrow(
				'SQLite stream chunkSize must be a positive safe integer.',
			);
			expect(await collect(read, [1])).toEqual(expected);
			// A reader that stops early gives the connection back.
			const cut = adapter.streamRaw(read, [0], { chunkSize: 1 });
			const { value: row } = await cut.next();
			expect(row).toEqual({
				id: 1n,
				name: 'Ada',
				photo: new Uint8Array([1]),
				half: 0.5,
			});
			expect(Object.getPrototypeOf(row)).toBeNull();
			await expect(adapter.executeRaw(read, [0])).rejects.toThrow(
				'Finish or close the active SQLite stream',
			);
			await cut.return?.();
			expect(await queryOnly()).toEqual([{ query_only: 0n }]);
			// The values are those of the call, not of the first read.
			const photo = new Uint8Array([7, 8]);
			const copied = adapter.streamRaw('VALUES (?)', [photo]);
			photo[0] = 0;
			expect((await copied.next()).value).toEqual({
				column1: new Uint8Array([7, 8]),
			});
			await copied.return?.();
			const seen = await adapter.withPinnedConnection?.(async (pinned) => {
				const rows = [];
				for await (const item of (pinned as typeof adapter).streamRaw(
					read,
					[2],
				))
					rows.push(item);
				return rows;
			});
			expect(seen).toEqual(expected.slice(1));
			// One row is read for each pull, or the second would fail the first.
			const lazy = adapter.streamRaw(
				`SELECT json_extract(column1, '$.n') AS n FROM (VALUES ('{"n":1}'), ('bad'))`,
				[],
				{ chunkSize: 1 },
			);
			expect((await lazy.next()).value).toEqual({ n: 1n });
			await expect(lazy.next()).rejects.toThrow('malformed JSON');
			expect(await queryOnly()).toEqual([{ query_only: 0n }]);
			expect(() =>
				adapter.streamRaw(read, [1], { statementTimeoutMs: 5 }),
			).toThrow('SQLite stream() cannot enforce statementTimeoutMs.');
			const isolated = adapter.streamRaw('SELECT 1 AS n', [], {
				isolationLevel: 'serializable',
			});
			expect((await isolated.next()).value).toEqual({ n: 1n });
			if (mode === 'direct') expect(fixture.database.isTransaction).toBe(true);
			await isolated.return?.();
			if (mode === 'direct') expect(fixture.database.isTransaction).toBe(false);
			// The connection serves the next read, in the worker too.
			expect(await queryOnly()).toEqual([{ query_only: 0n }]);
			await adapter.executeRaw('PRAGMA query_only = ON');
			// An isolation level alone does not ask for the writer.
			const typed = createOrm({ schema: employees, adapter })
				.select('employees')
				.where(eq('id', 1))
				.stream({ isolationLevel: 'serializable' });
			expect((await typed.next()).value).toMatchObject({ id: 1, name: 'Ada' });
			await typed.return?.();
			expect(
				await collect('SELECT 1 AS n', [], { isolationLevel: 'serializable' }),
			).toEqual([{ n: 1n }]);
			expect(await collect('SELECT 1 AS n')).toEqual([{ n: 1n }]);
			expect(await queryOnly()).toEqual([{ query_only: 1n }]);
			await expect(collect('SELECT absent')).rejects.toThrow('absent');
			expect(await queryOnly()).toEqual([{ query_only: 1n }]);
			await adapter.executeRaw('PRAGMA query_only = OFF');
			expect(
				await collect(
					'/* note */ WITH one AS (SELECT 1 AS n) SELECT n FROM one',
				),
			).toEqual([{ n: 1n }]);
			await adapter.transaction(async (tx) => {
				await tx.executeRaw("UPDATE employees SET name = 'Bea' WHERE id = 2");
				const names = [];
				for await (const row of (tx as typeof adapter).streamRaw<{
					name: string;
				}>('SELECT name FROM employees ORDER BY id'))
					names.push(row.name);
				expect(names).toStrictEqual(['Ada', 'Bea', 'Cid']);
				await tx.executeRaw("UPDATE employees SET name = 'Eve' WHERE id = 2");
			});
			for (const [sql, message] of [
				[
					'DELETE FROM employees RETURNING id',
					'SQLite streamRaw() reads one SELECT, VALUES or WITH.',
				],
				[
					'PRAGMA cache_size = 5',
					'SQLite streamRaw() reads one SELECT, VALUES or WITH.',
				],
				[
					'SELECT 1; SELECT 2',
					'SQLite raw SQL accepts one statement at a time.',
				],
				[
					'WITH one AS (SELECT 1 AS n) DELETE FROM employees WHERE id IN (SELECT n FROM one) RETURNING id',
					'attempt to write a readonly database',
				],
				['SELECT absent FROM employees', 'no such column: absent'],
			] as const)
				await expect(collect(sql), sql).rejects.toThrow(message);
			// The connection still writes after each of them.
			await adapter.executeRaw(
				"UPDATE employees SET name = 'Dan' WHERE id = 1",
			);
			expect(
				await collect('SELECT id, name FROM employees ORDER BY id'),
			).toEqual([
				{ id: 1n, name: 'Dan' },
				{ id: 2n, name: 'Eve' },
				{ id: 9007199254740993n, name: 'Cid' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test('rejects native transactions from the owner and expired ORM submissions', async () => {
	const database = openSqliteDatabase();
	try {
		createTable(database);
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const other = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		database.exec('BEGIN');
		await expect(
			orm.insert('employees').values({ id: 1, name: 'Foreign' }).execute(),
		).rejects.toThrow('End the caller’s SQLite transaction');
		await expect(orm.transaction(async () => {})).rejects.toThrow(
			'End the caller’s SQLite transaction',
		);
		database.exec('ROLLBACK');
		const expired = await orm.transaction(async (tx) => {
			await expect(other.select('employees').all()).rejects.toThrow(
				'Use the SQLite transaction callback’s tx',
			);
			return tx;
		});
		await expect(expired.select('employees').all()).rejects.toThrow(
			'This SQLite transaction has ended',
		);
		expect(await orm.select('employees').all()).toStrictEqual([]);
	} finally {
		database.close();
	}
});

test('drains admitted child work and rolls back if the enclosing callback did not await it', async () => {
	const database = openSqliteDatabase();
	const releaseChild = latch();
	try {
		createTable(database);
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const childStarted = latch();
		const childRows = vi.fn();
		let childWork: Promise<unknown> | undefined;
		const root = orm.transaction(async (tx) => {
			childWork = tx
				.transaction(async (child) => {
					childStarted.release();
					await releaseChild.ready;
					await child
						.insert('employees')
						.values({ id: 1, name: 'Pending' })
						.execute();
					childRows(await child.select('employees').all());
				})
				.catch((error: unknown) => error);
			await childStarted.ready;
		});
		await Promise.race([childStarted.ready, root]);
		await setImmediate();
		releaseChild.release();
		await expect(root).rejects.toThrow('Await SQLite transaction work');
		expect(await childWork).toHaveProperty(
			'message',
			'This SQLite transaction has ended.',
		);
		expect(childRows).toHaveBeenCalledExactlyOnceWith([
			{ id: 1, name: 'Pending' },
		]);
		expect(await orm.select('employees').all()).toStrictEqual([]);
	} finally {
		releaseChild.release();
		database.close();
	}
});

test('allows an async hook to finish but rejects its SQL once the scope has expired', async () => {
	const database = openSqliteDatabase();
	const releaseHook = latch();
	try {
		createTable(database);
		const enteredHook = latch();
		const hook = vi.fn();
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
			hooks: createHookManager().beforeMutation(async (context) => {
				hook();
				enteredHook.release();
				await releaseHook.ready;
				return context;
			}),
		});
		const late = await orm.transaction(async (tx) => {
			const rejected = tx
				.insert('employees')
				.values({ id: 1, name: 'Late' })
				.execute()
				.catch((error: unknown) => error);
			await enteredHook.ready;
			return { rejected };
		});
		releaseHook.release();
		expect(await late.rejected).toBeInstanceOf(Error);
		expect(await late.rejected).toHaveProperty(
			'message',
			'This SQLite transaction has ended.',
		);
		expect(hook).toHaveBeenCalledTimes(1);
		expect(await orm.select('employees').all()).toStrictEqual([]);
	} finally {
		releaseHook.release();
		database.close();
	}
});

test.each(['direct', 'worker'] as const)(
	'rejects unsupported options and restores a %s connection after read-only and failed commits',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) => {
			createTable(database);
			database.exec(
				'CREATE TABLE jobs (employee INTEGER REFERENCES employees(id) DEFERRABLE INITIALLY DEFERRED)',
			);
		});
		try {
			const definition = schema({
				...employees.definition,
				jobs: { employee: 'integer' },
			});
			const orm = createOrm({
				schema: definition,
				adapter: fixture.adapter,
			});
			const callback = vi.fn(async () => {});
			for (const options of [
				{ signal: AbortSignal.abort() },
				{ statementTimeoutMs: 1 },
				{ transactionTimeoutMs: 1 },
				{ idleInTransactionTimeoutMs: 1 },
			]) {
				await expect(orm.transaction(callback, options)).rejects.toThrow(
					Object.keys(options)[0]!,
				);
			}
			await expect(
				orm.transaction(callback, { readOnly: true, lockTimeoutMs: 0 }),
			).rejects.toThrow('lockTimeoutMs');
			expect(callback).not.toHaveBeenCalled();
			await orm.transaction(
				async (tx) => {
					await expect(
						tx
							.insert('employees')
							.values({ id: 1, name: 'Read only' })
							.execute(),
					).rejects.toThrow(/readonly/i);
					expect(await tx.select('employees').all()).toStrictEqual([]);
				},
				{ readOnly: true, isolationLevel: 'repeatable read' },
			);
			expect(await orm.sql('PRAGMA query_only').all()).toEqual([
				{ query_only: 0n },
			]);
			await expect(
				orm.transaction(async (tx) => {
					await tx.insert('jobs').values({ employee: 99 }).execute();
				}),
			).rejects.toThrow('FOREIGN KEY constraint failed');
			if (mode === 'direct') expect(fixture.database.isTransaction).toBe(false);
			await orm.transaction(
				async (tx) => {
					await tx
						.insert('employees')
						.values({ id: 2, name: 'Writable' })
						.execute();
				},
				{ readOnly: false, isolationLevel: 'read committed' },
			);
			expect(await orm.select('employees').all()).toStrictEqual([
				{ id: 2, name: 'Writable' },
			]);
			expect(await orm.select('jobs').all()).toStrictEqual([]);
		} finally {
			await fixture.dispose();
		}
	},
);

test('decodes the result shape after SQLite reprepares a read for new schema', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-output-schema-'));
	const path = join(directory, 'employees.sqlite');
	let reader: DatabaseSync | undefined;
	let writer: DatabaseSync | undefined;
	try {
		reader = openSqliteDatabase(path);
		const other = openSqliteDatabase(path);
		writer = other;
		createTable(reader);
		reader.exec("INSERT INTO employees VALUES (1, 'Ada')");
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(reader),
		});
		const read = orm
			.select('employees')
			.columns(['*', orm.tables.employees.id.as('employeeId')]);
		const sql =
			'SELECT "employees".*, "employees"."id" AS "employeeId" FROM "main"."employees"';
		expect(read.dump().sql).toBe(sql);
		expect(read.dump().params).toStrictEqual([]);
		const prepare = reader.prepare.bind(reader);
		const replace = vi.fn(() => {
			other.exec(`
				BEGIN;
				CREATE TABLE replacement (name TEXT, id INTEGER PRIMARY KEY);
				INSERT INTO replacement SELECT name, id FROM employees;
				DROP TABLE employees;
				ALTER TABLE replacement RENAME TO employees;
				COMMIT;
			`);
		});
		vi.spyOn(reader, 'prepare').mockImplementation((text) => {
			const statement = prepare(text);
			if (text === sql) {
				const columns = statement.columns.bind(statement);
				vi.spyOn(statement, 'columns').mockImplementationOnce(() => {
					const before = columns();
					expect(before.map(({ name }) => name)).toStrictEqual([
						'id',
						'name',
						'employeeId',
					]);
					replace();
					return before;
				});
			}
			return statement;
		});
		expect(await read.all()).toStrictEqual([
			{ name: 'Ada', id: 1, employeeId: 1 },
		]);
		expect(replace).toHaveBeenCalledTimes(1);
	} finally {
		writer?.close();
		reader?.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each([
	{
		shape: 'ordinary',
		sql: 'SELECT "employees".* FROM "main"."employees" WHERE "employees"."id" = $1',
		width: 3,
		row: { id: 1, name: 'Ada', note: 'new' },
	},
	{
		shape: 'mixed',
		sql: 'SELECT "employees".*, "employees"."id" AS "employeeId" FROM "main"."employees" WHERE "employees"."id" = $1',
		width: 4,
		row: { id: 1, name: 'Ada', note: 'new', employeeId: 1 },
	},
])(
	'repeats the $shape wildcard read after its table changes width',
	async ({ shape, sql, width, row }) => {
		const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-output-width-'));
		const path = join(directory, 'employees.sqlite');
		let reader: DatabaseSync | undefined;
		let writer: DatabaseSync | undefined;
		try {
			reader = openSqliteDatabase(path);
			const other = openSqliteDatabase(path);
			writer = other;
			createTable(reader);
			reader.exec("INSERT INTO employees VALUES (1, 'Ada')");
			const orm = createOrm({
				schema: employees,
				adapter: createSqliteAdapter(reader),
			});
			const base = orm.select('employees').where(eq('id', 1));
			const read =
				shape === 'ordinary'
					? base
					: base.columns(['*', orm.tables.employees.id.as('employeeId')]);
			expect(read.dump().sql).toBe(sql);
			expect(read.dump().params).toStrictEqual([1n]);
			const prepare = reader.prepare.bind(reader);
			let nativeWidth: number | undefined;
			const addColumn = vi.fn(() => {
				other.exec("ALTER TABLE employees ADD COLUMN note TEXT DEFAULT 'new'");
			});
			vi.spyOn(reader, 'prepare').mockImplementation((text) => {
				const statement = prepare(text);
				if (text === sql && addColumn.mock.calls.length === 0) {
					const all = statement.all.bind(statement);
					vi.spyOn(statement, 'all').mockImplementationOnce((...parameters) => {
						addColumn();
						const rows = all(...parameters);
						const first = rows[0];
						if (Array.isArray(first)) nativeWidth = first.length;
						return rows;
					});
				}
				return statement;
			});
			const first = await read.all().then(
				(rows) => ({ rows }),
				(error: unknown) => ({ error }),
			);
			if (nativeWidth === width) {
				expect(first).toStrictEqual({ rows: [row] });
			} else {
				expect(nativeWidth).toBe(width - 1);
				expect(first).toMatchObject({
					error: expect.objectContaining({
						message:
							'The SQLite table changed while the read was starting. Run the read again.',
					}),
				});
			}
			expect(await read.all()).toStrictEqual([row]);
			expect(addColumn).toHaveBeenCalledTimes(1);
		} finally {
			writer?.close();
			reader?.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test('waits asynchronously for another connection and restores its native busy timeout', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-writer-'));
	const path = join(directory, 'employees.sqlite');
	let first: DatabaseSync | undefined;
	let second: DatabaseSync | undefined;
	let held: Promise<void> | undefined;
	const release = latch();
	try {
		first = openSqliteDatabase(path);
		const contender = openSqliteDatabase(path);
		second = contender;
		createTable(first);
		second.exec('PRAGMA busy_timeout = 750');
		const one = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(first),
		});
		const two = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(second),
		});
		const began = latch();
		held = one.transaction(async (tx) => {
			await tx.insert('employees').values({ id: 1, name: 'First' }).execute();
			began.release();
			await release.ready;
		});
		await Promise.race([began.ready, held]);
		const timeoutCallback = vi.fn(async () => {});
		await expect(
			two.transaction(timeoutCallback, { lockTimeoutMs: 0 }),
		).rejects.toThrow('lockTimeoutMs (0)');
		expect(timeoutCallback).not.toHaveBeenCalled();
		await expect(
			two
				.insert('employees')
				.values({ id: 3, name: 'Blocked' })
				.returning(['id'])
				.execute(),
		).rejects.toThrow('lockTimeoutMs (0)');
		expect(second.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(750);
		const mixed = createOrm({
			schema: schema({
				employees: {
					id: { type: 'integer', primaryKey: true },
					name: { type: 'text', default: "'New'" },
				},
			}),
			adapter: createSqliteAdapter(second),
		});
		const mixedRows = [{ id: 4, name: 'Blocked' }, { id: 5 }];
		await expect(
			mixed.insert('employees').values(mixedRows).returning(['id']).execute(),
		).rejects.toThrow('lockTimeoutMs (0)');
		expect(second.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(750);
		second.exec('PRAGMA busy_timeout = 37');
		await expect(
			mixed.insert('employees').values(mixedRows).affectedRows(),
		).rejects.toThrow('database is locked');
		expect(second.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(37);
		second.exec('PRAGMA busy_timeout = 750');
		const releasing = setTimeout(20).then(release.release);
		const returned = await two.transaction(
			async (tx) => {
				expect(contender.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(
					750,
				);
				return tx
					.insert('employees')
					.values({ id: 2, name: 'Second' })
					.returning(['id', 'name'])
					.execute();
			},
			{ lockTimeoutMs: 500 },
		);
		await Promise.all([held, releasing]);
		expect(returned).toStrictEqual([{ id: 2, name: 'Second' }]);
		expect(second.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(750);
		expect(
			await two.select('employees').where(eq('id', 2)).all(),
		).toStrictEqual([{ id: 2, name: 'Second' }]);
	} finally {
		release.release();
		await held?.catch(() => {});
		second?.close();
		first?.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test('does not retry writer acquisition after the deadline even if the lock has cleared', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-expiry-'));
	const path = join(directory, 'employees.sqlite');
	let first: DatabaseSync | undefined;
	let second: DatabaseSync | undefined;
	const release = latch();
	let clock = 0;
	const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
	try {
		first = openSqliteDatabase(path);
		second = openSqliteDatabase(path);
		createTable(first);
		second.exec('PRAGMA busy_timeout = 37');
		const one = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(first),
		});
		const two = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(second),
		});
		const began = latch();
		const held = one.transaction(async () => {
			began.release();
			await release.ready;
		});
		await Promise.race([began.ready, held]);
		const firstBusy = latch();
		const exec = second.exec.bind(second);
		vi.spyOn(second, 'exec').mockImplementation((sql) => {
			try {
				exec(sql);
			} catch (error) {
				if (sql === 'BEGIN IMMEDIATE') firstBusy.release();
				throw error;
			}
		});
		const callback = vi.fn(async () => {});
		const contender = two.transaction(callback, { lockTimeoutMs: 100 });
		await Promise.race([firstBusy.ready, contender]);
		clock = 101;
		release.release();
		await held;
		await expect(contender).rejects.toThrow('lockTimeoutMs (100)');
		expect(callback).not.toHaveBeenCalled();
		expect(second.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(37);
	} finally {
		now.mockRestore();
		release.release();
		second?.close();
		first?.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test('refuses to wait for an occupied second connection from a transaction callback', async () => {
	const first = openSqliteDatabase();
	let second: DatabaseSync | undefined;
	const release = latch();
	try {
		second = openSqliteDatabase();
		createTable(first);
		createTable(second);
		const one = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(first),
		});
		const two = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(second),
		});
		const began = latch();
		const held = two.transaction(async () => {
			began.release();
			await release.ready;
		});
		await Promise.race([began.ready, held]);
		let attempted: Promise<unknown> | undefined;
		const observed = await one.transaction(async () => {
			attempted = two
				.select('employees')
				.all()
				.catch((error: unknown) => error);
			return Promise.race([attempted, setImmediate('queued')]);
		});
		release.release();
		await held;
		await attempted;
		expect(observed).toHaveProperty(
			'message',
			'Finish the current SQLite transaction before waiting for another connection.',
		);
	} finally {
		release.release();
		second?.close();
		first.close();
	}
});

test('preserves both failures and stops using a handle after rollback cannot confirm cleanup', async () => {
	const database = openSqliteDatabase();
	try {
		createTable(database);
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const other = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const original = database.exec.bind(database);
		const cleanupFailure = new Error('Rollback failed');
		const databaseExec = vi
			.spyOn(database, 'exec')
			.mockImplementation((sql) => {
				if (sql === 'ROLLBACK') throw cleanupFailure;
				original(sql);
			});
		const originalFailure = new Error('Callback failed');
		await expect(
			orm.transaction(async (tx) => {
				await tx
					.insert('employees')
					.values({ id: 1, name: 'Pending rollback' })
					.execute();
				throw originalFailure;
			}),
		).rejects.toMatchObject({ errors: [originalFailure, cleanupFailure] });
		databaseExec.mockRestore();
		const prepare = vi.spyOn(database, 'prepare');
		await expect(other.select('employees').all()).rejects.toThrow(
			'Close this connection and create a new DatabaseSync',
		);
		expect(() => createSqliteAdapter(database)).toThrow(
			'Close this connection and create a new DatabaseSync',
		);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

const returnedIntegers = schema({
	employees: {
		id: { type: 'integer', primaryKey: true },
		amount: { type: 'bigint', js: 'number' },
	},
});

test.each(['direct', 'worker'] as const)(
	'rolls back a write on a %s connection if its returned rows cannot be decoded',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(
				'CREATE TABLE employees(id INT PRIMARY KEY, amount BIGINT)',
			),
		);
		try {
			const orm = createOrm({
				schema: returnedIntegers,
				adapter: fixture.adapter,
			});
			const tooWide = 9223372036854775807n;
			await expect(
				orm
					.insert('employees')
					.values({ id: 1, amount: tooWide })
					.returning(['amount'])
					.execute(),
			).rejects.toThrow('outside Number.MAX_SAFE_INTEGER');
			expect(await orm.select('employees').all()).toStrictEqual([]);

			await orm.transaction(async (tx) => {
				await tx.insert('employees').values({ id: 1, amount: 3n }).execute();
				await expect(
					tx
						.update('employees')
						.where(eq('id', 1))
						.set({ amount: tooWide })
						.returning(['amount'])
						.execute(),
				).rejects.toThrow('outside Number.MAX_SAFE_INTEGER');
				const invalidResult = batchValues(
					[[3], [tooWide]],
					['id', 'amount'],
					['integer', 'bigint'],
				);
				await expect(
					tx
						.insert('employees')
						.from(invalidResult)
						.returning(['amount'])
						.execute(),
				).rejects.toThrow('outside Number.MAX_SAFE_INTEGER');
				await tx.insert('employees').values({ id: 2, amount: 7n }).execute();
			});
			expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
				{ id: 1, amount: 3 },
				{ id: 2, amount: 7 },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'rolls back standalone NQL writes on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE employees (id INT PRIMARY KEY, code TEXT NOT NULL UNIQUE ON CONFLICT FAIL);
			INSERT INTO employees VALUES (3, 'taken');
		`),
		);
		const orm = createOrm({
			schema: schema({
				employees: {
					id: { type: 'integer', primaryKey: true },
					code: { type: 'text', unique: true },
				},
			}),
			adapter: fixture.adapter,
		});
		const unchanged = [{ id: 3, code: 'taken' }];
		const fail = (scope: typeof orm, returning: string) =>
			scope.nql`insert into employees values (id = 1, code = 'ok'), (id = 2, code = 'taken')
				${nqlRaw(returning)}`.all();
		try {
			for (const returning of ['', '| select id, code']) {
				await expect(fail(orm, returning)).rejects.toThrow(
					'UNIQUE constraint failed: employees.code',
				);
				expect(await orm.select('employees').orderBy('id').all()).toStrictEqual(
					unchanged,
				);
			}
			await orm.transaction(async (tx) => {
				await expect(fail(tx, '| select id, code')).rejects.toThrow(
					'UNIQUE constraint failed: employees.code',
				);
				expect(await tx.select('employees').orderBy('id').all()).toStrictEqual(
					unchanged,
				);
				await tx.nql`insert into employees set id = 4, code = 'next'`.run();
			});
			expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
				{ id: 3, code: 'taken' },
				{ id: 4, code: 'next' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'rolls back whole NQL programs and keeps concurrent programs separate on a %s connection',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) => {
			createTable(database);
			database.exec("INSERT INTO employees VALUES (3, 'existing')");
		});
		const entered = latch();
		const resume = latch();
		const firstRows = vi.fn();
		const secondSteps = vi.fn();
		const first = createOrm({
			schema: employees,
			adapter: fixture.adapter,
			hooks: createHookManager().afterMutation(
				async ({ operation, inTransaction }, rows) => {
					firstRows(operation, inTransaction, rows);
					if (firstRows.mock.calls.length === 1) {
						entered.release();
						await resume.ready;
					}
					return rows;
				},
			),
		});
		const second = createOrm({
			schema: employees,
			adapter: fixture.adapter,
			hooks: createHookManager().beforeMutation(
				({ operation, inTransaction }) => {
					secondSteps(operation, inTransaction);
				},
			),
		});
		const fail = (scope: typeof first) =>
			scope.nql`
			insert into employees set id = 1, name = 'pending' | select id | bind written
			insert into employees set id = 3, name = 'duplicate' | select id
		`.all();
		try {
			const failure = expect(fail(first)).rejects.toThrow(
				'UNIQUE constraint failed: employees.id',
			);
			await Promise.race([entered.ready, failure]);
			const success = second.nql`
				insert into employees set id = 2, name = 'start' | select id | bind written
				update employees set name = 'committed' where id in (written) | select id, name
			`.all();
			const completed = expect(success).resolves.toStrictEqual([
				{ id: 2, name: 'committed' },
			]);
			await setImmediate();
			try {
				expect(firstRows.mock.calls).toStrictEqual([
					['insert', true, [{ id: 1 }]],
				]);
				expect(secondSteps).not.toHaveBeenCalled();
			} finally {
				resume.release();
				await Promise.all([failure, completed]);
			}
			expect(secondSteps.mock.calls).toStrictEqual([
				['insert', true],
				['update', true],
			]);
			const committed = [
				{ id: 2, name: 'committed' },
				{ id: 3, name: 'existing' },
			];
			expect(
				await second.select('employees').orderBy('id').all(),
			).toStrictEqual(committed);
			await first.transaction(async (tx) => {
				await expect(fail(tx)).rejects.toThrow(
					'UNIQUE constraint failed: employees.id',
				);
				expect(await tx.select('employees').orderBy('id').all()).toStrictEqual(
					committed,
				);
				await tx.nql`insert into employees set id = 4, name = 'parent' | select id`.run();
			});
			expect(
				await second.select('employees').orderBy('id').all(),
			).toStrictEqual([...committed, { id: 4, name: 'parent' }]);
		} finally {
			resume.release();
			await fixture.dispose();
		}
	},
);

test.each([
	['direct', 'batch'],
	['worker', 'batch'],
	['direct', 'values'],
	['worker', 'values'],
] as const)(
	'rolls back a %s %s insert when a FAIL constraint retains earlier writes',
	async (mode, form) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE employees (id INT PRIMARY KEY, code TEXT NOT NULL UNIQUE ON CONFLICT FAIL);
			INSERT INTO employees VALUES (3, 'taken');
		`),
		);
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				code: { type: 'text', unique: true },
			},
		});
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		const source = batchValues(
			[
				[1, 2],
				['ok', 'taken'],
			],
			['id', 'code'],
			['integer', 'text'],
		);
		try {
			await orm.transaction(async (tx) => {
				const insert = tx.insert('employees');
				const write =
					form === 'batch'
						? insert.from(source)
						: insert.values([
								{ id: 1, code: 'ok' },
								{ id: 2, code: 'taken' },
							]);
				await expect(write.execute()).rejects.toThrow(
					'UNIQUE constraint failed: employees.code',
				);
				await tx.insert('employees').values({ id: 4, code: 'next' }).execute();
			});
			expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
				{ id: 3, code: 'taken' },
				{ id: 4, code: 'next' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'rolls back %s upserts, updates and deletes after a later row fails',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE employees (id INT PRIMARY KEY, code TEXT NOT NULL UNIQUE ON CONFLICT FAIL);
			INSERT INTO employees VALUES (1, 'a'), (2, 'b'), (3, 'taken');
			CREATE TRIGGER reject_insert BEFORE INSERT ON employees WHEN NEW.id = 2
			BEGIN SELECT RAISE(FAIL, 'stop after first upsert'); END;
			CREATE TRIGGER reject_update BEFORE UPDATE ON employees
			WHEN NEW.id = 2 AND NEW.code = 'rejected'
			BEGIN SELECT RAISE(FAIL, 'stop after first batch update'); END;
			CREATE TRIGGER reject_second BEFORE DELETE ON employees WHEN OLD.id = 2
			BEGIN SELECT RAISE(FAIL, 'stop after first delete'); END;
		`),
		);
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				code: { type: 'text', unique: true },
			},
		});
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		const original = [
			{ id: 1, code: 'a' },
			{ id: 2, code: 'b' },
			{ id: 3, code: 'taken' },
		];
		const replacements = [
			{ id: 1, code: 'changed' },
			{ id: 2, code: 'rejected' },
		];
		const batch = batchValues(
			[
				[1, 2],
				['changed', 'rejected'],
			],
			['id', 'code'],
			['integer', 'text'],
		);
		try {
			await orm.transaction(async (tx) => {
				const storedRows = () => tx.select('employees').orderBy('id').all();
				await expect(
					tx
						.upsert('employees')
						.values(replacements)
						.onConflict(['id'])
						.doUpdate()
						.execute(),
				).rejects.toThrow('stop after first upsert');
				expect(await storedRows()).toStrictEqual(original);
				await expect(
					tx
						.upsert('employees')
						.from(batch)
						.onConflict(['id'])
						.doUpdate()
						.execute(),
				).rejects.toThrow('stop after first upsert');
				expect(await storedRows()).toStrictEqual(original);
				await expect(
					tx.update('employees').batchSet('id', replacements).execute(),
				).rejects.toThrow('stop after first batch update');
				expect(await storedRows()).toStrictEqual(original);
				await expect(
					tx
						.update('employees')
						.set({ code: 'x' })
						.where(gt('id', 0))
						.execute(),
				).rejects.toThrow('UNIQUE constraint failed: employees.code');
				expect(await storedRows()).toStrictEqual(original);
				await expect(
					tx.delete('employees').where(gt('id', 0)).execute(),
				).rejects.toThrow('stop after first delete');
				expect(await storedRows()).toStrictEqual(original);
				await tx.insert('employees').values({ id: 4, code: 'next' }).execute();
			});
			expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
				{ id: 1, code: 'a' },
				{ id: 2, code: 'b' },
				{ id: 3, code: 'taken' },
				{ id: 4, code: 'next' },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'rolls back a %s counted insert when releasing the savepoint fails',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE departments(id INT PRIMARY KEY);
			CREATE TABLE employees(
				id INT PRIMARY KEY,
				department INT REFERENCES departments(id) DEFERRABLE INITIALLY DEFERRED
			);
			INSERT INTO departments VALUES (1);
		`),
		);
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				department: 'integer',
			},
		});
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		try {
			await expect(
				orm
					.insert('employees')
					.values([
						{ id: 1, department: 1 },
						{ id: 2, department: 2 },
					])
					.execute(),
			).rejects.toThrow('FOREIGN KEY constraint failed');
			expect(await orm.select('employees').all()).toStrictEqual([]);
			expect(
				await orm
					.insert('employees')
					.values({ id: 3, department: 1 })
					.affectedRows(),
			).toBe(1);
			expect(await orm.select('employees').all()).toStrictEqual([
				{ id: 3, department: 1 },
			]);
		} finally {
			await fixture.dispose();
		}
	},
);

test('makes a borrowed connection unusable when a write savepoint cannot roll back', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`CREATE TABLE employees(id INT PRIMARY KEY, code TEXT UNIQUE ON CONFLICT FAIL);
			INSERT INTO employees VALUES (3, 'taken');`);
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				code: { type: 'text', unique: true },
			},
		});
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const nativePrepare = database.prepare.bind(database);
		const refused = new Error('test rollback failure');
		vi.spyOn(database, 'prepare').mockImplementation((sql) => {
			const statement = nativePrepare(sql);
			if (sql.startsWith('ROLLBACK TO '))
				vi.spyOn(statement, 'run').mockImplementation(() => {
					throw refused;
				});
			return statement;
		});
		await expect(
			orm
				.insert('employees')
				.values([
					{ id: 1, code: 'ok' },
					{ id: 2, code: 'taken' },
				])
				.execute(),
		).rejects.toMatchObject({
			message: expect.stringContaining('SQLite transaction cleanup failed'),
			errors: [
				expect.objectContaining({
					message: 'UNIQUE constraint failed: employees.code',
				}),
				refused,
			],
		});
		await expect(orm.select('employees').all()).rejects.toThrow(
			'SQLite transaction cleanup failed',
		);
		database.exec('ROLLBACK');
	} finally {
		database.close();
	}
});

test('prepares counted write controls again when a borrowed handle is reopened', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	const connect = () =>
		createOrm({ schema: employees, adapter: createSqliteAdapter(database) });
	const first = connect();
	await first.insert('employees').values({ id: 1, name: 'first' }).execute();
	expect(
		await first
			.update('employees')
			.set({ name: 'changed' })
			.where(eq('id', 1))
			.affectedRows(),
	).toBe(1);
	database.close();
	database.open();
	createTable(database);
	const second = connect();
	await second.insert('employees').values({ id: 2, name: 'second' }).execute();
	expect(
		await second
			.update('employees')
			.set({ name: 'reopened' })
			.where(eq('id', 2))
			.affectedRows(),
	).toBe(1);
	expect(await second.select('employees').all()).toStrictEqual([
		{ id: 2, name: 'reopened' },
	]);
	const batch = batchValues(
		[[2], ['batch']],
		['id', 'name'],
		['integer', 'text'],
	);
	expect(
		await second
			.upsert('employees')
			.from(batch)
			.onConflict(['id'])
			.doUpdate()
			.affectedRows(),
	).toBe(1);
	expect(await second.select('employees').all()).toStrictEqual([
		{ id: 2, name: 'batch' },
	]);
	await expect(first.select('employees').all()).rejects.toThrow(
		'This borrowed SQLite connection was closed',
	);
});

test('describes one raw statement and preserves empty typed columns on an owned connection', async ({
	onTestFinished,
}) => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-owned-repl-'));
	onTestFinished(() => rmSync(directory, { force: true, recursive: true }));
	const filename = join(directory, 'team #1.db');
	const file = openSqliteDatabase(filename);
	try {
		createTable(file);
		file.exec("INSERT INTO employees VALUES (1, 'Ada')");
	} finally {
		file.close();
	}
	const { createSqliteAdapter: createBuiltAdapter } = await import(
		'@dbsp/adapter-sqlite'
	);
	const observedColumns = vi.fn();
	const owned = createBuiltAdapter(filename, {
		existingOnly: true,
		onEmptyResultColumns: observedColumns,
	});
	try {
		const orm = createOrm({ schema: employees, adapter: owned });
		await expect(
			orm.select('employees').columns(['name']).where(eq('id', 99)).all(),
		).resolves.toStrictEqual([]);
		expect(observedColumns).toHaveBeenCalledExactlyOnceWith(['name']);
		await expect(
			owned.executeRawStatement(
				'SELECT name AS label, id AS label FROM employees; -- trailing',
			),
		).resolves.toStrictEqual({
			rows: [{ label: 1n }],
			rowCount: 1,
			columns: ['label', 'label'],
			columnValues: [['Ada', 1n]],
		});
		await expect(
			owned.executeRawStatement(
				'SELECT name AS label FROM employees WHERE id = 99',
			),
		).resolves.toStrictEqual({
			rows: [],
			rowCount: 0,
			columns: ['label'],
			columnValues: [],
		});
		await expect(
			owned.executeRaw("INSERT INTO employees VALUES (2, 'Bo'); SELECT 1"),
		).rejects.toThrow('SQLite raw SQL accepts one statement at a time.');
		await expect(
			owned.executeRawStatement(
				"INSERT INTO employees VALUES (3, 'Cy'); SELECT 1",
			),
		).rejects.toThrow('SQLite raw SQL accepts one statement at a time.');
		await expect(orm.select('employees').all()).resolves.toStrictEqual([
			{ id: 1, name: 'Ada' },
		]);
	} finally {
		await owned.close();
	}
});

test('rejects a configuration statement with a tail before native preparation', async () => {
	const database = openSqliteDatabase(':memory:');
	const adapter = createSqliteAdapter(database);
	const prepare = vi.spyOn(database, 'prepare');
	try {
		for (const sql of [
			'PRAGMA foreign_keys; SELECT 1',
			'; /* leading */ EXPLAIN QUERY PLAN PRAGMA foreign_keys; SELECT 1',
		]) {
			await expect(adapter.executeRaw(sql)).rejects.toThrow(
				'SQLite raw SQL accepts one statement at a time.',
			);
			expect(prepare).not.toHaveBeenCalledWith(sql);
		}
		await expect(
			adapter.executeRaw('PRAGMA foreign_keys; /* trailing */'),
		).resolves.toEqual([{ foreign_keys: 1n }]);
	} finally {
		prepare.mockRestore();
		database.close();
	}
});

test('an existing-only worker does not recreate a file lost after path validation', async ({
	onTestFinished,
}) => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-existing-'));
	onTestFinished(() => rmSync(directory, { force: true, recursive: true }));
	const filename = join(directory, 'team.db');
	openSqliteDatabase(filename).close();
	const { createSqliteAdapter: createBuiltAdapter } = await import(
		'@dbsp/adapter-sqlite'
	);
	const lookup = realpathSync.native;
	const spy = vi.spyOn(realpathSync, 'native').mockImplementationOnce(((
		path: string,
	) => {
		const resolved = lookup(path);
		rmSync(resolved);
		return resolved;
	}) as typeof realpathSync.native);
	const owned = (() => {
		try {
			return createBuiltAdapter(filename, { existingOnly: true });
		} finally {
			spy.mockRestore();
		}
	})();
	try {
		await expect(owned.executeRaw('SELECT 1')).rejects.toThrow(
			'unable to open database file',
		);
		await expect(owned.close()).rejects.toThrow('unable to open database file');
		expect(existsSync(filename)).toBe(false);
	} finally {
		await owned.close().catch(() => undefined);
	}
});

test('drains accepted SQLite work when closing an owned adapter', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const { owned, database } = fixture;
	if (!owned) throw new Error('Expected an owned adapter.');
	const { createSqliteAdapter: createBuiltAdapter, introspect } = await import(
		'@dbsp/adapter-sqlite'
	);
	const orm = createOrm({ schema: employees, adapter: owned });
	const started = latch();
	const release = latch();
	try {
		await expect(introspect(owned, { schema: 'temp' })).rejects.toThrow(
			'SQLite schema "temp" is unsupported. Use main',
		);
		const first = orm.transaction(async (tx) => {
			await expect(orm.select('employees').all()).rejects.toThrow(
				'Use the SQLite transaction callback',
			);
			await expect(introspect(owned)).rejects.toThrow(
				'Use the SQLite transaction callback',
			);
			await expect(owned.close()).rejects.toThrow(
				'Use the SQLite transaction callback',
			);
			started.release();
			await release.ready;
			await expect(
				Promise.race([owned.close(), setTimeout(1000, 'pending')]),
			).rejects.toThrow('Use the SQLite transaction callback');
			await tx.transaction((child) =>
				child.insert('employees').values({ id: 1, name: 'Ada' }).execute(),
			);
		});
		await Promise.race([started.ready, first]);
		const second = orm.transaction(async (tx) => {
			await tx.insert('employees').values({ id: 2, name: 'Bo' }).execute();
		});
		expect(owned.executionAvailable?.()).toBe(true);
		expect(owned.connectionAvailability).toEqual({ status: 'available' });
		const closed = owned.close();
		expect(owned.close()).toBe(closed);
		const other = createOrm({
			schema: employees,
			adapter: createBuiltAdapter(database),
		});
		const crossConnection = other.transaction(
			async () => {
				await expect(owned.close()).rejects.toThrow(
					'Finish the current SQLite transaction before waiting for another connection.',
				);
			},
			{ readOnly: true },
		);
		const finished = await Promise.race([
			crossConnection.then(() => true),
			setTimeout(1000, false),
		]);
		if (!finished)
			throw new Error('Closing a busy worker blocked another transaction.');
		await expect(orm.select('employees').all()).rejects.toThrow(
			'closing or closed',
		);
		release.release();
		await Promise.all([first, second, closed]);
		expect(owned.executionAvailable?.()).toBe(true);
		expect(owned.connectionAvailability).toEqual({ status: 'available' });
		expect(
			database.prepare('SELECT id, name FROM employees ORDER BY id').all(),
		).toEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Bo' },
		]);
	} finally {
		release.release();
		await fixture.dispose();
	}
});

test('shares the close of an idle worker from another connection transaction', async () => {
	const { createSqliteAdapter: openOwned } = await import(
		'@dbsp/adapter-sqlite'
	);
	const first = openOwned(':memory:');
	const second = openOwned(':memory:');
	try {
		const orm = createOrm({ schema: employees, adapter: first });
		const other = createOrm({ schema: employees, adapter: second });
		await orm.sql('CREATE TABLE employees (id INTEGER PRIMARY KEY)').execute();
		expect(await other.sql('SELECT name FROM sqlite_schema').all()).toEqual([]);
		await orm.transaction(async () => {
			const closed = second.close();
			const repeated = second.close();
			await Promise.all([closed, repeated]);
			expect(repeated).toBe(closed);
		});
	} finally {
		await Promise.all([first.close(), second.close()]);
	}
});

test('closes before a root write waiting in a hook reaches adapter admission', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const { owned, database } = fixture;
	if (!owned) throw new Error('Expected an owned adapter.');
	const entered = latch();
	const release = latch();
	const orm = createOrm({
		schema: employees,
		adapter: owned,
		hooks: createHookManager().beforeMutation(async (context) => {
			entered.release();
			await release.ready;
			return context;
		}),
	});
	const submitted = orm
		.insert('employees')
		.values({ id: 1, name: 'Ada' })
		.execute();
	const rejected = submitted.catch((error: unknown) => error);
	try {
		await Promise.race([entered.ready, submitted]);
		const closed = await Promise.race([
			owned.close().then(() => true),
			setTimeout(1000, false),
		]);
		expect(closed).toBe(true);
		release.release();
		expect(await rejected).toMatchObject({
			message: 'This SQLite adapter is closing or closed.',
		});
		expect(
			database.prepare('SELECT id, name FROM employees').all(),
		).toStrictEqual([]);
	} finally {
		release.release();
		await rejected;
		await fixture.dispose();
	}
});

test('rejects root work from a finished savepoint while its parent is active', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const { owned } = fixture;
	if (!owned) throw new Error('Expected an owned adapter.');
	const { introspect } = await import('@dbsp/adapter-sqlite');
	const orm = createOrm({ schema: employees, adapter: owned });
	const active = latch();
	const finished = latch();
	let afterParent: Promise<unknown> | undefined;
	try {
		await orm.transaction(async (parent) => {
			let fromSavepoint: Promise<PromiseSettledResult<unknown>[]> | undefined;
			await parent.transaction(async () => {
				fromSavepoint = active.ready.then(() =>
					Promise.allSettled([
						orm.select('employees').all(),
						introspect(owned),
						owned.close(),
					]),
				);
				afterParent = finished.ready.then(() => orm.select('employees').all());
			});
			active.release();
			const results = await Promise.race([
				fromSavepoint,
				setTimeout(1000, undefined),
			]);
			if (!results) throw new Error('Root work waited for its own ancestor.');
			for (const result of results) {
				expect(result).toMatchObject({
					status: 'rejected',
					reason: {
						message:
							'Use the SQLite transaction callback’s tx for this connection.',
					},
				});
			}
			await parent.insert('employees').values({ id: 1, name: 'Ada' }).execute();
		});
		finished.release();
		await expect(afterParent).resolves.toStrictEqual([{ id: 1, name: 'Ada' }]);
	} finally {
		finished.release();
		await afterParent?.catch(() => undefined);
		await fixture.dispose();
	}
});

test('reads worker projections without transferring schema defaults', async () => {
	const { generateDDL } = await import('@dbsp/adapter-sqlite');
	const defaultName = {
		sql: "'Ada'",
		toJSON() {
			return { sql: this.sql };
		},
	};
	const definition = schema({
		employees: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text', default: defaultName },
		},
	});
	const fixture = await connectionFixture('worker', (database) => {
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec('INSERT INTO employees (id) VALUES (1)');
	});
	try {
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		expect(await orm.select('employees').columns(['id']).all()).toStrictEqual([
			{ id: 1 },
		]);
		expect(await orm.select('employees').all()).toStrictEqual([
			{ id: 1, name: 'Ada' },
		]);
		expect(
			await orm
				.insert('employees')
				.values({ id: 2 })
				.returning(['id'])
				.execute(),
		).toStrictEqual([{ id: 2 }]);
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Ada' },
		]);
	} finally {
		await fixture.dispose();
	}
});

test('rejects ambiguous worker wildcards before SQLite evaluates the rows', async () => {
	const fixture = await connectionFixture('worker', (database) =>
		database.exec(
			'CREATE VIEW employees AS SELECT 1 AS id, abs(-9223372036854775808) AS note',
		),
	);
	try {
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter: fixture.adapter,
		});
		const duplicate = orm
			.select('employees')
			.columns(['*', orm.tables.employees.id.as('note')]);
		await expect(duplicate.all()).rejects.toThrow(
			'Duplicate SQLite output "note".',
		);
		await expect(orm.sql('SELECT note FROM employees').all()).rejects.toThrow(
			'integer overflow',
		);
		expect(await orm.select('employees').columns(['id']).all()).toStrictEqual([
			{ id: 1 },
		]);
	} finally {
		await fixture.dispose();
	}
});

test('rejects accepted and future SQLite operations after the worker exits during a callback', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const { owned } = fixture;
	if (!owned) throw new Error('Expected an owned adapter.');
	const orm = createOrm({ schema: employees, adapter: owned });
	const { migrateSqlite } = await import('@dbsp/adapter-sqlite');
	const started = latch();
	const release = latch();
	const callbackFinished = latch();
	let resumedOutcome: unknown;
	let resumedInTransaction: boolean | undefined;
	const send = Worker.prototype.postMessage;
	let worker: Worker | undefined;
	const transport = vi
		.spyOn(Worker.prototype, 'postMessage')
		.mockImplementation(function (this: Worker, ...args) {
			worker = this;
			return send.apply(this, args);
		});
	try {
		const active = orm.transaction(async (tx) => {
			await tx.insert('employees').values({ id: 1, name: 'Pending' }).execute();
			started.release();
			await release.ready;
			resumedInTransaction = tx.inTransaction;
			resumedOutcome = await tx
				.select('employees')
				.all()
				.catch((error) => error);
			callbackFinished.release();
		});
		await Promise.race([started.ready, active]);
		const later = orm.select('employees').all();
		const migration = migrateSqlite(owned, { schema: employees });
		const closed = owned.close();
		const results = Promise.allSettled([
			active,
			later,
			closed,
			migration,
		] as const);
		if (!worker) throw new Error('Expected a worker with accepted operations.');
		await worker.terminate();
		const settled = await Promise.race([results, setTimeout(1000, undefined)]);
		if (!settled)
			throw new Error('Worker loss left an admitted operation pending.');
		const [running, queued, closing, queuedMigration] = settled;
		if (
			running.status !== 'rejected' ||
			queued.status !== 'rejected' ||
			closing.status !== 'rejected' ||
			queuedMigration.status !== 'rejected'
		)
			throw new Error('Expected a terminal failure.');
		const { reason } = running;
		expect(reason).toBeInstanceOf(Error);
		expect(reason.message).toContain('SQLite worker failed');
		expect(queued.reason).toBe(reason);
		expect(closing.reason).toBe(reason);
		expect(queuedMigration.reason).toBe(reason);
		expect(owned.executionAvailable?.()).toBe(true);
		expect(owned.connectionAvailability).toEqual({ status: 'available' });
		await expect(orm.select('employees').all()).rejects.toBe(reason);
		await expect(migrateSqlite(owned, { schema: employees })).rejects.toBe(
			reason,
		);
		release.release();
		await callbackFinished.ready;
		expect(resumedInTransaction).toBe(false);
		expect(resumedOutcome).toBe(reason);
		expect(
			fixture.database.prepare('SELECT id, name FROM employees').all(),
		).toEqual([]);
	} finally {
		release.release();
		transport.mockRestore();
		await fixture.dispose().catch(() => undefined);
	}
});

test('checks immediate self references at each native mixed INSERT statement', async () => {
	const definition = schema({
		nodes: {
			id: { type: 'integer', primaryKey: true },
			parent_id: { type: 'integer', nullable: true },
			label: { type: 'text', nullable: true },
		},
	});
	for (const mode of ['direct', 'worker'] as const) {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES nodes(id), label TEXT DEFAULT 'live');
		`),
		);
		try {
			const orm = createOrm({ schema: definition, adapter: fixture.adapter });
			const child = { id: 2, parent_id: 1 };
			const parent = { id: 1, label: 'parent' };
			await expect(
				orm.insert('nodes').values([child, parent]).execute(),
			).rejects.toThrow('FOREIGN KEY constraint failed');
			expect(await orm.select('nodes').all()).toStrictEqual([]);
			const stored = [
				{ id: 1, parent_id: null, label: 'parent' },
				{ id: 2, parent_id: 1, label: 'live' },
			];
			expect(
				await orm
					.insert('nodes')
					.values([parent, child])
					.returning(['id', 'parent_id', 'label'])
					.execute(),
			).toStrictEqual(stored);
			fixture.database.exec('DELETE FROM nodes');
			// A matched insert writes one row after the other, also with the same fields.
			await expect(
				orm
					.insert('nodes')
					.values([stored[1]!, stored[0]!])
					.returning(['id'], { matchInput: true })
					.execute(),
			).rejects.toThrow('FOREIGN KEY constraint failed');
			await orm.insert('nodes').values([stored[1]!, stored[0]!]).execute();
			expect(await orm.select('nodes').orderBy('id').all()).toStrictEqual(
				stored,
			);
		} finally {
			await fixture.dispose();
		}
	}
});

test('rolls mixed inserts back on invalid results and respects native rollback policy', async () => {
	const definition = schema({
		packets: {
			id: { type: 'integer', primaryKey: true },
			payload: { type: 'string', dbType: 'bytea', nullable: true },
		},
		hard: {
			id: { type: 'integer', primaryKey: true },
			note: { type: 'text', nullable: true },
		},
	});
	for (const mode of ['direct', 'worker'] as const) {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE packets (id INTEGER PRIMARY KEY, payload BLOB DEFAULT 'bad');
			CREATE TABLE hard (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK, note TEXT);
		`),
		);
		try {
			const orm = createOrm({ schema: definition, adapter: fixture.adapter });
			await orm.transaction(async (tx) => {
				await tx
					.insert('packets')
					.values({ id: 1, payload: Buffer.from([1]) })
					.execute();
				for (const options of [undefined, { matchInput: true } as const]) {
					const malformed = tx
						.insert('packets')
						.values([{ id: 2, payload: Buffer.from([2]) }, { id: 3 }])
						.returning(['id', 'payload'], options);
					await expect(malformed.execute()).rejects.toThrow(
						'Invalid SQLite bytes storage',
					);
				}
				const duplicate = tx
					.insert('packets')
					.values([{ id: 4, payload: Buffer.from([4]) }, { id: 1 }]);
				await expect(duplicate.execute()).rejects.toThrow(
					'UNIQUE constraint failed',
				);
				expect(tx.inTransaction).toBe(true);
				await tx
					.insert('packets')
					.values({ id: 5, payload: Buffer.from([5]) })
					.execute();
			});
			expect(await orm.select('packets').orderBy('id').all()).toStrictEqual([
				{ id: 1, payload: Buffer.from([1]) },
				{ id: 5, payload: Buffer.from([5]) },
			]);
			for (const options of [undefined, { matchInput: true } as const])
				await expect(
					orm.transaction(async (tx) => {
						await tx.insert('hard').values({ id: 1, note: 'outer' }).execute();
						const abort = tx
							.insert('hard')
							.values([{ id: 2, note: 'first' }, { id: 1 }])
							.returning(['id', 'note'], options);
						await expect(abort.execute()).rejects.toThrow(
							'UNIQUE constraint failed',
						);
						expect(tx.inTransaction).toBe(false);
						await expect(tx.select('hard').all()).rejects.toThrow(
							'SQLite ended this transaction',
						);
					}),
				).rejects.toThrow('SQLite ended this transaction');
			expect(await orm.select('hard').all()).toStrictEqual([]);
		} finally {
			await fixture.dispose();
		}
	}
});

test.each(['direct', 'worker'] as const)(
	'gives one row for each input of a write on a %s connection',
	async (mode) => {
		const definition = schema({
			members: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				code: { type: 'text', unique: true },
				seen: { type: 'bigint', nullable: true },
				fixed: { type: 'boolean', default: false },
			},
			rooms: { code: { type: 'text', primaryKey: true } },
		});
		const { adapter, database, dispose } = await connectionFixture(
			mode,
			(handle) => {
				for (const statement of generateDDL(definition.model))
					handle.exec(statement);
				handle.exec(`CREATE TRIGGER blocked BEFORE INSERT ON members WHEN new.code = 'blocked'
					BEGIN SELECT RAISE(IGNORE); END`);
			},
		);
		onTestFinished(() => dispose());
		const orm = createOrm({ schema: definition, adapter });
		const matched = { matchInput: true } as const;
		const stored = () =>
			database
				.prepare(
					'SELECT id, code, CAST(seen AS TEXT), fixed FROM members ORDER BY id',
				)
				.all()
				.map((row) => Object.values(row));
		// The rows can set the key, and can set different columns.
		const mixed = orm
			.insert('members')
			.values([
				{ id: 9, code: 'a', fixed: true },
				{ code: 'b', seen: 9007199254740993n },
				{ id: 2, code: 'c' },
			])
			.returning(['id', 'seen'], matched);
		expect(await mixed.execute()).toStrictEqual([
			{ id: 9, seen: null },
			{ id: 10, seen: 9007199254740993n },
			{ id: 2, seen: null },
		]);
		// An update returns the row that it changed, and null when its condition is false.
		const updated = orm
			.upsert('members')
			.values([
				{ code: 'c', seen: 3n },
				{ code: 'a', seen: 4n },
				{ code: 'd', seen: 5n },
			])
			.onConflict(['code'])
			.doUpdate({ seen: 7n }, eq('fixed', false))
			.returning(['code', 'seen'], matched);
		expect(await updated.execute()).toStrictEqual([
			{ code: 'c', seen: 7n },
			null,
			{ code: 'd', seen: 5n },
		]);
		const before = stored();
		expect(before).toContainEqual([9, 'a', null, 1]);
		expect(() =>
			orm
				.upsert('members')
				.values([{ code: 'a' }, { code: 'b' }])
				.onConflict(['code'])
				.doUpdate({ code: 'q' })
				.returning(['code'], matched)
				.dump(),
		).toThrow('cannot assign a conflict key column');
		// Without assignments, an update takes the proposed values.
		const implied = (codes: readonly string[]) =>
			orm
				.upsert('members')
				.values(codes.map((code, index) => ({ code, seen: BigInt(index) })))
				.onConflict(['code'])
				.doUpdate()
				.returning(['code', 'seen'], matched);
		// SQLite writes the first input before the last one fails, and undoes it.
		database.exec(`CREATE TRIGGER stopped BEFORE INSERT ON members WHEN new.code = 'stopped'
			BEGIN SELECT RAISE(FAIL, 'stopped here'); END`);
		await expect(implied(['d', 'new', 'stopped']).execute()).rejects.toThrow(
			'stopped here',
		);
		// A repeated key is refused before the first input is written.
		await expect(implied(['stopped', 'd', 'd']).execute()).rejects.toThrow(
			'Multiple DO UPDATE rows repeat a conflict key.',
		);
		expect(() =>
			orm
				.upsert('members')
				.values([{ code: 'd', seen: 1n }, { code: 'f' }])
				.onConflict(['code'])
				.doNothing()
				.returning(['code'], matched)
				.dump(),
		).toThrow('row 1 lacks k');
		expect(stored()).toStrictEqual(before);
		expect(await implied(['new', 'd']).execute()).toStrictEqual([
			{ code: 'new', seen: 0n },
			{ code: 'd', seen: 1n },
		]);
		await orm.delete('members').where(eq('code', 'new')).execute();
		await orm
			.update('members')
			.set({ seen: 5n })
			.where(eq('code', 'd'))
			.execute();
		const ignored = [{ code: 'e' }, { code: 'blocked' }];
		await expect(
			orm
				.insert('members')
				.values(ignored)
				.returning(['id'], matched)
				.execute(),
		).rejects.toThrow(
			'returning({ matchInput }): input row 2 has no inserted row. A trigger or a conflict rule of the table ignored it.',
		);
		expect(stored()).toStrictEqual(before);
		// The writes of a transaction survive a write in it that fails.
		await orm.transaction(async (tx) => {
			await tx.insert('members').values({ code: 'kept' }).execute();
			await expect(
				tx
					.insert('members')
					.values(ignored)
					.returning(['id'], matched)
					.execute(),
			).rejects.toThrow('input row 2 has no inserted row');
			expect(
				await tx
					.upsert('members')
					.values([{ code: 'kept' }, { code: 'last' }, { code: 'last' }])
					.onConflict(['code'])
					.doNothing()
					.returning(['code'], matched)
					.execute(),
			).toStrictEqual([null, { code: 'last' }, null]);
		});
		expect(stored().map(([, code]) => code)).toStrictEqual([
			'c',
			'a',
			'b',
			'd',
			'kept',
			'last',
		]);
		// The table needs no generated key.
		const rooms = orm
			.insert('rooms')
			.values([{ code: 'z' }, { code: 'y' }])
			.returning(['code'], matched);
		expect(await rooms.execute()).toStrictEqual([{ code: 'z' }, { code: 'y' }]);
		const keyed = (codes: readonly string[], target = orm) =>
			target
				.upsert('rooms')
				.values(codes.map((code) => ({ code })))
				.onConflict(['code'])
				.doNothing()
				.returning(['code'], matched)
				.execute();
		expect(await keyed(['z', 'x'])).toStrictEqual([null, { code: 'x' }]);
		if (mode === 'worker') return;
		// Nothing can undo the first write, so none is made.
		const unjournaled = new DatabaseSync(':memory:', { defensive: false });
		onTestFinished(() => unjournaled.close());
		for (const statement of generateDDL(definition.model))
			unjournaled.exec(statement);
		unjournaled.exec('PRAGMA journal_mode = off');
		const unsafe = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(unjournaled),
		});
		const attempts = () => [
			unsafe
				.insert('rooms')
				.values([{ code: 'z' }, { code: 'y' }])
				.returning(['code'], matched)
				.execute(),
			keyed(['z', 'y'], unsafe),
		];
		for (const attempt of attempts())
			await expect(attempt).rejects.toThrow('under journal_mode = off');
		// A trigger can write in another database of the connection.
		unjournaled.exec(
			'CREATE TEMP TABLE audit (code TEXT); PRAGMA main.journal_mode = memory; PRAGMA temp.journal_mode = off',
		);
		for (const attempt of attempts())
			await expect(attempt).rejects.toThrow('under journal_mode = off');
		expect(await unsafe.select('rooms').all()).toStrictEqual([]);
	},
);

test('executes a mixed insert with one worker exchange and preserves typed cells', async () => {
	const definition = schema({
		inventory: {
			id: { type: 'integer', primaryKey: true },
			tag: 'text',
			note: { type: 'text', nullable: true },
			attachment: { type: 'string', dbType: 'bytea', nullable: true },
		},
	});
	for (const mode of ['direct', 'worker'] as const) {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE inventory (id INTEGER PRIMARY KEY, tag TEXT UNIQUE ON CONFLICT IGNORE,
				note TEXT DEFAULT 'live', attachment BLOB);
		`),
		);
		const orm = createOrm({ schema: definition, adapter: fixture.adapter });
		const transport = vi.spyOn(Worker.prototype, 'postMessage');
		try {
			const rows = Array.from({ length: 1_000 }, (_, id) => ({
				id,
				tag: `row-${999 - id}`,
				...(id % 2 ? { note: null, attachment: Buffer.from([42]) } : {}),
			}));
			const batch = orm
				.insert('inventory')
				.values(rows)
				.returning(['id', 'tag', 'note', 'attachment']);
			expect(await batch.execute()).toStrictEqual(
				rows.map(({ id, tag }) => ({
					id,
					tag,
					note: id % 2 ? null : 'live',
					attachment: id % 2 ? Buffer.from([42]) : null,
				})),
			);
			const exchanges = () =>
				transport.mock.calls.map(([message]) => [
					message.command,
					message.args[1]?.kind,
					message.args[1]?.steps?.length,
				]);
			expect(exchanges()).toStrictEqual(
				mode === 'worker' ? [['statement', 'mixed-insert', 1_000]] : [],
			);
			transport.mockClear();
			const counted = orm.insert('inventory').values([
				{ id: 1000, tag: 'new' },
				{ id: 1001, tag: 'row-999', note: null },
				{ id: 1002, tag: 'other' },
			]);
			expect(await counted.affectedRows()).toBe(2);
			expect(exchanges()).toStrictEqual(
				mode === 'worker' ? [['statement', 'mixed-insert', 3]] : [],
			);
			expect(
				await orm
					.select('inventory')
					.where(gte('id', 1000))
					.orderBy('id')
					.all(),
			).toStrictEqual([
				{ id: 1000, tag: 'new', note: 'live', attachment: null },
				{ id: 1002, tag: 'other', note: 'live', attachment: null },
			]);
		} finally {
			transport.mockRestore();
			await fixture.dispose();
		}
	}
});

test.each([
	'compiled write',
	'mixed returning insert',
	'managed commit',
	'raw commit',
	'raw read',
] as const)(
	'reports the unknown outcome when the worker loses the acknowledgement of a %s',
	async (operation) => {
		const fixture = await connectionFixture('worker', createTable);
		const orm = createOrm({
			schema: schema({
				employees: {
					id: { type: 'integer', primaryKey: true },
					name: { type: 'text', default: "'New'" },
				},
			}),
			adapter: fixture.adapter,
		});
		const arrived = latch();
		const readSql = 'SELECT id, name FROM employees';
		const send = Worker.prototype.postMessage;
		const emit = Worker.prototype.emit;
		let acknowledgement: { worker: Worker; id: number } | undefined;
		const transport = vi
			.spyOn(Worker.prototype, 'postMessage')
			.mockImplementation(function (this: Worker, message, ...args) {
				if (
					(operation === 'managed commit' && message.command === 'commit') ||
					(message.command === 'statement' &&
						(operation === 'compiled write' ||
							(operation === 'mixed returning insert' &&
								message.args[1].kind === 'mixed-insert') ||
							message.args[1].sql ===
								(operation === 'raw read' ? readSql : 'COMMIT')))
				) {
					acknowledgement = { worker: this, id: message.id };
				}
				return send.call(this, message, ...args);
			});
		const receiver = vi
			.spyOn(Worker.prototype, 'emit')
			.mockImplementation(function (this: Worker, event, ...args) {
				if (
					event === 'message' &&
					acknowledgement?.worker === this &&
					args[0]?.kind === 'result' &&
					args[0].id === acknowledgement.id
				) {
					arrived.release();
					return true;
				}
				return emit.call(this, event, ...args);
			});
		try {
			const row = { id: 1, name: 'Ada' };
			const managed = (raw: boolean) =>
				orm.transaction(async (tx) => {
					await tx.insert('employees').values(row).execute();
					if (raw) await tx.sql('COMMIT').execute();
				});
			const perform = {
				'compiled write': () => orm.insert('employees').values(row).execute(),
				'mixed returning insert': () =>
					orm
						.insert('employees')
						.values([row, { id: 2 }])
						.returning(['id', 'name'])
						.execute(),
				'managed commit': () => managed(false),
				'raw commit': () => managed(true),
				'raw read': () => orm.sql(readSql).all(),
			}[operation]();
			const result = Promise.allSettled([perform]);
			const intercepted = await Promise.race([
				arrived.ready.then(() => true),
				perform.then(() => false),
				setTimeout(1000, false),
			]);
			if (!intercepted)
				throw new Error('Expected the acknowledgement to be intercepted.');
			if (!acknowledgement)
				throw new Error('Expected a worker acknowledgement.');
			const stored = {
				'compiled write': [row],
				'mixed returning insert': [row, { id: 2, name: 'New' }],
				'managed commit': [row],
				'raw commit': [row],
				'raw read': [],
			}[operation];
			expect(fixture.database.prepare(readSql).all()).toEqual(stored);
			await acknowledgement.worker.terminate();
			expect(await result).toEqual([
				{
					status: 'rejected',
					reason: expect.objectContaining({
						message: expect.stringContaining(
							operation === 'raw read' || operation === 'raw commit'
								? 'The outcome of the raw statement is unknown.'
								: 'The commit outcome is unknown.',
						),
					}),
				},
			]);
		} finally {
			await acknowledgement?.worker.terminate();
			transport.mockRestore();
			receiver.mockRestore();
			await fixture.dispose().catch(() => undefined);
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'measures caller timer progress during a long %s ORM statement',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
		CREATE VIEW readings AS WITH RECURSIVE numbers(n) AS (
			SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1000000
		) SELECT sum(n) AS total FROM numbers;
	`),
		);
		try {
			const orm = createOrm({
				schema: schema({ readings: { total: 'bigint' } }),
				adapter: fixture.adapter,
			});
			await orm.select('readings').first();
			const statement = orm.select('readings').first();
			const first = await Promise.race([
				statement.then(() => 'statement'),
				setTimeout(10, 'timer'),
			]);
			expect(await statement).toStrictEqual({ total: 500000500000n });
			expect(first).toBe(mode === 'worker' ? 'timer' : 'statement');
		} finally {
			await fixture.dispose();
		}
	},
);

test.each(['direct', 'worker'] as const)(
	'releases a %s stream when a later scalar subquery returns two NULL rows',
	async (mode) => {
		const fixture = await connectionFixture(mode, (database) =>
			database.exec(`
			CREATE TABLE departments(id INTEGER PRIMARY KEY);
			CREATE TABLE employees(id INTEGER PRIMARY KEY, dep INT, slot INT, score INT, UNIQUE (dep, slot));
			INSERT INTO departments VALUES (1), (2);
			INSERT INTO employees VALUES (1, 1, NULL, 7), (2, 2, NULL, NULL), (3, 2, NULL, NULL);
		`),
		);
		try {
			const orm = createOrm({
				schema: schema({
					departments: { id: { type: 'integer', primaryKey: true } },
					employees: {
						id: 'integer',
						dep: 'integer',
						slot: { type: 'integer', nullable: true },
						score: { type: 'integer', nullable: true },
					},
				}),
				adapter: fixture.adapter,
			});
			const score = subquery('employees')
				.select('score')
				.where(eq('dep', outerRef('id')))
				.where(isNull('slot'))
				.asExpr('score');
			const query = orm
				.select('departments')
				.columns(['id', score])
				.orderBy('id');
			const stream = query.stream({ chunkSize: 1 });
			try {
				expect(await stream.next()).toStrictEqual({
					done: false,
					value: { id: 1, score: 7 },
				});
				await expect(stream.next()).rejects.toMatchObject({ code: '21000' });
				expect(
					await orm.select('departments').columns(['id']).orderBy('id').all(),
				).toStrictEqual([{ id: 1 }, { id: 2 }]);
			} finally {
				await stream.return?.();
			}
		} finally {
			await fixture.dispose();
		}
	},
);

test('preserves values, cardinality and statement errors across the SQLite worker port', async () => {
	const { createSqliteAdapter: openOwned, migrateSqlite } = await import(
		'@dbsp/adapter-sqlite'
	);
	const adapter = openOwned(':memory:');
	try {
		const definition = schema({
			documents: {
				id: { type: 'bigint', primaryKey: true },
				amount: { type: 'bigint', js: 'number' },
				body: { type: 'string', dbType: 'bytea' },
				content: 'text',
				note: { type: 'text', nullable: true },
			},
		});
		await migrateSqlite(adapter, { schema: definition });
		const orm = createOrm({ schema: definition, adapter });
		const id = 9223372036854775807n;
		const body = Buffer.from([0, 1, 128, 255]);
		const content = 'aé漢😀'.repeat(250_000);
		const input = { id, amount: 12n, body, content, note: null };
		expect(await orm.insert('documents').values(input).affectedRows()).toBe(1);
		await expect(
			orm.insert('documents').values(input).execute(),
		).rejects.toMatchObject({
			code: 'ERR_SQLITE_ERROR',
			errcode: 1555,
			errstr: 'constraint failed',
			message: 'UNIQUE constraint failed: documents.id',
		});
		const rows = await orm.select('documents').all();
		expect(rows).toStrictEqual([{ id, amount: 12, body, content, note: null }]);
	} finally {
		await adapter.close();
	}
});

test('reports the native writer timeout and leaves the worker usable', async () => {
	const fixture = await connectionFixture('worker', createTable);
	const { owned, database } = fixture;
	if (!owned) throw new Error('Expected an owned adapter.');
	const orm = createOrm({ schema: employees, adapter: owned });
	try {
		await orm.sql('PRAGMA busy_timeout = 17').execute();
		const enter = vi.fn();
		await expect(
			orm.transaction(enter, { statementTimeoutMs: 20 }),
		).rejects.toThrow(
			'SQLite cannot use transaction option "statementTimeoutMs"',
		);
		expect(enter).not.toHaveBeenCalled();
		database.exec('BEGIN IMMEDIATE');
		const started = performance.now();
		const work = orm.transaction(
			async (tx) => {
				await tx
					.insert('employees')
					.values({ id: 1, name: 'Blocked' })
					.execute();
			},
			{ lockTimeoutMs: 40 },
		);
		await expect(work).rejects.toMatchObject({
			message:
				'Could not acquire the SQLite writer within lockTimeoutMs (40). Another connection holds it.',
			cause: { code: 'ERR_SQLITE_ERROR', errcode: 5 },
		});
		expect(performance.now() - started).toBeGreaterThanOrEqual(35);
		database.exec('ROLLBACK');
		expect(await orm.sql('PRAGMA busy_timeout').all()).toEqual([
			{ timeout: 17n },
		]);
		database.exec('BEGIN IMMEDIATE');
		const releasing = setTimeout(50).then(() => database.exec('ROLLBACK'));
		try {
			await orm.transaction(
				(tx) => tx.insert('employees').values({ id: 2, name: 'Ada' }).execute(),
				{ lockTimeoutMs: 2000 },
			);
		} finally {
			await releasing;
		}
		expect(await orm.sql('PRAGMA busy_timeout').all()).toEqual([
			{ timeout: 17n },
		]);
		expect(await orm.select('employees').all()).toStrictEqual([
			{ id: 2, name: 'Ada' },
		]);
	} finally {
		if (database.isTransaction) database.exec('ROLLBACK');
		await fixture.dispose();
	}
});

test('rejects the root commit when cleanup of a failed returning write fails', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec('CREATE TABLE employees(id INT PRIMARY KEY, amount BIGINT)');
		const orm = createOrm({
			schema: returnedIntegers,
			adapter: createSqliteAdapter(database),
		});
		const original = database.exec.bind(database);
		const cleanupFailure = new Error('Savepoint rollback failed');
		const exec = vi.spyOn(database, 'exec').mockImplementation((sql) => {
			if (sql.startsWith('ROLLBACK TO ')) throw cleanupFailure;
			original(sql);
		});
		const failure = {
			message: 'SQLite savepoint cleanup failed.',
			errors: [
				expect.objectContaining({
					message: expect.stringContaining('outside Number.MAX_SAFE_INTEGER'),
				}),
				cleanupFailure,
			],
		};
		try {
			await expect(
				orm.transaction(async (tx) => {
					await tx.insert('employees').values({ id: 1, amount: 5n }).execute();
					await expect(
						tx
							.insert('employees')
							.values({ id: 2, amount: 9223372036854775807n })
							.returning(['amount'])
							.execute(),
					).rejects.toMatchObject(failure);
				}),
			).rejects.toMatchObject(failure);
		} finally {
			exec.mockRestore();
		}
		expect(await orm.select('employees').all()).toStrictEqual([]);
	} finally {
		database.close();
	}
});

test.each(['direct', 'worker'] as const)(
	'decodes included values only for retained %s cursor rows',
	async (mode) => {
		const id = { type: 'integer', primaryKey: true } as const;
		const definition = schema({
			parents: { id },
			children: {
				id,
				parent_id: ref('parents', { inverse: 'children' }),
				wide: { type: 'bigint', js: 'number' },
			},
		});
		const fixture = await connectionFixture(mode, (database) => {
			database.exec(`CREATE TABLE parents (id INTEGER PRIMARY KEY);
			CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents, wide INTEGER);
			INSERT INTO parents VALUES (1), (2);
			INSERT INTO children VALUES (10, 1, 1), (20, 2, 9007199254740993);`);
		});
		onTestFinished(() => fixture.dispose());
		const received = vi.fn();
		let effectiveZero = false;
		const orm = createOrm({
			schema: definition,
			adapter: fixture.adapter,
			hooks: createHookManager()
				.beforeQuery((context) => {
					if (effectiveZero)
						return { ...context, intent: { ...context.intent, limit: 0 } };
				})
				.afterQuery((_context, rows) => {
					received(rows);
				}),
		});
		const query = orm.select('parents').orderBy('id').include('children');
		const zero = await query.where(eq('id', 2)).cursorPaginate({ limit: 0 });
		expect(zero).toStrictEqual({
			data: [],
			hasPrevPage: false,
			hasNextPage: true,
			prevCursor: null,
			nextCursor: null,
		});
		expect(await query.where(eq('id', 3)).cursorPaginate({ limit: 0 })).toEqual(
			{
				...zero,
				hasNextPage: false,
			},
		);
		expect(received.mock.calls).toStrictEqual([[[]], [[]]]);
		received.mockClear();
		effectiveZero = true;
		for (const limit of [0, 2]) {
			expect(await query.cursorPaginate({ limit })).toStrictEqual({
				data: [],
				hasPrevPage: false,
				hasNextPage: false,
				prevCursor: null,
				nextCursor: null,
			});
		}
		expect(received.mock.calls).toStrictEqual([[[]], [[]]]);
		effectiveZero = false;
		received.mockClear();
		const first = await query.cursorPaginate({ limit: 1 });
		expect(first).toStrictEqual({
			data: [{ id: 1, children: [{ id: 10, parent_id: 1, wide: 1 }] }],
			hasPrevPage: false,
			hasNextPage: true,
			prevCursor: null,
			nextCursor: Buffer.from('{"id":1}').toString('base64'),
		});
		expect(received.mock.calls).toStrictEqual([[first.data]]);
		await expect(
			query.cursorPaginate({ limit: 1, cursor: first.nextCursor }),
		).rejects.toThrow('outside Number.MAX_SAFE_INTEGER');
		expect(received).toHaveBeenCalledOnce();
	},
);

test('resumes across the decimal point-width boundary at both declared scales', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE prices (id INTEGER PRIMARY KEY, category INTEGER NOT NULL, fixed decimal_text(8,2) NOT NULL, exact decimal_text NOT NULL);
		INSERT INTO prices VALUES (3, 1, '2.00', '2'), (2, 1, '10.00', '10'), (1, 1, '11.00', '11');`);
	const definition = schema({
		prices: {
			id: { type: 'integer', primaryKey: true },
			category: { type: 'integer', nullable: false },
			fixed: { type: 'decimal', dbType: 'numeric(8,2)', nullable: false },
			exact: { type: 'decimal', nullable: false },
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	for (const [field, token] of [
		['fixed', '{"category":1,"fixed":"2.00","id":3}'],
		['exact', '{"category":1,"exact":"2","id":3}'],
	] as const) {
		const query = orm
			.select('prices')
			.columns(['id'])
			.orderBy('category')
			.orderBy(field)
			.orderBy('id');
		const first = await query.cursorPaginate({ limit: 1 });
		expect(first.data).toStrictEqual([{ id: 3 }]);
		expect(first.nextCursor).toBe(Buffer.from(token).toString('base64'));
		expect(
			(await query.cursorPaginate({ limit: 1, cursor: first.nextCursor })).data,
		).toStrictEqual([{ id: 2 }]);
	}
});

test('seeks to a deep cursor using the SQLite primary-key index', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY);
		WITH RECURSIVE sequence(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM sequence WHERE id < 100000)
		INSERT INTO events SELECT id FROM sequence;`);
	const adapter = createSqliteAdapter(database);
	const model = schema({
		events: { id: { type: 'integer', primaryKey: true } },
	});
	const orm = createOrm({ schema: model, adapter });
	const events = orm.select('events').columns(['id']).orderBy('id');
	const prefix = await events.cursorPaginate({ limit: 19980 });
	expect(prefix.data).toHaveLength(19980);
	expect(prefix.data.at(-1)).toStrictEqual({ id: 19980 });
	expect(prefix.nextCursor).toBe(
		Buffer.from('{"id":19980}').toString('base64'),
	);
	const prepare = database.prepare.bind(database);
	const stepped = vi.fn();
	const prepared = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
		const statement = prepare(sql);
		const run = statement.all.bind(statement);
		vi.spyOn(statement, 'all').mockImplementation((...bindings) => {
			const rows = Reflect.apply(run, undefined, bindings);
			stepped(statement.sourceSQL, bindings, rows.at(-1));
			return rows;
		});
		return statement;
	});
	test.onTestFinished(() => prepared.mockRestore());
	const resumed = await events.cursorPaginate({
		limit: 20,
		cursor: prefix.nextCursor,
	});
	expect(resumed.data.map(({ id }) => id)).toStrictEqual([
		19981, 19982, 19983, 19984, 19985, 19986, 19987, 19988, 19989, 19990, 19991,
		19992, 19993, 19994, 19995, 19996, 19997, 19998, 19999, 20000,
	]);
	expect(resumed.hasNextPage).toBe(true);
	expect(resumed.hasPrevPage).toBe(true);
	const sql =
		'SELECT "events"."id" AS "__dbsp_cursor_0", "events"."id" FROM "main"."events" WHERE "events"."id" > $1 ORDER BY "events"."id" ASC NULLS LAST LIMIT 21';
	expect(stepped.mock.calls).toStrictEqual([
		[sql, [{ $1: 19980n }], [20001n, 20001n]],
	]);
	const [submittedSql, bindings] = stepped.mock.calls[0]!;
	const plan = prepare(`EXPLAIN QUERY PLAN ${submittedSql}`).all(bindings[0]);
	expect(plan.map(({ detail }) => detail)).toStrictEqual([
		'SEARCH main.events USING INTEGER PRIMARY KEY (rowid>?)',
	]);
});

test('counts a locked page only after its standalone writer has been released', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	database.exec("INSERT INTO employees VALUES (1, 'Ready'), (2, 'Done')");
	const sawCount = vi.fn();
	const steppedCount = vi.fn();
	const prepare = database.prepare.bind(database);
	const prepared = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
		const statement = prepare(sql);
		if (sql.startsWith('SELECT "count"(*) AS "_count"')) {
			const run = statement.all.bind(statement);
			vi.spyOn(statement, 'all').mockImplementation((...bindings) => {
				steppedCount(database.isTransaction);
				return Reflect.apply(run, undefined, bindings);
			});
		}
		return statement;
	});
	test.onTestFinished(() => prepared.mockRestore());
	const hooks = createHookManager().beforeQuery(({ intent }) => {
		if (intent.limit !== undefined) return;
		sawCount(database.isTransaction);
		database.exec('BEGIN IMMEDIATE; ROLLBACK;');
	});
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
		hooks,
	});
	await expect(
		orm.transaction(
			(tx) =>
				tx
					.select('employees')
					.orderBy('id')
					.forUpdate()
					.paginate({ perPage: 1 }),
			{ readOnly: true },
		),
	).rejects.toThrow('Use a writable SQLite transaction for forUpdate()');
	expect(sawCount).not.toHaveBeenCalled();
	const page = await orm
		.select('employees')
		.orderBy('id')
		.forUpdate()
		.paginate({ perPage: 1 });
	expect(page).toStrictEqual({
		data: [{ id: 1, name: 'Ready' }],
		pagination: {
			page: 1,
			perPage: 1,
			total: 2,
			totalPages: 2,
			hasNextPage: true,
			hasPrevPage: false,
		},
	});
	expect(sawCount.mock.calls).toStrictEqual([[false]]);
	expect(steppedCount.mock.calls).toStrictEqual([[false]]);
});

test('keeps a compiled lock out of read-only scopes and releases the standalone writer', async () => {
	const database = openSqliteDatabase();
	const warning = vi.spyOn(console, 'warn');
	try {
		createTable(database);
		database.exec("INSERT INTO employees VALUES (1, 'Ready')");
		const adapter = createSqliteAdapter(database);
		const orm = createOrm({ schema: employees, adapter });
		const read = orm
			.select('employees')
			.orderBy('id')
			.limit(1)
			.forUpdate()
			.noWait();
		const compiled = adapter.compile(read.plan(), { model: employees.model });
		expect(compiled.sql).toBe(
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST LIMIT 1',
		);
		expect(compiled.parameters).toStrictEqual([]);
		const prepare = vi.spyOn(database, 'prepare');
		await expect(
			adapter.transaction(
				(tx) => tx.transaction((child) => child.execute(compiled)),
				{ readOnly: true },
			),
		).rejects.toThrow('Use a writable SQLite transaction for forUpdate()');
		expect(prepare).not.toHaveBeenCalledWith(compiled.sql);

		for (const queryOnly of [0, 1]) {
			database.exec(`PRAGMA query_only = ${queryOnly}`);
			const exec = vi.spyOn(database, 'exec');
			prepare.mockClear();
			try {
				await expect(read.explain()).resolves.toEqual(
					expect.stringMatching(/\S/),
				);
				expect(prepare).toHaveBeenCalledWith(
					`EXPLAIN QUERY PLAN ${compiled.sql}`,
				);
				expect(prepare).not.toHaveBeenCalledWith(
					'DELETE FROM "main"."employees" WHERE 0',
				);
				expect(exec).not.toHaveBeenCalled();
			} finally {
				exec.mockRestore();
			}
		}
		await expect(read.all()).rejects.toThrow(
			'Use a writable SQLite connection for forUpdate()',
		);
		expect(prepare).not.toHaveBeenCalledWith(compiled.sql);
		database.exec('PRAGMA query_only = OFF');

		const exec = vi.spyOn(database, 'exec');
		expect(await read.all()).toStrictEqual([{ id: 1, name: 'Ready' }]);
		expect(exec.mock.calls.map(([sql]) => sql)).toContain('BEGIN IMMEDIATE');
		expect(exec.mock.calls.at(-1)).toStrictEqual(['COMMIT']);
		expect(database.isTransaction).toBe(false);
		expect(await read.all()).toStrictEqual([{ id: 1, name: 'Ready' }]);
		expect(
			prepare.mock.calls.filter(
				([sql]) => sql === 'DELETE FROM "main"."employees" WHERE 0',
			),
		).toStrictEqual([['DELETE FROM "main"."employees" WHERE 0']]);
		// One warning each: plan(), two explain(), which take no lock, and three all().
		expect(warning.mock.calls).toStrictEqual(
			Array(6).fill([
				'[dbsp] This read takes a lock. The lock of this read ends with the read, or when its stream closes.',
			]),
		);
		warning.mockClear();
		await orm.transaction((tx) =>
			tx.select('employees').orderBy('id').limit(1).forUpdate().all(),
		);
		expect(warning).not.toHaveBeenCalled();
		await expect(
			orm.select('employees').distinct().forUpdate().all(),
		).rejects.toThrow('Use forUpdate() without DISTINCT or DISTINCT ON');
		database.exec(
			"DROP TABLE employees; CREATE VIEW employees AS SELECT 1 id, 'Ready' name",
		);
		prepare.mockClear();
		await expect(read.all()).rejects.toThrow(
			'SQLite cannot lock table "employees" with forUpdate().',
		);
		expect(prepare).not.toHaveBeenCalledWith(compiled.sql);
	} finally {
		warning.mockRestore();
		database.close();
	}
});

test('refuses locking reads on a read-only WAL handle before preparing the SELECT', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-lock-'));
	const path = join(directory, 'employees.sqlite');
	const writer = openSqliteDatabase(path);
	let database: DatabaseSync | undefined;
	try {
		writer.exec('PRAGMA journal_mode = WAL');
		createTable(writer);
		writer.exec("INSERT INTO employees VALUES (1, 'Ready')");
		database = new DatabaseSync(path, { readOnly: true });
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const unlocked = orm.select('employees').orderBy('id');
		const read = unlocked.forUpdate();
		const { sql } = read.dump();
		expect(sql).toBe(
			'SELECT "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(await unlocked.all()).toStrictEqual([{ id: 1, name: 'Ready' }]);

		const prepare = vi.spyOn(database, 'prepare');
		await expect(read.all()).rejects.toThrow(
			'Use a writable SQLite connection for forUpdate()',
		);
		await expect(
			orm.transaction((tx) =>
				tx.select('employees').orderBy('id').forUpdate().all(),
			),
		).rejects.toThrow('Use a writable SQLite connection for forUpdate()');
		expect(prepare).not.toHaveBeenCalledWith(sql);
		expect(
			prepare.mock.calls.filter(([statement]) =>
				statement.startsWith('DELETE'),
			),
		).toStrictEqual([['DELETE FROM "main"."employees" WHERE 0']]);
		expect(database.isTransaction).toBe(false);
		writer.exec("INSERT INTO employees VALUES (2, 'Claimable')");
		expect(await unlocked.all()).toStrictEqual([
			{ id: 1, name: 'Ready' },
			{ id: 2, name: 'Claimable' },
		]);
	} finally {
		database?.close();
		writer.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

const nullableText = { type: 'text', nullable: true } as const;
const notes = schema({
	notes: { id: { type: 'integer', primaryKey: true }, body: nullableText },
	kept: { id: { type: 'integer', primaryKey: true }, body: nullableText },
});
const createNotes = `
	CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
	CREATE TABLE kept (id INTEGER PRIMARY KEY, body TEXT);
`;
const openTransfer = 'An exportCsv() or importCsv() is open';
const endedScope = 'This SQLite transaction has ended.';
const unawaited = 'Await SQLite transaction work before returning';

const notesOrm = (adapter: Adapter<unknown>) =>
	createOrm({ schema: notes, adapter });
type NotesOrm = Pick<
	ReturnType<typeof notesOrm>,
	'select' | 'tables' | 'transaction'
>;

function csvFile(...chunks: string[]): Uint8Array[] {
	return chunks.map((chunk) => Buffer.from(chunk));
}

async function csvText(source: AsyncIterable<Uint8Array>): Promise<string> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of source) chunks.push(chunk);
	return Buffer.concat(chunks).toString();
}

/** What a native statement gives, integers as bigint. */
function nativeRows(database: DatabaseSync, sql: string): unknown[] {
	const statement = database.prepare(sql);
	statement.setReadBigInts(true);
	statement.setReturnArrays(true);
	return statement.all();
}

/** The storage class of each value of a table, and the value, a blob in hexadecimal. */
function storedValues(database: DatabaseSync, table: string): unknown[] {
	const columns = database
		.prepare('SELECT name FROM pragma_table_xinfo(?)')
		.all(table)
		.map(({ name }) => `"${name}"`);
	return nativeRows(
		database,
		`SELECT ${columns.map((name) => `typeof(${name}), CASE typeof(${name}) WHEN 'blob' THEN hex(${name}) ELSE ${name} END`).join(', ')} FROM main."${table}" ORDER BY rowid`,
	);
}

/** A source that gives these chunks, then stays silent. Its `return()` does not answer. */
function silentSource(...chunks: string[]) {
	const asked = latch();
	const source = {
		/** How many times an iterator or a chunk was asked for. */
		calls: 0,
		returned: 0,
		/** Resolved once the chunks were taken and another one is asked for. */
		silent: asked.ready,
		[Symbol.asyncIterator]() {
			source.calls += 1;
			let given = 0;
			return {
				next: async (): Promise<IteratorResult<Uint8Array>> => {
					source.calls += 1;
					const chunk = chunks[given++];
					if (chunk !== undefined)
						return { done: false, value: Buffer.from(chunk) };
					asked.release();
					return new Promise(() => undefined);
				},
				return: (): Promise<IteratorResult<Uint8Array>> => {
					source.returned += 1;
					return new Promise(() => undefined);
				},
			};
		},
	};
	return source;
}

/** The iterator of an export, left at the end of the test whatever it showed. */
function openReader(file: AsyncIterable<Uint8Array>) {
	const reader = file[Symbol.asyncIterator]();
	onTestFinished(async () => {
		await reader.return?.().catch(() => undefined);
	});
	return reader;
}

/** Compare a file with its header and its records, which are in no order. */
function expectRecords(file: string, header: string, records: string[]): void {
	expect(file.slice(0, header.length)).toBe(header);
	let rest = file.slice(header.length);
	// The longest first: a record with a line end can start with another one.
	const left = [...records].sort((a, b) => b.length - a.length);
	while (left.length > 0) {
		const next = left.findIndex((record) => rest.startsWith(record));
		expect(next, `no record expected at ${rest.slice(0, 80)}`).not.toBe(-1);
		rest = rest.slice(left[next]?.length);
		left.splice(next, 1);
	}
	expect(rest).toBe('');
}

const inOrder = (rows: unknown[]) =>
	[...rows].sort((a, b) => (String(a) < String(b) ? -1 : 1));

/** A source that gives the first chunks, then waits before the last ones. */
function heldSource(first: string[], last: string[]) {
	const waiting = latch();
	const free = latch();
	onTestFinished(free.release);
	return {
		waiting: waiting.ready,
		release: free.release,
		async *[Symbol.asyncIterator]() {
			yield* csvFile(...first);
			waiting.release();
			await free.ready;
			yield* csvFile(...last);
		},
	};
}

const ids = (database: DatabaseSync, table = 'notes') =>
	nativeRows(database, `SELECT id FROM ${table} ORDER BY id`).flat();

/** A value whose class cannot be asked for. */
function unreadable(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function transferError(work: Promise<unknown>) {
	return work.then(
		(value) => {
			throw new Error(`Expected a refusal, and got ${String(value)}.`);
		},
		(error) => error,
	);
}

describe.each(['direct', 'worker'] as const)(
	'a table transfer on a %s connection',
	(mode) => {
		/** An adapter on tables that native SQL makes. */
		async function opened(sql: string, file?: true) {
			const fixture = await connectionFixture(
				mode,
				(database) => database.exec(sql),
				file && { file },
			);
			onTestFinished(() => fixture.dispose().catch(() => undefined));
			return { ...fixture, orm: notesOrm(fixture.adapter) };
		}

		describe('writes each kind of value', () => {
			const kinds = {
				id: { type: 'integer', primaryKey: true },
				whole: 'bigint',
				price: { type: 'decimal', dbType: 'numeric(12,2)' },
				ratio: { type: 'number', dbType: 'double precision' },
				yes: 'boolean',
				no: 'boolean',
				word: 'text',
				code: { type: 'string', dbType: 'varchar(20)' },
				ident: 'uuid',
				mood: { type: 'text', dbType: { enum: 'mood' } },
				day: 'date',
				clock: 'time',
				noon: 'time',
				seen: { type: 'timestamp', dbType: 'timestamp' },
				midnight: { type: 'timestamp', dbType: 'timestamp' },
				instant: 'timestamp',
				hour: 'timestamp',
				raw: { type: 'json', dbType: 'json' },
				doc: { type: 'json', dbType: 'jsonb' },
				payload: { type: 'string', dbType: 'bytea' },
				names: { type: 'text', dbType: 'text[]' },
				counts: { type: 'bigint', dbType: 'bigint[]' },
				place: { type: 'json', dbType: 'vector(2)' },
			} as const;
			const definition = schema(
				{ kinds, copies: kinds },
				undefined,
				undefined,
				{ enums: { mood: ['sad', 'glad'] } },
			);

			test('each cell is the text of the file, and comes back as the same stored value', async () => {
				const { database, adapter } = await opened(
					generateDDL(definition.model).join(';\n'),
				);
				const orm = createOrm({ schema: definition, adapter });
				await orm
					.insert('kinds')
					.values({
						id: 1,
						whole: 9007199254740993n,
						price: '1.50',
						ratio: 0.1 + 0.2,
						yes: true,
						no: false,
						word: 'é',
						code: 'B-7',
						ident: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
						mood: 'glad',
						day: '2026-02-01',
						clock: '10:00:00.123456',
						noon: '12:00:00',
						seen: '2026-02-01 10:00:00.123456',
						midnight: '2026-02-01 00:00:00',
						instant: '2026-02-01 10:00:00.123456+02',
						hour: '2026-02-01 10:00:00+02',
						raw: '{"a": 1,  "a": 12345678901234567890.10}',
						doc: '{"b":12345678901234567890.10,"b":[2]}',
						payload: Uint8Array.of(0, 255),
						names: ['a', null],
						counts: [9007199254740993n, null],
						place: [-0, 1.5],
					} as never)
					.execute();
				const before = storedValues(database, 'kinds');
				expect(before).toStrictEqual([
					[
						['integer', 1n],
						['integer', 9007199254740993n],
						['text', '1.50'],
						['real', 0.30000000000000004],
						['integer', 1n],
						['integer', 0n],
						['text', 'é'],
						['text', 'B-7'],
						['text', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
						['text', 'glad'],
						['text', '2026-02-01'],
						['text', '10:00:00.123456'],
						['text', '12:00:00.000000'],
						['text', '2026-02-01T10:00:00.123456'],
						['text', '2026-02-01T00:00:00.000000'],
						['text', '2026-02-01T08:00:00.123456Z'],
						['text', '2026-02-01T08:00:00.000000Z'],
						['text', '{"a": 1,  "a": 12345678901234567890.10}'],
						['text', '{"b":12345678901234567890.10,"b":[2]}'],
						['blob', '00FF'],
						['text', '["a",null]'],
						['text', '["9007199254740993",null]'],
						['blob', '000000800000C03F'],
					].flat(),
				]);
				const file = await csvText(orm.tables.kinds.exportCsv());
				expect(file).toBe(
					'id,whole,price,ratio,yes,no,word,code,ident,mood,day,clock,noon,seen,midnight,instant,hour,raw,doc,payload,names,counts,place\n' +
						'1,9007199254740993,1.50,0.30000000000000004,t,f,é,B-7,a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11,glad,' +
						'2026-02-01,10:00:00.123456,12:00:00,2026-02-01 10:00:00.123456,2026-02-01 00:00:00,2026-02-01 08:00:00.123456+00,2026-02-01 08:00:00+00,' +
						'"{""a"": 1,  ""a"": 12345678901234567890.10}","{""b"":12345678901234567890.10,""b"":[2]}",\\x00ff,' +
						'"[""a"",null]","[""9007199254740993"",null]","[-0,1.5]"\n',
				);
				expect(await orm.tables.copies.importCsv(csvFile(file))).toBe(1);
				expect(storedValues(database, 'copies')).toStrictEqual(before);
			});

			test('a float -0 of a column without a type is 0 in the file, and after it', async () => {
				const floats = schema({
					floats: { value: { type: 'number', dbType: 'double precision' } },
				});
				const { database, adapter } = await opened(
					'CREATE TABLE floats (value)',
				);
				const orm = createOrm({ schema: floats, adapter });
				database.prepare('INSERT INTO floats VALUES (?)').run(-0);
				expect(storedValues(database, 'floats')).toStrictEqual([['real', -0]]);
				const file = await csvText(orm.tables.floats.exportCsv());
				expect(file).toBe('value\n0\n');
				database.exec('DELETE FROM floats');
				await orm.tables.floats.importCsv(csvFile(file));
				expect(storedValues(database, 'floats')).toStrictEqual([['real', 0]]);
			});
		});

		describe('gives the same rows back', () => {
			const texts = [
				null,
				'',
				'a,b',
				'it\'s "hi"',
				'two\nlines',
				'\\.',
				'NULL',
			];
			const words = schema({ words: { word: nullableText } });
			test.each([
				[
					'the defaults',
					undefined,
					'word\n',
					[
						'\n',
						'""\n',
						'"a,b"\n',
						'"it\'s ""hi"""\n',
						'"two\nlines"\n',
						'"\\."\n',
						'NULL\n',
					],
				],
				[
					'the four options',
					{ delimiter: ';', quote: "'", nullText: 'NULL', header: false },
					'',
					[
						'NULL\n',
						'\n',
						'a,b\n',
						"'it''s \"hi\"'\n",
						"'two\nlines'\n",
						"'\\.'\n",
						"'NULL'\n",
					],
				],
			])('with %s', async (_case, options, header, expected) => {
				const { database, adapter } = await opened(
					'CREATE TABLE words (word TEXT)',
				);
				const orm = createOrm({ schema: words, adapter });
				const insert = database.prepare('INSERT INTO words VALUES (?)');
				for (const text of texts) insert.run(text);
				const file = await csvText(orm.tables.words.exportCsv(options));
				expectRecords(file, header, expected);
				database.exec('DELETE FROM words');
				expect(await orm.tables.words.importCsv(csvFile(file), options)).toBe(
					7,
				);
				expect(
					inOrder(nativeRows(database, 'SELECT word FROM words').flat()),
				).toStrictEqual(inOrder(texts));
			});

			const pairs = schema({
				pairs: { word: nullableText, note: nullableText },
			});
			test.each([
				[
					'the defaults',
					undefined,
					'word,note\n',
					['a;b,\n', 'it\'s,""\n', '"c,d",NULL\n'],
				],
				[
					'the four options',
					{ delimiter: ';', quote: "'", nullText: 'NULL', header: false },
					'',
					["'a;b';NULL\n", "'it''s';\n", "c,d;'NULL'\n"],
				],
			])(
				'in two columns, with %s',
				async (_case, options, header, expected) => {
					const { database, adapter } = await opened(`
					CREATE TABLE pairs (word TEXT, note TEXT);
					INSERT INTO pairs VALUES ('a;b', NULL), ('it''s', ''), ('c,d', 'NULL');
				`);
					const orm = createOrm({ schema: pairs, adapter });
					const before = storedValues(database, 'pairs');
					const file = await csvText(orm.tables.pairs.exportCsv(options));
					expectRecords(file, header, expected);
					database.exec('DELETE FROM pairs');
					expect(await orm.tables.pairs.importCsv(csvFile(file), options)).toBe(
						3,
					);
					expect(inOrder(storedValues(database, 'pairs'))).toStrictEqual(
						inOrder(before),
					);
				},
			);
		});

		describe('reads the columns by name', () => {
			test('values go to their columns, and a column that the file lacks gets its default', async () => {
				const { database, orm } = await opened(
					"CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT DEFAULT 'none')",
				);
				expect(
					await orm.tables.notes.importCsv(csvFile('body,id\nfirst,7\n')),
				).toBe(1);
				expect(await orm.tables.notes.importCsv(csvFile('id\n8\n'))).toBe(1);
				expect(storedValues(database, 'notes')).toStrictEqual([
					['integer', 7n, 'text', 'first'],
					['integer', 8n, 'text', 'none'],
				]);
			});

			test.each([
				['a table of generateDDL()', generateDDL(notes.model).join(';\n')],
				[
					'a table whose column can convert a value',
					'CREATE TABLE notes (id INTEGER PRIMARY KEY, body NUMERIC)',
				],
			])(
				'the count is without the row that a trigger skips, in %s',
				async (_case, tables) => {
					const { database, orm } = await opened(`
					${tables};
					CREATE TRIGGER skip BEFORE INSERT ON notes WHEN new.id = 2
					BEGIN SELECT RAISE(IGNORE); END;
				`);
					expect(
						await orm.tables.notes.importCsv(
							csvFile('id,body\n1,a\n2,b\n3,c\n'),
						),
					).toBe(2);
					expect(ids(database)).toEqual([1n, 3n]);
				},
			);

			test('the count is without the rows that a trigger writes', async () => {
				const { database, orm } = await opened(`${createNotes}
					CREATE TRIGGER audit AFTER INSERT ON notes
					BEGIN INSERT INTO kept VALUES (new.id, 'seen'); END;`);
				expect(await orm.tables.notes.importCsv(csvFile('id\n1\n2\n'))).toBe(2);
				expect(ids(database)).toEqual([1n, 2n]);
				expect(ids(database, 'kept')).toEqual([1n, 2n]);
			});

			test('a row takes the place of the one that has its key under ON CONFLICT REPLACE', async () => {
				const { database, orm } = await opened(`
					CREATE TABLE notes (id INTEGER, body TEXT, UNIQUE (id) ON CONFLICT REPLACE);
					INSERT INTO notes VALUES (1, 'old'), (2, 'kept');
				`);
				expect(
					await orm.tables.notes.importCsv(csvFile('id,body\n1,new\n')),
				).toBe(1);
				expect(
					nativeRows(database, 'SELECT id, body FROM notes ORDER BY id'),
				).toStrictEqual([
					[1n, 'new'],
					[2n, 'kept'],
				]);
			});

			test('a name that holds quotes, beside a temporary table of the same name', async () => {
				const quoted = schema({
					'say "hi"': { 'a "b"': 'integer', 'c`d': nullableText },
				});
				const { database, adapter } = await opened(
					'CREATE TABLE "say ""hi""" ("a ""b""" INTEGER, "c`d" TEXT)',
				);
				const orm = createOrm({ schema: quoted, adapter });
				await adapter.executeDDL(
					'CREATE TEMP TABLE "say ""hi""" ("a ""b""" INTEGER, "c`d" TEXT)',
				);
				const file = '"a ""b""",c`d\n1,x\n';
				expect(await orm.tables['say "hi"'].importCsv(csvFile(file))).toBe(1);
				expect(await csvText(orm.tables['say "hi"'].exportCsv())).toBe(file);
				expect(
					nativeRows(database, 'SELECT * FROM main."say ""hi"""'),
				).toStrictEqual([[1n, 'x']]);
			});

			test('a column whose declaration holds a function', async () => {
				const computed = schema({
					notes: {
						id: { type: 'integer', primaryKey: true },
						body: { type: 'text', nullable: true, default: () => 'x' },
					},
				});
				const { adapter } = await opened(createNotes);
				const orm = createOrm({ schema: computed, adapter });
				await orm.tables.notes.importCsv(csvFile('id,body\n1,a\n'));
				expect(await csvText(orm.tables.notes.exportCsv())).toBe(
					'id,body\n1,a\n',
				);
			});
		});

		test('reads a header with another line end', async () => {
			const { database, orm } = await opened(createNotes);
			await orm.tables.notes.importCsv(csvFile('id,body\n1,a\r\n2,b\r\n'));
			await orm.tables.notes.importCsv(csvFile('id,body\r\n3,c\n4,d\n'));
			expect(
				nativeRows(database, 'SELECT id, body FROM notes ORDER BY id'),
			).toStrictEqual([
				[1n, 'a'],
				[2n, 'b'],
				[3n, 'c'],
				[4n, 'd'],
			]);
		});

		describe('counts the rows of an export', () => {
			test('rowCount is the number of rows at the end, and undefined in every other state', async () => {
				const { database, orm } = await opened(createNotes);
				database.exec(
					'INSERT INTO notes WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100) SELECT i, NULL FROM n',
				);
				const file = orm.tables.notes.exportCsv();
				expect(file.rowCount).toBeUndefined();
				for await (const _chunk of file) expect(file.rowCount).toBeUndefined();
				expect(file.rowCount).toBe(1100);
				const left = orm.tables.notes.exportCsv();
				let chunks = 0;
				for await (const _chunk of left) if (++chunks === 2) break;
				expect(chunks).toBe(2);
				expect(left.rowCount).toBeUndefined();
				for (const read of [file, left])
					expect(() => read[Symbol.asyncIterator]()).toThrow(
						'An export can be read once.',
					);
			});

			test('an empty table gives its header, or no byte, and 0', async () => {
				const { orm } = await opened(createNotes);
				const file = orm.tables.notes.exportCsv();
				expect(await csvText(file)).toBe('id,body\n');
				expect(file.rowCount).toBe(0);
				const bare = orm.tables.notes.exportCsv({ header: false });
				const chunks: Uint8Array[] = [];
				for await (const chunk of bare) chunks.push(chunk);
				expect(chunks).toEqual([]);
				expect(bare.rowCount).toBe(0);
				expect(
					await orm.tables.notes.importCsv(chunks, { header: false }),
				).toBe(0);
			});
		});

		test('leaves the key counter to the table', async () => {
			const keyed = schema({
				notes: {
					id: { type: 'integer', primaryKey: true, autoIncrement: true },
					body: nullableText,
				},
			});
			const { database, adapter } = await opened(
				generateDDL(keyed.model).join(';\n'),
			);
			const orm = createOrm({ schema: keyed, adapter });
			database.exec("INSERT INTO notes VALUES (90, 'old')");
			await orm.transaction(async (tx) => {
				await tx.tables.notes.truncate();
				await tx.tables.notes.importCsv(csvFile('id\n3\n'));
			});
			database.exec("INSERT INTO notes (body) VALUES ('next')");
			expect(ids(database)).toEqual([3n, 91n]);
		});

		describe('keeps the connection to itself', () => {
			/** Ask for a statement, a second transfer and a transaction. */
			async function refusedAtOnce(orm: NotesOrm) {
				const errors = await Promise.all(
					[
						orm.select('kept').all(),
						csvText(orm.tables.kept.exportCsv()),
						orm.tables.kept.importCsv(csvFile('id\n1\n')),
						orm.transaction(async () => undefined),
					].map(transferError),
				);
				for (const error of errors)
					expect(error.message).toContain(openTransfer);
			}
			test('not before the first read of an export', async () => {
				const { orm } = await opened(createNotes);
				const reader = openReader(orm.tables.notes.exportCsv());
				await orm.insert('notes').values({ id: 1 }).execute();
				const chunks: Uint8Array[] = [];
				for (;;) {
					const { done, value } = await reader.next();
					if (done) break;
					chunks.push(value);
				}
				expect(Buffer.concat(chunks).toString()).toBe('id,body\n1,\n');
			});

			test('against the outside, while a transfer of a transaction waits', async () => {
				const { orm } = await opened(createNotes);
				const queued = latch();
				const free = latch();
				onTestFinished(free.release);
				const owner = orm.transaction(async (tx) => {
					const before = tx.transaction(() => free.ready);
					const imported = tx.tables.notes.importCsv(csvFile('id\n1\n'));
					queued.release();
					await before;
					return imported;
				});
				await queued.ready;
				await refusedAtOnce(orm);
				free.release();
				expect(await owner).toBe(1);
			});

			test('from the first tick of an export to its end', async () => {
				const { database, orm } = await opened(createNotes);
				database.exec('INSERT INTO notes VALUES (1, NULL)');
				const reader = openReader(orm.tables.notes.exportCsv());
				const first = reader.next();
				const early = refusedAtOnce(orm);
				await first;
				await early;
				await refusedAtOnce(orm);
				expect(Buffer.from((await reader.next()).value).toString()).toBe(
					'1,\n',
				);
				expect((await reader.next()).done).toBe(true);
				expect(await orm.select('kept').all()).toEqual([]);
			});

			test('from the call of an import to its end', async () => {
				const { database, orm } = await opened(createNotes);
				const source = heldSource(['id\n', '1\n'], ['2\n']);
				const imported = orm.tables.notes.importCsv(source);
				await refusedAtOnce(orm);
				await source.waiting;
				await refusedAtOnce(orm);
				source.release();
				expect(await imported).toBe(2);
				expect(ids(database)).toEqual([1n, 2n]);
			});

			test('a statement outside is refused while a transfer of a transaction waits', async () => {
				const { orm } = await opened(createNotes);
				await orm.transaction(async (tx) => {
					const before = tx.select('kept').all();
					const imported = tx.tables.notes.importCsv(csvFile('id\n1\n'));
					await expect(tx.select('kept').all()).rejects.toThrow(openTransfer);
					expect(await before).toEqual([]);
					expect(await imported).toBe(1);
				});
			});

			if (mode === 'direct')
				test('from another adapter on the same borrowed connection', async () => {
					const { database, orm } = await opened(createNotes);
					database.exec('INSERT INTO notes VALUES (1, NULL)');
					const other = notesOrm(createSqliteAdapter(database));
					const reader = openReader(orm.tables.notes.exportCsv());
					const first = reader.next();
					const early = refusedAtOnce(other);
					await first;
					await early;
					await refusedAtOnce(other);
					await reader.return?.();
					const source = heldSource(['id\n', '2\n'], ['3\n']);
					const imported = orm.tables.notes.importCsv(source);
					await refusedAtOnce(other);
					await source.waiting;
					await refusedAtOnce(other);
					source.release();
					expect(await imported).toBe(2);
				});
		});

		describe('lets the work that came before go first', () => {
			test.each(['import', 'export'] as const)(
				'a transaction that holds the connection goes on, and the %s after it succeeds',
				async (transfer) => {
					const { database, orm } = await opened(createNotes);
					const inserted = latch();
					const free = latch();
					const owner = orm.transaction(async (tx) => {
						await tx.insert('notes').values({ id: 1 }).execute();
						inserted.release();
						await free.ready;
						await tx.insert('notes').values({ id: 2 }).execute();
					});
					await inserted.ready;
					const order: string[] = [];
					const before = orm
						.select('notes')
						.orderBy('id')
						.all()
						.finally(() => order.push('select'));
					const begins = async function* (chunks: AsyncIterable<Uint8Array>) {
						for await (const chunk of chunks) {
							if (!order.includes(transfer)) order.push(transfer);
							yield chunk;
						}
					};
					const transferred =
						transfer === 'import'
							? orm.tables.notes.importCsv(
									begins(Readable.from(csvFile('id\n', '3\n'))),
								)
							: csvText(begins(orm.tables.notes.exportCsv()));
					try {
						await expect(orm.select('notes').all()).rejects.toThrow(
							openTransfer,
						);
					} finally {
						free.release();
					}
					await owner;
					expect((await before).map(({ id }) => id)).toEqual([1, 2]);
					const result = await transferred;
					expect(order).toEqual(['select', transfer]);
					expect(result).toBe(transfer === 'import' ? 1 : 'id,body\n1,\n2,\n');
					expect(ids(database)).toEqual(
						transfer === 'import' ? [1n, 2n, 3n] : [1n, 2n],
					);
				},
			);

			test('a select whose hook ends during the import is refused', async () => {
				const { adapter, orm } = await opened(createNotes);
				const free = latch();
				const hooked = createOrm({
					schema: notes,
					adapter,
					hooks: createHookManager().beforeQuery(async (context) => {
						await free.ready;
						return context;
					}),
				});
				const selected = transferError(hooked.select('notes').all());
				const source = heldSource(['id\n', '1\n'], []);
				const imported = orm.tables.notes.importCsv(source);
				await source.waiting;
				free.release();
				expect((await selected).message).toContain(openTransfer);
				source.release();
				expect(await imported).toBe(1);
			});
		});

		describe('copies a table between two connections', () => {
			test('and refuses an import fed by an export on its own connection', async () => {
				const { database, orm } = await opened(createNotes);
				database.exec('INSERT INTO notes VALUES (1, NULL)');
				await expect(
					orm.tables.kept.importCsv(orm.tables.notes.exportCsv()),
				).rejects.toThrow(openTransfer);
				if (mode === 'direct') {
					const other = notesOrm(createSqliteAdapter(database));
					await expect(
						other.tables.kept.importCsv(orm.tables.notes.exportCsv()),
					).rejects.toThrow(openTransfer);
				}
				expect(await orm.select('kept').all()).toEqual([]);
			});

			test.each(['direct', 'worker'] as const)(
				'in a wal file, to a %s connection',
				async (destination) => {
					const { path, database, orm } = await opened(
						`PRAGMA journal_mode = wal; ${createNotes}`,
						true,
					);
					database.exec(
						"INSERT INTO notes WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) SELECT i, printf('note %d %.*c', i, 200, 'x') FROM n",
					);
					const second = openSqliteDatabase(path);
					onTestFinished(() => second.close());
					let adapter: Adapter<unknown> = createSqliteAdapter(second);
					if (destination === 'worker') {
						const built = await import('@dbsp/adapter-sqlite');
						const owned = built.createSqliteAdapter(path);
						onTestFinished(() => owned.close());
						adapter = owned;
					}
					const other = notesOrm(adapter);
					expect(
						await other.tables.kept.importCsv(orm.tables.notes.exportCsv()),
					).toBe(2000);
					const copied = nativeRows(database, 'SELECT id, body FROM kept');
					expect(copied).toHaveLength(2000);
					expect(copied[1999]).toEqual([2000n, `note 2000 ${'x'.repeat(200)}`]);
					expect(copied).toEqual(
						nativeRows(database, 'SELECT id, body FROM notes'),
					);
				},
			);
		});

		describe('reloads a table in one transaction', () => {
			test('a refused import that is caught leaves the earlier insert, and no row of the file', async () => {
				const { database, orm } = await opened(createNotes);
				await orm.transaction(async (tx) => {
					await tx.insert('notes').values({ id: 1 }).execute();
					const error = await transferError(
						tx.tables.notes.importCsv(csvFile('id\n2\nx\n')),
					);
					expect(error.where).toBe('importCsv notes, record 2, column id');
					await tx.insert('notes').values({ id: 5 }).execute();
				});
				expect(ids(database)).toEqual([1n, 5n]);
			});

			test.each<[string, string, boolean, bigint[]]>([
				['the rows of the file only', 'id\n5\n6\n', false, [5n, 6n]],
				[
					'the first rows when the error leaves the callback',
					'id\n5\nx\n',
					false,
					[1n, 2n],
				],
				['no row when the error is caught', 'id\n5\nx\n', true, []],
			])('has %s', async (_case, file, caught, expected) => {
				const { database, orm } = await opened(
					`${createNotes} INSERT INTO notes VALUES (1, NULL), (2, NULL);`,
				);
				const outcome = await orm
					.transaction(async (tx) => {
						await tx.tables.notes.truncate();
						const imported = tx.tables.notes.importCsv(csvFile(file));
						await (caught ? transferError(imported) : imported);
						return 'committed';
					})
					.catch((error) => error.where);
				expect(outcome).toBe(
					expected[0] === 1n
						? 'importCsv notes, record 2, column id'
						: 'committed',
				);
				expect(ids(database)).toEqual(expected);
			});
		});

		describe('follows the transaction of SQLite', () => {
			test('a trigger that rolls back loses the transaction, also when the error is caught', async () => {
				const { database, orm } = await opened(`${createNotes}
					CREATE TRIGGER stop BEFORE INSERT ON notes WHEN new.id = 3
					BEGIN SELECT RAISE(ROLLBACK, 'stopped'); END;`);
				const ended = 'SQLite ended this transaction';
				const lost = await transferError(
					orm.transaction(async (tx) => {
						await tx.insert('notes').values({ id: 1 }).execute();
						await expect(
							tx.tables.notes.importCsv(csvFile('id\n2\n3\n')),
						).rejects.toThrow('stopped');
						await expect(tx.select('notes').all()).rejects.toThrow(ended);
					}),
				);
				expect(lost.message).toContain(ended);
				expect(ids(database)).toEqual([]);
				await expect(
					orm.transaction(async (tx) => {
						await tx.insert('notes').values({ id: 1 }).execute();
						await transferError(
							tx.tables.notes.importCsv(csvFile('id\n2\n3\n')),
						);
					}),
				).rejects.toThrow(ended);
				expect(ids(database)).toEqual([]);
			});

			const keys = schema({
				nodes: {
					id: { type: 'integer', primaryKey: true },
					parent: { type: 'integer', nullable: true },
				},
			});
			const nodesTable = (timing = '') =>
				`CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES nodes (id) ${timing})`;
			const childFirst = 'id,parent\n1,2\n2,\n';
			const noParent = 'id,parent\n1,9\n';

			test('an import on its own takes a child before its parent, and the next insert is checked at once', async () => {
				const { database, adapter } = await opened(nodesTable());
				const orm = createOrm({ schema: keys, adapter });
				expect(await orm.tables.nodes.importCsv(csvFile(childFirst))).toBe(2);
				await orm.transaction(async (tx) => {
					await expect(
						tx.insert('nodes').values({ id: 3, parent: 9 }).execute(),
					).rejects.toMatchObject({ errcode: 787 });
				});
				expect(ids(database, 'nodes')).toEqual([1n, 2n]);
			});

			test('in a transaction, a child before its parent is refused unless the caller defers the keys', async () => {
				const { database, adapter } = await opened(nodesTable());
				const orm = createOrm({ schema: keys, adapter });
				await orm.transaction(async (tx) => {
					expect(
						await transferError(tx.tables.nodes.importCsv(csvFile(childFirst))),
					).toMatchObject({ errcode: 787, where: 'importCsv nodes, record 1' });
				});
				expect(ids(database, 'nodes')).toEqual([]);
				await orm.transaction(async (tx) => {
					await tx.sql('PRAGMA defer_foreign_keys = ON').execute();
					expect(await tx.tables.nodes.importCsv(csvFile(childFirst))).toBe(2);
				});
				expect(ids(database, 'nodes')).toEqual([1n, 2n]);
			});

			test.each([
				['an immediate key that the caller defers', '', true],
				['a deferred key', 'DEFERRABLE INITIALLY DEFERRED', false],
			])(
				'in a transaction, the commit refuses %s without its parent',
				async (_case, timing, defers) => {
					const { database, adapter } = await opened(nodesTable(timing));
					const orm = createOrm({ schema: keys, adapter });
					let count: number | undefined;
					const error = await transferError(
						orm.transaction(async (tx) => {
							if (defers)
								await tx.sql('PRAGMA defer_foreign_keys = ON').execute();
							count = await tx.tables.nodes.importCsv(csvFile(noParent));
						}),
					);
					expect(count).toBe(1);
					expect(error.errcode).toBe(787);
					expect(ids(database, 'nodes')).toEqual([]);
				},
			);

			test.each([
				['an immediate', ''],
				['a deferred', 'DEFERRABLE INITIALLY DEFERRED'],
			])(
				'on its own, the commit refuses %s key without its parent',
				async (_case, timing) => {
					const { database, adapter } = await opened(nodesTable(timing));
					const orm = createOrm({ schema: keys, adapter });
					expect(
						await transferError(orm.tables.nodes.importCsv(csvFile(noParent))),
					).toMatchObject({
						errcode: 787,
						where: 'importCsv nodes, at the commit',
					});
					expect(ids(database, 'nodes')).toEqual([]);
				},
			);
		});

		describe('does not wait for the source', () => {
			test('when the callback of its transaction returns', async () => {
				const { database, orm } = await opened(createNotes);
				const unhandled: unknown[] = [];
				const listen = (reason: unknown) => unhandled.push(reason);
				process.on('unhandledRejection', listen);
				onTestFinished(() => void process.off('unhandledRejection', listen));
				const source = silentSource('id\n', '2\n');
				let imported: Promise<number> | undefined;
				await expect(
					orm.transaction(async (tx) => {
						await tx.insert('notes').values({ id: 1 }).execute();
						imported = tx.tables.notes.importCsv(source);
						await source.silent;
					}),
				).rejects.toThrow(unawaited);
				await setTimeout(20);
				expect(unhandled).toEqual([]);
				await expect(imported).rejects.toThrow(endedScope);
				expect(source.returned).toBe(1);
				expect(await orm.select('notes').all()).toEqual([]);
				expect(ids(database)).toEqual([]);
			});

			test('when a nested callback returns, and the outer one goes on', async () => {
				const { database, orm } = await opened(createNotes);
				const source = silentSource('id\n', '3\n');
				let imported: Promise<number> | undefined;
				await orm.transaction(async (tx) => {
					await tx.insert('notes').values({ id: 1 }).execute();
					await expect(
						tx.transaction(async (nested) => {
							await nested.insert('notes').values({ id: 2 }).execute();
							imported = nested.tables.notes.importCsv(source);
							await source.silent;
						}),
					).rejects.toThrow(unawaited);
				});
				await expect(imported).rejects.toThrow(endedScope);
				expect(source.returned).toBe(1);
				expect(ids(database)).toEqual([1n]);
			});

			test('when the callback around a nested transaction returns', async () => {
				const { database, orm } = await opened(createNotes);
				const source = silentSource('id\n', '2\n');
				const later = silentSource();
				const errors: Promise<Error>[] = [];
				await expect(
					orm.transaction(async (tx) => {
						await tx.insert('notes').values({ id: 1 }).execute();
						void tx
							.transaction(async (nested) => {
								errors.push(
									transferError(nested.tables.notes.importCsv(source)),
								);
								await errors[0];
								errors.push(
									transferError(nested.tables.notes.importCsv(later)),
									transferError(csvText(nested.tables.notes.exportCsv())),
								);
								await Promise.all(errors);
							})
							.catch(() => undefined);
						await source.silent;
					}),
				).rejects.toThrow(unawaited);
				expect(
					(await Promise.all(errors)).map(({ message }) => message),
				).toEqual([endedScope, endedScope, endedScope]);
				expect(source.returned).toBe(1);
				expect(later.calls).toBe(0);
				expect(await orm.select('notes').all()).toEqual([]);
				expect(ids(database)).toEqual([]);
			});

			test('and ends an export of a nested transaction with the callback around it', async () => {
				const { database, orm } = await opened(createNotes);
				database.exec('INSERT INTO kept VALUES (1, NULL)');
				const read = latch();
				let reader: AsyncIterator<Uint8Array> | undefined;
				await expect(
					orm.transaction(async (tx) => {
						void tx
							.transaction(async (nested) => {
								reader = nested.tables.kept.exportCsv()[Symbol.asyncIterator]();
								await reader.next();
								read.release();
								await nested.select('notes').all();
							})
							.catch(() => undefined);
						await read.ready;
					}),
				).rejects.toThrow(unawaited);
				await expect(reader?.next()).rejects.toThrow(endedScope);
				expect(await orm.select('notes').all()).toEqual([]);
			});

			test('when its first record is refused, and the connection is free', async () => {
				const { database, orm } = await opened(createNotes);
				const source = silentSource('id\nx\n');
				const error = await transferError(orm.tables.notes.importCsv(source));
				expect(error.where).toBe('importCsv notes, record 1, column id');
				expect(source.returned).toBe(1);
				expect(await orm.select('notes').all()).toEqual([]);
				expect(ids(database)).toEqual([]);
			});

			if (mode === 'worker') {
				test('when the adapter is closed', async () => {
					const { database, orm, owned } = await opened(createNotes);
					const source = silentSource('id\n', '1\n');
					const imported = transferError(orm.tables.notes.importCsv(source));
					await source.silent;
					await owned?.close();
					expect((await imported).message).toContain('closing or closed');
					expect(source.returned).toBe(1);
					expect(ids(database)).toEqual([]);
				});

				test('and ends an export that is open when the adapter is closed', async () => {
					const { database, orm, owned } = await opened(createNotes);
					database.exec('INSERT INTO notes VALUES (1, NULL)');
					const reader = openReader(orm.tables.notes.exportCsv());
					await reader.next();
					await owned?.close();
					await expect(reader.next()).rejects.toThrow('closing or closed');
				});
			}
		});

		describe('ends an export with its transaction', () => {
			const manyNotes = `${createNotes}
				INSERT INTO notes WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i + 1 FROM n WHERE i < 5009)
				SELECT i, printf('%.*c', 200, 'x') FROM n;`;

			test('when the callback returns after a chunk of rows', async () => {
				const { database, orm } = await opened(manyNotes);
				let reader: AsyncIterator<Uint8Array> | undefined;
				await expect(
					orm.transaction(async (tx) => {
						await tx.insert('notes').values({ id: 1 }).execute();
						reader = tx.tables.notes.exportCsv()[Symbol.asyncIterator]();
						await reader.next();
						expect((await reader.next()).value?.length).toBeGreaterThan(50_000);
					}),
				).rejects.toThrow(unawaited);
				await expect(reader?.next()).rejects.toThrow(endedScope);
				expect(await orm.select('kept').all()).toEqual([]);
				expect(nativeRows(database, 'SELECT min(id) FROM notes')).toEqual([
					[10n],
				]);
			});

			test('when it is first read after it', async () => {
				const { orm } = await opened(createNotes);
				const late = await orm.transaction(async (tx) =>
					tx.tables.notes.exportCsv(),
				);
				await expect(csvText(late)).rejects.toThrow(endedScope);
			});

			test('and leaves the transaction usable when it is left early', async () => {
				const { database, orm } = await opened(manyNotes);
				await orm.transaction(async (tx) => {
					await tx.insert('notes').values({ id: 1 }).execute();
					let chunks = 0;
					for await (const _chunk of tx.tables.notes.exportCsv())
						if (++chunks === 2) break;
					expect(chunks).toBe(2);
					expect(await tx.select('kept').all()).toEqual([]);
				});
				expect(nativeRows(database, 'SELECT min(id) FROM notes')).toEqual([
					[1n],
				]);
			});
		});

		test('runs the source in the context of its caller', async () => {
			const { database, orm } = await opened(createNotes);
			const other = await opened(
				`${createNotes} INSERT INTO kept VALUES (4, 'other');`,
			);
			const caller = new AsyncLocalStorage<string>();
			const seen: unknown[] = [];
			const busy = latch();
			const free = latch();
			const owner = other.orm.transaction(async () => {
				busy.release();
				await free.ready;
				seen.push('the other transaction ends');
			});
			await busy.ready;
			const source = {
				async *[Symbol.asyncIterator]() {
					yield* csvFile('id\n', '1\n');
					seen.push(caller.getStore());
					const read = other.orm.select('kept').all();
					void setTimeout(20).then(free.release);
					seen.push(await read);
				},
			};
			expect(
				await caller.run('mine', () => orm.tables.notes.importCsv(source)),
			).toBe(1);
			await owner;
			expect(seen).toEqual([
				'mine',
				'the other transaction ends',
				[{ id: 4, body: 'other' }],
			]);
			expect(ids(database)).toEqual([1n]);
		});

		describe('inserts all the rows or none', () => {
			const rows = Array.from({ length: 20_000 }, (_, i) => `${i + 2},x\n`);
			const first = `${createNotes} INSERT INTO notes VALUES (1, 'first');`;

			test.each([
				[
					'a wrong value',
					'x,y\n',
					{
						name: 'TypeError',
						where: 'importCsv notes, record 20001, column id',
					},
				],
				[
					'a key that exists',
					'1,y\n',
					{ errcode: 1555, where: 'importCsv notes, record 20001' },
				],
			])('%s on the last of 20,001 records', async (_case, last, expected) => {
				const { database, orm } = await opened(first);
				const error = await transferError(
					orm.tables.notes.importCsv(csvFile('id,body\n', ...rows, last)),
				);
				expect(error).toMatchObject(expected);
				expect(nativeRows(database, 'SELECT id, body FROM notes')).toEqual([
					[1n, 'first'],
				]);
			});

			test.each<[string, unknown]>([
				['an error', Object.assign(new Error('source'), { where: 'its own' })],
				['an error without a place', new Error('source')],
				['undefined', undefined],
				['what no one can look at', unreadable()],
			])(
				'a source that throws %s after 20,000 records',
				async (_case, reason) => {
					const { database, orm } = await opened(first);
					let rejected: { readonly reason: unknown } | undefined;
					await orm.tables.notes
						.importCsv(
							(async function* () {
								yield* csvFile('id,body\n', ...rows);
								throw reason;
							})(),
						)
						.catch((error) => {
							rejected = { reason: error };
						});
					expect(rejected).toBeDefined();
					expect(Object.is(rejected?.reason, reason)).toBe(true);
					if (_case === 'an error')
						expect(reason).toMatchObject({ where: 'its own' });
					if (_case === 'an error without a place')
						expect(reason).not.toHaveProperty('where');
					expect(ids(database)).toEqual([1n]);
					expect(await orm.select('kept').all()).toEqual([]);
				},
			);

			test('a record that is not well formed', async () => {
				const { database, orm } = await opened(first);
				const error = await transferError(
					orm.tables.notes.importCsv(csvFile('id,body\n2,a\n3,b,c\n')),
				);
				expect(error).toBeInstanceOf(InvalidOperationError);
				expect(error.where).toBe('importCsv notes, record 2');
				expect(ids(database)).toEqual([1n]);
			});

			test('a source whose iterator cannot be made', async () => {
				const { orm } = await opened(first);
				const reason = new Error('no iterator');
				expect(
					await transferError(
						orm.tables.notes.importCsv({
							[Symbol.asyncIterator]() {
								throw reason;
							},
						}),
					),
				).toBe(reason);
				expect(await orm.select('kept').all()).toEqual([]);
			});

			test('a chunk that is a text, after 20,000 records', async () => {
				const { database, orm } = await opened(first);
				const chunks: unknown[] = [
					...csvFile('id,body\n', ...rows),
					'30000,x\n',
				];
				let returned = 0;
				const source = {
					[Symbol.iterator]: () => ({
						next: () => ({ done: false, value: chunks.shift() }),
						return: () => {
							returned += 1;
							return { done: true, value: undefined };
						},
					}),
				} as Iterable<Uint8Array>;
				await expect(orm.tables.notes.importCsv(source)).rejects.toThrow(
					'its source gave a value of type string',
				);
				expect(returned).toBe(1);
				expect(ids(database)).toEqual([1n]);
			});
		});

		describe('refuses a text that is no value', () => {
			const values = schema(
				{
					cells: {
						whole: { type: 'bigint', nullable: true },
						ratio: {
							type: 'number',
							dbType: 'double precision',
							nullable: true,
						},
						ok: { type: 'boolean', nullable: true },
						payload: { type: 'string', dbType: 'bytea', nullable: true },
						word: nullableText,
						day: { type: 'date', nullable: true },
						amount: { type: 'decimal', nullable: true },
						tags: { type: 'text', dbType: 'text[]', nullable: true },
						mood: { type: 'text', dbType: { enum: 'mood' }, nullable: true },
					},
				},
				undefined,
				undefined,
				{ enums: { mood: ['sad', 'glad'] } },
			);
			const cells =
				'CREATE TABLE cells (whole BIGINT, ratio REAL, ok INTEGER, payload BLOB, word TEXT, day TEXT, amount TEXT, tags TEXT, mood TEXT)';

			// A check that looks at each digit again would take a minute.
			const endless = `${'1'.repeat(200_000)}x`;
			test.each([
				['whole', ['9223372036854775808', 'abc', '""']],
				[
					'ratio',
					['NaN', 'Infinity', '1e400', '1e-400', '""', '0x10', endless],
				],
				['ok', ['1', 'true']],
				['payload', ['\\x0', '\\xzz', '00ff', '\\Xff']],
				['word', ['a\0b']],
				['day', ['infinity', '0044-03-15 BC']],
				['amount', ['NaN', 'Infinity', '-Infinity']],
				['tags', ['"{a,b}"', '"{}"']],
				['mood', ['happy']],
			])('in the column %s', async (column, texts) => {
				const { database, adapter } = await opened(cells);
				const orm = createOrm({ schema: values, adapter });
				for (const text of texts) {
					const error = await transferError(
						orm.tables.cells.importCsv(csvFile(`${column}\n${text}\n`)),
					);
					expect(error, text).toBeInstanceOf(TypeError);
					expect(error.where, text).toBe(
						`importCsv cells, record 1, column ${column}`,
					);
				}
				expect(nativeRows(database, 'SELECT * FROM cells')).toEqual([]);
			});

			test('and reads the smallest float', async () => {
				const { database, adapter } = await opened(cells);
				const orm = createOrm({ schema: values, adapter });
				await orm.tables.cells.importCsv(csvFile('ratio\n5e-324\n-0.0e5\n'));
				expect(nativeRows(database, 'SELECT ratio FROM cells')).toStrictEqual([
					[5e-324],
					[0],
				]);
			});
		});

		describe('refuses a value that SQLite changes', () => {
			const converted = schema({
				cells: {
					id: { type: 'integer', primaryKey: true },
					amount: {
						type: 'decimal',
						dbType: 'numeric(30,2)',
						nullable: true,
					},
					word: nullableText,
					day: { type: 'date', nullable: true },
					fixed: nullableText,
				},
			});
			const cells =
				"CREATE TABLE cells (id INTEGER PRIMARY KEY, amount NUMERIC, word STRING, day DATE, fixed TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 'fixed')";

			test.each<[string, string, string | undefined, unknown[]]>([
				[
					'a decimal in NUMERIC',
					'amount\n12345678901234567890.10\n',
					'record 1, column amount',
					[],
				],
				[
					'a text that is a number in STRING, on record 2',
					'word\nabc\n007\n',
					'record 2, column word',
					[],
				],
				['a NULL for a key', 'id\n\n', 'record 1, column id', []],
				[
					'a NULL under ON CONFLICT REPLACE',
					'id,fixed\n5,\n',
					'record 1, column fixed',
					[],
				],
			])('%s is refused', async (_case, file, place) => {
				const { database, adapter } = await opened(cells);
				const orm = createOrm({ schema: converted, adapter });
				const error = await transferError(
					orm.tables.cells.importCsv(csvFile(file)),
				);
				expect(error.where).toBe(`importCsv cells, ${place}`);
				expect(nativeRows(database, 'SELECT * FROM cells')).toEqual([]);
			});

			test.each<[string, string, unknown[]]>([
				[
					'a NULL in NUMERIC',
					'id,amount\n5,\n',
					['integer', 5n, 'null', null, 'null', null, 'null', null],
				],
				[
					'a text in STRING',
					'id,word\n5,abc\n',
					['integer', 5n, 'null', null, 'text', 'abc', 'null', null],
				],
				[
					'a date in DATE',
					'id,day\n5,2026-02-01\n',
					['integer', 5n, 'null', null, 'null', null, 'text', '2026-02-01'],
				],
				[
					'a file without the key and the replaced column',
					'word\nabc\n',
					['integer', 1n, 'null', null, 'text', 'abc', 'null', null],
				],
			])('%s is stored', async (_case, file, expected) => {
				const { database, adapter } = await opened(cells);
				const orm = createOrm({ schema: converted, adapter });
				expect(await orm.tables.cells.importCsv(csvFile(file))).toBe(1);
				expect(storedValues(database, 'cells')).toStrictEqual([
					[...expected, 'text', 'fixed'],
				]);
			});
		});

		describe('asks SQLite what a column converts, whatever its declaration', () => {
			const cells = schema({
				cells: { word: nullableText, loose: nullableText },
			});
			test.each([
				['"weird, type"', '', false],
				['"a) INT"', '', false],
				['"my ""text"""', '', true],
				['', '', true],
				['ANY', '', false],
				['ANY', 'STRICT', true],
				['BLOB', '', true],
			])('%s %s', async (type, strict, keeps) => {
				const { database, adapter } = await opened(
					`CREATE TABLE cells (loose ${type}, word TEXT) ${strict}`,
				);
				const orm = createOrm({ schema: cells, adapter });
				const imported = orm.tables.cells.importCsv(
					csvFile('word,loose\n1,007\n'),
				);
				if (keeps) expect(await imported).toBe(1);
				else
					expect((await transferError(imported)).where).toBe(
						'importCsv cells, record 1, column loose',
					);
				expect(storedValues(database, 'cells')).toEqual(
					keeps ? [['text', '007', 'text', '1']] : [],
				);
			});

			test('and gives the refusal of a STRICT column', async () => {
				const { database, adapter } = await opened(
					'CREATE TABLE cells (loose BLOB, word TEXT) STRICT',
				);
				const orm = createOrm({ schema: cells, adapter });
				expect(
					await transferError(
						orm.tables.cells.importCsv(csvFile('loose\n\na\n')),
					),
				).toMatchObject({
					errcode: 3091,
					where: 'importCsv cells, record 2',
				});
				expect(storedValues(database, 'cells')).toEqual([]);
			});
		});

		describe('refuses a stored value that a read refuses', () => {
			const values = schema(
				{
					cells: {
						whole: { type: 'integer', nullable: true },
						instant: { type: 'timestamp', nullable: true },
						word: nullableText,
						code: { type: 'string', dbType: 'varchar(2)', nullable: true },
						mood: { type: 'text', dbType: { enum: 'mood' }, nullable: true },
						price: { type: 'decimal', js: 'number', nullable: true },
					},
				},
				undefined,
				undefined,
				{ enums: { mood: ['sad', 'glad'] } },
			);
			const cells =
				'CREATE TABLE cells (whole, instant, word, code, mood, price)';

			test.each([
				['whole', "'abc'"],
				['instant', "'2026-02-01 10:00:00'"],
				['word', "'a' || char(0) || 'b'"],
				['code', "'abc'"],
				['mood', "'happy'"],
			])('in the column %s', async (column, value) => {
				const { adapter } = await opened(
					`${cells}; INSERT INTO cells (${column}) VALUES (${value});`,
				);
				const orm = createOrm({ schema: values, adapter });
				await expect(csvText(orm.tables.cells.exportCsv())).rejects.toThrow(
					`storage for "cells.${column}"`,
				);
				expect(await orm.select('cells').columns(['price']).all()).toEqual([
					{ price: null },
				]);
			});

			test('and a NULL that an import wants left out', async () => {
				const keyed = schema({
					keyed: {
						id: { type: 'integer', primaryKey: true, autoIncrement: true },
						body: nullableText,
					},
				});
				const { adapter } = await opened(`
					CREATE TABLE keyed (id INT PRIMARY KEY, body TEXT);
					INSERT INTO keyed VALUES (NULL, 'a');
				`);
				const orm = createOrm({ schema: keyed, adapter });
				await expect(csvText(orm.tables.keyed.exportCsv())).rejects.toThrow(
					'"keyed.id" holds a NULL',
				);
			});

			test('and writes a text that fits, and a decimal that the schema reads as a number', async () => {
				const { adapter } = await opened(
					`${cells}; INSERT INTO cells (code, price) VALUES ('ab', '0.1');`,
				);
				const orm = createOrm({ schema: values, adapter });
				expect(
					await csvText(orm.tables.cells.exportCsv({ header: false })),
				).toBe(',,,ab,,0.1\n');
			});
		});

		describe('looks at the real table', () => {
			const model = schema({
				lacking: { id: 'integer', nope: nullableText },
				hidden: { rowid: 'bigint', body: nullableText },
				shown: { id: 'integer' },
				computed: { id: 'integer', twice: 'integer' },
				search: { body: nullableText },
				search_content: { id: 'integer' },
				absent: { id: 'integer' },
				doubled: { a: 'integer', A: 'integer' },
				sqlite_sequence: { name: nullableText },
			});
			const tables = `
				CREATE TABLE lacking (id INTEGER);
				CREATE TABLE hidden (body TEXT);
				CREATE VIEW shown AS SELECT id FROM lacking;
				CREATE TABLE computed (id INTEGER, twice INTEGER GENERATED ALWAYS AS (id * 2) STORED);
				CREATE VIRTUAL TABLE search USING fts5(body);
				CREATE TABLE doubled (a INTEGER);
				CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT);
			`;
			test.each([
				['a missing column', 'lacking', 'id', 'has no column "nope".'],
				['a hidden rowid', 'hidden', 'body', 'has no column "rowid".'],
				['a view', 'shown', 'id', 'is a view.'],
				[
					'a generated column',
					'computed',
					'id',
					'generates its column "twice".',
				],
				['an FTS5 table', 'search', 'body', 'is a virtual table.'],
				[
					'a shadow table',
					'search_content',
					'id',
					'belongs to a virtual table.',
				],
				[
					'a table that is not there',
					'absent',
					'id',
					'is not in the database.',
				],
				[
					'two names of one column',
					'doubled',
					'a',
					'has one column for "a" and "A".',
				],
				[
					'a table of SQLite',
					'sqlite_sequence',
					'name',
					'is a table of SQLite itself.',
				],
			] as const)('and refuses %s', async (_case, table, column, reason) => {
				const { database, adapter } = await opened(tables);
				if (mode === 'direct') database.enableDefensive(false);
				const orm = createOrm({ schema: model, adapter });
				const expected = {
					name: 'InvalidOperationError',
					reason: `the table "${table}" ${reason}`,
				};
				expect(
					await transferError(csvText(orm.tables[table].exportCsv())),
				).toMatchObject({ ...expected, operation: 'exportCsv' });
				const files = [`${column}\n1\n`];
				if (table === 'computed') files.push('id,twice\n1,2\n');
				for (const file of files) {
					const imported = await transferError(
						orm.tables[table].importCsv(csvFile(file)),
					);
					expect(imported).toBeInstanceOf(InvalidOperationError);
					expect(imported).toMatchObject({
						...expected,
						operation: 'importCsv',
					});
				}
			});
		});

		describe('refuses a header before it writes', () => {
			test.each<[string, string[], Record<string, unknown>, string]>([
				['an undeclared name', ['nope\n1\n'], {}, 'has the name "nope"'],
				['a source without a byte', [], {}, 'the source is empty'],
				[
					'a bad option',
					['id\n1\n'],
					{ delimiter: '' },
					'the option delimiter',
				],
			])(
				'%s, also while another connection holds the writer',
				async (_case, chunks, options, message) => {
					const { path, database, orm } = await opened(createNotes, true);
					const attempt = () =>
						orm.tables.notes.importCsv(csvFile(...chunks), options);
					await expect(attempt()).rejects.toThrow(message);
					const writer = openSqliteDatabase(path);
					onTestFinished(() => writer.close());
					writer.exec('BEGIN IMMEDIATE');
					await expect(attempt()).rejects.toThrow(message);
					await expect(
						orm.tables.notes.importCsv(csvFile('id\n1\n')),
					).rejects.toThrow('Could not acquire the SQLite writer');
					writer.exec('ROLLBACK');
					expect(ids(database)).toEqual([]);
				},
			);

			test.each([
				['after a header, before the next chunk', true, 2],
				['without a header, before the first chunk', false, 1],
			])('and the lock of another writer %s', async (_case, header, calls) => {
				const { path, database, orm } = await opened(createNotes, true);
				const writer = openSqliteDatabase(path);
				onTestFinished(() => writer.close());
				writer.exec('BEGIN IMMEDIATE');
				const source = silentSource('id\n', '1,a\n');
				const error = await transferError(
					orm.tables.notes.importCsv(source, { header }),
				);
				expect(error.message).toContain('Could not acquire the SQLite writer');
				expect(source.calls).toBe(calls);
				writer.exec('ROLLBACK');
				expect(ids(database)).toEqual([]);
			});
		});

		describe('refuses where a transfer cannot run', () => {
			test('in a read-only transaction, whose setting was lifted too', async () => {
				const { orm } = await opened(createNotes);
				const source = silentSource();
				await orm.transaction(
					async (tx) => {
						expect(await csvText(tx.tables.notes.exportCsv())).toBe(
							'id,body\n',
						);
						await tx.sql('PRAGMA query_only = OFF').execute();
						await expect(tx.tables.notes.importCsv(source)).rejects.toThrow(
							'is read-only',
						);
					},
					{ readOnly: true },
				);
				expect(source.calls).toBe(0);
			});

			test('on a connection with query_only', async () => {
				const { adapter, orm } = await opened(createNotes);
				await adapter.executeRaw?.('PRAGMA query_only = ON');
				const source = silentSource();
				await expect(orm.tables.notes.importCsv(source)).rejects.toThrow(
					'is read-only',
				);
				expect(await csvText(orm.tables.notes.exportCsv())).toBe('id,body\n');
				expect(source.calls).toBe(0);
			});

			test('after a stream that waits for a statement', async () => {
				const { database, orm } = await opened(createNotes);
				database.exec("INSERT INTO notes VALUES (1, 'a')");
				const source = silentSource();
				const busy = latch();
				const free = latch();
				const owner = orm.transaction(async () => {
					busy.release();
					await free.ready;
				});
				await busy.ready;
				const stream = orm.select('notes').stream();
				const row = stream.next();
				await setTimeout(10);
				const refused = 'active SQLite stream';
				try {
					await expect(orm.tables.notes.importCsv(source)).rejects.toThrow(
						refused,
					);
					await expect(csvText(orm.tables.notes.exportCsv())).rejects.toThrow(
						refused,
					);
				} finally {
					free.release();
				}
				await owner;
				expect((await row).value).toEqual({ id: 1, body: 'a' });
				await stream.return?.();
				expect(source.calls).toBe(0);
			});
		});
	},
);

/** Forty rows of 20,000 bytes. */
function fillWideNotes(database: DatabaseSync): void {
	database.exec(`${createNotes}
		INSERT INTO notes WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40)
		SELECT i, printf('%.*c', 20000, 'x') FROM n;`);
}

/** These rows on a borrowed connection, and the number that SQLite has given. */
function wideNotes() {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	fillWideNotes(database);
	const given = { rows: 0 };
	const iterate = StatementSync.prototype.iterate;
	const spy = vi
		.spyOn(StatementSync.prototype, 'iterate')
		.mockImplementation(function (this: StatementSync, ...args) {
			const iterator = iterate.apply(this, args);
			const next = iterator.next.bind(iterator);
			iterator.next = () => {
				const item = next();
				if (!item.done) given.rows += 1;
				return item;
			};
			return iterator;
		});
	onTestFinished(() => spy.mockRestore());
	return { orm: notesOrm(createSqliteAdapter(database)), given };
}

const wideBody = 'x'.repeat(20_000);

test('cuts an export by size', async () => {
	const { orm, given } = wideNotes();
	const reader = openReader(orm.tables.notes.exportCsv());
	const header = 'id,body\n';
	let file = '';
	/** The rows that SQLite had given at each chunk that has some of them. */
	const counts: number[] = [];
	for (;;) {
		const { done, value } = await reader.next();
		if (done) break;
		file += Buffer.from(value).toString();
		if (file.length > header.length) counts.push(given.rows);
	}
	expect([...new Set(counts)]).toEqual([4, 8, 12, 16, 20, 24, 28, 32, 36, 40]);
	expectRecords(
		file,
		header,
		Array.from({ length: 40 }, (_, i) => `${i + 1},${wideBody}\n`).reverse(),
	);
});

test('cuts a stream by size', async () => {
	const { orm, given } = wideNotes();
	const read = orm.select('notes').orderBy('id');
	for await (const _row of read.stream({ chunkSize: 1 })) {
		expect(given.rows).toBe(1);
		break;
	}
	given.rows = 0;
	const rows: unknown[] = [];
	for await (const row of read.stream()) {
		rows.push(row);
		expect(given.rows).toBe(Math.ceil(rows.length / 4) * 4);
	}
	expect(rows).toEqual(
		Array.from({ length: 40 }, (_, i) => ({ id: i + 1, body: wideBody })),
	);
});

test('cuts a stream of a worker by size', async () => {
	const fixture = await connectionFixture('worker', fillWideNotes);
	onTestFinished(() => fixture.dispose());
	const blocks: number[] = [];
	const emit = Worker.prototype.emit;
	const receiver = vi
		.spyOn(Worker.prototype, 'emit')
		.mockImplementation(function (this: Worker, event, ...args) {
			const rows = event === 'message' && args[0]?.value?.rows;
			if (Array.isArray(rows)) blocks.push(rows.length);
			return emit.call(this, event, ...args);
		});
	onTestFinished(() => receiver.mockRestore());
	let count = 0;
	for await (const _row of notesOrm(fixture.adapter).select('notes').stream())
		count += 1;
	expect(count).toBe(40);
	expect(blocks.filter(Boolean)).toEqual(Array(10).fill(4));
});

test('lets Node work during an import', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	database.exec(createNotes);
	const orm = notesOrm(createSqliteAdapter(database));
	let inserted = 0;
	const run = StatementSync.prototype.run;
	const spy = vi
		.spyOn(StatementSync.prototype, 'run')
		.mockImplementation(function (this: StatementSync, ...args) {
			const result = run.apply(this, args);
			inserted += 1;
			return result;
		});
	onTestFinished(() => spy.mockRestore());
	const seen = new Set<number>();
	const timer = setInterval(() => seen.add(inserted), 1);
	const rows = Array.from({ length: 100_000 }, (_, i) => `${i}\n`).join('');
	try {
		expect(await orm.tables.notes.importCsv(csvFile(`id\n${rows}`))).toBe(
			100_000,
		);
	} finally {
		clearInterval(timer);
	}
	expect(inserted).toBe(100_000);
	expect([...seen].some((count) => count > 0 && count < 100_000)).toBe(true);
});

describe('refuses where a transfer cannot run', () => {
	test('without a connection', async () => {
		const { createSqliteCompileOnlyAdapter } = await import('./index.js');
		const orm = notesOrm(createSqliteCompileOnlyAdapter());
		const source = silentSource();
		const reader = openReader(orm.tables.notes.exportCsv());
		await expect(reader.next()).rejects.toThrow('Cannot exportCsv:');
		await expect(orm.tables.notes.importCsv(source)).rejects.toThrow(
			'Cannot importCsv:',
		);
		expect(source.calls).toBe(0);
	});

	test.each(['direct', 'worker'] as const)(
		'in a callback of migrateSqlite() on a %s connection',
		async (mode) => {
			const { createSqliteAdapter: openOwned, migrateSqlite } = await (mode ===
			'direct'
				? import('./index.js')
				: import('@dbsp/adapter-sqlite'));
			const database =
				mode === 'direct' ? openSqliteDatabase() : openOwned(':memory:');
			onTestFinished(() => database.close());
			const source = silentSource();
			for (const operation of ['exportCsv', 'importCsv'] as const)
				await expect(
					migrateSqlite(database, {
						schema: notes,
						steps: [
							{
								id: operation,
								kind: 'once',
								digest: 'v1',
								phase: 'after-generated-ddl',
								async apply(tx) {
									await (operation === 'exportCsv'
										? csvText(tx.tables.notes.exportCsv())
										: tx.tables.notes.importCsv(source));
								},
							},
						],
					}),
				).rejects.toThrow(
					`Invalid ${operation}: a SQLite migration callback cannot run a transfer.`,
				);
			expect(source.calls).toBe(0);
		},
	);

	test('in a BEGIN of the caller, and under journal_mode off', async () => {
		const database = new DatabaseSync(':memory:', { defensive: false });
		onTestFinished(() => database.close());
		database.exec(createNotes);
		const orm = notesOrm(createSqliteAdapter(database));
		const source = silentSource();
		database.exec('BEGIN');
		await expect(orm.tables.notes.importCsv(source)).rejects.toThrow(
			'End the caller’s SQLite transaction',
		);
		await expect(csvText(orm.tables.notes.exportCsv())).rejects.toThrow(
			'End the caller’s SQLite transaction',
		);
		database.exec('ROLLBACK; PRAGMA journal_mode = off');
		const noJournal = 'journal_mode = off';
		await expect(orm.tables.notes.importCsv(source)).rejects.toThrow(noJournal);
		await orm.transaction(async (tx) => {
			await expect(tx.tables.notes.importCsv(source)).rejects.toThrow(
				noJournal,
			);
			expect(await csvText(tx.tables.notes.exportCsv())).toBe('id,body\n');
		});
		expect(await csvText(orm.tables.notes.exportCsv())).toBe('id,body\n');
		expect(source.calls).toBe(0);
	});
});

test('closes the statements of an import at its end', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	database.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body NUMERIC)');
	const orm = notesOrm(createSqliteAdapter(database));
	assertNativeStreamClose(StatementSync.prototype);
	const close = vi.spyOn(StatementSync.prototype, 'close');
	onTestFinished(() => close.mockRestore());
	await orm.tables.notes.importCsv(csvFile('id\n1\n'));
	expect(close).toHaveBeenCalledTimes(1);
	await transferError(
		orm.tables.notes.importCsv(csvFile('id,body\n2,a\n3,4\n')),
	);
	expect(close).toHaveBeenCalledTimes(3);
});

test('gives the refusal of SQLite for a file that is read-only, after the header', async () => {
	const { path, dispose } = await connectionFixture(
		'direct',
		(database) =>
			database.exec(`${createNotes} INSERT INTO notes VALUES (1, NULL);`),
		{ file: true },
	);
	onTestFinished(dispose);
	const database = new DatabaseSync(path, { readOnly: true });
	onTestFinished(() => database.close());
	const { tables } = notesOrm(createSqliteAdapter(database));
	await expect(tables.notes.importCsv(csvFile('nope\n2\n'))).rejects.toThrow(
		'has the name "nope"',
	);
	expect(
		await transferError(tables.notes.importCsv(csvFile('id\n2\n'))),
	).toMatchObject({ errcode: 8 });
	expect(ids(database)).toEqual([1n]);
});

test('refuses a missing column where SQLite takes a text between double quotes', async () => {
	const database = new DatabaseSync(':memory:', {
		enableDoubleQuotedStringLiterals: true,
	});
	onTestFinished(() => database.close());
	database.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)');
	database.exec('INSERT INTO notes VALUES (1)');
	const orm = notesOrm(createSqliteAdapter(database));
	const reason = 'the table "notes" has no column "body".';
	await expect(csvText(orm.tables.notes.exportCsv())).rejects.toThrow(reason);
	await expect(orm.tables.notes.importCsv(csvFile('id\n2\n'))).rejects.toThrow(
		reason,
	);
	expect(ids(database)).toEqual([1n]);
});

test('needs no right to create or drop a table, nor to read one whose values it stores as they are, and leaves no trace on the connection', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	database.exec(`
		CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT DEFAULT (last_insert_rowid()));
		CREATE TABLE kept (id INTEGER PRIMARY KEY, body TEXT);
	`);
	const orm = notesOrm(createSqliteAdapter(database));
	database.exec('INSERT INTO kept VALUES (77, NULL)');
	const other = new Set<number>([
		constants.SQLITE_CREATE_TABLE,
		constants.SQLITE_CREATE_TEMP_TABLE,
		constants.SQLITE_DROP_TABLE,
		constants.SQLITE_DROP_TEMP_TABLE,
	]);
	database.setAuthorizer((action, table, column) =>
		other.has(action) ||
		(action === constants.SQLITE_READ && table === 'notes' && column === 'id')
			? constants.SQLITE_DENY
			: constants.SQLITE_OK,
	);
	expect(await orm.tables.notes.importCsv(csvFile('id\n'))).toBe(0);
	expect(
		nativeRows(database, 'SELECT last_insert_rowid(), total_changes()'),
	).toEqual([[77n, 1n]]);
	expect(await orm.tables.notes.importCsv(csvFile('id\n5\n'))).toBe(1);
	database.setAuthorizer(null);
	expect(nativeRows(database, 'SELECT id, body FROM notes')).toEqual([
		[5n, '77'],
	]);
});

test.each([
	[
		'hides the list of the tables',
		(action: number, name: string | null) =>
			action === constants.SQLITE_PRAGMA && name === 'table_list',
		constants.SQLITE_IGNORE,
		'SQLite did not expose the live table list.',
	],
	[
		'hides the columns of the table',
		(action: number, name: string | null) =>
			action === constants.SQLITE_PRAGMA && name === 'table_xinfo',
		constants.SQLITE_IGNORE,
		'SQLite did not expose columns of "notes".',
	],
])(
	'refuses an import when an authorizer %s',
	async (_case, matches, answer, message) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		database.exec(createNotes);
		const orm = notesOrm(createSqliteAdapter(database));
		database.setAuthorizer((action, name) =>
			matches(action, name) ? answer : constants.SQLITE_OK,
		);
		await expect(
			orm.tables.notes.importCsv(csvFile('id\n1\n')),
		).rejects.toThrow(message);
		database.setAuthorizer(null);
		expect(await orm.select('notes').all()).toEqual([]);
	},
);

test.each([
	[
		'a refused import',
		() => csvFile('id\nx\n'),
		{ where: 'importCsv notes, record 1, column id' },
	],
	[
		'an import whose source fails',
		async function* () {
			yield* csvFile('id\n');
			throw new Error('of the source');
		},
		{ message: 'of the source' },
	],
])(
	'keeps both causes and the connection closed to work when %s cannot be undone',
	async (_case, source, cause) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		database.exec(createNotes);
		const orm = notesOrm(createSqliteAdapter(database));
		database.setAuthorizer((action, name) =>
			action === constants.SQLITE_TRANSACTION && name === 'ROLLBACK'
				? constants.SQLITE_DENY
				: constants.SQLITE_OK,
		);
		const failure = await transferError(orm.tables.notes.importCsv(source()));
		expect(failure).toBeInstanceOf(AggregateError);
		expect(failure.errors).toMatchObject([
			cause,
			{ message: 'not authorized' },
		]);
		await expect(orm.select('notes').all()).rejects.toBe(failure);
		database.setAuthorizer(null);
		database.exec('ROLLBACK');
	},
);

test('loses the transaction when the savepoint of a refused import cannot be undone', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	database.exec(createNotes);
	const orm = notesOrm(createSqliteAdapter(database));
	database.setAuthorizer((action, operation) =>
		action === constants.SQLITE_SAVEPOINT && operation === 'ROLLBACK'
			? constants.SQLITE_DENY
			: constants.SQLITE_OK,
	);
	let refused: unknown;
	const failure = await transferError(
		orm.transaction(async (tx) => {
			await tx.insert('notes').values({ id: 1 }).execute();
			refused = await transferError(
				tx.tables.notes.importCsv(csvFile('id\n2\nx\n')),
			);
			await expect(tx.select('notes').all()).rejects.toBe(refused);
		}),
	);
	expect(failure).toBe(refused);
	expect(failure.errors).toMatchObject([
		{ where: 'importCsv notes, record 2, column id' },
		{ message: 'not authorized' },
	]);
	expect(ids(database)).toEqual([]);
	expect(await orm.select('notes').all()).toEqual([]);
});

describe('reports the unknown outcome', () => {
	/** Run `send` in place of the message of each command to the worker. */
	function onCommand(
		send: (
			worker: Worker,
			command: { readonly name: string; readonly args: readonly unknown[] },
			post: () => void,
		) => void,
	) {
		const nativeSend = Worker.prototype.postMessage;
		const transport = vi
			.spyOn(Worker.prototype, 'postMessage')
			.mockImplementation(function (this: Worker, message, ...args) {
				send(this, { name: message.command, args: message.args }, () =>
					nativeSend.call(this, message, ...args),
				);
			});
		onTestFinished(() => transport.mockRestore());
	}
	async function owned() {
		const fixture = await connectionFixture('worker', (database) =>
			database.exec(createNotes),
		);
		onTestFinished(() => fixture.dispose().catch(() => undefined));
		return { ...fixture, orm: notesOrm(fixture.adapter) };
	}
	/** Stop the worker once it has committed, without its answer. */
	function loseCommitAnswer() {
		onCommand((worker, command, post) => {
			if (command.name === 'commit') {
				worker.removeAllListeners('message');
				worker.once('message', () => void worker.terminate());
			}
			post();
		});
	}

	test('and not before the commit of an import is sent', async () => {
		const { database, orm, owned: adapter } = await owned();
		let worker: Worker | undefined;
		onCommand((current, _command, post) => {
			worker = current;
			post();
		});
		const source = silentSource('id\n', '1\n');
		const imported = transferError(orm.tables.notes.importCsv(source));
		await source.silent;
		await worker?.terminate();
		const error = await imported;
		expect(error.message).toContain('SQLite worker failed');
		expect(error).not.toHaveProperty('outcomeUnknown');
		expect(source.returned).toBe(1);
		// The source is still silent, and does not hold the adapter.
		await expect(adapter?.close()).rejects.toBe(error);
		expect(ids(database)).toEqual([]);
	});

	test('of a transaction to the pinned callbacks around it, and not to what waits', async () => {
		const { orm } = await owned();
		loseCommitAnswer();
		let inner: Promise<Error & { outcomeUnknown?: true }> | undefined;
		let middle: typeof inner;
		let behind: Promise<Error> | undefined;
		const outer = await transferError(
			orm.withPinnedConnection((around) => {
				const nested = around.withPinnedConnection(async (pinned) => {
					const work = pinned.transaction((tx) =>
						tx.insert('notes').values({ id: 1 }).execute(),
					);
					inner = transferError(work);
					behind = transferError(pinned.select('notes').all());
					await work;
				});
				middle = transferError(nested);
				return nested;
			}),
		);
		expect(outer.outcomeUnknown).toBe(true);
		expect((await middle)?.outcomeUnknown).toBe(true);
		expect((await inner)?.outcomeUnknown).toBe(true);
		expect(await behind).not.toHaveProperty('outcomeUnknown');
	});

	test.each(['import', 'transaction'] as const)(
		'of an %s whose commit is not confirmed',
		async (owner) => {
			const { database, orm } = await owned();
			loseCommitAnswer();
			const importInto = ({ tables }: Pick<NotesOrm, 'tables'>) =>
				tables.notes.importCsv(csvFile('id\n1\n'));
			const error = await transferError(
				owner === 'import' ? importInto(orm) : orm.transaction(importInto),
			);
			expect(error.message).toContain('The commit outcome is unknown.');
			expect(error.outcomeUnknown).toBe(true);
			expect(ids(database)).toEqual([1n]);
		},
	);

	test('and a close stops an import between two rows of a block', async () => {
		const { database, orm, owned: adapter } = await owned();
		// The rows of the block take about a minute.
		database.exec(`CREATE TRIGGER slow BEFORE INSERT ON notes BEGIN
			SELECT count(*) FROM (WITH RECURSIVE n(i) AS (
				SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) SELECT i FROM n);
		END`);
		const sent = latch();
		onCommand((_worker, { name }, post) => {
			post();
			if (name === 'writeCsvImport') sent.release();
		});
		const rows = Array.from({ length: 3000 }, (_, i) => `${i + 1}\n`).join('');
		const imported = transferError(
			orm.tables.notes.importCsv(csvFile(`id\n${rows}`)),
		);
		await sent.ready;
		await setTimeout(100);
		const begun = performance.now();
		await adapter?.close();
		expect(performance.now() - begun).toBeLessThan(2000);
		expect((await imported).message).toContain('closing or closed');
		expect(ids(database)).toEqual([]);
	});

	test('and a close refuses the transfers that come after it in an open transaction', async () => {
		const { database, orm, owned: adapter } = await owned();
		const source = silentSource('id\n');
		const entered = latch();
		const closing = latch();
		const owner = orm.transaction(async (tx) => {
			await tx.insert('notes').values({ id: 1 }).execute();
			entered.release();
			await closing.ready;
			for (const transfer of [
				tx.tables.notes.importCsv(source),
				csvText(tx.tables.notes.exportCsv()),
			])
				await expect(transfer).rejects.toThrow('closing or closed');
		});
		await entered.ready;
		const closed = adapter?.close();
		closing.release();
		await owner;
		await closed;
		expect(source.calls).toBe(0);
		expect(ids(database)).toEqual([1n]);
	});

	test('and not of the operations behind it', async () => {
		const { orm } = await owned();
		loseCommitAnswer();
		const entered = latch();
		const free = latch();
		const owner = transferError(
			orm.transaction(async (tx) => {
				entered.release();
				await free.ready;
				await tx.insert('notes').values({ id: 1 }).execute();
			}),
		);
		await entered.ready;
		const source = silentSource();
		const behind = transferError(orm.tables.notes.importCsv(source));
		free.release();
		expect((await owner).outcomeUnknown).toBe(true);
		const after = transferError(orm.tables.notes.importCsv(source));
		for (const error of await Promise.all([behind, after])) {
			expect(error.message).toContain('SQLite worker failed');
			expect(error).not.toHaveProperty('outcomeUnknown');
		}
		expect(source.calls).toBe(0);
	});

	test('and a lost worker rejects an import that nobody awaits with its transaction', async () => {
		const { orm } = await owned();
		let worker: Worker | undefined;
		onCommand((current, _command, post) => {
			worker = current;
			post();
		});
		const unhandled: unknown[] = [];
		const listen = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', listen);
		onTestFinished(() => void process.off('unhandledRejection', listen));
		const source = silentSource('id\n', '1\n');
		await expect(
			orm.transaction(async (tx) => {
				void tx.tables.notes.importCsv(source);
				await source.silent;
				await worker?.terminate();
			}),
		).rejects.toThrow('SQLite worker failed');
		await setTimeout(20);
		expect(unhandled).toEqual([]);
	});

	/** Hold the answer of the worker to one command. */
	function holdAnswer(
		matches: (command: {
			readonly name: string;
			readonly args: readonly unknown[];
		}) => boolean,
	) {
		const answered = latch();
		const free = latch();
		onTestFinished(free.release);
		onCommand((worker, command, post) => {
			if (matches(command)) {
				const listeners = worker.rawListeners('message');
				worker.removeAllListeners('message');
				worker.once('message', async (reply) => {
					answered.release();
					await free.ready;
					for (const listener of listeners) {
						worker.on('message', listener as (value: unknown) => void);
						listener.call(worker, reply);
					}
				});
			}
			post();
		});
		return { answered: answered.ready, release: free.release };
	}

	test('and a close waits for the answer to the commit', async () => {
		const { database, orm, owned: adapter } = await owned();
		const commit = holdAnswer(({ name }) => name === 'commit');
		const ends: string[] = [];
		const imported = orm.tables.notes
			.importCsv(csvFile('id\n1\n'))
			.finally(() => ends.push('import'));
		await commit.answered;
		const closed = adapter?.close().finally(() => ends.push('close'));
		try {
			await setTimeout(20);
			expect(ends).toEqual([]);
		} finally {
			commit.release();
		}
		expect(await imported).toBe(1);
		await closed;
		expect(ends).toEqual(['import', 'close']);
		expect(ids(database)).toEqual([1n]);
	});

	test.each([
		['finishCsvImport', 'rejects', []],
		['RELEASE', 'gives its count', [1n]],
	] as const)(
		'and an import in a transaction that is closed during %s %s',
		async (held, _outcome, stored) => {
			const { database, orm, owned: adapter } = await owned();
			const answer = holdAnswer(
				({ name, args }) => name === held || String(args[0]).startsWith(held),
			);
			let imported: Promise<unknown> | undefined;
			const owner = orm.transaction(async (tx) => {
				imported = tx.tables.notes
					.importCsv(csvFile('id\n1\n'))
					.catch((error) => error.message);
				await imported;
			});
			await answer.answered;
			const closed = adapter?.close();
			answer.release();
			expect(await imported).toBe(
				held === 'RELEASE' ? 1 : 'This SQLite adapter is closing or closed.',
			);
			await owner;
			await closed;
			expect(ids(database)).toEqual(stored);
		},
	);
});

test.each(['direct', 'worker'] as const)(
	'reads the schema of a file on a %s connection and says what it leaves out',
	async (mode) => {
		const { adapter, dispose } = await connectionFixture(mode, (database) => {
			database.exec(`
				CREATE TABLE authors (
					id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, born date_text,
					rate decimal_text(6,2) NOT NULL DEFAULT '1.50', mood TEXT NOT NULL DEFAULT 'ok',
					CONSTRAINT "dbsp_born_type" CHECK ("born" IS NULL OR (typeof("born") = 'text')),
					CONSTRAINT "dbsp_enum:mood:mood" CHECK ("mood" IN ('ok', 'bad')),
					CONSTRAINT named CHECK (name <> ''), CHECK (rate <> '0.00')
				);
				CREATE TABLE books (
					isbn TEXT NOT NULL, copy BIGINT NOT NULL, author_id INTEGER REFERENCES authors ON DELETE CASCADE,
					PRIMARY KEY (isbn, copy)
				);
				CREATE INDEX books_author ON books (author_id);
				CREATE INDEX authors_lower ON authors (lower(name));
				CREATE TABLE orders (id BIGINT NOT NULL PRIMARY KEY, made DATETIME, mood TEXT,
					CONSTRAINT "dbsp_enum:mood:mood" CHECK ("mood" IN ('bad', 'ok')));
				CREATE TABLE lines (orderId BIGINT REFERENCES orders);
				CREATE TABLE "line
end" (note TEXT);
				CREATE TABLE small (kind TEXT, CONSTRAINT "dbsp_enum:size:kind" CHECK ("kind" IN ('s', 'm')));
				CREATE TABLE large (kind TEXT, CONSTRAINT "dbsp_enum:size:kind" CHECK ("kind" IN ('m', 's')));
				CREATE TABLE native (id INTEGER PRIMARY KEY DEFAULT 8, n INT, body TEXT,
					CONSTRAINT dbsp_n_type CHECK (n >= 0));
				CREATE TABLE loose (code INT PRIMARY KEY, body BLOB);
				CREATE TABLE firm (code INT PRIMARY KEY, body TEXT) STRICT;
				CREATE TRIGGER logged AFTER INSERT ON native BEGIN SELECT 1; END;
				INSERT INTO native (n) VALUES (2147483648);
				CREATE TABLE "audit.2026" (note TEXT);
				CREATE TABLE audit_2026 (note TEXT);
				CREATE VIEW names AS SELECT name FROM authors;
				CREATE TABLE "__dbsp_migration_steps" (id TEXT NOT NULL, digest TEXT NOT NULL, CONSTRAINT dbsp_sqlite_migrate_v1 PRIMARY KEY (id));
				INSERT INTO authors (name, born) VALUES ('Ada', '1815-12-10'), ('Bea', NULL);
				INSERT INTO books VALUES ('x', 9007199254740993, 1), ('y', 1, NULL);
			`);
		});
		onTestFinished(() => dispose());
		const before = Date.now();
		const read = await getSchemaFromDb(adapter);
		expect(read.introspectedAt?.getTime()).toBeGreaterThanOrEqual(before);
		expect(read.introspectedAt?.getTime()).toBeLessThanOrEqual(Date.now());
		const small = await getSchemaFromDb(adapter, { tables: ['small'] });
		expect([small.definition, small.extras]).toEqual([
			{
				small: {
					kind: { type: 'text', dbType: { enum: 'size' }, nullable: true },
				},
			},
			{ enums: { size: ['s', 'm'] } },
		]);
		const id = { type: 'integer', dbType: 'integer' };
		expect({
			definition: read.definition,
			constraints: read.constraints,
			extras: read.extras,
			warnings: read.warnings,
		}).toEqual({
			definition: {
				authors: {
					id: { ...id, primaryKey: true, autoIncrement: true },
					name: { type: 'text', dbType: 'text', unique: true },
					born: { type: 'date', dbType: 'date', nullable: true },
					rate: {
						type: 'decimal',
						dbType: 'numeric(6,2)',
						default: { sql: "'1.50'" },
					},
					mood: {
						type: 'text',
						dbType: { enum: 'mood' },
						default: { sql: "'ok'" },
					},
				},
				books: {
					isbn: { type: 'text', dbType: 'text', primaryKey: true },
					copy: { type: 'bigint', dbType: 'bigint', primaryKey: true },
					author_id: {
						target: 'authors',
						options: { dbType: 'integer', nullable: true, onDelete: 'CASCADE' },
					},
				},
				'line\nend': { note: { type: 'text', dbType: 'text', nullable: true } },
				lines: {
					orderId: { type: 'bigint', dbType: 'bigint', nullable: true },
				},
				native: {
					id: { ...id, primaryKey: true, autoIncrement: true },
					n: { ...id, nullable: true },
					body: { type: 'text', dbType: 'text', nullable: true },
				},
				loose: {
					code: { ...id, primaryKey: true, nullable: true },
					body: { type: 'string', dbType: 'bytea', nullable: true },
				},
				firm: {
					code: { ...id, primaryKey: true },
					body: { type: 'text', dbType: 'text', nullable: true },
				},
				'audit.2026': {
					note: { type: 'text', dbType: 'text', nullable: true },
				},
				audit_2026: { note: { type: 'text', dbType: 'text', nullable: true } },
			},
			constraints: {
				authors: {
					checkConstraints: [{ name: 'named', expression: "name <> ''" }],
				},
				books: {
					indexes: [
						{ name: 'books_author', columns: ['author_id'], unique: false },
					],
				},
			},
			extras: { enums: { mood: ['ok', 'bad'] } },
			warnings: [
				'"authors"."authors_lower": Only ascending BINARY column index keys are supported',
				'"firm": This table is STRICT.',
				'"native"."id": This INTEGER PRIMARY KEY uses native rowid generation.',
				'Table "orders" is left out of the schema, with the foreign keys that refer to it: "made": Unsupported declared SQLite type "DATETIME"',
				'Table "large" is left out of the schema, with the foreign keys that refer to it: "size": SQLite enum CHECKs disagree on the ordered label list',
				'Table "small" is left out of the schema, with the foreign keys that refer to it: "size": SQLite enum CHECKs disagree on the ordered label list',
				'View "names" is left out of the schema.',
				`"authors": CHECK (rate <> '0.00') has no name, so the schema does not declare it.`,
				'"authors": the file has no storage CHECK of this adapter for "id", "rate". A read stops on a value that is not of the declared type.',
				'"books": the file has no storage CHECK of this adapter for "copy", "author_id". A read stops on a value that is not of the declared type.',
				'"firm": the file has no storage CHECK of this adapter for "code". A read stops on a value that is not of the declared type.',
				'"lines": the file has no storage CHECK of this adapter for "orderId". A read stops on a value that is not of the declared type.',
				'"loose": the primary key accepts NULL in "code". The table that this schema creates declares NOT NULL.',
				'"loose": the file has no storage CHECK of this adapter for "code", "body". A read stops on a value that is not of the declared type.',
				'"native": CHECK (n >= 0) has the name "dbsp_n_type", which the DDL gives to its own CHECK, so the schema does not declare it.',
				'"native": the file has no storage CHECK of this adapter for "id", "n". A read stops on a value that is not of the declared type.',
			],
		});
		const orm = createOrm({ schema: read, adapter });
		// The value of the file is outside 32 bits.
		await expect(orm.select('native').all()).rejects.toThrow(
			'Invalid SQLite integer storage for "native.n"',
		);
		await orm.insert('native').values({ n: 1, body: 'x' }).execute();
		expect(await orm.select('native').where(eq('n', 1)).all()).toStrictEqual([
			{ id: 2, n: 1, body: 'x' },
		]);
		// The schema creates a file where the same insert works.
		const copied = openSqliteDatabase();
		try {
			for (const statement of generateDDL(read.model)) copied.exec(statement);
			const copy = createOrm({
				schema: read,
				adapter: createSqliteAdapter(copied),
			});
			// A file of this adapter has all its CHECKs, and a text column needs none.
			expect(
				(
					await getSchemaFromDb(createSqliteAdapter(copied), {
						tables: ['native', 'books', 'authors'],
					})
				).warnings,
			).toBeUndefined();
			await copy.insert('native').values({ n: 1, body: 'x' }).execute();
			expect(await copy.select('native').all()).toStrictEqual([
				{ id: 1, n: 1, body: 'x' },
			]);
		} finally {
			copied.close();
		}
		const raw = await adapter.introspect?.({ include: ['books', 'authors'] });
		expect([...(raw?.tables.keys() ?? [])]).toEqual(['authors', 'books']);
		expect(raw?.getTable('books')?.foreignKeys).toEqual([
			{
				columns: ['author_id'],
				references: { table: 'authors', columns: ['id'] },
				onDelete: 'CASCADE',
				onUpdate: 'NO ACTION',
			},
		]);
		expect([...(raw?.relations.keys() ?? [])]).toEqual([]);
		await orm
			.insert('authors')
			.values({ name: 'Cid', born: null, rate: '2', mood: 'bad' })
			.execute();
		expect(
			await orm.select('authors').orderBy('id').include('author_books').all(),
		).toStrictEqual([
			{
				id: 1,
				name: 'Ada',
				born: new Date(1815, 11, 10),
				rate: '1.50',
				mood: 'ok',
				author_books: [{ isbn: 'x', copy: 9007199254740993n, author_id: 1 }],
			},
			{
				id: 2,
				name: 'Bea',
				born: null,
				rate: '1.50',
				mood: 'ok',
				author_books: [],
			},
			{
				id: 3,
				name: 'Cid',
				born: null,
				rate: '2.00',
				mood: 'bad',
				author_books: [],
			},
		]);
		const unchecked = (table: string, ...columns: string[]) =>
			`"${table}": the file has no storage CHECK of this adapter for ${columns.map((name) => `"${name}"`).join(', ')}. A read stops on a value that is not of the declared type.`;
		for (const [options, names, warnings] of [
			[{ tables: ['audit?*'] }, ['audit.2026', 'audit_2026'], undefined],
			[{ tables: ['audit.*'] }, ['audit.2026'], undefined],
			[{ tables: ['audit?2026'] }, [], undefined],
			// Another table has the same enum with another order of labels.
			[{ tables: ['small'] }, ['small'], undefined],
			[
				{ tables: ['line*'] },
				['line\nend', 'lines'],
				[unchecked('lines', 'orderId')],
			],
			[
				{
					schema: 'MAIN',
					tables: ['books', 'names', 'audit*'],
					exclude: ['*.*'],
				},
				['audit_2026', 'books'],
				[
					'View "names" is left out of the schema.',
					unchecked('books', 'copy', 'author_id'),
				],
			],
		] as const) {
			const part = await getSchemaFromDb(adapter, options);
			expect([part.tableNames, part.warnings]).toEqual([names, warnings]);
			expect([...part.model.relations.keys()]).toEqual([]);
		}
		// A transaction reads the tables that it has created itself.
		await adapter.transaction(async (tx) => {
			await tx.executeRaw?.(
				'CREATE TABLE fresh (id TEXT NOT NULL PRIMARY KEY)',
			);
			expect(
				(await getSchemaFromDb(tx, { tables: ['fresh'] })).definition,
			).toEqual({
				fresh: { id: { type: 'text', dbType: 'text', primaryKey: true } },
			});
		});
		await expect(getSchemaFromDb(adapter, { schema: 'temp' })).rejects.toThrow(
			'SQLite schema "temp" is unsupported. Use main',
		);
		const { createSqliteCompileOnlyAdapter } = await import('./index.js');
		await expect(
			getSchemaFromDb(createSqliteCompileOnlyAdapter()),
		).rejects.toThrow('this SQLite adapter was created without a connection');
	},
);

test('says what a schema read from a file cannot create again', async () => {
	const database = openSqliteDatabase();
	onTestFinished(() => database.close());
	database.exec(`
		CREATE TABLE parents (id TEXT NOT NULL PRIMARY KEY);
		CREATE TABLE children (note TEXT, parentId INT REFERENCES parents);
		CREATE TABLE prices (amount decimal_text NOT NULL PRIMARY KEY);
		CREATE TABLE bids (amount decimal_text REFERENCES prices);
		CREATE TABLE stock (id TEXT NOT NULL PRIMARY KEY, code decimal_text UNIQUE);
		CREATE TABLE lots (stockId TEXT REFERENCES stock, at vector_blob(2) DEFAULT (zeroblob(8)));
		CREATE TABLE tags (stockId TEXT REFERENCES stock);
		CREATE TABLE moods (mood TEXT DEFAULT (lower('A')), CONSTRAINT "dbsp_enum:mood:mood" CHECK ("mood" IN ('a', 'b')));
		CREATE TABLE points (id TEXT NOT NULL PRIMARY KEY, at vector_blob(2) DEFAULT (zeroblob(8)));
		CREATE TABLE marks (pointId TEXT REFERENCES points);
		CREATE TABLE folded (kind TEXT COLLATE NOCASE, CONSTRAINT "dbsp_enum:size:kind" CHECK ("kind" IN ('a', 'b')));
		CREATE TABLE sized (kind VARCHAR(40), CONSTRAINT "dbsp_enum:size:kind" CHECK ("kind" IN ('a', 'b')));
		CREATE TABLE clock (made timestamp_text DEFAULT CURRENT_TIMESTAMP, sent timestamptz_text DEFAULT ((CURRENT_TIMESTAMP)), said TEXT DEFAULT CURRENT_TIMESTAMP);
		CREATE TABLE firm (ratio REAL, body BLOB, note TEXT) STRICT;
		CREATE TABLE named (n INT, CONSTRAINT DBSP_N_TYPE CHECK (n >= 0));
		CREATE TABLE down (id INTEGER PRIMARY KEY DESC);
		CREATE TABLE bare (id INTEGER PRIMARY KEY, note TEXT) WITHOUT ROWID;
		CREATE TABLE places (zone TEXT, code TEXT, PRIMARY KEY (zone, code)) WITHOUT ROWID;
		CREATE TABLE desks (label TEXT, zone_id TEXT, code TEXT, FOREIGN KEY (zone_id, code) REFERENCES places);
		INSERT INTO places VALUES ('a', '1'), ('a', '2');
		INSERT INTO desks VALUES ('first', 'a', '2');
	`);
	const adapter = createSqliteAdapter(database);
	const read = await getSchemaFromDb(adapter);
	const unchecked = (columns: string) =>
		`the file has no storage CHECK of this adapter for ${columns}. A read stops on a value that is not of the declared type.`;
	expect(read.warnings).toEqual([
		'"bare": This table is WITHOUT ROWID.',
		'"down"."sqlite_autoindex_down_1": Only ascending BINARY column index keys are supported',
		'"firm": This table is STRICT.',
		'"folded"."kind": may have a collation the SQLite adapter does not read',
		'"places": This table is WITHOUT ROWID.',
		`"bare": ${unchecked('"id"')}`,
		`"bids": ${unchecked('"amount"')}`,
		`"children": ${unchecked('"parentId"')}`,
		'"clock"."made": the file fills this column with CURRENT_TIMESTAMP, which is not the stored form of this adapter. The table that this schema creates writes the time in that form.',
		'"clock"."sent": the file fills this column with CURRENT_TIMESTAMP, which is not the stored form of this adapter. The table that this schema creates writes the time in that form.',
		`"clock": ${unchecked('"made", "sent"')}`,
		`"down": ${unchecked('"id"')}`,
		`"firm": ${unchecked('"ratio"')}`,
		`"lots": ${unchecked('"at"')}`,
		'"named": CHECK (n >= 0) has the name "DBSP_N_TYPE", which the DDL gives to its own CHECK, so the schema does not declare it.',
		`"named": ${unchecked('"n"')}`,
		`"points": ${unchecked('"at"')}`,
		`"prices": ${unchecked('"amount"')}`,
		`"sized": ${unchecked('"kind"')}`,
		`"stock": ${unchecked('"code"')}`,
		'"bids": this schema cannot create the table. SQLite table "bids", "amount": A decimal key needs a declared scale. Declare a scale such as numeric(12,2).',
		'"children": this schema cannot create the table. SQLite table "children", "parentId": foreign-key columns need compatible SQLite storage encodings',
		'"folded": this schema cannot create the table. SQLite table "folded", CHECK "dbsp_enum:size:kind": The CHECK matches a generated SQLite enum constraint',
		'"lots": this schema cannot create the table. SQLite table "lots", column "at": Use a fixed vector default, or NULL for a nullable vector column.',
		'"moods": this schema cannot create the table. SQLite table "moods", column "mood": Use a label of the enum as its default',
		'"points": this schema cannot create the table. SQLite table "points", column "at": Use a fixed vector default, or NULL for a nullable vector column.',
		'"prices": this schema cannot create the table. SQLite table "prices", "amount": A decimal key needs a declared scale. Declare a scale such as numeric(12,2).',
		'"sized": this schema cannot create the table. SQLite table "sized", CHECK "dbsp_enum:size:kind": The CHECK matches a generated SQLite enum constraint',
		'"stock": this schema cannot create the table. SQLite table "stock", "code": A decimal key needs a declared scale. Declare a scale such as numeric(12,2).',
	]);
	// The relations, keys and defaults of these tables stay in the schema.
	expect([...read.model.relations.keys()].sort()).toEqual([
		'bids.amount',
		'children.parent',
		'desks.zone',
		'lots.stock',
		'marks.point',
		'parents.parent_children',
		'places.desks',
		'points.point_marks',
		'prices.amount_bids',
		'stock.stock_lots',
		'stock.stock_tags',
		'tags.stock',
	]);
	const key = { type: 'integer', dbType: 'integer', primaryKey: true };
	expect(read.definition).toMatchObject({
		moods: { mood: { default: { sql: "lower('A')" } } },
		down: { id: { type: 'integer', dbType: 'integer' } },
		bare: { id: key },
	});
	expect(
		read.model.getTable('down')?.columns[0]?.autoIncrement,
	).toBeUndefined();
	expect(
		read.model.getTable('bare')?.columns[0]?.autoIncrement,
	).toBeUndefined();
	const orm = createOrm({ schema: read, adapter });
	expect(await orm.select('desks').include('zone').all()).toStrictEqual([
		{
			label: 'first',
			zone_id: 'a',
			code: '2',
			zone: { zone: 'a', code: '2' },
		},
	]);
	// The schema creates the other tables, and the clock writes a time that can be read.
	const rest = await getSchemaFromDb(adapter, {
		exclude: [
			'children',
			'prices',
			'bids',
			'stock',
			'lots',
			'moods',
			'points',
			'folded',
			'sized',
		],
	});
	const second = openSqliteDatabase();
	onTestFinished(() => second.close());
	for (const statement of generateDDL(rest.model)) second.exec(statement);
	expect(
		second
			.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY 1")
			.all()
			.map(({ name }) => name),
	).toEqual([
		'bare',
		'clock',
		'desks',
		'down',
		'firm',
		'marks',
		'named',
		'parents',
		'places',
		'tags',
	]);
	second.exec('INSERT INTO clock DEFAULT VALUES');
	const [times] = await createOrm({
		schema: rest,
		adapter: createSqliteAdapter(second),
	})
		.select('clock')
		.columns(['made', 'sent'])
		.all();
	expect(times).toStrictEqual({
		made: expect.any(Date),
		sent: expect.any(Date),
	});
});

test.each([
	[
		'Transfer a table as CSV',
		'id,body\n1,"a,b"\n2,\n\n2\n2\nimportCsv notes, record 2, column id\n',
	],
	[
		'Calculate with numbers',
		'[{"id":1,"total":"31.50","share":"3.5000000000000000"},{"id":2,"total":"0.00","share":null}]\n{"total":"31.50","quotient":1,"mean":1.5}\n',
	],
	[
		'Read the schema of an existing file',
		'[{"id":7,"department_id":1,"department":{"id":1,"name":"Sales"}}]\nTable "visits" is left out of the schema, with the foreign keys that refer to it: "made": Unsupported declared SQLite type "DATETIME"\n',
	],
])('runs the README example of "%s"', (heading, expected) => {
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	const section = readme.slice(readme.indexOf(`## ${heading}`));
	const example = /```js\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
	const output = execFileSync(
		process.execPath,
		['--input-type=module', '--eval', example],
		{ cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
	);
	expect(output).toBe(expected);
});
