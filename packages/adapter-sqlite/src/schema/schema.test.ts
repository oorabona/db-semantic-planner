import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createOrm, eq, fn, ModelIRImpl, ref, schema } from '@dbsp/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
	compareSchemata,
	createSqliteAdapter,
	generateDDL,
	introspect,
	migrateSqlite,
	openSqliteDatabase,
} from '../index.js';

function open(test: {
	onTestFinished: (callback: () => void) => void;
}): DatabaseSync {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	return database;
}

const inferredForeignKeySchema = schema({
	employees: { id: { type: 'integer', primaryKey: true } },
	memos: { employeeId: ref('employees', { inverse: 'memo', unique: true }) },
});

it('round-trips the SQLite vector declaration, length guard and static defaults', async (test) => {
	const database = open(test);
	const declare = (value: unknown) =>
		schema({
			vectors: {
				id: { type: 'integer', primaryKey: true },
				embedding: {
					type: 'json',
					dbType: 'vector(2)',
					nullable: true,
					default: value,
				},
			},
		});
	const definition = declare([0.123456789, -0.5]);
	const ddl = generateDDL(definition.model);
	const expected = [
		[
			'CREATE TABLE "main"."vectors" (',
			'  "id" INT NOT NULL,',
			`  "embedding" vector_blob(2) DEFAULT X'ead6fc3d000000bf',`,
			'  PRIMARY KEY ("id"),',
			`  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)),`,
			`  CONSTRAINT "dbsp_embedding_type" CHECK ("embedding" IS NULL OR (typeof("embedding") = 'blob' AND length("embedding") = 8))`,
			');',
		].join('\n'),
	];
	expect(ddl).toStrictEqual(expected);
	for (const statement of ddl)
		database.exec(
			statement.replace("X'ead6fc3d000000bf'", "X'EAD6FC3D000000BF'"),
		);
	const observed = introspect(database);
	expect(observed.tables.get('vectors')?.columns[1]).toMatchObject({
		name: 'embedding',
		type: 'json',
		originalDbType: 'vector(2)',
		nullable: true,
	});
	expect(compareSchemata(definition.model, observed)).toMatchObject({
		changes: [],
		refusals: [],
	});
	expect(
		generateDDL(declare({ sql: "X'EAD6FC3D000000BF'" }).model),
	).toStrictEqual(expected);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	expect(
		await orm
			.insert('vectors')
			.values([{ id: 1 }, { id: 2, embedding: null }])
			.returning(['id', 'embedding'])
			.execute(),
	).toStrictEqual([
		{ id: 1, embedding: [0.12345679104328156, -0.5] },
		{ id: 2, embedding: null },
	]);
	const storage = database
		.prepare(
			'SELECT typeof(embedding) AS storage, hex(embedding) AS bytes FROM vectors WHERE id = 1',
		)
		.get();
	expect(storage).toEqual({ storage: 'blob', bytes: 'EAD6FC3D000000BF' });
	const insert = database.prepare('INSERT INTO vectors VALUES (3, ?)');
	for (const value of ['12345678', Buffer.from('0000803f', 'hex')])
		expect(() => insert.run(value)).toThrow('dbsp_embedding_type');
	for (const sql of ['zeroblob(4)', "X'0000803F'", "X'0000C07F00000000'"])
		expect(() => generateDDL(declare({ sql }).model)).toThrow(
			'fixed vector default',
		);
	expect(() => generateDDL(declare([1]).model)).toThrow('vector(2) assignment');
	const nullable = declare(null);
	const nullableDdl = generateDDL(nullable.model).join('\n');
	expect(nullableDdl).toContain('vector_blob(2) DEFAULT NULL');
	for (const sql of ['((NULL))', '(/* before */ NULL /* after */)']) {
		const native = open(test);
		native.exec(nullableDdl.replace('DEFAULT NULL', `DEFAULT ${sql}`));
		native.exec('INSERT INTO vectors (id) VALUES (1)');
		const createStatement = native.prepare(
			"SELECT sql FROM sqlite_schema WHERE name = 'vectors'",
		);
		const before = createStatement.get();
		await expect(
			migrateSqlite(native, { schema: nullable }, { mode: 'check' }),
		).resolves.toMatchObject({ kind: 'no-drift' });
		await expect(
			migrateSqlite(native, { schema: nullable }),
		).resolves.toMatchObject({ kind: 'no-drift' });
		expect(createStatement.get()).toStrictEqual(before);
	}
});

it('reads the native SQLite vector modifier and checks the declared width bounds', async (test) => {
	const database = open(test);
	const declare = (width: number) =>
		schema({
			vectors: {
				id: { type: 'integer', primaryKey: true },
				embedding: { type: 'json', dbType: `vector(${width})` },
			},
		});
	const wanted = declare(1);
	for (const statement of generateDDL(wanted.model))
		database.exec(statement.replace('vector_blob(1)', 'vector_blob( + 1 )'));
	const observed = introspect(database);
	expect(observed.tables.get('vectors')?.columns[1]).toMatchObject({
		name: 'embedding',
		type: 'json',
		originalDbType: 'vector(1)',
		nullable: false,
	});
	expect(compareSchemata(wanted.model, observed)).toMatchObject({
		changes: [],
		refusals: [],
	});
	const orm = createOrm({
		schema: wanted,
		adapter: createSqliteAdapter(database),
	});
	await orm
		.insert('vectors')
		.values({ id: 1, embedding: [1] })
		.execute();
	expect(await orm.select('vectors').all()).toStrictEqual([
		{ id: 1, embedding: [1] },
	]);
	for (const width of [0, 16_001])
		expect(() => generateDDL(declare(width).model)).toThrow(
			`Unsupported SQLite type vector(${width})`,
		);
});

