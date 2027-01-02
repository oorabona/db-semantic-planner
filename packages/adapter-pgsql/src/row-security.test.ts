import { runInNewContext } from 'node:vm';
import {
	createOrm,
	eq,
	ModelIRImpl,
	ref,
	type SchemaDefinition,
	schema,
} from '@dbsp/core';
import type { ModelIR, TableIR } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import {
	compareSchemata,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
} from './ddl/public-api.js';
import { createPgAdapter, createPgCompileOnlyAdapter } from './index.js';
import { createPgPhysicalModel } from './physical-model/index.js';
import {
	type PgPolicy,
	type PgRowSecurity,
	rowSecurityOf,
	withRowSecurity,
} from './row-security.js';
import { pgReplacedTablesToCheck } from './transition/removal-containment.js';

const tenantRows = {
	name: 'tenant_rows',
	using: "tenant_id = current_setting('app.tenant')",
} as const satisfies PgPolicy;

const source = () =>
	schema({
		employees: { id: { type: 'integer', primaryKey: true }, tenantId: 'text' },
		badges: { id: { type: 'integer', primaryKey: true } },
	});

const physical = (model: ModelIR, target = 'app', snake = true) =>
	createPgPhysicalModel({
		mode: 'logical',
		model,
		schema: target,
		...(snake && { dbCasing: 'snake_case' }),
	});

/** The entry written by a program that does not use `withRowSecurity`. */
function direct(fields: object): ModelIR {
	const table = source().model.getTable('employees')!;
	return new ModelIRImpl(
		new Map([['employees', { ...table, ...fields } as TableIR]]),
		new Map(),
	);
}

const rowSecuritySql = (statements: readonly string[]) =>
	statements.filter((sql) => /POLICY|ROW LEVEL/.test(sql));

/** The DDL of one entry of `employees`, without the statements of its tables. */
const ddlOf = (entry: PgRowSecurity) =>
	rowSecuritySql(
		generateDDL(
			physical(withRowSecurity(source(), { employees: entry }).model),
		),
	);

const changesOf = (
	declared: PgRowSecurity | undefined,
	live: PgRowSecurity | undefined,
) => {
	const side = (entry: PgRowSecurity | undefined) =>
		physical(
			entry === undefined
				? source().model
				: withRowSecurity(source(), { employees: entry }).model,
		);
	return compareSchemata(side(declared), side(live));
};

describe('the SQL of an entry', () => {
	it('enables row-level security, then creates the policies', () => {
		expect(ddlOf({ policies: [tenantRows] })).toEqual([
			'ALTER TABLE "app"."employees" ENABLE ROW LEVEL SECURITY;',
			`CREATE POLICY "tenant_rows" ON "app"."employees" AS PERMISSIVE FOR ALL USING (tenant_id = current_setting('app.tenant'));`,
		]);
	});

	it('creates the policies and enables nothing with enabled: false', () => {
		expect(ddlOf({ enabled: false, policies: [tenantRows] })).toEqual([
			`CREATE POLICY "tenant_rows" ON "app"."employees" AS PERMISSIVE FOR ALL USING (tenant_id = current_setting('app.tenant'));`,
		]);
	});

	it('enables row-level security alone without policies', () => {
		expect(ddlOf({ policies: [] })).toEqual([
			'ALTER TABLE "app"."employees" ENABLE ROW LEVEL SECURITY;',
		]);
	});

	it('writes the same SQL after a change of what the program gave', () => {
		const roles = ['app_user'];
		const model = physical(
			direct({
				rowSecurity: { policies: [{ name: 'p', using: 'true', roles }] },
			}),
		);
		roles.push('public');
		expect(rowSecuritySql(generateDDL(model))).toEqual([
			'ALTER TABLE "app"."employees" ENABLE ROW LEVEL SECURITY;',
			'CREATE POLICY "p" ON "app"."employees" AS PERMISSIVE FOR ALL TO "app_user" USING (true);',
		]);
	});
});

