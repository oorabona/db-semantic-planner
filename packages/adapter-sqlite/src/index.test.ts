import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOrm, eq, schema } from '@dbsp/core';
import { expect, expectTypeOf, test } from 'vitest';
import {
	createSqliteAdapter,
	createSqliteCompileOnlyAdapter,
	openSqliteDatabase,
} from './index.js';

const employees = schema({
	employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
});

test('compiles the same read, named CTE, compound and write without a database', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const compileOnly = createSqliteCompileOnlyAdapter();
	const readSql =
		'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1';
	for (const adapter of [createSqliteAdapter(database), compileOnly]) {
		const orm = createOrm({ schema: employees, adapter });
		const read = orm.select('employees').columns(['id']).where(eq('id', 1));
		const other = orm.select('employees').columns(['id']).where(eq('id', 2));
		const cte = orm
			.withCte('picked')
			.as(read)
			.query((from) => from.select('picked').columns(['id']));
		const insert = orm
			.insert('employees')
			.values({ id: 3, name: 'Ba' })
			.returning(['id']);
		const update = orm
			.update('employees')
			.set({ name: 'Be' })
			.where(eq('id', 3));
		const remove = orm.delete('employees').where(eq('id', 3));
		const upsert = orm
			.upsert('employees')
			.values({ id: 3, name: 'Bo' })
			.onConflict(['id'])
			.doNothing();
		const dumps = [
			read.dump(),
			cte.dump(),
			read.unionAll(other).dump(),
			insert.dump(),
			update.dump(),
			remove.dump(),
			upsert.dump(),
		];
		expect(dumps.map(({ sql, params }) => [sql, params])).toStrictEqual([
			[readSql, [1n]],
			[
				`WITH "picked" AS (${readSql}) SELECT "picked"."id" FROM "picked"`,
				[1n],
			],
			[
				`${readSql} UNION ALL SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $2`,
				[1n, 2n],
			],
			[
				'INSERT INTO "main"."employees" ("id", "name") VALUES ($1, $2) RETURNING "employees"."id" AS "id"',
				[3n, 'Ba'],
			],
			[
				'UPDATE "main"."employees" SET "name" = $1 WHERE "employees"."id" = $2',
				['Be', 3n],
			],
			['DELETE FROM "main"."employees" WHERE "employees"."id" = $1', [3n]],
			[
				'INSERT INTO "main"."employees" ("id", "name") VALUES ($1, $2) ON CONFLICT ("id") DO NOTHING',
				[3n, 'Bo'],
			],
		]);
	}
	const orm = createOrm({ schema: employees, adapter: compileOnly });
	const read = orm.select('employees').columns(['id']).where(eq('id', 1));
	const cte = orm
		.withCte('picked')
		.as(read)
		.query((from) => from.select('picked').columns(['id']));
	const compound = read.unionAll(read);
	const raw = orm.sql(' SELECT ?; ', [2n]);
	expect(raw.dump()).toStrictEqual({ sql: ' SELECT ?; ', params: [2n] });
	expect(compileOnly.connectionAvailability).toMatchObject({
		status: 'unavailable',
	});
	expect(compileOnly.executionAvailable?.()).toBe(false);
	const operation = compileOnly.compile(read.plan(), {
		model: employees.model,
	});
	const refusal =
		'Use createSqliteAdapter with a database path or an open connection.';
	await expect(read.all()).rejects.toThrow(refusal);
	await expect(read.explain()).rejects.toThrow(refusal);
	await expect(cte.all()).rejects.toThrow(refusal);
	await expect(compound.all()).rejects.toThrow(refusal);
	await expect(compound.explain()).rejects.toThrow(refusal);
	await expect(
		orm.insert('employees').values({ id: 1, name: 'A' }).execute(),
	).rejects.toThrow(refusal);
	await expect(raw.all()).rejects.toThrow(refusal);
	await expect(raw.execute()).rejects.toThrow(refusal);
	await expect(
		orm.insert('employees').values({ id: 3, name: 'Ba' }).execute(),
	).rejects.toThrow(refusal);
	await expect(
		orm.transaction(() => {
			throw new Error('transaction callback ran');
		}),
	).rejects.toThrow(refusal);
	await expect(
		compileOnly.transaction(() => {
			throw new Error('transaction callback ran');
		}),
	).rejects.toThrow(refusal);
	await expect(compileOnly.execute(operation)).rejects.toThrow(refusal);
	await expect(compileOnly.executeWithMeta?.(operation)).rejects.toThrow(
		refusal,
	);
	await expect(compileOnly.explain?.(operation)).rejects.toThrow(refusal);
});