it.each([null, { sql: 'NULL' }] as const)(
	'refuses a NULL enum default on a nonnullable column (%j)',
	async (defaultValue) => {
		const database = open({ onTestFinished });
		const declare = (nullable: boolean, enumKey = false) =>
			schema(
				{
					tasks: {
						id: { type: 'integer', primaryKey: !enumKey },
						phase: {
							type: 'text',
							dbType: { enum: 'status' },
							default: defaultValue,
							nullable,
							primaryKey: enumKey,
						},
					},
				},
				undefined,
				undefined,
				{ enums: { status: ['queued', 'done'] } },
			);
		const nonnullable = declare(false);
		await expect(
			migrateSqlite(database, { schema: nonnullable }),
		).rejects.toThrow('NULL default requires a nullable SQLite enum column');
		expect(introspect(database).tables.has('tasks')).toBe(false);
		const inferredKey = schema(
			{
				tasks: {
					id: {
						type: 'text',
						dbType: { enum: 'status' },
						default: defaultValue,
						nullable: true,
					},
					caption: 'text',
				},
			},
			undefined,
			undefined,
			{ enums: { status: ['queued', 'done'] } },
		);
		await expect(
			migrateSqlite(database, { schema: inferredKey }),
		).rejects.toThrow('NULL default requires a nullable SQLite enum column');
		expect(introspect(database).tables.has('tasks')).toBe(false);
		await expect(
			migrateSqlite(database, { schema: declare(true, true) }),
		).rejects.toThrow('NULL default requires a nullable SQLite enum column');
		expect(introspect(database).tables.has('tasks')).toBe(false);
		const nullable = declare(true);
		await migrateSqlite(database, { schema: nullable });
		expect(
			database
				.prepare('SELECT dflt_value FROM pragma_table_info(?) WHERE name = ?')
				.get('tasks', 'phase')?.dflt_value,
		).toBe('NULL');
		const orm = createOrm({
			schema: nullable,
			adapter: createSqliteAdapter(database),
		});
		expect(
			await orm
				.insert('tasks')
				.values({ id: 1 })
				.returning(['id', 'phase'])
				.execute(),
		).toStrictEqual([{ id: 1, phase: null }]);
	},
);

it('preserves a clock-shaped enum label as a default and refuses a clock assignment', async (test) => {
	const database = open(test);
	const definition = schema(
		{
			tasks: {
				id: { type: 'integer', primaryKey: true },
				phase: { type: 'text', dbType: { enum: 'status' }, default: 'now()' },
			},
		},
		undefined,
		undefined,
		{ enums: { status: ['queued', 'now()'] } },
	);
	await migrateSqlite(database, { schema: definition });
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	expect(
		await orm
			.insert('tasks')
			.values({ id: 1 })
			.returning(['id', 'phase'])
			.execute(),
	).toStrictEqual([{ id: 1, phase: 'now()' }]);
	await expect(
		orm
			.insert('tasks')
			.values({ id: 2, phase: fn('now') })
			.execute(),
	).rejects.toThrow('SQLite assignment');
	expect(await orm.select('tasks').all()).toStrictEqual([
		{ id: 1, phase: 'now()' },
	]);
});

it('keeps ordinary named CHECKs that do not encode an enum', (test) => {
	const database = open(test);
	const definition = schema(
		{ ordinary: { name: 'text' } },
		{
			ordinary: {
				checkConstraints: [
					{ name: 'dbsp_enum:manual', expression: "name <> ''" },
					{ name: 'dbsp_enum:label:name', expression: 'length(name) < 70' },
				],
			},
		},
	);
	const statements = generateDDL(definition.model);
	expect(statements).toStrictEqual([
		`CREATE TABLE "main"."ordinary" (
  "name" TEXT NOT NULL,
  CONSTRAINT "dbsp_enum:manual" CHECK (name <> ''),
  CONSTRAINT "dbsp_enum:label:name" CHECK (length(name) < 70)
);`,
	]);
	for (const statement of statements) database.exec(statement);
	const observed = introspect(database);
	expect(observed.enums).toBeUndefined();
	expect(compareSchemata(definition.model, observed)).toMatchObject({
		changes: [],
		refusals: [],
	});
});

