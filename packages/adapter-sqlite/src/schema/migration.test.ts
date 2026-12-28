import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { describe, expect, it, onTestFinished, type TestContext } from 'vitest';
import {
	createSqliteAdapter,
	generateDDL,
	migrateSqlite,
	openSqliteDatabase,
	type SqliteMigrateApplicationStep,
	type SqliteMigrateOptions,
	type SqliteMigrateProgram,
	SqliteMigrateRefusalError,
} from '../index.js';

const id = { type: 'integer', primaryKey: true } as const;
const initialSchema = schema({ employees: { id, name: 'text' } });
const initial = { schema: initialSchema };

function fixture(
	test: Pick<TestContext, 'onTestFinished'>,
	options: { readonly empty?: boolean; readonly file?: boolean } = {},
): DatabaseSync {
	const directory = options.file
		? mkdtempSync(join(tmpdir(), 'dbsp-native-migration-'))
		: undefined;
	const database = openSqliteDatabase(
		directory && join(directory, 'employees.sqlite'),
	);
	test.onTestFinished(() => {
		database.close();
		if (directory) rmSync(directory, { recursive: true, force: true });
	});
	if (!options.empty) {
		for (const sql of generateDDL(initialSchema.model)) database.exec(sql);
		database.exec("INSERT INTO employees VALUES (1, 'Ada')");
	}
	return database;
}

function catalogue(database: DatabaseSync) {
	return database
		.prepare(
			'SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name',
		)
		.all();
}

function rows(database: DatabaseSync, table = 'employees') {
	return database
		.prepare(`SELECT * FROM main.${table} ORDER BY id`)
		.all()
		.map((row) => ({ ...row }));
}

function receipts(database: DatabaseSync) {
	return database
		.prepare('SELECT id, digest FROM __dbsp_migration_steps ORDER BY id')
		.all()
		.map((row) => ({ ...row }));
}

async function preview(
	database: DatabaseSync,
	options: {
		allowDropTables?: string[];
		allowDropColumns?: { table: string; column: string }[];
	},
) {
	const result = await migrateSqlite(database, initial, {
		...options,
		mode: 'check',
	});
	if (result.kind !== 'would-apply') throw new Error('Expected pending work.');
	return result;
}