describe('the name of a policy', () => {
	// 63 bytes: 61 letters, one of them of three bytes.
	const long = `€${'a'.repeat(60)}`;
	const names = [
		['Tenant rows', '"Tenant rows"'],
		['a"b', '"a""b"'],
		['readRooms', '"readRooms"'],
		[long, `"${long}"`],
	] as const;

	it.each(names)('is used as written under snake_case: %s', (name, quoted) => {
		const entry = { policies: [{ name, using: 'true' }] };
		const create = `CREATE POLICY ${quoted} ON "app"."employees" AS PERMISSIVE FOR ALL USING (true);`;
		const drop = `DROP POLICY IF EXISTS ${quoted} ON "app"."employees";`;
		expect(ddlOf(entry).at(-1)).toBe(create);
		const created = changesOf(entry, { policies: [] });
		expect(generateMigrationSQL(created)).toEqual([create]);
		expect(generateDownSQL(created)).toEqual([drop]);
		const dropped = changesOf({ policies: [] }, entry);
		expect(generateMigrationSQL(dropped)).toEqual([drop]);
		expect(generateDownSQL(dropped)).toEqual([create]);
	});

	it.each([
		['', 'Policy "" of table "employees" needs a name'],
		[
			`€${'a'.repeat(61)}`,
			`Policy "€${'a'.repeat(61)}" of table "employees" has a name longer than 63 bytes`,
		],
		[
			'a\0b',
			'Policy "a\\u0000b" of table "employees" has a name that PostgreSQL cannot store',
		],
		[
			'a\ud800',
			'Policy "a\\ud800" of table "employees" has a name that PostgreSQL cannot store',
		],
	])('is refused when PostgreSQL cannot have it: %j', (name, message) => {
		const entry = { policies: [{ name }] };
		expect(() => withRowSecurity(source(), { employees: entry })).toThrow(
			new Error(message),
		);
		expect(() => physical(direct({ rowSecurity: entry }))).toThrow(
			new Error(message),
		);
	});
});