it.each(['direct', 'worker'] as const)(
	'round trips declared enum labels and column identities on %s',
	async (mode) => {
		const definition = schema(
			{
				tasks: {
					phase: { type: 'text', dbType: { enum: 'status:phase%' } },
					'future:phase': {
						type: 'text',
						dbType: { enum: 'status:phase%' },
						nullable: true,
						default: 'now()',
					},
				},
			},
			undefined,
			undefined,
			{ enums: { 'status:phase%': ['queued', "a'b", '00', 'étude', 'now()'] } },
		);
		const statements = generateDDL(definition.model);
		expect(statements).toStrictEqual([
			`CREATE TABLE "main"."tasks" (
  "phase" TEXT NOT NULL,
  "future:phase" TEXT DEFAULT 'now()',
  CONSTRAINT "dbsp_enum:status%3Aphase%25:phase" CHECK ("phase" IN ('queued', 'a''b', '00', 'étude', 'now()')),
  CONSTRAINT "dbsp_enum:status%3Aphase%25:future%3Aphase" CHECK ("future:phase" IN ('queued', 'a''b', '00', 'étude', 'now()'))
);`,
		]);
		const directory = mkdtempSync(join(tmpdir(), 'dbsp-sqlite-enum-'));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const filename = join(directory, 'enums.sqlite');
		const database = openSqliteDatabase(filename);
		onTestFinished(() => database.close());
		for (const statement of statements) database.exec(statement);
		database.exec(`
			CREATE TABLE native_tasks (phase TEXT,
				CONSTRAINT "dbsp_enum:status%3Aphase%25:phase" CHECK ("phase" IN ('queued', 'a''b', '00', 'étude', 'now()'))
			) STRICT;
			CREATE TABLE plain (phase TEXT CHECK (phase IN ('queued')), other TEXT,
				CONSTRAINT "dbsp_enum:status%3Aphase%25:phase" CHECK ("other" IN ('queued')),
				CONSTRAINT "dbsp_enum:annotation:phase" CHECK /* note */ ("phase" IN ('queued'))
			);`);
		const read = async () => {
			if (mode === 'direct') return introspect(database);
			const built = await import('@dbsp/adapter-sqlite');
			const owned = built.createSqliteAdapter(filename);
			try {
				return await built.introspect(owned);
			} finally {
				await owned.close();
			}
		};
		const observed = await read();
		expect(observed.enums).toStrictEqual(
			new Map([
				[
					'status:phase%',
					{
						name: 'status:phase%',
						values: ['queued', "a'b", '00', 'étude', 'now()'],
					},
				],
			]),
		);
		for (const name of ['tasks', 'native_tasks']) {
			expect(
				observed
					.getTable(name)
					?.columns.map(
						({ name, originalDbType, originalDbTypeSchemaScope }) => [
							name,
							originalDbType,
							originalDbTypeSchemaScope,
						],
					),
			).toStrictEqual(
				name === 'tasks'
					? [
							['phase', '"status:phase%"', 'target'],
							['future:phase', '"status:phase%"', 'target'],
						]
					: [['phase', '"status:phase%"', 'target']],
			);
		}
		expect(observed.getTable('plain')?.checkConstraints).toStrictEqual([
			{ name: 'sqlite_check_1', expression: "CHECK (phase IN ('queued'))" },
			{
				name: 'dbsp_enum:status%3Aphase%25:phase',
				expression: `CHECK ("other" IN ('queued'))`,
			},
			{
				name: 'dbsp_enum:annotation:phase',
				expression: `CHECK ("phase" IN ('queued'))`,
			},
		]);
		database.exec("INSERT INTO tasks (phase) VALUES ('00')");
		expect(database.prepare('SELECT * FROM tasks').all()).toEqual([
			{ phase: '00', 'future:phase': 'now()' },
		]);
		database.exec(`CREATE TABLE inconsistent (phase TEXT,
			CONSTRAINT "dbsp_enum:status%3Aphase%25:phase" CHECK ("phase" IN ('00', 'queued'))
		)`);
		const conflicting = await read();
		expect(conflicting.enums).toBeUndefined();
		const compared = compareSchemata(definition.model, conflicting);
		expect(compared.refusals).toContainEqual({
			table: 'tasks',
			object: 'status:phase%',
			reason: 'SQLite enum CHECKs disagree on the ordered label list',
		});
	},
);

it('round trips a unique foreign key inferred as the primary key', async (test) => {
	const definition = inferredForeignKeySchema;
	const statements = generateDDL(definition.model);
	expect(statements).toStrictEqual([
		`CREATE TABLE "main"."employees" (
  "id" INT NOT NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);`,
		`CREATE TABLE "main"."memos" (
  "employeeId" INT NOT NULL,
  PRIMARY KEY ("employeeId"),
  FOREIGN KEY ("employeeId") REFERENCES "employees" ("id"),
  CONSTRAINT "dbsp_employeeId_type" CHECK ("employeeId" IS NULL OR (typeof("employeeId") = 'integer' AND "employeeId" BETWEEN -2147483648 AND 2147483647))
);`,
	]);
	const database = open(test);
	for (const statement of statements) database.exec(statement);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	await orm.insert('employees').values({ id: 1 }).execute();
	await orm.insert('memos').values({ employeeId: 1 }).execute();
	await expect(
		orm.insert('memos').values({ employeeId: 1 }).execute(),
	).rejects.toThrow('UNIQUE constraint failed: memos.employeeId');
	await expect(
		orm.insert('memos').values({ employeeId: 2 }).execute(),
	).rejects.toThrow('FOREIGN KEY constraint failed');
	expect(await orm.select('memos').all()).toStrictEqual([{ employeeId: 1 }]);
	const observed = introspect(database);
	expect(observed.getTable('memos')?.primaryKey).toBe('employeeId');
	const { changes, refusals } = compareSchemata(definition.model, observed);
	expect([changes, refusals]).toStrictEqual([[], []]);
});

