import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
	type ColumnDef,
	createOrm,
	eq,
	getSchemaFromDb,
	ModelIRImpl,
	ref,
	type SchemaDefinition,
	schema,
} from '@dbsp/core';
import {
	describe,
	expect,
	it,
	onTestFinished,
	type TestContext,
	vi,
} from 'vitest';
import {
	compareSchemata,
	createSqliteAdapter,
	generateDDL,
	introspect,
	migrateSqlite,
	type OwnedSqliteAdapter,
	openSqliteDatabase,
	type SqliteMigrateApplicationStep,
	type SqliteMigrateOptions,
	type SqliteMigrateProgram,
	SqliteMigrateRefusalError,
} from '../index.js';
import { borrowedIntegerReadModes } from '../test-support.js';

const id = { type: 'integer', primaryKey: true } as const;
const initialSchema = schema({ employees: { id, name: 'text' } });
const initial = { schema: initialSchema };

const vectorProgram = (dimensions: number) => ({
	schema: schema({
		vectors: {
			id: { type: 'integer', primaryKey: true },
			embedding: {
				type: 'json',
				dbType: `vector(${dimensions})`,
				nullable: true,
			},
		},
	}),
});

it('keeps a native key when a schema read from the file changes its table', async (test) => {
	const database = fixture(test, { empty: true });
	database.exec(
		'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (7, NULL)',
	);
	const read = await getSchemaFromDb(createSqliteAdapter(database));
	const definition = schema({
		notes: {
			...read.definition.notes,
			extra: { type: 'text', nullable: true },
		},
	});
	expect(await migrateSqlite(database, { schema: definition })).toMatchObject({
		applied: ['rebuild_table:notes'],
	});
	expect(
		database.prepare("SELECT sql FROM sqlite_schema WHERE name = 'notes'").get()
			?.sql,
	).toContain('"id" INTEGER PRIMARY KEY NOT NULL,');
	database.exec("INSERT INTO notes (body) VALUES ('new')");
	expect(database.prepare('SELECT id, body, extra FROM notes').all()).toEqual([
		{ id: 7, body: null, extra: null },
		{ id: 8, body: 'new', extra: null },
	]);
	expect(await migrateSqlite(database, { schema: definition })).toMatchObject({
		kind: 'no-drift',
	});
});

it('preserves rows when SQLite cannot add the missing vector storage guard', async (test) => {
	const database = fixture(test, { empty: true });
	database.exec(`
		CREATE TABLE vectors (
			id INT NOT NULL, embedding vector_blob(2), PRIMARY KEY (id),
			CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
		);
		INSERT INTO vectors VALUES (1, 'unguarded');
	`);
	const program = vectorProgram(2);
	const observed = introspect(database);
	expect(observed.tables.get('vectors')?.columns[1]).toMatchObject({
		originalDbType: 'vector(2)',
	});
	const check = await migrateSqlite(database, program, { mode: 'check' });
	expect(check).toMatchObject({
		kind: 'would-apply',
		steps: [{ kind: 'rebuild_table', table: 'vectors' }],
	});
	const original = database
		.prepare("SELECT sql FROM sqlite_schema WHERE name = 'vectors'")
		.get();
	await expect(migrateSqlite(database, program)).rejects.toThrow(
		'CHECK constraint failed: dbsp_embedding_type',
	);
	expect(
		database
			.prepare("SELECT sql FROM sqlite_schema WHERE name = 'vectors'")
			.get(),
	).toStrictEqual(original);
	expect(database.prepare('SELECT id, embedding FROM vectors').all()).toEqual([
		{ id: 1, embedding: 'unguarded' },
	]);
	database.exec("UPDATE vectors SET embedding = X'0000803F000000BF'");
	await expect(migrateSqlite(database, program)).resolves.toMatchObject({
		kind: 'applied',
	});
	expect(
		database.prepare('SELECT id, hex(embedding) AS bytes FROM vectors').all(),
	).toEqual([{ id: 1, bytes: '0000803F000000BF' }]);
	expect(() =>
		database.exec("INSERT INTO vectors VALUES (2, X'0000803F')"),
	).toThrow('CHECK constraint failed: dbsp_embedding_type');
});

it.each(['direct', 'worker'] as const)(
	'rolls back a SQLite vector width change with incompatible rows through the %s connection',
	async (mode) => {
		const { database, target, migrate, adapter } = await migrationFixture(
			{ onTestFinished },
			mode,
			{ empty: true },
		);
		const original = vectorProgram(2);
		await migrate(target, original);
		const orm = createOrm({ schema: original.schema, adapter: adapter() });
		await orm
			.insert('vectors')
			.values({ id: 1, embedding: [1, -0.5] })
			.execute();
		const changed = vectorProgram(3);
		await expect(migrate(target, changed)).rejects.toThrow(
			'CHECK constraint failed: dbsp_embedding_type',
		);
		expect(database.prepare('PRAGMA table_xinfo(vectors)').all()[1]?.type).toBe(
			'vector_blob(2)',
		);
		expect(await orm.select('vectors').all()).toStrictEqual([
			{ id: 1, embedding: [1, -0.5] },
		]);
	},
);

it('refuses adding a declared vector to a STRICT SQLite table', async (test) => {
	const database = fixture(test, { empty: true });
	database.exec(
		'CREATE TABLE vectors (id INT NOT NULL PRIMARY KEY) STRICT; INSERT INTO vectors VALUES (1);',
	);
	await expect(migrateSqlite(database, vectorProgram(2))).rejects.toThrow(
		/STRICT/i,
	);
	expect(database.prepare('SELECT id FROM vectors').all()).toEqual([{ id: 1 }]);
	expect(
		database
			.prepare('PRAGMA table_xinfo(vectors)')
			.all()
			.map(({ name }) => name),
	).toStrictEqual(['id']);
});

function fixture(
	test: Pick<TestContext, 'onTestFinished'>,
	options: {
		readonly empty?: boolean;
		readonly file?: boolean;
		readonly readBigInts?: boolean;
		readonly beforeClose?: () => Promise<void> | undefined;
	} = {},
): DatabaseSync {
	const directory = options.file
		? mkdtempSync(join(tmpdir(), 'dbsp-native-migration-'))
		: undefined;
	const path = directory && join(directory, 'employees.sqlite');
	const database = options.readBigInts
		? new DatabaseSync(path ?? ':memory:', { readBigInts: true })
		: openSqliteDatabase(path);
	test.onTestFinished(async () => {
		try {
			await options.beforeClose?.();
		} finally {
			database.close();
			if (directory) rmSync(directory, { recursive: true, force: true });
		}
	});
	if (!options.empty) {
		for (const sql of generateDDL(initialSchema.model)) database.exec(sql);
		database.exec("INSERT INTO employees VALUES (1, 'Ada')");
	}
	return database;
}

async function migrationFixture(
	test: Pick<TestContext, 'onTestFinished'>,
	mode: 'direct' | 'worker',
	options: { readonly empty?: boolean; readonly file?: boolean } = {},
) {
	let closeOwned: (() => Promise<void>) | undefined;
	const database = fixture(test, {
		...options,
		file: mode === 'worker' || options.file === true,
		beforeClose: () => closeOwned?.(),
	});
	if (mode === 'direct')
		return {
			database,
			target: database,
			migrate: migrateSqlite,
			adapter: () => createSqliteAdapter(database),
		};
	const path = database.location();
	if (!path) throw new Error('Expected an owned SQLite file.');
	const built = await import('@dbsp/adapter-sqlite');
	const target = built.createSqliteAdapter(path);
	closeOwned = () => target.close();
	await target.executeRaw('SELECT 1');
	return {
		database,
		target,
		migrate: built.migrateSqlite,
		adapter: () => target,
	};
}

function catalogue(database: DatabaseSync) {
	return database
		.prepare(
			'SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name',
		)
		.all();
}

it.each(['direct', 'worker'] as const)(
	'captures the SQL of a default expression on a %s connection',
	async (mode) => {
		const { database, target, migrate } = await migrationFixture(
			{ onTestFinished },
			mode,
			{ empty: true },
		);
		const defaultName = {
			sql: "'Ada'",
			toJSON() {
				return { sql: this.sql };
			},
		};
		const definition = schema({
			employees: { id, name: { type: 'text', default: defaultName } },
		});
		const preview = migrate(target, { schema: definition }, { mode: 'check' });
		defaultName.sql = "'Changed before preview finished'";
		await expect(preview).resolves.toMatchObject({
			kind: 'would-apply',
			steps: [
				{
					kind: 'create_table',
					table: 'employees',
					sql: `CREATE TABLE "main"."employees" (
  "id" INT NOT NULL,
  "name" TEXT NOT NULL DEFAULT ('Ada'),
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);`,
				},
			],
		});
		expect(catalogue(database)).toEqual([]);
		defaultName.sql = "'Ada'";
		const pending = migrate(target, { schema: definition });
		defaultName.sql = "'Changed after submission'";
		await expect(pending).resolves.toStrictEqual({
			kind: 'applied',
			applied: ['create_table:employees'],
			unmanagedTables: [],
		});
		defaultName.sql = "'Ada'";
		await expect(
			migrate(target, { schema: definition }, { mode: 'check' }),
		).resolves.toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
		database.exec('INSERT INTO employees (id) VALUES (1)');
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	},
);

function rows(database: DatabaseSync, table = 'employees') {
	return database
		.prepare(`SELECT * FROM main.${table} ORDER BY id`)
		.all()
		.map((row) => ({ ...row }));
}

function committedRows(database: DatabaseSync) {
	const path = database.location();
	if (!path) return rows(database);
	const reader = new DatabaseSync(path, { readOnly: true });
	try {
		return rows(reader);
	} finally {
		reader.close();
	}
}

function receipts(database: DatabaseSync) {
	return database
		.prepare('SELECT id, digest FROM __dbsp_migration_steps ORDER BY id')
		.all()
		.map((row) => ({ ...row }));
}

