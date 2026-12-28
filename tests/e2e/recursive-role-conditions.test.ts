/**
 * A condition that crosses a recursive role tests every row the hierarchy
 * reaches from the starting row, on real PostgreSQL (#1706).
 *
 * Each case writes its graph and its expected rows out. The per-row form is
 * reached by adding, to the same condition, one that reads the starting row
 * and is always true (`sameTag`); every call checks the form the plan names.
 */
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	and,
	caseWhen,
	cast,
	createOrm,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gte,
	inArray,
	inSubquery,
	isNull,
	like,
	literal,
	ModelIRImpl,
	none,
	not,
	notExists,
	op,
	outerRef,
	param,
	planRecursive,
	ref,
	schema,
	some,
	subquery,
} from '@dbsp/core';
import type { RecursiveIntent, RelationIR, WhereIntent } from '@dbsp/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
	getTestAdapter,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'recursive_role_conditions_e2e';
const roles = {
	parent: 'manager',
	children: 'reports',
	ancestors: 'chain',
	descendants: 'allReports',
} as const;
const tables = {
	departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text', nullable: true },
		tag: 'text',
		active: 'boolean',
		data: { type: 'json', nullable: true },
		departmentId: ref('departments', { nullable: true, as: 'department' }),
		managerId: ref('employees', { nullable: true, roles }),
	},
	// The referenced key is unique and nullable, and is not the primary key.
	coded: {
		id: { type: 'integer', primaryKey: true },
		code: { type: 'integer', nullable: true, unique: true },
		tag: 'text',
		parentCode: ref('coded', {
			references: ['code'],
			nullable: true,
			roles,
		}),
	},
	// A column carries the default name of a role.
	people: {
		id: { type: 'integer', primaryKey: true },
		ancestors: 'text',
		parentId: ref('people', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
	bits: {
		id: { type: 'text', dbType: 'varbit', primaryKey: true },
		parentId: ref('bits', { nullable: true, roles }),
	},
	// The referenced key is a composite value.
	parts: {
		id: { type: 'integer', primaryKey: true },
		code: { type: 'text', dbType: 'part_code', unique: true },
		tag: 'text',
		parentCode: ref('parts', {
			references: ['code'],
			nullable: true,
			roles,
		}),
	},
	accounts: {
		id: { type: 'bigint', primaryKey: true },
		parentId: ref('accounts', { nullable: true, roles }),
	},
	settings: {
		key: { type: 'text', primaryKey: true },
		value: 'integer',
	},
	// The columns of employees, for an insert that copies its rows.
	hits: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text', nullable: true },
		tag: 'text',
		active: 'boolean',
		data: { type: 'json', nullable: true },
		departmentId: { type: 'integer', nullable: true },
		managerId: { type: 'integer', nullable: true },
	},
} as const;
const db = schema(tables);
const visibleDb = schema(tables, undefined, {
	defaultFilters: { employees: eq('active', true) },
});

type Any = any;
type Row = {
	id: number;
	manager?: number | null;
	name?: string | null;
	active?: boolean;
	department?: number | null;
};
type Orm = Awaited<ReturnType<typeof makeOrm>>;
async function makeOrm(from: typeof db = db) {
	return createOrm({
		schema: from,
		adapter: await getTestAdapter(),
	}).withSchema(SCHEMA);
}
let orm: Orm;
let visible: Orm;

async function load(rows: readonly Row[]) {
	await execInSchema(SCHEMA, 'TRUNCATE employees');
	const pool = await getTestPool();
	for (const row of rows)
		await pool.query(
			`INSERT INTO ${SCHEMA}.employees (id, name, active, manager_id, department_id, data) VALUES ($1, $2, $3, $4, $5, '{"a":1}')`,
			[
				row.id,
				row.name === undefined ? `n${row.id}` : row.name,
				row.active ?? true,
				row.manager ?? null,
				row.department ?? null,
			],
		);
}
/** 1 is the top; each following row reports to the one before it. */
const chain = (length: number, over: Record<number, Partial<Row>> = {}) =>
	Array.from({ length }, (_, i) => ({
		id: i + 1,
		manager: i === 0 ? null : i,
		...over[i + 1],
	}));

type Plan = {
	decisions: readonly { type: string; choice: string; id: string }[];
};
const RECURSIVE = ['one-level', 'recursive-set', 'recursive-per-row'];
const forms = (query: Any): string[] =>
	((query.dump().plan as Plan | undefined)?.decisions ?? [])
		.filter((d) => d.type === 'filter-strategy' && RECURSIVE.includes(d.choice))
		.map((d) => d.choice);
/** The form the SQL is written in: only the per-row walk carries a `hit`. */
const written = (query: Any): string => {
	const { sql } = query.dump();
	if (!/WITH RECURSIVE/.test(sql)) return 'one-level';
	return /, hit\) AS \(/.test(sql) ? 'recursive-per-row' : 'recursive-set';
};
const ids = async (query: Any): Promise<number[]> =>
	((await query.all()) as { id: number }[])
		.map((row) => row.id)
		.sort((a, b) => a - b);