it('keeps an independent UNIQUE on one column of a composite primary key', (test) => {
	const { model } = schema({
		pairs: {
			a: { type: 'integer', primaryKey: true, unique: true },
			b: { type: 'integer', primaryKey: true },
		},
	});
	const database = open(test);
	for (const statement of generateDDL(model)) database.exec(statement);
	database.exec('INSERT INTO pairs VALUES (1, 10), (2, 10)');
	expect(() => database.exec('INSERT INTO pairs VALUES (1, 20)')).toThrow(
		'UNIQUE constraint failed: pairs.a',
	);
	const { changes, refusals } = compareSchemata(model, introspect(database));
	expect([changes, refusals]).toStrictEqual([[], []]);
});

it('detects a missing independent UNIQUE on one column of a composite primary key', (test) => {
	const primaryKey = { type: 'integer', primaryKey: true } as const;
	const observed = schema({ pairs: { a: primaryKey, b: primaryKey } });
	const desired = schema({
		pairs: { a: { ...primaryKey, unique: true }, b: primaryKey },
	});
	const database = open(test);
	for (const statement of generateDDL(observed.model)) database.exec(statement);
	const { changes, refusals } = compareSchemata(
		desired.model,
		introspect(database),
	);
	expect(changes).toStrictEqual([
		{
			kind: 'alter_column_unique',
			table: 'pairs',
			column: 'a',
			destructive: false,
			details: 'Change unique of "a" from false to true',
			meta: { unique: true },
		},
	]);
	expect(refusals).toStrictEqual([]);
});

it.each([
	{ composite: true, names: ['repeated_primary'], refused: 'repeated_primary' },
	{
		composite: false,
		names: ['first_unique', 'second_unique'],
		refused: 'second_unique',
	},
])(
	'refuses a duplicate table-level UNIQUE named $refused during DDL generation',
	({ composite, names, refused }) => {
		const { model } = schema(
			{
				pairs: {
					id: { type: 'integer', primaryKey: !composite },
					a: { type: 'integer', primaryKey: composite },
					b: { type: 'integer', primaryKey: composite },
				},
			},
			{
				pairs: {
					uniqueConstraints: names.map((name) => ({
						name,
						columns: ['a', 'b'],
					})),
				},
			},
		);
		expect(() => generateDDL(model)).toThrow(
			`SQLite table "pairs", "${refused}": UNIQUE duplicates another UNIQUE or primary key`,
		);
	},
);

it('plans the removal of an explicit index that shares a redundant column UNIQUE name', async (test) => {
	const schema = inferredForeignKeySchema;
	const database = open(test);
	const [employees] = generateDDL(schema.model);
	if (!employees) throw new Error('Missing employees DDL');
	database.exec(employees);
	database.exec(`CREATE TABLE memos("employeeId" INTEGER NOT NULL UNIQUE,
		PRIMARY KEY("employeeId"), FOREIGN KEY("employeeId") REFERENCES employees(id));
		CREATE UNIQUE INDEX memos_employeeId_key ON memos("employeeId");
		INSERT INTO employees VALUES (1);
		INSERT INTO memos VALUES (1);`);
	const check = await migrateSqlite(database, { schema }, { mode: 'check' });
	expect(check.kind).toBe('would-apply');
	if (check.kind !== 'would-apply')
		throw new Error('Expected to plan the legacy key migration');
	expect(check.steps.map(({ kind }) => kind)).toStrictEqual([
		'drop_index',
		'rebuild_table',
	]);
	expect(check.steps[0]).toMatchObject({
		table: 'memos',
		object: 'memos_employeeId_key',
		sql: 'DROP INDEX "main"."memos_employeeId_key";',
	});
	expect(await migrateSqlite(database, { schema })).toStrictEqual({
		kind: 'applied',
		unmanagedTables: [],
		applied: ['drop_index:memos.memos_employeeId_key', 'rebuild_table:memos'],
	});
	const orm = createOrm({ schema, adapter: createSqliteAdapter(database) });
	expect(await orm.select('memos').all()).toStrictEqual([{ employeeId: 1 }]);
	const { changes, refusals } = compareSchemata(
		schema.model,
		introspect(database),
	);
	expect([changes, refusals]).toStrictEqual([[], []]);
});

function runReadmeExample(heading: string, env = process.env): unknown {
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
			env,
		},
	);
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

it('runs the FTS5 README example using the package exports', () => {
	expect(runReadmeExample('Search with FTS5')).toStrictEqual({
		ids: [3, 1],
		total: 2,
	});
});

it('runs the vector distance README example using the package exports', () => {
	expect(runReadmeExample('Search by vector distance')).toStrictEqual([
		{ id: 1, distance: 0 },
		{ id: 2, distance: 1 },
	]);
});

it('runs the JSONB and DISTINCT ON README example using the package exports', () => {
	expect(runReadmeExample('JSONB filters and one row per group')).toStrictEqual(
		[{ id: 1, label: 'Ada', position: 2 }],
	);
});

