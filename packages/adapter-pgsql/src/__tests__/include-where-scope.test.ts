import {
	and,
	caseWhen,
	createOrm,
	eq,
	exprRef,
	fn,
	fullTextSearch,
	InvalidOperationError,
	literal,
	plan as nativePlan,
	op,
	POSTGRESQL_CAPABILITIES,
	param,
	ref,
	schema,
} from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
/**
 * INCLUDE-WHERE-SCOPE regression tests.
 *
 * Bug: include({ join: 'inner', where: eq('project_id', 42) }) did not filter
 * root rows because the WHERE conditions from the include intent were dropped
 * in toJoinIncludeDecision() (plan-decision-extractor.ts).
 *
 * Fix: resolved include lowering retains the include WHERE and scopes it to
 * the joined range before SQL emission folds it into the root WHERE.
 */

import type { PlanReport } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const compileModel = schema({
	symbols: {
		id: 'integer',
		name: 'text',
		type: 'text',
		file_id: ref('files', { as: 'file' }),
	},
	files: { id: 'integer', project_id: 'integer' },
	posts: { id: 'integer', user_id: ref('users', { as: 'author' }) },
	users: { id: 'integer', active: 'boolean' },
}).model;

function compile(plan: PlanReport): {
	sql: string;
	parameters: readonly unknown[];
} {
	return createPgCompileOnlyAdapter({ model: compileModel }).compile(plan);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('INCLUDE-WHERE-SCOPE: include({ join, where }) filters root rows', () => {
	const employees = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			managerId: ref('users', {
				nullable: true,
				roles: { parent: 'manager', children: 'reports' },
			}),
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author' }),
			reviewerId: ref('users', { as: 'reviewer' }),
		},
		audit: { id: 'integer' },
	});
	const employeeAdapter = createPgCompileOnlyAdapter({
		model: employees.model,
	});
	const employeeOrm = createOrm({
		schema: employees,
		adapter: employeeAdapter,
	});
	const employeesJoin =
		'SELECT users.*, manager.id AS "manager.id", manager."managerId" AS "manager.managerId", manager.id AS __dbsp_presence_manager FROM users LEFT JOIN users AS manager ON users."managerId" = manager.id';

	it.each([
		[
			'a qualified comparison',
			op('=', exprRef('users.id'), param(5)),
			'users.id = $1',
			[5],
		],
		[
			'fullTextSearch',
			fullTextSearch({
				query: 'Ada',
				tableAlias: 'users',
				fields: [{ name: 'id', boost: 1 }],
			}),
			"users.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'id', query_string => $1))])",
			['Ada'],
		],
	] as const)(
		'resolves %s against the authored range of a self-join',
		(_name, where, filter, parameters) => {
			const { sql, params } = employeeOrm
				.select('users')
				.include('manager', { join: 'left', where })
				.dump();

			expect({ sql, params }).toEqual({
				sql: `${employeesJoin} WHERE ${filter}`,
				params: parameters,
			});
		},
	);

	it('keeps both qualified operands of a copied include predicate', () => {
		const query = employeeOrm.select('users').include('manager', {
			join: 'left',
			where: op(
				'AND',
				op('=', exprRef('users.id'), param(5)),
				op('=', exprRef('manager.id'), param(6)),
			),
		});
		const intent = { ...structuredClone(query.plan().intent), limit: 2 };
		const { sql, parameters } = employeeAdapter.compile(
			nativePlan(intent, employees.model),
		);

		expect({ sql, parameters }).toEqual({
			sql: `${employeesJoin} WHERE users.id = $1 AND manager.id = $2 LIMIT 2`,
			parameters: [5, 6],
		});
	});

	it('preserves the qualification of an ordinary condition inside CASE', () => {
		const { sql, params } = employeeOrm
			.select('users')
			.include('manager', {
				join: 'left',
				where: and(
					op(
						'=',
						caseWhen(eq('users.id', 1), exprRef('users.id')).else(literal(0)),
						param(5),
					),
					fn('abs', exprRef('users.id')).eq(6),
				),
			})
			.dump();

		expect({ sql, params }).toEqual({
			sql: `${employeesJoin} WHERE CASE WHEN manager.id = $1 THEN users.id ELSE 0 END = $2 AND abs(manager.id) = $3`,
			params: [1, 5, 6],
		});
	});

	it('resolves a logical table name to its sole visible include range', () => {
		const { sql, params } = employeeOrm
			.select('posts')
			.columns(['id'])
			.include('author', {
				join: 'left',
				select: { type: 'fields', fields: ['id'] },
				where: op('=', exprRef('users.id'), param(5)),
			})
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author FROM posts LEFT JOIN users AS author ON posts."authorId" = author.id WHERE author.id = $1',
			params: [5],
		});
	});

	it('reports invisible and ambiguous qualifiers in include predicates', () => {
		const author = (column: string) =>
			employeeOrm.select('posts').include('author', {
				join: 'left',
				where: op('=', exprRef(column), param(5)),
			});
		expect(() => author('audit.id').dump()).toThrow(
			/^WHERE qualifier 'audit' is not visible in this query\.$/,
		);
		expect(() =>
			author('users.id').include('reviewer', { join: 'left' }).dump(),
		).toThrow(
			/^WHERE qualifier 'users' is ambiguous between 'author', 'reviewer'\.$/,
		);
	});

	it('names include WHERE for invalid direct and nested predicate arguments', () => {
		const brand = Symbol.for('dbsp.predicate.v1');
		const predicate = op('=', exprRef('id'), param(5));
		const foreign = {
			[brand]: Reflect.get(predicate, brand),
			intent: 'foreign',
		};
		const query = employeeOrm.select('users');
		for (const include of [
			(where: never) => query.include('manager', { join: 'left', where }),
			(where: never) =>
				query.include('reports', {
					join: 'left',
					include: [{ relation: 'manager', join: 'left', where }],
				}),
		]) {
			expect(() => include(exprRef('id') as never)).toThrowError(
				new InvalidOperationError(
					'include where',
					'expected a PredicateRef; use unsafeAsPredicate() to assert a deliberate boolean expression',
				),
			);
			expect(() => include(foreign as never)).toThrowError(
				new InvalidOperationError(
					'include where',
					"predicate belongs to another @dbsp/core copy; reconstruct it with this copy's predicate factories",
				),
			);
		}
	});

	it.each([
		[
			op('=', exprRef('userProfiles.id'), param(5)),
			'user_profiles.id = $1',
			[5],
		],
		[
			fullTextSearch({
				query: 'Ada',
				tableAlias: 'userProfiles',
				fields: [{ name: 'id', boost: 1 }],
			}),
			"user_profiles.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'id', query_string => $1))])",
			['Ada'],
		],
	] as const)(
		'uses the emitted snake-case root qualifier in an include WHERE',
		(condition, filter, parameters) => {
			const profiles = schema({
				userProfiles: {
					id: { type: 'integer', primaryKey: true },
					managerId: ref('userProfiles', {
						nullable: true,
						roles: { parent: 'manager', children: 'reports' },
					}),
				},
			});
			const orm = createOrm({
				schema: profiles,
				adapter: createPgCompileOnlyAdapter({
					model: profiles.model,
					dbCasing: 'snake_case',
				}),
			});
			const { sql, params } = orm
				.select('userProfiles')
				.include('manager', { join: 'left', where: condition })
				.dump();

			expect({ sql, params }).toEqual({
				sql: `SELECT user_profiles.*, manager.id AS "manager.id", manager.manager_id AS "manager.managerId", manager.id AS __dbsp_presence_manager FROM user_profiles LEFT JOIN user_profiles AS manager ON user_profiles.manager_id = manager.id WHERE ${filter}`,
				params: parameters,
			});
		},
	);

	it('compiles WHERE clause from include with join:inner and simple eq condition', () => {
		// Reproduces: orm.select('symbols')
		//   .include('file', { join: 'inner', where: eq('project_id', 42) })
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'symbols',
				select: { type: 'fields', fields: ['id', 'name'] },
				include: [
					{
						relation: 'file',
						join: 'inner',
						where: {
							kind: 'comparison',
							field: 'project_id',
							operator: 'eq',
							value: 42,
						},
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// Must have a JOIN on the files table (deparser renders INNER JOIN as 'JOIN')
		expect(sql).toMatch(/\bjoin\b/i);
		expect(sql).not.toMatch(/left join/i); // must not be LEFT JOIN
		expect(sql).toMatch(/file/i);

		// Must have a WHERE clause filtering by project_id on the joined alias
		expect(sql).toMatch(/where/i);
		expect(sql).toMatch(/project_id\s*=\s*\$1/i); // single parameter, no double-consume
		expect(result.parameters).toContain(42);
	});

	it('compiles WHERE clause from include with join:left and eq condition', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'posts',
				select: { type: 'all' },
				include: [
					{
						relation: 'author',
						join: 'left',
						where: {
							kind: 'comparison',
							field: 'active',
							operator: 'eq',
							value: true,
						},
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// WHERE clause with active = $1
		expect(sql).toMatch(/where/i);
		expect(sql).toMatch(/active\s*=\s*\$1/i);
		expect(result.parameters).toContain(true);
	});

	it('produces no WHERE clause when include has no where condition', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'posts',
				select: { type: 'all' },
				include: [
					{
						relation: 'author',
						join: 'inner',
						// No where
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// JOIN present but no WHERE clause (join itself is the filter)
		expect(sql).toMatch(/join/i);
		expect(sql).not.toMatch(/\bwhere\b/i);
		expect(result.parameters).toHaveLength(0);
	});

	it('combines root-level WHERE and include WHERE correctly', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'symbols',
				select: { type: 'all' },
				where: {
					kind: 'comparison',
					field: 'type',
					operator: 'eq',
					value: 'function',
				},
				include: [
					{
						relation: 'file',
						join: 'inner',
						where: {
							kind: 'comparison',
							field: 'project_id',
							operator: 'eq',
							value: 7,
						},
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// Both conditions must appear
		expect(sql).toMatch(/project_id\s*=\s*\$/i);
		expect(sql).toMatch(/type\s*=\s*\$/i);
		// Both parameter values present
		expect(result.parameters).toContain(7);
		expect(result.parameters).toContain('function');
	});
});