describe('the comparison with a live table', () => {
	const kinds = (
		declared: PgRowSecurity | undefined,
		live: PgRowSecurity | undefined,
	) => changesOf(declared, live).changes.map(({ kind }) => kind);

	it('compares nothing for a table without an entry', () => {
		expect(kinds(undefined, { policies: [tenantRows] })).toEqual([]);
	});

	it('finds another predicate, and what only one side has', () => {
		const live = { policies: [tenantRows] };
		expect(kinds(live, live)).toEqual([]);
		expect(
			kinds({ policies: [{ ...tenantRows, using: 'true' }] }, live),
		).toEqual(['drop_policy', 'create_policy']);
		expect(kinds({ policies: [] }, live)).toEqual(['drop_policy']);
		expect(kinds(live, { policies: [] })).toEqual(['create_policy']);
	});

	it('takes a live table without row-level security as off and without policies', () => {
		expect(kinds({ enabled: false, policies: [] }, undefined)).toEqual([]);
		expect(kinds({ policies: [] }, undefined)).toEqual(['enable_rls']);
		expect(kinds({ enabled: false, policies: [] }, { policies: [] })).toEqual([
			'disable_rls',
		]);
	});

	it('takes a backslash written alone and in an escape string as the same text', () => {
		const of = (using: string) => ({ policies: [{ name: 'own', using }] });
		const alone = of("(tenant_id = 'a\\b'::text)");
		const escaped = of("(tenant_id = E'a\\\\b'::text)");
		expect(kinds(escaped, alone)).toEqual([]);
		expect(kinds(alone, escaped)).toEqual([]);
		expect(kinds(of("(tenant_id = E'a\\b'::text)"), alone)).toEqual([
			'drop_policy',
			'create_policy',
		]);
	});

	const dropRows = 'DROP POLICY IF EXISTS "tenant_rows" ON "app"."employees";';
	const createRows = `CREATE POLICY "tenant_rows" ON "app"."employees" AS PERMISSIVE FOR ALL USING (tenant_id = current_setting('app.tenant'));`;
	const disable = 'ALTER TABLE "app"."employees" DISABLE ROW LEVEL SECURITY;';
	const enable = 'ALTER TABLE "app"."employees" ENABLE ROW LEVEL SECURITY;';
	const extra = { name: 'managers', using: 'true' };
	const createExtra =
		'CREATE POLICY "managers" ON "app"."employees" AS PERMISSIVE FOR ALL USING (true);';
	const live = { policies: [tenantRows] };
	it.each([
		{
			name: 'an undeclared policy and row-level security declared off',
			declared: { enabled: false, policies: [] },
			live,
			destructive: [true, true],
			all: [dropRows, disable],
			kept: [],
		},
		{
			name: 'row-level security declared off with the same policy',
			declared: { enabled: false, policies: [tenantRows] },
			live,
			destructive: [true],
			all: [disable],
			kept: [],
		},
		{
			name: 'a changed policy, whose two statements go together',
			declared: { policies: [{ ...tenantRows, using: 'true' }] },
			live,
			destructive: [true, true],
			all: [
				dropRows,
				'CREATE POLICY "tenant_rows" ON "app"."employees" AS PERMISSIVE FOR ALL USING (true);',
			],
			kept: [],
		},
		{
			name: 'a new policy beside one that is not declared',
			declared: { policies: [extra] },
			live,
			destructive: [false, true],
			all: [dropRows, createExtra],
			kept: [createExtra],
		},
		{
			name: 'row-level security turned on with its policy',
			declared: live,
			live: { enabled: false, policies: [] },
			destructive: [false, false],
			all: [enable, createRows],
			kept: [enable, createRows],
		},
	])(
		'leaves out the removals and the changes of policies when removals are excluded: $name',
		({ declared, live, destructive, all, kept }) => {
			const diff = changesOf(declared, live);
			expect(diff.changes.map((change) => change.destructive)).toEqual(
				destructive,
			);
			expect(diff.hasDestructive).toBe(destructive.includes(true));
			expect(generateMigrationSQL(diff)).toEqual(all);
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				kept,
			);
		},
	);

	it('takes back only the changes that it made when removals are excluded', () => {
		const changed = changesOf(
			{ policies: [{ ...tenantRows, using: 'true' }] },
			live,
		);
		expect(generateDownSQL(changed, { includeDestructive: false })).toEqual([]);
		expect(generateDownSQL(changed)).toEqual([
			'DROP POLICY IF EXISTS "tenant_rows" ON "app"."employees";',
			createRows,
		]);
		const off = changesOf({ enabled: false, policies: [tenantRows] }, live);
		expect(generateDownSQL(off, { includeDestructive: false })).toEqual([]);
		expect(generateDownSQL(off)).toEqual([enable]);
	});

	it('does not compare the schema that a policy was read from', () => {
		const bound = {
			...tenantRows,
			boundTo: { schema: 'app', objects: ['table app.teams'] },
		};
		expect(kinds({ policies: [tenantRows] }, { policies: [bound] })).toEqual(
			[],
		);
		expect(kinds({ policies: [bound] }, { policies: [tenantRows] })).toEqual(
			[],
		);
	});
});

it('checks a replaced table that a removal step names as the root of its closure', () => {
	const at = (name: string) => ({
		engine: 'postgresql' as const,
		databaseId: 'app',
		schema: 'app',
		kind: 'table' as const,
		name,
	});
	const replaced = {
		classification: 'removal',
		selection: { kind: 'replacement', selector: 'table' },
	};
	expect(
		pgReplacedTablesToCheck([
			{ ...replaced, address: at('direct') },
			{ ...replaced, closure: { root: at('root'), members: [] } },
		] as unknown as Parameters<typeof pgReplacedTablesToCheck>[0]),
	).toEqual([at('direct'), at('root')]);
});