it('runs the typed JSONB and list filter README example', () => {
	expect(runReadmeExample('Filter typed JSONB and lists')).toStrictEqual([
		{ id: 2, name: 'guide' },
	]);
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

it('runs the counted and cursor reads README example using the package exports', () => {
	expect(runReadmeExample('Page a read')).toStrictEqual({
		total: 3,
		page: [{ id: 2 }],
		next: [{ id: 2 }],
	});
});

it('runs the strict schema admission README example', () => {
	expect(
		runReadmeExample('Check schema features in strict mode'),
	).toStrictEqual([{ id: 1, label: 'Ada' }]);
});

describe('SQLite schema feature admission', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		departments: { id },
		employees: { id, department_id: 'integer', label: 'text' },
	});
	const department = definition.model.tables.get('departments')!;
	const employee = definition.model.tables.get('employees')!;
	const cascade = {
		columns: ['department_id'],
		references: { table: 'departments', columns: ['id'] },
		onUpdate: 'CASCADE',
	} as const;
	const partial = {
		name: 'active_label',
		columns: ['label'],
		unique: true,
		method: 'BTREE',
		where: 'id > 0',
	};
	const check = {
		name: 'label_nonempty',
		expression: 'CHECK (length(label) > 0)',
	};
	const modelWithEmployee = (table: typeof employee) =>
		new ModelIRImpl(
			new Map([
				['departments', department],
				['employees', table],
			]),
			new Map(),
		);

	it('admits a CHECK on an existing table independently of DDL rendering', async (test) => {
		const database = open(test);
		const definition = schema(
			{ employees: { id, label: 'text' } },
			{
				employees: {
					checkConstraints: [
						{
							name: 'label_nonempty',
							expression: 'length(label) > 0 -- require nonempty',
						},
					],
				},
			},
		);
		database.exec(`CREATE TABLE employees (
			id INTEGER PRIMARY KEY, label TEXT NOT NULL,
			CONSTRAINT label_nonempty CHECK (length(label) > 0 -- require nonempty
		));`);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
			unsupportedFeatures: 'error',
		});
		await orm.insert('employees').values({ id: 1, label: 'Ada' }).execute();
		await expect(
			orm.insert('employees').values({ id: 2, label: '' }).execute(),
		).rejects.toThrow('CHECK constraint failed: label_nonempty');
		expect(await orm.select('employees').all()).toStrictEqual([
			{ id: 1, label: 'Ada' },
		]);
		expect(() => generateDDL(definition.model)).toThrow(
			'SQLite table "employees", CHECK "label_nonempty": Unbalanced SQLite parentheses',
		);
	});

	it('names its schema diagnostics when a decorator omits the SQLite profile', (test) => {
		const adapter = Object.create(createSqliteAdapter(open(test)), {
			dialectCapabilities: { value: undefined },
		});
		expect(
			createOrm({ schema: definition, adapter, unsupportedFeatures: 'error' }),
		).toBeDefined();
		const model = modelWithEmployee({
			...employee,
			columns: employee.columns.map((column) =>
				column.name === 'label' ? { ...column, collation: 'NOCASE' } : column,
			),
		});
		expect(() =>
			createOrm({ model, adapter, unsupportedFeatures: 'error' }),
		).toThrow(
			'Unsupported feature "collation" on adapter "sqlite" for "employees.label"',
		);
	});

	it('reads a CHECK expression provider during DDL generation', (test) => {
		const adapter = createSqliteAdapter(open(test));
		const failure = new RangeError('Schema provider unavailable.');
		const model = modelWithEmployee({
			...employee,
			checkConstraints: [
				{
					name: 'unavailable_check',
					get expression(): string {
						throw failure;
					},
				},
			],
		});
		expect(() =>
			createOrm({
				model,
				adapter,
				unsupportedFeatures: 'error',
			}),
		).not.toThrow();
		expect(() => generateDDL(model)).toThrow(
			'SQLite table "employees", CHECK "unavailable_check": Schema provider unavailable.',
		);
	});

	it.each([
		['ordinary CHECK', {}],
		['explicit valid CHECK', { notValid: false }],
		['CHECK with no enum label requirements', { requiresEnumLabels: [] }],
	] as const)(
		'admits %s with an ordinary mixed-case BTREE index',
		(_name, options) => {
			const database = open({ onTestFinished });
			const model = modelWithEmployee({
				...employee,
				checkConstraints: [{ ...check, ...options }],
				indexes: [
					{ name: 'employee_labels', columns: ['label'], method: 'BtReE' },
				],
			});
			for (const statement of generateDDL(model)) database.exec(statement);
			const orm = createOrm({
				model,
				adapter: createSqliteAdapter(database),
				unsupportedFeatures: 'error',
			});
			expect(orm).toBeDefined();
			expect(
				database.prepare('PRAGMA main.index_info(employee_labels)').all(),
			).toEqual([{ seqno: 0, cid: 2, name: 'label' }]);
		},
	);

	it.each([
		['NO ACTION', true, 1],
		['RESTRICT', true, 1],
		['SET NULL', false, null],
		['SET DEFAULT', false, 3],
	] as const)(
		'admits ON UPDATE %s and observes its effect on stored children',
		async (onUpdate, rejected, departmentId) => {
			const database = open({ onTestFinished });
			const definition = schema(
				{
					departments: { id },
					employees: {
						id,
						department_id: { type: 'integer', nullable: true, default: 3 },
					},
				},
				{
					employees: {
						foreignKeys: [
							ref('departments', {
								columns: ['department_id'],
								references: ['id'],
								onUpdate,
							}),
						],
					},
				},
			);
			for (const statement of generateDDL(definition.model))
				database.exec(statement);
			expect(
				database.prepare('PRAGMA main.foreign_key_list(employees)').all(),
			).toEqual([
				{
					id: 0,
					seq: 0,
					table: 'departments',
					from: 'department_id',
					to: 'id',
					on_update: onUpdate,
					on_delete: 'NO ACTION',
					match: 'NONE',
				},
			]);
			database.exec(
				'INSERT INTO departments VALUES (1), (3); INSERT INTO employees VALUES (1, 1)',
			);
			const orm = createOrm({
				schema: definition,
				adapter: createSqliteAdapter(database),
				unsupportedFeatures: 'error',
			});
			const update = orm
				.update('departments')
				.set({ id: 2 })
				.where(eq('id', 1))
				.execute();
			if (rejected)
				await expect(update).rejects.toThrow('FOREIGN KEY constraint failed');
			else await update;
			expect(await orm.select('employees').all()).toStrictEqual([
				{ id: 1, department_id: departmentId },
			]);
		},
	);

	it('refuses MATCH FULL with the default update action before SQL', (test) => {
		const database = open(test);
		const adapter = createSqliteAdapter(database);
		const definition = schema(
			{
				parents: { a: id, b: id },
				children: {
					id,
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
							match: 'FULL',
						}),
					],
				},
			},
		);
		const prepare = vi.spyOn(database, 'prepare');
		const exec = vi.spyOn(database, 'exec');
		const reason = 'SQLite treats MATCH FULL as MATCH SIMPLE';
		expect(() =>
			createOrm({ schema: definition, adapter, unsupportedFeatures: 'error' }),
		).toThrow(reason);
		expect(prepare).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
		expect(() => generateDDL(definition.model)).toThrow(reason);
	});

	it('keeps strict admission for a single-column MATCH FULL key on an existing table', async (test) => {
		const database = open(test);
		const definition = schema({
			parents: { id },
			children: {
				id,
				parent_id: ref('parents', { nullable: true, match: 'FULL' }),
			},
		});
		database.exec(`CREATE TABLE parents (id INT PRIMARY KEY);
			CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INT REFERENCES parents(id) MATCH FULL);
			INSERT INTO parents VALUES (10);`);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
			unsupportedFeatures: 'error',
		});
		await orm
			.insert('children')
			.values([
				{ id: 1, parent_id: null },
				{ id: 2, parent_id: 10 },
			])
			.execute();
		await expect(
			orm.insert('children').values({ id: 3, parent_id: 99 }).execute(),
		).rejects.toThrow('FOREIGN KEY constraint failed');
		expect(await orm.select('children').orderBy('id').all()).toStrictEqual([
			{ id: 1, parent_id: null },
			{ id: 2, parent_id: 10 },
		]);
	});

	it('admits native constraint and index forms and enforces them on SQLite', async (test) => {
		const database = open(test);
		const model = modelWithEmployee({
			...employee,
			foreignKeys: [cascade],
			checkConstraints: [{ ...check, notValid: false, requiresEnumLabels: [] }],
			indexes: [partial],
		});
		for (const statement of generateDDL(model)) database.exec(statement);
		const orm = createOrm({
			model,
			adapter: createSqliteAdapter(database),
			unsupportedFeatures: 'error',
		});
		await orm.insert('departments').values({ id: 1 }).execute();
		await orm
			.insert('employees')
			.values({ id: 1, department_id: 1, label: 'Ada' })
			.execute();
		await expect(
			orm
				.insert('employees')
				.values({ id: 2, department_id: 1, label: '' })
				.execute(),
		).rejects.toThrow('CHECK constraint failed: label_nonempty');
		await expect(
			orm
				.insert('employees')
				.values({ id: 3, department_id: 1, label: 'Ada' })
				.execute(),
		).rejects.toThrow('UNIQUE constraint failed: employees.label');
		await orm
			.insert('employees')
			.values([
				{ id: -2, department_id: 1, label: 'Ada' },
				{ id: -1, department_id: 1, label: 'Ada' },
			])
			.execute();
		await orm.update('departments').set({ id: 2 }).where(eq('id', 1)).execute();
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: -2, department_id: 2, label: 'Ada' },
			{ id: -1, department_id: 2, label: 'Ada' },
			{ id: 1, department_id: 2, label: 'Ada' },
		]);
	});

	it.each([
		[
			'collation',
			'employees.label',
			{
				columns: employee.columns.map((column) =>
					column.name === 'label' ? { ...column, collation: 'NOCASE' } : column,
				),
			},
		],
		[
			'checkConstraint',
			'employees.label_nonempty',
			{ checkConstraints: [{ ...check, notValid: true }] },
		],
		[
			'checkConstraint',
			'employees.label_nonempty',
			{
				checkConstraints: [
					{ ...check, requiresEnumLabels: [{ type: 'mood', label: 'ok' }] },
				],
			},
		],
		[
			'indexMethod',
			'active_label',
			{ indexes: [{ ...partial, method: 'GIN' }] },
		],
		[
			'indexMethod',
			'active_label',
			{ indexes: [{ ...partial, with: { fillfactor: '70' } }] },
		],
		[
			'onUpdateFK',
			'employees FK → departments',
			{ foreignKeys: [{ ...cascade, match: 'FULL' as const }] },
		],
	] as const)(
		'reports unsupported %s on %s at ORM construction',
		(feature, element, overrides) => {
			const adapter = createSqliteAdapter(open({ onTestFinished }));
			const model = modelWithEmployee({ ...employee, ...overrides });
			expect(() =>
				createOrm({ model, adapter, unsupportedFeatures: 'error' }),
			).toThrow(
				expect.objectContaining({
					name: 'UnsupportedFeatureError',
					adapter: 'sqlite',
					feature,
					element,
				}),
			);
			expect(() => generateDDL(model)).toThrow();
		},
	);

	it.each([
		['ordinary BTREE', { method: 'BTREE', where: undefined }, 'indexMethod'],
		[
			'partial default index',
			{ method: undefined, where: 'id > 0' },
			'partialIndex',
		],
		['partial btree', { method: 'btree', where: 'id > 0' }, 'partialIndex'],
	] as const)(
		'reports the existing diagnostic for %s storage options',
		(_name, options, feature) => {
			const adapter = createSqliteAdapter(open({ onTestFinished }));
			const { name, columns, unique } = partial;
			const model = modelWithEmployee({
				...employee,
				indexes: [
					{
						name,
						columns,
						unique,
						...(options.method === undefined ? {} : { method: options.method }),
						...(options.where === undefined ? {} : { where: options.where }),
						with: { fillfactor: '70' },
					},
				],
			});
			expect(() =>
				createOrm({ model, adapter, unsupportedFeatures: 'error' }),
			).toThrow(
				`Unsupported feature "${feature}" on adapter "sqlite" for "active_label"`,
			);
		},
	);

	it.each([
		['deferred', { deferred: true }],
		['period', { period: true }],
		['not valid', { notValid: true }],
		['not enforced', { notEnforced: true }],
		[
			'foreign schema',
			{ references: { ...cascade.references, schema: 'temp' } },
		],
		[
			'partial delete action',
			{ onDelete: 'SET NULL', onDeleteColumns: ['label'] },
		],
	] as const)(
		'retains the cascade diagnostic with a %s foreign-key option',
		(_name, options) => {
			const adapter = createSqliteAdapter(open({ onTestFinished }));
			const model = modelWithEmployee({
				...employee,
				foreignKeys: [{ ...cascade, ...options }],
			});
			expect(() =>
				createOrm({ model, adapter, unsupportedFeatures: 'error' }),
			).toThrow(
				'Unsupported feature "onUpdateFK" on adapter "sqlite" for "employees FK → departments"',
			);
			expect(() => generateDDL(model)).toThrow();
		},
	);

	it('keeps index storage validation in DDL, comparison and migration', async (test) => {
		const database = open(test);
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec(
			"INSERT INTO departments VALUES (1); INSERT INTO employees VALUES (1, 1, 'Ada')",
		);
		const schemaSql = () =>
			database
				.prepare('SELECT name, sql FROM main.sqlite_schema ORDER BY name')
				.all();
		const before = schemaSql();
		const index = { ...partial, method: 'btree', with: { fillfactor: '70' } };
		const model = modelWithEmployee({ ...employee, indexes: [index] });
		const message =
			'SQLite table "employees", "active_label": SQLite supports ordinary column indexes without NULLS NOT DISTINCT, INCLUDE, operator classes or storage options';
		const ordinaryIndex = modelWithEmployee({
			...employee,
			indexes: [
				{
					name: 'active_label',
					columns: ['label'],
					method: 'btree',
					with: { fillfactor: '70' },
				},
			],
		});
		expect(
			createOrm({
				model: ordinaryIndex,
				adapter: createSqliteAdapter(database),
				unsupportedFeatures: 'error',
			}),
		).toBeDefined();
		expect(() => generateDDL(ordinaryIndex)).toThrow(message);
		expect(() => generateDDL(model)).toThrow(message);
		expect(() => compareSchemata(model, introspect(database))).toThrow(message);
		for (const mode of ['check', 'apply'] as const) {
			await expect(
				migrateSqlite(database, { schema: { ...definition, model } }, { mode }),
			).rejects.toMatchObject({ code: 'unsupported-change', message });
		}
		expect(schemaSql()).toStrictEqual(before);
		expect(
			database.prepare('SELECT id, department_id, label FROM employees').all(),
		).toEqual([{ id: 1, department_id: 1, label: 'Ada' }]);
	});

	it('reports unsupported SQLite feature uses in family and model order', (test) => {
		const adapter = createSqliteAdapter(open(test));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		test.onTestFinished(() => warn.mockRestore());
		const model = new ModelIRImpl(
			new Map([
				[
					'departments',
					{
						...department,
						columns: [
							{
								...department.columns[0]!,
								name: 'zone',
								collation: 'NOCASE',
								comment: 'Department zone',
							},
							{ ...department.columns[0]!, collation: 'RTRIM' },
						],
					},
				],
				[
					'employees',
					{
						...employee,
						comment: 'employee notes',
						partition: { strategy: 'RANGE', columns: ['id'] },
						columns: employee.columns.map((column) =>
							column.name === 'id'
								? { ...column, identity: 'always' as const }
								: column,
						),
						foreignKeys: [{ ...cascade, deferrable: true }],
						checkConstraints: [{ ...check, notValid: true }],
						indexes: [
							{
								...partial,
								include: ['department_id'],
								expressions: ['lower(label)'],
								nullsNotDistinct: true,
								opclass: { label: 'text_pattern_ops' },
								with: { fillfactor: '70' },
							},
						],
					},
				],
			]),
			new Map(),
			new Map([['mood', { name: 'mood', values: ['ok'] }]]),
			[{ name: 'hstore', schema: 'public' }],
			new Map([['employee_ids', { name: 'employee_ids' }]]),
		);
		createOrm({ model, adapter });
		expect(warn.mock.calls).toStrictEqual([
			['[dbsp] Unsupported feature "enum" on adapter "sqlite" for "mood"'],
			[
				'[dbsp] Unsupported feature "sequence" on adapter "sqlite" for "employee_ids"',
			],
			[
				'[dbsp] Unsupported feature "extension" on adapter "sqlite" for "hstore"',
			],
			[
				'[dbsp] Unsupported feature "partition" on adapter "sqlite" for "employees"',
			],
			[
				'[dbsp] Unsupported feature "comment" on adapter "sqlite" for "departments.zone (column)"',
			],
			[
				'[dbsp] Unsupported feature "comment" on adapter "sqlite" for "employees (table)"',
			],
			[
				'[dbsp] Unsupported feature "checkConstraint" on adapter "sqlite" for "employees.label_nonempty"',
			],
			[
				'[dbsp] Unsupported feature "onUpdateFK" on adapter "sqlite" for "employees FK → departments"',
			],
			[
				'[dbsp] Unsupported feature "deferredFK" on adapter "sqlite" for "employees FK → departments"',
			],
			[
				'[dbsp] Unsupported feature "identity" on adapter "sqlite" for "employees.id"',
			],
			[
				'[dbsp] Unsupported feature "collation" on adapter "sqlite" for "departments.zone"',
			],
			[
				'[dbsp] Unsupported feature "collation" on adapter "sqlite" for "departments.id"',
			],
			[
				'[dbsp] Unsupported feature "indexMethod" on adapter "sqlite" for "active_label"',
			],
			[
				'[dbsp] Unsupported feature "indexOpclass" on adapter "sqlite" for "active_label"',
			],
			[
				'[dbsp] Unsupported feature "indexInclude" on adapter "sqlite" for "active_label"',
			],
			[
				'[dbsp] Unsupported feature "partialIndex" on adapter "sqlite" for "active_label"',
			],
			[
				'[dbsp] Unsupported feature "expressionIndex" on adapter "sqlite" for "active_label"',
			],
			[
				'[dbsp] Unsupported feature "indexNullsNotDistinct" on adapter "sqlite" for "active_label"',
			],
		]);
	});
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

	it.each([
		{
			dbType: 'numeric(5,2)',
			sql: "'1'",
			guidance: "Write '1.00' to keep the value.",
		},
		{
			dbType: 'numeric',
			sql: "'1e1'",
			guidance: "Write '10' to keep the value.",
		},
		{
			dbType: 'numeric(5,2)',
			sql: '1.000',
			guidance: "Write '1.00' to keep the value.",
		},
		{
			dbType: 'numeric(5,2)',
			sql: "'1.005'",
			guidance: 'Applying the declared scale would round the value.',
		},
		{
			dbType: 'numeric(5,2)',
			sql: "'999.995'",
			guidance: 'Applying the declared scale would round the value.',
		},
		{
			dbType: 'numeric',
			sql: "'1' || '0'",
			guidance: 'Use a decimal value as the default.',
		},
	])(
		'refuses noncanonical $dbType SQL default $sql without a key',
		({ dbType, sql, guidance }) => {
			const { model } = schema({
				prices: {
					id: priceId,
					Amount: { type: 'decimal', dbType, default: { sql } },
				},
			});
			expect(() => generateDDL(model)).toThrow(
				'SQLite table "prices", "Amount": A decimal SQL default',
			);
			expect(() => generateDDL(model)).toThrow(guidance);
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

	it('runs the README example that goes back to the previous schema', () => {
		const heading = 'Go back to the previous schema';
		const preview = runReadmeExample(heading, {
			...process.env,
			ACCEPTED_PLAN_DIGEST: '',
		});
		expect(preview).toMatchObject({
			kind: 'would-apply',
			planDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
			steps: [
				{
					kind: 'drop_index',
					table: 'employees',
					object: 'idx_employees_team_id',
				},
				{ kind: 'rebuild_table', table: 'employees' },
				{ kind: 'drop_table', table: 'teams' },
			],
		});
		const { planDigest } = preview as { planDigest: string };
		expect(
			runReadmeExample(heading, {
				...process.env,
				ACCEPTED_PLAN_DIGEST: planDigest,
			}),
		).toStrictEqual({
			applied: [
				'drop_index:employees.idx_employees_team_id',
				'rebuild_table:employees',
				'drop_table:teams',
			],
			rows: [
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Grace' },
			],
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
				reason: 'This table is STRICT.',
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
		expect(read.tables.get('regular')?.columns[0]?.autoIncrement).toBe(true);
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
				reason: `This constraint uses ON CONFLICT ${policy}.`,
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
		expect(read.tables.get('native')?.columns[0]?.autoIncrement).toBe(true);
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
