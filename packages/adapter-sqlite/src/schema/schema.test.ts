import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createOrm, ref, schema } from '@dbsp/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
	compareSchemata,
	createSqliteAdapter,
	generateDDL,
	introspect,
	openSqliteDatabase,
} from '../index.js';

function open(test: {
	onTestFinished: (callback: () => void) => void;
}): DatabaseSync {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	return database;
}

function runReadmeExample(heading: string): unknown {
	const readme = readFileSync(
		new URL('../../README.md', import.meta.url),
		'utf8',
	);
	const section = readme.split(`## ${heading}\n`)[1]?.split('\n## ')[0];
	const example = /^\x60{3}js\n([\s\S]*?)^\x60{3}/m.exec(section ?? '')?.[1];
	if (!example)
		throw new Error(`Missing JavaScript example in README section ${heading}.`);
	const result = spawnSync(
		process.execPath,
		['--input-type=module', '--eval', example],
		{
			cwd: fileURLToPath(new URL('../../', import.meta.url)),
			encoding: 'utf8',
		},
	);
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

it('runs the JSONB and DISTINCT ON README example using the package exports', () => {
	expect(runReadmeExample('JSONB filters and one row per group')).toStrictEqual(
		[{ id: 1, label: 'Ada' }],
	);
});

it('runs the aggregate README example using the package exports', () => {
	expect(runReadmeExample('Group rows and compute aggregates')).toStrictEqual([
		{ team: 'sales', members: 2 },
	]);
});

it('runs the computed reads README example using the package exports', () => {
	expect(runReadmeExample('Compute labels and integer values')).toStrictEqual([
		{ id: 1, label: 'client', span: 6 },
	]);
});

it('runs the native SQL, plan and offline README example using the package exports', () => {
	expect(
		runReadmeExample('Run raw SQL, inspect plans and compile offline'),
	).toStrictEqual({
		inserted: [{ id: 1 }],
		plan: expect.stringMatching(/\S/),
		sql: 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1',
		params: ['1'],
	});
});

it('runs the window README example using the package exports', () => {
	expect(runReadmeExample('Rank rows and calculate windows')).toStrictEqual([
		{ id: 1, position: 1 },
		{ id: 2, position: 1 },
	]);
});

describe('SQLite schema', () => {
	const decimal = { type: 'decimal' } as const;
	const scaled = { type: 'decimal', dbType: 'numeric(4,2)' } as const;
	const priceId = { type: 'integer', primaryKey: true } as const;
	const decimalKeyError =
		'A decimal key needs a declared scale. Declare a scale such as numeric(12,2).';

	it.each([
		[
			'a primary key',
			schema({ prices: { amount: { ...decimal, primaryKey: true } } }).model,
		],
		[
			'an inline unique key',
			schema({ prices: { id: priceId, amount: { ...decimal, unique: true } } })
				.model,
		],
		[
			'a composite unique key',
			schema(
				{ prices: { id: priceId, region: 'text', amount: decimal } },
				{
					prices: {
						uniqueConstraints: [
							{ name: 'price_per_region', columns: ['region', 'amount'] },
						],
					},
				},
			).model,
		],
		[
			'a unique index',
			schema(
				{ prices: { id: priceId, amount: decimal } },
				{
					prices: {
						indexes: [
							{ name: 'unique_price', columns: ['amount'], unique: true },
						],
					},
				},
			).model,
		],
		[
			'a partial unique index',
			schema(
				{ prices: { id: priceId, amount: decimal } },
				{
					prices: {
						indexes: [{ columns: ['amount'], unique: true, where: 'id > 0' }],
					},
				},
			).model,
		],
		[
			'a foreign key',
			schema(
				{
					prices: { id: priceId, amount: decimal },
					rates: { amount: { ...scaled, primaryKey: true } },
				},
				{
					prices: {
						foreignKeys: [
							ref('rates', { columns: ['amount'], references: ['amount'] }),
						],
					},
				},
			).model,
		],
	] as const)('refuses an unscaled decimal in %s', (_key, model) => {
		expect(() => generateDDL(model)).toThrow(
			`SQLite table "prices", "amount": ${decimalKeyError}`,
		);
	});

	it('refuses a noncanonical SQL default on a decimal key', () => {
		const { model } = schema({
			prices: {
				id: priceId,
				amount: { ...scaled, unique: true, default: { sql: "'1.0'" } },
			},
		});
		expect(() => generateDDL(model)).toThrow(
			'SQLite table "prices", "amount": A decimal key SQL default must be canonical fixed-scale text. Use a decimal value as the default.',
		);
	});

	it.each(['json', 'jsonb'] as const)(
		'refuses a %s key but retains the original JSON as a non-key value',
		async (type) => {
			const database = open({ onTestFinished });
			const keyed = schema({
				documents: { id: priceId, payload: { type, unique: true } },
			});
			expect(() => generateDDL(keyed.model)).toThrow(
				'SQLite table "documents", "payload": A JSON or JSONB column does not have portable key equality.',
			);
			const plain = schema({ documents: { id: priceId, payload: { type } } });
			for (const sql of generateDDL(plain.model)) database.exec(sql);
			const orm = createOrm({
				schema: plain,
				adapter: createSqliteAdapter(database),
			});
			for (const [id, payload] of [
				[1, '{"x":1.0}'],
				[2, '{"x":1.00}'],
			] as const)
				await orm.insert('documents').values({ id, payload }).execute();
			expect(
				database.prepare('SELECT * FROM documents ORDER BY id').all(),
			).toEqual([
				{ id: 1, payload: '{"x":1.0}' },
				{ id: 2, payload: '{"x":1.00}' },
			]);
		},
	);

	it.each([
		{
			type: 'uuid',
			dbType: 'uuid',
			sql: "'01234567-89AB-CDEF-0123-456789ABCDEF'",
		},
		{ type: 'date', dbType: 'date', sql: 'CURRENT_TIMESTAMP' },
		{ type: 'string', dbType: 'time', sql: "'09:00:00.1'" },
		{ type: 'string', dbType: 'text[]', sql: `'["a", null]'` },
		{ type: 'bigint', dbType: 'int8[]', sql: `'["9223372036854775808"]'` },
		{ type: 'bigint', dbType: 'bigint', sql: '9223372036854775808' },
		{ type: 'bigint', dbType: 'bigint', sql: '9007199254740993 + 0.0' },
		{ type: 'string', dbType: 'varchar(12)', sql: '1.00' },
		{ type: 'string', dbType: 'varchar(2)', sql: "'a  '" },
		{ type: 'text', dbType: 'text', sql: "'a' || 'b'" },
		{
			type: 'number',
			dbType: 'double precision',
			sql: '4503599627370496.500000000000000001',
		},
	] as const)(
		'refuses SQL key default $sql for $dbType',
		({ type, dbType, sql }) => {
			const { model } = schema({
				prices: {
					id: priceId,
					amount: { type, dbType, default: { sql }, unique: true },
				},
			});
			expect(() => generateDDL(model)).toThrow(
				'SQLite table "prices", "amount": A key SQL default must use the same storage representation as a bound value.',
			);
		},
	);

	it('checks the default on a foreign key child independently of its canonical parent', () => {
		const definition = schema(
			{
				parents: { id: { type: 'uuid', primaryKey: true } },
				children: {
					id: priceId,
					parent_id: {
						type: 'uuid',
						default: { sql: "'01234567-89AB-CDEF-0123-456789ABCDEF'" },
					},
				},
			},
			{
				children: {
					foreignKeys: [
						ref('parents', { columns: ['parent_id'], references: ['id'] }),
					],
				},
			},
		);
		expect(() => generateDDL(definition.model)).toThrow(
			'SQLite table "children", "parent_id": A key SQL default must use the same storage representation as a bound value.',
		);
	});

	it.each(['-9223372036854775808', '9223372036854775807'])(
		'keeps the exact signed bigint default %s on a unique column',
		async (value) => {
			const database = open({ onTestFinished });
			const definition = schema({
				items: {
					id: priceId,
					amount: {
						type: 'bigint',
						js: 'string',
						unique: true,
						default: { sql: value },
					},
				},
			});
			for (const sql of generateDDL(definition.model)) database.exec(sql);
			const orm = createOrm({
				schema: definition,
				adapter: createSqliteAdapter(database),
			});
			await orm.insert('items').values({ id: 1 }).execute();
			await expect(
				orm.insert('items').values({ id: 2, amount: value }).execute(),
			).rejects.toThrow('UNIQUE constraint failed: items.amount');
			expect(await orm.select('items').all()).toStrictEqual([
				{ id: 1, amount: value },
			]);
		},
	);

	it('accepts a quoted boolean default with exact integer affinity', async (test) => {
		const database = open(test);
		const definition = schema({
			flags: {
				id: priceId,
				active: { type: 'boolean', unique: true, default: { sql: "'1'" } },
			},
		});
		for (const sql of generateDDL(definition.model)) database.exec(sql);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		await orm.insert('flags').values({ id: 1 }).execute();
		await expect(
			orm.insert('flags').values({ id: 2, active: true }).execute(),
		).rejects.toThrow('UNIQUE constraint failed: flags.active');
		expect(await orm.select('flags').all()).toStrictEqual([
			{ id: 1, active: true },
		]);
	});

	it('uses the encoded float default for both keyed and ordinary columns', async (test) => {
		const database = open(test);
		const value = 1.6305031405698478e303;
		const float = {
			type: 'number',
			dbType: 'double precision',
			default: value,
		} as const;
		const definition = schema({
			measurements: {
				id: priceId,
				keyed: { ...float, unique: true },
				ordinary: float,
			},
		});
		for (const sql of generateDDL(definition.model)) database.exec(sql);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const write = orm.insert('measurements').values({ id: 1 });
		const { sql, params } = write.dump();
		expect([sql, params]).toStrictEqual([
			'INSERT INTO "main"."measurements" ("id") VALUES ($1)',
			[1n],
		]);
		await write.execute();
		expect(await orm.select('measurements').all()).toStrictEqual([
			{ id: 1, keyed: value, ordinary: value },
		]);
		await expect(
			orm.insert('measurements').values({ id: 2, keyed: value }).execute(),
		).rejects.toThrow('UNIQUE constraint failed: measurements.keyed');
		const observed = introspect(database);
		expect(
			observed.tables
				.get('measurements')
				?.columns.map(({ name, default: fallback }) => [name, fallback]),
		).toStrictEqual([
			['id', undefined],
			['keyed', value],
			['ordinary', value],
		]);
		const diff = compareSchemata(definition.model, observed);
		expect([diff.changes, diff.refusals]).toStrictEqual([[], []]);
	});

	it.each([
		{ source: 'typed', value: '1.0' },
		{ source: 'canonical SQL', value: { sql: "((/* key default */ '1.00'))" } },
	])(
		'uses the same fixed scale for an explicit unique value and its $source default',
		async ({ value }) => {
			const database = open({ onTestFinished });
			const definition = schema({
				prices: {
					id: priceId,
					amount: { ...scaled, unique: true, default: value },
				},
			});
			for (const statement of generateDDL(definition.model))
				database.exec(statement);
			const orm = createOrm({
				schema: definition,
				adapter: createSqliteAdapter(database),
			});
			await orm.insert('prices').values({ id: 1 }).execute();
			await expect(
				orm.insert('prices').values({ id: 2, amount: '1.004' }).execute(),
			).rejects.toThrow('UNIQUE constraint failed: prices.amount');
			await orm.insert('prices').values({ id: 3, amount: '1.015' }).execute();
			expect(
				await orm
					.select('prices')
					.columns(['id', 'amount'])
					.orderBy('id')
					.all(),
			).toStrictEqual([
				{ id: 1, amount: '1.00' },
				{ id: 3, amount: '1.02' },
			]);
			expect(
				compareSchemata(definition.model, introspect(database)).refusals,
			).toStrictEqual([]);
		},
	);

	it('accepts a nonunique index on an unscaled decimal', (test) => {
		const database = open(test);
		const { model } = schema(
			{ prices: { id: priceId, amount: decimal } },
			{ prices: { indexes: [{ name: 'price_amount', columns: ['amount'] }] } },
		);
		for (const statement of generateDDL(model)) database.exec(statement);
		const observed = introspect(database);
		expect(observed.warnings).toStrictEqual([]);
		expect(compareSchemata(model, observed).changes).toStrictEqual([]);
	});

	it('runs the schema README example using the package exports', () => {
		expect(runReadmeExample('Create and inspect a schema')).toStrictEqual({
			columns: ['id', 'name'],
			row: { id: 1, name: 'Ada' },
			warnings: [],
			changes: [],
			refusals: [],
		});
	});

	it('runs the migration README example using the package exports', () => {
		expect(runReadmeExample('Migrate a database')).toStrictEqual({
			plan: ['rebuild_table'],
			outcome: 'applied',
			check: 'no-drift',
			rows: [{ id: 1, name: 'Ada', note: null }],
		});
	});

	it('creates only in main and reads constraints and a partial index back', (test) => {
		const database = open(test);
		database.exec('CREATE TEMP TABLE employees (name TEXT, department_id INT)');
		const { model } = schema(
			{
				departments: { id: 'bigint' },
				employees: {
					id: 'integer',
					department_id: ref('departments', {
						type: 'integer',
						nullable: false,
					}),
					name: { type: 'text', unique: true },
				},
			},
			{
				employees: {
					checkConstraints: [
						{ name: 'name not empty', expression: 'length(name) > 0' },
					],
					indexes: [
						{
							name: 'active_names',
							columns: ['name'],
							where: "name <> 'Hidden'",
						},
					],
				},
			},
		);
		const sql = generateDDL(model);
		expect(sql).toStrictEqual([
			'CREATE TABLE "main"."departments" (\n  "id" BIGINT NOT NULL,\n  PRIMARY KEY ("id"),\n  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = \'integer\'))\n);',
			'CREATE TABLE "main"."employees" (\n  "id" INT NOT NULL,\n  "department_id" INT NOT NULL,\n  "name" TEXT NOT NULL UNIQUE,\n  PRIMARY KEY ("id"),\n  FOREIGN KEY ("department_id") REFERENCES "departments" ("id"),\n  CONSTRAINT "name not empty" CHECK (length(name) > 0),\n  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = \'integer\' AND "id" BETWEEN -2147483648 AND 2147483647)),\n  CONSTRAINT "dbsp_department_id_type" CHECK ("department_id" IS NULL OR (typeof("department_id") = \'integer\' AND "department_id" BETWEEN -2147483648 AND 2147483647))\n);',
			'CREATE INDEX "main"."active_names" ON "employees" ("name") WHERE name <> \'Hidden\';',
			'CREATE INDEX "main"."idx_employees_department_id" ON "employees" ("department_id");',
		]);
		for (const statement of sql.slice(0, -1)) database.exec(statement);
		const plan = () =>
			database
				.prepare('EXPLAIN QUERY PLAN DELETE FROM main.departments WHERE id = 1')
				.all()
				.map((row) => row.detail);
		expect(plan()).toContain('SCAN employees');
		database.exec(sql.at(-1)!);
		expect(plan()).toContain(
			'SEARCH employees USING COVERING INDEX idx_employees_department_id (department_id=?)',
		);
		database.exec(
			"INSERT INTO main.departments VALUES (1); INSERT INTO main.employees VALUES (2, 1, 'Ada')",
		);
		expect(
			database.prepare('SELECT * FROM main.employees').all(),
		).toStrictEqual([
			expect.objectContaining({ id: 2, department_id: 1, name: 'Ada' }),
		]);
		expect(() =>
			database.exec("INSERT INTO main.employees VALUES (3, 5, 'Missing')"),
		).toThrow('FOREIGN KEY constraint failed');
		expect(
			database.prepare("PRAGMA temp.index_list('employees')").all(),
		).toStrictEqual([]);
		const read = introspect(database);
		expect(read.warnings).toStrictEqual([]);
		const observed = read.tables.get('employees');
		expect(observed).toMatchObject({
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'department_id', type: 'integer', nullable: false },
				{ name: 'name', type: 'text', nullable: false, unique: true },
			],
			primaryKey: 'id',
			checkConstraints: [
				{ name: 'name not empty', expression: 'CHECK (length(name) > 0)' },
			],
			foreignKeys: [
				{
					columns: ['department_id'],
					references: { table: 'departments', columns: ['id'] },
					onDelete: 'NO ACTION',
					onUpdate: 'NO ACTION',
				},
			],
		});
		expect(
			new Map(observed?.indexes.map((index) => [index.name, index])),
		).toStrictEqual(
			new Map([
				[
					'idx_employees_department_id',
					{
						name: 'idx_employees_department_id',
						columns: ['department_id'],
						unique: false,
					},
				],
				[
					'active_names',
					{
						name: 'active_names',
						columns: ['name'],
						unique: false,
						where: "name <> 'Hidden'",
					},
				],
			]),
		);
		expect([
			...read.sqlite.get('employees')!.storageChecks.keys(),
		]).toStrictEqual(['dbsp_id_type', 'dbsp_department_id_type']);
	});

	it('uses the assignment encoding for defaults and constrains generated IDs', (test) => {
		const database = open(test);
		const { model } = schema({
			employees: {
				id: { type: 'integer', autoIncrement: true },
				active: { type: 'boolean', default: false },
				price: {
					type: 'decimal',
					dbType: 'numeric(24,4)',
					default: '12345678901234567890.1200',
				},
				rounded: { type: 'decimal', dbType: 'numeric(4,-2)', default: '1250' },
				payload: { type: 'json', dbType: 'json', default: '1.0' },
				metadata: { type: 'jsonb', default: '{}' },
				tags: { type: 'string', dbType: 'text[]', default: ['Ada', null] },
				totals: {
					type: 'bigint',
					dbType: 'int8[]',
					default: [9223372036854775807n],
				},
				rank: { type: 'integer', dbType: 'smallint', default: -32768 },
				balance: { type: 'bigint', default: -9223372036854775808n },
				name: { type: 'string', default: "O'Brien" },
				data: {
					type: 'string',
					dbType: 'bytea',
					default: new Uint8Array([0, 255]),
				},
				created_at: {
					type: 'timestamp',
					default: { sql: 'now /* clock */ ( )' },
				},
				local_time: {
					type: 'timestamp',
					dbType: 'timestamp',
					default: { sql: 'CURRENT_TIMESTAMP' },
				},
				external_id: { type: 'uuid', default: { sql: 'gen_random_uuid ()' } },
				native_clock: { type: 'text', default: { sql: 'CURRENT_TIMESTAMP' } },
			},
		});
		for (const statement of generateDDL(model)) database.exec(statement);
		database.exec(
			'INSERT INTO employees DEFAULT VALUES; INSERT INTO employees DEFAULT VALUES',
		);
		const query = database.prepare('SELECT * FROM employees ORDER BY id');
		query.setReadBigInts(true);
		const [first, second] = query.all();
		const uuid = expect.stringMatching(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		const common = {
			active: 0n,
			price: '12345678901234567890.1200',
			rounded: '1300',
			payload: '1.0',
			metadata: '{}',
			tags: '["Ada",null]',
			totals: '["9223372036854775807"]',
			rank: -32768n,
			balance: -9223372036854775808n,
			name: "O'Brien",
			data: new Uint8Array([0, 255]),
			created_at: expect.stringMatching(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
			),
			local_time: expect.stringMatching(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/,
			),
			external_id: uuid,
			native_clock: expect.stringMatching(
				/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
			),
		};
		expect({ ...first }).toStrictEqual({ ...common, id: 1n });
		expect({ ...second }).toStrictEqual({ ...common, id: 2n });
		expect(first?.external_id).not.toBe(second?.external_id);
		const read = introspect(database);
		expect(read.warnings).toStrictEqual([]);
		expect(read.sqlite.get('employees')?.rowidGeneration).toBe('autoincrement');
		const { changes, refusals } = compareSchemata(model, read);
		expect(changes).toStrictEqual([]);
		expect(refusals).toStrictEqual([]);
		expect(read.sqlite.get('employees')?.columns.get('rounded')).toStrictEqual({
			declaredType: 'decimal_text(4,-2)',
			defaultSql: "'1300'",
		});
		expect(read.tables.get('employees')?.columns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'created_at', default: 'now()' }),
				expect.objectContaining({ name: 'local_time', default: 'now()' }),
				expect.objectContaining({
					name: 'external_id',
					default: 'gen_random_uuid()',
				}),
			]),
		);
		database.exec(
			"UPDATE sqlite_sequence SET seq=2147483647 WHERE name='employees'",
		);
		expect(() => database.exec('INSERT INTO employees DEFAULT VALUES')).toThrow(
			'CHECK constraint failed: dbsp_id_type',
		);
		expect(() =>
			database.exec('INSERT INTO employees(id, active) VALUES (10, 2)'),
		).toThrow('CHECK constraint failed: dbsp_active_type');
		expect(() =>
			database.exec("INSERT INTO employees(id, tags) VALUES (10, '{}')"),
		).toThrow('CHECK constraint failed: dbsp_tags_type');
		expect(() =>
			database.exec("INSERT INTO employees(id, payload) VALUES (10, 'raw')"),
		).toThrow('CHECK constraint failed: dbsp_payload_type');
		for (const [column, value] of [
			['payload', 'true\0suffix'],
			['metadata', '{}\0suffix'],
			['tags', '[]\0suffix'],
		] as const) {
			expect(() =>
				database
					.prepare(`INSERT INTO employees(id, ${column}) VALUES (10, ?)`)
					.run(value),
			).toThrow(`CHECK constraint failed: dbsp_${column}_type`);
		}
		expect(() =>
			database.exec("INSERT INTO employees(id, price) VALUES (10, X'31')"),
		).toThrow('CHECK constraint failed: dbsp_price_type');
	});

	it('distinguishes defaults and prevents NULL in an ordinary primary key', (test) => {
		const database = open(test);
		database.exec(
			'CREATE TABLE native_items (id INT PRIMARY KEY); INSERT INTO native_items DEFAULT VALUES',
		);
		database.exec(`
			CREATE TABLE native_defaults (
				stamp TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z','now'))
			);
		`);
		expect({
			...database.prepare('SELECT * FROM native_items').get(),
		}).toStrictEqual({
			id: null,
		});
		const { model } = schema({
			items: {
				id: { type: 'integer', nullable: true },
				sql_null: {
					type: 'json',
					dbType: 'json',
					nullable: true,
					default: null,
				},
				json_null: {
					type: 'json',
					dbType: 'json',
					nullable: true,
					default: 'null',
				},
				missing: { type: 'json', dbType: 'json', nullable: true },
			},
		});
		for (const statement of generateDDL(model)) database.exec(statement);
		expect(() => database.exec('INSERT INTO items DEFAULT VALUES')).toThrow(
			'NOT NULL constraint failed: items.id',
		);
		database.exec('INSERT INTO items(id) VALUES (1)');
		expect({ ...database.prepare('SELECT * FROM items').get() }).toStrictEqual({
			id: 1,
			sql_null: null,
			json_null: 'null',
			missing: null,
		});
		const read = introspect(database);
		expect(read.sqlite.get('items')?.columns).toStrictEqual(
			new Map([
				['id', { declaredType: 'INT', defaultSql: null }],
				['sql_null', { declaredType: 'json_text', defaultSql: 'NULL' }],
				['json_null', { declaredType: 'json_text', defaultSql: "'null'" }],
				['missing', { declaredType: 'json_text', defaultSql: null }],
			]),
		);
		expect(read.tables.get('native_defaults')?.columns).toStrictEqual([
			{
				name: 'stamp',
				type: 'text',
				originalDbType: 'text',
				nullable: true,
				default: { sql: "strftime('%Y-%m-%dT%H:%M:%f000Z','now')" },
			},
		]);
	});

	it('applies a whole-key delete action and refuses a partial one', (test) => {
		const database = open(test);
		const modelWithAction = (onDeleteColumns: string[]) =>
			schema(
				{
					parents: {
						a: { type: 'integer', primaryKey: true },
						b: { type: 'integer', primaryKey: true },
					},
					children: {
						a: { type: 'integer', nullable: true },
						b: { type: 'integer', nullable: true },
					},
				},
				{
					children: {
						foreignKeys: [
							ref('parents', {
								columns: ['a', 'b'],
								references: ['a', 'b'],
								onDelete: 'SET NULL',
								onDeleteColumns,
							}),
						],
					},
				},
			).model;
		for (const statement of generateDDL(modelWithAction(['b', 'a']))) {
			database.exec(statement);
		}
		database.exec(
			'INSERT INTO parents VALUES (1, 2); INSERT INTO children VALUES (1, 2); DELETE FROM parents',
		);
		expect({
			...database.prepare('SELECT * FROM children').get(),
		}).toStrictEqual({
			a: null,
			b: null,
		});
		expect(
			introspect(database).tables.get('children')?.foreignKeys,
		).toStrictEqual([
			{
				columns: ['a', 'b'],
				references: { table: 'parents', columns: ['a', 'b'] },
				onDelete: 'SET NULL',
				onUpdate: 'NO ACTION',
			},
		]);
		expect(() => generateDDL(modelWithAction(['a']))).toThrow(
			'SQLite ON DELETE SET NULL or SET DEFAULT must change the entire foreign key',
		);
	});

	it('preserves lexical CHECK boundaries and current SQL after native ALTER', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE "odd'name" (
				id INT NOT NULL,
				label TEXT DEFAULT 'check (literal)',
				CONSTRAINT foo CONSTRAINT "bar name" CHECK (
					id > (0 /* check (comment) */) AND label <> 'CHECK(ignored)'
				)
			);
			CREATE INDEX "odd index" ON "odd'name" (id) WHERE id <> 0;
			ALTER TABLE "odd'name" ADD COLUMN other TEXT;
			ALTER TABLE "odd'name" RENAME COLUMN id TO employee_id;
			CREATE TABLE regular (id INTEGER PRIMARY KEY);
			CREATE TABLE generated (id INTEGER PRIMARY KEY AUTOINCREMENT);
			CREATE TABLE nullable (id INT PRIMARY KEY);
			CREATE TABLE sized (name varchar   ( +40 ), price decimal_text ( 7 , - 2 ),
				balance decimal_text(/*precision*/8,/*scale*/+2));
			CREATE TABLE strict_known (name TEXT) STRICT;
		`);
		const read = introspect(database);
		expect(read.warnings).toStrictEqual([
			{
				table: 'regular',
				object: 'id',
				reason: 'This INTEGER PRIMARY KEY uses native rowid generation.',
				advisory: true,
			},
			{
				table: 'strict_known',
				reason: 'This table is STRICT. dbsp leaves it STRICT.',
				advisory: true,
			},
		]);
		expect(read.tables.get("odd'name")).toMatchObject({
			columns: [
				{ name: 'employee_id' },
				{ name: 'label', default: { sql: "'check (literal)'" } },
				{ name: 'other' },
			],
			checkConstraints: [
				{
					name: 'bar name',
					expression:
						"CHECK (\n\t\t\t\t\temployee_id > (0 /* check (comment) */) AND label <> 'CHECK(ignored)'\n\t\t\t\t)",
				},
			],
			indexes: [
				{
					name: 'odd index',
					columns: ['employee_id'],
					where: 'employee_id <> 0',
				},
			],
		});
		expect(read.sqlite.get('regular')?.rowidGeneration).toBe('rowid');
		expect(read.sqlite.get('generated')?.rowidGeneration).toBe('autoincrement');
		expect(read.sqlite.get('sized')?.strict).toBe(false);
		expect(read.sqlite.get('strict_known')?.strict).toBe(true);
		expect(read.tables.get('regular')?.columns[0]).toMatchObject({
			nullable: false,
		});
		expect(
			read.tables.get('regular')?.columns[0]?.autoIncrement,
		).toBeUndefined();
		expect(read.tables.get('generated')?.columns[0]).toMatchObject({
			nullable: false,
			autoIncrement: true,
		});
		expect(read.tables.get('nullable')?.columns[0]).toMatchObject({
			nullable: true,
		});
		expect(read.tables.get('sized')?.columns).toStrictEqual([
			{
				name: 'name',
				type: 'string',
				originalDbType: 'varchar(40)',
				nullable: true,
			},
			{
				name: 'price',
				type: 'decimal',
				originalDbType: 'numeric(7,-2)',
				nullable: true,
			},
			{
				name: 'balance',
				type: 'decimal',
				originalDbType: 'numeric(8,2)',
				nullable: true,
			},
		]);
	});

	it('resolves an implicit composite key and reports ambiguous native clauses', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE departments (region TEXT COLLATE BINARY NOT NULL, id INT NOT NULL, label TEXT COLLATE NOCASE,
				PRIMARY KEY (region, id));
			CREATE TABLE employees (region TEXT, department_id INT,
				FOREIGN KEY (region, department_id) REFERENCES DEPARTMENTS NOT DEFERRABLE);
			CREATE TABLE jobs (id INT NOT NULL PRIMARY KEY);
			CREATE TABLE temporary_staff (region TEXT, department_id INT, job_id INT REFERENCES jobs(id),
				FOREIGN KEY (region, department_id) REFERENCES departments DEFERRABLE INITIALLY DEFERRED);
			CREATE TABLE incomplete_reference (id INT REFERENCES departments);
			CREATE TABLE custom_match (region TEXT, department_id INT,
				FOREIGN KEY (region, department_id) REFERENCES departments
					ON DELETE SET DEFAULT MATCH "regional key");
			CREATE TABLE match (id INT NOT NULL PRIMARY KEY);
			CREATE TABLE literal_match (id INT REFERENCES match DEFAULT match CHECK (id > 0)
				CONSTRAINT match CHECK (id < 100));
			CREATE TABLE checks (id INT,
				CONSTRAINT Name CHECK (id >= 0),
				CONSTRAINT name CHECK (id <> 1),
				CHECK (id <> 100));
		`);
		const read = introspect(database);
		expect(read.tables.get('employees')?.foreignKeys).toStrictEqual([
			{
				columns: ['region', 'department_id'],
				references: { table: 'departments', columns: ['region', 'id'] },
				onDelete: 'NO ACTION',
				onUpdate: 'NO ACTION',
			},
		]);
		expect(read.tables.get('temporary_staff')?.foreignKeys).toStrictEqual([
			{
				columns: ['job_id'],
				references: { table: 'jobs', columns: ['id'] },
				onDelete: 'NO ACTION',
				onUpdate: 'NO ACTION',
			},
		]);
		expect(read.tables.get('custom_match')?.foreignKeys).toStrictEqual([]);
		expect(read.tables.get('literal_match')?.foreignKeys).toStrictEqual([
			{
				columns: ['id'],
				references: { table: 'match', columns: ['id'] },
				onDelete: 'NO ACTION',
				onUpdate: 'NO ACTION',
			},
		]);
		expect(read.tables.get('incomplete_reference')?.foreignKeys).toStrictEqual(
			[],
		);
		expect(read.tables.get('checks')?.checkConstraints).toStrictEqual([
			{ name: 'sqlite_check_1', expression: 'CHECK (id <> 100)' },
		]);
		expect(read.warnings).toStrictEqual([
			{
				table: 'checks',
				object: 'Name',
				reason: 'Ambiguous CHECK constraint: CHECK (id >= 0)',
			},
			{
				table: 'checks',
				object: 'name',
				reason: 'Ambiguous CHECK constraint: CHECK (id <> 1)',
			},
			{
				table: 'departments',
				object: 'label',
				reason: 'may have a collation the SQLite adapter does not read',
			},
			{
				table: 'custom_match',
				object: 'foreign key 0 (region, department_id)',
				reason: 'SQLite foreign-key MATCH clauses are unsupported',
			},
			{
				table: 'incomplete_reference',
				object: 'foreign key 0 (id)',
				reason:
					'Cannot resolve the referenced key on SQLite table "departments"',
			},
			{
				table: 'temporary_staff',
				object: 'foreign key 0 (region, department_id)',
				reason: 'Deferrable SQLite foreign keys are unsupported',
			},
		]);
	});

	it('preserves distinct key order and reads the native unique index identity', (test) => {
		const database = open(test);
		const { model } = schema(
			{
				pair: {
					b: { type: 'integer', primaryKey: true },
					a: { type: 'integer', primaryKey: true },
				},
			},
			{
				pair: {
					primaryKey: { columns: ['a', 'b'] },
					uniqueConstraints: [{ name: 'reverse_pair', columns: ['b', 'a'] }],
				},
			},
		);
		const sql = generateDDL(model);
		expect(sql).toStrictEqual([
			'CREATE TABLE "main"."pair" (\n  "b" INT NOT NULL,\n  "a" INT NOT NULL,\n  PRIMARY KEY ("a", "b"),\n  CONSTRAINT "reverse_pair" UNIQUE ("b", "a"),\n  CONSTRAINT "dbsp_b_type" CHECK ("b" IS NULL OR (typeof("b") = \'integer\' AND "b" BETWEEN -2147483648 AND 2147483647)),\n  CONSTRAINT "dbsp_a_type" CHECK ("a" IS NULL OR (typeof("a") = \'integer\' AND "a" BETWEEN -2147483648 AND 2147483647))\n);',
		]);
		for (const statement of sql) database.exec(statement);
		const read = introspect(database);
		expect(read.warnings).toStrictEqual([]);
		expect(read.tables.get('pair')?.primaryKey).toStrictEqual(['a', 'b']);
		expect(read.tables.get('pair')?.uniqueConstraints).toStrictEqual([
			{ name: 'sqlite_autoindex_pair_2', columns: ['b', 'a'] },
		]);
	});

	it('reports native conflict policies and keeps their keys readable', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE bad_parent (key TEXT, PRIMARY KEY (key COLLATE NOCASE));
			CREATE TABLE bad_child (key TEXT REFERENCES bad_parent(key));
			CREATE TABLE conflicts (
				id INT NOT NULL PRIMARY KEY ON CONFLICT REPLACE,
				code TEXT UNIQUE ON CONFLICT IGNORE,
				unaffected TEXT UNIQUE ON CONFLICT ABORT,
				required INT NOT NULL ON CONFLICT FAIL,
				UNIQUE (id, code) ON CONFLICT REPLACE,
				UNIQUE (code, id)
			);
			INSERT INTO bad_parent VALUES ('abc');
		`);
		expect(() => database.exec("INSERT INTO bad_child VALUES ('abc')")).toThrow(
			'foreign key mismatch',
		);
		const read = introspect(database);
		expect(read.tables.get('bad_parent')?.primaryKey).toBeUndefined();
		expect(read.tables.get('bad_child')?.foreignKeys).toStrictEqual([]);
		const conflicts = read.tables.get('conflicts');
		expect(conflicts?.primaryKey).toBe('id');
		expect(conflicts?.columns).toStrictEqual([
			{
				name: 'id',
				type: 'integer',
				originalDbType: 'integer',
				nullable: false,
			},
			{
				name: 'code',
				type: 'text',
				originalDbType: 'text',
				nullable: true,
				unique: true,
			},
			{
				name: 'unaffected',
				type: 'text',
				originalDbType: 'text',
				nullable: true,
				unique: true,
			},
			{
				name: 'required',
				type: 'integer',
				originalDbType: 'integer',
				nullable: false,
			},
		]);
		expect(conflicts?.uniqueConstraints).toStrictEqual([
			{ name: 'sqlite_autoindex_conflicts_5', columns: ['code', 'id'] },
			{ name: 'sqlite_autoindex_conflicts_4', columns: ['id', 'code'] },
		]);
		expect(read.warnings).toStrictEqual([
			{
				table: 'bad_parent',
				object: 'sqlite_autoindex_bad_parent_1',
				reason: 'Only ascending BINARY column index keys are supported',
			},
			...[
				['PRIMARY KEY (id)', 'REPLACE'],
				['UNIQUE (code)', 'IGNORE'],
				['UNIQUE (unaffected)', 'ABORT'],
				['NOT NULL (required)', 'FAIL'],
				['UNIQUE (id, code)', 'REPLACE'],
			].map(([object, policy]) => ({
				table: 'conflicts',
				object,
				reason: `This constraint uses ON CONFLICT ${policy}. dbsp leaves the policy in place.`,
				advisory: true,
			})),
			{
				table: 'bad_child',
				object: 'foreign key 0 (key)',
				reason:
					'Cannot resolve the referenced key on SQLite table "bad_parent"',
			},
		]);
	});

	it('preserves Unicode identifiers that begin with a nonbreaking space', (test) => {
		const database = open(test);
		const flag = '\u00a0flag';
		const { model } = schema(
			{ items: { id: 'integer', [flag]: 'integer' } },
			{
				items: {
					indexes: [{ name: 'flagged', columns: [flag], where: `${flag} > 0` }],
				},
			},
		);
		const sql = generateDDL(model);
		expect(sql).toStrictEqual([
			'CREATE TABLE "main"."items" (\n  "id" INT NOT NULL,\n  "\u00a0flag" INT NOT NULL,\n  PRIMARY KEY ("id"),\n  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = \'integer\' AND "id" BETWEEN -2147483648 AND 2147483647)),\n  CONSTRAINT "dbsp_\u00a0flag_type" CHECK ("\u00a0flag" IS NULL OR (typeof("\u00a0flag") = \'integer\' AND "\u00a0flag" BETWEEN -2147483648 AND 2147483647))\n);',
			'CREATE INDEX "main"."flagged" ON "items" ("\u00a0flag") WHERE \u00a0flag > 0;',
		]);
		for (const statement of sql) database.exec(statement);
		database.exec(`
			CREATE INDEX \u00a0WHERE ON items (\u00a0flag) WHERE \u00a0flag <> 0;
			CREATE TABLE native (id INTEGER PRIMARY KEY, \u00a0autoincrement INT, \u00a0check TEXT);
		`);
		const read = introspect(database);
		expect(read.warnings).toStrictEqual([
			{
				table: 'native',
				object: 'id',
				reason: 'This INTEGER PRIMARY KEY uses native rowid generation.',
				advisory: true,
			},
		]);
		expect(read.sqlite.get('native')?.rowidGeneration).toBe('rowid');
		expect(
			read.tables.get('native')?.columns[0]?.autoIncrement,
		).toBeUndefined();
		expect(
			new Map(
				read.tables
					.get('items')
					?.indexes.map(({ name, where }) => [name, where]),
			),
		).toStrictEqual(
			new Map([
				['flagged', '\u00a0flag > 0'],
				['\u00a0WHERE', '\u00a0flag <> 0'],
			]),
		);
	});

	it('keeps recognized storage checks beside an unread column', (test) => {
		const database = open(test);
		for (const statement of generateDDL(
			schema({ items: { id: 'integer' } }).model,
		)) {
			database.exec(statement);
		}
		database.exec('ALTER TABLE items ADD COLUMN amount NUMERIC');
		const read = introspect(database);
		expect(read.tables.has('items')).toBe(false);
		expect(read.warnings).toStrictEqual([
			{
				table: 'items',
				object: 'amount',
				reason: 'Unsupported declared SQLite type "NUMERIC"',
			},
		]);
		expect(read.sqlite.get('items')?.storageChecks).toStrictEqual(
			new Map([
				[
					'dbsp_id_type',
					'CHECK ("id" IS NULL OR (typeof("id") = \'integer\' AND "id" BETWEEN -2147483648 AND 2147483647))',
				],
			]),
		);
	});

	it('warns about unread facts and reads other tables despite PRAGMA homonyms', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE employees (id INT, name TEXT);
			CREATE TEMP TABLE employees (temporary INT);
			CREATE TABLE pragma_table_xinfo(marker TEXT);
			CREATE TABLE outside_scope (exact DECIMAL(20,4), misleading decimal_text(/*INT*/8,2));
			CREATE INDEX main.employee_expr ON employees(lower(name));
			CREATE TABLE collated (name TEXT COLLATE NOCASE);
			CREATE TABLE descending (id INTEGER PRIMARY KEY DESC);
			CREATE TABLE custom_guard (
				id INT,
				CONSTRAINT dbsp_id_type CHECK (typeof(id) = 'integer')
			);
		`);
		const read = introspect(database);
		expect(
			read.tables.get('employees')?.columns.map(({ name }) => name),
		).toStrictEqual(['id', 'name']);
		expect(
			read.tables.get('pragma_table_xinfo')?.columns.map(({ name }) => name),
		).toStrictEqual(['marker']);
		expect(read.tables.has('outside_scope')).toBe(false);
		expect(read.tables.get('employees')?.indexes).toStrictEqual([]);
		expect(
			read.sqlite.get('outside_scope')?.columns.get('exact')?.declaredType,
		).toBe('DECIMAL(20,4)');
		expect(read.sqlite.get('descending')?.rowidGeneration).toBeUndefined();
		expect(read.sqlite.get('custom_guard')?.storageChecks.size).toBe(0);
		expect(read.tables.get('custom_guard')?.checkConstraints).toEqual([
			{ name: 'dbsp_id_type', expression: "CHECK (typeof(id) = 'integer')" },
		]);
		expect(read.warnings).toEqual(
			expect.arrayContaining([
				{
					table: 'outside_scope',
					object: 'exact',
					reason: 'Unsupported declared SQLite type "DECIMAL(20,4)"',
				},
				{
					table: 'outside_scope',
					object: 'misleading',
					reason: 'Unsupported declared SQLite type "decimal_text(/*INT*/8,2)"',
				},
				{
					table: 'employees',
					object: 'employee_expr',
					reason: 'Only ascending BINARY column index keys are supported',
				},
				{
					table: 'collated',
					object: 'name',
					reason: 'may have a collation the SQLite adapter does not read',
				},
				{
					table: 'descending',
					object: 'sqlite_autoindex_descending_1',
					reason: 'Only ascending BINARY column index keys are supported',
				},
			]),
		);
	});

	it('uses one catalogue snapshot across a committed schema change', (test) => {
		const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-catalogue-'));
		const path = join(directory, 'database.sqlite');
		const writer = openSqliteDatabase(path);
		const reader = openSqliteDatabase(path);
		test.onTestFinished(() => {
			reader.close();
			writer.close();
			rmSync(directory, { recursive: true, force: true });
		});
		writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INT)');
		const prepare = reader.prepare.bind(reader);
		let changed = false;
		vi.spyOn(reader, 'prepare').mockImplementation((statement) => {
			if (statement.startsWith('PRAGMA main.table_xinfo') && !changed) {
				writer.exec('ALTER TABLE items ADD COLUMN note TEXT');
				changed = true;
			}
			return prepare(statement);
		});
		expect(
			introspect(reader)
				.tables.get('items')
				?.columns.map(({ name }) => name),
		).toStrictEqual(['id']);
		expect(changed).toBe(true);
		expect(
			introspect(reader)
				.tables.get('items')
				?.columns.map(({ name }) => name),
		).toStrictEqual(['id', 'note']);
	});

	it('preserves the caller’s deferred check setting and pending violation', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE parent(id INT PRIMARY KEY);
			CREATE TABLE child(id INT REFERENCES parent(id));
			PRAGMA defer_foreign_keys = ON;
		`);
		introspect(database);
		database.exec(
			'BEGIN; INSERT INTO child VALUES (1); INSERT INTO parent VALUES (1); COMMIT',
		);
		database.exec(
			'BEGIN; PRAGMA defer_foreign_keys = ON; INSERT INTO child VALUES (2)',
		);
		introspect(database);
		expect(() => database.exec('COMMIT')).toThrow(
			'FOREIGN KEY constraint failed',
		);
		database.exec('ROLLBACK');
		expect(database.prepare('SELECT * FROM child').all()).toEqual([
			expect.objectContaining({ id: 1 }),
		]);
		database.exec('BEGIN; CREATE TABLE pending (id INT)');
		expect(introspect(database).tables.has('pending')).toBe(true);
		database.exec('ROLLBACK');
		expect(introspect(database).tables.has('pending')).toBe(false);
	});

	it('reads the same catalogue on a caller connection configured for bigint rows and arrays', (test) => {
		const database = open(test);
		const prepare = database.prepare.bind(database);
		vi.spyOn(database, 'prepare').mockImplementation((sql) => {
			const statement = prepare(sql);
			statement.setReadBigInts(true);
			statement.setReturnArrays(true);
			return statement;
		});
		database.exec(`
			CREATE TABLE departments (id INT NOT NULL PRIMARY KEY);
			CREATE TABLE employees (id INT REFERENCES departments(id));
			CREATE INDEX employees_id ON employees(id);
			PRAGMA defer_foreign_keys = ON;
		`);
		expect(database.prepare('PRAGMA defer_foreign_keys').get()).toStrictEqual([
			1n,
		]);
		const read = introspect(database);
		expect(read.warnings).toStrictEqual([]);
		expect(read.tables.get('employees')).toStrictEqual({
			name: 'employees',
			columns: [
				{
					name: 'id',
					type: 'integer',
					originalDbType: 'integer',
					nullable: true,
				},
			],
			foreignKeys: [
				{
					columns: ['id'],
					references: { table: 'departments', columns: ['id'] },
					onDelete: 'NO ACTION',
					onUpdate: 'NO ACTION',
				},
			],
			indexes: [{ name: 'employees_id', columns: ['id'], unique: false }],
		});
		expect(database.prepare('PRAGMA defer_foreign_keys').get()).toStrictEqual([
			1n,
		]);
	});

	it('preserves deferred checks when the caller prohibits resetting the flag', (test) => {
		const database = open(test);
		database.exec(
			'CREATE TABLE parent (id INT); PRAGMA defer_foreign_keys = ON',
		);
		const exec = database.exec.bind(database);
		const denied = new Error('Deferred foreign-key setting is read-only');
		vi.spyOn(database, 'exec').mockImplementation((statement) => {
			if (/^PRAGMA defer_foreign_keys = ON$/i.test(statement)) throw denied;
			exec(statement);
		});
		expect(() => introspect(database)).toThrow(denied);
		expect(
			database.prepare('PRAGMA defer_foreign_keys').get()?.defer_foreign_keys,
		).toBe(1);
	});

	it.each([
		['"pg_catalog"."timestamptz"(3)', 'Use the default precision'],
		['pg_catalog."float4"', 'Use double precision'],
	])('suggests a supported SQLite variant for %s', (dbType, hint) => {
		const { model } = schema({
			employees: { id: 'integer', measurement: { type: 'string', dbType } },
		});
		expect(() => generateDDL(model)).toThrow(
			`SQLite table "employees", "measurement": Unsupported SQLite type ${dbType} for column "measurement". ${hint}`,
		);
	});

	it('rejects SQLite-incompatible declarations before returning any SQL', () => {
		const partialParent = schema(
			{
				parent: { a: 'integer', b: 'integer' },
				child: { a: 'integer', b: 'integer' },
			},
			{
				parent: {
					indexes: [{ columns: ['a', 'b'], unique: true, where: 'a > 0' }],
				},
				child: {
					foreignKeys: [
						ref('parent', { columns: ['a', 'b'], references: ['a', 'b'] }),
					],
				},
			},
		);
		expect(() => generateDDL(partialParent.model)).toThrow(
			'needs a complete declared unique key',
		);
		const distinct = schema(
			{
				employees: { name: { type: 'string', nullable: true } },
			},
			{
				employees: {
					indexes: [
						{
							name: 'unique_name',
							columns: ['name'],
							unique: true,
							nullsNotDistinct: true,
						},
					],
				},
			},
		);
		expect(() => generateDDL(distinct.model)).toThrow('NULLS NOT DISTINCT');
		expect(() =>
			generateDDL(schema({ sqlite_internal: { id: 'integer' } }).model),
		).toThrow('uses a reserved name');
		expect(() =>
			generateDDL(
				schema({
					departments: { id: 'integer' },
					employees: {
						id: 'integer',
						department_id: ref('departments', { type: 'text' }),
					},
				}).model,
			),
		).toThrow('foreign-key columns need compatible SQLite storage encodings');
		expect(() =>
			generateDDL(
				schema(
					{ departments: { id: 'integer' }, employees: { id: 'integer' } },
					{
						employees: {
							indexes: [{ name: 'Departments', columns: ['id'] }],
						},
					},
				).model,
			),
		).toThrow(
			'index "Departments" on "employees" conflicts with table "departments"',
		);
		expect(() =>
			generateDDL(
				schema(
					{ employees: { id: 'integer' } },
					{
						employees: {
							checkConstraints: [
								{ name: 'DbSp_Id_TyPe', expression: 'id > 0' },
							],
						},
					},
				).model,
			),
		).toThrow(
			'generated CHECK "dbsp_id_type" conflicts with a declared constraint',
		);
		expect(() =>
			generateDDL(
				schema({
					employees: {
						started_at: { type: 'timestamp', dbType: 'timestamptz(3)' },
					},
				}).model,
			),
		).toThrow(/started_at.*default precision/i);
	});
});
