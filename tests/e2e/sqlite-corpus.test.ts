import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	and,
	createOrm,
	eq,
	gt,
	isNull,
	like,
	not,
	or,
	param,
	ref,
	schema,
} from '@dbsp/core';
import type { Adapter } from '@dbsp/types';
import { afterAll, expect, it, onTestFinished, vi } from 'vitest';
import {
	createSqliteAdapter,
	openSqliteDatabase,
} from '../../packages/adapter-sqlite/src/index.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

afterAll(closeTestDb);

const frontier = schema({
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text', default: 'New' },
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'string', dbType: 'varchar(3)' },
		salary: 'integer',
		active: 'boolean',
		hiredAt: 'timestamp',
		meta: { type: 'jsonb', nullable: true },
		departmentId: ref('departments', {
			as: 'department',
			inverse: 'employees',
		}),
		managerId: ref('employees', {
			roles: { parent: 'manager', children: 'reports' },
			nullable: true,
		}),
	},
	tasks: {
		id: { type: 'integer', primaryKey: true },
		title: 'text',
		employeeId: ref('employees', { as: 'employee', inverse: 'tasks' }),
	},
});

function frontierOrm(adapter: Adapter) {
	return createOrm({ schema: frontier, adapter });
}

function portableReads(db: ReturnType<typeof frontierOrm>) {
	const read = () => db.select('employees');
	return {
		'select *': read().orderBy('id'),
		columns: read().columns(['id', 'name']).orderBy('id'),
		'where eq': read().where(eq('name', 'Ann')),
		'where boolean': read().where(eq('active', true)).orderBy('id'),
		'and/or/not': read()
			.where(and(gt('salary', 5), or(eq('name', 'Ann'), not(eq('id', 2)))))
			.orderBy('id'),
		isNull: read().where(isNull('managerId')),
		'order/limit/offset': read().orderBy('name', 'desc').limit(2).offset(1),
		distinct: read()
			.columns(['departmentId'])
			.distinct()
			.orderBy('departmentId'),
		'orderBy nulls': read()
			.orderBy('managerId', 'asc', { nulls: 'last' })
			.orderBy('id'),
	};
}

const ann = {
	id: 1,
	name: 'Ann',
	salary: 10,
	active: true,
	hiredAt: new Date('2026-01-01T00:00:00.000Z'),
	meta: { a: 1 },
	departmentId: 1,
	managerId: null,
};
const bob = {
	id: 2,
	name: 'Bob',
	salary: 20,
	active: false,
	hiredAt: new Date('2026-01-02T00:00:00.000Z'),
	meta: null,
	departmentId: 1,
	managerId: 1,
};
const cid = {
	id: 3,
	name: 'Cid',
	salary: 30,
	active: true,
	hiredAt: new Date('2026-01-03T00:00:00.000Z'),
	meta: null,
	departmentId: 2,
	managerId: 1,
};

const baseline = {
	'select *': {
		fields: 'employees.*',
		tail: ' ORDER BY employees.id ASC',
		parameters: [],
		rows: [ann, bob, cid],
	},
	columns: {
		fields: 'employees.id, employees.name',
		tail: ' ORDER BY employees.id ASC',
		parameters: [],
		rows: [
			{ id: 1, name: 'Ann' },
			{ id: 2, name: 'Bob' },
			{ id: 3, name: 'Cid' },
		],
	},
	'where eq': {
		fields: 'employees.*',
		tail: ' WHERE employees.name = $1',
		parameters: ['Ann'],
		rows: [ann],
	},
	'where boolean': {
		fields: 'employees.*',
		tail: ' WHERE employees.active = $1 ORDER BY employees.id ASC',
		parameters: [true],
		sqliteParameters: [1n],
		rows: [ann, cid],
	},
	'and/or/not': {
		fields: 'employees.*',
		tail: ' WHERE employees.salary > $1 AND (employees.name = $2 OR NOT (employees.id = $3)) ORDER BY employees.id ASC',
		parameters: [5, 'Ann', 2],
		sqliteParameters: [5n, 'Ann', 2n],
		rows: [ann, cid],
	},
	isNull: {
		fields: 'employees.*',
		tail: ' WHERE employees."managerId" IS NULL',
		parameters: [],
		rows: [ann],
	},
	'order/limit/offset': {
		fields: 'employees.*',
		tail: ' ORDER BY employees.name DESC LIMIT 2 OFFSET 1',
		parameters: [],
		rows: [bob, ann],
	},
	distinct: {
		fields: 'DISTINCT employees."departmentId"',
		tail: ' ORDER BY employees."departmentId" ASC',
		parameters: [],
		rows: [{ departmentId: 1 }, { departmentId: 2 }],
	},
	'orderBy nulls': {
		fields: 'employees.*',
		tail: ' ORDER BY employees."managerId" ASC NULLS LAST, employees.id ASC',
		parameters: [],
		rows: [bob, cid, ann],
	},
} satisfies Record<
	keyof ReturnType<typeof portableReads>,
	{
		fields: string;
		tail: string;
		parameters: readonly unknown[];
		sqliteParameters?: readonly unknown[];
		rows: readonly unknown[];
	}