test('the exported compile-only factory does not construct DatabaseSync', () => {
	const child = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'--eval',
			`
		import assert from 'node:assert/strict';
		import { createRequire, syncBuiltinESMExports } from 'node:module';
		const require = createRequire(import.meta.url);
		const sqlite = require('node:sqlite');
		const threads = require('node:worker_threads');
		let databaseAttempts = 0;
		let workerAttempts = 0;
		sqlite.DatabaseSync = class { constructor() { databaseAttempts++; throw new Error('DatabaseSync constructor probe'); } };
		threads.Worker = class { constructor() { workerAttempts++; throw new Error('Worker constructor probe'); } };
		syncBuiltinESMExports();
		const { Worker } = await import('node:worker_threads');
		assert.throws(() => new Worker(''), /Worker constructor probe/);
		const { createSqliteCompileOnlyAdapter, openSqliteDatabase } = await import('@dbsp/adapter-sqlite');
		const { createOrm, eq, schema } = await import('@dbsp/core');
		assert.throws(() => openSqliteDatabase(), /DatabaseSync constructor probe/);
		assert.deepEqual([databaseAttempts, workerAttempts], [1, 1]);
		const orm = createOrm({ schema: schema({ employees: { id: { type: 'integer', primaryKey: true }, name: 'text' } }), adapter: createSqliteCompileOnlyAdapter() });
		const read = orm.select('employees').columns(['id']).where(eq('id', 1));
		const { sql, params } = read.dump();
		assert.equal(sql, 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1');
		assert.deepEqual(params, [1n]);
		orm.withCte('picked').as(read).query((from) => from.select('picked').columns(['id'])).dump();
		read.unionAll(read).dump();
		orm.insert('employees').values({ id: 1, name: 'Ada' }).dump();
		orm.update('employees').set({ name: 'Bea' }).where(eq('id', 1)).dump();
		orm.delete('employees').where(eq('id', 1)).dump();
		orm.upsert('employees').values({ id: 1, name: 'Bo' }).onConflict(['id']).doNothing().dump();
		const unavailable = /created without a connection/;
		await assert.rejects(() => read.all(), unavailable);
		await assert.rejects(() => orm.sql('SELECT 1').all(), unavailable);
		await assert.rejects(() => read.explain(), unavailable);
		await assert.rejects(() => orm.transaction(() => { throw new Error('transaction callback ran'); }), unavailable);
		assert.deepEqual([databaseAttempts, workerAttempts], [1, 1]);
	`,
		],
		{ cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' },
	);
	expect(child.status, child.stderr).toBe(0);
});

const packagePath = fileURLToPath(new URL('../', import.meta.url));

function nodeOutput(args: string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync(process.execPath, args, {
		cwd: packagePath,
		encoding: 'utf8',
		env,
		timeout: 10_000,
	}).trim();
}

test('opens a fresh in-memory database for each call without a path', () => {
	const first = openSqliteDatabase();
	try {
		expect(first).toBeInstanceOf(DatabaseSync);
		expectTypeOf(first).toEqualTypeOf<DatabaseSync>();
		expect(first.prepare('PRAGMA journal_mode').all()).toEqual([
			{ journal_mode: 'memory' },
		]);
		const second = openSqliteDatabase();
		try {
			first.exec('CREATE TABLE employees (name TEXT NOT NULL)');
			first.prepare('INSERT INTO employees (name) VALUES (?)').run('Ada');
			expect(first.prepare('SELECT name FROM employees').all()).toEqual([
				{ name: 'Ada' },
			]);
			expect(second.prepare('SELECT name FROM sqlite_schema').all()).toEqual(
				[],
			);
		} finally {
			if (second !== first) second.close();
		}
	} finally {
		first.close();
	}
});

