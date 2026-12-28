import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, expectTypeOf, test } from 'vitest';
import { openSqliteDatabase } from './index.js';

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