describe('SQLite migration', () => {
	it('checks and installs the native additions as planned, with data intact', async (test) => {
		const database = fixture(test, { file: true });
		database.exec(
			'CREATE TABLE retained(id INT); INSERT INTO retained VALUES(10);',
		);
		const program = {
			schema: schema(
				{
					departments: { id },
					employees: {
						id,
						name: 'text',
						active: { type: 'boolean', nullable: false, default: true },
					},
					memberships: {
						id,
						department_id: ref('departments', {
							type: 'integer',
							nullable: false,
						}),
					},
				},
				{
					employees: {
						indexes: [{ name: 'employee_name', columns: ['name'] }],
					},
				},
			),
		};
		const before = catalogue(database);
		const check = await migrateSqlite(database, program, { mode: 'check' });
		expect(check).toMatchObject({
			kind: 'would-apply',
			unmanagedTables: ['retained'],
		});
		if (check.kind !== 'would-apply') throw new Error('Expected pending work.');
		expect(check.steps).toStrictEqual([
			{
				kind: 'create_table',
				table: 'departments',
				sql: 'CREATE TABLE "main"."departments" (\n  "id" INT NOT NULL,\n  PRIMARY KEY ("id"),\n  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = \'integer\' AND "id" BETWEEN -2147483648 AND 2147483647))\n);',
			},
			{
				kind: 'create_table',
				table: 'memberships',
				sql: 'CREATE TABLE "main"."memberships" (\n  "id" INT NOT NULL,\n  "department_id" INT NOT NULL,\n  PRIMARY KEY ("id"),\n  FOREIGN KEY ("department_id") REFERENCES "departments" ("id"),\n  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = \'integer\' AND "id" BETWEEN -2147483648 AND 2147483647)),\n  CONSTRAINT "dbsp_department_id_type" CHECK ("department_id" IS NULL OR (typeof("department_id") = \'integer\' AND "department_id" BETWEEN -2147483648 AND 2147483647))\n);',
			},
			{
				kind: 'add_column',
				table: 'employees',
				column: 'active',
				sql: 'ALTER TABLE "main"."employees" ADD COLUMN "active" boolean_integer NOT NULL DEFAULT 1 CONSTRAINT "dbsp_active_type" CHECK ("active" IS NULL OR (typeof("active") = \'integer\' AND "active" IN (0, 1)));',
			},
			{
				kind: 'create_index',
				table: 'employees',
				object: 'employee_name',
				sql: 'CREATE INDEX "main"."employee_name" ON "employees" ("name");',
			},
			{
				kind: 'create_index',
				table: 'memberships',
				object: 'idx_memberships_department_id',
				sql: 'CREATE INDEX "main"."idx_memberships_department_id" ON "memberships" ("department_id");',
			},
		]);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			unmanagedTables: ['retained'],
			applied: [
				'create_table:departments',
				'create_table:memberships',
				'add_column:employees.active',
				'create_index:employees.employee_name',
				'create_index:memberships.idx_memberships_department_id',
			],
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada', active: 1 }]);
		expect(rows(database, 'retained')).toStrictEqual([{ id: 10 }]);
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: ['retained'] });
	});

	it('requires and revalidates the consent for the exact lost definitions', async (test) => {
		const database = fixture(test, { file: true });
		const replica = fixture(test, { file: true });
		for (const handle of [database, replica])
			handle.exec(`
			CREATE TABLE retired (id INT, code TEXT);
			CREATE INDEX retired_lookup ON retired(id);
			CREATE TRIGGER retired_notice AFTER UPDATE ON retired BEGIN SELECT OLD.code; END;
			INSERT INTO retired VALUES (20, 'a');
		`);
		const options = { allowDropTables: ['retired'] };
		const plan = await preview(database, options);
		replica.exec("INSERT INTO retired VALUES (21, 'different row')");
		expect(plan.steps).toStrictEqual([
			{
				kind: 'drop_table',
				table: 'retired',
				sql: 'DROP TABLE "main"."retired";',
				losses: [
					{
						type: 'index',
						name: 'retired_lookup',
						table: 'retired',
						definition: 'CREATE INDEX retired_lookup ON retired(id)',
					},
					{
						type: 'table',
						name: 'retired',
						table: 'retired',
						definition: 'CREATE TABLE retired (id INT, code TEXT)',
					},
					{
						type: 'trigger',
						name: 'retired_notice',
						table: 'retired',
						definition:
							'CREATE TRIGGER retired_notice AFTER UPDATE ON retired BEGIN SELECT OLD.code; END',
					},
				],
			},
		]);
		await expect(
			migrateSqlite(database, initial, options),
		).rejects.toMatchObject({ code: 'destructive-plan-not-accepted' });
		database.exec(
			'DROP INDEX retired_lookup; CREATE INDEX retired_lookup ON retired(code);',
		);
		await expect(
			migrateSqlite(database, initial, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).rejects.toMatchObject({ code: 'destructive-plan-not-accepted' });
		expect(rows(database, 'retired')).toStrictEqual([{ id: 20, code: 'a' }]);
		expect(
			await migrateSqlite(replica, initial, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: ['drop_table:retired'],
		});
		expect(rows(replica)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(
			await migrateSqlite(replica, initial, { ...options, mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
	});

	it('invalidates consent if the same standalone index acquired a different definition', async (test) => {
		const database = fixture(test, { file: true });
		database.exec(`ALTER TABLE employees ADD COLUMN old_name TEXT DEFAULT 'old';
			CREATE INDEX old_name_idx ON employees(old_name);`);
		const options = {
			allowDropColumns: [{ table: 'employees', column: 'old_name' }],
		};
		const checked = await preview(database, options);
		expect(checked.steps).toStrictEqual([
			{
				kind: 'drop_index',
				table: 'employees',
				object: 'old_name_idx',
				sql: 'DROP INDEX "main"."old_name_idx";',
				losses: [
					{
						type: 'index',
						table: 'employees',
						name: 'old_name_idx',
						definition: 'CREATE INDEX old_name_idx ON employees(old_name)',
					},
				],
			},
			{
				kind: 'drop_column',
				table: 'employees',
				column: 'old_name',
				sql: 'ALTER TABLE "main"."employees" DROP COLUMN "old_name";',
				losses: [
					{
						type: 'column',
						table: 'employees',
						name: 'old_name',
						definition: "old_name TEXT DEFAULT 'old'",
					},
				],
			},
		]);
		database.exec(
			`DROP INDEX old_name_idx; CREATE INDEX old_name_idx ON employees(name);`,
		);
		const changed = catalogue(database);
		await expect(
			migrateSqlite(database, initial, {
				...options,
				acceptedPlanDigest: checked.planDigest,
			}),
		).rejects.toMatchObject({
			code: 'destructive-plan-not-accepted',
		});
		expect(catalogue(database)).toStrictEqual(changed);
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada', old_name: 'old' },
		]);
	});

	it('retires tables in FK order and removes a column after dropping its index', async (test) => {
		const database = fixture(test, { file: true });
		database.exec(`
			CREATE TABLE a_parent (id INT PRIMARY KEY);
			CREATE TABLE z_child (id INT REFERENCES a_parent(id) ON DELETE RESTRICT);
			INSERT INTO a_parent VALUES (9); INSERT INTO z_child VALUES (9);
			ALTER TABLE employees ADD COLUMN old_name TEXT DEFAULT 'old';
			CREATE INDEX old_name_idx ON employees(old_name);
		`);
		const options = {
			allowDropTables: ['a_parent', 'z_child'],
			allowDropColumns: [{ table: 'employees', column: 'old_name' }],
		};
		const checked = await preview(database, options);
		expect(
			checked.steps.map((step) => 'sql' in step && step.sql),
		).toStrictEqual([
			'DROP INDEX "main"."old_name_idx";',
			'DROP TABLE "main"."z_child";',
			'DROP TABLE "main"."a_parent";',
			'ALTER TABLE "main"."employees" DROP COLUMN "old_name";',
		]);
		expect(
			await migrateSqlite(database, initial, {
				...options,
				acceptedPlanDigest: checked.planDigest,
			}),
		).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: [
				'drop_index:employees.old_name_idx',
				'drop_table:z_child',
				'drop_table:a_parent',
				'drop_column:employees.old_name',
			],
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(
			await migrateSqlite(database, initial, { ...options, mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
	});

	it('keeps once receipts and reinspects repaired assertions on later calls', async (test) => {
		const database = fixture(test);
		let inspections = 0;
		let repairs = 0;
		const program: SqliteMigrateProgram<typeof initialSchema.definition> = {
			schema: initialSchema,
			steps: [
				{
					kind: 'once',
					phase: 'before-generated-ddl',
					id: 'introduce',
					digest: 'insert-v1',
					apply: async (tx) => {
						await tx
							.insert('employees')
							.values({ id: 2, name: 'Bea' })
							.execute();
					},
				},
				{
					kind: 'assert',
					phase: 'after-generated-ddl',
					id: 'keep-example',
					digest: 'keep-v1',
					inspect: async (tx) => {
						inspections++;
						return (await tx.select('employees').where(eq('id', 3)).first())
							? 'healthy'
							: 'unhealthy';
					},
					apply: async (tx) => {
						repairs++;
						await tx
							.insert('employees')
							.values({ id: 3, name: 'Cora' })
							.execute();
					},
				},
			],
		};
		const before = catalogue(database);
		const check = await migrateSqlite(database, program, { mode: 'check' });
		expect(check).toMatchObject({
			kind: 'would-apply',
			unmanagedTables: [],
			steps: [
				{ kind: 'application-step', step: 'once', id: 'introduce' },
				{
					kind: 'application-step',
					step: 'assert',
					id: 'keep-example',
					inspected: false,
				},
			],
		});
		expect(inspections).toBe(0);
		expect(catalogue(database)).toStrictEqual(before);
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: ['application-step:introduce', 'application-step:keep-example'],
		});
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: [],
			applied: [],
		});
		expect([inspections, repairs]).toStrictEqual([3, 1]);
		database.exec('DELETE FROM employees WHERE id = 3');
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: ['application-step:keep-example'],
		});
		expect([inspections, repairs]).toStrictEqual([5, 2]);
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Bea' },
			{ id: 3, name: 'Cora' },
		]);
		expect(receipts(database)).toStrictEqual([
			{ id: 'introduce', digest: 'insert-v1' },
			{ id: 'keep-example', digest: 'keep-v1' },
		]);
		const changed = {
			...program,
			steps: program.steps!.map((step) =>
				step.id === 'introduce' ? { ...step, digest: 'insert-v2' } : step,
			),
		};
		await expect(migrateSqlite(database, changed)).rejects.toMatchObject({
			code: 'application-step-changed',
			address: { stepId: 'introduce' },
		});
	});

	it('captures the default filter map used by an application callback', async (test) => {
		const database = fixture(test);
		database.exec("INSERT INTO employees VALUES (2, 'Bea')");
		const definition = schema({ employees: { id, name: 'text' } }, undefined, {
			defaultFilters: { employees: eq('id', 1) },
		});
		let selected: unknown;
		const migrating = migrateSqlite(database, {
			schema: definition,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'keep-original-filter',
					digest: 'v1',
					apply: async (tx) => {
						selected = await tx.select('employees').all();
					},
				},
			],
		});
		Object.assign(definition.defaultFilters ?? {}, { employees: eq('id', 2) });
		await migrating;
		expect(selected).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it.each(['drop', 'replace'] as const)(
		'protects a retained INDEXED BY view before an index %s',
		async (kind) => {
			const database = fixture({ onTestFinished });
			database.exec(
				'CREATE INDEX old_idx ON employees(name); CREATE VIEW roster AS SELECT * FROM employees INDEXED BY old_idx;',
			);
			const before = catalogue(database);
			const target =
				kind === 'drop'
					? initialSchema
					: schema(
							{ employees: { id, name: 'text' } },
							{
								employees: {
									indexes: [
										{
											name: 'old_idx',
											columns: ['name'],
											where: "name <> 'Hidden'",
										},
									],
								},
							},
						);
			await expect(
				migrateSqlite(database, { schema: target }, { mode: 'check' }),
			).rejects.toMatchObject({
				code: 'unsupported-dependency',
				address: { table: 'employees', object: 'roster' },
			});
			expect(catalogue(database)).toStrictEqual(before);
			expect(
				database
					.prepare('SELECT * FROM roster')
					.all()
					.map((row) => ({ ...row })),
			).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it('recognizes a SQLite BOM token boundary in a dependent view', async (test) => {
		const database = fixture(test);
		database.exec('CREATE VIEW roster AS SELECT * FROM \uFEFFemployees');
		const definition = schema({
			employees: { id, name: 'text', note: { type: 'text', nullable: true } },
		});
		await expect(
			migrateSqlite(database, { schema: definition }, { mode: 'check' }),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'employees', object: 'roster' },
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it.each([
		['add', 'rowid'],
		['drop', 'rowid'],
		['add', '_rowid_'],
		['drop', '_rowid_'],
		['add', 'oid'],
		['drop', 'oid'],
	] as const)(
		'refuses to %s the rowid spelling %s on an existing table',
		async (operation, alias) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const withAlias = schema({
				employees: {
					id,
					name: 'text',
					[alias]: { type: 'text', nullable: true },
				},
			});
			const old = operation === 'add' ? initialSchema : withAlias;
			for (const sql of generateDDL(old.model)) database.exec(sql);
			database.exec("INSERT INTO employees (id, name) VALUES (1, 'Ada')");
			const catalogueBefore = catalogue(database);
			const program = operation === 'add' ? { schema: withAlias } : initial;
			const removal =
				operation === 'drop'
					? { allowDropColumns: [{ table: 'employees', column: alias }] }
					: {};
			await expect(
				migrateSqlite(database, program, { mode: 'check', ...removal }),
			).rejects.toMatchObject({
				code: 'unsupported-change',
				address: { table: 'employees', object: alias },
			});
			expect(catalogue(database)).toStrictEqual(catalogueBefore);
			expect(rows(database)).toStrictEqual([
				operation === 'add'
					? { id: 1, name: 'Ada' }
					: { id: 1, name: 'Ada', [alias]: null },
			]);
		},
	);

	it('keeps triggers on explicitly temp-owned names independent of main', async (test) => {
		const database = fixture(test);
		const program: SqliteMigrateProgram<typeof initialSchema.definition> = {
			schema: initialSchema,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'existing',
					digest: 'v1',
					apply: () => {},
				},
			],
		};
		await migrateSqlite(database, program);
		database.exec(`CREATE TEMP TABLE employees(id INT); CREATE TEMP TABLE __dbsp_migration_steps(id TEXT);
			CREATE TEMP TRIGGER temp_employee AFTER INSERT ON temp.employees BEGIN SELECT NEW.id; END;
			CREATE TEMP TRIGGER temp_receipt AFTER INSERT ON temp.__dbsp_migration_steps BEGIN SELECT NEW.id; END;`);
		const definition = schema({
			employees: { id, name: 'text', note: { type: 'text', nullable: true } },
		});
		expect(await migrateSqlite(database, { schema: definition })).toStrictEqual(
			{
				kind: 'applied',
				applied: ['add_column:employees.note'],
				unmanagedTables: [],
			},
		);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada', note: null }]);
		expect(
			database.prepare('SELECT * FROM temp.employees').all(),
		).toStrictEqual([]);
	});

	it('keeps dotted physical addresses distinguishable in the applied result', async (test) => {
		const database = fixture(test, { empty: true });
		const old = schema({ 'a.b': { id }, a: { id } });
		await migrateSqlite(database, { schema: old });
		const definition = schema({
			'a.b': { id, c: { type: 'text', nullable: true } },
			a: { id, 'b.c': { type: 'text', nullable: true } },
		});
		const applied = await migrateSqlite(database, { schema: definition });
		expect(applied.applied).toStrictEqual([
			'add_column:"a.b".c',
			'add_column:a."b.c"',
		]);
	});

	it('reports an external FTS content table among the retained tables', async (test) => {
		const database = fixture(test);
		database.exec(
			"CREATE TABLE articles_content(id INTEGER PRIMARY KEY, title TEXT NOT NULL); INSERT INTO articles_content VALUES (1, 'Ada'); CREATE VIRTUAL TABLE articles USING fts5(title, content='articles_content');",
		);
		expect(
			await migrateSqlite(database, initial, { mode: 'check' }),
		).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: [
				'articles',
				'articles_config',
				'articles_content',
				'articles_data',
				'articles_docsize',
				'articles_idx',
			],
		});
		expect(rows(database, 'articles_content')).toStrictEqual([
			{ id: 1, title: 'Ada' },
		]);
	});

	it('names a kept table CHECK before proposing removal of its column', async (test) => {
		const database = fixture(test, { empty: true });
		const constraints = {
			employees: {
				checkConstraints: [{ name: 'kept', expression: 'old_name IS NULL' }],
			},
		};
		const old = schema(
			{
				employees: {
					id,
					name: 'text',
					old_name: { type: 'text', nullable: true },
				},
			},
			constraints,
		);
		for (const sql of generateDDL(old.model)) database.exec(sql);
		database.exec("INSERT INTO employees VALUES (1, 'Ada', NULL)");
		const definition = schema({ employees: { id, name: 'text' } }, constraints);
		await expect(
			migrateSqlite(
				database,
				{ schema: definition },
				{
					mode: 'check',
					allowDropColumns: [{ table: 'employees', column: 'old_name' }],
				},
			),
		).rejects.toMatchObject({
			address: { table: 'employees', object: 'kept' },
		});
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada', old_name: null },
		]);
	});

	it.each(['unknown', 'name'] as const)(
		'names an unresolved inbound FK to %s before proposing a column removal',
		async (parentColumn) => {
			const database = fixture({ onTestFinished });
			database.exec(
				`ALTER TABLE employees ADD COLUMN obsolete TEXT; CREATE TABLE child(value TEXT REFERENCES employees(${parentColumn}));`,
			);
			await expect(
				migrateSqlite(database, initial, {
					mode: 'check',
					allowDropColumns: [{ table: 'employees', column: 'obsolete' }],
				}),
			).rejects.toMatchObject({
				code: 'unsupported-dependency',
				address: { table: 'employees', object: 'child' },
				message: expect.stringContaining(`("${parentColumn}")`),
			});
			expect(rows(database)).toStrictEqual([
				{ id: 1, name: 'Ada', obsolete: null },
			]);
		},
	);

	it('allows a CHECK string literal that spells a retired column', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`
			CREATE TABLE employees(id INT NOT NULL PRIMARY KEY, name TEXT NOT NULL,
				obsolete TEXT, CONSTRAINT current_name CHECK (name <> 'obsolete'),
				CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)));
			INSERT INTO employees VALUES (1, 'Ada', 'old');
		`);
		const program = {
			schema: schema(
				{ employees: { id, name: 'text' } },
				{
					employees: {
						checkConstraints: [
							{ name: 'current_name', expression: "name <> 'obsolete'" },
						],
					},
				},
			),
		};
		const options = {
			allowDropColumns: [{ table: 'employees', column: 'obsolete' }],
		};
		const plan = await migrateSqlite(database, program, {
			...options,
			mode: 'check',
		});
		if (plan.kind !== 'would-apply')
			throw new Error('Expected the opted-in removal.');
		expect(
			await migrateSqlite(database, program, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).toStrictEqual({
			kind: 'applied',
			applied: ['drop_column:employees.obsolete'],
			unmanagedTables: [],
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(() =>
			database.exec("INSERT INTO employees VALUES (2, 'obsolete')"),
		).toThrow('current_name');
	});

	it('protects the index used by a trigger until its owning table is retired', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`
			CREATE TABLE employees(id INT NOT NULL PRIMARY KEY ON CONFLICT REPLACE, name TEXT NOT NULL,
				CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)));
			CREATE INDEX old_idx ON employees(name);
			CREATE TABLE retired(id INTEGER REFERENCES employees(id) ON DELETE CASCADE);
			CREATE TRIGGER on_retirement AFTER DELETE ON retired BEGIN
				SELECT id FROM employees INDEXED BY old_idx;
			END;
			INSERT INTO employees VALUES (1, 'Ada');
			INSERT INTO retired VALUES (1);
		`);
		const program: SqliteMigrateProgram<typeof initialSchema.definition> = {
			schema: initialSchema,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'replace-employee',
					digest: 'v1',
					apply: async (tx) => {
						await tx
							.insert('employees')
							.values({ id: 1, name: 'Bea' })
							.execute();
					},
				},
			],
		};
		const before = catalogue(database);
		await expect(
			migrateSqlite(database, program, {
				mode: 'check',
				allowDropTables: ['retired'],
			}),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'employees', object: 'on_retirement' },
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(rows(database, 'retired')).toStrictEqual([{ id: 1 }]);
	});

	it('lists candidate keys when SQLite cannot identify which self FK blocked retirement', async (test) => {
		const database = fixture(test);
		database.exec(`
			CREATE TABLE retired(id INTEGER PRIMARY KEY,
				r1 INTEGER REFERENCES retired(id) ON DELETE RESTRICT,
				r2 INTEGER REFERENCES retired(id) ON DELETE RESTRICT);
			INSERT INTO retired VALUES(1,NULL,NULL),(2,1,NULL);
		`);
		const options = { allowDropTables: ['retired'] };
		const plan = await preview(database, options);
		await expect(
			migrateSqlite(database, initial, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).rejects.toMatchObject({
			address: { table: 'retired', object: undefined },
			message: expect.stringMatching(/candidate foreign keys: .*"r2".*"r1"/),
		});
		expect(rows(database, 'retired')).toStrictEqual([
			{ id: 1, r1: null, r2: null },
			{ id: 2, r1: 1, r2: null },
		]);
	});

	it('names the self-referencing FK when a native retirement rolls back', async (test) => {
		const database = fixture(test);
		database.exec(
			'CREATE TABLE retired(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES retired(id) ON DELETE RESTRICT); INSERT INTO retired VALUES(1,NULL),(2,1);',
		);
		const options = { allowDropTables: ['retired'] };
		const plan = await preview(database, options);
		await expect(
			migrateSqlite(database, initial, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).rejects.toMatchObject({
			address: { table: 'retired' },
			message: expect.stringContaining('"parent"'),
		});
		expect(rows(database, 'retired')).toStrictEqual([
			{ id: 1, parent: null },
			{ id: 2, parent: 1 },
		]);
	});

	it('accepts forwarded optional migration options', async (test) => {
		const database = fixture(test);
		const run = (options?: SqliteMigrateOptions) =>
			migrateSqlite(database, initial, options);
		expect(await run()).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: [],
			applied: [],
		});
	});

	it('blocks writes in inspections in both modes and leaves a healthy assert without storage', async (test) => {
		const database = fixture(test);
		const before = catalogue(database);
		const assert: SqliteMigrateProgram<typeof initialSchema.definition> = {
			schema: initialSchema,
			steps: [
				{
					kind: 'assert',
					phase: 'after-generated-ddl',
					id: 'read',
					digest: 'read-v1',
					apply: () => {
						throw Error('repair should not run');
					},
					inspect: async (tx) => {
						await tx
							.insert('employees')
							.values({ id: 2, name: 'Bea' })
							.execute();
						return 'healthy' as const;
					},
				},
			],
		};
		for (const mode of ['check', 'apply'] as const) {
			await expect(
				migrateSqlite(database, assert, { mode }),
			).rejects.toMatchObject({
				code: 'application-step-failed',
				address: { stepId: 'read' },
				message: expect.stringContaining('readonly'),
			});
			expect(database.prepare('PRAGMA query_only').get()?.query_only).toBe(0);
		}
		const healthy = {
			...assert,
			steps: assert.steps!.map((step) => ({
				...step,
				inspect: () => 'healthy' as const,
			})),
		};
		expect(await migrateSqlite(database, healthy)).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: [],
			applied: [],
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('rolls back earlier application writes, receipts and DDL on a later failure', async (test) => {
		const database = fixture(test);
		const before = catalogue(database);
		const definition = schema({
			employees: { id, name: 'text', label: { type: 'text', nullable: true } },
		});
		await expect(
			migrateSqlite(database, {
				schema: definition,
				steps: [
					{
						kind: 'once',
						phase: 'before-generated-ddl',
						id: 'insert',
						digest: 'insert-v1',
						apply: async (tx) => {
							await tx
								.insert('employees')
								.values({ id: 2, name: 'Bea' })
								.execute();
						},
					},
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'fail',
						digest: 'fail-v1',
						apply: async (tx) => {
							expect(
								await tx.select('employees').where(eq('id', 2)).first(),
							).toStrictEqual({ id: 2, name: 'Bea', label: null });
							throw Error('failure after the schema change');
						},
					},
				],
			}),
		).rejects.toMatchObject({
			code: 'application-step-failed',
			address: { stepId: 'fail' },
			message: expect.stringContaining('failure after the schema change'),
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('rolls back application work if a trigger fabricates another receipt', async (test) => {
		const database = fixture(test);
		const program: SqliteMigrateProgram<typeof initialSchema.definition> = {
			schema: initialSchema,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'seed',
					digest: 'seed-v1',
					apply: () => {},
				},
			],
		};
		await migrateSqlite(database, program);
		database.exec(`CREATE TRIGGER misleading_receipt AFTER INSERT ON employees BEGIN
			INSERT INTO __dbsp_migration_steps VALUES ('different', 'different-v1'); END;`);
		const changed: typeof program = {
			schema: initialSchema,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'insert',
					digest: 'insert-v1',
					apply: async (tx) => {
						await tx
							.insert('employees')
							.values({ id: 2, name: 'Bea' })
							.execute();
					},
				},
			],
		};
		await expect(migrateSqlite(database, changed)).rejects.toMatchObject({
			code: 'receipt-conflict',
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(receipts(database)).toStrictEqual([
			{ id: 'seed', digest: 'seed-v1' },
		]);
	});

	it.each([
		['directory', 'CREATE VIEW directory AS SELECT * FROM employees;'],
		[
			'copy_employee',
			'CREATE TABLE source (id INT); CREATE TRIGGER copy_employee AFTER INSERT ON source BEGIN INSERT INTO employees VALUES (NEW.id, NULL); END;',
		],
	])(
		'names the retained %s before an addition can change its behavior',
		async (object, sql) => {
			const database = fixture({ onTestFinished });
			database.exec(sql);
			const before = catalogue(database);
			const definition = schema({
				employees: {
					id,
					name: 'text',
					label: { type: 'text', nullable: true },
				},
			});
			for (const mode of ['check', 'apply'] as const) {
				await expect(
					migrateSqlite(database, { schema: definition }, { mode }),
				).rejects.toMatchObject({
					code: 'unsupported-dependency',
					address: { table: 'employees', object },
				});
			}
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it('names a temp trigger that would be removed with its main table', async (test) => {
		const database = fixture(test);
		database.exec(`CREATE TABLE retired(id INT); INSERT INTO retired VALUES (1);
			CREATE TEMP TRIGGER watch_retired AFTER UPDATE ON main.retired BEGIN SELECT 1; END;`);
		await expect(
			migrateSqlite(database, initial, {
				mode: 'check',
				allowDropTables: ['retired'],
			}),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'retired', object: 'watch_retired' },
		});
		expect(
			database
				.prepare('SELECT name FROM temp.sqlite_schema')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ name: 'watch_retired' }]);
		expect(rows(database, 'retired')).toStrictEqual([{ id: 1 }]);
	});

	it('keeps names occupied by an unmanaged table out of generated changes', async (test) => {
		const database = fixture(test);
		database.exec(
			'CREATE TABLE retired(id INT); CREATE INDEX name_lookup ON retired(id); INSERT INTO retired VALUES(1);',
		);
		const before = catalogue(database);
		const definition = schema(
			{ employees: { id, name: 'text' } },
			{ employees: { indexes: [{ name: 'name_lookup', columns: ['name'] }] } },
		);
		await expect(
			migrateSqlite(database, { schema: definition }, { mode: 'check' }),
		).rejects.toMatchObject({
			code: 'unsupported-change',
			address: { table: 'employees', object: 'name_lookup' },
		});
		await expect(
			migrateSqlite(
				database,
				{ schema: definition },
				{ mode: 'check', allowDropTables: ['retired'] },
			),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'employees', object: 'name_lookup' },
			message: expect.stringContaining('two migrations'),
		});
		expect(catalogue(database)).toStrictEqual(before);
	});

	it('consumes only the inline guard that belongs to a removed column', async (test) => {
		const database = fixture(test);
		const definition = schema({
			employees: {
				id,
				name: 'text',
				flag: { type: 'boolean', nullable: false, default: true },
			},
		});
		await migrateSqlite(database, { schema: definition });
		const options = {
			allowDropColumns: [{ table: 'employees', column: 'flag' }],
		};
		const plan = await preview(database, options);
		expect(plan.steps).toStrictEqual([
			{
				kind: 'drop_column',
				table: 'employees',
				column: 'flag',
				sql: 'ALTER TABLE "main"."employees" DROP COLUMN "flag";',
				losses: [
					{
						type: 'column',
						table: 'employees',
						name: 'flag',
						definition:
							'"flag" boolean_integer NOT NULL DEFAULT 1 CONSTRAINT "dbsp_flag_type" CHECK ("flag" IS NULL OR (typeof("flag") = \'integer\' AND "flag" IN (0, 1)))',
					},
				],
			},
		]);
		expect(
			await migrateSqlite(database, initial, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).toStrictEqual({
			kind: 'applied',
			applied: ['drop_column:employees.flag'],
			unmanagedTables: [],
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(
			await migrateSqlite(database, initial, { mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
	});

	it('refuses physical case aliases before treating a named removal as absent', async (test) => {
		const database = fixture(test);
		database.exec(
			'CREATE TABLE "Retired"(id INT); INSERT INTO "Retired" VALUES (9);',
		);
		await expect(
			migrateSqlite(database, initial, {
				mode: 'check',
				allowDropTables: ['retired'],
			}),
		).rejects.toMatchObject({
			code: 'unsupported-change',
			address: { table: 'Retired', object: 'Retired' },
		});
		expect(rows(database, 'Retired')).toStrictEqual([{ id: 9 }]);
	});

	it.each([
		{ key: 'allowDropTables', options: { allowDropTables: [''] } },
		{
			key: 'allowDropColumns',
			options: {
				allowDropColumns: [{ table: 'employees', column: 'old\0name' }],
			},
		},
	])(
		'reports malformed removal names in $key through the public refusal',
		async ({ key, options }) => {
			const database = fixture({ onTestFinished });
			const result = migrateSqlite(database, initial, options);
			await expect(result).rejects.toBeInstanceOf(SqliteMigrateRefusalError);
			await expect(result).rejects.toMatchObject({
				code: 'invalid-options',
				message: expect.stringContaining(key),
			});
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it('captures removal options, step descriptors and target model before a queued writer', async (test) => {
		const database = fixture(test, { file: true });
		const definition = schema({
			employees: { id, name: 'text', note: { type: 'text', nullable: true } },
		});
		const earlier = createOrm({
			schema: initialSchema,
			adapter: createSqliteAdapter(database),
		});
		const steps: SqliteMigrateApplicationStep<typeof definition.definition>[] =
			[
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'backfill',
					digest: 'original',
					apply: async (tx) => {
						expect(tx.tables.employees.note).toBeDefined();
						await tx
							.insert('employees')
							.values({ id: 2, name: 'Bea', note: 'kept' })
							.execute();
					},
				},
			];
		const options = { allowDropTables: ['already_absent'] };
		let enter = () => {};
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = earlier.transaction(async () => {
			enter();
			await held;
		});
		try {
			await Promise.race([pending, entered]);
			const migration = migrateSqlite(
				database,
				{ schema: definition, steps },
				options,
			);
			options.allowDropTables[0] = 'employees';
			Object.assign(steps[0]!, {
				digest: 'modified',
				apply: () => {
					throw Error('modified callback ran');
				},
			});
			const tables = definition.model.tables;
			if (!(tables instanceof Map))
				throw Error('Expected the authored SQLite model map.');
			tables.delete('employees');
			release();
			expect(await migration).toStrictEqual({
				kind: 'applied',
				unmanagedTables: [],
				applied: ['add_column:employees.note', 'application-step:backfill'],
			});
		} finally {
			release();
			await pending;
		}
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada', note: null },
			{ id: 2, name: 'Bea', note: 'kept' },
		]);
		expect(receipts(database)).toStrictEqual([
			{ id: 'backfill', digest: 'original' },
		]);
	});

	it('refuses to remove an inline check on the retained row identity', async (test) => {
		const database = fixture(test);
		database.exec(
			'ALTER TABLE employees ADD COLUMN old_name TEXT CONSTRAINT positive_row CHECK (old_name IS NULL AND rowid > 0)',
		);
		const before = catalogue(database);
		await expect(
			migrateSqlite(database, initial, {
				mode: 'check',
				allowDropColumns: [{ table: 'employees', column: 'old_name' }],
			}),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'employees', object: 'positive_row' },
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada', old_name: null },
		]);
	});

	it('refuses a declared affinity that cannot be added to a retained STRICT table', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(
			"CREATE TABLE employees(id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL) STRICT; INSERT INTO employees VALUES ('1', 'Ada');",
		);
		const before = catalogue(database);
		const definition = schema({
			employees: {
				id: { type: 'text', primaryKey: true },
				name: 'text',
				flag: { type: 'boolean', nullable: true },
			},
		});
		await expect(
			migrateSqlite(database, { schema: definition }, { mode: 'check' }),
		).rejects.toMatchObject({
			code: 'table-rebuild-required',
			address: { table: 'employees', object: 'flag' },
			message: expect.stringContaining('STRICT'),
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: '1', name: 'Ada' }]);
	});

	it('names an existing type change before making any independent native additions', async (test) => {
		const database = fixture(test);
		const before = catalogue(database);
		const definition = schema({
			employees: {
				id,
				name: 'integer',
				note: { type: 'text', nullable: true },
			},
		});
		await expect(
			migrateSqlite(database, { schema: definition }),
		).rejects.toMatchObject({
			code: 'table-rebuild-required',
			address: { table: 'employees', object: 'name' },
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('rolls back a native addition when a later unique index fails', async (test) => {
		const database = fixture(test, { file: true });
		database.exec("INSERT INTO employees VALUES (2, 'Ada')");
		const before = catalogue(database);
		const definition = schema(
			{
				employees: { id, name: 'text', note: { type: 'text', nullable: true } },
			},
			{
				employees: {
					indexes: [{ name: 'only_name', columns: ['name'], unique: true }],
				},
			},
		);
		await expect(
			migrateSqlite(database, { schema: definition }),
		).rejects.toMatchObject({
			code: 'migration-failed',
			address: { table: 'employees', object: 'only_name' },
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Ada' },
		]);
	});

	it('checks the whole main FK inventory and rolls back an unrelated change', async (test) => {
		const database = fixture(test, { file: true });
		database.exec(`PRAGMA foreign_keys = OFF;
			CREATE TABLE parent(id INT PRIMARY KEY); CREATE TABLE orphan(id INT REFERENCES parent(id));
			INSERT INTO orphan VALUES (10); PRAGMA foreign_keys = ON;`);
		const before = catalogue(database);
		const definition = schema({
			employees: { id, name: 'text', note: { type: 'text', nullable: true } },
		});
		let entered = false;
		await expect(
			migrateSqlite(database, {
				schema: definition,
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'add-employee',
						digest: 'v1',
						apply: async (tx) => {
							entered = true;
							await tx
								.insert('employees')
								.values({ id: 2, name: 'Bea', note: null })
								.execute();
						},
					},
				],
			}),
		).rejects.toMatchObject({
			code: 'migration-failed',
			address: { table: 'orphan' },
		});
		expect(entered).toBe(true);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database, 'orphan')).toStrictEqual([{ id: 10 }]);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('refuses to retire a parent when an unmanaged child would cascade', async (test) => {
		const database = fixture(test);
		database.exec(`CREATE TABLE parent(id INT PRIMARY KEY); CREATE TABLE child(id INT REFERENCES parent(id) ON DELETE CASCADE);
			INSERT INTO parent VALUES (9); INSERT INTO child VALUES (9);`);
		await expect(
			migrateSqlite(database, initial, {
				mode: 'check',
				allowDropTables: ['parent'],
			}),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'parent', object: 'child' },
		});
		expect(rows(database, 'parent')).toStrictEqual([{ id: 9 }]);
		expect(rows(database, 'child')).toStrictEqual([{ id: 9 }]);
	});

	it('closes a callback transaction before the next step starts', async (test) => {
		const database = fixture(test);
		let reuse: (() => Promise<unknown>) | undefined;
		const program: SqliteMigrateProgram<typeof initialSchema.definition> = {
			schema: initialSchema,
			steps: [
				{
					kind: 'once',
					phase: 'before-generated-ddl',
					id: 'retain-callback',
					digest: 'v1',
					apply: (tx) => {
						reuse = () => tx.select('employees').all();
					},
				},
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'use-callback',
					digest: 'v1',
					apply: async (tx) => {
						await expect(reuse?.()).rejects.toThrow(
							'SQLite transaction has ended',
						);
						expect(await tx.select('employees').all()).toStrictEqual([
							{ id: 1, name: 'Ada' },
						]);
					},
				},
			],
		};
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: [
				'application-step:retain-callback',
				'application-step:use-callback',
			],
		});
	});

	it('refuses a new unique column in check before a native operation can fail', async (test) => {
		const database = fixture(test);
		const program = {
			schema: schema({
				employees: {
					id,
					name: 'text',
					alias: { type: 'text', unique: true, nullable: true },
				},
			}),
		};
		const before = catalogue(database);
		await expect(
			migrateSqlite(database, program, { mode: 'check' }),
		).rejects.toMatchObject({
			code: 'table-rebuild-required',
			address: { table: 'employees', object: 'alias' },
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('rechecks the empty-table precondition after work earlier in the writer', async (test) => {
		const database = fixture(test);
		database.exec('DELETE FROM employees');
		const before = catalogue(database);
		const definition = schema({
			employees: {
				id,
				name: 'text',
				tag: {
					type: 'text',
					nullable: true,
					default: { sql: "datetime('now')" },
				},
			},
		});
		const migrate: SqliteMigrateProgram<typeof definition.definition> = {
			schema: definition,
			steps: [
				{
					kind: 'once',
					phase: 'before-generated-ddl',
					id: 'create-employee',
					digest: 'insert-v1',
					apply: async (tx) => {
						await tx
							.insert('employees')
							.values({ id: 7, name: 'Bea' })
							.execute();
					},
				},
			],
		};
		const check = await migrateSqlite(database, migrate, { mode: 'check' });
		expect(check).toMatchObject({
			kind: 'would-apply',
			steps: [
				{ kind: 'application-step', step: 'once', id: 'create-employee' },
				{
					kind: 'add_column',
					table: 'employees',
					column: 'tag',
					sql: 'ALTER TABLE "main"."employees" ADD COLUMN "tag" TEXT DEFAULT (datetime(\'now\'));',
				},
			],
		});
		await expect(migrateSqlite(database, migrate)).rejects.toMatchObject({
			code: 'table-rebuild-required',
			address: { table: 'employees', object: 'tag' },
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([]);
		expect(await migrateSqlite(database, { schema: definition })).toStrictEqual(
			{
				kind: 'applied',
				unmanagedTables: [],
				applied: ['add_column:employees.tag'],
			},
		);
	});

	it.each(['journal_mode', 'ignore_check_constraints'] as const)(
		'refuses writes while %s disables an atomic migration guarantee',
		async (setting) => {
			const database = fixture({ onTestFinished });
			if (setting === 'journal_mode') {
				database.enableDefensive(false);
				expect(
					database.prepare('PRAGMA main.journal_mode = OFF').get()
						?.journal_mode,
				).toBe('off');
			} else {
				database.exec('PRAGMA ignore_check_constraints = ON');
				expect(
					database.prepare('PRAGMA ignore_check_constraints').get()
						?.ignore_check_constraints,
				).toBe(1);
			}
			expect(
				await migrateSqlite(database, initial, { mode: 'check' }),
			).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
			expect(await migrateSqlite(database, initial)).toStrictEqual({
				kind: 'no-drift',
				unmanagedTables: [],
				applied: [],
			});
			const before = catalogue(database);
			const program = {
				schema: schema({
					employees: {
						id,
						name: 'text',
						note: { type: 'text', nullable: true },
					},
				}),
			};
			await expect(migrateSqlite(database, program)).rejects.toMatchObject({
				code: 'unsafe-connection',
			});
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it('propagates SQLite-initiated rollback and invalidates the application transaction', async (test) => {
		const database = fixture(test);
		const eventSchema = schema({
			employees: { id, name: 'text' },
			events: { id },
		});
		await migrateSqlite(database, { schema: eventSchema });
		database.exec(
			`CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ROLLBACK, 'event rejected'); END;`,
		);
		const before = catalogue(database);
		const definition = schema({
			employees: { id, name: 'text', note: { type: 'text', nullable: true } },
			events: { id },
		});
		let reuse: (() => Promise<unknown>) | undefined;
		await expect(
			migrateSqlite(database, {
				schema: definition,
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'new-event',
						digest: 'v1',
						apply: async (tx) => {
							reuse = () => tx.select('employees').all();
							await tx.insert('events').values({ id: 1 }).execute();
						},
					},
				],
			}),
		).rejects.toMatchObject({
			code: 'application-step-failed',
			address: { stepId: 'new-event' },
			message: expect.stringContaining('event rejected'),
		});
		await expect(reuse?.()).rejects.toThrow('SQLite transaction has ended');
		expect(database.isTransaction).toBe(false);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database, 'events')).toStrictEqual([]);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});
});
