import { constants, type DatabaseSync } from 'node:sqlite';
import { ModelIRImpl, ref, schema } from '@dbsp/core';
import { recordForeignKeyName } from '@dbsp/core/internal';
import type { ColumnType, ModelIR, OnDeleteAction, TableIR } from '@dbsp/types';
import { describe, expect, it, type TestContext } from 'vitest';
import {
	compareSchemata,
	generateDDL,
	introspect,
	openSqliteDatabase,
	type SqliteSchemaDiff,
} from '../index.js';

function open(test: TestContext): DatabaseSync {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	return database;
}

function provision(database: DatabaseSync, model: ModelIR): void {
	for (const statement of generateDDL(model)) database.exec(statement);
}

function changes(diff: SqliteSchemaDiff): string[] {
	return diff.changes.map(({ kind, table, column }) =>
		column === undefined ? `${kind} ${table}` : `${kind} ${table}.${column}`,
	);
}

interface Fixture {
	name?: string;
	noEmployees?: true;
	pk?: 'id' | 'hours';
	hoursType?: ColumnType;
	hoursDbType?: string;
	hoursDeclaredType?: string;
	hoursRequired?: true;
	hoursDefault?: number;
	hoursDefaultSql?: string;
	codeRequired?: true;
	codeType?: 'string';
	unique?: 'hours' | 'code';
	fk?: OnDeleteAction;
	extra?: 'memo' | 'note';
	active?: '0' | '1';
	json?: true;
	decimal?: true;
	list?: true;
	multiUnique?: true;
	check?: string;
	index?: string;
	indexName?: string;
	cover?: true;
}

function authored(options: Fixture): ModelIR {
	const name = options.name ?? 'employees';
	return schema(
		{
			departments: { id: { type: 'integer', primaryKey: true } },
			...(!options.noEmployees && {
				[name]: {
					id: {
						type: 'integer',
						...(options.pk === 'id' && { primaryKey: true }),
					},
					hours: {
						type: options.hoursType ?? 'integer',
						...(options.hoursDbType !== undefined && {
							dbType: options.hoursDbType,
						}),
						nullable: !options.hoursRequired,
						...(options.pk === 'hours' && { primaryKey: true }),
						...(options.hoursDefault !== undefined && {
							default: options.hoursDefault,
						}),
						...(options.unique === 'hours' && { unique: true }),
					},
					code: {
						type: options.codeType ?? 'text',
						nullable: !options.codeRequired,
						...(options.unique === 'code' && { unique: true }),
					},
					department_id: options.fk
						? ref('departments', {
								as: 'department',
								nullable: true,
								onDelete: options.fk,
							})
						: { type: 'integer', nullable: true },
					...(options.extra && {
						[options.extra]: { type: 'text', nullable: true },
					}),
					...(options.active && {
						active: {
							type: 'boolean',
							nullable: true,
							default: options.active === '1',
						},
					}),
					...(options.json && {
						payload: { type: 'json', dbType: 'json', nullable: true },
					}),
					...(options.decimal && {
						price: { type: 'decimal', dbType: 'numeric(24,4)', nullable: true },
					}),
					...(options.list && {
						tags: { type: 'string', dbType: 'text[]', nullable: true },
					}),
				},
			}),
		},
		{
			...(!options.noEmployees && {
				[name]: {
					primaryKey: options.pk ? { columns: [options.pk] } : false,
					...(options.check !== undefined && {
						checkConstraints: [
							{ name: 'hours_check', expression: options.check },
						],
					}),
					...(options.multiUnique && {
						uniqueConstraints: [
							{ name: 'employees_hours_code', columns: ['hours', 'code'] },
						],
					}),
					indexes: [
						...(options.index
							? [
									{
										name: options.indexName ?? 'employees_hours',
										columns: ['hours'],
										where: options.index,
									},
								]
							: []),
						...(options.cover
							? [
									{
										name: 'employees_department_id',
										columns: ['department_id'],
									},
								]
							: []),
					],
				},
			}),
		},
	).model;
}

function intGuard(name: string): string {
	return `CONSTRAINT "dbsp_${name}_type" CHECK ("${name}" IS NULL OR (typeof("${name}") = 'integer' AND "${name}" BETWEEN -2147483648 AND 2147483647))`;
}

function nativeFixture(database: DatabaseSync, options: Fixture): void {
	database.exec(
		`CREATE TABLE departments (id INT NOT NULL PRIMARY KEY, ${intGuard('id')})`,
	);
	if (options.noEmployees) return;
	const name = options.name ?? 'employees';
	const unique = (column: string) =>
		options.unique === column ? ' UNIQUE' : '';
	const expressions = [
		'id INT NOT NULL',
		`hours ${options.hoursDeclaredType ?? 'INT'}${options.hoursRequired ? ' NOT NULL' : ''}${unique('hours')}${options.hoursDefaultSql !== undefined ? ` DEFAULT ${options.hoursDefaultSql}` : ''}`,
		`code TEXT${options.codeRequired ? ' NOT NULL' : ''}${unique('code')}`,
		`department_id INT${options.fk ? ` REFERENCES departments(id) ON DELETE ${options.fk}` : ''}`,
		intGuard('id'),
		intGuard('hours'),
		intGuard('department_id'),
	];
	if (options.extra) expressions.push(`${options.extra} TEXT`);
	if (options.active)
		expressions.push(
			`active boolean_integer DEFAULT ${options.active}`,
			`CONSTRAINT dbsp_active_type CHECK ("active" IS NULL OR (typeof("active") = 'integer' AND "active" IN (0, 1)))`,
		);
	if (options.json)
		expressions.push(
			'payload json_text',
			`CONSTRAINT dbsp_payload_type CHECK ("payload" IS NULL OR (typeof("payload") = 'text' AND instr("payload", char(0)) = 0 AND json_valid("payload")))`,
		);
	if (options.decimal)
		expressions.push(
			'price decimal_text(24,4)',
			`CONSTRAINT dbsp_price_type CHECK ("price" IS NULL OR (typeof("price") = 'text'))`,
		);
	if (options.list)
		expressions.push(
			'tags list_text_text',
			`CONSTRAINT dbsp_tags_type CHECK ("tags" IS NULL OR (typeof("tags") = 'text' AND instr("tags", char(0)) = 0 AND json_valid("tags") AND json_type("tags") = 'array'))`,
		);
	if (options.pk) expressions.push(`PRIMARY KEY (${options.pk})`);
	if (options.check !== undefined)
		expressions.push(`CONSTRAINT hours_check CHECK (${options.check})`);
	if (options.multiUnique)
		expressions.push('CONSTRAINT outside_name UNIQUE (hours, code)');
	// SQLite requires columns before table constraints.
	const columns = expressions.filter(
		(item) => !/^(?:CONSTRAINT|PRIMARY KEY)/.test(item),
	);
	const constraints = expressions.filter((item) =>
		/^(?:CONSTRAINT|PRIMARY KEY)/.test(item),
	);
	database.exec(
		`CREATE TABLE ${name} (${[...columns, ...constraints].join(', ')})`,
	);
	if (options.index)
		database.exec(
			`CREATE INDEX ${options.indexName ?? 'employees_hours'} ON ${name}(hours) WHERE ${options.index}`,
		);
	if (options.cover)
		database.exec(
			`CREATE INDEX employees_department_id ON ${name}(department_id)`,
		);
}

