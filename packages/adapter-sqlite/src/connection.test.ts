import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { createHookManager, createOrm, eq, schema } from '@dbsp/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createSqliteAdapter, openSqliteDatabase } from './index.js';
import * as statementExecutor from './statement.js';

const employees = schema({
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
	},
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
		INSERT INTO employees VALUES (99, 'Ignored')`;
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

test.each([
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
])(
	'propagates the same transaction loss after $sql',
	async ({ sql, rows, cause }) => {
		const database = openSqliteDatabase();
		onTestFinished(() => database.close());
		createTable(database);
		database.exec(`CREATE TRIGGER stop_write BEFORE INSERT ON employees WHEN new.id = 2
		BEGIN SELECT RAISE(ROLLBACK, 'native rollback receipt'); END`);
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const nativePrepare = database.prepare.bind(database);
		const causes: unknown[] = [];
		const prepare = vi.spyOn(database, 'prepare').mockImplementation((text) => {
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
		});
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
						expect((lost as Error).cause).toBe(causes[0]);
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
		expect(prepare).toHaveBeenCalledWith(sql);
		expect(causes).toHaveLength(cause === undefined ? 0 : 1);
		await expect(readAfterScope?.()).rejects.toBe(lost);
		await expect(rawAfterScope?.()).rejects.toBe(lost);
		expect(prepare.mock.calls).not.toContainEqual(['SELECT 5 AS queued']);
		expect(prepare.mock.calls).not.toContainEqual(['SELECT 6 AS sibling']);
		expect(prepare.mock.calls).not.toContainEqual(['SELECT 7 AS expired']);
		const readSql = 'SELECT "employees"."name" FROM "main"."employees"';
		expect(prepare).not.toHaveBeenCalledWith(readSql);
		expect(prepare).not.toHaveBeenCalledWith(`EXPLAIN QUERY PLAN ${readSql}`);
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
	await orm.sql('BEGIN').execute();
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

test('orders root transactions and standalone statements across adapters for one handle', async () => {
	const database = new DatabaseSync(':memory:');
	const release = latch();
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
		const prepare = vi.spyOn(database, 'prepare');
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
		const setting = orm.sql(settingSql).execute();
		let analysisRefusal: unknown;
		const analysis = read.explain({ analyze: true }).catch((error: unknown) => {
			analysisRefusal = error;
		});
		await setImmediate();
		const beforeRelease = [...events];
		const beforeReleaseRefusal = analysisRefusal;
		const preparedBeforeRelease = prepare.mock.calls.some(
			([sql]) => sql === settingSql,
		);
		release.release();
		await expect(first).rejects.toThrow('Cancel first');
		await second;
		await analysis;
		expect(await standalone).toStrictEqual([{ id: 2, name: 'Committed' }]);
		expect(await raw).toEqual([{ id: 2n }]);
		await expect(plan).resolves.toEqual(expect.stringMatching(/\S/));
		await setting;
		expect(preparedBeforeRelease).toBe(false);
		expect(prepare).toHaveBeenCalledWith(settingSql);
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
		release.release();
		database.close();
	}
});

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

test('returns the affected rows of each queued write with or without a projection', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	createTable(database);
	const orm = createOrm({
		schema: employees,
		adapter: createSqliteAdapter(database),
	});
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
});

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

test('invalidates queued savepoints when a constraint rolls back the native transaction', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK, name TEXT)',
		);
		const orm = createOrm({
			schema: employees,
			adapter: createSqliteAdapter(database),
		});
		const exec = vi.spyOn(database, 'exec');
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
		database.close();
	}
});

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
		await expect(childWork).resolves.toBeUndefined();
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

test('rejects unsupported options and restores a borrowed connection after read-only and failed commits', async () => {
	const database = openSqliteDatabase();
	try {
		createTable(database);
		database.exec(
			'CREATE TABLE jobs (employee INTEGER REFERENCES employees(id) DEFERRABLE INITIALLY DEFERRED)',
		);
		const definition = schema({
			...employees.definition,
			jobs: { employee: 'integer' },
		});
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const callback = vi.fn(async () => {});
		await expect(
			orm.transaction(callback, { signal: AbortSignal.abort() }),
		).rejects.toThrow('signal');
		await expect(
			orm.transaction(callback, { readOnly: true, lockTimeoutMs: 0 }),
		).rejects.toThrow('lockTimeoutMs');
		expect(callback).not.toHaveBeenCalled();
		await orm.transaction(
			async (tx) => {
				await expect(
					tx.insert('employees').values({ id: 1, name: 'Read only' }).execute(),
				).rejects.toThrow(/readonly/i);
				expect(await tx.select('employees').all()).toStrictEqual([]);
			},
			{ readOnly: true, isolationLevel: 'repeatable read' },
		);
		expect(database.prepare('PRAGMA query_only').get()?.query_only).toBe(0);
		await expect(
			orm.transaction(async (tx) => {
				await tx.insert('jobs').values({ employee: 99 }).execute();
			}),
		).rejects.toThrow('FOREIGN KEY constraint failed');
		expect(database.isTransaction).toBe(false);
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
		database.close();
	}
});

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

test('rolls back a write if its returned rows cannot be decoded', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec('CREATE TABLE employees(id INT PRIMARY KEY, amount BIGINT)');
		const orm = createOrm({
			schema: returnedIntegers,
			adapter: createSqliteAdapter(database),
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
			await tx.insert('employees').values({ id: 2, amount: 7n }).execute();
		});
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, amount: 3 },
			{ id: 2, amount: 7 },
		]);
	} finally {
		database.close();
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