test('reopens the supplied file with its rows intact', () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-'));
	const path = join(directory, 'employees.sqlite');
	try {
		const first = openSqliteDatabase(path);
		try {
			first.exec(
				'CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
			);
			first
				.prepare('INSERT INTO employees (id, name) VALUES (?, ?)')
				.run(1, 'Ada');
		} finally {
			first.close();
		}

		const reopened = new DatabaseSync(path, { readOnly: true });
		try {
			expect(reopened.prepare('SELECT id, name FROM employees').all()).toEqual([
				{ id: 1, name: 'Ada' },
			]);
		} finally {
			reopened.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('reports an unavailable file path', () => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-'));
	try {
		const path = join(directory, 'missing', 'employees.sqlite');
		expect(() => openSqliteDatabase(path).close()).toThrow(
			'unable to open database file',
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('reports the native opening failure before pending SQLite writes can run', async (test) => {
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-'));
	test.onTestFinished(() =>
		rmSync(directory, { recursive: true, force: true }),
	);
	const { createSqliteAdapter: openOwned } = await import(
		'@dbsp/adapter-sqlite'
	);
	const adapter = openOwned(join(directory, 'missing', 'employees.sqlite'));
	const orm = createOrm({ schema: employees, adapter });
	const [write, read, closing] = await Promise.allSettled([
		orm.insert('employees').values({ id: 1, name: 'Ada' }).execute(),
		orm.sql('SELECT 1').all(),
		adapter.close(),
	] as const);
	if (write.status !== 'rejected')
		throw new Error('Expected native opening refusal.');
	expect(write.reason).toMatchObject({
		message: 'SQLite worker failed: unable to open database file',
		cause: { code: 'ERR_SQLITE_ERROR', errcode: 14 },
	});
	if (read.status !== 'rejected' || closing.status !== 'rejected')
		throw new Error('Expected the queued read and close to fail.');
	expect(read.reason).toBe(write.reason);
	expect(closing.reason).toBe(write.reason);
	await expect(orm.sql('SELECT 1').all()).rejects.toBe(write.reason);
});

test('loads the built worker from ESM and an idle adapter lets the process exit', () => {
	const output = nodeOutput([
		'--input-type=module',
		'--eval',
		`
		import { createSqliteAdapter, introspect } from '@dbsp/adapter-sqlite';
		const adapter = createSqliteAdapter(':memory:');
		const catalogue = await introspect(adapter);
		console.log(typeof catalogue.getTable, catalogue.tables.size);
	`,
	]);
	expect(output).toBe('function 0');
});

test('loads the built worker with require and closes it from CommonJS', () => {
	// The native worker runs outside the Vitest coverage session.
	const env = process.env.DBSP_COVERAGE
		? {
				...process.env,
				NODE_V8_COVERAGE: join(
					packagePath,
					'../../coverage/profiles/adapter-sqlite/native',
				),
			}
		: undefined;
	const output = nodeOutput(
		[
			'--eval',
			`
		const { createSqliteAdapter, introspect } = require('@dbsp/adapter-sqlite');
		(async () => {
			const adapter = createSqliteAdapter(':memory:');
			console.log((await introspect(adapter)).tables.size);
			await adapter.close();
			console.log('closed');
		})().catch(error => { console.error(error); process.exitCode = 1; });
	`,
		],
		env,
	);
	expect(output).toBe('0\nclosed');
});

test('opens a temporary database and keeps the configured file journal', async (test) => {
	const { createSqliteAdapter: openOwned } = await import(
		'@dbsp/adapter-sqlite'
	);
	const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-journal-'));
	test.onTestFinished(() =>
		rmSync(directory, { recursive: true, force: true }),
	);
	const path = join(directory, 'owned.sqlite');
	const database = openSqliteDatabase(path);
	try {
		expect(database.prepare('PRAGMA journal_mode=wal').all()).toEqual([
			{ journal_mode: 'wal' },
		]);
	} finally {
		database.close();
	}
	const temporary = openOwned('');
	const file = openOwned(path);
	try {
		const tempOrm = createOrm({ schema: employees, adapter: temporary });
		const fileOrm = createOrm({ schema: employees, adapter: file });
		expect(await tempOrm.sql('PRAGMA database_list').all()).toEqual([
			{ seq: 0n, name: 'main', file: '' },
		]);
		expect(await tempOrm.sql('PRAGMA journal_mode').all()).toEqual([
			{ journal_mode: 'delete' },
		]);
		expect(await fileOrm.sql('PRAGMA journal_mode').all()).toEqual([
			{ journal_mode: 'wal' },
		]);
	} finally {
		await Promise.all([temporary.close(), file.close()]);
	}
});

test('keeps a built worker referenced between messages in migration and transaction callbacks', () => {
	const output = nodeOutput([
		'--input-type=module',
		'--eval',
		`
		import assert from 'node:assert/strict';
		import { createOrm, schema } from '@dbsp/core';
		import { createSqliteAdapter, introspect, migrateSqlite } from '@dbsp/adapter-sqlite';
		const adapter = createSqliteAdapter(':memory:');
		const definition = schema({ employees: { id: { type: 'integer', primaryKey: true } } });
		const later = () => new Promise(resolve => setTimeout(resolve, 25).unref());
		try {
			await migrateSqlite(adapter, { schema: definition, steps: [{
				kind: 'once', phase: 'after-generated-ddl', id: 'seed', digest: 'first',
				apply: async tx => {
					await later();
					await tx.insert('employees').values({ id: 1 }).execute();
				},
			}] });
			const orm = createOrm({ schema: definition, adapter });
			await orm.transaction(async tx => {
				await later();
				await tx.insert('employees').values({ id: 2 }).execute();
			});
			assert.equal((await introspect(adapter)).getTable('employees').name, 'employees');
			assert.deepEqual(await orm.select('employees').orderBy('id').all(), [{ id: 1 }, { id: 2 }]);
		} finally {
			await adapter.close();
		}
		console.log('closed after both callbacks');
		`,
	]);
	expect(output).toBe('closed after both callbacks');
});

test('explains how to bundle the adapter when the adjacent worker file is absent', () => {
	const directory = mkdtempSync(
		join(packagePath, 'node_modules', '.dbsp-sidecar-'),
	);
	try {
		const dist = join(packagePath, 'dist');
		for (const file of readdirSync(dist)) {
			if (file.endsWith('.js') && file !== 'worker-entry.js')
				copyFileSync(join(dist, file), join(directory, file));
		}
		copyFileSync(
			join(packagePath, 'package.json'),
			join(directory, 'package.json'),
		);
		const output = nodeOutput([
			'--input-type=module',
			'--eval',
			`
			const { createSqliteAdapter } = await import(process.argv[1]);
			const adapter = createSqliteAdapter(':memory:');
			try { await adapter.executeRaw('BEGIN'); }
			catch (error) { console.log(error.message); }
		`,
			pathToFileURL(join(directory, 'index.js')).href,
		]);
		expect(output).toContain(
			'keep @dbsp/adapter-sqlite external in your bundler',
		);
		expect(output).not.toContain('unknown');
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('captures a relative database path before the worker opens it', () => {
	const first = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-path-'));
	const second = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-path-'));
	try {
		for (const [directory, table] of [
			[first, 'expected'],
			[second, 'unexpected'],
		] as const) {
			const database = openSqliteDatabase(join(directory, 'owned.sqlite'));
			try {
				database.exec(`CREATE TABLE ${table} (id INTEGER)`);
			} finally {
				database.close();
			}
		}
		const output = nodeOutput([
			'--eval',
			`
			const threads = require('node:worker_threads');
			threads.Worker = class extends threads.Worker {
				constructor(...args) {
					process.chdir(process.argv[2]);
					super(...args);
				}
			};
			require('node:module').syncBuiltinESMExports();
			const { createSqliteAdapter, introspect } = require('@dbsp/adapter-sqlite');
			(async () => {
				process.chdir(process.argv[1]);
				const adapter = createSqliteAdapter('owned.sqlite');
				try { console.log([...((await introspect(adapter)).tables.keys())].join(',')); }
				finally { await adapter.close(); }
			})().catch(error => { console.error(error); process.exitCode = 1; });
		`,
			first,
			second,
		]);
		expect(output).toBe('expected');
	} finally {
		rmSync(first, { recursive: true, force: true });
		rmSync(second, { recursive: true, force: true });
	}
});

test('directs SQLite URI options to the caller-opened connection', async () => {
	const { createSqliteAdapter } = await import('@dbsp/adapter-sqlite');
	const uri = 'file::memory:?cache=shared';
	expect(() => createSqliteAdapter(uri)).toThrow(
		'pass an open SQLite connection for a file: URI',
	);
	const database = openSqliteDatabase(uri);
	try {
		expect(database.location()).toBeNull();
		expect(createSqliteAdapter(database).executionAvailable?.()).toBe(true);
	} finally {
		database.close();
	}
});

test.skipIf(process.platform === 'win32')(
	'lets SQLite resolve a parent segment after a symlink',
	async () => {
		const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-symlink-'));
		const first = join(directory, 'first');
		const second = join(directory, 'second');
		mkdirSync(first);
		mkdirSync(join(second, 'child'), { recursive: true });
		symlinkSync(join(second, 'child'), join(first, 'link'));
		try {
			for (const [location, table] of [
				[first, 'lexical'],
				[second, 'native'],
			] as const) {
				const database = openSqliteDatabase(join(location, 'owned.sqlite'));
				try {
					database.exec(`CREATE TABLE ${table} (id INTEGER)`);
				} finally {
					database.close();
				}
			}
			const { createSqliteAdapter, introspect } = await import(
				'@dbsp/adapter-sqlite'
			);
			const adapter = createSqliteAdapter(`${first}/link/../owned.sqlite`);
			try {
				expect([...(await introspect(adapter)).tables.keys()]).toStrictEqual([
					'native',
				]);
			} finally {
				await adapter.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test('reports synchronous worker construction failure through its operations', () => {
	const output = nodeOutput([
		'--eval',
		`
		const assert = require('node:assert/strict');
		const threads = require('node:worker_threads');
		threads.Worker = class extends threads.Worker {
			constructor() { throw new Error('injected construction failure'); }
		};
		require('node:module').syncBuiltinESMExports();
		const { createSqliteAdapter, introspect } = require('@dbsp/adapter-sqlite');
		(async () => {
			const adapter = createSqliteAdapter(':memory:');
			const error = await introspect(adapter).catch(error => error);
			assert.match(error.message, /injected construction failure/);
			assert.equal(await adapter.close().catch(error => error), error);
			console.log('closed');
		})().catch(error => { console.error(error); process.exitCode = 1; });
	`,
	]);
	expect(output).toBe('closed');
});

test('close awaits worker exit after a startup refusal', () => {
	const output = nodeOutput([
		'--eval',
		`
		const assert = require('node:assert/strict');
		const threads = require('node:worker_threads');
		const state = new SharedArrayBuffer(4);
		threads.Worker = class extends threads.Worker {
			constructor() {
				super(
					"const { parentPort, workerData } = require('node:worker_threads');" +
					"parentPort.postMessage({kind:'startup-error',error:{name:'Error',message:'injected startup refusal'}});" +
					"setTimeout(() => {Atomics.store(new Int32Array(workerData),0,1);parentPort.close();},100);",
					{ eval: true, workerData: state },
				);
			}
		};
		require('node:module').syncBuiltinESMExports();
		const { createSqliteAdapter, introspect } = require('@dbsp/adapter-sqlite');
		(async () => {
			const adapter = createSqliteAdapter(':memory:');
			const operation = introspect(adapter).catch(error => error);
			const closed = adapter.close().catch(error => error);
			const error = await operation;
			assert.match(error.message, /injected startup refusal/);
			assert.equal(await closed, error);
			assert.equal(Atomics.load(new Int32Array(state), 0), 1);
			console.log('exited');
		})().catch(error => { console.error(error); process.exitCode = 1; });
	`,
	]);
	expect(output).toBe('exited');
});

test.each(['memory', 'file'])(
	'enforces foreign keys and identifier quoting on a %s database',
	(kind) => {
		const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-'));
		try {
			const path =
				kind === 'file' ? join(directory, 'employees.sqlite') : undefined;
			const database = openSqliteDatabase(path);
			try {
				database.exec(`
					CREATE TABLE departments (id INTEGER PRIMARY KEY);
					CREATE TABLE employees (department_id INTEGER REFERENCES departments (id));
				`);
				expect(() =>
					database.prepare('INSERT INTO employees VALUES (?)').run(1),
				).toThrow('FOREIGN KEY constraint failed');
				expect(
					database.prepare('SELECT department_id FROM employees').all(),
				).toEqual([]);
				expect(() =>
					database.prepare('SELECT "employee_id" FROM employees'),
				).toThrow('no such column: "employee_id"');
			} finally {
				database.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