describe('withRowSecurity', () => {
	it('leaves the given schema as it is, and keeps the entries of two calls', () => {
		const given = source();
		const before = JSON.stringify([...given.model.tables]);
		const first = withRowSecurity(given, {
			employees: { policies: [tenantRows] },
		});
		const second = withRowSecurity(first, { badges: { policies: [] } });
		expect(JSON.stringify([...given.model.tables])).toBe(before);
		expect(rowSecurityOf(first.model.getTable('badges'))).toBeUndefined();
		for (const table of ['employees', 'badges'])
			expect(second.model.tables.get(table)).toBe(second.model.getTable(table));
		expect(rowSecurityOf(second.model.getTable('employees'))).toEqual({
			policies: [tenantRows],
		});
		expect(rowSecurityOf(second.model.getTable('badges'))).toEqual({
			policies: [],
		});
		expect({ ...second, model: undefined }).toEqual({
			...given,
			model: undefined,
		});
	});

	it('gives one table by both ways of a model that is an object with its functions', () => {
		const given = source();
		const { tables } = given.model;
		const secured = withRowSecurity(
			{
				...given,
				model: Object.assign(Object.create(given.model), {
					tables,
					getTable: (name: string) => tables.get(name),
				}) as typeof given.model,
			},
			{ employees: { policies: [tenantRows] } },
		);
		expect(rowSecurityOf(secured.model.getTable('employees'))).toEqual({
			policies: [tenantRows],
		});
		expect(secured.model.getTable('employees')).toBe(
			secured.model.tables.get('employees'),
		);
	});

	it('keeps the relations of the schema for a query', () => {
		const secured = withRowSecurity(
			schema({
				teams: { id: { type: 'integer', primaryKey: true }, name: 'text' },
				employees: {
					id: { type: 'integer', primaryKey: true },
					teamId: ref('teams', { as: 'team' }),
				},
			}),
			{ employees: { policies: [] } },
		);
		const again = withRowSecurity(secured, { teams: { policies: [] } });
		const orm = createOrm({
			schema: again,
			adapter: createPgCompileOnlyAdapter(),
		});
		expect(
			orm.select('employees').columns(['id']).join('team').dump().sql,
		).toBe(
			'SELECT employees.id FROM employees JOIN teams AS team ON employees."teamId" = team.id',
		);
	});

	it('accepts ordinary columns with the names of the old fields', () => {
		const secured = withRowSecurity(
			schema({
				employees: {
					id: { type: 'integer', primaryKey: true },
					policies: 'text',
					rlsEnabled: 'boolean',
					rowSecurity: 'text',
				},
			}),
			{ employees: { policies: [] } },
		);
		const orm = createOrm({
			schema: secured,
			adapter: createPgCompileOnlyAdapter(),
		});
		expect(orm.select('employees').where(eq('policies', 'x')).dump().sql).toBe(
			'SELECT employees.* FROM employees WHERE employees.policies = $1',
		);
	});

	const given = source();
	const policy = (fields: object) => ({ policies: [{ name: 'p', ...fields }] });
	class Closed {
		readonly name = 'p';
		get check() {
			return 'false';
		}
	}
	/** Its prototype has a method of `Object.prototype`, and hides values. */
	class Lookalike {
		readonly name = 'p';
		get enabled() {
			return false;
		}
		get check() {
			return 'false';
		}
		isPrototypeOf() {
			return true;
		}
	}
	/** An object without values of its own: they are on a prototype without a prototype. */
	const inheriting = (values: object) =>
		Object.create(Object.assign(Object.create(null), values));
	const hidden = (values: object, key: string, value: unknown) =>
		Object.defineProperty(values, key, { value });
	const ofEntry = 'The row-level security of table "employees"';
	const ofPolicy = 'Policy "p" of table "employees"';

	it.each([
		[
			'a table that the schema does not have',
			() =>
				withRowSecurity(given as { definition: SchemaDefinition } & never, {
					teams: { policies: [] },
				}),
			'withRowSecurity names table "teams", which the schema does not define',
		],
		[
			'a table that has an entry',
			() =>
				withRowSecurity(
					withRowSecurity(given, { employees: { policies: [] } }),
					{ employees: { policies: [tenantRows] } },
				),
			'Table "employees" already has its row-level security. Write all its policies in one entry',
		],
		[
			'the entry of a table with the name __proto__ that is its prototype',
			() => withRowSecurity(given, { __proto__: { policies: [] } } as never),
			"The entries of withRowSecurity must be a plain object. Write a table with the name __proto__ as ['__proto__']",
		],
		[
			'entries that are null',
			() => withRowSecurity(given, null as never),
			"The entries of withRowSecurity must be a plain object. Write a table with the name __proto__ as ['__proto__']",
		],
		[
			'entries that they inherit',
			() => withRowSecurity(given, inheriting({ employees: { policies: [] } })),
			"The entries of withRowSecurity must be a plain object. Write a table with the name __proto__ as ['__proto__']",
		],
		[
			'an entry under a symbol',
			() => withRowSecurity(given, { [Symbol('employees')]: { policies: [] } }),
			'withRowSecurity names table "Symbol(employees)", which the schema does not define',
		],
	])('refuses %s', (_case, declare, message) => {
		expect(declare).toThrow(new Error(message));
	});

	it.each([
		['true', true, `${ofEntry} must be an object`],
		['null', null, `${ofEntry} must be an object`],
		['an array', [tenantRows], `${ofEntry} must be an object`],
		[
			'an entry without policies',
			{ enabled: true },
			`${ofEntry}: policies must be an array`,
		],
		[
			'policies that are not an array',
			{ policies: tenantRows },
			`${ofEntry}: policies must be an array`,
		],
		[
			'two policies of one name',
			{ policies: [tenantRows, { name: 'tenant_rows' }] },
			'Table "employees" has two policies with the name "tenant_rows"',
		],
		[
			'an unknown key of the entry',
			{ policies: [], force: true },
			`${ofEntry} has an unknown key "force"`,
		],
		[
			'an unknown key of a policy',
			policy({ check: 'true' }),
			`${ofPolicy} has an unknown key "check"`,
		],
		[
			'enabled as a text',
			{ policies: [], enabled: 'false' },
			`${ofEntry}: enabled must be true or false`,
		],
		[
			'permissive as a text',
			policy({ permissive: 'false' }),
			`${ofPolicy}: permissive must be true or false`,
		],
		[
			'roles as a text',
			policy({ roles: 'app' }),
			`${ofPolicy}: roles must be an array of strings`,
		],
		[
			'roles with a hole',
			policy({ roles: new Array(1) }),
			`${ofPolicy}: roles must be an array of strings`,
		],
		[
			'an unknown command',
			policy({ command: 'READ' }),
			`${ofPolicy}: command must be one of ALL, SELECT, INSERT, UPDATE, DELETE`,
		],
		[
			'a command in lower case',
			policy({ command: 'select' }),
			`${ofPolicy}: command must be one of ALL, SELECT, INSERT, UPDATE, DELETE`,
		],
		[
			'an empty using',
			policy({ using: '' }),
			`${ofPolicy}: using must be a string with SQL`,
		],
		[
			'a blank withCheck',
			policy({ withCheck: ' ' }),
			`${ofPolicy}: withCheck must be a string with SQL`,
		],
		[
			'a policy that is not an object',
			{ policies: ['p'] },
			'A policy of table "employees" must be an object',
		],
		[
			'a policy without a name',
			{ policies: [{ using: 'true' }] },
			'A policy of table "employees": name must be a string',
		],
		[
			'boundTo without objects',
			policy({ boundTo: { schema: 'app' } }),
			'boundTo of policy "p" of table "employees": objects must be an array of strings',
		],
		[
			'an entry with a prototype',
			{ policies: [], __proto__: { enabled: false } },
			`${ofEntry} must be a plain object, not one of a class`,
		],
		[
			'an entry that inherits a value from an object without a prototype',
			Object.assign(inheriting({ enabled: false }), { policies: [] }),
			`${ofEntry} must be a plain object, not one of a class`,
		],
		[
			'an entry of a class',
			Object.assign(new Closed(), { policies: [] }),
			`${ofEntry} must be a plain object, not one of a class`,
		],
		[
			'an entry of a class that defines isPrototypeOf',
			Object.assign(Object.create(Lookalike.prototype), { policies: [] }),
			`${ofEntry} must be a plain object, not one of a class`,
		],
		[
			'an unknown key that is not enumerable',
			{ policies: [hidden({ name: 'p' }, 'check', 'false')] },
			`${ofPolicy} has an unknown key "check"`,
		],
		[
			'an unknown key that is a symbol',
			{ policies: [], [Symbol('force')]: true },
			`${ofEntry} has an unknown key "Symbol(force)"`,
		],
		[
			'a policy of a class',
			{ policies: [new Closed()] },
			`${ofPolicy} must be a plain object, not one of a class`,
		],
		[
			'a policy of a class that defines isPrototypeOf',
			{ policies: [new Lookalike()] },
			`${ofPolicy} must be a plain object, not one of a class`,
		],
	])(
		'refuses %s, also in a model that a program wrote',
		(_case, rowSecurity, message) => {
			expect(() =>
				withRowSecurity(given, { employees: rowSecurity as PgRowSecurity }),
			).toThrow(new Error(message));
			expect(() => physical(direct({ rowSecurity }))).toThrow(
				new Error(message),
			);
		},
	);

	it.each<[string, (values: object) => object]>([
		['literals', (values) => values],
		[
			'objects without a prototype',
			(values) => Object.assign(Object.create(null), values),
		],
		['spreads', (values) => ({ ...values })],
		['parsed JSON', (values) => JSON.parse(JSON.stringify(values))],
		[
			'objects of another realm',
			(values) => runInNewContext(`(${JSON.stringify(values)})`),
		],
	])('accepts %s', (_case, make) => {
		const boundTo = make({ schema: 'app', objects: ['teams'] });
		const entry = make({
			policies: [make({ name: 'p', using: 'true', boundTo })],
			enabled: false,
		});
		expect(
			rowSecurityOf(
				withRowSecurity(given, make({ employees: entry })).model.getTable(
					'employees',
				),
			),
		).toEqual({
			policies: [
				{
					name: 'p',
					using: 'true',
					boundTo: { schema: 'app', objects: ['teams'] },
				},
			],
			enabled: false,
		});
	});

	it('keeps an entry that is not enumerable', () => {
		const entries = hidden({}, 'employees', { policies: [tenantRows] });
		expect(
			rowSecurityOf(
				withRowSecurity(given, entries).model.getTable('employees'),
			),
		).toEqual({ policies: [tenantRows] });
	});

	it('keeps the roles that it checked', () => {
		let reads = 0;
		const roles = Object.assign(['app_user'], {
			*[Symbol.iterator]() {
				yield reads++ === 0 ? 'app_user' : 7;
			},
		}) as string[];
		const secured = withRowSecurity(given, {
			employees: { policies: [{ name: 'p', roles }] },
		});
		expect(rowSecurityOf(secured.model.getTable('employees'))).toEqual({
			policies: [{ name: 'p', roles: ['app_user'] }],
		});
	});

	it('takes a key with the value undefined as an omitted one', () => {
		expect(
			rowSecurityOf(
				withRowSecurity(given, {
					badges: undefined,
					employees: {
						policies: [{ name: 'p', using: undefined, roles: undefined }],
						enabled: undefined,
					},
				} as never).model.getTable('employees'),
			),
		).toEqual({ policies: [{ name: 'p' }] });
	});
});