const cases: readonly (readonly [
	label: string,
	want: Fixture,
	read: Fixture,
	expected: readonly string[],
	refused?: string,
])[] = [
	['same plain schema', {}, {}, []],
	[
		'table addition',
		{ pk: 'id' },
		{ noEmployees: true },
		[
			'create_table employees',
			'add_check_constraint employees',
			'add_check_constraint employees',
			'add_check_constraint employees',
		],
	],
	[
		'table with FK and lookup addition',
		{ pk: 'id', fk: 'CASCADE' },
		{ noEmployees: true },
		[
			'create_table employees',
			'add_foreign_key employees',
			'create_index employees',
			'add_check_constraint employees',
			'add_check_constraint employees',
			'add_check_constraint employees',
		],
	],
	[
		'table removal',
		{ noEmployees: true },
		{ pk: 'id' },
		['drop_table employees'],
	],
	[
		'table rename is add and drop',
		{ name: 'staff' },
		{},
		[
			'create_table staff',
			'add_check_constraint staff',
			'add_check_constraint staff',
			'add_check_constraint staff',
			'drop_table employees',
		],
	],
	['same table spelling by SQLite identity', {}, { name: 'Employees' }, []],
	['column addition', { extra: 'note' }, {}, ['add_column employees.note']],
	['column removal', {}, { extra: 'note' }, ['drop_column employees.note']],
	[
		'column rename is add and drop',
		{ extra: 'note' },
		{ extra: 'memo' },
		['add_column employees.note', 'drop_column employees.memo'],
	],
	[
		'untyped observed column receives a refusal',
		{},
		{ hoursDeclaredType: '' },
		[],
		'hours',
	],
	[
		'integer to bytes',
		{ hoursType: 'string', hoursDbType: 'bytea' },
		{},
		[
			'alter_column_type employees.hours',
			'drop_check_constraint employees',
			'add_check_constraint employees',
		],
	],
	[
		'TEXT and varchar bounds differ',
		{ codeType: 'string' },
		{},
		['alter_column_type employees.code', 'add_check_constraint employees'],
	],
	[
		'default addition',
		{ hoursDefault: 1 },
		{},
		['alter_column_default employees.hours'],
	],
	[
		'default removal',
		{},
		{ hoursDefaultSql: '1' },
		['alter_column_default employees.hours'],
	],
	[
		'default change',
		{ hoursDefault: 0 },
		{ hoursDefaultSql: '1' },
		['alter_column_default employees.hours'],
	],
	[
		'same integer affinity default',
		{ hoursDefault: 1 },
		{ hoursDefaultSql: "'1'" },
		[],
	],
	['same boolean and true default', { active: '1' }, { active: '1' }, []],
	[
		'boolean default change',
		{ active: '0' },
		{ active: '1' },
		['alter_column_default employees.active'],
	],
	['same JSON storage', { json: true }, { json: true }, []],
	['same exact decimal storage', { decimal: true }, { decimal: true }, []],
	['same list storage', { list: true }, { list: true }, []],
	[
		'same four storage encodings',
		{ active: '1', json: true, decimal: true, list: true },
		{ active: '1', json: true, decimal: true, list: true },
		[],
	],
	[
		'NOT NULL addition',
		{ hoursRequired: true },
		{},
		['alter_column_nullable employees.hours'],
	],
	[
		'NOT NULL removal',
		{},
		{ hoursRequired: true },
		['alter_column_nullable employees.hours'],
	],
	[
		'NOT NULL moves',
		{ codeRequired: true },
		{ hoursRequired: true },
		[
			'alter_column_nullable employees.hours',
			'alter_column_nullable employees.code',
		],
	],
	['primary key addition', { pk: 'id' }, {}, ['add_primary_key employees']],
	['primary key removal', {}, { pk: 'id' }, ['drop_primary_key employees']],
	[
		'primary key change',
		{ pk: 'hours', hoursRequired: true },
		{ pk: 'id', hoursRequired: true },
		['drop_primary_key employees', 'add_primary_key employees'],
	],
	[
		'single UNIQUE addition',
		{ unique: 'code' },
		{},
		['alter_column_unique employees.code'],
	],
	[
		'single UNIQUE removal',
		{},
		{ unique: 'code' },
		['alter_column_unique employees.code'],
	],
	[
		'single UNIQUE moves',
		{ unique: 'hours' },
		{ unique: 'code' },
		[
			'alter_column_unique employees.hours',
			'alter_column_unique employees.code',
		],
	],
	[
		'same compound UNIQUE under a native name',
		{ multiUnique: true },
		{ multiUnique: true },
		[],
	],
	[
		'CHECK addition',
		{ check: 'hours >= 0' },
		{},
		['add_check_constraint employees'],
	],
	[
		'CHECK removal',
		{},
		{ check: 'hours >= 0' },
		['drop_check_constraint employees'],
	],
	[
		'CHECK change',
		{ check: 'hours >= 2' },
		{ check: 'hours >= 0' },
		['drop_check_constraint employees', 'add_check_constraint employees'],
	],
	[
		'FK and lookup addition',
		{ fk: 'CASCADE' },
		{},
		['add_foreign_key employees', 'create_index employees'],
	],
	['FK removal', {}, { fk: 'CASCADE' }, ['drop_foreign_key employees']],
	[
		'FK action change and missing lookup',
		{ fk: 'RESTRICT' },
		{ fk: 'CASCADE' },
		['alter_foreign_key employees', 'create_index employees'],
	],
	[
		'same FK with missing lookup',
		{ fk: 'CASCADE' },
		{ fk: 'CASCADE' },
		['create_index employees'],
	],
	[
		'same FK with existing covering index',
		{ fk: 'CASCADE', cover: true },
		{ fk: 'CASCADE', cover: true },
		[],
	],
	[
		'partial index addition',
		{ index: 'hours > 0' },
		{},
		['create_index employees'],
	],
	[
		'partial index removal',
		{},
		{ index: 'hours > 0' },
		['drop_index employees'],
	],
	[
		'partial index predicate change',
		{ index: 'hours > 2' },
		{ index: 'hours > 0' },
		['create_index employees', 'drop_index employees'],
	],
	['same partial index', { index: 'hours > 0' }, { index: 'hours > 0' }, []],
	[
		'same partial index under a different name',
		{ index: 'hours > 0', indexName: 'employees_hours_new' },
		{ index: 'hours > 0' },
		[],
	],
];

