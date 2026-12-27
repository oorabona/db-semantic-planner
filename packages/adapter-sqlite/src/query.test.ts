import { createOrm, eq, schema } from '@dbsp/core';
import { expect, test, vi } from 'vitest';
import { createSqliteAdapter, openSqliteDatabase } from './index.js';

test('refuses a borrowed handle with foreign keys disabled and a later UTF-16 setup', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec('PRAGMA foreign_keys = OFF');
		expect(() => createSqliteAdapter(database)).toThrow(
			'Run PRAGMA foreign_keys = ON',
		);
		expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(0);
		database.exec('PRAGMA foreign_keys = ON');
		const orm = createOrm({
			schema: schema({ employees: { name: 'text' } }),
			adapter: createSqliteAdapter(database),
		});
		database.exec(`
			PRAGMA encoding = 'UTF-16le';
			CREATE TABLE employees (name TEXT);
			INSERT INTO employees VALUES ('é'), ('Ā');
		`);
		await expect(orm.select('employees').orderBy('name').all()).rejects.toThrow(
			'Use a UTF-8 SQLite database',
		);
	} finally {
		database.close();
	}
});

test('refuses an identifier the shared compiler would truncate', async () => {
	const database = openSqliteDatabase();
	try {
		const short = 'x'.repeat(63);
		const long = 'x'.repeat(64);
		database.exec(`
			CREATE TABLE "${short}" (id INTEGER);
			CREATE TABLE "${long}" (id INTEGER);
			INSERT INTO "${short}" VALUES (63);
			INSERT INTO "${long}" VALUES (64);
		`);
		const orm = createOrm({
			schema: schema({ [long]: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const prepare = vi.spyOn(database, 'prepare');
		await expect(orm.select(long).all()).rejects.toThrow(
			'The shared compiler cannot preserve SQLite table',
		);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('refuses ambiguous sort origins and DISTINCT ordering outside its projection', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE employees (id INTEGER, rank INTEGER, name TEXT);
			INSERT INTO employees VALUES (1, 2, 'Ada'), (2, 1, 'Ada');
		`);
		const orm = createOrm({
			schema: schema({
				employees: { id: 'integer', rank: 'integer', name: 'text' },
			}),
			adapter: createSqliteAdapter(database),
		});
		const { id, rank } = orm.tables.employees;
		const prepare = vi.spyOn(database, 'prepare');
		await expect(
			orm
				.select('employees')
				.columns([id.as('Rank'), rank])
				.orderBy('rank')
				.limit(1)
				.all(),
		).rejects.toThrow('Ordering with an ambiguous alias');
		await expect(
			orm.select('employees').columns(['name']).distinct().orderBy('id').all(),
		).rejects.toThrow(
			'Include the ORDER BY column in the SELECT DISTINCT projection',
		);
		expect(prepare).not.toHaveBeenCalled();
		const row = await orm
			.select('employees')
			.where(eq('id', 1))
			.columns([id.as('__proto__')])
			.first();
		expect(Object.hasOwn(row ?? {}, '__proto__')).toBe(true);
		expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(row, '__proto__')?.value).toBe(1);
	} finally {
		database.close();
	}
});

test('records the native SQLite error for an identifier that needs dialect quoting', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees ("autoincrement" INTEGER); INSERT INTO employees VALUES (1)',
		);
		const orm = createOrm({
			schema: schema({ employees: { autoincrement: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const query = orm
			.select('employees')
			.columns(['autoincrement'])
			.where(eq('autoincrement', 1));
		expect(query.dump().sql).toBe(
			'SELECT employees.autoincrement FROM main.employees WHERE employees.autoincrement = $1',
		);
		expect(query.dump().params).toStrictEqual([1n]);
		// #2222 supplies the SQLite identifier renderer.
		await expect(query.all()).rejects.toMatchObject({
			errcode: 1,
			message: expect.stringContaining('syntax error'),
		});
	} finally {
		database.close();
	}
});