describe('a model that a program wrote', () => {
	const oldField = (field: string) =>
		`Table "employees" has the field ${field}, which dbsp no longer reads. Declare its row-level security with withRowSecurity() of @dbsp/adapter-pgsql: withRowSecurity(schema, { "employees": { policies: [...] } })`;
	const oldFields = [
		['rlsEnabled', { rlsEnabled: false }],
		['policies', { policies: [] }],
	] as const;

	it.each(oldFields)(
		'is refused with the field %s, whatever its value',
		(field, fields) => {
			const message = oldField(field);
			expect(() => physical(direct(fields))).toThrow(
				expect.objectContaining({ message: expect.stringContaining(message) }),
			);
		},
	);

	it.each(oldFields)(
		'is refused with the field %s in a comparison and by withRowSecurity',
		(field, fields) => {
			const refusal = new Error(oldField(field));
			const model = direct(fields);
			const valid = physical(source().model);
			const live = { ...valid, model };
			expect(() => compareSchemata(valid, live)).toThrow(refusal);
			expect(() =>
				withRowSecurity(
					{ ...source(), model },
					{ employees: { policies: [] } },
				),
			).toThrow(refusal);
		},
	);

	it('is accepted when the old fields have no value', () => {
		const model = physical(
			direct({ rlsEnabled: undefined, policies: undefined }),
		);
		expect(rowSecuritySql(generateDDL(model))).toEqual([]);
	});

	it.each([
		...oldFields.map(
			([field, fields]) =>
				[`the field ${field}`, fields, oldField(field)] as const,
		),
		[
			'an entry that is not valid',
			{ rowSecurity: { policies: [], force: true } },
			'The row-level security of table "employees" has an unknown key "force"',
		] as const,
	])(
		'is refused with %s by a query, a mutation and a helper, before any SQL',
		async (_case, fields, message) => {
			const query = vi.fn();
			const model = direct(fields);
			const orm = createOrm({
				schema: { ...source(), model },
				adapter: createPgAdapter({ query, connect: query } as never),
			});
			const refusal = expect.objectContaining({
				message: expect.stringContaining(message),
			});
			await expect(orm.select('employees').all()).rejects.toEqual(refusal);
			await expect(
				(async () =>
					orm.insert('employees').values({ id: 1, tenantId: 'a' }).execute())(),
			).rejects.toEqual(refusal);
			await expect(
				(async () => orm.tables.employees.indexes.list())(),
			).rejects.toEqual(refusal);
			expect(query).not.toHaveBeenCalled();
		},
	);

	it.each(oldFields)(
		'is refused with the field %s by compileInsert of an adapter that has the model',
		(field, fields) => {
			const adapter = createPgCompileOnlyAdapter({ model: direct(fields) });
			expect(() =>
				adapter.compileInsert({
					type: 'insert',
					table: 'employees',
					values: [{ id: 1, tenantId: 'a' }],
				} as never),
			).toThrow(
				expect.objectContaining({
					message: expect.stringContaining(oldField(field)),
				}),
			);
		},
	);

	it('is used by compileInsert of an adapter that has the model, when it has an entry', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: direct({ rowSecurity: { policies: [tenantRows] } }),
		});
		expect(
			adapter.compileInsert({
				type: 'insert',
				table: 'employees',
				values: [{ id: 1, tenantId: 'a' }],
			} as never).sql,
		).toBe('INSERT INTO employees (id, "tenantId") VALUES ($1, $2)');
	});

	it('is used by a query, a mutation and a helper when it has an entry', async () => {
		const sent: string[] = [];
		const query = vi.fn(async (sql: string | { text: string }) => {
			sent.push(typeof sql === 'string' ? sql : sql.text);
			const fields = sent.length === 1 ? [{ name: 'id', dataTypeID: 23 }] : [];
			return { rows: [], rowCount: 0, fields };
		});
		const orm = createOrm({
			schema: withRowSecurity(source(), {
				employees: { policies: [tenantRows] },
			}),
			adapter: createPgAdapter({ query, connect: query } as never),
		});
		expect(await orm.select('employees').columns(['id']).all()).toEqual([]);
		await orm.insert('employees').values({ id: 1, tenantId: 'a' }).execute();
		expect(await orm.tables.employees.indexes.list()).toEqual([]);
		expect(sent.slice(0, 2)).toEqual([
			'SELECT employees.id FROM employees',
			'INSERT INTO employees (id, "tenantId") VALUES ($1, $2)',
		]);
		expect(sent).toHaveLength(3);
	});

	it('is read by a query when it has an entry, also for another schema than the one of a policy', () => {
		const secured = withRowSecurity(source(), {
			employees: {
				policies: [
					{
						...tenantRows,
						boundTo: { schema: 'app', objects: ['table app.teams'] },
					},
				],
			},
		});
		const orm = createOrm({
			schema: secured,
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
		expect(
			orm.withSchema('other').select('employees').columns(['tenantId']).dump()
				.sql,
		).toBe('SELECT employees.tenant_id FROM other.employees');
	});
});

