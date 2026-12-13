import {
	createOrm,
	exprRef,
	fullTextSearch,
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
	});
	const employeeOrm = createOrm({
		schema: employees,
		adapter: createPgCompileOnlyAdapter({ model: employees.model }),
	});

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
				sql: `SELECT users.*, manager.id AS "manager.id", manager."managerId" AS "manager.managerId", manager.id AS __dbsp_presence_manager FROM users LEFT JOIN users AS manager ON users."managerId" = manager.id WHERE ${filter}`,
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