describe('SQLite schema comparison', () => {
	it.for(cases)('%s', ([label, want, read, expected, refused], test) => {
		const database = open(test);
		nativeFixture(database, read);
		const model = authored(want);
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual(expected);
		expect(diff.refusals.map(({ object }) => object)).toStrictEqual(
			refused ? [refused] : [],
		);
		if (
			label === 'CHECK addition' ||
			label === 'CHECK change' ||
			label === 'CHECK removal'
		) {
			const oldCheck = {
				name: 'hours_check',
				expression: 'CHECK (hours >= 0)',
			};
			const newCheck = {
				name: 'hours_check',
				expression: 'CHECK (hours >= 2)',
			};
			expect(diff.changes).toStrictEqual([
				...(label === 'CHECK addition'
					? []
					: [
							{
								kind: 'drop_check_constraint',
								table: 'employees',
								destructive: true,
								details:
									label === 'CHECK change'
										? 'Drop CHECK constraint "hours_check" (expression changed)'
										: 'Drop CHECK constraint "hours_check"',
								meta: { check: oldCheck },
							},
						]),
				...(label === 'CHECK removal'
					? []
					: [
							{
								kind: 'add_check_constraint',
								table: 'employees',
								destructive: label === 'CHECK change',
								details:
									label === 'CHECK change'
										? 'Add CHECK constraint "hours_check" CHECK (hours >= 2)'
										: 'Add CHECK constraint "hours_check" CHECK (hours >= 0)',
								meta: { check: label === 'CHECK change' ? newCheck : oldCheck },
							},
						]),
			]);
		}
		const generated = open(test);
		provision(generated, model);
		const aligned = compareSchemata(model, introspect(generated));
		expect(aligned.changes).toStrictEqual([]);
		expect(aligned.refusals).toStrictEqual([]);
	});

	it('reports actual differences in bounded type modifiers and ignores equivalent spellings', (test) => {
		const database = open(test);
		const model = schema(
			{
				items: {
					label: { type: 'string', dbType: 'varchar(255)' },
					price: { type: 'decimal', dbType: 'numeric(6,2)' },
					cost: { type: 'decimal', dbType: 'numeric(6,2)' },
				},
			},
			{ items: { primaryKey: false } },
		).model;
		for (const statement of generateDDL(model)) {
			database.exec(
				statement
					.replace('varchar(255)', 'varchar(0255)')
					.replace('decimal_text(6,2)', 'decimal_text(006,+02)'),
			);
		}
		const read = introspect(database);
		expect(changes(compareSchemata(model, read))).toStrictEqual([]);
		const changed = schema(
			{
				items: {
					label: { type: 'string', dbType: 'varchar(250)' },
					price: { type: 'decimal', dbType: 'numeric(6,3)' },
					cost: { type: 'decimal', dbType: 'numeric(7,2)' },
				},
			},
			{ items: { primaryKey: false } },
		).model;
		expect(changes(compareSchemata(changed, read))).toStrictEqual([
			'alter_column_type items.label',
			'alter_column_type items.price',
			'alter_column_type items.cost',
			'drop_check_constraint items',
			'add_check_constraint items',
		]);
	});

	it('compares exact integer values and preserves default text, NULL and absence', (test) => {
		const database = open(test);
		const model = schema(
			{
				items: {
					exact: { type: 'bigint', default: 9007199254740993n },
					canonical: { type: 'integer', default: 1 },
					padded: { type: 'integer', default: 1 },
					code: { type: 'text', default: '001' },
					price: { type: 'decimal', dbType: 'numeric(6,2)', default: '1.00' },
					sql_null: {
						type: 'json',
						dbType: 'json',
						nullable: true,
						default: { sql: 'null' },
					},
					no_default: { type: 'json', dbType: 'json', nullable: true },
					json_null: {
						type: 'json',
						dbType: 'json',
						nullable: true,
						default: 'null',
					},
					nested: { type: 'integer', default: { sql: ' (1 + 2) ' } },
					flat: { type: 'integer', default: { sql: '1 + 2' } },
					literal: { type: 'text', default: { sql: "lower('MiXeD') || 'X'" } },
					commented: { type: 'integer', default: { sql: '1 /* new */ + 2' } },
				},
			},
			{ items: { primaryKey: false } },
		).model;
		for (const statement of generateDDL(model)) {
			database.exec(
				statement
					.replace('DEFAULT 9007199254740993', "DEFAULT ' 9007199254740992 '")
					.replace(
						'"canonical" INT NOT NULL DEFAULT 1',
						'"canonical" INT NOT NULL DEFAULT + 001',
					)
					.replace(
						'"padded" INT NOT NULL DEFAULT 1',
						'"padded" INT NOT NULL DEFAULT \' 001 \'',
					)
					.replace("DEFAULT '001'", "DEFAULT '1'")
					.replace("DEFAULT '1.00'", "DEFAULT '1'")
					.replace(
						'"sql_null" json_text DEFAULT (null)',
						'"sql_null" json_text',
					)
					.replace(
						'"no_default" json_text',
						'"no_default" json_text DEFAULT NULL',
					)
					.replace(
						'"json_null" json_text DEFAULT \'null\'',
						'"json_null" json_text DEFAULT NULL',
					)
					.replace(
						'"flat" INT NOT NULL DEFAULT (1 + 2)',
						'"flat" INT NOT NULL DEFAULT ((1 + 2))',
					)
					.replace("lower('MiXeD') || 'X'", "lower('mixed') || 'x'")
					.replace('1 /* new */ + 2', '1 /* old */ + 2'),
			);
		}
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual([
			'alter_column_default items.exact',
			'alter_column_default items.code',
			'alter_column_default items.price',
			'alter_column_default items.sql_null',
			'alter_column_default items.no_default',
			'alter_column_default items.json_null',
			'alter_column_default items.flat',
			'alter_column_default items.literal',
			'alter_column_default items.commented',
		]);
		expect(diff.changes.map(({ meta }) => meta)).toStrictEqual([
			{
				default: { sql: '9007199254740993' },
				oldDefault: { sql: '9007199254740992' },
			},
			{ default: { sql: "'001'" }, oldDefault: { sql: "'1'" } },
			{ default: { sql: "'1.00'" }, oldDefault: { sql: "'1'" } },
			{ default: { sql: 'NULL' }, oldDefault: undefined },
			{ default: undefined, oldDefault: { sql: 'NULL' } },
			{ default: { sql: "'null'" }, oldDefault: { sql: 'NULL' } },
			{ default: { sql: '1 + 2' }, oldDefault: { sql: '(1 + 2)' } },
			{
				default: { sql: "lower('MiXeD') || 'X'" },
				oldDefault: { sql: "lower('mixed') || 'x'" },
			},
			{
				default: { sql: '1 /* new */ + 2' },
				oldDefault: { sql: '1 /* old */ + 2' },
			},
		]);
	});

	it('keeps native rowid generation advisory and reports an explicit generation change', (test) => {
		const database = open(test);
		database.exec(
			`CREATE TABLE items (id INTEGER PRIMARY KEY DEFAULT 8, ${intGuard('id')})`,
		);
		const snapshot = introspect(database);
		const ordinary = schema({
			items: {
				id: { type: 'integer', default: 8 },
			},
		}).model;
		const generated = schema({
			items: {
				id: { type: 'integer', autoIncrement: true },
			},
		}).model;
		const aligned = compareSchemata(ordinary, snapshot);
		expect(changes(aligned)).toStrictEqual([]);
		expect(aligned.refusals).toStrictEqual([]);
		expect(aligned.warnings).toStrictEqual([
			{
				table: 'items',
				object: 'id',
				reason: 'This INTEGER PRIMARY KEY uses native rowid generation.',
				advisory: true,
			},
		]);
		const diff = compareSchemata(generated, snapshot);
		expect(changes(diff)).toStrictEqual([
			'alter_column_auto_increment items.id',
		]);
		expect(diff.changes[0]?.meta).toStrictEqual({
			column: {
				name: 'id',
				type: 'integer',
				originalDbType: 'integer',
				nullable: false,
				autoIncrement: true,
			},
			fromColumn: {
				name: 'id',
				type: 'integer',
				originalDbType: 'integer',
				nullable: false,
				default: { sql: '8' },
			},
			autoIncrement: true,
			previousAutoIncrement: false,
			transition: 'enable',
		});
		const autoDatabase = open(test);
		provision(autoDatabase, generated);
		const disabled = compareSchemata(ordinary, introspect(autoDatabase));
		expect(changes(disabled)).toStrictEqual([
			'alter_column_auto_increment items.id',
		]);
		expect(disabled.changes[0]?.meta).toStrictEqual({
			column: {
				name: 'id',
				type: 'integer',
				originalDbType: 'integer',
				nullable: false,
				default: { sql: '8' },
			},
			fromColumn: {
				name: 'id',
				type: 'integer',
				originalDbType: 'integer',
				nullable: false,
				autoIncrement: true,
			},
			autoIncrement: false,
			previousAutoIncrement: true,
			transition: 'disable',
		});
	});

	it('matches SQLite ASCII names, including owned CHECK names and structural FK references', (test) => {
		const database = open(test);
		nativeFixture(database, { name: 'employees', fk: 'CASCADE', cover: true });
		database.exec(
			'ALTER TABLE departments RENAME TO Departments_native; ALTER TABLE Departments_native RENAME TO Departments;',
		);
		const original = authored({
			name: 'Employees',
			fk: 'RESTRICT',
			cover: true,
		});
		const employee = original.tables.get('Employees')!;
		const fk = employee.foreignKeys[0]!;
		const model = new ModelIRImpl(
			new Map(original.tables).set('Employees', {
				...employee,
				columns: employee.columns.map((column) =>
					column.name === 'department_id'
						? { ...column, name: 'Department_ID', collation: 'BINARY' }
						: column,
				),
				foreignKeys: [
					recordForeignKeyName(
						{
							...fk,
							columns: ['Department_ID'],
							references: {
								schema: 'MaIn',
								table: 'DEPARTMENTS',
								columns: ['ID'],
							},
						},
						{ source: 'declaration', name: 'employee_department' },
					),
				],
			}),
			new Map(),
		);
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual(['alter_foreign_key employees']);
		expect(diff.refusals).toStrictEqual([]);
		expect(diff.changes[0]?.meta?.fk).toStrictEqual({
			columns: ['department_id'],
			references: { table: 'Departments', columns: ['id'] },
			onDelete: 'RESTRICT',
		});
	});

	it('distinguishes ASCII folding from Unicode folding and anonymous from named CHECKs', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE "Items" ("Å" TEXT, code TEXT,
				CHECK (code <> 'hidden'),
				CONSTRAINT "NaMe" CHECK (code <> 'invalid'));
		`);
		const model = schema(
			{
				items: {
					å: { type: 'text', nullable: true },
					code: { type: 'text', nullable: true },
				},
			},
			{
				items: {
					primaryKey: false,
					checkConstraints: [
						{ name: 'name', expression: "code <> 'invalid'" },
						{ name: 'sqlite_check_1', expression: "code <> 'hidden'" },
					],
				},
			},
		).model;
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual([
			'add_column Items.å',
			'drop_column Items.Å',
			'add_check_constraint Items',
			'drop_check_constraint Items',
		]);
		expect(diff.changes.at(-1)).toStrictEqual({
			kind: 'drop_check_constraint',
			table: 'Items',
			destructive: true,
			details:
				"Drop anonymous CHECK (code <> 'hidden') (catalogue observation sqlite_check_1)",
			meta: {
				check: {
					name: 'sqlite_check_1',
					expression: "CHECK (code <> 'hidden')",
				},
				anonymous: true,
			},
		});
	});

	it('identifies an owned guard under ASCII case, adds a missing guard and refuses a native collision', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE guarded (Id INT NOT NULL, ${intGuard('Id').replace('dbsp_Id_type', 'DBSP_ID_TYPE')});
			CREATE TABLE missing (id INT NOT NULL);
			CREATE TABLE collision (id INT NOT NULL, CONSTRAINT DbSp_Id_TyPe CHECK (id > 0));
		`);
		const model = schema(
			{
				guarded: { id: 'integer' },
				missing: { id: 'integer' },
				collision: { id: 'integer' },
			},
			{
				guarded: { primaryKey: false },
				missing: { primaryKey: false },
				collision: { primaryKey: false },
			},
		).model;
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual(['add_check_constraint missing']);
		expect(diff.refusals).toStrictEqual([
			{
				table: 'collision',
				object: 'DbSp_Id_TyPe',
				reason: 'A native CHECK occupies the generated storage CHECK name',
			},
		]);
		expect(diff.hasDestructive).toBe(false);
		expect(diff.summary).toStrictEqual({
			tables: { added: 0, dropped: 0 },
			columns: { added: 0, dropped: 0, altered: 0 },
			indexes: { added: 0, dropped: 0 },
			constraints: { added: 1, dropped: 0, altered: 0 },
		});
		const observed = introspect(database);
		expect(observed.tables.get('collision')?.checkConstraints).toStrictEqual([
			{ name: 'DbSp_Id_TyPe', expression: 'CHECK (id > 0)' },
		]);
		const text = schema(
			{ collision: { id: 'text' } },
			{ collision: { primaryKey: false } },
		).model;
		const withNoGuard = compareSchemata(text, observed);
		expect(changes(withNoGuard)).toStrictEqual([
			'drop_table guarded',
			'drop_table missing',
		]);
		expect(withNoGuard.refusals).toStrictEqual(diff.refusals);
	});

	it('keeps native physical modes and conflict policies readable alongside drift', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE strict_table (label TEXT NOT NULL UNIQUE ON CONFLICT IGNORE) STRICT;
			CREATE TABLE rowless (left_key TEXT, right_key TEXT, PRIMARY KEY (right_key, left_key)) WITHOUT ROWID;
		`);
		const model = schema(
			{
				strict_table: {
					label: { type: 'text', unique: true },
					extra: { type: 'text', nullable: true },
				},
				rowless: {
					left_key: { type: 'text', primaryKey: true },
					right_key: { type: 'text', primaryKey: true },
				},
			},
			{
				strict_table: { primaryKey: false },
				rowless: { primaryKey: { columns: ['right_key', 'left_key'] } },
			},
		).model;
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual(['add_column strict_table.extra']);
		expect(diff.refusals).toStrictEqual([]);
		expect(diff.warnings).toStrictEqual([
			{
				table: 'rowless',
				reason: 'This table is WITHOUT ROWID. dbsp leaves it WITHOUT ROWID.',
				advisory: true,
			},
			{
				table: 'strict_table',
				reason: 'This table is STRICT. dbsp leaves it STRICT.',
				advisory: true,
			},
			{
				table: 'strict_table',
				object: 'UNIQUE (label)',
				reason:
					'This constraint uses ON CONFLICT IGNORE. dbsp leaves the policy in place.',
				advisory: true,
			},
		]);
	});

	it('compares an application-defined partial predicate after closing the connection', () => {
		const model = schema(
			{
				items: { label: 'text' },
			},
			{
				items: {
					primaryKey: false,
					indexes: [
						{
							name: 'selected',
							columns: ['label'],
							where: "  selected_label(label) = (1) -- Keep SQL literal 'x'  ",
						},
					],
				},
			},
		).model;
		const database = openSqliteDatabase();
		const snapshot = (() => {
			try {
				database.function('selected_label', { deterministic: true }, (value) =>
					value === 'Ada' ? 1 : 0,
				);
				provision(database, model);
				return introspect(database);
			} finally {
				database.close();
			}
		})();
		const aligned = compareSchemata(model, snapshot);
		expect(aligned.changes).toStrictEqual([]);
		expect(aligned.refusals).toStrictEqual([]);
		expect(compareSchemata(model, snapshot)).toStrictEqual(aligned);
		const changed = schema(
			{ items: { label: 'text' } },
			{
				items: {
					primaryKey: false,
					indexes: [
						{
							name: 'selected',
							columns: ['label'],
							where: "selected_label(label) = (1) -- Keep SQL literal 'y'",
						},
					],
				},
			},
		).model;
		expect(changes(compareSchemata(changed, snapshot))).toStrictEqual([
			'create_index items',
			'drop_index items',
		]);
	});

	it('creates a shared FK lookup despite composite UNIQUE coverage and reserves explicit names first', (test) => {
		const database = open(test);
		const model = schema(
			{
				departments: { id: 'integer' },
				IDX_EMPLOYEES_DEPARTMENT_ID: { label: 'text' },
				employees: {
					id: 'integer',
					department_id: ref('departments'),
					name: 'text',
				},
			},
			{
				IDX_EMPLOYEES_DEPARTMENT_ID: { primaryKey: false },
				employees: {
					uniqueConstraints: [
						{ name: 'department_name', columns: ['department_id', 'name'] },
					],
					indexes: [
						{ name: 'IDX_EMPLOYEES_DEPARTMENT_ID_1', columns: ['name'] },
					],
				},
			},
		).model;
		const sql = generateDDL(model);
		expect(sql.slice(-2)).toStrictEqual([
			'CREATE INDEX "main"."IDX_EMPLOYEES_DEPARTMENT_ID_1" ON "employees" ("name");',
			'CREATE INDEX "main"."idx_employees_department_id_2" ON "employees" ("department_id");',
		]);
		for (const statement of sql.slice(0, -1)) database.exec(statement);
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual(['create_index employees']);
		expect(diff.changes[0]?.meta?.index).toStrictEqual({
			name: 'idx_employees_department_id_2',
			columns: ['department_id'],
		});
		database.exec(sql.at(-1)!);
		const snapshot = introspect(database);
		expect(snapshot.tables.get('employees')?.indexes).toStrictEqual([
			{
				name: 'idx_employees_department_id_2',
				columns: ['department_id'],
				unique: false,
			},
			{
				name: 'IDX_EMPLOYEES_DEPARTMENT_ID_1',
				columns: ['name'],
				unique: false,
			},
		]);
		expect(changes(compareSchemata(model, snapshot))).toStrictEqual([]);
	});

	it('retains the full SQLite lookup name after a covering BTREE index is declared', (test) => {
		const database = open(test);
		const longName =
			'employees_with_a_table_name_longer_than_sixty_three_bytes_for_indexes';
		const base = schema({
			departments: { id: 'integer' },
			[longName]: {
				id: 'integer',
				department_id: ref('departments'),
				name: 'text',
			},
		}).model;
		provision(database, base);
		const table = base.tables.get(longName)!;
		const amended = {
			...table,
			indexes: [
				{
					name: 'covering',
					columns: ['department_id', 'name'],
					method: 'BTREE',
				},
			],
		};
		const model = new ModelIRImpl(
			new Map(base.tables).set(longName, amended),
			new Map(),
		);
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual([`create_index ${longName}`]);
		expect(diff.changes[0]?.meta?.index).toStrictEqual({
			name: 'covering',
			columns: ['department_id', 'name'],
		});
		expect(generateDDL(model).slice(2)).toStrictEqual([
			`CREATE INDEX "main"."covering" ON "${longName}" ("department_id", "name");`,
		]);
	});

	it('compares ordered composite UNIQUE keys and keeps the separate partial-index diagnostic', (test) => {
		const database = open(test);
		const fixture: TableIR = {
			name: 'items',
			foreignKeys: [],
			indexes: [],
			columns: [
				{ name: 'left_key', type: 'text', nullable: true },
				{ name: 'right_key', type: 'text', nullable: true },
			],
			uniqueConstraints: [{ name: 'pair', columns: ['left_key', 'right_key'] }],
		};
		const model = new ModelIRImpl(new Map([['items', fixture]]), new Map());
		database.exec(
			'CREATE TABLE items (left_key TEXT, right_key TEXT, UNIQUE(right_key, left_key))',
		);
		expect(changes(compareSchemata(model, introspect(database)))).toStrictEqual(
			['drop_unique_constraint items', 'add_unique_constraint items'],
		);
		database.exec(`
			DROP TABLE items;
			CREATE TABLE items (left_key TEXT, right_key TEXT);
			CREATE UNIQUE INDEX partial_pair ON items (left_key, right_key) WHERE left_key IS NOT NULL;
		`);
		const snapshot = introspect(database);
		expect(changes(compareSchemata(model, snapshot))).toStrictEqual([
			'unique_constraint_mismatch items',
		]);
		const amended = {
			...fixture,
			indexes: [
				{
					name: 'partial_pair',
					columns: ['left_key', 'right_key'],
					unique: true,
					where: 'left_key IS NOT NULL',
				},
			],
		};
		expect(
			changes(
				compareSchemata(
					new ModelIRImpl(new Map([['items', amended]]), new Map()),
					snapshot,
				),
			),
		).toStrictEqual(['add_unique_constraint items']);
	});

	it('keeps undeclared unread tables and refuses their parent drops through retained dependencies', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL);
			CREATE TABLE middle (id TEXT PRIMARY KEY NOT NULL, parent_id TEXT REFERENCES parent ON DELETE CASCADE);
			CREATE TABLE unread (exact DECIMAL, middle_id TEXT REFERENCES middle ON DELETE CASCADE);
			CREATE TABLE declared_unread (exact DECIMAL);
			CREATE TABLE independent (name TEXT NOT NULL);
			INSERT INTO parent VALUES ('p');
			INSERT INTO middle VALUES ('m', 'p');
			INSERT INTO unread VALUES (4.25, 'm');
		`);
		const model = schema(
			{
				declared_unread: { exact: 'text' },
				independent: { name: { type: 'text', nullable: true } },
			},
			{
				declared_unread: { primaryKey: false },
				independent: { primaryKey: false },
			},
		).model;
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual([
			'alter_column_nullable independent.name',
		]);
		expect(diff.refusals).toStrictEqual([
			{
				table: 'declared_unread',
				object: 'exact',
				reason: 'Unsupported declared SQLite type "DECIMAL"',
			},
			{
				table: 'middle',
				object: 'unread',
				reason:
					'Cannot drop this table while retained table "unread" references it',
			},
			{
				table: 'parent',
				object: 'middle',
				reason:
					'Cannot drop this table while retained table "middle" references it',
			},
		]);
		expect(
			database
				.prepare('SELECT exact, middle_id FROM unread')
				.all()
				.map((row) => ({ ...row })),
		).toStrictEqual([{ exact: 4.25, middle_id: 'm' }]);
	});

	it.for([constants.SQLITE_IGNORE, constants.SQLITE_DENY])(
		'keeps an unavailable FK inventory distinct from an empty result (%s)',
		(decision, test) => {
			const database = open(test);
			database.exec(
				'CREATE TABLE parent (id TEXT); CREATE TABLE unread (exact DECIMAL);',
			);
			const model = schema(
				{ items: { label: 'text' } },
				{ items: { primaryKey: false } },
			).model;
			const complete = compareSchemata(model, introspect(database));
			expect(changes(complete)).toStrictEqual([
				'create_table items',
				'drop_table parent',
			]);
			database.setAuthorizer((action, pragma, object) =>
				action === constants.SQLITE_PRAGMA &&
				pragma === 'foreign_key_list' &&
				object === 'unread'
					? decision
					: constants.SQLITE_OK,
			);
			const indeterminate = compareSchemata(model, introspect(database));
			expect(changes(indeterminate)).toStrictEqual(['create_table items']);
			expect(indeterminate.refusals).toStrictEqual([
				{
					table: 'parent',
					object: 'unread',
					reason:
						'Cannot drop this table while the foreign-key inventory of retained table "unread" is unread',
				},
			]);
		},
	);

	it('names unread tables when the table-list PRAGMA provides no catalogue', (test) => {
		const database = open(test);
		database.exec('CREATE TABLE unread (exact DECIMAL)');
		database.setAuthorizer((action, pragma) =>
			action === constants.SQLITE_PRAGMA && pragma === 'table_list'
				? constants.SQLITE_IGNORE
				: constants.SQLITE_OK,
		);
		const model = schema(
			{ items: { label: 'text' } },
			{ items: { primaryKey: false } },
		).model;
		const result = compareSchemata(model, introspect(database));
		expect(changes(result)).toStrictEqual(['create_table items']);
		expect(result.warnings).toStrictEqual([
			{ table: 'unread', reason: 'SQLite did not expose the table inventory' },
		]);
		expect(result.refusals).toStrictEqual([]);
	});

	it('does not infer rowid generation when an index inventory is unread', (test) => {
		const database = open(test);
		database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY DESC)');
		database.setAuthorizer((action, pragma, object) =>
			action === constants.SQLITE_PRAGMA &&
			pragma === 'index_list' &&
			object === 'items'
				? constants.SQLITE_DENY
				: constants.SQLITE_OK,
		);
		const snapshot = introspect(database);
		expect(snapshot.sqlite.get('items')?.rowidGeneration).toBeUndefined();
		expect(snapshot.tables.get('items')?.primaryKey).toBeUndefined();
		expect(snapshot.warnings).toStrictEqual([
			{ table: 'items', reason: 'SQLite did not expose the index inventory' },
		]);
	});

	it('keeps child drift readable when the existing parent has an unread index, and refuses a new FK to a blocked target', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL);
			CREATE INDEX parent_expr ON parent(lower(id));
			CREATE TABLE child (parent_id TEXT NOT NULL REFERENCES parent(id));
			CREATE INDEX idx_child_parent_id ON child(parent_id);
			CREATE TABLE independent (label TEXT NOT NULL);
		`);
		const model = schema(
			{
				parent: { id: { type: 'text', primaryKey: true } },
				child: {
					parent_id: ref('parent', { nullable: false }),
					note: { type: 'text', nullable: true },
				},
				independent: { label: { type: 'text', nullable: true } },
			},
			{ child: { primaryKey: false }, independent: { primaryKey: false } },
		).model;
		const existing = compareSchemata(model, introspect(database));
		expect(changes(existing)).toStrictEqual([
			'add_column child.note',
			'alter_column_nullable independent.label',
		]);
		expect(existing.refusals).toStrictEqual([
			{
				table: 'parent',
				object: 'parent_expr',
				reason: 'Only ascending BINARY column index keys are supported',
			},
		]);
		database.exec(
			"DROP TABLE child; DROP TABLE parent; CREATE VIEW Parent AS SELECT 'x' AS id",
		);
		const missing = compareSchemata(model, introspect(database));
		expect(changes(missing)).toStrictEqual([
			'alter_column_nullable independent.label',
		]);
		expect(missing.refusals).toStrictEqual([
			{
				table: 'parent',
				object: 'parent',
				reason: 'SQLite name "parent" is occupied by view "Parent" on "Parent"',
			},
			{
				table: 'child',
				object: 'foreign key (parent_id)',
				reason: 'The referenced SQLite table "parent" is refused',
			},
		]);
	});

	it('releases names only when the drop that owns them survives dependency refusals', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL);
			CREATE INDEX busy ON parent(id);
			CREATE TABLE independent (label TEXT NOT NULL);
		`);
		const model = schema(
			{
				busy: { label: 'text' },
				independent: { label: 'text', note: { type: 'text', nullable: true } },
			},
			{ busy: { primaryKey: false }, independent: { primaryKey: false } },
		).model;
		const available = compareSchemata(model, introspect(database));
		expect(changes(available)).toStrictEqual([
			'create_table busy',
			'add_column independent.note',
			'drop_table parent',
		]);
		expect(available.refusals).toStrictEqual([]);
		expect(available.hasDestructive).toBe(true);

		database.exec(
			'CREATE TABLE unread (amount DECIMAL, id TEXT REFERENCES parent ON DELETE CASCADE)',
		);
		const retained = compareSchemata(model, introspect(database));
		expect(changes(retained)).toStrictEqual(['add_column independent.note']);
		expect(retained.refusals).toStrictEqual([
			{
				table: 'parent',
				object: 'unread',
				reason:
					'Cannot drop this table while retained table "unread" references it',
			},
			{
				table: 'busy',
				object: 'busy',
				reason: 'SQLite name "busy" is occupied by index "busy" on "parent"',
			},
		]);
		expect(retained.warnings).toStrictEqual([
			{
				table: 'unread',
				object: 'amount',
				reason: 'Unsupported declared SQLite type "DECIMAL"',
			},
		]);
		expect(retained.hasDestructive).toBe(false);
		expect(retained.summary).toStrictEqual({
			tables: { added: 0, dropped: 0 },
			columns: { added: 1, dropped: 0, altered: 0 },
			indexes: { added: 0, dropped: 0 },
			constraints: { added: 0, dropped: 0, altered: 0 },
		});
	});

	it('refuses a parent drop after an occupied index name blocks the child and preserves external children', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL);
			CREATE TABLE child (parent_id TEXT REFERENCES parent ON DELETE CASCADE);
			CREATE VIEW busy AS SELECT 1;
		`);
		const desired = schema(
			{
				child: { parent_id: { type: 'text', nullable: true } },
			},
			{
				child: {
					primaryKey: false,
					indexes: [
						{
							name: 'busy',
							columns: ['parent_id'],
							where: 'parent_id IS NOT NULL',
						},
					],
				},
			},
		).model;
		const snapshot = introspect(database);
		const blocked = compareSchemata(desired, snapshot);
		expect(changes(blocked)).toStrictEqual([]);
		expect(blocked.refusals).toStrictEqual([
			{
				table: 'child',
				object: 'busy',
				reason: 'SQLite name "busy" is occupied by view "busy" on "busy"',
			},
			{
				table: 'parent',
				object: 'child',
				reason:
					'Cannot drop this table while retained table "child" references it',
			},
		]);
		const external = new ModelIRImpl(
			new Map(),
			new Map(),
			undefined,
			undefined,
			undefined,
			['Child'],
		);
		const retained = compareSchemata(external, snapshot);
		expect(changes(retained)).toStrictEqual([]);
		expect(retained.refusals).toStrictEqual([
			{
				table: 'parent',
				object: 'child',
				reason:
					'Cannot drop this table while retained table "child" references it',
			},
		]);
	});

	it('removes an explicit SQLite index that would preserve a withdrawn uniqueness constraint', (test) => {
		const database = open(test);
		database.exec(
			'CREATE TABLE items (x TEXT NOT NULL UNIQUE); CREATE UNIQUE INDEX items_x_key ON items(x)',
		);
		const model = schema(
			{ items: { x: 'text' } },
			{ items: { primaryKey: false } },
		).model;
		const snapshot = introspect(database);
		const result = compareSchemata(model, snapshot);
		expect(changes(result)).toStrictEqual([
			'alter_column_unique items.x',
			'drop_index items',
		]);
		expect(result.changes[1]).toStrictEqual({
			kind: 'drop_index',
			table: 'items',
			destructive: true,
			details: 'Drop index items_x_key',
			meta: { index: { name: 'items_x_key', columns: ['x'], unique: true } },
		});
		const stillUnique = schema(
			{ items: { x: { type: 'text', unique: true } } },
			{ items: { primaryKey: false } },
		).model;
		expect(changes(compareSchemata(stillUnique, snapshot))).toStrictEqual([]);
	});

	it('matches FK lookups by definition and retains at most one old lookup beside a new covering index', (test) => {
		const database = open(test);
		nativeFixture(database, { fk: 'CASCADE' });
		const required = authored({ fk: 'CASCADE' });
		database.exec(
			'CREATE INDEX idx_employees_department_id_fk ON employees(department_id)',
		);
		expect(
			changes(compareSchemata(required, introspect(database))),
		).toStrictEqual([]);

		database.exec(`
			DROP INDEX idx_employees_department_id_fk;
			CREATE INDEX idx_employees_department_id_1 ON employees(department_id);
		`);
		const table = required.tables.get('employees')!;
		const withIndex = (index: TableIR['indexes'][number]) =>
			new ModelIRImpl(
				new Map(required.tables).set('employees', {
					...table,
					indexes: [index],
				}),
				new Map(),
			);
		const direct = withIndex({ name: 'lookup', columns: ['department_id'] });
		expect(
			changes(compareSchemata(direct, introspect(database))),
		).toStrictEqual([]);

		database.exec(`
			CREATE INDEX idx_employees_department_id_3 ON employees(department_id);
			CREATE INDEX idx_employees_department_id_7 ON employees(department_id);
		`);
		const covered = withIndex({
			name: 'covering',
			columns: ['department_id', 'code'],
			method: 'BtReE',
		});
		const result = compareSchemata(covered, introspect(database));
		expect(changes(result)).toStrictEqual([
			'create_index employees',
			'drop_index employees',
			'drop_index employees',
		]);
		expect(result.changes.map(({ meta }) => meta?.index)).toStrictEqual([
			{ name: 'covering', columns: ['department_id', 'code'] },
			{
				name: 'idx_employees_department_id_7',
				columns: ['department_id'],
				unique: false,
			},
			{
				name: 'idx_employees_department_id_3',
				columns: ['department_id'],
				unique: false,
			},
		]);
	});

	it('keeps logical compound UNIQUE names distinct from SQLite autoindex identities', (test) => {
		const database = open(test);
		database.exec(
			'CREATE TABLE items (x TEXT NOT NULL, y TEXT NOT NULL, z TEXT NOT NULL, UNIQUE(x,y))',
		);
		const model = schema(
			{ items: { x: 'text', y: 'text', z: 'text' } },
			{
				items: {
					primaryKey: false,
					uniqueConstraints: [
						{ name: 'real_x_y', columns: ['x', 'y'] },
						{ name: 'sqlite_autoindex_items_1', columns: ['y', 'z'] },
					],
				},
			},
		).model;
		const result = compareSchemata(model, introspect(database));
		expect(result.changes).toStrictEqual([
			{
				kind: 'add_unique_constraint',
				table: 'items',
				destructive: false,
				details:
					'Add UNIQUE constraint "sqlite_autoindex_items_1": UNIQUE ("y", "z")',
				meta: {
					uniqueConstraint: {
						table: 'items',
						name: 'sqlite_autoindex_items_1',
						columns: ['y', 'z'],
						include: [],
						nullsNotDistinct: false,
						deferrable: false,
						initiallyDeferred: false,
					},
				},
			},
		]);
	});

	it('reads explicit ABORT and a native CHECK conflict clause as advisory observations', (test) => {
		const database = open(test);
		database.exec(`
			CREATE TABLE items (
				x TEXT NOT NULL ON CONFLICT ABORT, y TEXT NOT NULL UNIQUE ON CONFLICT IGNORE,
				CONSTRAINT meaningful CHECK (x <> '') ON CONFLICT REPLACE
			);
		`);
		const model = schema(
			{ items: { x: 'text', y: { type: 'text', unique: true } } },
			{
				items: {
					primaryKey: false,
					checkConstraints: [{ name: 'meaningful', expression: "x <> ''" }],
				},
			},
		).model;
		const result = compareSchemata(model, introspect(database));
		expect(result.changes).toStrictEqual([]);
		expect(result.refusals).toStrictEqual([]);
		expect(result.warnings).toStrictEqual([
			{
				table: 'items',
				object: 'NOT NULL (x)',
				reason:
					'This constraint uses ON CONFLICT ABORT. dbsp leaves the policy in place.',
				advisory: true,
			},
			{
				table: 'items',
				object: 'UNIQUE (y)',
				reason:
					'This constraint uses ON CONFLICT IGNORE. dbsp leaves the policy in place.',
				advisory: true,
			},
			{
				table: 'items',
				object: 'CHECK "meaningful"',
				reason:
					'This CHECK declares ON CONFLICT REPLACE. SQLite ignores it on CHECK constraints.',
				advisory: true,
			},
		]);
	});

	it('refuses occupied SQLite names without treating logical constraint names as namespace entries', (test) => {
		const database = open(test);
		database.exec(`
			CREATE VIEW Items AS SELECT 1;
			CREATE VIEW available_check AS SELECT 1;
			CREATE TABLE outside_scope (exact DECIMAL);
			CREATE INDEX occupied ON outside_scope (exact);
			CREATE TABLE independent (label TEXT NOT NULL);
		`);
		const model = schema(
			{
				items: { label: 'text' },
				blocked_index: { label: 'text' },
				independent: { label: 'text' },
			},
			{
				items: { primaryKey: false },
				blocked_index: {
					primaryKey: false,
					indexes: [{ name: 'Occupied', columns: ['label'] }],
				},
				independent: {
					primaryKey: false,
					checkConstraints: [
						{ name: 'available_check', expression: "label <> ''" },
					],
				},
			},
		).model;
		const diff = compareSchemata(model, introspect(database));
		expect(changes(diff)).toStrictEqual(['add_check_constraint independent']);
		expect(diff.refusals).toStrictEqual([
			{
				table: 'items',
				object: 'items',
				reason: 'SQLite name "items" is occupied by view "Items" on "Items"',
			},
			{
				table: 'blocked_index',
				object: 'Occupied',
				reason:
					'SQLite name "Occupied" is occupied by index "occupied" on "outside_scope"',
			},
		]);
	});

	it('uses the DDL entry’s validation for unsupported declarations', (test) => {
		const database = open(test);
		const model = schema({
			items: { quantity: { type: 'number', dbType: 'real' } },
		}).model;
		const message =
			'SQLite table "items", "quantity": Unsupported SQLite type real for column "quantity". Use double precision';
		expect(() => generateDDL(model)).toThrow(message);
		expect(() => compareSchemata(model, introspect(database))).toThrow(message);
	});
});