/** Check, then apply with the digest of that check. */
async function acceptAndApply<T extends SchemaDefinition>(
	database: Parameters<typeof migrateSqlite>[0],
	program: SqliteMigrateProgram<T>,
	options: Pick<
		SqliteMigrateOptions,
		'allowDropTables' | 'allowDropColumns'
	> = {},
	migrate = migrateSqlite,
) {
	const plan = await migrate(database, program, { ...options, mode: 'check' });
	if (plan.kind !== 'would-apply') throw new Error('Expected pending work.');
	const { applied } = await migrate(database, program, {
		...options,
		acceptedPlanDigest: plan.planDigest,
	});
	return { steps: plan.steps, applied };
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
	it('names unsupported table metadata before accessing the catalogue', async (test) => {
		const database = fixture(test);
		const observed = introspect(database);
		const before = catalogue(database);
		const employees = initialSchema.model.getTable('employees');
		if (!employees) throw new Error('Expected the employees fixture.');
		const authored = (metadata: object) => ({
			...initialSchema,
			model: new ModelIRImpl(
				new Map([['employees', { ...employees, ...metadata }]]),
				new Map(initialSchema.model.relations),
			),
		});
		const rowSecurity =
			'SQLite has no row-level security. Remove the field from the SQLite model. Use a default filter for query selection or one database file per tenant for isolation.';
		const cases = [
			[
				{ partition: { strategy: 'RANGE', columns: ['id'] } },
				'partition',
				'Declare an ordinary table in the SQLite model.',
			],
			[
				{
					catalog: {
						schema: 'public',
						relation: 'table',
						partitioned: false,
						ancestors: [],
					},
				},
				'catalog',
				'Generate DDL from the authored SQLite model.',
			],
			[
				{ comment: '' },
				'comment',
				'Keep table comments in the application schema documentation.',
			],
			[{ rlsEnabled: false }, 'rlsEnabled', rowSecurity],
			[{ policies: [] }, 'policies', rowSecurity],
			[{ rowSecurity: { policies: [] } }, 'rowSecurity', rowSecurity],
			[
				{ adopt: true },
				'adopt',
				'Check the existing SQLite catalogue against the authored model.',
			],
			[
				{ replace: true },
				'replace',
				'Describe the desired table and the data changes in an explicit SQLite migration.',
			],
			[
				{
					readdress: {
						from: { name: 'old_employees' },
						to: { name: 'employees' },
					},
				},
				'readdress',
				'Declare the destination table and plan an explicit SQLite migration that preserves its rows.',
			],
			[
				{ comment: 'Managed employees' },
				'comment',
				'Keep table comments in the application schema documentation.',
			],
		] as const satisfies readonly (readonly [object, string, string])[];
		const prepare = vi.spyOn(database, 'prepare');
		const exec = vi.spyOn(database, 'exec');
		onTestFinished(() => {
			prepare.mockRestore();
			exec.mockRestore();
		});
		for (const [metadata, field, guidance] of cases) {
			const definition = authored(metadata);
			const message = `SQLite table "employees": unsupported "${field}" field. ${guidance}`;
			expect(() => generateDDL(definition.model)).toThrow(new Error(message));
			expect(() => compareSchemata(definition.model, observed)).toThrow(
				new Error(message),
			);
			for (const mode of ['check', 'apply'] as const) {
				await expect(
					migrateSqlite(database, { schema: definition }, { mode }),
				).rejects.toMatchObject({
					constructor: SqliteMigrateRefusalError,
					code: 'unsupported-change',
					message,
				});
				expect(prepare).not.toHaveBeenCalled();
				expect(exec).not.toHaveBeenCalled();
				expect(catalogue(database)).toStrictEqual(before);
				expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
				prepare.mockClear();
			}
		}
		prepare.mockRestore();
		exec.mockRestore();
		const [
			partition,
			catalog,
			comment,
			rlsEnabled,
			policies,
			rowSecurityField,
			adopt,
			replace,
			readdress,
		] = cases;
		for (const [[metadata, field, guidance], [lowerPriority]] of [
			[partition, catalog],
			[catalog, comment],
			[comment, rlsEnabled],
			[rlsEnabled, policies],
			[policies, rowSecurityField],
			[rowSecurityField, adopt],
			[adopt, replace],
			[replace, readdress],
		] as const) {
			const definition = authored({ ...lowerPriority, ...metadata });
			expect(() => generateDDL(definition.model)).toThrow(
				new Error(
					`SQLite table "employees": unsupported "${field}" field. ${guidance}`,
				),
			);
		}
		const priority = authored({ ...catalog[0], ...partition[0] });
		const [, field, guidance] = partition;
		for (const mode of ['check', 'apply'] as const) {
			await expect(
				migrateSqlite(database, { schema: priority }, { mode }),
			).rejects.toMatchObject({
				code: 'unsupported-change',
				message: `SQLite table "employees": unsupported "${field}" field. ${guidance}`,
			});
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		}
		const admitted = authored({
			rlsEnabled: undefined,
			policies: undefined,
			rowSecurity: undefined,
		});
		expect(generateDDL(admitted.model)).toStrictEqual([
			`CREATE TABLE "main"."employees" (
  "id" INT NOT NULL,
  "name" TEXT NOT NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);`,
		]);
		expect(compareSchemata(admitted.model, observed)).toMatchObject({
			changes: [],
			refusals: [],
		});
		for (const mode of ['check', 'apply'] as const)
			await expect(
				migrateSqlite(database, { schema: admitted }, { mode }),
			).resolves.toMatchObject({ kind: 'no-drift' });
		expect(catalogue(database)).toStrictEqual(before);
	});

	it('keeps an omitted table with an unscaled decimal key visible for removal', async (test) => {
		const database = fixture(test);
		database.exec(
			"CREATE TABLE retired (value decimal_text PRIMARY KEY NOT NULL); INSERT INTO retired VALUES ('1.0');",
		);
		const before = catalogue(database);
		const comparison = compareSchemata(
			initialSchema.model,
			introspect(database),
		);
		expect(comparison.refusals).toStrictEqual([]);
		expect(
			comparison.changes.map(({ kind, table }) => [kind, table]),
		).toStrictEqual([['drop_table', 'retired']]);
		const plan = await migrateSqlite(database, initial, {
			mode: 'check',
			allowDropTables: ['retired'],
		});
		if (plan.kind !== 'would-apply')
			throw new Error('Expected a removal plan.');
		expect(plan.steps).toMatchObject([
			{
				kind: 'drop_table',
				table: 'retired',
				sql: 'DROP TABLE "main"."retired";',
			},
		]);
		expect(catalogue(database)).toStrictEqual(before);
	});

	it.each(borrowedIntegerReadModes)(
		'encodes retained decimals at the new scale with readBigInts = %s',
		async (readBigInts) => {
			const database = fixture(
				{ onTestFinished },
				{ empty: true, readBigInts },
			);
			const previous = schema({
				prices: {
					id,
					amount: { type: 'decimal', default: { sql: "'1.004'" } },
				},
			});
			for (const sql of generateDDL(previous.model)) database.exec(sql);
			const orm = createOrm({
				schema: previous,
				adapter: createSqliteAdapter(database),
			});
			await orm.insert('prices').values({ id: 1 }).execute();
			await orm.insert('prices').values({ id: 2, amount: '1.015' }).execute();
			const target = schema(
				{ prices: { id, amount: { type: 'decimal', dbType: 'numeric(4,2)' } } },
				{
					prices: {
						indexes: [
							{ name: 'price_amount', columns: ['amount'], unique: true },
						],
					},
				},
			);
			expect(
				(await acceptAndApply(database, { schema: target })).applied,
			).toStrictEqual([
				'rebuild_table:prices',
				'create_index:prices.price_amount',
			]);
			expect(rows(database, 'prices')).toStrictEqual([
				{ id: readBigInts ? 1n : 1, amount: '1.00' },
				{ id: readBigInts ? 2n : 2, amount: '1.02' },
			]);
		},
	);

	it('converts an ordinary decimal column when its declared scale changes', async (test) => {
		const database = fixture(test, { empty: true });
		const pricesAt = (dbType: string) =>
			schema({ prices: { id, amount: { type: 'decimal', dbType } } });
		const prior = pricesAt('numeric(4,2)');
		for (const sql of generateDDL(prior.model)) database.exec(sql);
		const orm = createOrm({
			schema: prior,
			adapter: createSqliteAdapter(database),
		});
		await orm.insert('prices').values({ id: 1, amount: '1.04' }).execute();
		await orm.insert('prices').values({ id: 2, amount: '1.05' }).execute();
		await orm.insert('prices').values({ id: 3, amount: '-1.05' }).execute();
		expect(
			(await acceptAndApply(database, { schema: pricesAt('numeric(4,1)') }))
				.applied,
		).toStrictEqual(['rebuild_table:prices']);
		expect(rows(database, 'prices')).toStrictEqual([
			{ id: 1, amount: '1.0' },
			{ id: 2, amount: '1.1' },
			{ id: 3, amount: '-1.1' },
		]);
	});

	it.each([false, true])(
		'checks retained values when narrowing decimal precision with a key = %s',
		async (unique) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const pricesAt = (dbType: string) =>
				schema({ prices: { id, amount: { type: 'decimal', dbType, unique } } });
			const prior = pricesAt('numeric(6,2)');
			for (const sql of generateDDL(prior.model)) database.exec(sql);
			const orm = createOrm({
				schema: prior,
				adapter: createSqliteAdapter(database),
			});
			await orm.insert('prices').values({ id: 1, amount: '12.34' }).execute();
			await orm.insert('prices').values({ id: 2, amount: '1234.56' }).execute();
			const before = catalogue(database);
			const desired = pricesAt('numeric(4,2)');
			await expect(
				migrateSqlite(database, { schema: desired }),
			).rejects.toThrow('retained decimal: expected a valid');
			expect(catalogue(database)).toStrictEqual(before);
			expect(await orm.select('prices').orderBy('id').all()).toStrictEqual([
				{ id: 1, amount: '12.34' },
				{ id: 2, amount: '1234.56' },
			]);
			await orm.delete('prices').where(eq('id', 2)).execute();
			expect((await migrateSqlite(database, { schema: desired })).kind).toBe(
				'applied',
			);
			const narrowed = createOrm({
				schema: desired,
				adapter: createSqliteAdapter(database),
			});
			expect(await narrowed.select('prices').all()).toStrictEqual([
				{ id: 1, amount: '12.34' },
			]);
		},
	);

	it.each([
		{
			before: { type: 'bigint' },
			after: { type: 'integer' },
			control: '12',
			input: '2147483648',
			stored: '2147483648',
			error: 'CHECK constraint failed: dbsp_val_type',
		},
		{
			before: { type: 'string', dbType: 'varchar(20)' },
			after: { type: 'string', dbType: 'varchar(3)' },
			control: "'abc'",
			input: "'abcdef'",
			stored: "'abcdef'",
			error: 'CHECK constraint failed: dbsp_val_type',
		},
		{
			before: { type: 'integer', dbType: 'int4[]' },
			after: { type: 'integer', dbType: 'int2[]' },
			control: "'[12,null]'",
			input: "'[32768]'",
			stored: "'[32768]'",
			error: 'Invalid SQLite list storage for "items.val".',
		},
		{
			before: { type: 'bigint', dbType: 'int8[]' },
			after: { type: 'integer', dbType: 'int4[]' },
			control: `'["12",null]'`,
			input: `'["2147483648"]'`,
			stored: `'["2147483648"]'`,
			error: 'Invalid SQLite list storage for "items.val".',
		},
	] as const)(
		'rolls back narrowing $before to $after if a copied value does not fit',
		async ({ before, after, control, input, stored, error }) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const previous = schema({ items: { id, val: before } });
			for (const sql of generateDDL(previous.model)) database.exec(sql);
			database.exec(`INSERT INTO items VALUES (1, ${control}), (2, ${input})`);
			const original = catalogue(database);
			const wanted = schema({ items: { id, val: after } });
			const preview = await migrateSqlite(
				database,
				{ schema: wanted },
				{ mode: 'check' },
			);
			expect(preview).toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'rebuild_table', table: 'items' }],
			});
			expect(catalogue(database)).toStrictEqual(original);
			await expect(migrateSqlite(database, { schema: wanted })).rejects.toThrow(
				error,
			);
			expect(catalogue(database)).toStrictEqual(original);
			expect(
				database
					.prepare('SELECT id, quote(val) AS val FROM items ORDER BY id')
					.all(),
			).toEqual([
				{ id: 1, val: control },
				{ id: 2, val: stored },
			]);
		},
	);

	it('converts an existing decimal when only the precision widens', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`CREATE TABLE prices (id INT NOT NULL PRIMARY KEY, amount decimal_text(4,2) NOT NULL);
			INSERT INTO prices VALUES (1, '1.0')`);
		expect(rows(database, 'prices')).toStrictEqual([{ id: 1, amount: '1.0' }]);
		const desired = schema({
			prices: { id, amount: { type: 'decimal', dbType: 'numeric(6,2)' } },
		});
		expect((await migrateSqlite(database, { schema: desired })).kind).toBe(
			'applied',
		);
		const orm = createOrm({
			schema: desired,
			adapter: createSqliteAdapter(database),
		});
		expect(await orm.select('prices').all()).toStrictEqual([
			{ id: 1, amount: '1.00' },
		]);
	});

	it.each([false, true])(
		'retains compatible list elements when narrowing with a key = %s',
		async (unique) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const schemaAt = (dbType: 'int4[]' | 'int2[]') =>
				schema({ items: { id, val: { type: 'integer', dbType, unique } } });
			const prior = schemaAt('int4[]');
			for (const sql of generateDDL(prior.model)) database.exec(sql);
			const orm = createOrm({
				schema: prior,
				adapter: createSqliteAdapter(database),
			});
			await orm
				.insert('items')
				.values({ id: 1, val: [12, null] })
				.execute();
			const desired = schemaAt('int2[]');
			expect((await migrateSqlite(database, { schema: desired })).kind).toBe(
				'applied',
			);
			const narrowed = createOrm({
				schema: desired,
				adapter: createSqliteAdapter(database),
			});
			expect(await narrowed.select('items').all()).toStrictEqual([
				{ id: 1, val: [12, null] },
			]);
			if (unique)
				await expect(
					narrowed
						.insert('items')
						.values({ id: 2, val: [12, null] })
						.execute(),
				).rejects.toThrow('UNIQUE constraint failed: items.val');
			expect(rows(database, 'items')).toStrictEqual([
				{ id: 1, val: '[12,null]' },
			]);
		},
	);

	it('adds an exact fractional default without rebuilding rows whose rowid spellings are hidden', async (test) => {
		const database = fixture(test, { empty: true });
		const fields = { id, rowid: 'text', _rowid_: 'text', oid: 'text' } as const;
		const before = schema({ items: fields });
		for (const sql of generateDDL(before.model)) database.exec(sql);
		database.exec("INSERT INTO items VALUES (1, 'one', 'two', 'three')");
		const wanted = schema({
			items: {
				...fields,
				ratio: { type: 'number', dbType: 'double precision', default: 0.5 },
			},
		});
		const preview = await migrateSqlite(
			database,
			{ schema: wanted },
			{ mode: 'check' },
		);
		if (preview.kind !== 'would-apply')
			throw new Error('Expected to add a column');
		expect(preview.steps).toMatchObject([
			{ kind: 'add_column', table: 'items' },
		]);
		expect((await migrateSqlite(database, { schema: wanted })).kind).toBe(
			'applied',
		);
		expect(rows(database, 'items')).toStrictEqual([
			{ id: 1, rowid: 'one', _rowid_: 'two', oid: 'three', ratio: 0.5 },
		]);
		database.exec(
			'CREATE TEMP TRIGGER audit_items AFTER INSERT ON items BEGIN SELECT 1; END',
		);
		expect(
			(await migrateSqlite(database, { schema: wanted }, { mode: 'check' }))
				.kind,
		).toBe('no-drift');
	});

	it('compares a commented exact REAL expression to its equivalent literal key default', async (test) => {
		const database = fixture(test, { empty: true });
		const key = {
			type: 'number',
			dbType: 'double precision',
			unique: true,
		} as const;
		const prior = schema({
			items: {
				id,
				ratio: {
					...key,
					default: {
						sql: 'CAST(4503599627370496 AS REAL) /* half */ / 9007199254740992',
					},
				},
			},
		});
		for (const sql of generateDDL(prior.model)) database.exec(sql);
		database.exec(
			'INSERT INTO items(id) VALUES(1); CREATE TEMP TRIGGER audit_items AFTER INSERT ON items BEGIN SELECT 1; END;',
		);
		const desired = schema({ items: { id, ratio: { ...key, default: 0.5 } } });
		expect(
			(await migrateSqlite(database, { schema: desired }, { mode: 'check' }))
				.kind,
		).toBe('no-drift');
		const orm = createOrm({
			schema: desired,
			adapter: createSqliteAdapter(database),
		});
		await expect(
			orm.insert('items').values({ id: 2, ratio: 0.5 }).execute(),
		).rejects.toThrow('UNIQUE constraint failed: items.ratio');
		expect(await orm.select('items').all()).toStrictEqual([
			{ id: 1, ratio: 0.5 },
		]);
	});

	it.each(['authored', 'observed'] as const)(
		'keeps an exact signed float key with a comment after the sign when %s',
		async (source) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const sql = '- /* sign */ 0.5';
			const schemaAt = (value: number | { sql: string }) =>
				schema({
					items: {
						id,
						ratio: {
							type: 'number',
							dbType: 'double precision',
							unique: true,
							nullable: true,
							default: value,
						},
					},
				});
			if (source === 'authored') {
				for (const statement of generateDDL(schemaAt({ sql }).model))
					database.exec(statement);
			} else {
				database.exec(`CREATE TABLE items (
					id INT NOT NULL PRIMARY KEY,
					ratio REAL UNIQUE DEFAULT (${sql}),
					CONSTRAINT dbsp_id_type CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)),
					CONSTRAINT dbsp_ratio_type CHECK ("ratio" IS NULL OR (typeof("ratio") = 'real' AND abs("ratio") <= 1.7976931348623157e308))
				)`);
			}
			const desired = schemaAt(-0.5);
			const diff = compareSchemata(desired.model, introspect(database));
			expect(diff.refusals).toStrictEqual([]);
			expect(diff.changes).toStrictEqual([]);
			const orm = createOrm({
				schema: desired,
				adapter: createSqliteAdapter(database),
			});
			await orm.insert('items').values({ id: 1 }).execute();
			await expect(
				orm.insert('items').values({ id: 2, ratio: -0.5 }).execute(),
			).rejects.toThrow('UNIQUE constraint failed: items.ratio');
			expect(await orm.select('items').all()).toStrictEqual([
				{ id: 1, ratio: -0.5 },
			]);
		},
	);

	it('preserves a line comment after an equivalent UUID default during rebuild', async (test) => {
		const database = fixture(test, { empty: true });
		const uuid = '01234567-89ab-cdef-0123-456789abcdef';
		database.exec(`CREATE TABLE items(id INT NOT NULL PRIMARY KEY, token uuid_text NOT NULL UNIQUE DEFAULT (('${uuid}')) -- retained
			, note TEXT NOT NULL); INSERT INTO items(id,note) VALUES(1,'Ada');`);
		const target = schema({
			items: {
				id,
				token: { type: 'uuid', unique: true, default: uuid },
				note: { type: 'text', unique: true },
			},
		});
		expect((await migrateSqlite(database, { schema: target })).kind).toBe(
			'applied',
		);
		const orm = createOrm({
			schema: target,
			adapter: createSqliteAdapter(database),
		});
		await expect(
			orm
				.insert('items')
				.values({
					id: 2,
					token: '01234567-89ab-cdef-0123-456789abcdee',
					note: 'Ada',
				})
				.execute(),
		).rejects.toThrow('UNIQUE constraint failed: items.note');
		expect(await orm.select('items').all()).toStrictEqual([
			{ id: 1, token: uuid, note: 'Ada' },
		]);
	});

	it('rolls back a decimal scale change when two values collide in the new key', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({
			prices: { id, amount: { type: 'decimal', dbType: 'numeric(4,2)' } },
		});
		for (const sql of generateDDL(previous.model)) database.exec(sql);
		const orm = createOrm({
			schema: previous,
			adapter: createSqliteAdapter(database),
		});
		await orm.insert('prices').values({ id: 1, amount: '1.01' }).execute();
		await orm.insert('prices').values({ id: 2, amount: '1.04' }).execute();
		const before = catalogue(database);
		const target = schema(
			{ prices: { id, amount: { type: 'decimal', dbType: 'numeric(4,1)' } } },
			{
				prices: {
					indexes: [
						{ name: 'price_amount', columns: ['amount'], unique: true },
					],
				},
			},
		);
		await expect(acceptAndApply(database, { schema: target })).rejects.toThrow(
			'UNIQUE constraint failed',
		);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database, 'prices')).toStrictEqual([
			{ id: 1, amount: '1.01' },
			{ id: 2, amount: '1.04' },
		]);
	});

	it.each([
		{ stored: "'1.00'", authored: "((/* price */ '1.00'))" },
		{ stored: 'NULL', authored: '((NULL))' },
	])(
		'keeps an equivalent wrapped decimal key default $stored aligned',
		async ({ stored, authored }) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const definition = (sql: string) =>
				schema({
					prices: {
						id,
						amount: {
							type: 'decimal',
							dbType: 'numeric(4,2)',
							nullable: true,
							unique: true,
							default: { sql },
						},
					},
				});
			for (const sql of generateDDL(definition(stored).model))
				database.exec(sql);
			database.exec(
				'CREATE TEMP TRIGGER price_audit AFTER UPDATE ON main.prices BEGIN SELECT 1; END;',
			);
			const before = catalogue(database);
			const result = await migrateSqlite(
				database,
				{ schema: definition(authored) },
				{ mode: 'check' },
			);
			expect(result.kind).toBe('no-drift');
			expect(catalogue(database)).toStrictEqual(before);
		},
	);

	it('checks non-key decimal defaults before preparing SQLite statements', async (test) => {
		const database = fixture(test, { empty: true });
		const definition = (fixed: string, flexible: string, negative: string) =>
			schema({
				prices: {
					id,
					fixed: {
						type: 'decimal',
						dbType: 'numeric(5,2)',
						default: { sql: fixed },
					},
					flexible: { type: 'decimal', default: { sql: flexible } },
					negative: {
						type: 'decimal',
						dbType: 'numeric(2,-3)',
						default: { sql: negative },
					},
					typed: { type: 'decimal', dbType: 'numeric(5,2)', default: '2' },
				},
			});
		const prepare = vi.spyOn(database, 'prepare');
		const exec = vi.spyOn(database, 'exec');
		let healthy = false;
		const inspect = vi.fn(
			async (): Promise<'healthy' | 'unhealthy'> =>
				healthy ? 'healthy' : 'unhealthy',
		);
		const apply = vi.fn(async () => {
			healthy = true;
		});
		const steps = [
			{
				kind: 'assert',
				phase: 'before-generated-ddl',
				id: 'inspect-prices',
				digest: 'first-inspection',
				inspect,
				apply,
			},
		] as const;
		try {
			for (const [fixed, flexible, negative, guidance] of [
				["'1'", "'10'", "'2000'", `Write '1.00' to keep the value.`],
				["'1.00'", "'1e1'", "'2000'", `Write '10' to keep the value.`],
				[
					"'1.00'",
					"'1' || '0'",
					"'2000'",
					'A decimal SQL default must use canonical decimal text.',
				],
				[
					"'999.995'",
					"'10'",
					"'2000'",
					'Applying the declared scale would round the value.',
				],
				[
					"'1.00'",
					"'10'",
					"'1500'",
					'Applying the declared scale would round the value.',
				],
			] as const) {
				for (const mode of ['check', 'apply'] as const) {
					await expect(
						migrateSqlite(
							database,
							{
								schema: definition(fixed, flexible, negative),
								steps,
							},
							{ mode },
						),
					).rejects.toMatchObject({
						constructor: SqliteMigrateRefusalError,
						code: 'unsupported-change',
						message: expect.stringContaining(guidance),
					});
				}
			}
			expect(prepare).not.toHaveBeenCalled();
			expect(exec).not.toHaveBeenCalled();
			expect(inspect).not.toHaveBeenCalled();
			expect(apply).not.toHaveBeenCalled();
		} finally {
			prepare.mockRestore();
			exec.mockRestore();
		}
		const source = { schema: definition("'1.00'", "'10'", "'2000'"), steps };
		expect(() => generateDDL(source.schema.model)).not.toThrow();
		expect(() =>
			generateDDL(definition("'1.00'", "'10'", "'1500'").model),
		).toThrow(/Applying the declared scale would round the value\.$/);
		const before = catalogue(database);
		expect(
			await migrateSqlite(database, source, { mode: 'check' }),
		).toMatchObject({
			kind: 'would-apply',
		});
		expect(inspect).toHaveBeenCalledOnce();
		expect(apply).not.toHaveBeenCalled();
		expect(catalogue(database)).toStrictEqual(before);
		await migrateSqlite(database, source, { mode: 'apply' });
		expect(apply).toHaveBeenCalledOnce();
		database.exec('INSERT INTO prices (id) VALUES (1)');
		expect(
			database
				.prepare('SELECT fixed, flexible, negative, typed FROM prices')
				.get(),
		).toEqual({
			fixed: '1.00',
			flexible: '10',
			negative: '2000',
			typed: '2.00',
		});
	});

	it('keeps canonical UUID and list key defaults aligned without rebuilding', async (test) => {
		const database = fixture(test, { empty: true });
		const token = { type: 'uuid', unique: true } as const;
		const tags = { type: 'string', dbType: 'text[]', unique: true } as const;
		const uuid = '01234567-89ab-cdef-0123-456789abcdef';
		const previous = schema({
			items: {
				id,
				token: { ...token, default: { sql: `((/* key */ '${uuid}'))` } },
				tags: { ...tags, default: { sql: `((/* key */ '["a",null]'))` } },
			},
		});
		const target = schema({
			items: {
				id,
				token: { ...token, default: uuid },
				tags: { ...tags, default: ['a', null] },
			},
		});
		for (const sql of generateDDL(previous.model)) database.exec(sql);
		database.exec(
			'CREATE TEMP TRIGGER audit_items AFTER INSERT ON items BEGIN SELECT 1; END',
		);
		const before = catalogue(database);
		expect(
			(await migrateSqlite(database, { schema: target }, { mode: 'check' }))
				.kind,
		).toBe('no-drift');
		expect(catalogue(database)).toStrictEqual(before);
	});

	it('does not translate an observed native clock default as if it were authored', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(
			'CREATE TABLE meetings(id INT PRIMARY KEY, created timestamptz_text UNIQUE DEFAULT CURRENT_TIMESTAMP)',
		);
		const wanted = schema({
			meetings: {
				id,
				created: {
					type: 'timestamp',
					dbType: 'timestamptz',
					unique: true,
					default: 'now()',
				},
			},
		});
		expect(
			compareSchemata(wanted.model, introspect(database)).refusals,
		).toStrictEqual([
			{
				table: 'meetings',
				object: 'created',
				reason:
					'A key SQL default must use the same storage representation as a bound value. Use a typed default or a canonical literal.',
			},
		]);
		await expect(migrateSqlite(database, { schema: wanted })).rejects.toThrow(
			'A key SQL default must use the same storage representation',
		);
	});

	it.each([
		{ declaration: 'decimal_text NOT NULL', rescales: true },
		{
			declaration: "decimal_text(4,2) NOT NULL DEFAULT '1.0'",
			rescales: false,
		},
	])(
		'handles an existing decimal key with $declaration',
		async ({ declaration, rescales }) => {
			const database = fixture({ onTestFinished }, { empty: true });
			database.exec(`CREATE TABLE prices (id INT NOT NULL PRIMARY KEY, amount ${declaration});
			CREATE UNIQUE INDEX unique_price ON prices (amount);
			INSERT INTO prices VALUES (1, '1.0'), (2, '1.00');`);
			const before = catalogue(database);
			const program = {
				schema: schema(
					{
						prices: { id, amount: { type: 'decimal', dbType: 'numeric(4,2)' } },
					},
					{
						prices: {
							indexes: [
								{ name: 'unique_price', columns: ['amount'], unique: true },
							],
						},
					},
				),
			};
			if (rescales) {
				await expect(acceptAndApply(database, program)).rejects.toThrow(
					'UNIQUE constraint failed',
				);
			} else {
				await expect(
					migrateSqlite(database, program, { mode: 'check' }),
				).rejects.toThrow(
					'A decimal key SQL default must be canonical fixed-scale text. Use a decimal value as the default.',
				);
			}
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database, 'prices')).toStrictEqual([
				{ id: 1, amount: '1.0' },
				{ id: 2, amount: '1.00' },
			]);
		},
	);

	it('removes the last key on a formerly keyed unscaled decimal', async (test) => {
		const database = fixture(test, { empty: true });
		const target = schema({ prices: { id, amount: 'decimal' } });
		for (const sql of generateDDL(target.model)) database.exec(sql);
		database.exec(`CREATE UNIQUE INDEX unique_price ON prices (amount);
			INSERT INTO prices VALUES (1, '1.0'), (2, '1.00');`);
		expect((await migrateSqlite(database, { schema: target })).kind).toBe(
			'applied',
		);
		expect(introspect(database).tables.get('prices')?.indexes).toStrictEqual(
			[],
		);
		expect(rows(database, 'prices')).toStrictEqual([
			{ id: 1, amount: '1.0' },
			{ id: 2, amount: '1.00' },
		]);
	});

	it.each([false, true])(
		'refuses an unsafe stored default with an existing key = %s',
		async (wasKeyed) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const previous = schema({
				items: {
					id,
					Tags: {
						type: 'string',
						dbType: 'text[]',
						default: { sql: `'["a", null]'` },
					},
					region: 'text',
				},
			});
			for (const sql of generateDDL(previous.model)) database.exec(sql);
			if (wasKeyed)
				database.exec('CREATE UNIQUE INDEX item_tags ON items (region, Tags)');
			database.exec(`INSERT INTO items (id, region) VALUES (1, 'North');
			INSERT INTO items VALUES (2, '["a",null]', 'North');`);
			const before = catalogue(database);
			const target = schema(
				{
					items: {
						id,
						tags: { type: 'string', dbType: 'text[]', default: ['a', null] },
						region: 'text',
					},
				},
				{
					items: {
						indexes: [
							{ name: 'item_tags', columns: ['region', 'tags'], unique: true },
						],
					},
				},
			);
			expect(
				compareSchemata(target.model, introspect(database)).refusals,
			).toStrictEqual([
				{
					table: 'items',
					object: 'Tags',
					reason:
						'A key SQL default must use the same storage representation as a bound value. Use a typed default or a canonical literal.',
				},
			]);
			await expect(migrateSqlite(database, { schema: target })).rejects.toThrow(
				'A key SQL default must use the same storage representation',
			);
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database, 'items')).toStrictEqual([
				{ id: 1, Tags: '["a", null]', region: 'North' },
				{ id: 2, Tags: '["a",null]', region: 'North' },
			]);
		},
	);

	it('refuses copying text values into a UUID key without an explicit repair', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({ items: { id, token: 'text' } });
		for (const sql of generateDDL(previous.model)) database.exec(sql);
		database.exec(
			"INSERT INTO items VALUES (1, '01234567-89AB-CDEF-0123-456789ABCDEF')",
		);
		const target = schema({
			items: { id, token: { type: 'uuid', unique: true } },
		});
		const before = catalogue(database);
		expect(
			compareSchemata(target.model, introspect(database)).refusals,
		).toStrictEqual([
			{
				table: 'items',
				object: 'token',
				reason:
					'The existing values may use a different key representation. Normalize the values and change the type without the key, then install the key.',
			},
		]);
		await expect(migrateSqlite(database, { schema: target })).rejects.toThrow(
			'The existing values may use a different key representation',
		);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database, 'items')).toStrictEqual([
			{ id: 1, token: '01234567-89AB-CDEF-0123-456789ABCDEF' },
		]);
	});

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

	it.each([
		['name', false] as const,
		...borrowedIntegerReadModes.map(
			(readBigInts) => ['unknown', readBigInts] as const,
		),
	])(
		'names an unresolved inbound FK to %s with readBigInts = %s',
		async (parentColumn, readBigInts) => {
			const database = fixture({ onTestFinished }, { readBigInts });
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
				{ id: readBigInts ? 1n : 1, name: 'Ada', obsolete: null },
			]);
		},
	);

	it.each(borrowedIntegerReadModes)(
		'plans a column drop with an inbound FK to a kept column and readBigInts = %s',
		async (readBigInts) => {
			const database = fixture({ onTestFinished }, { readBigInts });
			database.exec(`
			ALTER TABLE employees ADD COLUMN obsolete TEXT;
			CREATE TABLE child(value INTEGER REFERENCES employees(id));
			INSERT INTO child VALUES(1);
		`);
			const before = catalogue(database);
			const result = await preview(database, {
				allowDropColumns: [{ table: 'employees', column: 'obsolete' }],
			});
			expect(result.steps).toStrictEqual([
				{
					kind: 'drop_column',
					table: 'employees',
					column: 'obsolete',
					sql: 'ALTER TABLE "main"."employees" DROP COLUMN "obsolete";',
					losses: [
						{
							type: 'column',
							table: 'employees',
							name: 'obsolete',
							definition: 'obsolete TEXT',
						},
					],
				},
			]);
			expect(result.unmanagedTables).toStrictEqual(['child']);
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([
				{ id: readBigInts ? 1n : 1, name: 'Ada', obsolete: null },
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

	it.each(['direct', 'worker'] as const)(
		'blocks writes in inspections on a %s connection and leaves a healthy assert without storage',
		async (using) => {
			const { database, target, migrate, adapter } = await migrationFixture(
				{ onTestFinished },
				using,
			);
			const orm = createOrm({ schema: initialSchema, adapter: adapter() });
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
				await expect(migrate(target, assert, { mode })).rejects.toMatchObject({
					code: 'application-step-failed',
					address: { stepId: 'read' },
					message: expect.stringContaining('readonly'),
				});
				expect(await orm.sql('PRAGMA query_only').all()).toEqual([
					{ query_only: 0n },
				]);
			}
			const healthy = {
				...assert,
				steps: assert.steps!.map((step) => ({
					...step,
					inspect: () => 'healthy' as const,
				})),
			};
			expect(await migrate(target, healthy)).toStrictEqual({
				kind: 'no-drift',
				unmanagedTables: [],
				applied: [],
			});
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it.each(['direct', 'worker'] as const)(
		'rolls back application writes, receipts and DDL after a later failure on a %s connection',
		async (mode) => {
			const { database, target, migrate } = await migrationFixture(
				{ onTestFinished },
				mode,
			);
			const before = catalogue(database);
			const definition = schema({
				employees: {
					id,
					name: 'text',
					label: { type: 'text', nullable: true },
				},
			});
			await expect(
				migrate(target, {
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
		},
	);

	it.each([
		['direct', false],
		['direct', true],
		['worker', false],
		['worker', true],
	] as const)(
		'refuses raw SQL in %s migration callbacks (savepoint: %s)',
		async (mode, nested) => {
			const { database, target, migrate } = await migrationFixture(
				{ onTestFinished },
				mode,
			);
			const before = catalogue(database);
			const prepare =
				mode === 'direct' ? vi.spyOn(database, 'prepare') : undefined;
			const definition = schema({
				employees: {
					id,
					name: 'text',
					label: { type: 'text', nullable: true },
				},
			});
			await expect(
				migrate(
					target,
					{
						schema: definition,
						steps: [
							{
								kind: 'assert',
								phase: 'before-generated-ddl',
								id: 'inspect',
								digest: 'inspect-v1',
								apply: () => {
									throw new Error('repair should not run');
								},
								inspect: async (tx) => {
									const sql = 'PRAGMA query_only=OFF';
									if (nested)
										await tx.transaction((child) => child.sql(sql).execute());
									else await tx.sql(sql).execute();
									return 'healthy' as const;
								},
							},
						],
					},
					{ mode: 'check' },
				),
			).rejects.toMatchObject({
				code: 'application-step-failed',
				address: { stepId: 'inspect' },
				message: expect.stringContaining('Native SQL'),
			});
			if (prepare)
				expect(prepare).not.toHaveBeenCalledWith('PRAGMA query_only=OFF');
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
			await expect(
				migrate(target, {
					schema: definition,
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: 'write',
							digest: 'write-v1',
							apply: async (tx) => {
								await tx
									.insert('employees')
									.values({ id: 2, name: 'Bea', label: 'New' })
									.execute();
								expect(
									await tx.select('employees').where(eq('id', 2)).first(),
								).toStrictEqual({ id: 2, name: 'Bea', label: 'New' });
								if (nested)
									await tx.transaction((child) =>
										child.sql('COMMIT').execute(),
									);
								else await tx.sql('COMMIT').execute();
							},
						},
					],
				}),
			).rejects.toMatchObject({
				code: 'application-step-failed',
				address: { stepId: 'write' },
				message: expect.stringContaining('Native SQL'),
			});
			if (prepare) expect(prepare).not.toHaveBeenCalledWith('COMMIT');
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
			await expect(
				migrate(target, {
					schema: definition,
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: 'index',
							digest: 'index-v1',
							apply: (tx) => {
								const createIndex = (orm: typeof tx) =>
									orm.tables.employees.indexes.create({
										name: 'employee_labels',
										columns: ['label'],
									});
								return nested ? tx.transaction(createIndex) : createIndex(tx);
							},
						},
					],
				}),
			).rejects.toMatchObject({
				code: 'application-step-failed',
				address: { stepId: 'index' },
				message: expect.stringContaining('Native SQL'),
			});
			if (prepare)
				expect(prepare).not.toHaveBeenCalledWith(
					'CREATE INDEX "main"."employee_labels" ON "employees" (`label`);',
				);
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it.each(['direct', 'worker'] as const)(
		'rolls back application work if a trigger fabricates another receipt on a %s connection',
		async (mode) => {
			const { database, target, migrate } = await migrationFixture(
				{ onTestFinished },
				mode,
			);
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
			await migrate(target, program);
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
			await expect(migrate(target, changed)).rejects.toMatchObject({
				code: 'receipt-conflict',
			});
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
			expect(receipts(database)).toStrictEqual([
				{ id: 'seed', digest: 'seed-v1' },
			]);
		},
	);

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

	it.each(['direct', 'worker'] as const)(
		'captures options, steps and target model before a queued writer on a %s connection',
		async (mode) => {
			const { database, target, migrate, adapter } = await migrationFixture(
				{ onTestFinished },
				mode,
				{ file: true },
			);
			const definition = schema({
				employees: { id, name: 'text', note: { type: 'text', nullable: true } },
			});
			const earlier = createOrm({
				schema: initialSchema,
				adapter: adapter(),
			});
			const steps: SqliteMigrateApplicationStep<
				typeof definition.definition
			>[] = [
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
				const migration = migrate(
					target,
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
			expect(committedRows(database)).toStrictEqual([
				{ id: 1, name: 'Ada', note: null },
				{ id: 2, name: 'Bea', note: 'kept' },
			]);
			expect(receipts(database)).toStrictEqual([
				{ id: 'backfill', digest: 'original' },
			]);
		},
	);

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
			code: 'unsupported-change',
			address: { table: 'employees', object: 'flag' },
			message: expect.stringContaining('STRICT'),
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: '1', name: 'Ada' }]);
	});

	it('rolls back a rebuild when retained values violate the new type guard', async (test) => {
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
			code: 'migration-failed',
			address: { table: 'employees', object: 'copy and verify rows' },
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

	it('plans a replacement for a new unique column', async (test) => {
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
		const check = await migrateSqlite(database, program, { mode: 'check' });
		expect(check).toMatchObject({
			kind: 'would-apply',
			steps: [
				{
					kind: 'rebuild_table',
					table: 'employees',
					foreignKeyActions: 'guarded-until-commit',
					foreignKeyChecks: 'before-commit',
					changes: [{ kind: 'add_column', column: 'alias' }],
				},
			],
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			applied: ['rebuild_table:employees'],
			unmanagedTables: [],
		});
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: [],
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada', alias: null }]);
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
		await expect(reuse?.()).rejects.toMatchObject({
			message: 'SQLite ended this transaction before it could finish.',
			cause: expect.objectContaining({ message: 'event rejected' }),
		});
		expect(database.isTransaction).toBe(false);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database, 'events')).toStrictEqual([]);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});
});

describe('SQLite table replacement', () => {
	it.each(['direct', 'worker'] as const)(
		'adds an enum label across managed tables atomically on %s',
		async (mode) => {
			const { database, target, migrate } = await migrationFixture(
				{ onTestFinished },
				mode,
				{ empty: true },
			);
			const phase = {
				type: 'text',
				dbType: { enum: 'status' },
				nullable: true,
			} as const;
			const tables = {
				tasks: { id, phase },
				history: { id, phase: { ...phase, default: 'done' } },
			};
			const model = (values: string[]) =>
				schema(tables, undefined, undefined, { enums: { status: values } });
			const unset = (values: string[]) =>
				schema(
					{ tasks: tables.tasks, history: { id, phase } },
					undefined,
					undefined,
					{
						enums: { status: values },
					},
				);
			const initial = model(['queued', 'active', 'done']);
			for (const sql of generateDDL(initial.model)) database.exec(sql);
			database.exec(`
				INSERT INTO tasks VALUES (1, 'active'), (2, NULL);
				INSERT INTO history VALUES (10, 'queued');
				CREATE VIRTUAL TABLE articles USING fts5(body);
				INSERT INTO articles VALUES ('docs');
			`);
			const before = catalogue(database);
			const next = schema(
				{ ...tables, tasks: { id, Phase: phase } },
				undefined,
				undefined,
				{ enums: { status: ['queued', 'active', 'held', 'done'] } },
			);
			const unmanagedTables = [
				'articles',
				'articles_config',
				'articles_content',
				'articles_data',
				'articles_docsize',
				'articles_idx',
			];
			const partial = schema({ tasks: tables.tasks }, undefined, undefined, {
				enums: { status: ['queued', 'active', 'held', 'done'] },
			});
			const partialRemoval = schema(
				{ tasks: tables.tasks },
				undefined,
				undefined,
				{ enums: { status: ['queued', 'active'] } },
			);
			for (const definition of [partial, partialRemoval])
				await expect(
					migrate(target, { schema: definition }, { mode: 'check' }),
				).rejects.toThrow('readable managed declaration for "history"');
			database.exec(`CREATE TABLE ambiguous (phase TEXT,
				CONSTRAINT "dbsp_enum:status:phase" CHECK ("phase" IN ('queued', 'active', 'done')),
				CONSTRAINT "dbsp_enum:status:phase" CHECK ("phase" IN ('queued', 'active', 'done'))
			)`);
			await expect(
				migrate(target, { schema: next }, { mode: 'check' }),
			).rejects.toThrow('readable managed declaration for "ambiguous"');
			database.exec('DROP TABLE ambiguous');
			for (const labels of [
				['active', 'queued', 'done'],
				['done', 'active'],
				['done'],
				['queued', 'running', 'done'],
				['held', 'queued', 'active', 'done'],
				['queued', 'active', 'done', 'held', 'late'],
			]) {
				await expect(
					migrate(target, { schema: unset(labels) }, { mode: 'check' }),
				).rejects.toThrow(
					'SQLite can only add one enum label after an existing label, or remove one label',
				);
			}
			const check = await migrate(target, { schema: next }, { mode: 'check' });
			if (check.kind !== 'would-apply')
				throw new Error('Expected two enum replacements');
			expect(
				check.steps.map((step) => [
					step.kind,
					'table' in step ? step.table : undefined,
				]),
			).toStrictEqual([
				['rebuild_table', 'tasks'],
				['rebuild_table', 'history'],
			]);
			expect(catalogue(database)).toStrictEqual(before);
			database.exec(`
				PRAGMA ignore_check_constraints = ON;
				INSERT INTO history VALUES (11, 'outside');
				PRAGMA ignore_check_constraints = OFF;
			`);
			await expect(migrate(target, { schema: next })).rejects.toThrow(
				'SQLite rebuild of "history" failed during copy and verify rows: CHECK constraint failed: dbsp_enum:status:phase',
			);
			expect(catalogue(database)).toStrictEqual(before);
			const rows = (table: 'tasks' | 'history') =>
				database
					.prepare(
						table === 'tasks'
							? 'SELECT id, phase FROM tasks ORDER BY id'
							: 'SELECT id, phase FROM history ORDER BY id',
					)
					.all()
					.map(({ id, phase }) => [id, phase]);
			expect(rows('tasks')).toStrictEqual([
				[1, 'active'],
				[2, null],
			]);
			expect(rows('history')).toStrictEqual([
				[10, 'queued'],
				[11, 'outside'],
			]);
			database.exec('DELETE FROM history WHERE id = 11');
			expect(await migrate(target, { schema: next })).toStrictEqual({
				kind: 'applied',
				applied: ['rebuild_table:tasks', 'rebuild_table:history'],
				unmanagedTables,
			});
			const observed = introspect(database);
			expect(observed.enums).toStrictEqual(
				new Map([
					[
						'status',
						{ name: 'status', values: ['queued', 'active', 'held', 'done'] },
					],
				]),
			);
			for (const table of ['tasks', 'history']) {
				expect(observed.sqlite.get(table)?.storageChecks).toStrictEqual(
					new Map([
						[
							'dbsp_id_type',
							`CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))`,
						],
						[
							table === 'tasks'
								? 'dbsp_enum:status:Phase'
								: 'dbsp_enum:status:phase',
							table === 'tasks'
								? `CHECK ("Phase" IN ('queued', 'active', 'held', 'done'))`
								: `CHECK ("phase" IN ('queued', 'active', 'held', 'done'))`,
						],
					]),
				);
			}
			database.exec(
				"INSERT INTO tasks VALUES (3, 'held'); INSERT INTO history (id) VALUES (12)",
			);
			expect(rows('tasks')).toStrictEqual([
				[1, 'active'],
				[2, null],
				[3, 'held'],
			]);
			expect(rows('history')).toStrictEqual([
				[10, 'queued'],
				[12, 'done'],
			]);
			expect(
				observed.getTable('tasks')?.columns.map(({ name }) => name),
			).toStrictEqual(['id', 'phase']);
			expect(
				database
					.prepare("SELECT body FROM articles WHERE articles MATCH 'docs'")
					.all()
					.map(({ body }) => body),
			).toStrictEqual(['docs']);
			expect(await migrate(target, { schema: next })).toStrictEqual({
				kind: 'no-drift',
				applied: [],
				unmanagedTables,
			});
		},
	);

	const oldName = {
		type: 'string',
		dbType: 'varchar(50)',
		nullable: true,
	} as const;
	const old = schema({
		departments: { id },
		employees: {
			id,
			name: oldName,
			department_id: { type: 'integer', nullable: true },
		},
	});

	it.each([
		['type', { type: 'text', nullable: true }, 'alter_column_type'],
		['default', { ...oldName, default: 'New' }, 'alter_column_default'],
		['nullability', { ...oldName, nullable: false }, 'alter_column_nullable'],
		['unique', { ...oldName, unique: true }, 'alter_column_unique'],
	] as const)(
		'converges a populated table after changing %s',
		async (_label, name, kind) => {
			const database = fixture({ onTestFinished }, { empty: true });
			for (const sql of generateDDL(old.model)) database.exec(sql);
			database.exec(
				"INSERT INTO departments VALUES (1); INSERT INTO employees(rowid,id,name,department_id) VALUES (91,9,'Ada',1)",
			);
			const target = schema({
				departments: { id },
				employees: {
					id,
					name,
					department_id: { type: 'integer', nullable: true },
				},
			});
			const before = catalogue(database);
			const preview = await migrateSqlite(
				database,
				{ schema: target },
				{ mode: 'check' },
			);
			expect(preview).toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'rebuild_table',
						table: 'employees',
						changes: [
							{ kind, column: 'name' },
							...(kind === 'alter_column_type'
								? [
										{
											kind: 'drop_check_constraint',
											details: 'Drop CHECK constraint "dbsp_name_type"',
										},
									]
								: []),
						],
					},
				],
			});
			expect(catalogue(database)).toStrictEqual(before);
			expect(await migrateSqlite(database, { schema: target })).toStrictEqual({
				kind: 'applied',
				applied: ['rebuild_table:employees'],
				unmanagedTables: [],
			});
			expect(
				await migrateSqlite(database, { schema: target }, { mode: 'check' }),
			).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
			expect(
				database
					.prepare('SELECT rowid, id, name, department_id FROM employees')
					.all()
					.map((row) => ({ ...row })),
			).toStrictEqual([{ rowid: 91, id: 9, name: 'Ada', department_id: 1 }]);
		},
	);

	it('adds a CHECK and a foreign key through one replacement', async (test) => {
		const database = fixture(test, { empty: true });
		for (const sql of generateDDL(old.model)) database.exec(sql);
		database.exec(
			"INSERT INTO departments VALUES (1); INSERT INTO employees VALUES (9,'Ada',1)",
		);
		const program = {
			schema: schema(
				{
					departments: { id },
					employees: {
						id,
						name: oldName,
						department_id: ref('departments', {
							nullable: true,
							onDelete: 'RESTRICT',
						}),
					},
				},
				{
					employees: {
						checkConstraints: [
							{ name: 'not_empty', expression: 'length(name) > 0' },
						],
					},
				},
			),
		};
		const result = await migrateSqlite(database, program);
		expect(result).toStrictEqual({
			kind: 'applied',
			applied: [
				'rebuild_table:employees',
				'create_index:employees.idx_employees_department_id',
			],
			unmanagedTables: [],
		});
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
		expect(rows(database)).toStrictEqual([
			{ id: 9, name: 'Ada', department_id: 1 },
		]);
		expect(() =>
			database.exec('DELETE FROM main.departments WHERE id = 1'),
		).toThrow('FOREIGN KEY');
		expect(() =>
			database.exec("INSERT INTO employees VALUES(10,'',1)"),
		).toThrow('not_empty');
	});

	it('keeps the index, trigger, transitive view and incoming foreign key on a rebuilt table', async (test) => {
		const database = fixture(test, { empty: true });
		const options = {
			employees: {
				indexes: [{ name: 'by_name', columns: ['name'], where: "name <> ''" }],
			},
		};
		const current = schema({ employees: { id, name: oldName } }, options);
		for (const sql of generateDDL(current.model))
			database.exec(
				sql.replace(/^CREATE INDEX /, 'CREATE INDEX IF NOT EXISTS '),
			);
		database.exec(`
			INSERT INTO employees(rowid, id, name) VALUES (91,9,'Ada');
			CREATE TABLE badges(id INT, employee_id INT REFERENCES employees(id) ON DELETE CASCADE);
			INSERT INTO badges VALUES (1,9);
			CREATE TABLE employee_log(id INT, name TEXT);
			CREATE TRIGGER IF NOT EXISTS remember AFTER INSERT ON employees BEGIN
				INSERT INTO employee_log VALUES (NEW.id, NEW.name);
			END;
			CREATE VIEW roster AS SELECT id AS employee_id, name FROM employees;
			CREATE VIEW report AS SELECT * FROM roster;
			CREATE TEMP TABLE employees(id INT, name TEXT);
		`);
		const kept = catalogue(database).filter(({ name }) =>
			['by_name', 'remember', 'roster', 'report', 'badges'].includes(
				String(name),
			),
		);
		const program = {
			schema: schema(
				{ employees: { id, name: { type: 'text', nullable: true } } },
				options,
			),
		};
		const check = await migrateSqlite(database, program, { mode: 'check' });
		expect(check).toMatchObject({
			kind: 'would-apply',
			unmanagedTables: ['badges', 'employee_log'],
			steps: [
				{
					kind: 'rebuild_table',
					table: 'employees',
					sql: `CREATE TABLE "main"."employees" (
  "id" INT NOT NULL,
  "name" TEXT,
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);`,
				},
			],
		});
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			applied: ['rebuild_table:employees'],
			unmanagedTables: ['badges', 'employee_log'],
		});
		expect(
			catalogue(database).filter(({ name }) =>
				['by_name', 'remember', 'roster', 'report', 'badges'].includes(
					String(name),
				),
			),
		).toStrictEqual(kept);
		expect(rows(database, 'badges')).toStrictEqual([{ id: 1, employee_id: 9 }]);
		expect(rows(database, 'employee_log')).toStrictEqual([]);
		expect(
			database
				.prepare('SELECT * FROM report')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ employee_id: 9, name: 'Ada' }]);
		database.exec(
			"INSERT INTO main.employees VALUES(10, 'Bea'); DELETE FROM main.employees WHERE id = 9;",
		);
		expect(rows(database, 'badges')).toStrictEqual([]);
		expect(rows(database, 'employee_log')).toStrictEqual([
			{ id: 10, name: 'Bea' },
		]);
		expect(
			database
				.prepare(
					"SELECT id, name FROM main.employees INDEXED BY by_name WHERE name <> ''",
				)
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ id: 10, name: 'Bea' }]);
		expect(
			database
				.prepare(
					"SELECT name FROM temp.sqlite_schema WHERE type IN ('index', 'trigger')",
				)
				.all(),
		).toStrictEqual([]);
	});

	it.each(borrowedIntegerReadModes)(
		'rolls back when a copy would coerce a retained value with readBigInts = %s',
		async (readBigInts) => {
			const database = fixture(
				{ onTestFinished },
				{ empty: true, readBigInts },
			);
			for (const sql of generateDDL(initialSchema.model)) database.exec(sql);
			database.exec("INSERT INTO employees VALUES (1,'001')");
			const before = catalogue(database);
			const target = { schema: schema({ employees: { id, name: 'integer' } }) };
			await expect(migrateSqlite(database, target)).rejects.toMatchObject({
				code: 'unsupported-change',
				address: { table: 'employees' },
				message: expect.stringContaining(
					'copying would change a retained SQLite value',
				),
			});
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([
				{ id: readBigInts ? 1n : 1, name: '001' },
			]);
			expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(
				readBigInts ? 1n : 1,
			);
		},
	);

	it('compares exact retained rows when changing a WITHOUT ROWID primary key', async (test) => {
		const database = fixture(test, { empty: true });
		for (const sql of generateDDL(initialSchema.model))
			database.exec(sql.replace(/;$/, ' WITHOUT ROWID;'));
		database.exec("INSERT INTO employees VALUES (2,'Bea'), (1,'Ada')");
		const target = {
			schema: schema({
				employees: { id: 'integer', name: { type: 'text', primaryKey: true } },
			}),
		};
		expect(await migrateSqlite(database, target)).toStrictEqual({
			kind: 'applied',
			applied: ['rebuild_table:employees'],
			unmanagedTables: [],
		});
		expect(
			await migrateSqlite(database, target, { mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Bea' },
		]);
		expect(
			database.prepare("PRAGMA main.table_list('employees')").get()?.wr,
		).toBe(1);
	});

	it('keeps cascades working across sibling tables after replacing one child', async (test) => {
		const database = fixture(test, { empty: true });
		const child = {
			id,
			parent_id: ref('parents', { onDelete: 'CASCADE' }),
			note: 'text',
		} as const;
		const source = schema({
			parents: { id },
			children: child,
			siblings: child,
		});
		for (const sql of generateDDL(source.model)) database.exec(sql);
		database.exec(`
			CREATE TABLE activity(id INTEGER PRIMARY KEY, label TEXT);
			CREATE TRIGGER child_log AFTER DELETE ON children BEGIN INSERT INTO activity(label) VALUES ('children'); END;
			CREATE TRIGGER sibling_log AFTER DELETE ON siblings BEGIN INSERT INTO activity(label) VALUES ('siblings'); END;
			INSERT INTO parents VALUES(1);
			INSERT INTO children VALUES(1,1,'original');
			INSERT INTO siblings VALUES(1,1,'original');
		`);
		const program = {
			schema: schema({
				parents: { id },
				children: { ...child, note: { type: 'text', default: 'New' } },
				siblings: child,
			}),
		};
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			applied: ['rebuild_table:children'],
			unmanagedTables: ['activity'],
		});
		expect(rows(database, 'children')).toStrictEqual([
			{ id: 1, parent_id: 1, note: 'original' },
		]);
		database.exec('DELETE FROM parents WHERE id=1');
		expect(rows(database, 'children')).toStrictEqual([]);
		expect(rows(database, 'siblings')).toStrictEqual([]);
		expect(
			database
				.prepare('SELECT label FROM activity ORDER BY label')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ label: 'children' }, { label: 'siblings' }]);
	});

	it('preserves the observed foreign-key action order within one child table', async (test) => {
		const database = fixture(test, { empty: true });
		const cascade_id = ref('departments', {
			as: 'cascade_department',
			nullable: true,
			onDelete: 'CASCADE',
		});
		const clear_id = ref('departments', {
			as: 'clear_department',
			nullable: true,
			onDelete: 'SET NULL',
		});
		const source = schema({
			departments: { id },
			employees: { id, cascade_id, clear_id, note: 'text' },
		});
		for (const sql of generateDDL(source.model)) database.exec(sql);
		database.exec(`
			CREATE TABLE activity(label TEXT);
			CREATE TRIGGER before_clear BEFORE UPDATE OF clear_id ON employees BEGIN INSERT INTO activity VALUES ('clear'); END;
			CREATE TRIGGER before_cascade BEFORE DELETE ON employees BEGIN INSERT INTO activity VALUES ('delete'); END;
			INSERT INTO departments VALUES(1);
			INSERT INTO employees VALUES(1,1,1,'copied');
		`);
		const program = {
			schema: schema({
				departments: { id },
				employees: {
					id,
					clear_id,
					cascade_id,
					note: { type: 'text', default: 'New' },
				},
			}),
		};
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			unmanagedTables: ['activity'],
			applied: ['rebuild_table:employees'],
		});
		database.exec('DELETE FROM departments WHERE id=1');
		expect(rows(database)).toStrictEqual([]);
		expect(
			database
				.prepare('SELECT label FROM activity ORDER BY rowid')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ label: 'clear' }, { label: 'delete' }]);
	});

	it('keeps a new index through a replacement scheduled after the application phase', async (test) => {
		const database = fixture(test, { empty: true });
		const source = schema({
			employees: {
				id,
				name: 'text',
				obsolete: { type: 'text', nullable: true, unique: true },
			},
		});
		for (const sql of generateDDL(source.model)) database.exec(sql);
		database.exec("INSERT INTO employees VALUES(1,'Ada','legacy')");
		const program = {
			schema: schema(
				{ employees: { id, name: 'text' } },
				{
					employees: { indexes: [{ name: 'by_name', columns: ['name'] }] },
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
			throw new Error('Expected the new index and replacement.');
		expect(plan.steps).toMatchObject([
			{ kind: 'create_index', table: 'employees', object: 'by_name' },
			{ kind: 'rebuild_table', table: 'employees' },
		]);
		expect(
			await migrateSqlite(database, program, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: ['create_index:employees.by_name', 'rebuild_table:employees'],
		});
		expect(
			database
				.prepare('SELECT * FROM employees INDEXED BY by_name')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(
			await migrateSqlite(database, program, { ...options, mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
	});

	it('keeps strict storage, conflict priority and SQLite trigger order', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`
			CREATE TABLE employees(id INT NOT NULL PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL,
				UNIQUE(b) ON CONFLICT FAIL, UNIQUE(a) ON CONFLICT IGNORE,
				CONSTRAINT not_empty CHECK (length(a) > 0) ON CONFLICT IGNORE,
				CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))) STRICT;
			INSERT INTO employees VALUES(1,'same','B1'),(2,'A2','same');
			CREATE TABLE events(seq INT);
			CREATE TRIGGER z_first AFTER INSERT ON employees BEGIN INSERT INTO events VALUES(1); END;
			CREATE TRIGGER a_second AFTER INSERT ON employees BEGIN INSERT INTO events VALUES(2); END;
		`);
		const program = {
			schema: schema(
				{
					employees: {
						id,
						a: { type: 'text', unique: true, default: 'new' },
						b: { type: 'text', unique: true },
					},
				},
				{
					employees: {
						checkConstraints: [
							{ name: 'not_empty', expression: 'length(a) > 0' },
						],
					},
				},
			),
		};
		expect(await migrateSqlite(database, program)).toStrictEqual({
			kind: 'applied',
			applied: ['rebuild_table:employees'],
			unmanagedTables: ['events'],
		});
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: ['events'] });
		expect(
			database.prepare("PRAGMA main.table_list('employees')").get()?.strict,
		).toBe(1);
		expect(
			database
				.prepare("SELECT sql FROM main.sqlite_schema WHERE name='employees'")
				.get()?.sql,
		).toBe(`CREATE TABLE "employees" (
  "id" INT NOT NULL PRIMARY KEY,
  "a" TEXT NOT NULL DEFAULT 'new',
  "b" TEXT NOT NULL,
  UNIQUE(b) ON CONFLICT FAIL,
  UNIQUE(a) ON CONFLICT IGNORE,
  CONSTRAINT not_empty CHECK (length(a) > 0),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
) STRICT`);
		database.exec(
			"INSERT INTO employees VALUES(3,'same','same'); INSERT INTO employees VALUES(4,'A4','B4');",
		);
		expect(rows(database)).toStrictEqual([
			{ id: 1, a: 'same', b: 'B1' },
			{ id: 2, a: 'A2', b: 'same' },
			{ id: 4, a: 'A4', b: 'B4' },
		]);
		expect(
			database
				.prepare('SELECT seq FROM events ORDER BY rowid')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ seq: 2 }, { seq: 1 }]);
	});

	it('rejects a NATURAL JOIN whose bindings can change with the physical column list', async (test) => {
		const database = fixture(test);
		database.exec(
			"CREATE TABLE departments(id INT, note TEXT); INSERT INTO departments VALUES(1, 'Internal'); CREATE VIEW roster AS SELECT employees.id FROM employees NATURAL JOIN departments;",
		);
		const program = {
			schema: schema({
				employees: {
					id,
					name: { type: 'text', default: 'New' },
					note: { type: 'text', nullable: true },
				},
			}),
		};
		const before = catalogue(database);
		await expect(
			migrateSqlite(database, program, { mode: 'check' }),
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
		).toStrictEqual([{ id: 1 }]);
	});

	it('names the view whose filter would acquire a different affinity', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`
			CREATE TABLE employees(id INT NOT NULL PRIMARY KEY, score BLOB,
				CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)));
			INSERT INTO employees VALUES(1,10);
			CREATE VIEW roster AS SELECT id FROM employees WHERE score = '10';
			CREATE VIEW report AS SELECT id FROM roster;
		`);
		const program = {
			schema: schema({
				employees: { id, score: { type: 'integer', nullable: true } },
			}),
		};
		await expect(
			migrateSqlite(database, program, { mode: 'check' }),
		).rejects.toMatchObject({
			code: 'unsupported-dependency',
			address: { table: 'employees', object: 'roster' },
			message: expect.stringContaining('would change SQLite affinity'),
		});
		expect(rows(database)).toStrictEqual([{ id: 1, score: 10 }]);
		expect(database.prepare('SELECT * FROM report').all()).toStrictEqual([]);
	});

	it('retains the old column in an early replacement and retires it natively after the step', async (test) => {
		const database = fixture(test);
		let intermediate: unknown;
		database.function('observe_retirement', () => {
			intermediate = rows(database);
			return null;
		});
		for (const sql of generateDDL(schema({ events: { id } }).model))
			database.exec(sql);
		database.exec(
			"ALTER TABLE employees ADD COLUMN obsolete TEXT; UPDATE employees SET obsolete = 'legacy'; CREATE VIEW roster AS SELECT id, name FROM employees; CREATE TRIGGER observe_step AFTER INSERT ON events BEGIN SELECT observe_retirement(); END;",
		);
		const definition = schema({
			employees: { id, name: { type: 'text', default: 'New' } },
			events: { id },
		});
		const migration: SqliteMigrateProgram<typeof definition.definition> = {
			schema: definition,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'verify-shift',
					digest: 'v1',
					apply: async (tx) => {
						expect(
							await tx.select('employees').columns(['id', 'name']).all(),
						).toStrictEqual([{ id: 1, name: 'Ada' }]);
						await tx.insert('events').values({ id: 1 }).execute();
					},
				},
			],
		};
		const options = {
			allowDropColumns: [{ table: 'employees', column: 'obsolete' }],
		};
		const plan = await migrateSqlite(database, migration, {
			...options,
			mode: 'check',
		});
		if (plan.kind !== 'would-apply')
			throw new Error('Expected the staged replacement.');
		expect(plan.steps).toMatchObject([
			{ kind: 'rebuild_table', sql: expect.stringContaining('obsolete TEXT') },
			{ kind: 'application-step', id: 'verify-shift' },
			{ kind: 'drop_column', table: 'employees', column: 'obsolete' },
		]);
		expect(
			await migrateSqlite(database, migration, {
				...options,
				acceptedPlanDigest: plan.planDigest,
			}),
		).toStrictEqual({
			kind: 'applied',
			unmanagedTables: [],
			applied: [
				'rebuild_table:employees',
				'application-step:verify-shift',
				'drop_column:employees.obsolete',
			],
		});
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		expect(intermediate).toStrictEqual([
			{ id: 1, name: 'Ada', obsolete: 'legacy' },
		]);
		expect(
			database
				.prepare('SELECT * FROM roster')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it.each(['direct', 'worker'] as const)(
		'requires the current digest for a late retirement on a %s connection',
		async (mode) => {
			const seed = async (value: string) => {
				const fixture = await migrationFixture({ onTestFinished }, mode, {
					empty: true,
				});
				const { database } = fixture;
				database.exec(`
				CREATE TABLE employees(id INT NOT NULL PRIMARY KEY, name TEXT NOT NULL, obsolete TEXT UNIQUE DEFAULT '${value}',
					CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)));
				INSERT INTO employees VALUES(1,'Ada','legacy');
			`);
				return fixture;
			};
			const active = await seed('first');
			const other = await seed('second');
			const options = {
				allowDropColumns: [{ table: 'employees', column: 'obsolete' }],
			};
			const oldPlan = await other.migrate(other.target, initial, {
				...options,
				mode: 'check',
			});
			const plan = await active.migrate(active.target, initial, {
				...options,
				mode: 'check',
			});
			if (oldPlan.kind !== 'would-apply' || plan.kind !== 'would-apply')
				throw new Error('Expected both late retirements to produce a plan.');
			expect(plan.steps).toMatchObject([
				{
					kind: 'rebuild_table',
					losses: [
						{
							type: 'column',
							table: 'employees',
							name: 'obsolete',
							definition: "obsolete TEXT UNIQUE DEFAULT 'first'",
						},
					],
				},
			]);
			await expect(
				active.migrate(active.target, initial, {
					...options,
					acceptedPlanDigest: oldPlan.planDigest,
				}),
			).rejects.toMatchObject({ code: 'destructive-plan-not-accepted' });
			expect(rows(active.database)).toStrictEqual([
				{ id: 1, name: 'Ada', obsolete: 'legacy' },
			]);
			expect(
				await active.migrate(active.target, initial, {
					...options,
					acceptedPlanDigest: plan.planDigest,
				}),
			).toStrictEqual({
				kind: 'applied',
				unmanagedTables: [],
				applied: ['rebuild_table:employees'],
			});
			expect(committedRows(active.database)).toStrictEqual([
				{ id: 1, name: 'Ada' },
			]);
			expect(
				await active.migrate(active.target, initial, {
					...options,
					mode: 'check',
				}),
			).toStrictEqual({ kind: 'no-drift', unmanagedTables: [] });
		},
	);

	it.each(['direct', 'worker'] as const)(
		'needs two migrations for two replacements of one table only when the program declares a step on %s',
		async (connection) => {
			const {
				database,
				target: handle,
				migrate,
			} = await migrationFixture({ onTestFinished }, connection, {
				empty: true,
			});
			const starting = schema({
				employees: {
					id,
					name: 'text',
					obsolete: { type: 'text', nullable: true, unique: true },
				},
			});
			for (const sql of generateDDL(starting.model)) database.exec(sql);
			database.exec("INSERT INTO employees VALUES(1,'Ada','legacy')");
			const target = {
				schema: schema({
					employees: { id, name: { type: 'text', default: 'New' } },
				}),
			};
			const removal = {
				allowDropColumns: [{ table: 'employees', column: 'obsolete' }],
			};
			for (const phase of [
				'before-generated-ddl',
				'after-generated-ddl',
			] as const)
				for (const mode of ['check', 'apply'] as const)
					await expect(
						migrate(
							handle,
							{
								...target,
								steps: [
									{
										kind: 'once',
										phase,
										id: 'see',
										digest: '1',
										apply: () => {},
									},
								],
							},
							{ ...removal, mode },
						),
					).rejects.toMatchObject({
						code: 'unsupported-dependency',
						address: { table: 'employees', object: 'obsolete' },
						message: expect.stringContaining('Use two migrations'),
					});
			await expect(migrate(handle, target, removal)).rejects.toMatchObject({
				code: 'destructive-plan-not-accepted',
			});
			expect(rows(database)).toStrictEqual([
				{ id: 1, name: 'Ada', obsolete: 'legacy' },
			]);
			const { steps, applied } = await acceptAndApply(
				handle,
				target,
				removal,
				migrate,
			);
			expect(steps).toMatchObject([
				{
					kind: 'rebuild_table',
					table: 'employees',
					changes: [
						{ kind: 'alter_column_default', column: 'name' },
						{ kind: 'drop_column', column: 'obsolete' },
					],
					losses: [
						{
							type: 'column',
							name: 'obsolete',
							definition: '"obsolete" TEXT UNIQUE',
						},
					],
				},
			]);
			expect(steps).toHaveLength(1);
			expect(applied).toStrictEqual(['rebuild_table:employees']);
			database.exec('INSERT INTO employees (id) VALUES (2)');
			expect(rows(database)).toStrictEqual([
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'New' },
			]);
		},
	);

	it('warns and asks for the digest before restoring a table and columns', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({
			employees: {
				id,
				grade: { type: 'text', default: 'd' },
				note: { type: 'text', nullable: true },
			},
			badges: { id },
		});
		const current = schema({ employees: { id } });
		await migrateSqlite(database, { schema: previous });
		database.exec(
			"INSERT INTO employees VALUES (1, 'a', 'former'); INSERT INTO badges VALUES (7)",
		);
		await acceptAndApply(
			database,
			{ schema: current },
			{
				allowDropTables: ['badges'],
				allowDropColumns: [
					{ table: 'employees', column: 'grade' },
					{ table: 'employees', column: 'note' },
				],
			},
		);

		const program = { schema: previous, reverses: current };
		const check = await migrateSqlite(database, program, { mode: 'check' });
		const ordinary = await migrateSqlite(
			database,
			{ schema: previous },
			{ mode: 'check' },
		);
		if (check.kind !== 'would-apply' || ordinary.kind !== 'would-apply')
			throw new Error(
				'Expected the plans to restore the missing declarations.',
			);
		expect(check.steps).toStrictEqual([
			{
				kind: 'create_table',
				table: 'badges',
				sql: `CREATE TABLE "main"."badges" (
  "id" INT NOT NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);`,
			},
			{
				kind: 'add_column',
				table: 'employees',
				column: 'grade',
				sql: `ALTER TABLE "main"."employees" ADD COLUMN "grade" TEXT NOT NULL DEFAULT 'd';`,
			},
			{
				kind: 'add_column',
				table: 'employees',
				column: 'note',
				sql: 'ALTER TABLE "main"."employees" ADD COLUMN "note" TEXT;',
			},
		]);
		expect(check.warnings).toStrictEqual([
			'Cannot reverse drop_column "employees"."grade": SQLite uses the default or NULL where permitted and cannot restore earlier values.',
			'Cannot reverse drop_column "employees"."note": SQLite uses the default or NULL where permitted and cannot restore earlier values.',
			'Cannot reverse drop_table "badges": SQLite creates an empty table and cannot restore earlier rows.',
		]);
		expect(ordinary.steps).toStrictEqual(check.steps);
		const missingGrade = {
			schema: previous,
			reverses: schema({
				employees: { id, note: { type: 'text', nullable: true } },
				badges: { id },
			}),
		};
		const missingNote = {
			schema: previous,
			reverses: schema({
				employees: { id, grade: { type: 'text', default: 'd' } },
				badges: { id },
			}),
		};
		const gradePlan = await migrateSqlite(database, missingGrade, {
			mode: 'check',
		});
		const notePlan = await migrateSqlite(database, missingNote, {
			mode: 'check',
		});
		if (gradePlan.kind !== 'would-apply' || notePlan.kind !== 'would-apply')
			throw new Error('Expected plans with different historical losses.');
		expect(gradePlan.steps).toStrictEqual(notePlan.steps);
		expect(gradePlan.warnings).toStrictEqual([
			'Cannot reverse drop_column "employees"."grade": SQLite uses the default or NULL where permitted and cannot restore earlier values.',
		]);
		expect(notePlan.warnings).toStrictEqual([
			'Cannot reverse drop_column "employees"."note": SQLite uses the default or NULL where permitted and cannot restore earlier values.',
		]);
		await expect(
			migrateSqlite(database, missingNote, {
				acceptedPlanDigest: gradePlan.planDigest,
			}),
		).rejects.toMatchObject({
			code: 'destructive-plan-not-accepted',
		});
		for (const options of [
			{},
			{ acceptedPlanDigest: ordinary.planDigest },
			{ acceptedPlanDigest: gradePlan.planDigest },
		]) {
			await expect(
				migrateSqlite(database, program, options),
			).rejects.toMatchObject({
				code: 'destructive-plan-not-accepted',
				message:
					'This SQLite migration has rollback warnings about unrecoverable data. Run in check mode and pass its current planDigest as acceptedPlanDigest.',
			});
			expect(rows(database)).toStrictEqual([{ id: 1 }]);
		}
		await migrateSqlite(database, program, {
			acceptedPlanDigest: check.planDigest,
		});
		expect(rows(database)).toStrictEqual([{ id: 1, grade: 'd', note: null }]);
		expect(rows(database, 'badges')).toStrictEqual([]);
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: [],
		});
	});

	it('warns only about the removed column when one rebuild restores and removes columns', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({
			employees: {
				id,
				restored: { type: 'text', unique: true, nullable: true },
				shared: { type: 'text', nullable: true },
			},
		});
		const current = schema({
			employees: {
				id,
				added: { type: 'text', unique: true, nullable: true },
				shared: { type: 'text', nullable: true },
			},
		});
		await migrateSqlite(database, { schema: previous });
		database.exec("INSERT INTO employees VALUES (1, 'former', NULL)");
		await acceptAndApply(
			database,
			{ schema: current },
			{
				allowDropColumns: [{ table: 'employees', column: 'restored' }],
			},
		);
		database.exec(
			"UPDATE employees SET added = 'forward'; ALTER TABLE employees DROP COLUMN shared;",
		);
		const program = { schema: previous, reverses: current };
		const check = await migrateSqlite(database, program, { mode: 'check' });
		if (check.kind !== 'would-apply') throw new Error('Expected a rebuild.');
		expect(check.steps.map((step) => step.kind)).toStrictEqual([
			'rebuild_table',
		]);
		expect(check.warnings).toStrictEqual([
			'Cannot reverse drop_column "employees"."restored": SQLite uses the default or NULL where permitted and cannot restore earlier values.',
		]);
		const ordinary = await migrateSqlite(
			database,
			{ schema: previous },
			{
				mode: 'check',
				allowDropColumns: [{ table: 'employees', column: 'added' }],
			},
		);
		if (ordinary.kind !== 'would-apply')
			throw new Error('Expected the same rebuild.');
		expect(ordinary.steps).toStrictEqual(check.steps);
		await expect(
			migrateSqlite(database, program, {
				acceptedPlanDigest: ordinary.planDigest,
			}),
		).rejects.toMatchObject({
			code: 'destructive-plan-not-accepted',
		});
		expect(rows(database)).toStrictEqual([{ id: 1, added: 'forward' }]);
		await migrateSqlite(database, program, {
			acceptedPlanDigest: check.planDigest,
		});
		expect(rows(database)).toStrictEqual([
			{ id: 1, restored: null, shared: null },
		]);
	});

	it('resolves implicit removals to physical SQLite names and keeps explicit names exact', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({ employees: { id } });
		const current = schema({
			employees: { id, note: { type: 'text', nullable: true } },
		});
		await migrateSqlite(database, { schema: schema({ Employees: { id } }) });
		database.exec('INSERT INTO Employees VALUES (1)');
		await migrateSqlite(database, { schema: current });
		database.exec("UPDATE Employees SET note = 'seen'");
		const program = { schema: previous, reverses: current };
		await expect(
			migrateSqlite(database, program, {
				mode: 'check',
				allowDropColumns: [{ table: 'employees', column: 'note' }],
			}),
		).rejects.toMatchObject({
			code: 'unsupported-change',
			message: 'Use the exact physical SQLite name "Employees" for removal.',
		});
		const { steps } = await acceptAndApply(database, program);
		expect(steps).toStrictEqual([
			{
				kind: 'drop_column',
				table: 'Employees',
				column: 'note',
				sql: 'ALTER TABLE "main"."Employees" DROP COLUMN "note";',
				losses: [
					{
						type: 'column',
						table: 'Employees',
						name: 'note',
						definition: '"note" TEXT',
					},
				],
			},
		]);
		expect(rows(database, 'Employees')).toStrictEqual([{ id: 1 }]);
	});

	it.each([
		{ live: 'numeric(10,2)', value: '1.23' },
		{ live: 'numeric(9,4)', value: '1.2300' },
	])(
		'warns about earlier rounding when going back from $live',
		async ({ live, value }) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const previous = schema({
				employees: { id, pay: { type: 'decimal', dbType: 'numeric(10,4)' } },
			});
			const current = schema({
				employees: { id, pay: { type: 'decimal', dbType: 'numeric(10,2)' } },
			});
			await migrateSqlite(database, { schema: previous });
			database.exec("INSERT INTO employees VALUES (1, '1.2345')");
			await acceptAndApply(database, { schema: current }, {});
			if (live === 'numeric(9,4)') {
				await migrateSqlite(database, {
					schema: schema({
						employees: { id, pay: { type: 'decimal', dbType: live } },
					}),
				});
			}
			const program = { schema: previous, reverses: current };
			const check = await migrateSqlite(database, program, { mode: 'check' });
			if (check.kind !== 'would-apply')
				throw new Error('Expected a decimal type change.');
			expect(check.warnings).toStrictEqual([
				'Cannot reverse alter_column_type "employees"."pay": any digits rounded at scale 2 during the reversed migration cannot be recovered.',
			]);
			await expect(migrateSqlite(database, program)).rejects.toMatchObject({
				code: 'destructive-plan-not-accepted',
			});
			expect(rows(database)).toStrictEqual([{ id: 1, pay: value }]);
			await migrateSqlite(database, program, {
				acceptedPlanDigest: check.planDigest,
			});
			expect(rows(database)).toStrictEqual([{ id: 1, pay: '1.2300' }]);
		},
	);

	it('warns about the former columns and scale when the entire table must be recreated', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({
			employees: {
				id,
				pay: { type: 'decimal', dbType: 'numeric(10,4)' },
				grade: { type: 'text', default: 'd' },
			},
		});
		const current = schema({
			employees: { id, pay: { type: 'decimal', dbType: 'numeric(10,2)' } },
		});
		await migrateSqlite(database, { schema: previous });
		database.exec("INSERT INTO employees VALUES (1, '1.2345', 'a')");
		await acceptAndApply(
			database,
			{ schema: current },
			{
				allowDropColumns: [{ table: 'employees', column: 'grade' }],
			},
		);
		database.exec('DROP TABLE employees');
		const program = { schema: previous, reverses: current };
		const check = await migrateSqlite(database, program, { mode: 'check' });
		if (check.kind !== 'would-apply')
			throw new Error('Expected to recreate the table.');
		expect(check.warnings).toStrictEqual([
			'Cannot reverse alter_column_type "employees"."pay": any digits rounded at scale 2 during the reversed migration cannot be recovered.',
			'Cannot reverse drop_column "employees"."grade": SQLite recreates the table empty and cannot restore earlier values.',
		]);
		await expect(migrateSqlite(database, program)).rejects.toMatchObject({
			code: 'destructive-plan-not-accepted',
		});
		await migrateSqlite(database, program, {
			acceptedPlanDigest: check.planDigest,
		});
		expect(rows(database)).toStrictEqual([]);
	});

	it('undoes table creation when a required column cannot be restored', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({
			employees: { id, grade: 'text' },
			badges: { id },
		});
		const current = schema({ employees: { id } });
		await migrateSqlite(database, { schema: current });
		database.exec('INSERT INTO employees VALUES (1)');
		const before = catalogue(database);
		const program = { schema: previous, reverses: current };
		const check = await migrateSqlite(database, program, { mode: 'check' });
		if (check.kind !== 'would-apply')
			throw new Error('Expected to recreate the missing declarations.');
		expect(check.steps.map(({ kind }) => kind)).toStrictEqual([
			'create_table',
			'rebuild_table',
		]);
		await expect(
			migrateSqlite(database, program, {
				acceptedPlanDigest: check.planDigest,
			}),
		).rejects.toMatchObject({
			code: 'migration-failed',
			message:
				'SQLite rebuild of "employees" failed during copy and verify rows: NOT NULL constraint failed: __dbsp_rebuild_1.grade',
		});
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database)).toStrictEqual([{ id: 1 }]);
	});

	it('requires an explicit table allowance when the table gained a later column', async (test) => {
		const database = fixture(test, { empty: true });
		const previous = schema({ employees: { id } });
		const current = schema({ employees: { id }, teams: { id } });
		await migrateSqlite(database, { schema: previous });
		await migrateSqlite(database, { schema: current });
		database.exec(
			"ALTER TABLE teams ADD COLUMN audit TEXT; INSERT INTO teams VALUES (7, 'keep'); CREATE TABLE journal(id INT); INSERT INTO journal VALUES (9)",
		);
		const program = { schema: previous, reverses: current };
		const options = { allowDropTables: ['teams'] };
		const check = await migrateSqlite(database, program, {
			...options,
			mode: 'check',
		});
		if (check.kind !== 'would-apply')
			throw new Error('Expected to drop teams.');
		expect(check.unmanagedTables).toStrictEqual(['journal']);
		expect(check.warnings).toBeUndefined();
		const refusal = {
			code: 'unsupported-change',
			message:
				'SQLite table "teams" has column "audit" outside the reversed schema. To remove the whole table, name it in allowDropTables.',
			address: { table: 'teams', object: 'audit' },
		};
		await expect(
			migrateSqlite(database, program, { mode: 'check' }),
		).rejects.toMatchObject(refusal);
		await expect(
			migrateSqlite(database, program, {
				acceptedPlanDigest: check.planDigest,
			}),
		).rejects.toMatchObject(refusal);
		expect(rows(database, 'teams')).toStrictEqual([{ id: 7, audit: 'keep' }]);
		await migrateSqlite(database, program, {
			...options,
			acceptedPlanDigest: check.planDigest,
		});
		expect(rows(database, 'journal')).toStrictEqual([{ id: 9 }]);
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({ kind: 'no-drift', unmanagedTables: ['journal'] });
	});

	it('keeps unmanaged tables and refuses to drop a column absent from both schemas', async (test) => {
		const database = fixture(test, { empty: true });
		const current = schema({
			employees: { id, added: { type: 'text', nullable: true } },
		});
		const program = {
			schema: schema({ employees: { id } }),
			reverses: current,
		};
		await migrateSqlite(database, { schema: current });
		database.exec(
			"ALTER TABLE employees ADD COLUMN later TEXT; INSERT INTO employees VALUES (1, 'added', 'later'); CREATE TABLE journal(id INT); INSERT INTO journal VALUES (7)",
		);
		await expect(
			migrateSqlite(database, program, { mode: 'check' }),
		).rejects.toMatchObject({
			message:
				'To remove SQLite column "later", name it in allowDropColumns. To keep it, declare it in the target schema.',
		});
		expect(rows(database)).toStrictEqual([
			{ id: 1, added: 'added', later: 'later' },
		]);
		const options = {
			allowDropColumns: [{ table: 'employees', column: 'later' }],
		};
		const plan = await migrateSqlite(database, program, {
			...options,
			mode: 'check',
		});
		if (plan.kind !== 'would-apply')
			throw new Error('Expected to drop both columns.');
		await expect(
			migrateSqlite(database, program, { acceptedPlanDigest: plan.planDigest }),
		).rejects.toMatchObject({
			message:
				'To remove SQLite column "later", name it in allowDropColumns. To keep it, declare it in the target schema.',
		});
		expect(rows(database)).toStrictEqual([
			{ id: 1, added: 'added', later: 'later' },
		]);
		await migrateSqlite(database, program, {
			...options,
			acceptedPlanDigest: plan.planDigest,
		});
		expect(
			plan.steps
				.flatMap((step) =>
					'losses' in step
						? (step.losses ?? []).map(({ type, name }) => `${type} ${name}`)
						: [],
				)
				.sort(),
		).toStrictEqual(['column added', 'column later']);
		expect(rows(database)).toStrictEqual([{ id: 1 }]);
		expect(rows(database, 'journal')).toStrictEqual([{ id: 7 }]);
		expect(
			await migrateSqlite(database, program, { mode: 'check' }),
		).toStrictEqual({
			kind: 'no-drift',
			unmanagedTables: ['journal'],
		});
	});

	it.each(['direct', 'worker'] as const)(
		'goes back from new tables and the references to them with reverses on %s',
		async (mode) => {
			const { database, target, migrate } = await migrationFixture(
				{ onTestFinished },
				mode,
				{ empty: true },
			);
			const badges = {
				id,
				employee_id: ref('employees', { onDelete: 'CASCADE' }),
			};
			const former = {
				schema: schema({ employees: { id, name: 'text' }, badges }),
			};
			const next = {
				schema: schema({
					areas: { id },
					desks: { id, area_id: ref('areas') },
					employees: {
						id,
						name: { type: 'text', nullable: true },
						area_id: ref('areas', { nullable: true }),
						desk_id: ref('desks', { nullable: true }),
					},
					badges,
				}),
			};
			await migrate(target, former);
			database.exec(
				"INSERT INTO employees VALUES (1, 'Ada'); INSERT INTO badges VALUES (5, 1)",
			);
			await migrate(target, next);
			database.exec(`INSERT INTO areas VALUES (7); INSERT INTO desks VALUES (8, 7);
				INSERT INTO employees VALUES (2, 'Bob', 7, 8); INSERT INTO badges VALUES (6, 2)`);
			await expect(
				migrate(target, { ...former, reverses: next.schema }),
			).rejects.toMatchObject({
				code: 'destructive-plan-not-accepted',
				message:
					'This SQLite migration removes data. Run in check mode and pass its current planDigest as acceptedPlanDigest.',
			});
			const { steps, applied } = await acceptAndApply(
				target,
				{ ...former, reverses: next.schema },
				{},
				migrate,
			);
			expect(
				steps.map((step) => [
					step.kind,
					'losses' in step &&
						step.losses?.map(({ type, name }) => `${type} ${name}`),
				]),
			).toStrictEqual([
				['drop_index', ['index idx_employees_desk_id']],
				['drop_index', ['index idx_employees_area_id']],
				[
					'rebuild_table',
					[
						'column area_id',
						'constraint foreign',
						'constraint dbsp_area_id_type',
						'column desk_id',
						'constraint foreign',
						'constraint dbsp_desk_id_type',
					],
				],
				[
					'drop_table',
					[
						'index idx_desks_area_id',
						'index sqlite_autoindex_desks_1',
						'table desks',
					],
				],
				['drop_table', ['index sqlite_autoindex_areas_1', 'table areas']],
			]);
			expect(applied).toStrictEqual([
				'drop_index:employees.idx_employees_desk_id',
				'drop_index:employees.idx_employees_area_id',
				'rebuild_table:employees',
				'drop_table:desks',
				'drop_table:areas',
			]);
			expect(rows(database)).toStrictEqual([
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Bob' },
			]);
			expect(rows(database, 'badges')).toStrictEqual([
				{ id: 5, employee_id: 1 },
				{ id: 6, employee_id: 2 },
			]);
			expect(() =>
				database.exec('INSERT INTO employees VALUES (3, NULL)'),
			).toThrow('NOT NULL constraint failed: employees.name');
			expect(await migrate(target, former, { mode: 'check' })).toStrictEqual({
				kind: 'no-drift',
				unmanagedTables: [],
			});
		},
	);

	it('removes a table after the reference to it when a step reads the table', async (test) => {
		const database = fixture(test, { empty: true });
		const tables = {
			employees: { id, name: 'text' },
			areas: { id },
		} as const;
		await migrateSqlite(database, {
			schema: schema({
				...tables,
				employees: {
					...tables.employees,
					area_id: ref('areas', { nullable: true }),
				},
			}),
		});
		database.exec(
			"INSERT INTO areas VALUES (7); INSERT INTO employees VALUES (1, 'Ada', 7)",
		);
		const seen: unknown[] = [];
		const { applied } = await acceptAndApply(
			database,
			{
				schema: schema({ employees: tables.employees }),
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'see areas',
						digest: '1',
						apply: () => {
							seen.push(rows(database, 'areas'));
						},
					},
				],
			},
			{
				allowDropTables: ['areas'],
				allowDropColumns: [{ table: 'employees', column: 'area_id' }],
			},
		);
		expect(seen).toStrictEqual([[{ id: 7 }]]);
		expect(applied).toStrictEqual([
			'drop_index:employees.idx_employees_area_id',
			'application-step:see areas',
			'rebuild_table:employees',
			'drop_table:areas',
		]);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('removes a table together with the key that it refers to', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`CREATE TABLE employees (id INT NOT NULL PRIMARY KEY, name TEXT NOT NULL, code TEXT UNIQUE);
			CREATE TABLE badges (id INT, code TEXT REFERENCES employees(code));
			INSERT INTO employees VALUES (1, 'Ada', 'a'); INSERT INTO badges VALUES (5, 'a')`);
		const { applied } = await acceptAndApply(
			database,
			{ schema: schema({ employees: { id, name: 'text' } }) },
			{
				allowDropTables: ['badges'],
				allowDropColumns: [{ table: 'employees', column: 'code' }],
			},
		);
		expect(applied).toStrictEqual([
			'drop_table:badges',
			'rebuild_table:employees',
		]);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('keeps the values of a column that loses its reference to a removed table', async (test) => {
		const database = fixture(test, { empty: true });
		const employees = (area_id: ColumnDef | ReturnType<typeof ref>) => ({
			employees: { id, area_id },
		});
		await migrateSqlite(database, {
			schema: schema({ areas: { id }, ...employees(ref('areas')) }),
		});
		database.exec(
			'INSERT INTO areas VALUES (7); INSERT INTO employees VALUES (1, 7)',
		);
		await acceptAndApply(
			database,
			{ schema: schema(employees('integer')) },
			{ allowDropTables: ['areas'] },
		);
		expect(rows(database)).toStrictEqual([{ id: 1, area_id: 7 }]);
		expect(
			database.prepare('PRAGMA foreign_key_list(employees)').all(),
		).toStrictEqual([]);
	});

	it('removes a table before the replacement of the table that it refers to', async (test) => {
		const database = fixture(test, { empty: true });
		database.exec(`CREATE TABLE employees (code TEXT PRIMARY KEY, name TEXT NOT NULL);
			CREATE TABLE badges (id INT, code TEXT REFERENCES employees);
			INSERT INTO employees VALUES ('a', 'Ada'); INSERT INTO badges VALUES (5, 'a')`);
		const { applied } = await acceptAndApply(
			database,
			{ schema: schema({ employees: { name: 'text' } }) },
			{
				allowDropTables: ['badges'],
				allowDropColumns: [{ table: 'employees', column: 'code' }],
			},
		);
		expect(applied).toStrictEqual([
			'drop_table:badges',
			'rebuild_table:employees',
		]);
		expect(database.prepare('SELECT * FROM employees').all()).toEqual([
			{ name: 'Ada' },
		]);
	});

	it.each([false, true])(
		'creates an index after the one replacement that adds its column, other change = %s',
		async (otherChange) => {
			const database = fixture({ onTestFinished }, { empty: true });
			await migrateSqlite(database, {
				schema: schema({
					employees: {
						id,
						name: 'text',
						obsolete: { type: 'text', nullable: true, unique: true },
					},
				}),
			});
			database.exec("INSERT INTO employees VALUES (1, 'Ada', 'legacy')");
			const { steps, applied } = await acceptAndApply(
				database,
				{
					schema: schema(
						{
							employees: {
								id,
								name: { type: 'text', ...(otherChange && { default: 'New' }) },
								code: { type: 'text', default: 'none' },
							},
						},
						{
							employees: { indexes: [{ name: 'by_code', columns: ['code'] }] },
						},
					),
				},
				{ allowDropColumns: [{ table: 'employees', column: 'obsolete' }] },
			);
			expect(steps).toMatchObject([
				{
					kind: 'rebuild_table',
					changes: [
						{ kind: 'add_column', column: 'code' },
						...(otherChange
							? [{ kind: 'alter_column_default', column: 'name' }]
							: []),
						{ kind: 'drop_column', column: 'obsolete' },
					],
				},
				{ kind: 'create_index', object: 'by_code' },
			]);
			expect(applied).toStrictEqual([
				'rebuild_table:employees',
				'create_index:employees.by_code',
			]);
			expect(
				database
					.prepare(
						"SELECT id, name, code FROM employees INDEXED BY by_code WHERE code = 'none'",
					)
					.all(),
			).toEqual([{ id: 1, name: 'Ada', code: 'none' }]);
		},
	);

	it.each([
		{
			from: 'numeric(10,4)',
			to: 'numeric(10,2)',
			stored: '1.2345',
			kept: '1.23',
			definition: '"amount" decimal_text(10,4)',
		},
		{
			from: undefined,
			to: 'numeric(10,2)',
			stored: '1.2345',
			kept: '1.23',
			definition: '"amount" decimal_text',
		},
		{
			from: 'numeric(10,2)',
			to: 'numeric(10,4)',
			stored: '1.50',
			kept: '1.5000',
		},
		{
			from: 'numeric(10,2)',
			to: 'numeric(10,0)',
			stored: '1.50',
			kept: '2',
			definition: '"amount" decimal_text(10,2)',
		},
		{
			from: 'numeric(10,0)',
			to: 'numeric(10,-1)',
			stored: '15',
			kept: '20',
			definition: '"amount" decimal_text(10,0)',
		},
		{ from: 'numeric(10,2)', to: undefined, stored: '1.50', kept: '1.50' },
		{ from: 'numeric(10,2)', to: 'numeric(8,2)', stored: '1.50', kept: '1.50' },
	])(
		'asks before it rounds decimals, and only then: $from to $to',
		async ({ from, to, stored, kept, definition }) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const pricesAt = (dbType: string | undefined) => ({
				schema: schema({
					prices: {
						id,
						amount: {
							type: 'decimal',
							nullable: true,
							...(dbType && { dbType }),
						},
					},
				}),
			});
			await migrateSqlite(database, pricesAt(from));
			database.exec(`INSERT INTO prices VALUES (1, '${stored}')`);
			if (definition === undefined) {
				expect(await migrateSqlite(database, pricesAt(to))).toMatchObject({
					applied: ['rebuild_table:prices'],
				});
			} else {
				await expect(
					migrateSqlite(database, pricesAt(to)),
				).rejects.toMatchObject({
					code: 'destructive-plan-not-accepted',
					message:
						'This SQLite migration rounds the decimals of "prices"."amount". Run in check mode and pass its current planDigest as acceptedPlanDigest.',
				});
				expect(rows(database, 'prices')).toStrictEqual([
					{ id: 1, amount: stored },
				]);
				const { steps } = await acceptAndApply(database, pricesAt(to));
				expect(steps).toMatchObject([
					{
						kind: 'rebuild_table',
						losses: [
							{ type: 'values', table: 'prices', name: 'amount', definition },
						],
					},
				]);
			}
			expect(rows(database, 'prices')).toStrictEqual([{ id: 1, amount: kept }]);
		},
	);

	it('refuses the digest of another plan for a migration that only rounds', async (test) => {
		const database = fixture(test, { empty: true });
		const at = (dbType: string) => ({
			schema: schema({ prices: { id, amount: { type: 'decimal', dbType } } }),
		});
		await migrateSqlite(database, at('numeric(10,3)'));
		database.exec("INSERT INTO prices VALUES (1, '1.235')");
		const plan = await migrateSqlite(database, at('numeric(10,2)'), {
			mode: 'check',
		});
		if (plan.kind !== 'would-apply') throw new Error('Expected a rounding.');
		await migrateSqlite(database, at('numeric(10,4)'));
		await expect(
			migrateSqlite(database, at('numeric(10,2)'), {
				acceptedPlanDigest: plan.planDigest,
			}),
		).rejects.toMatchObject({ code: 'destructive-plan-not-accepted' });
		expect(rows(database, 'prices')).toStrictEqual([
			{ id: 1, amount: '1.2350' },
		]);
	});

	it('names every rounded column of a replacement that also removes one', async (test) => {
		const database = fixture(test, { empty: true });
		const at = (dbType: string, code = {}) => ({
			schema: schema({
				prices: {
					id,
					net: { type: 'decimal', dbType },
					gross: { type: 'decimal', dbType },
					...code,
				},
			}),
		});
		const removal = {
			allowDropColumns: [{ table: 'prices', column: 'code' }],
		};
		await migrateSqlite(
			database,
			at('numeric(4,2)', {
				code: { type: 'text', nullable: true, unique: true },
			}),
		);
		await expect(
			migrateSqlite(database, at('numeric(4,1)'), removal),
		).rejects.toThrow(
			'This SQLite migration removes data and rounds the decimals of "prices"."net", "prices"."gross". Run',
		);
		expect(
			(await acceptAndApply(database, at('numeric(4,1)'), removal)).steps,
		).toMatchObject([
			{
				kind: 'rebuild_table',
				losses: [
					{ type: 'column', name: 'code' },
					{ type: 'values', name: 'net' },
					{ type: 'values', name: 'gross' },
				],
			},
		]);
	});

	it('names the rounded decimals beside a removal', async (test) => {
		const database = fixture(test, { empty: true });
		const prices = (dbType: string) => ({
			prices: { id, amount: { type: 'decimal' as const, dbType } },
		});
		await migrateSqlite(database, {
			schema: schema({ ...prices('numeric(4,2)'), retired: { id } }),
		});
		await expect(
			migrateSqlite(
				database,
				{ schema: schema(prices('numeric(4,1)')) },
				{ allowDropTables: ['retired'] },
			),
		).rejects.toThrow(
			'This SQLite migration removes data and rounds the decimals of "prices"."amount". Run',
		);
	});

	it.each([
		{ label: 'queued', others: ['active', 'done'] },
		{ label: 'active', others: ['queued', 'done'] },
		{ label: 'done', others: ['queued', 'active'] },
	])(
		'removes the enum label $label once no row has it',
		async ({ label, others }) => {
			const database = fixture({ onTestFinished }, { empty: true });
			const phase = {
				type: 'text',
				dbType: { enum: 'status' },
				nullable: true,
			} as const;
			const at = (status: string[]) => ({
				schema: schema(
					{ tasks: { id, phase }, history: { id, phase } },
					undefined,
					undefined,
					{ enums: { status } },
				),
			});
			await migrateSqlite(database, at(['queued', 'active', 'done']));
			database.exec(`INSERT INTO tasks VALUES (1, '${others[0]}'), (2, NULL);
				INSERT INTO history VALUES (10, '${others[1]}'), (11, '${label}')`);
			const before = catalogue(database);
			await expect(migrateSqlite(database, at(others))).rejects.toThrow(
				'SQLite rebuild of "history" failed during copy and verify rows: CHECK constraint failed: dbsp_enum:status:phase',
			);
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database, 'history')).toStrictEqual([
				{ id: 10, phase: others[1] },
				{ id: 11, phase: label },
			]);
			const diff = compareSchemata(
				at(others).schema.model,
				introspect(database),
			);
			expect(diff.refusals).toStrictEqual([]);
			expect(
				diff.changes.map(({ kind, table }) => [kind, table]),
			).toStrictEqual([
				['drop_check_constraint', 'tasks'],
				['add_check_constraint', 'tasks'],
				['drop_check_constraint', 'history'],
				['add_check_constraint', 'history'],
			]);
			database.exec('DELETE FROM history WHERE id = 11');
			expect(await migrateSqlite(database, at(others))).toMatchObject({
				applied: ['rebuild_table:tasks', 'rebuild_table:history'],
			});
			expect(rows(database, 'tasks')).toStrictEqual([
				{ id: 1, phase: others[0] },
				{ id: 2, phase: null },
			]);
			expect(rows(database, 'history')).toStrictEqual([
				{ id: 10, phase: others[1] },
			]);
			expect(introspect(database).enums?.get('status')?.values).toStrictEqual(
				others,
			);
			expect(() =>
				database.exec(`INSERT INTO tasks VALUES (3, '${label}')`),
			).toThrow('CHECK constraint failed: dbsp_enum:status:phase');
		},
	);

	const auto = { ...id, autoIncrement: true } as const;
	const oldGuard = schema({
		employees: { id: auto, name: 'text' },
		events: { id },
	});
	const guardProgram = schema({
		employees: { id: auto, name: { type: 'text', default: 'New' } },
		events: { id },
	});

	it.each(borrowedIntegerReadModes)(
		'rebuilds with a borrowed BigInt handle from recursive_triggers = %s',
		async (recursiveTriggers) => {
			const database = fixture(
				{ onTestFinished },
				{ empty: true, readBigInts: true },
			);
			if (recursiveTriggers) database.exec('PRAGMA recursive_triggers = ON');
			for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
			database.exec(`
			INSERT INTO employees VALUES(1,'Ada');
			CREATE TABLE badges(id INT, employee_id INT REFERENCES employees(id) ON DELETE CASCADE);
			INSERT INTO badges VALUES(1,1);
		`);
			await expect(
				migrateSqlite(database, {
					schema: guardProgram,
					steps: [
						{
							kind: 'once',
							phase: 'before-generated-ddl',
							id: 'record-event',
							digest: 'v1',
							apply: async (tx) => {
								await tx.insert('events').values({ id: 2 }).execute();
							},
						},
					],
				}),
			).resolves.toStrictEqual({
				kind: 'applied',
				applied: ['application-step:record-event', 'rebuild_table:employees'],
				unmanagedTables: ['badges'],
			});
			expect(rows(database)).toStrictEqual([{ id: 1n, name: 'Ada' }]);
			expect(rows(database, 'badges')).toStrictEqual([
				{ id: 1n, employee_id: 1n },
			]);
			expect(rows(database, 'events')).toStrictEqual([{ id: 2n }]);
			expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(
				1n,
			);
			expect(
				database.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers,
			).toBe(recursiveTriggers ? 1n : 0n);
			expect(
				database.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table,
			).toBe(0n);
		},
	);

	it.each([null, 9007199254740993n] as const)(
		'preserves AUTOINCREMENT high water %s exactly',
		async (sequence) => {
			const database = fixture({ onTestFinished }, { empty: true });
			for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
			database.exec("INSERT INTO employees VALUES(1,'Ada')");
			if (sequence === null)
				database.exec("DELETE FROM sqlite_sequence WHERE name='employees'");
			else
				database
					.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='employees'")
					.run(sequence);
			const outcome = await migrateSqlite(database, { schema: guardProgram });
			expect(outcome).toStrictEqual({
				kind: 'applied',
				applied: ['rebuild_table:employees'],
				unmanagedTables: [],
			});
			const statement = database.prepare(
				'SELECT name, seq FROM sqlite_sequence ORDER BY name',
			);
			statement.setReadBigInts(true);
			expect(statement.all().map((row) => ({ ...row }))).toStrictEqual(
				sequence === null ? [] : [{ name: 'employees', seq: sequence }],
			);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		},
	);

	it.each([
		['delete', 'DELETE FROM employees WHERE id = 1', false],
		['aliased update', 'UPDATE employees SET rowid = 2 WHERE id = 1', false],
		...borrowedIntegerReadModes.map(
			(readBigInts) =>
				[
					readBigInts
						? 'replacement on a borrowed BigInt handle'
						: 'replacement',
					"INSERT OR REPLACE INTO employees VALUES (1,'Bea')",
					false,
					undefined,
					readBigInts,
				] as const,
		),
		[
			'same-value update',
			'UPDATE employees SET rowid = 1 WHERE id = 1',
			true,
			'temp',
		],
		[
			'main-owned temporary trigger',
			'UPDATE employees SET rowid = 1 WHERE id = 1',
			false,
			'main',
		],
	] as const)(
		'guards SQLite FK actions during an application %s',
		async (_name, update, allowed, tempOwner?:
			| 'main'
			| 'temp', readBigInts = false) => {
			const database = fixture(
				{ onTestFinished },
				{ empty: true, readBigInts },
			);
			for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
			database.exec(`
			PRAGMA recursive_triggers = ON;
			INSERT INTO employees VALUES(1,'Ada');
			CREATE TABLE badges(id INT, employee_id INT REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE);
			INSERT INTO badges VALUES (1,1);
			CREATE TRIGGER apply_event AFTER INSERT ON events BEGIN ${update}; END;
		`);
			if (tempOwner)
				database.exec(`
					CREATE TEMP TABLE events(id INT);
					CREATE TEMP TABLE observations(id INT);
					CREATE TEMP TRIGGER observe_temp AFTER INSERT ON ${tempOwner}.events BEGIN
						INSERT INTO observations VALUES(NEW.id);
					END;
				`);
			const before = catalogue(database);
			const program: SqliteMigrateProgram<typeof guardProgram.definition> = {
				schema: guardProgram,
				steps: [
					{
						kind: 'once',
						phase: 'before-generated-ddl',
						id: 'guarded-write',
						digest: 'v1',
						apply: async (tx) => {
							await tx.insert('events').values({ id: 1 }).execute();
						},
					},
				],
			};
			const operation = migrateSqlite(database, program);
			if (allowed) {
				expect(await operation).toStrictEqual({
					kind: 'applied',
					unmanagedTables: ['badges'],
					applied: [
						'application-step:guarded-write',
						'rebuild_table:employees',
					],
				});
				expect(rows(database, 'events')).toStrictEqual([{ id: 1 }]);
				expect(
					database.prepare('SELECT * FROM temp.observations').all(),
				).toStrictEqual([]);
			} else {
				await expect(operation).rejects.toMatchObject({
					code: 'application-step-failed',
					address: { stepId: 'guarded-write' },
					message: expect.stringContaining(
						tempOwner === 'main'
							? 'a temporary trigger may write outside the checked schema'
							: 'Write the child effects first.',
					),
				});
				expect(catalogue(database)).toStrictEqual(before);
				expect(rows(database, 'events')).toStrictEqual([]);
			}
			const one = readBigInts ? 1n : 1;
			expect(rows(database)).toStrictEqual([{ id: one, name: 'Ada' }]);
			expect(rows(database, 'badges')).toStrictEqual([
				{ id: one, employee_id: one },
			]);
			expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(
				one,
			);
			expect(
				database.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table,
			).toBe(readBigInts ? 0n : 0);
			expect(
				database.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers,
			).toBe(one);
			expect(
				database
					.prepare("SELECT name FROM temp.sqlite_schema WHERE type = 'trigger'")
					.all()
					.map((row) => ({ ...row })),
			).toStrictEqual(tempOwner ? [{ name: 'observe_temp' }] : []);
		},
	);

	it.each(['direct', 'worker'] as const)(
		'guards application deletions during a %s rebuild',
		async (mode) => {
			const { database, target, migrate } = await migrationFixture(
				{ onTestFinished },
				mode,
				{ empty: true },
			);
			const children = {
				id,
				employee_id: ref('employees', { onDelete: 'CASCADE' }),
			} as const;
			const earlier = schema({
				employees: { id: auto, name: 'text' },
				badges: children,
			});
			const definition = schema({
				employees: { id: auto, name: { type: 'text', default: 'New' } },
				badges: children,
			});
			for (const sql of generateDDL(earlier.model)) database.exec(sql);
			database.exec(
				"INSERT INTO employees VALUES(1,'Ada'),(2,'Bo'); INSERT INTO badges VALUES(1,1),(2,2);",
			);
			const original = catalogue(database);
			const program = (
				repair: boolean,
			): SqliteMigrateProgram<typeof definition.definition> => ({
				schema: definition,
				steps: [
					{
						kind: 'once',
						phase: 'before-generated-ddl',
						id: 'retire-employee',
						digest: 'v1',
						apply: async (tx) => {
							if (repair)
								await tx.delete('badges').where(eq('employee_id', 1)).execute();
							await tx.delete('employees').where(eq('id', 1)).execute();
						},
					},
				],
			});
			await expect(migrate(target, program(false))).rejects.toMatchObject({
				code: 'application-step-failed',
				message: expect.stringContaining('Write the child effects first.'),
			});
			expect(catalogue(database)).toStrictEqual(original);
			expect(rows(database)).toStrictEqual([
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Bo' },
			]);
			expect(rows(database, 'badges')).toStrictEqual([
				{ id: 1, employee_id: 1 },
				{ id: 2, employee_id: 2 },
			]);
			expect(await migrate(target, program(true))).toStrictEqual({
				kind: 'applied',
				applied: [
					'application-step:retire-employee',
					'rebuild_table:employees',
				],
				unmanagedTables: [],
			});
			expect(committedRows(database)).toStrictEqual([{ id: 2, name: 'Bo' }]);
			expect(rows(database, 'badges')).toStrictEqual([
				{ id: 2, employee_id: 2 },
			]);
			expect(receipts(database)).toStrictEqual([
				{ id: 'retire-employee', digest: 'v1' },
			]);
		},
	);

	it('refuses an owned rebuild after raw SQL disables foreign keys', async (test) => {
		const { database, target, migrate, adapter } = await migrationFixture(
			test,
			'worker',
		);
		const original = catalogue(database);
		const definition = schema({
			employees: { id, name: { type: 'text', default: 'New' } },
		});
		const orm = createOrm({ schema: initialSchema, adapter: adapter() });
		await orm.sql('PRAGMA foreign_keys=OFF').execute();
		await expect(
			migrate(target, initial, { mode: 'check' }),
		).rejects.toMatchObject({
			code: 'unsafe-connection',
			message: 'Run SQLite migrations with foreign keys enabled.',
		});
		let entered = false;
		const program: SqliteMigrateProgram<typeof definition.definition> = {
			schema: definition,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'check-foreign-keys',
					digest: 'first',
					apply: () => {
						entered = true;
					},
				},
			],
		};
		await expect(migrate(target, program)).rejects.toMatchObject({
			code: 'unsafe-connection',
			message: 'Run SQLite migrations with foreign keys enabled.',
		});
		expect(entered).toBe(false);
		expect(catalogue(database)).toStrictEqual(original);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
		await orm.sql('PRAGMA foreign_keys=ON').execute();
		expect(await migrate(target, program)).toStrictEqual({
			kind: 'applied',
			applied: [
				'rebuild_table:employees',
				'application-step:check-foreign-keys',
			],
			unmanagedTables: [],
		});
		expect(entered).toBe(true);
	});

	it('reports the confirmed rebuild commit when the worker dies while restoring settings', async (test) => {
		const built = await import('@dbsp/adapter-sqlite');
		let owned: OwnedSqliteAdapter | undefined;
		const database = fixture(test, {
			file: true,
			beforeClose: () => owned?.close().catch(() => undefined),
		});
		const path = database.location();
		if (!path) throw new Error('Expected a SQLite file.');
		owned = built.createSqliteAdapter(path);
		const send = Worker.prototype.postMessage;
		const transport = vi
			.spyOn(Worker.prototype, 'postMessage')
			.mockImplementation(function (this: Worker, message, ...args) {
				if (
					message.command === 'setFlag' &&
					message.args[0] === 'foreign_keys' &&
					message.args[1] === 1
				) {
					void this.terminate();
					return;
				}
				return send.call(this, message, ...args);
			});
		try {
			const replacement = schema({
				employees: { id, name: { type: 'text', default: 'New' } },
			});
			await expect(
				built.migrateSqlite(owned, { schema: replacement }),
			).rejects.toMatchObject({
				code: 'migration-committed-cleanup-failed',
				message: expect.stringContaining(
					'SQLite migration committed and connection settings could not be restored.',
				),
				cause: {
					errors: [
						expect.objectContaining({
							message: expect.stringContaining('SQLite worker failed:'),
						}),
					],
				},
			});
			database.exec('INSERT INTO employees (id) VALUES (2)');
			expect(rows(database)).toStrictEqual([
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'New' },
			]);
		} finally {
			transport.mockRestore();
		}
	});

	it.each([false, true] as const)(
		'uses the parent collation after explicit composite child repair = %s',
		async (repair) => {
			const database = fixture({ onTestFinished }, { empty: true });
			for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
			database.exec(`
			PRAGMA recursive_triggers = ON;
			INSERT INTO employees VALUES(1,'Ada');
			CREATE TABLE projects(code TEXT COLLATE NOCASE, zone INT, PRIMARY KEY (code, zone));
			CREATE TABLE tickets(id INT, code TEXT, zone INT, FOREIGN KEY(code, zone) REFERENCES projects(code, zone) ON DELETE SET NULL);
			INSERT INTO projects VALUES('Alpha',1),('Alpha',2);
			INSERT INTO tickets VALUES(1,'alpha',1),(2,'ALPHA',2);
			CREATE TRIGGER on_event AFTER INSERT ON events BEGIN
				${repair ? 'UPDATE tickets SET code=NULL, zone=NULL WHERE id=1;' : ''}
				DELETE FROM projects WHERE code='Alpha' AND zone=1;
			END;
		`);
			const program: SqliteMigrateProgram<typeof guardProgram.definition> = {
				schema: guardProgram,
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'retire-project',
						digest: 'v1',
						apply: async (tx) => {
							await tx.insert('events').values({ id: 1 }).execute();
						},
					},
				],
			};
			const migration = migrateSqlite(database, program);
			if (repair) {
				expect(await migration).toStrictEqual({
					kind: 'applied',
					applied: [
						'rebuild_table:employees',
						'application-step:retire-project',
					],
					unmanagedTables: ['projects', 'tickets'],
				});
				expect(rows(database, 'tickets')).toStrictEqual([
					{ id: 1, code: null, zone: null },
					{ id: 2, code: 'ALPHA', zone: 2 },
				]);
			} else {
				await expect(migration).rejects.toMatchObject({
					code: 'application-step-failed',
					message: expect.stringContaining('Write the child effects first.'),
				});
				expect(rows(database, 'tickets')).toStrictEqual([
					{ id: 1, code: 'alpha', zone: 1 },
					{ id: 2, code: 'ALPHA', zone: 2 },
				]);
			}
			expect(
				database.prepare('PRAGMA main.foreign_key_check').all(),
			).toStrictEqual([]);
		},
	);

	it.each([false, true] as const)(
		'distinguishes a surviving child of a self reference = %s',
		async (child) => {
			const database = fixture({ onTestFinished }, { empty: true });
			for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
			database.exec(`
			PRAGMA recursive_triggers = ON;
			INSERT INTO employees VALUES(1,'Ada');
			CREATE TABLE hierarchy(id INTEGER PRIMARY KEY, parent INT REFERENCES hierarchy(id) ON DELETE RESTRICT);
			INSERT INTO hierarchy VALUES(1,1);
			${child ? 'INSERT INTO hierarchy VALUES(2,1);' : ''}
			CREATE TRIGGER on_event AFTER INSERT ON events BEGIN DELETE FROM hierarchy WHERE id=1; END;
		`);
			const program: SqliteMigrateProgram<typeof guardProgram.definition> = {
				schema: guardProgram,
				steps: [
					{
						kind: 'once',
						phase: 'before-generated-ddl',
						id: 'retire-parent',
						digest: 'v1',
						apply: async (tx) => {
							await tx.insert('events').values({ id: 1 }).execute();
						},
					},
				],
			};
			const migration = migrateSqlite(database, program);
			if (child) {
				await expect(migration).rejects.toMatchObject({
					code: 'application-step-failed',
					message: expect.stringContaining('Write the child effects first.'),
				});
				expect(rows(database, 'hierarchy')).toStrictEqual([
					{ id: 1, parent: 1 },
					{ id: 2, parent: 1 },
				]);
			} else {
				expect(await migration).toStrictEqual({
					kind: 'applied',
					applied: [
						'application-step:retire-parent',
						'rebuild_table:employees',
					],
					unmanagedTables: ['hierarchy'],
				});
				expect(rows(database, 'hierarchy')).toStrictEqual([]);
			}
		},
	);

	it('checks deferred child writes before committing the replacement and receipt', async (test) => {
		const database = fixture(test, { empty: true });
		for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
		database.exec(`
			INSERT INTO employees VALUES(1,'Ada');
			CREATE TABLE badges(id INT, employee_id INT REFERENCES employees(id));
			CREATE TRIGGER bad_event AFTER INSERT ON events BEGIN INSERT INTO badges VALUES(2,99); END;
		`);
		const before = catalogue(database);
		let statementFinished = false;
		const program: SqliteMigrateProgram<typeof guardProgram.definition> = {
			schema: guardProgram,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'orphan-badge',
					digest: 'v1',
					apply: async (tx) => {
						await tx.insert('events').values({ id: 1 }).execute();
						statementFinished = true;
					},
				},
			],
		};
		await expect(migrateSqlite(database, program)).rejects.toMatchObject({
			code: 'migration-failed',
			address: {
				table: 'badges',
				object: 'foreign key 0 referencing "employees"',
			},
			message: expect.stringContaining(
				'Write the child effects explicitly before commit.',
			),
		});
		expect(statementFinished).toBe(true);
		expect(catalogue(database)).toStrictEqual(before);
		expect(rows(database, 'badges')).toStrictEqual([]);
		expect(rows(database, 'events')).toStrictEqual([]);
	});

	it.each([
		['TEXT', true, 'different SQLite affinities'],
		['INT', false, 'enabling recursion could change this application trigger'],
	] as const)(
		'refuses an unsafe guard for child type %s and recursion %s',
		async (type, recursive, reason) => {
			const database = fixture({ onTestFinished }, { empty: true });
			for (const sql of generateDDL(oldGuard.model)) database.exec(sql);
			database.exec(`
			PRAGMA recursive_triggers = ${recursive ? 'ON' : 'OFF'};
			INSERT INTO employees VALUES(1,'Ada');
			CREATE TABLE badges(id INT, employee_id ${type} REFERENCES employees(id) ON DELETE SET NULL);
			INSERT INTO badges VALUES(1,1);
			CREATE TRIGGER on_event AFTER INSERT ON events BEGIN DELETE FROM employees WHERE id=1; END;
		`);
			let invoked = false;
			const before = catalogue(database);
			await expect(
				migrateSqlite(database, {
					schema: guardProgram,
					steps: [
						{
							kind: 'once',
							phase: 'before-generated-ddl',
							id: 'bad-guard',
							digest: 'v1',
							apply: async (tx) => {
								invoked = true;
								await tx.insert('events').values({ id: 1 }).execute();
							},
						},
					],
				}),
			).rejects.toMatchObject({
				code: 'application-step-failed',
				message: expect.stringContaining(reason),
			});
			expect(invoked).toBe(false);
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database, 'events')).toStrictEqual([]);
		},
	);

	it.each([
		[
			'create replacement',
			constants.SQLITE_CREATE_TABLE,
			'__dbsp_rebuild_1',
			false,
		],
		[
			'copy and verify rows',
			constants.SQLITE_INSERT,
			'__dbsp_rebuild_1',
			false,
		],
		['drop original', constants.SQLITE_DROP_TABLE, 'employees', false],
		['rename replacement', constants.SQLITE_ALTER_TABLE, 'main', false],
		['restore index "by_name"', constants.SQLITE_CREATE_INDEX, 'by_name', true],
		[
			'restore trigger "remember"',
			constants.SQLITE_CREATE_TRIGGER,
			'remember',
			true,
		],
		['restore sequence', constants.SQLITE_DELETE, 'sqlite_sequence', true],
		['verify retained view', constants.SQLITE_READ, 'roster', true],
		['foreign_key_check', constants.SQLITE_PRAGMA, 'foreign_key_check', true],
		[
			'foreign_key_check without result columns',
			constants.SQLITE_PRAGMA,
			'foreign_key_check',
			true,
		],
	] as const)(
		'rolls back the replacement when SQLite denies %s',
		async (step, code, name, afterRename) => {
			const database = fixture({ onTestFinished }, { file: true, empty: true });
			const options = {
				employees: { indexes: [{ name: 'by_name', columns: ['name'] }] },
			};
			const source = schema({ employees: { id: auto, name: 'text' } }, options);
			for (const sql of generateDDL(source.model)) database.exec(sql);
			database.exec(`
			PRAGMA legacy_alter_table = ON;
			INSERT INTO employees VALUES (1,'Ada');
			CREATE TRIGGER remember AFTER INSERT ON employees BEGIN SELECT NEW.id; END;
				CREATE VIEW roster AS SELECT id, name FROM employees;
		`);
			const before = catalogue(database);
			const target = {
				schema: schema(
					{ employees: { id: auto, name: { type: 'text', default: 'New' } } },
					options,
				),
			};
			let denied = 0;
			let renaming = false;
			database.setAuthorizer((action, object) => {
				if (action === constants.SQLITE_ALTER_TABLE) renaming = true;
				if (action !== code || object !== name || (afterRename && !renaming))
					return constants.SQLITE_OK;
				denied++;
				return step === 'foreign_key_check without result columns'
					? constants.SQLITE_IGNORE
					: constants.SQLITE_DENY;
			});
			try {
				await expect(migrateSqlite(database, target)).rejects.toMatchObject({
					code:
						step === 'verify retained view'
							? 'unsupported-dependency'
							: 'migration-failed',
				});
			} finally {
				database.setAuthorizer(null);
			}
			expect(denied).toBeGreaterThan(0);
			expect(catalogue(database)).toStrictEqual(before);
			expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
			expect(
				database
					.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?')
					.get('employees')?.seq,
			).toBe(1);
			expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(
				1,
			);
			expect(
				database.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table,
			).toBe(1);
		},
	);

	it('queues an independent borrower while a replacement has foreign keys suspended', async (test) => {
		const database = fixture(test);
		const target = schema({
			employees: { id, name: { type: 'text', default: 'New' } },
		});
		let enter = () => {};
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const migrating = migrateSqlite(database, {
			schema: target,
			steps: [
				{
					kind: 'once',
					phase: 'after-generated-ddl',
					id: 'hold-replacement',
					digest: 'v1',
					apply: async () => {
						enter();
						await held;
						await expect(
							migrateSqlite(database, { schema: target }, { mode: 'check' }),
						).rejects.toThrow(
							'Use the SQLite transaction callback’s tx for this connection.',
						);
					},
				},
			],
		});
		let observed = false;
		let settingReads = 0;
		const pending: Promise<unknown>[] = [migrating];
		let completed = Promise.allSettled(pending);
		try {
			await Promise.race([entered, migrating]);
			database.setAuthorizer((action, name, value) => {
				if (
					action === constants.SQLITE_PRAGMA &&
					name === 'foreign_keys' &&
					value === null
				)
					settingReads++;
				return constants.SQLITE_OK;
			});
			expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(
				0,
			);
			expect(settingReads).toBe(1);
			pending.push(
				migrateSqlite(database, { schema: target }, { mode: 'check' }).finally(
					() => {
						observed = true;
					},
				),
			);
			completed = Promise.allSettled(pending);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(observed).toBe(false);
			expect(settingReads).toBe(1);
		} finally {
			release();
			try {
				await completed;
			} finally {
				database.setAuthorizer(null);
			}
		}
		expect(await Promise.all(pending)).toStrictEqual([
			{
				kind: 'applied',
				applied: [
					'rebuild_table:employees',
					'application-step:hold-replacement',
				],
				unmanagedTables: [],
			},
			{ kind: 'no-drift', unmanagedTables: [] },
		]);
		expect(rows(database)).toStrictEqual([{ id: 1, name: 'Ada' }]);
	});

	it('rereads under the writer when another connection changes the table between modes', async (test) => {
		const database = fixture(test, { file: true });
		const file = database
			.prepare('PRAGMA database_list')
			.all()
			.find(({ name }) => name === 'main')?.file;
		if (typeof file !== 'string') throw new Error('Expected the SQLite file.');
		const writer = openSqliteDatabase(file);
		test.onTestFinished(() => writer.close());
		const target = schema({
			employees: { id, name: { type: 'text', default: 'New' } },
		});
		const events: string[] = [];
		let mode = 'native';
		database.exec('PRAGMA defer_foreign_keys = ON');
		database.setAuthorizer((action, name, value) => {
			if (
				action === constants.SQLITE_PRAGMA &&
				name === 'foreign_keys' &&
				value === '0'
			) {
				mode = 'replacement';
				events.push('other writer');
				writer.exec(
					'BEGIN IMMEDIATE; ALTER TABLE employees RENAME TO previous_employees;',
				);
				for (const sql of generateDDL(target.model)) writer.exec(sql);
				writer.exec(
					'INSERT INTO employees SELECT * FROM previous_employees; DROP TABLE previous_employees; COMMIT;',
				);
			}
			if (
				action === constants.SQLITE_PRAGMA &&
				name === 'foreign_keys' &&
				value === '1'
			)
				mode = 'native';
			return constants.SQLITE_OK;
		});
		try {
			expect(
				await migrateSqlite(database, {
					schema: target,
					steps: [
						{
							kind: 'assert',
							phase: 'before-generated-ddl',
							id: 'inspect-current',
							digest: 'v1',
							inspect: async (tx) => {
								events.push(`inspect ${mode}`);
								expect(await tx.select('employees').all()).toStrictEqual([
									{ id: 1, name: 'Ada' },
								]);
								return 'healthy' as const;
							},
							apply: () => {
								throw new Error('The healthy step must never run.');
							},
						},
					],
				}),
			).toStrictEqual({ kind: 'no-drift', applied: [], unmanagedTables: [] });
		} finally {
			database.setAuthorizer(null);
		}
		expect(events).toStrictEqual(['other writer', 'inspect native']);
		expect(
			database.prepare('PRAGMA defer_foreign_keys').get()?.defer_foreign_keys,
		).toBe(0);
		expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
		expect(
			database.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table,
		).toBe(0);
	});

	it('reports a committed replacement when restoring the connection fails', async (test) => {
		const database = fixture(test);
		const target = {
			schema: schema({
				employees: { id, name: { type: 'text', default: 'New' } },
			}),
		};
		let denied = false;
		database.setAuthorizer((action, name, value) => {
			if (
				action !== constants.SQLITE_PRAGMA ||
				name !== 'foreign_keys' ||
				value !== '1'
			)
				return constants.SQLITE_OK;
			denied = true;
			return constants.SQLITE_DENY;
		});
		try {
			await expect(migrateSqlite(database, target)).rejects.toMatchObject({
				code: 'migration-committed-cleanup-failed',
				message: expect.stringContaining('migration committed'),
			});
		} finally {
			database.setAuthorizer(null);
		}
		expect(denied).toBe(true);
		expect(database.isTransaction).toBe(false);
		const later = {
			schema: schema({
				employees: { id, name: { type: 'text', default: 'Later' } },
			}),
		};
		for (const mode of ['check', 'apply'] as const) {
			await expect(
				migrateSqlite(database, later, { mode }),
			).rejects.toMatchObject({
				code: 'migration-failed',
				message:
					'SQLite migration failed: SQLite transaction cleanup failed. Close this connection and create a new DatabaseSync and adapter.',
			});
		}
		database.exec('INSERT INTO employees(id) VALUES (2)');
		expect(rows(database)).toStrictEqual([
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'New' },
		]);
	});
});