describe('the names of a physical model', () => {
	it('are the same with and without policies', () => {
		const secured = withRowSecurity(source(), {
			employees: { policies: [tenantRows] },
		});
		expect(physical(secured.model).inventory.entries).toEqual(
			physical(source().model).inventory.entries,
		);
	});

	it('let a policy and a CHECK of one table have the same name', () => {
		const model = direct({
			checkConstraints: [{ name: 'tenant_rows', expression: 'id > 0' }],
			rowSecurity: { policies: [tenantRows] },
		});
		expect(
			generateDDL(physical(model)).filter((sql) => sql.includes('tenant_rows')),
		).toEqual([
			'ALTER TABLE "app"."employees" ADD CONSTRAINT "tenant_rows" CHECK (id > 0);',
			`CREATE POLICY "tenant_rows" ON "app"."employees" AS PERMISSIVE FOR ALL USING (tenant_id = current_setting('app.tenant'));`,
		]);
	});
});

describe('a policy that uses objects of the schema it was read from', () => {
	const bound = withRowSecurity(source(), {
		employees: {
			policies: [
				{
					name: 'Team rows',
					using: 'app.known(tenant_id)',
					boundTo: { schema: 'app', objects: ['function app.known(text)'] },
				},
			],
		},
	});

	it('is refused for another schema, and created in its own', () => {
		expect(() => physical(bound.model, 'other')).toThrow(
			expect.objectContaining({
				name: 'PgSchemaBindingError',
				message: expect.stringContaining(
					'- policy "Team rows" of table "employees": function app.known(text)\n',
				),
			}),
		);
		expect(rowSecuritySql(generateDDL(physical(bound.model)))).toEqual([
			'ALTER TABLE "app"."employees" ENABLE ROW LEVEL SECURITY;',
			'CREATE POLICY "Team rows" ON "app"."employees" AS PERMISSIVE FOR ALL USING (app.known(tenant_id));',
		]);
	});

	it('leaves what the model itself says of that schema in the error', () => {
		const shared = {
			schema: 'app',
			uses: [
				{
					table: 'employees',
					check: 'known_id',
					objects: ['function app.known(integer)'],
				},
			],
		};
		const entry = rowSecurityOf(bound.model.getTable('employees'));
		const errorOf = (boundTo?: typeof shared) => {
			const model = Object.assign(
				direct({
					checkConstraints: [{ name: 'known_id', expression: 'app.known(id)' }],
					rowSecurity: entry,
				}),
				{ boundTo },
			);
			try {
				physical(model, 'other');
			} catch (error) {
				return error;
			}
			return undefined;
		};
		const ofPolicy = {
			table: 'employees',
			policy: 'Team rows',
			objects: ['function app.known(text)'],
		};
		expect(errorOf(shared)).toMatchObject({
			boundTo: shared,
			uses: [...shared.uses, ofPolicy],
		});
		expect(errorOf()).toMatchObject({
			boundTo: { schema: 'app', uses: [] },
			uses: [ofPolicy],
		});
	});
});
