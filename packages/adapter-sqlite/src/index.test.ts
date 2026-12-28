import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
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
		'Use createSqliteAdapter(database) to execute database operations.';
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
		assert.deepEqual([databaseAttempts, workerAttempts], [1, 1]);
	`,
		],
		{ cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' },
	);
	expect(child.status, child.stderr).toBe(0);
});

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