/** The code and message PostgreSQL gives a query that dbsp compiled. */
const serverError = async (query: Any): Promise<unknown[]> => {
	const failure = (await query.all().then(
		() => undefined,
		(error: unknown) => error,
	)) as Any;
	const server = failure?.cause?.code ? failure.cause : failure;
	return [server?.code, server?.message];
};
const matching = (where: Any, from: Orm = orm) =>
	from.select('employees').where(where);

const sameTag = (): WhereIntent => eq('tag', outerRef('tag')) as WhereIntent;
/** The same condition in each form. */
const FORMS = [
	['recursive-set', (where: Any) => where],
	['recursive-per-row', (where: Any) => and(where, sameTag())],
] as const;
const quantified = (
	quantifier: 'some' | 'every' | 'none',
	relation: string,
	where: WhereIntent,
): WhereIntent =>
	({ kind: 'relationFilter', relation, mode: quantifier, where }) as Any;

beforeAll(async () => {
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE departments (id integer PRIMARY KEY, name text NOT NULL);
 INSERT INTO departments VALUES (1, 'x'), (2, 'y');
 CREATE TABLE employees (id integer PRIMARY KEY, name text, tag text NOT NULL DEFAULT 'k', active boolean NOT NULL DEFAULT true, data json, department_id integer, manager_id integer);
 CREATE TABLE coded (id integer PRIMARY KEY, code integer UNIQUE, tag text NOT NULL DEFAULT 'k', parent_code integer);
 CREATE TABLE people (id integer PRIMARY KEY, ancestors text NOT NULL, parent_id integer);
 CREATE TABLE bits (id varbit PRIMARY KEY, parent_id varbit);
 CREATE TYPE part_code AS (number integer, suffix text);
 CREATE TABLE parts (id integer PRIMARY KEY, code part_code UNIQUE, tag text NOT NULL DEFAULT 'k', parent_code part_code);
 CREATE TABLE accounts (id bigint PRIMARY KEY, parent_id bigint);
 CREATE TABLE settings (key text PRIMARY KEY, value integer NOT NULL);
 INSERT INTO settings VALUES ('wanted', 3);
 CREATE TABLE hits (LIKE employees INCLUDING ALL);
 CREATE TABLE units (org integer, id integer, tag text NOT NULL DEFAULT 'k', parent integer, name text);`,
	);
	orm = await makeOrm();
	visible = await makeOrm(visibleDb as typeof db);
});
afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

describe('every level of the hierarchy is tested', () => {
	beforeEach(() => load(chain(3)));

	it('A1, A2: some() reads every descendant and every ancestor', async () => {
		const e = orm.tables.employees as Any;
		expect(
			await ids(matching(some(e.allReports, (r: Any) => eq(r.id, 3)))),
		).toEqual([1, 2]);
		expect(await ids(matching(some(e.chain, (r: Any) => eq(r.id, 1))))).toEqual(
			[2, 3],
		);
	});

	it.each(FORMS)(
		'A3: the bound of 10 levels an include has does not apply (%s)',
		async (form, as) => {
			await load(chain(15));
			const e = orm.tables.employees as Any;
			for (const where of [
				exists('allReports', { where: as(eq('id', 15)) }),
				some(e.allReports, () => as(eq('id', 15))),
			]) {
				const query = matching(where);
				expect(forms(query)).toEqual([form]);
				expect(await ids(query)).toEqual([
					1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
				]);
			}
		},
	);

	const OWN_ROW =
		'the condition reads the reached row alone, so one recursive query from the rows that meet it serves every starting row';
	const perRow = (reason: string) =>
		`${reason}, so a recursive query runs from each starting row`;
	it.each([
		['like', () => like('name', 'n3'), OWN_ROW, [1, 2]],
		['is null', () => isNull('name'), OWN_ROW, [1, 2, 3]],
		['not', () => not(gte('id', 3)), OWN_ROW, [1]],
		['a list', () => inArray('id', [3, 9]), OWN_ROW, [1, 2]],
		[
			'an expression that is a column',
			() => eq(exprRef('id') as Any, 3),
			OWN_ROW,
			[1, 2],
		],
		[
			'a relation condition that tests nothing',
			() => and(eq('id', 3), quantified('every', 'reports', and() as Any)),
			OWN_ROW,
			[1, 2],
		],
		[
			'existsSubquery()',
			() => existsSubquery(subquery('settings').where(eq('value', 3)) as Any),
			perRow('the condition holds a subquery'),
			[1, 2, 3],
		],
		[
			'an operator written with op()',
			() => and(op('=', exprRef('id'), param(3)) as Any),
			perRow('the condition computes a value with an operator'),
			[1, 2],
		],
		[
			'an operator that computes a value',
			() => op('+', exprRef('id'), literal(1)).eq(4),
			perRow('the condition computes a value with an operator'),
			[1, 2],
		],
		[
			'a cast',
			() => cast(exprRef('id'), 'bigint').eq(3),
			perRow('the condition holds an expression (cast)'),
			[1, 2],
		],
		[
			'a subquery',
			() => inSubquery('id', subquery('settings').select('value')),
			perRow('the condition holds a subquery'),
			[1, 2],
		],
	] as const)(
		'A1: the form and the rows of a condition with %s',
		async (_name, where, reason, expected) => {
			await load(chain(4, { 4: { name: null } }));
			const query = matching(exists('allReports', { where: where() as Any }));
			expect(
				(query.dump().plan as Any).decisions
					.filter((d: Any) => RECURSIVE.includes(d.choice))
					.map((d: Any) => d.reasoning),
			).toEqual([`Relation 'allReports' is recursive: ${reason}`]);
			expect(written(query)).toBe(
				reason === OWN_ROW ? 'recursive-set' : 'recursive-per-row',
			);
			expect(await ids(query)).toEqual(expected);
		},
	);

	it('A7: an NQL condition inside a JSON value runs from each row', async () => {
		const pool = await getTestPool();
		await pool.query(
			`UPDATE ${SCHEMA}.employees SET data = '{"a":2}' WHERE id = 3`,
		);
		const query = orm.nql([
			"employees | where some(allReports, data->>'a' = '2')",
		] as Any);
		expect(forms(query)).toEqual(['recursive-per-row']);
		expect(await ids(query)).toEqual([1, 2]);
		const like = orm.nql([
			"employees | where some(allReports, data->>'a' like '2%')",
		] as Any);
		expect(forms(like)).toEqual(['recursive-per-row']);
		expect(await ids(like)).toEqual([1, 2]);
	});

	it('A4, A5: every() and none() see a row two levels below', async () => {
		const e = orm.tables.employees as Any;
		expect(
			await ids(matching(every(e.allReports, (r: Any) => eq(r.name, 'n2')))),
		).toEqual([3]);
		expect(
			await ids(matching(none(e.allReports, (r: Any) => eq(r.id, 3)))),
		).toEqual([3]);
	});

	it.each([
		['exists', () => exists('allReports', { where: eq('id', 3) }), [1, 2]],
		['notExists', () => notExists('allReports', { where: eq('id', 3) }), [3]],
		['dotted column', () => eq('allReports.id', 3), [1, 2]],
		[
			'run-time column reference',
			() => eq((orm.tables.employees as Any).allReports.id, 3),
			[1, 2],
		],
	] as const)('A6: %s', async (_name, where, expected) => {
		expect(await ids(matching(where()))).toEqual(expected);
	});

	it('A6: a joined range is read as the join gives it, not walked', async () => {
		const joined = (where: Any) =>
			orm
				.select('employees')
				.columns(['id'])
				.join('reports', { as: 'allReports' })
				.where(where) as Any;
		const named = joined(eq('allReports.id', 3));
		expect(forms(named)).toEqual([]);
		expect(await ids(named)).toEqual([2]);
		// A typed reference names the role, and the join follows another one.
		const typed = joined(eq((orm.tables.employees as Any).allReports.id, 3));
		expect(forms(typed)).toEqual(['recursive-set']);
		expect(await ids(typed)).toEqual([1, 2]);
	});

	it('A7: an NQL condition, also when it selects the rows an insert copies', async () => {
		expect(
			await ids(orm.nql(['employees | where some(allReports, id = 3)'] as Any)),
		).toEqual([1, 2]);
		const copy = async (from: Orm) => {
			await execInSchema(SCHEMA, 'TRUNCATE hits');
			await from
				.nql([
					'insert into hits from employees where some(allReports, id = 3)',
				] as Any)
				.run();
			return ids(orm.select('hits'));
		};
		expect(await copy(orm)).toEqual([1, 2]);
		await load(chain(3, { 1: { active: false } }));
		expect(await copy(visible)).toEqual([2]);
	});

	it('A7: an NQL condition that selects the rows an upsert copies', async () => {
		await execInSchema(SCHEMA, 'TRUNCATE hits');
		await orm
			.nql([
				'upsert into hits on id from employees where some(allReports, id = 3)',
			] as Any)
			.run();
		expect(await ids(orm.select('hits'))).toEqual([1, 2]);
	});

	it('A8: an update and a delete reach the rows the condition names', async () => {
		const below = () => exists('allReports', { where: eq('id', 3) });
		for (const [from, over] of [
			[orm, {}],
			[visible, { 2: { active: false } }],
		] as const) {
			await load(chain(3, over));
			await from
				.update('employees')
				.set({ name: 'changed' })
				.where(below())
				.execute();
			expect(await ids(matching(eq('name', 'changed')))).toEqual([1, 2]);
			await from.delete('employees').where(below()).execute();
			expect(await ids(orm.select('employees'))).toEqual([3]);
		}
	});

	it('A8: a delete guarded by a filtered read builder', async () => {
		await load(chain(3, { 2: { active: false } }));
		const guard = (from: Orm) =>
			existsSubquery(
				from
					.select('employees')
					.where(
						and(eq('id', 1), exists('allReports', { where: eq('id', 3) })),
					) as Any,
			);
		await orm.delete('employees').where(guard(visible)).execute();
		expect(await ids(orm.select('employees'))).toEqual([1, 2, 3]);
		await orm
			.delete('employees')
			.where(guard(visible.withoutDefaultFilters() as Orm))
			.execute();
		expect(await ids(orm.select('employees'))).toEqual([]);
	});

	it.each(FORMS)('A14: a table with a json column (%s)', async (form, as) => {
		const query = matching(exists('allReports', { where: as(eq('id', 3)) }));
		expect(forms(query)).toEqual([form]);
		expect(await ids(query)).toEqual([1, 2]);
	});

	it('A15: a condition that compares the reached row with the starting row', async () => {
		await load(
			chain(3, { 1: { name: 'a' }, 2: { name: 'b' }, 3: { name: 'a' } }),
		);
		const query = matching(
			exists('allReports', { where: eq('name', outerRef('name')) }),
		);
		expect(forms(query)).toEqual(['recursive-per-row']);
		expect(await ids(query)).toEqual([1]);
	});
});

it('refuses a oneRow condition that tests nothing under every on a recursive relation (#2011)', () => {
	const tested = quantified('every', 'allReports', {
		kind: 'and',
		oneRow: true,
		conditions: [{ kind: 'and', conditions: [] }],
	});
	expect(() => orm.select('employees').where(tested).dump()).toThrow(
		'A oneRow condition needs comparisons on columns named through the same relation path; write some(relation, condition) to test several conditions on one related row.',
	);
});

describe('cycles, filters and paths', () => {
	it('A9: no row of a cycle is its own descendant', async () => {
		await load([
			{ id: 1, manager: 3 },
			{ id: 2, manager: 1 },
			{ id: 3, manager: 2 },
		]);
		for (const id of [1, 2, 3])
			expect(
				await ids(matching(exists('allReports', { where: eq('id', id) }))),
			).toEqual([1, 2, 3].filter((other) => other !== id));
		expect(
			await ids(
				matching(exists('allReports', { where: eq('id', outerRef('id')) })),
			),
		).toEqual([]);
	});

	it('A9: a walk that meets a cycle ends', async () => {
		await load([
			{ id: 1, manager: 3 },
			{ id: 2, manager: 1 },
			{ id: 3, manager: 2 },
			{ id: 4, manager: 3 },
			{ id: 5 },
		]);
		const perRow = matching(
			exists('chain', { where: and(eq('id', 5), sameTag()) }),
		);
		expect(forms(perRow)).toEqual(['recursive-per-row']);
		expect(await ids(perRow)).toEqual([]);
		const set = matching(exists('allReports', { where: eq('id', 2) }));
		expect(forms(set)).toEqual(['recursive-set']);
		expect(await ids(set)).toEqual([1, 3]);
	});

	it('A10: a row the default filter rejects cuts the walk, at any level', async () => {
		await load(chain(3, { 2: { active: false } }));
		expect(
			await ids(
				matching(exists('allReports', { where: eq('id', 3) }), visible),
			),
		).toEqual([]);
		await load(chain(4, { 3: { active: false } }));
		const perRow = matching(
			exists('allReports', { where: and(eq('id', 4), sameTag()) }),
			visible,
		);
		expect(forms(perRow)).toEqual(['recursive-per-row']);
		expect(await ids(perRow)).toEqual([]);
	});

	it('A11: a role with segments around it, and two roles in one path', async () => {
		await load(chain(4, { 4: { department: 1 } }));
		const at = (path: string, id: number) =>
			ids(matching(exists(path, { where: eq('id', id) })));
		expect(await ids(matching(eq('allReports.department.name', 'x')))).toEqual([
			1, 2, 3,
		]);
		expect(await at('reports.allReports', 4)).toEqual([1, 2]);
		expect(await at('allReports.chain', 1)).toEqual([1, 2, 3]);
		expect(await at('allReports.chain', 3)).toEqual([1, 2, 3]);
	});

	it('A12: without a condition, the first level answers', async () => {
		// 3's only report is itself; 4 is its own manager and has another report.
		await load([
			{ id: 1 },
			{ id: 2, manager: 1 },
			{ id: 3, manager: 3 },
			{ id: 4, manager: 4 },
			{ id: 5, manager: 4 },
		]);
		const has = matching(exists('allReports'));
		expect(forms(has)).toEqual(['one-level']);
		expect(await ids(has)).toEqual([1, 4]);
		expect(await ids(matching(notExists('allReports')))).toEqual([2, 3, 5]);
		const e = orm.tables.employees as Any;
		expect(await ids(matching(some(e.allReports, () => and())))).toEqual([
			1, 4,
		]);
		expect(await ids(matching(none(e.allReports, () => and())))).toEqual([
			2, 3, 5,
		]);
		expect(await ids(matching(every(e.allReports, () => and())))).toEqual([
			1, 2, 3, 4, 5,
		]);
	});

	it('A12: a row whose only child has a NULL key has no descendant', async () => {
		await execInSchema(
			SCHEMA,
			`TRUNCATE coded; INSERT INTO coded (id, code, parent_code) VALUES (1, 10, NULL), (2, NULL, 10)`,
		);
		expect(await ids(orm.select('coded').where(exists('allReports')))).toEqual(
			[],
		);
		expect(
			await ids(orm.select('coded').where(notExists('allReports'))),
		).toEqual([1, 2]);
	});

	it.each(FORMS)(
		'A13: a visible CTE of the table name is the hierarchy that is walked (%s)',
		async (form, as) => {
			await load(chain(4));
			const within = (id: number) =>
				(orm as Any)
					.withCte('employees')
					.fromUnnest(
						{ id: [1, 2, 4], managerId: [null, 1, 3], tag: ['k', 'k', 'k'] },
						{ id: 'int4', managerId: 'int4', tag: 'text' },
					)
					.query((from: Any) =>
						from
							.select('employees')
							.columns(['id'])
							.where(exists('allReports', { where: as(eq('id', id)) })),
					);
			expect(written(within(2))).toBe(form);
			expect(await ids(within(2))).toEqual([1]);
			expect(await ids(within(4))).toEqual([]);
		},
	);

	it('A23: a role joined inside a predicate', async () => {
		await load(chain(4));
		const reports = (join: 'inner' | 'left', where: WhereIntent) =>
			ids(
				matching(
					exists('reports', { include: { allReports: { join } }, where }),
				),
			);
		expect(await reports('inner', eq('allReports.id', 4))).toEqual([1, 2]);
		expect(await reports('left', eq('allReports.id', 4))).toEqual([1, 2]);
		expect(await reports('left', eq('id', 4))).toEqual([3]);
		expect(await reports('inner', eq('id', 4))).toEqual([]);
		expect(await reports('left', isNull('allReports.id'))).toEqual([3]);
	});

	it('A23: a joined relation missing on a middle row does not end the walk', async () => {
		await load(chain(4, { 4: { department: 1 } }));
		const query = matching(
			exists('allReports', {
				include: { department: { join: 'inner' } },
				where: eq('department.name', 'x'),
			}),
		);
		expect(forms(query)).toEqual(['recursive-per-row']);
		expect(await ids(query)).toEqual([1, 2, 3]);
	});

	it('A26: a column named like the role is read on every reached row', async () => {
		const seed = () =>
			execInSchema(
				SCHEMA,
				`TRUNCATE people; INSERT INTO people VALUES (1, 'x', NULL), (2, 'b', 1), (3, 'c', 2)`,
			);
		await seed();
		const above = () => exists('ancestors', { where: eq('ancestors', 'x') });
		expect(await ids(orm.select('people').where(above()))).toEqual([2, 3]);
		await orm
			.update('people')
			.set({ ancestors: 'changed' })
			.where(above())
			.execute();
		expect(
			await ids(orm.select('people').where(eq('ancestors', 'changed'))),
		).toEqual([2, 3]);
		await seed();
		await orm.delete('people').where(above()).execute();
		expect(await ids(orm.select('people'))).toEqual([1]);
	});

	it('A25: a key PostgreSQL cannot hash works only without a recursive query', async () => {
		await execInSchema(
			SCHEMA,
			`TRUNCATE bits; INSERT INTO bits VALUES (B'01', NULL), (B'10', B'01')`,
		);
		expect(
			await orm
				.select('bits')
				.columns(['id'])
				.where(exists('allReports'))
				.all(),
		).toEqual([{ id: '01' }]);
		const query = orm
			.select('bits')
			.where(exists('allReports', { where: eq('id', '10') }));
		expect(written(query)).toBe('recursive-set');
		expect(await serverError(query)).toEqual([
			'0A000',
			'could not implement recursive UNION',
		]);
	});

	it.each(FORMS)(
		'a composite key with a NULL field is a key (%s)',
		async (form, as) => {
			await execInSchema(
				SCHEMA,
				`TRUNCATE parts; INSERT INTO parts (id, code, parent_code) VALUES (1, '(1,)', NULL), (2, '(2,)', '(1,)'), (3, '(3,)', '(2,)')`,
			);
			const parts = (where: Any) =>
				orm.select('parts').columns(['id']).where(where);
			expect(await ids(parts(exists('allReports')))).toEqual([1, 2]);
			const query = parts(exists('allReports', { where: as(eq('id', 3)) }));
			expect(written(query)).toBe(form);
			expect(await ids(query)).toEqual([1, 2]);
		},
	);
});

describe('A19: named graphs, both forms, both directions', () => {
	const SELF: Row[] = [
		{ id: 1, manager: 1, name: 'p' },
		{ id: 2, manager: 1, name: 'p' },
		{ id: 3, manager: 2, name: 'q' },
	];
	const PAIR: Row[] = [
		{ id: 1, manager: 2, name: 'p' },
		{ id: 2, manager: 1, name: 'q' },
		{ id: 3, manager: 2, name: 'q' },
	];
	const UNKNOWN: Row[] = [
		{ id: 1, name: 'p' },
		{ id: 2, manager: 1, name: null },
		{ id: 3, manager: 2, name: 'p' },
		{ id: 4, manager: 1, name: 'p' },
	];
	const FILTERED: Row[] = [
		{ id: 1, name: 'p' },
		{ id: 2, manager: 1, name: 'q', active: false },
		{ id: 3, manager: 2, name: 'p' },
		{ id: 4, manager: 3, name: 'p' },
	];
	// [graph, rows, filtered, role, some name = 'p', every, none]
	const CASES: readonly [
		string,
		Row[],
		boolean,
		string,
		number[],
		number[],
		number[],
	][] = [
		['own parent', SELF, false, 'allReports', [1], [3], [2, 3]],
		['own parent', SELF, false, 'chain', [2, 3], [1, 2, 3], [1]],
		['two-row cycle', PAIR, false, 'allReports', [2], [3], [1, 3]],
		['two-row cycle', PAIR, false, 'chain', [2, 3], [2], [1]],
		['NULL condition', UNKNOWN, false, 'allReports', [1, 2], [2, 3, 4], [3, 4]],
		['NULL condition', UNKNOWN, false, 'chain', [2, 3, 4], [1, 2, 4], [1]],
		['filtered row', FILTERED, true, 'allReports', [3], [1, 3, 4], [1, 4]],
		['filtered row', FILTERED, true, 'chain', [4], [1, 3, 4], [1, 3]],
	];
	it.each(
		CASES.flatMap((c) =>
			FORMS.map((f) => [c[0], c[3], f[0], c, f[1]] as const),
		),
	)(
		'%s, %s, %s',
		async (_graph, role, form, [, rows, filtered, , yes, all, no], as) => {
			await load(rows);
			for (const [quantifier, expected] of [
				['some', yes],
				['every', all],
				['none', no],
			] as const) {
				const query = matching(
					quantified(quantifier, role, as(eq('name', 'p'))),
					filtered ? visible : orm,
				);
				expect(forms(query)).toEqual([form]);
				expect(written(query)).toBe(form);
				expect([quantifier, await ids(query)]).toEqual([quantifier, expected]);
			}
		},
	);

	it.each(FORMS)('unique nullable key (%s)', async (form, as) => {
		await execInSchema(
			SCHEMA,
			`TRUNCATE coded; INSERT INTO coded (id, code, parent_code) VALUES (1, 10, NULL), (2, NULL, 10), (3, 30, 10)`,
		);
		const at = async (role: string, id: number) => {
			const query = orm
				.select('coded')
				.where(exists(role, { where: as(eq('id', id)) }));
			expect(forms(query)).toEqual([form]);
			expect(written(query)).toBe(form);
			return ids(query);
		};
		expect(await at('allReports', 3)).toEqual([1]);
		expect(await at('allReports', 2)).toEqual([]);
		expect(await at('chain', 1)).toEqual([2, 3]);
	});

	const units = () => {
		const column = (name: string, nullable = false) => ({
			name,
			type: 'integer' as const,
			nullable,
		});
		const role = (name: string, direction: 'up' | 'down'): RelationIR =>
			({
				name,
				source: 'units',
				target: 'units',
				type: 'hasMany',
				foreignKey: ['org', 'parent'],
				sourceKey: ['org', 'id'],
				targetKey: ['org', 'id'],
				recursive: { direction, maxDepth: 10, through: 'below' },
			}) as unknown as RelationIR;
		return new ModelIRImpl(
			new Map([
				[
					'units',
					{
						name: 'units',
						primaryKey: ['org', 'id'],
						foreignKeys: [],
						indexes: [],
						columns: [
							column('org', true),
							column('id'),
							column('parent', true),
							{ name: 'tag', type: 'text', nullable: false },
							{ name: 'name', type: 'text', nullable: true },
						],
					} as Any,
				],
			]),
			new Map([
				['units.below', role('below', 'down')],
				['units.above', role('above', 'up')],
			]),
		);
	};
	const unitsOrm = async () =>
		createOrm({
			model: units(),
			adapter: createPgAdapter(await getTestPool()),
		} as Any).withSchema(SCHEMA) as Any;
	it.each(FORMS)('two-column key, also partly NULL (%s)', async (form, as) => {
		// The same ids in two groups; the last row of each has a NULL component.
		await execInSchema(
			SCHEMA,
			`TRUNCATE units; INSERT INTO units (org, id, parent, name) VALUES
 (1, 1, NULL, 'top'), (1, 2, 1, 'mid'), (1, 3, 2, 'low'), (2, 1, NULL, 'other'), (2, 2, 1, 'far'), (1, NULL, 2, 'part')`,
		);
		const both = await unitsOrm();
		const at = async (role: string, name: string) => {
			const query = both
				.select('units')
				.where(exists(role, { where: as(eq('name', name)) }));
			expect(forms(query)).toEqual([form]);
			expect(written(query)).toBe(form);
			return ((await query.all()) as { name: string }[])
				.map((row) => row.name)
				.sort();
		};
		expect(await at('below', 'low')).toEqual(['mid', 'top']);
		expect(await at('below', 'far')).toEqual(['other']);
		expect(await at('below', 'part')).toEqual([]);
		expect(await at('above', 'top')).toEqual(['low', 'mid', 'part']);
	});

	it('A22: a two-column key grouped by its columns', async () => {
		await execInSchema(
			SCHEMA,
			`TRUNCATE units; INSERT INTO units (org, id, parent, name) VALUES (1, 1, NULL, 'a'), (1, 2, 1, 'b'), (1, 3, 2, 'c'), (2, 1, NULL, 'd')`,
		);
		const query = (await unitsOrm())
			.select('units')
			.columns(['org', 'id'])
			.groupBy(['org', 'id'])
			.having(exists('below', { where: eq('id', 3) }))
			.orderBy('id');
		expect(query.dump().params).toEqual([3]);
		expect(query.dump().sql).toBe(
			`SELECT units.org, units.id FROM ${SCHEMA}.units GROUP BY units.org, units.id HAVING EXISTS (SELECT 1 FROM (WITH RECURSIVE units_exists_0_walk(key_1, key_2, link_1, link_2) AS (SELECT units_exists_0.org, units_exists_0.id, units_exists_0.org, units_exists_0.parent FROM ${SCHEMA}.units AS units_exists_0 WHERE units_exists_0.org IS DISTINCT FROM NULL AND units_exists_0.id IS DISTINCT FROM NULL AND units_exists_0.id = $1 UNION SELECT units_exists_0_walk.key_1, units_exists_0_walk.key_2, units_exists_0_step.org, units_exists_0_step.parent FROM units_exists_0_walk JOIN ${SCHEMA}.units AS units_exists_0_step ON units_exists_0_step.org = units_exists_0_walk.link_1 AND units_exists_0_step.id = units_exists_0_walk.link_2 WHERE units_exists_0_step.org IS DISTINCT FROM NULL AND units_exists_0_step.id IS DISTINCT FROM NULL) SELECT units_exists_0_walk.* FROM units_exists_0_walk) AS units_exists_0_walk WHERE units_exists_0_walk.link_1 = units.org AND units_exists_0_walk.link_2 = units.id AND (units_exists_0_walk.key_1 IS DISTINCT FROM units.org OR units_exists_0_walk.key_2 IS DISTINCT FROM units.id)) ORDER BY units.id ASC`,
		);
		expect(await query.all()).toEqual([
			{ org: 1, id: 1 },
			{ org: 1, id: 2 },
		]);
	});

	it('A20: both forms agree on random graphs from a fixed seed', async () => {
		let state = 1706;
		const random = () => {
			state = (state * 1103515245 + 12345) % 2147483648;
			return state / 2147483648;
		};
		let matches = 0;
		for (let graph = 0; graph < 12; graph++) {
			const size = 3 + Math.floor(random() * 5);
			await load(
				Array.from({ length: size }, (_, i) => ({
					id: i + 1,
					manager: random() < 0.15 ? null : 1 + Math.floor(random() * size),
					name: random() < 0.2 ? null : random() < 0.4 ? 'p' : 'q',
					active: random() < 0.85,
				})),
			);
			for (const role of ['allReports', 'chain'])
				for (const quantifier of ['some', 'every', 'none'] as const) {
					const [set, perRow] = await Promise.all(
						FORMS.map(([, as]) =>
							ids(
								matching(
									quantified(quantifier, role, as(eq('name', 'p'))),
									visible,
								),
							),
						),
					);
					expect(perRow).toEqual(set);
					matches += set!.length;
				}
		}
		expect(matches).toBeGreaterThan(50);
	});
});

describe('every position that accepts a condition', () => {
	const below3 = () => exists('allReports', { where: eq('id', 3) });
	// 4 reports to 1; 5 is its own manager.
	const GROUPED: Row[] = [
		{ id: 1 },
		{ id: 2, manager: 1 },
		{ id: 3, manager: 2 },
		{ id: 4, manager: 1 },
		{ id: 5, manager: 5 },
	];
	beforeEach(() => load(GROUPED));

	it('A22: CASE WHEN and the body of an existsSubquery', async () => {
		expect(
			await orm
				.select('employees')
				.columns([
					'id',
					caseWhen(below3(), literal(1)).else(literal(0)).as('above'),
				])
				.orderBy('id')
				.all(),
		).toEqual([
			{ id: 1, above: 1 },
			{ id: 2, above: 1 },
			{ id: 3, above: 0 },
			{ id: 4, above: 0 },
			{ id: 5, above: 0 },
		]);
		const body = (id: number) =>
			existsSubquery(
				orm.select('employees').where(and(eq('id', id), below3())) as Any,
			);
		expect(await ids(matching(body(1)))).toEqual([1, 2, 3, 4, 5]);
		expect(await ids(matching(body(4)))).toEqual([]);
	});

	it('A22: an aggregate FILTER counts the rows of its group', async () => {
		const rows = await orm
			.select('employees')
			.columns([
				'managerId',
				fn('count', exprRef('id')).filter(below3()).as('n'),
			])
			.groupBy(['managerId'])
			.orderBy('managerId')
			.all();
		expect((rows as Any[]).map((r) => [r.managerId, Number(r.n)])).toEqual([
			[1, 1],
			[2, 0],
			[5, 0],
			[null, 1],
		]);
	});

	const CONDITIONS = [
		[
			'some descendants',
			() =>
				some((orm.tables.employees as Any).allReports, (r: Any) => eq(r.id, 3)),
			[1, 2],
		],
		[
			'some ancestors',
			() => some((orm.tables.employees as Any).chain, (r: Any) => eq(r.id, 1)),
			[2, 3, 4],
		],
		['exists ancestors', () => exists('chain'), [2, 3, 4]],
		['exists descendants', () => exists('allReports'), [1, 2]],
	] as const;
	it.each(CONDITIONS)(
		'A22: grouped by the key, %s in HAVING, SELECT and ORDER BY',
		async (_name, where, expected) => {
			const grouped = (keys: string[]) =>
				orm.select('employees').groupBy(keys as Any) as Any;
			expect(
				await ids(grouped(['id']).columns(['id']).having(where())),
			).toEqual(expected);
			expect(
				await ids(grouped(['id', 'name']).columns(['id']).having(where())),
			).toEqual(expected);
			const flag = () => caseWhen(where(), literal(0)).else(literal(1));
			const matches = expected as readonly number[];
			expect(
				await grouped(['id'])
					.columns(['id', flag().as('other')])
					.orderBy('id')
					.all(),
			).toEqual(
				[1, 2, 3, 4, 5].map((id) => ({
					id,
					other: matches.includes(id) ? 0 : 1,
				})),
			);
			const ordered = (await grouped(['id'])
				.columns(['id'])
				.orderBy(flag())
				.orderBy('id', 'desc')
				.all()) as { id: number }[];
			expect(ordered.map((row) => row.id)).toEqual([
				...[5, 4, 3, 2, 1].filter((id) => matches.includes(id)),
				...[5, 4, 3, 2, 1].filter((id) => !matches.includes(id)),
			]);
		},
	);

	it('R2: a group that does not determine the starting row is refused by PostgreSQL', async () => {
		const query = orm
			.select('employees')
			.columns(['managerId'])
			.groupBy(['managerId'])
			.having(exists('chain'));
		expect(() => query.dump()).not.toThrow();
		expect(await serverError(query)).toEqual([
			'42803',
			'subquery uses ungrouped column "employees.id" from outer query',
		]);
	});

	it('A24: the start of a traversal', async () => {
		const adapter = await getTestAdapter();
		const plan = planRecursive(
			{
				type: 'recursive',
				cteName: 'walk',
				start: {
					from: 'employees',
					nodeIdExpr: { kind: 'column', name: 'id' },
					where: below3(),
				},
				traversal: {
					kind: 'adjacency',
					nodeTable: 'employees',
					nodeId: 'id',
					parentId: 'managerId',
					direction: 'descendants',
				},
				maxDepth: 3,
				track: { depth: {} },
			} as RecursiveIntent,
			db.model,
		);
		expect(plan.decisions.map((decision) => decision.choice)).toContain(
			'recursive-set',
		);
		const walk = adapter.compileRecursive<{ id: number; __depth: number }>(
			plan,
			db.model,
			{ schemaName: SCHEMA },
		);
		const rows = await adapter.execute(walk);
		expect(
			rows
				.filter((row) => row.__depth === 1)
				.map((row) => row.id)
				.sort(),
		).toEqual([1, 2]);
	});

	it('A24: the base of a recursive query', async () => {
		const cte = 'walk' as Any;
		const rows = await (orm as Any)
			.recursive(cte, {
				base: orm.select('employees').columns(['id']).where(below3()),
				step: (orm as Any).select(cte).columns(['id']).where(eq('id', 0)),
				unionAll: false,
			})
			.all();
		expect(rows.map((row: Any) => row.id).sort()).toEqual([1, 2]);
	});

	it.each([
		['recursive-set', () => eq('id', 3)],
		['recursive-per-row', () => eq(fn('abs', exprRef('id')), 3)],
	] as const)(
		'a batch whose keys are narrower than the ones of the table (%s)',
		async (form, where) => {
			await execInSchema(
				SCHEMA,
				'TRUNCATE accounts; INSERT INTO accounts VALUES (1, NULL), (2, 1), (3, 2)',
			);
			const batch = () =>
				(orm as Any).from(
					(orm as Any).batchValues(
						[
							[1, 2, 3],
							[null, 1, 2],
						],
						['id', 'parentId'],
						['int4', 'int4'],
						{ alias: 'accounts' },
					),
				);
			const query = batch().where(
				exists('allReports', { where: where() as Any }),
			);
			expect(written(query)).toBe(form);
			expect(await ids(query)).toEqual([1, 2]);
		},
	);

	it('A24: the ON of a manual join', async () => {
		const rows = (await orm
			.select('departments')
			.columns(['name', exprRef('e.id').as('id')] as Any)
			.join('employees', {
				as: 'e',
				on: and(gte('e.id', 1), eq('e.allReports.id', 3)),
			} as Any)
			.where(eq('departments.id', 1))
			.all()) as Any[];
		expect(rows.map((row) => row.id).sort()).toEqual([1, 2]);
	});

	it('A24: the guard of an upsert and of a batch update', async () => {
		for (const id of [1, 4])
			await orm
				.upsert('employees')
				.values({ id, tag: 'k', active: true, name: 'new' } as Any)
				.onConflict(['id'])
				.doUpdate({ name: 'upserted' } as Any, below3())
				.execute();
		expect(await ids(matching(eq('name', 'upserted')))).toEqual([1]);
		await orm
			.update('employees')
			.batchSet('id', [
				{ id: 1, name: 'batch' },
				{ id: 2, name: 'batch' },
				{ id: 4, name: 'batch' },
			] as Any)
			.where(below3())
			.execute();
		expect(await ids(matching(eq('name', 'batch')))).toEqual([1, 2]);
	});
});