>;

it('runs the portable frontier reads and a single insert through both public ORM adapters', async () => {
	const sqlite = openSqliteDatabase();
	onTestFinished(() => sqlite.close());
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE departments (id integer PRIMARY KEY, name text NOT NULL DEFAULT 'New');
			CREATE TEMP TABLE employees (
				id integer PRIMARY KEY, name varchar(3) COLLATE "C", salary integer, active boolean,
				"hiredAt" timestamptz, meta jsonb, "departmentId" integer REFERENCES departments(id),
				"managerId" integer REFERENCES employees(id)
			);
			CREATE TEMP TABLE tasks (id integer PRIMARY KEY, title text, "employeeId" integer REFERENCES employees(id));
			INSERT INTO departments VALUES (1,'Sales'),(2,'Ops');
			INSERT INTO employees VALUES
				(1,'Ann',10,true,'2026-01-01T00:00:00Z','{"a":1}',1,null),
				(2,'Bob',20,false,'2026-01-02T00:00:00Z',null,1,1),
				(3,'Cid',30,true,'2026-01-03T00:00:00Z',null,2,1);
			INSERT INTO tasks VALUES (1,'t1',1),(2,'t2',1),(3,'t3',2);
		`);
		sqlite.exec(`
			CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'New');
			CREATE TABLE employees (
				id INTEGER PRIMARY KEY, name TEXT, salary INTEGER, active boolean_integer,
				"hiredAt" timestamptz_text, meta jsonb_text, "departmentId" INTEGER REFERENCES departments(id),
				"managerId" INTEGER REFERENCES employees(id)
			);
			CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, "employeeId" INTEGER REFERENCES employees(id));
			INSERT INTO departments VALUES (1,'Sales'),(2,'Ops');
			INSERT INTO employees VALUES
				(1,'Ann',10,1,'2026-01-01T00:00:00.000000Z','{"a":1}',1,null),
				(2,'Bob',20,0,'2026-01-02T00:00:00.000000Z',null,1,1),
				(3,'Cid',30,1,'2026-01-03T00:00:00.000000Z',null,2,1);
			INSERT INTO tasks VALUES (1,'t1',1),(2,'t2',1),(3,'t3',2);
			CREATE TEMP TABLE employees (id INTEGER);
			INSERT INTO temp.employees VALUES (999);
		`);
		const pg = frontierOrm(
			createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' }),
		);
		const lite = frontierOrm(createSqliteAdapter(sqlite));
		const pgReads = portableReads(pg);
		const liteReads = portableReads(lite);
		for (const name of Object.keys(baseline) as (keyof typeof baseline)[]) {
			const { fields, tail, parameters, rows } = baseline[name];
			const pgQuery = pgReads[name];
			const liteQuery = liteReads[name];
			expect(pgQuery.dump().sql, name).toBe(
				`SELECT ${fields} FROM pg_temp.employees${tail}`,
			);
			expect(liteQuery.dump().sql, name).toBe(
				`SELECT ${fields} FROM main.employees${tail}`,
			);
			expect(pgQuery.dump().params, name).toStrictEqual(parameters);
			expect(liteQuery.dump().params, name).toStrictEqual(
				'sqliteParameters' in baseline[name]
					? baseline[name].sqliteParameters
					: parameters,
			);
			const pgRows = await pgQuery.all();
			expect(pgRows, name).toStrictEqual(rows);
			expect(await liteQuery.all(), name).toStrictEqual(pgRows);
		}
		for (const [db, qualifier, id] of [
			[pg, 'pg_temp', 9],
			[lite, 'main', 9n],
		] as const) {
			const insert = db.insert('departments').values({ id: param(9) });
			expect(insert.dump().sql).toBe(
				`INSERT INTO ${qualifier}.departments (id) VALUES ($1)`,
			);
			expect(insert.dump().params).toStrictEqual([id]);
			await insert.execute();
			expect(
				await db.select('departments').where(eq('id', 9)).all(),
			).toStrictEqual([{ id: 9, name: 'New' }]);
			expect(
				await db.select('employees').where(eq('name', 'Ann ')).all(),
			).toStrictEqual([]);
			const projection = await db
				.select('employees')
				.where(eq('id', 2))
				.columns([db.tables.employees.name.as('employee')])
				.all();
			expect(projection).toStrictEqual([{ employee: 'Bob' }]);
			const byAlias = db
				.select('employees')
				.columns([db.tables.employees.name.as('display')])
				.orderBy('display', 'desc');
			expect(byAlias.dump().sql).toBe(
				`SELECT employees.name AS display FROM ${qualifier}.employees ORDER BY display DESC`,
			);
			expect(byAlias.dump().params).toStrictEqual([]);
			expect(await byAlias.all()).toStrictEqual([
				{ display: 'Cid' },
				{ display: 'Bob' },
				{ display: 'Ann' },
			]);
		}
		expect(
			lite.select('employees').where(eq('name', 'Ann ')).dump().params,
		).toStrictEqual(['Ann ']);
		const filtered = createOrm({
			schema: schema(frontier.definition, undefined, {
				defaultFilters: { employees: like('name', 'a%') },
			}),
			adapter: createSqliteAdapter(sqlite),
		});
		const prepare = vi.spyOn(sqlite, 'prepare');
		const refusals = [
			[
				'LIKE',
				2222,
				() => lite.select('employees').where(like('name', 'a%')).all(),
			],
			[
				'Implicit NULL order',
				2222,
				() => lite.select('employees').orderBy('managerId').all(),
			],
			['Default LIKE', 2222, () => filtered.select('employees').all()],
			[
				'Default LIKE combined with a filter',
				2222,
				() => filtered.select('employees').where(eq('id', 1)).all(),
			],
			['NQL', 2223, () => lite.nql` employees | select id `.all()],
		] as const;
		for (const [label, issue, run] of refusals) {
			await expect(run(), label).rejects.toMatchObject({ issue });
		}
		expect(prepare).not.toHaveBeenCalled();
		prepare.mockRestore();
		const postgresVersion = (await client.query('SHOW server_version')).rows[0]
			?.server_version;
		const sqliteVersion = sqlite
			.prepare('SELECT sqlite_version() AS version')
			.get()?.version;
		process.stdout.write(
			`SQLite corpus at Node ${process.versions.node}: ${Object.keys(baseline).length} baseline reads and 1 insert. PostgreSQL ${postgresVersion}, SQLite ${sqliteVersion}.\n`,
		);
	} finally {
		client.release(true);
	}
});

it('preserves declared values and microsecond comparisons through typed writes and reads', async () => {
	const definition = schema({
		measurements: { reading: { type: 'number', dbType: 'double precision' } },
		payments: {
			id: { type: 'integer', primaryKey: true },
			active: 'boolean',
			day: 'date',
			civil: { type: 'timestamp', dbType: 'timestamp' },
			instant: 'timestamp',
			clock: 'time',
			lowest: 'bigint',
			highest: { type: 'bigint', js: 'string' },
			amount: { type: 'decimal', dbType: 'numeric(24,4)', nullable: true },
			bytes: { type: 'string', dbType: 'bytea' },
			uuid: 'uuid',
			tags: { type: 'text', dbType: 'text[]' },
			counts: { type: 'bigint', dbType: 'int8[]' },
			doc: 'jsonb',
			raw: { type: 'json', dbType: 'json' },
			remark: { type: 'text', nullable: true },
		},
	});
	const sqlite = openSqliteDatabase();
	onTestFinished(() => sqlite.close());
	const client = await (await getTestPool()).connect();
	try {
		vi.stubEnv('TZ', 'America/New_York');
		await client.query(`
			SET TIME ZONE 'UTC';
			CREATE TEMP TABLE measurements (reading double precision);
			CREATE TEMP TABLE payments (
				id integer PRIMARY KEY, active boolean, day date, civil timestamp, instant timestamptz,
				clock time, lowest bigint, highest bigint, amount numeric(24,4), bytes bytea, uuid uuid,
				tags text[], counts bigint[], doc jsonb, raw json, remark text
			);
		`);
		sqlite.exec(`
			CREATE TABLE measurements (reading REAL);
			CREATE TABLE payments (
				id INTEGER PRIMARY KEY, active boolean_integer, day date_text, civil timestamp_text,
				instant timestamptz_text, clock time_text, lowest BIGINT, highest BIGINT, amount decimal_text(24,4),
				bytes BLOB, uuid uuid_text, tags list_text_text, counts list_text_i8, doc jsonb_text, raw json_text, remark TEXT
			)
		`);
		const pg = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				schemaName: 'pg_temp',
			}),
		});
		const lite = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(sqlite),
		});
		const insertZero = lite.insert('measurements').values({ reading: -0 });
		expect(insertZero.dump().sql).toBe(
			'INSERT INTO main.measurements (reading) VALUES ($1)',
		);
		expect(insertZero.dump().params).toStrictEqual([0]);
		await insertZero.execute();
		await pg.insert('measurements').values({ reading: -0 }).execute();
		for (const db of [pg, lite]) {
			expect(await db.select('measurements').all()).toStrictEqual([
				{ reading: 0 },
			]);
		}
		const values = {
			id: 1,
			active: false,
			day: new Date('2026-03-08T02:00:00.000Z'),
			civil: param('2026-03-08T02:30:00.123456-07:00'),
			instant: param('2026-03-08T02:30:00.123456-07:00'),
			clock: '24:00',
			lowest: -9223372036854775808n,
			highest: 9223372036854775807n,
			amount: '12345678901234567890.12',
			bytes: Uint8Array.of(87, 0, 255, 42).subarray(1, 3),
			uuid: 'A0A0A0A0-0000-0000-0000-000000000001',
			tags: ['01', '', null, '{braces}', 'a,b'],
			counts: [-9223372036854775808n, null, 9223372036854775807n],
			doc: '[-0,-1e-500]',
			raw: '[-0]',
			remark: null,
		};
		const row = {
			id: 1,
			active: false,
			day: new Date('2026-03-07T05:00:00.000Z'),
			civil: new Date('2026-03-08T07:30:00.123Z'),
			instant: new Date('2026-03-08T09:30:00.123Z'),
			clock: '24:00:00',
			lowest: -9223372036854775808n,
			highest: '9223372036854775807',
			amount: '12345678901234567890.1200',
			bytes: Buffer.of(0, 255),
			uuid: 'a0a0a0a0-0000-0000-0000-000000000001',
			tags: ['01', '', null, '{braces}', 'a,b'],
			counts: [-9223372036854775808n, null, 9223372036854775807n],
			doc: [0, -0],
			raw: [-0],
			remark: null,
		};
		const sqliteInsert = lite.insert('payments').values(values);
		expect(sqliteInsert.dump().sql).toBe(
			'INSERT INTO main.payments (id, active, day, civil, instant, clock, lowest, highest, amount, bytes, uuid, tags, counts, doc, raw, remark) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL)',
		);
		expect(sqliteInsert.dump().params).toStrictEqual([
			1n,
			0n,
			'2026-03-07',
			'2026-03-08T02:30:00.123456',
			'2026-03-08T09:30:00.123456Z',
			'24:00:00.000000',
			-9223372036854775808n,
			9223372036854775807n,
			'12345678901234567890.1200',
			Uint8Array.of(0, 255),
			'a0a0a0a0-0000-0000-0000-000000000001',
			'["01","",null,"{braces}","a,b"]',
			'["-9223372036854775808",null,"9223372036854775807"]',
			'[-0,-1e-500]',
			'[-0]',
		]);
		await sqliteInsert.execute();
		await pg.insert('payments').values(values).execute();
		for (const db of [pg, lite]) {
			expect(
				await db
					.select('payments')
					.where(gt('instant', param('2026-03-08T09:30:00.123455Z')))
					.all(),
			).toStrictEqual([row]);
			expect(
				await db
					.select('payments')
					.where(eq('day', values.day))
					.where(eq('uuid', values.uuid))
					.all(),
			).toStrictEqual([row]);
			expect(
				await db
					.select('payments')
					.where(eq('instant', param('2026-03-08T09:30:00.123455Z')))
					.all(),
			).toStrictEqual([]);
			const { lowest, highest } = db.tables.payments;
			expect(
				await db
					.select('payments')
					.columns([lowest.as('floor'), highest.as('ceiling')])
					.all(),
			).toStrictEqual([
				{ floor: -9223372036854775808n, ceiling: '9223372036854775807' },
			]);
		}
		expect(
			sqlite
				.prepare('SELECT day, civil, instant, clock FROM main.payments')
				.all(),
		).toEqual([
			{
				day: '2026-03-07',
				civil: '2026-03-08T02:30:00.123456',
				instant: '2026-03-08T09:30:00.123456Z',
				clock: '24:00:00.000000',
			},
		]);
		for (const [db, qualifier] of [
			[pg, 'pg_temp'],
			[lite, 'main'],
		] as const) {
			await db
				.insert('payments')
				.values({ ...values, id: 2, amount: null })
				.execute();
			const missingAmount = db
				.select('payments')
				.columns(['id'])
				.where(eq('amount', null))
				.orderBy('id');
			expect(missingAmount.dump().sql).toBe(
				`SELECT payments.id FROM ${qualifier}.payments WHERE payments.amount IS NULL ORDER BY payments.id ASC`,
			);
			expect(missingAmount.dump().params).toStrictEqual([]);
			expect(await missingAmount.all()).toStrictEqual([{ id: 2 }]);
		}
		await expect(
			lite
				.select('payments')
				.columns(['id'])
				.where(eq('amount', param(null)))
				.all(),
		).rejects.toMatchObject({ issue: 2222 });
		await expect(
			lite.select('payments').columns(['id']).orderBy('amount').all(),
		).rejects.toMatchObject({ issue: 2222 });
	} finally {
		vi.unstubAllEnvs();
		client.release(true);
	}
});
