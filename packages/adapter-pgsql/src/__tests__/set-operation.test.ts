/**
 * Tests for adapter.compileSetOperation — a set operation compiles into one
 * tree, its right operand's parameters shifted in the tree (ADR 0012).
 */

import {
	batchValues,
	cast,
	createOrm,
	eq,
	exprRef,
	fn,
	literal,
	nqlRaw,
	param,
	type QueryIntent,
	ref,
	schema,
	star as starExpr,
} from '@dbsp/core';
import { compile } from '@dbsp/nql';
import type {
	CompiledNqlQuery,
	CompiledQuery,
	Dump,
	SetOperationIntent,
} from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { builtShape, parsedShape } from './statement-shape.js';

// ---------------------------------------------------------------------------
// Test schema: departments → employees (1:N)
// ---------------------------------------------------------------------------
const testSchema = schema({
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		budget: { type: 'decimal', nullable: true },
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		departmentId: ref('departments', {
			onDelete: 'CASCADE',
			inverse: 'employees',
		}),
		salary: 'decimal',
		active: 'boolean',
	},
});

/**
 * NQL → SQL via adapter.compileSetOperation (full pipeline).
 */
function setOpToSQL(nql: string): {
	sql: string;
	parameters: readonly unknown[];
} {
	const compiled = compile(nql, testSchema.model);
	if (!compiled.success) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	if (compiled.ast?.setOperation) {
		return createPgCompileOnlyAdapter().compileSetOperation(
			compiled.ast.setOperation,
			testSchema.model,
		);
	}
	throw new Error('NQL compilation produced no set operation');
}

function adapterSetOpToSQLWithParams(
	nql: string,
	params: Readonly<Record<string, unknown>>,
): {
	sql: string;
	parameters: readonly unknown[];
} {
	const compiled = compile(nql, testSchema.model, undefined, { params });
	if (!compiled.success || !compiled.ast?.setOperation) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const adapter = createPgCompileOnlyAdapter();
	return adapter.compileSetOperation(
		compiled.ast.setOperation,
		testSchema.model,
		{},
	);
}

function adapterNqlBundleToSQL(nql: string): {
	sql: string;
	parameters: readonly unknown[];
} {
	const compiled = compile(nql, testSchema.model);
	if (!compiled.success || !compiled.ast) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(compiled.ast, { model: testSchema.model });
	return {
		sql: normalizeSQL(result.sql),
		parameters: result.parameters,
	};
}

function boundSetOpBundleToSQL(
	op: 'union' | 'intersect' | 'except',
	schemaName: string,
): {
	sql: string;
	parameters: readonly unknown[];
} {
	const bindingQuery: QueryIntent = {
		type: 'select',
		from: 'employees',
		select: { type: 'fields', fields: ['id'] },
		where: {
			kind: 'comparison',
			field: 'active',
			operator: 'eq',
			value: true,
		},
	};
	const bundle: CompiledNqlQuery = {
		setOperation: {
			kind: 'setOperation',
			op,
			all: false,
			left: {
				type: 'select',
				from: 'employees',
				select: { type: 'fields', fields: ['id'] },
				where: {
					kind: 'in',
					field: 'id',
					subquery: {
						type: 'select',
						from: 'active_employees',
						select: { type: 'fields', fields: ['id'] },
					},
				},
			},
			right: {
				type: 'select',
				from: 'departments',
				select: { type: 'fields', fields: ['id'] },
			},
		},
		bindings: new Map([['active_employees', bindingQuery]]),
	};
	const adapter = createPgCompileOnlyAdapter();
	return adapter.compile(bundle, { model: testSchema.model, schemaName });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('compileSetOperation', () => {
	describe('simple set operations', () => {
		it('compiles UNION', () => {
			const result = setOpToSQL(
				'employees | select name | union (departments | select name)',
			);
			const normalized = normalizeSQL(result.sql);
			expect(normalized).toBe(
				'select employees.name from employees union select departments.name from departments',
			);
			expect(result.parameters).toEqual([]);
		});

		it('compiles UNION ALL', () => {
			const result = setOpToSQL(
				'employees | select name | union all (departments | select name)',
			);
			const normalized = normalizeSQL(result.sql);
			expect(normalized).toContain('union all');
			expect(result.parameters).toEqual([]);
		});

		it('compiles INTERSECT', () => {
			const result = setOpToSQL(
				'employees | select name | intersect (departments | select name)',
			);
			const normalized = normalizeSQL(result.sql);
			expect(normalized).toContain('intersect');
			expect(result.parameters).toEqual([]);
		});

		it('compiles EXCEPT', () => {
			const result = setOpToSQL(
				'employees | select name | except (departments | select name)',
			);
			const normalized = normalizeSQL(result.sql);
			expect(normalized).toContain('except');
			expect(result.parameters).toEqual([]);
		});
	});

	describe('parameter renumbering', () => {
		it('renumbers right-side parameters when left has params', () => {
			const result = setOpToSQL(
				'employees | where salary > 50000 | select name | union (employees | where salary < 30000 | select name)',
			);
			// Left has $1 (50000), right has $1 (30000) → must become $2
			expect(result.parameters).toEqual([50000, 30000]);
			// Verify the right side uses $2
			expect(result.sql).toContain('$1');
			expect(result.sql).toContain('$2');
		});

		it('merges parameters from both sides correctly', () => {
			const result = setOpToSQL(
				'employees | where active = true | select name | except (employees | where active = false | select name)',
			);
			expect(result.parameters).toEqual([true, false]);
		});

		for (const op of ['union', 'intersect', 'except'] as const) {
			it(`binds explicit NQL param nodes through ${op.toUpperCase()} leaves`, () => {
				const fieldRefShaped = { kind: 'fieldRef', column: 'name' };
				const result = adapterSetOpToSQLWithParams(
					`employees | where name = :left | select name | ${op} (employees | where name = :right | select name)`,
					{ left: fieldRefShaped, right: null },
				);
				const normalized = normalizeSQL(result.sql);

				expect(normalized).toContain('employees.name = $1');
				expect(normalized).toContain('employees.name = $2');
				expect(normalized).not.toContain('employees.name = employees.name');
				expect(normalized).not.toContain('employees.name = null');
				expect(result.parameters).toEqual([fieldRefShaped, null]);
			});
		}

		for (const op of ['union', 'intersect', 'except'] as const) {
			it(`keeps bound CTE set-operation ${op.toUpperCase()} leaves unqualified under schema scoping`, () => {
				const result = boundSetOpBundleToSQL(op, 'tenant_set');
				const normalized = normalizeSQL(result.sql);

				expect(normalized).toContain('with active_employees as (');
				expect(normalized).toContain('from tenant_set.employees');
				expect(normalized).toContain('from active_employees as');
				expect(normalized).not.toContain('from tenant_set.active_employees');
				expect(result.parameters).toEqual([true]);
			});
		}

		for (const op of ['union', 'intersect', 'except'] as const) {
			it(`compiles binding-final left leaf through ${op.toUpperCase()}`, () => {
				const result = adapterNqlBundleToSQL(
					`employees | select name | bind employee_names
employee_names | select name | ${op} (departments | select name)`,
				);

				expect(result.sql).toContain('with employee_names as (');
				expect(result.sql).toContain('from employee_names');
				expect(result.parameters).toEqual([]);
			});

			it(`compiles binding-final inline right leaf through ${op.toUpperCase()}`, () => {
				const result = adapterNqlBundleToSQL(
					`employees | select name | bind employee_names
departments | select name | ${op} (employee_names | select name)`,
				);

				expect(result.sql).toContain('with employee_names as (');
				expect(result.sql).toContain('from employee_names');
				expect(result.parameters).toEqual([]);
			});
		}

		it('compiles a bound set-operation leaf whose source is another binding', () => {
			const result = adapterNqlBundleToSQL(
				`employees | select name | bind employee_names
employee_names | select name | bind projected_names
departments | select name | union projected_names`,
			);

			expect(result.sql).toContain('with employee_names as (');
			expect(result.sql).toContain('projected_names as (select');
			expect(result.sql).toContain('from employee_names');
			expect(result.parameters).toEqual([]);
		});

		it('compiles binding-final leaves recursively inside nested set operations', () => {
			const result = adapterNqlBundleToSQL(
				`employees | select name | bind employee_names
departments | select name | union (employee_names | select name | except (departments | select name))`,
			);

			expect(result.sql).toContain('with employee_names as (');
			expect(result.sql).toContain('union');
			expect(result.sql).toContain('except');
			expect(result.sql).toContain('from employee_names');
			expect(result.parameters).toEqual([]);
		});

		it('handles no parameters on either side', () => {
			const result = setOpToSQL(
				'employees | select name | union (departments | select name)',
			);
			expect(result.parameters).toEqual([]);
		});
	});

	describe('nested set operations', () => {
		it('compiles A UNION (B INTERSECT C) via nested parentheses', () => {
			const result = setOpToSQL(
				'employees | select name | union (departments | select name | intersect (departments | select name))',
			);
			const normalized = normalizeSQL(result.sql);
			// Should produce nested structure: (A) UNION ((B) INTERSECT (C))
			expect(normalized).toContain('union');
			expect(normalized).toContain('intersect');
		});

		it('renumbers parameters across nested operations', () => {
			const result = setOpToSQL(
				'employees | where salary > 50000 | select name | union (employees | where salary < 30000 | select name | except (employees | where salary = 40000 | select name))',
			);
			// Three parameter sets should be merged: $1=50000, $2=30000, $3=40000
			expect(result.parameters).toEqual([50000, 30000, 40000]);
			expect(result.sql).toContain('$1');
			expect(result.sql).toContain('$2');
			expect(result.sql).toContain('$3');
		});
	});

	describe('through adapter.compileSetOperation', () => {
		it('compiles a manually built set operation', () => {
			const adapter = createPgCompileOnlyAdapter();

			// Manually build a simple set operation intent
			const leftQuery: QueryIntent = {
				type: 'select',
				from: 'employees',
				select: { type: 'fields', fields: ['name'] },
			};
			const rightQuery: QueryIntent = {
				type: 'select',
				from: 'departments',
				select: { type: 'fields', fields: ['name'] },
			};
			const setOp: SetOperationIntent = {
				kind: 'setOperation',
				op: 'union',
				all: false,
				left: leftQuery,
				right: rightQuery,
			};

			const result = adapter.compileSetOperation(setOp, testSchema.model);
			expect(result.sql).toBe(
				'SELECT employees.name FROM employees UNION SELECT departments.name FROM departments',
			);
			expect(result.parameters).toEqual([]);
			expect(result.columnMetadata?.size).toBe(0);
		});

		it('converts through nested set operations when every branch agrees on a js read type (#352)', () => {
			const jsSchema = schema({
				events: {
					id: { type: 'integer', primaryKey: true },
					sequence: { type: 'bigint', js: 'bigint' },
				},
			});
			const adapter = createPgCompileOnlyAdapter();
			const setOp: SetOperationIntent = {
				kind: 'setOperation',
				op: 'union',
				all: false,
				left: {
					type: 'select',
					from: 'events',
					select: { type: 'fields', fields: ['sequence'] },
				},
				right: {
					type: 'select',
					from: 'events',
					select: { type: 'fields', fields: ['sequence'] },
				},
			};

			const metadata = [
				[
					'sequence',
					{
						table: 'events',
						column: 'sequence',
						readFamily: 'bigint',
						js: 'bigint',
					},
				],
			];
			expect([
				...(adapter.compileSetOperation(setOp, jsSchema.model).columnMetadata ??
					[]),
			]).toEqual(metadata);
			const nested: SetOperationIntent = {
				kind: 'setOperation',
				op: 'except',
				all: false,
				left: setOp,
				right: setOp.right,
			};
			expect(adapter.compileSetOperation(nested, jsSchema.model).sql).toBe(
				'(SELECT events.sequence FROM events UNION SELECT events.sequence FROM events) EXCEPT SELECT events.sequence FROM events',
			);
			expect([
				...(adapter.compileSetOperation(nested, jsSchema.model)
					.columnMetadata ?? []),
			]).toEqual(metadata);
			const jsOrm = createOrm({ schema: jsSchema, adapter });
			expect(
				jsOrm
					.select('events')
					.columns(['sequence'])
					.union(jsOrm.select('events').columns(['sequence']))
					.dump().sql,
			).toBe(
				'SELECT events.sequence FROM events UNION SELECT events.sequence FROM events',
			);
		});

		it('works with nested set operations built manually', () => {
			const adapter = createPgCompileOnlyAdapter();

			const queryA: QueryIntent = {
				type: 'select',
				from: 'employees',
				select: { type: 'fields', fields: ['name'] },
				where: {
					kind: 'comparison',
					field: 'salary',
					operator: 'gt',
					value: 50000,
				},
			};
			const queryB: QueryIntent = {
				type: 'select',
				from: 'employees',
				select: { type: 'fields', fields: ['name'] },
				where: {
					kind: 'comparison',
					field: 'salary',
					operator: 'lt',
					value: 30000,
				},
			};
			const queryC: QueryIntent = {
				type: 'select',
				from: 'departments',
				select: { type: 'fields', fields: ['name'] },
			};

			const inner: SetOperationIntent = {
				kind: 'setOperation',
				op: 'union',
				all: true,
				left: queryA,
				right: queryB,
			};

			const outer: SetOperationIntent = {
				kind: 'setOperation',
				op: 'except',
				all: false,
				left: inner.left, // use queryA as left of outer
				right: inner, // entire UNION ALL as right
			};

			// Actually, let's test a proper nested: (A UNION ALL B) EXCEPT C
			const nested: SetOperationIntent = {
				kind: 'setOperation',
				op: 'except',
				all: false,
				left: queryA,
				right: {
					kind: 'setOperation',
					op: 'union',
					all: true,
					left: queryB,
					right: queryC,
				},
			};

			const result = adapter.compileSetOperation(nested, testSchema.model);
			// A has 1 param ($1=50000), B has 1 param → $2=30000, C has 0 params
			expect(result.parameters).toEqual([50000, 30000]);
			expect(result.sql).toContain('EXCEPT');
			expect(result.sql).toContain('UNION ALL');
		});
	});

	describe('edge cases', () => {
		it('handles INTERSECT ALL', () => {
			const adapter = createPgCompileOnlyAdapter();

			const setOp: SetOperationIntent = {
				kind: 'setOperation',
				op: 'intersect',
				all: true,
				left: {
					type: 'select',
					from: 'employees',
					select: { type: 'fields', fields: ['name'] },
				},
				right: {
					type: 'select',
					from: 'departments',
					select: { type: 'fields', fields: ['name'] },
				},
			};

			const result = adapter.compileSetOperation(setOp, testSchema.model);
			expect(normalizeSQL(result.sql)).toContain('intersect all');
		});

		it('handles EXCEPT ALL', () => {
			const adapter = createPgCompileOnlyAdapter();

			const setOp: SetOperationIntent = {
				kind: 'setOperation',
				op: 'except',
				all: true,
				left: {
					type: 'select',
					from: 'employees',
					select: { type: 'fields', fields: ['name'] },
				},
				right: {
					type: 'select',
					from: 'departments',
					select: { type: 'fields', fields: ['name'] },
				},
			};

			const result = adapter.compileSetOperation(setOp, testSchema.model);
			expect(normalizeSQL(result.sql)).toContain('except all');
		});
	});
});

// ---------------------------------------------------------------------------
// One tree per set operation (ADR 0012)
// ---------------------------------------------------------------------------
const itemSchema = schema({
	items: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		cost$1: { type: 'string', nullable: true },
	},
});

/** An ORM whose adapter records the CompiledQuery each set operation returns. */
function recordingOrm() {
	const adapter = createPgCompileOnlyAdapter();
	const compileSetOperation = vi.spyOn(adapter, 'compileSetOperation');
	const compileBundle = vi.spyOn(adapter, 'compile');
	const orm = createOrm({ schema: itemSchema, adapter });
	const lastCompiled = (): CompiledQuery => {
		const spy = [compileSetOperation, compileBundle].find(
			(candidate) => candidate.mock.results.length > 0,
		);
		const result = spy?.mock.results.at(-1);
		if (result?.type !== 'return') throw new Error('nothing was compiled');
		return result.value as CompiledQuery;
	};
	return { orm, lastCompiled };
}

function nqlSetOperation(text: string): {
	sql: string;
	params: readonly unknown[];
	built: CompiledQuery;
} {
	const { orm, lastCompiled } = recordingOrm();
	const dump = orm.nql`${nqlRaw(text)}`.dump() as Dump;
	return { sql: dump.sql, params: dump.params, built: lastCompiled() };
}

const plainOperand = { sort: false, limit: false, offset: false, lock: false };

describe('one tree per set operation (ADR 0012)', () => {
	it('AC1 set-op-constant: keeps a $-constant and a $-column on the right side and shifts its parameter', () => {
		const { orm } = recordingOrm();
		const left = orm
			.select('items')
			.columns(['id', 'name'])
			.where(eq('name', 'a'));
		const right = orm
			.select('items')
			.columns([
				'id',
				fn('concat', literal('Price: $1'), exprRef('cost$1')).as('name'),
			])
			.where(eq('cost$1', 'b'));

		const dump = left.union(right).dump();

		expect(dump.sql).toBe(
			'SELECT items.id, items.name FROM items WHERE items.name = $1 UNION SELECT items.id, concat(\'Price: $1\', "cost$1") AS name FROM items WHERE items."cost$1" = $2',
		);
		expect(dump.params).toEqual(['a', 'b']);
	});

	it('AC1b union-intersect-grouping: q1.union(q2).intersect(q3) parses with INTERSECT at the root over the UNION', () => {
		const { orm, lastCompiled } = recordingOrm();
		const q = (name: string) =>
			orm.select('items').columns(['id']).where(eq('name', name));

		const dump = q('a').union(q('b')).intersect(q('c')).dump();

		expect(dump.sql).toBe(
			'(SELECT items.id FROM items WHERE items.name = $1 UNION SELECT items.id FROM items WHERE items.name = $2) INTERSECT SELECT items.id FROM items WHERE items.name = $3',
		);
		expect(dump.params).toEqual(['a', 'b', 'c']);
		const expected = {
			op: 'SETOP_INTERSECT',
			all: false,
			larg: {
				op: 'SETOP_UNION',
				all: false,
				larg: plainOperand,
				rarg: plainOperand,
			},
			rarg: plainOperand,
		};
		expect(parsedShape(dump.sql)).toEqual(expected);
		expect(builtShape(lastCompiled())).toEqual(expected);
	});

	it('AC1b union-all-nested-grouping: A UNION ALL (B UNION C) keeps its grouping', () => {
		const { sql, params, built } = nqlSetOperation(
			"items | where name = 'a' | select id | union all (items | where name = 'b' | select id | union (items | where name = 'c' | select id))",
		);

		expect(sql).toBe(
			'SELECT items.id FROM items WHERE items.name = $1 UNION ALL (SELECT items.id FROM items WHERE items.name = $2 UNION SELECT items.id FROM items WHERE items.name = $3)',
		);
		expect(params).toEqual(['a', 'b', 'c']);
		const expected = {
			op: 'SETOP_UNION',
			all: true,
			larg: plainOperand,
			rarg: {
				op: 'SETOP_UNION',
				all: false,
				larg: plainOperand,
				rarg: plainOperand,
			},
		};
		expect(parsedShape(sql)).toEqual(expected);
		expect(builtShape(built)).toEqual(expected);
	});

	it('AC1c left-order-by: an ORDER BY stays on the left operand', () => {
		const { sql, built } = nqlSetOperation(
			'items | select id | order by id | union (items | select id)',
		);

		expect(sql).toBe(
			'(SELECT items.id FROM items ORDER BY items.id ASC) UNION SELECT items.id FROM items',
		);
		const expected = {
			op: 'SETOP_UNION',
			all: false,
			larg: { ...plainOperand, sort: true },
			rarg: plainOperand,
		};
		expect(parsedShape(sql)).toEqual(expected);
		expect(builtShape(built)).toEqual(expected);
	});

	it('AC1c right-offset: an OFFSET stays on the right operand', () => {
		const { sql, built } = nqlSetOperation(
			'items | select id | union (items | select id | offset 1)',
		);

		expect(sql).toBe(
			'SELECT items.id FROM items UNION (SELECT items.id FROM items OFFSET 1)',
		);
		const expected = {
			op: 'SETOP_UNION',
			all: false,
			larg: plainOperand,
			rarg: { ...plainOperand, offset: true },
		};
		expect(parsedShape(sql)).toEqual(expected);
		expect(builtShape(built)).toEqual(expected);
	});

	it('AC1c left-limit-valid: a left operand with LIMIT is valid SQL with the limit on it', () => {
		const { sql, built } = nqlSetOperation(
			'items | select id | limit 2 | union (items | select id)',
		);

		expect(sql).toBe(
			'(SELECT items.id FROM items LIMIT 2) UNION SELECT items.id FROM items',
		);
		const expected = {
			op: 'SETOP_UNION',
			all: false,
			larg: { ...plainOperand, limit: true },
			rarg: plainOperand,
		};
		expect(parsedShape(sql)).toEqual(expected);
		expect(builtShape(built)).toEqual(expected);
	});

	it('AC1c right-limit: a right operand LIMIT stays on that operand', () => {
		const { sql, built } = nqlSetOperation(
			'items | select id | union (items | select id | limit 1)',
		);

		expect(sql).toBe(
			'SELECT items.id FROM items UNION (SELECT items.id FROM items LIMIT 1)',
		);
		const expected = {
			op: 'SETOP_UNION',
			all: false,
			larg: plainOperand,
			rarg: { ...plainOperand, limit: true },
		};
		expect(parsedShape(sql)).toEqual(expected);
		expect(builtShape(built)).toEqual(expected);
	});

	it.each([
		[
			'items | select id | except (items | select id | intersect (items | select id))',
			'SELECT items.id FROM items EXCEPT (SELECT items.id FROM items INTERSECT SELECT items.id FROM items)',
			'SETOP_EXCEPT',
			'SETOP_INTERSECT',
		],
		[
			'items | select id | intersect (items | select id | except (items | select id))',
			'SELECT items.id FROM items INTERSECT (SELECT items.id FROM items EXCEPT SELECT items.id FROM items)',
			'SETOP_INTERSECT',
			'SETOP_EXCEPT',
		],
	])(
		'AC1c composed-except-intersect: %s keeps its right operand grouped',
		(text, expectedSql, rootOp, rightOp) => {
			const { sql, built } = nqlSetOperation(text);

			expect(sql).toBe(expectedSql);
			const expected = {
				op: rootOp,
				all: false,
				larg: plainOperand,
				rarg: {
					op: rightOp,
					all: false,
					larg: plainOperand,
					rarg: plainOperand,
				},
			};
			expect(parsedShape(sql)).toEqual(expected);
			expect(builtShape(built)).toEqual(expected);
		},
	);

	it('AC9 with-on-setop-root: a binding CTE is emitted as the WITH of the set-operation root', () => {
		const result = boundSetOpBundleToSQL('union', 'tenant_set');

		expect(result.sql).toBe(
			'WITH active_employees AS (SELECT employees.id FROM tenant_set.employees WHERE employees.active = $1) SELECT employees.id FROM tenant_set.employees WHERE employees.id = ANY (SELECT active_employees_subq_0.id FROM active_employees AS active_employees_subq_0) UNION SELECT departments.id FROM tenant_set.departments',
		);
		expect(result.parameters).toEqual([true]);
		const expected = {
			op: 'SETOP_UNION',
			all: false,
			larg: plainOperand,
			rarg: plainOperand,
			with: {
				recursive: false,
				ctes: [{ name: 'active_employees', columns: [] }],
			},
		};
		expect(parsedShape(result.sql)).toEqual(expected);
		expect(builtShape(result as CompiledQuery)).toEqual(expected);
	});
});

// ---------------------------------------------------------------------------
// ORDER BY / LIMIT / OFFSET over a set operation (#271)
// ---------------------------------------------------------------------------
describe('ordering, limiting and offsetting a set operation (#271)', () => {
	const db = schema({
		calls: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text', nullable: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
			weight: { type: 'bigint', js: 'bigint' },
		},
		marks: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			filePath: 'text',
			line: 'integer',
			verified: 'boolean',
		},
		tags: { id: { type: 'integer', primaryKey: true }, label: 'text' },
	});
	const adapter = createPgCompileOnlyAdapter();
	const orm: any = createOrm({ schema: db, adapter });
	const snake = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
	const snakeOrm: any = createOrm({
		schema: db,
		adapter: snake,
	});
	const calls = (
		v: boolean,
		cols: unknown[] = ['id', 'name', 'path', 'line'],
	) => orm.select('calls').where(eq('verified', v)).columns(cols);
	const marks = (cols: unknown[]) => orm.select('marks').columns(cols);
	const ARMS =
		'SELECT calls.id, calls.name, calls.path, calls.line FROM calls WHERE calls.verified = $1 UNION ALL SELECT calls.id, calls.name, calls.path, calls.line FROM calls WHERE calls.verified = $2';
	const ID_ARMS =
		'SELECT marks.id FROM marks UNION ALL SELECT marks.id FROM marks';
	const refusal = (key: string) =>
		`Cannot order a set operation by '${key}': select it there by name or give it an alias.`;
	const leaf = (cols: unknown[]) => marks(cols).buildIntent() as QueryIntent;
	const direct = (fields: Partial<SetOperationIntent>) =>
		adapter.compileSetOperation(
			{
				kind: 'setOperation',
				op: 'union',
				all: true,
				left: leaf(['id']),
				right: leaf(['id']),
				...fields,
			} as SetOperationIntent,
			db.model,
		);

	it('appends two keys with direction and nulls and a limit, parameters unchanged (AC-1)', () => {
		const dump = calls(true)
			.unionAll(calls(false))
			.orderBy([
				{ column: 'path' },
				{ column: 'name', direction: 'desc', nulls: 'last' },
			])
			.limit(20)
			.dump();
		expect(dump.sql).toBe(
			`${ARMS} ORDER BY path ASC, name DESC NULLS LAST LIMIT 20`,
		);
		expect(dump.params).toEqual([true, false]);
	});

	it('appends the keys of a second orderBy call (AC-2)', () => {
		expect(
			calls(true)
				.unionAll(calls(false))
				.orderBy('path')
				.orderBy('line', 'desc', { nulls: 'first' })
				.dump().sql,
		).toBe(`${ARMS} ORDER BY path ASC, line DESC NULLS FIRST`);
	});

	it('emits limit and offset as asked (AC-3)', () => {
		const s = () => marks(['id']).unionAll(marks(['id']));
		expect(s().orderBy('id').limit(2).offset(1).dump().sql).toBe(
			`${ID_ARMS} ORDER BY id ASC LIMIT 2 OFFSET 1`,
		);
		expect(s().limit(1).limit(2).dump().sql).toBe(`${ID_ARMS} LIMIT 2`);
		expect(s().offset(1).offset(3).dump().sql).toBe(`${ID_ARMS} OFFSET 3`);
		expect(s().offset(2).dump().sql).toBe(`${ID_ARMS} OFFSET 2`);
		expect(s().limit(1).dump().sql).toBe(`${ID_ARMS} LIMIT 1`);
		expect(s().limit(0).offset(0).dump().sql).toBe(
			`${ID_ARMS} LIMIT 0 OFFSET 0`,
		);
		expect(
			s()
				.orderBy('id')
				.offset(2 ** 40)
				.limit(2 ** 33)
				.dump().sql,
		).toBe(`${ID_ARMS} ORDER BY id ASC LIMIT 8589934592 OFFSET 1099511627776`);
	});

	it('keeps chained and nested tails where they belong (AC-4)', () => {
		const a = () => marks(['id']);
		expect(a().union(a()).unionAll(a()).orderBy('id', 'desc').dump().sql).toBe(
			'(SELECT marks.id FROM marks UNION SELECT marks.id FROM marks) UNION ALL SELECT marks.id FROM marks ORDER BY id DESC',
		);
		expect(
			a()
				.unionAll(a())
				.orderBy('id')
				.limit(2)
				.unionAll(a())
				.orderBy('id', 'desc')
				.dump().sql,
		).toBe(
			'(SELECT marks.id FROM marks UNION ALL SELECT marks.id FROM marks ORDER BY id ASC LIMIT 2) UNION ALL SELECT marks.id FROM marks ORDER BY id DESC',
		);
		const own = (v: boolean) =>
			orm
				.select('marks')
				.where(eq('verified', v))
				.columns(['id', 'line'])
				.orderBy('line')
				.limit(3);
		const dump = own(true)
			.unionAll(own(false))
			.orderBy('id', 'desc')
			.limit(5)
			.dump();
		expect(dump.sql).toBe(
			'(SELECT marks.id, marks.line FROM marks WHERE marks.verified = $1 ORDER BY marks.line ASC LIMIT 3) UNION ALL (SELECT marks.id, marks.line FROM marks WHERE marks.verified = $2 ORDER BY marks.line ASC LIMIT 3) ORDER BY id DESC LIMIT 5',
		);
		expect(dump.params).toEqual([true, false]);
		expect(a().intersect(a()).orderBy('id').limit(1).dump().sql).toBe(
			'SELECT marks.id FROM marks INTERSECT SELECT marks.id FROM marks ORDER BY id ASC LIMIT 1',
		);
		expect(a().exceptAll(a()).orderBy('id').offset(1).dump().sql).toBe(
			'SELECT marks.id FROM marks EXCEPT ALL SELECT marks.id FROM marks ORDER BY id ASC OFFSET 1',
		);
		expect(a().intersect(a()).orderBy('id').limit(2).offset(1).dump().sql).toBe(
			'SELECT marks.id FROM marks INTERSECT SELECT marks.id FROM marks ORDER BY id ASC LIMIT 2 OFFSET 1',
		);
		expect(a().exceptAll(a()).orderBy('id').limit(2).offset(1).dump().sql).toBe(
			'SELECT marks.id FROM marks EXCEPT ALL SELECT marks.id FROM marks ORDER BY id ASC LIMIT 2 OFFSET 1',
		);
		expect(
			adapter.compileSetOperation(
				{
					kind: 'setOperation',
					op: 'union',
					all: true,
					left: leaf(['id']),
					right: {
						kind: 'setOperation',
						op: 'union',
						all: true,
						left: leaf([exprRef('marks.id').as('rid')]),
						right: leaf(['id']),
						orderBy: [{ field: 'rid', direction: 'desc' }],
						limit: 1,
					},
				} as SetOperationIntent,
				db.model,
			).sql,
		).toBe(
			'SELECT marks.id FROM marks UNION ALL (SELECT marks.id AS rid FROM marks UNION ALL SELECT marks.id FROM marks ORDER BY rid DESC LIMIT 1)',
		);
	});

	it('orders by an alias of the first arm (AC-5)', () => {
		expect(
			marks(['id', fn('lower', exprRef('marks.path')).as('lname')])
				.unionAll(marks(['id', 'path']))
				.orderBy('lname')
				.dump().sql,
		).toBe(
			'SELECT marks.id, lower(marks.path) AS lname FROM marks UNION ALL SELECT marks.id, marks.path FROM marks ORDER BY lname ASC',
		);
		expect(
			marks(['id', cast(exprRef('marks.path'), 'text')])
				.unionAll(marks(['id', 'path']))
				.orderBy('path')
				.dump().sql,
		).toBe(
			'SELECT marks.id, CAST(marks.path AS text) AS path FROM marks UNION ALL SELECT marks.id, marks.path FROM marks ORDER BY path ASC',
		);
	});

	it('orders by the written name of a public key under snake_case (AC-6)', () => {
		const s = () => snakeOrm.select('marks').columns(['id', 'filePath']);
		for (const key of ['filePath', 'file_path']) {
			const compiled = snake.compileSetOperation(
				s().unionAll(s()).orderBy(key).intent,
				db.model,
			);
			expect(compiled.sql).toBe(
				'SELECT marks.id, marks.file_path FROM marks UNION ALL SELECT marks.id, marks.file_path FROM marks ORDER BY file_path ASC',
			);
			expect([...(compiled.outputKeyMap ?? [])]).toEqual([
				['id', 'id'],
				['file_path', 'filePath'],
			]);
		}
		const both = {
			type: 'select',
			from: 'marks',
			select: {
				type: 'expressions',
				columns: [
					{ kind: 'column', column: 'file_path' },
					{ kind: 'ref', column: 'marks.id', as: 'filePath' },
				],
			},
		} as unknown as QueryIntent;
		const BOTH =
			'SELECT marks.file_path, marks.id AS "filePath" FROM marks UNION ALL SELECT marks.file_path, marks.id AS "filePath" FROM marks';
		const order = (key: string) =>
			snake.compileSetOperation(
				{
					kind: 'setOperation',
					op: 'union',
					all: true,
					left: both,
					right: both,
					orderBy: [{ field: key, direction: 'asc' }],
				},
				db.model,
			).sql;
		expect(order('filePath')).toBe(`${BOTH} ORDER BY "filePath" ASC`);
		expect(order('file_path')).toBe(`${BOTH} ORDER BY file_path ASC`);
		const folded = snakeOrm
			.select('marks')
			.columns(['filePath', fn('lower', exprRef('marks.path'))])
			.unionAll(snakeOrm.select('marks').columns(['filePath', 'path']))
			.orderBy('filePath');
		expect(snake.compileSetOperation(folded.intent, db.model).sql).toBe(
			'SELECT marks.file_path, lower(marks.path) FROM marks UNION ALL SELECT marks.file_path, marks.path FROM marks ORDER BY file_path ASC',
		);
		const bound = compile(
			'marks | select filePath | bind v\nv | select filePath | union (marks | select filePath)',
			db.model,
		);
		if (!bound.success || !bound.ast) throw new Error(bound.errors[0]?.message);
		const boundAst = bound.ast as CompiledNqlQuery;
		const boundSet = boundAst.setOperation as SetOperationIntent;
		const castLeft = {
			...(boundSet.left as QueryIntent),
			select: {
				type: 'expressions',
				columns: [
					{ kind: 'ref', column: 'v.file_path' },
					{
						kind: 'cast',
						expr: { kind: 'ref', column: 'v.file_path' },
						typeName: 'integer',
						as: 'filePath',
					},
				],
			},
		} as unknown as QueryIntent;
		expect(
			snake.compile(
				{
					...boundAst,
					setOperation: {
						...boundSet,
						left: castLeft,
						right: castLeft,
						orderBy: [{ field: 'filePath', direction: 'asc' }],
					},
				},
				{ model: db.model },
			).sql,
		).toBe(
			'WITH v AS (SELECT marks.file_path FROM marks) SELECT v.file_path, CAST(v.file_path AS integer) AS "filePath" FROM v UNION SELECT v.file_path, CAST(v.file_path AS integer) AS "filePath" FROM v ORDER BY "filePath" ASC',
		);
		const nested = snakeOrm
			.select('marks')
			.columns(['filePath', fn('lower', exprRef('marks.path'))])
			.unionAll(snakeOrm.select('marks').columns(['filePath', 'path']))
			.unionAll(snakeOrm.select('marks').columns(['filePath', 'path']))
			.orderBy('filePath');
		expect(snake.compileSetOperation(nested.intent, db.model).sql).toBe(
			'(SELECT marks.file_path, lower(marks.path) FROM marks UNION ALL SELECT marks.file_path, marks.path FROM marks) UNION ALL SELECT marks.file_path, marks.path FROM marks ORDER BY file_path ASC',
		);
	});

	it('orders a binding by a referenced column, in either spelling (AC-7)', () => {
		const result = compile(
			'marks | select id | bind v\nv | select id | union (marks | select id)',
			db.model,
		);
		if (!result.success || !result.ast)
			throw new Error(result.errors[0]?.message);
		const ast = result.ast as CompiledNqlQuery;
		const setOperation = ast.setOperation as SetOperationIntent;
		for (const [column, keys] of [
			[{ kind: 'column', column: 'id' }, [['id', 'id']]],
			[{ kind: 'ref', column: 'v.id' }, [['id', 'id']]],
		] as const) {
			const compiled = adapter.compile(
				{
					...ast,
					setOperation: {
						...setOperation,
						left: {
							...(setOperation.left as QueryIntent),
							select: { type: 'expressions', columns: [column] },
						} as QueryIntent,
						orderBy: [{ field: 'id', direction: 'asc' }],
					},
				},
				{ model: db.model },
			);
			expect(compiled.sql).toBe(
				'WITH v AS (SELECT marks.id FROM marks) SELECT v.id FROM v UNION SELECT marks.id FROM marks ORDER BY id ASC',
			);
			expect([...(compiled.outputKeyMap ?? [])]).toEqual(keys);
		}
	});

	it('keeps the read type of an ordered, capped set operation (AC-9)', () => {
		const arm = (v: boolean) => calls(v, ['id', 'weight']);
		const compiled = adapter.compileSetOperation(
			arm(true).unionAll(arm(false)).orderBy('weight', 'desc').limit(2).intent,
			db.model,
		);
		expect([...(compiled.columnMetadata ?? [])]).toEqual([
			[
				'weight',
				{
					table: 'calls',
					column: 'weight',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('quotes a mixed-case or multibyte alias key at its returned name (AC-14)', () => {
		const lName = marks(['id', fn('lower', exprRef('marks.path')).as('lName')]);
		expect(lName.unionAll(lName).orderBy('lName').dump().sql).toBe(
			'SELECT marks.id, lower(marks.path) AS "lName" FROM marks UNION ALL SELECT marks.id, lower(marks.path) AS "lName" FROM marks ORDER BY "lName" ASC',
		);
		const long = `${'é'.repeat(32)}x`;
		const returned = 'é'.repeat(31);
		const m = marks(['id', exprRef('marks.path').as(long)]);
		const expected = `SELECT marks.id, marks.path AS "${long}" FROM marks UNION ALL SELECT marks.id, marks.path AS "${long}" FROM marks ORDER BY "${returned}" ASC`;
		expect(m.unionAll(m).orderBy(long).dump().sql).toBe(expected);
		expect(m.unionAll(m).orderBy(returned).dump().sql).toBe(expected);
		const alias = `report_${'x'.repeat(60)}`;
		const result = compile(
			`marks | select id | bind v\nv | select id as ${alias} | union (marks | select id)`,
			db.model,
		);
		if (!result.success || !result.ast)
			throw new Error(result.errors[0]?.message);
		const ast = result.ast as CompiledNqlQuery;
		expect(
			adapter.compile(
				{
					...ast,
					setOperation: {
						...(ast.setOperation as SetOperationIntent),
						orderBy: [{ field: alias, direction: 'asc' }],
					},
				},
				{ model: db.model },
			).sql,
		).toBe(
			`WITH v AS (SELECT marks.id FROM marks) SELECT v.id AS ${alias} FROM v UNION SELECT marks.id FROM marks ORDER BY report_${'x'.repeat(56)} ASC`,
		);
	});

	it('puts the WITH of an NQL binding first and the tail last (AC-16)', () => {
		const result = compile(
			'marks | where verified = true | select id | bind v\nv | where id > 1 | select id | union (marks | where id < 5 | select id)',
			db.model,
		);
		if (!result.success || !result.ast)
			throw new Error(result.errors[0]?.message);
		const ast = result.ast as CompiledNqlQuery;
		const compiled = adapter.compile(
			{
				...ast,
				setOperation: {
					...(ast.setOperation as SetOperationIntent),
					orderBy: [{ field: 'id', direction: 'desc' }],
					limit: 1,
				},
			},
			{ model: db.model },
		);
		expect(compiled.sql).toBe(
			'WITH v AS (SELECT marks.id FROM marks WHERE marks.verified = $1) SELECT v.id FROM v WHERE v.id > $2 UNION SELECT marks.id FROM marks WHERE marks.id < $3 ORDER BY id DESC LIMIT 1',
		);
		expect(compiled.parameters).toEqual([true, 1, 5]);
	});

	it('orders explicit columns over batch values (AC-17)', () => {
		const batch = () =>
			orm
				.from(
					batchValues([[1, 2]], ['id'], ['integer'], { alias: 'requested' }),
				)
				.columns(['id']);
		expect(batch().unionAll(batch()).orderBy('id').dump().sql).toBe(
			'SELECT requested.id FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS requested UNION ALL SELECT requested.id FROM (SELECT pg_catalog.unnest(CAST($2 AS integer[])) AS id) AS requested ORDER BY id ASC',
		);
	});

	it('keeps the answer of a set operation inside an NQL bundle', () => {
		const ids = () => marks(['id']);
		const tailed = ids().limit(1).unionAll(ids()) as unknown as {
			intent: SetOperationIntent;
		};
		const bundle = { setOperation: tailed.intent };
		const alone = adapter.compile(bundle, { model: db.model });
		expect(alone.answers).toEqual(['setOperationTail']);
		expect(alone.sql).toBe(
			adapter.compileSetOperation(tailed.intent, db.model).sql,
		);
		// With the CTE of a bound read.
		const program = orm.nql`marks | select id | bind picked
marks | where id in (picked | select id) | select id | union all (marks | select id | limit 1)`;
		expect(program.dump()).toMatchObject({
			sql: 'WITH picked AS (SELECT marks.id FROM marks) SELECT marks.id FROM marks WHERE marks.id = ANY (SELECT picked_subq_0.id FROM picked AS picked_subq_0) UNION ALL (SELECT marks.id FROM marks LIMIT 1)',
			params: [],
		});
	});

	it('refuses a key the first query does not write (RF-1)', () => {
		const star = () => orm.select('marks');
		const joined = (cols?: unknown[]) => {
			const q = orm
				.select('marks')
				.join('tags', { on: eq('marks.id', exprRef('tags.id')) });
			return cols ? q.columns(cols) : q;
		};
		const batch = () =>
			orm.from(
				batchValues([[1, 2]], ['id'], ['integer'], { alias: 'requested' }),
			);
		const cases: [string, () => { dump(): unknown }][] = [
			[
				'lower',
				() =>
					marks(['id', fn('lower', exprRef('marks.path'))])
						.unionAll(marks(['id', 'path']))
						.orderBy('lower'),
			],
			[
				'n',
				() =>
					marks(['id'])
						.unionAll(marks([exprRef('marks.line').as('n')]))
						.orderBy('n'),
			],
			['line', () => star().unionAll(star()).orderBy('line')],
			[
				'label',
				() =>
					joined([starExpr()])
						.unionAll(joined([starExpr()]))
						.orderBy('label'),
			],
			['label', () => joined().unionAll(joined()).orderBy('label')],
			['extra', () => star().unionAll(star()).orderBy('extra')],
			['id', () => batch().unionAll(batch()).orderBy('id')],
			[
				'int4',
				() =>
					marks(['id', cast(param(4), 'integer')])
						.unionAll(marks(['id', 'line']))
						.orderBy('int4'),
			],
		];
		for (const [key, build] of cases) {
			let message: string | undefined;
			try {
				build().dump();
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toBe(refusal(key));
		}
	});

	it('refuses an intent outside the domain at any node (RF-4)', () => {
		const cases: [Partial<SetOperationIntent>, string][] = [
			[
				{ limit: 1.5 },
				'Invalid set operation limit: it must be a non-negative safe integer.',
			],
			[
				{ limit: 2 ** 53 },
				'Invalid set operation limit: it must be a non-negative safe integer.',
			],
			[
				{ offset: -1 },
				'Invalid set operation offset: it must be a non-negative safe integer.',
			],
			[
				{ offset: 2 ** 53 },
				'Invalid set operation offset: it must be a non-negative safe integer.',
			],
			[
				{ orderBy: [] },
				'Invalid set operation orderBy: it must list at least one key.',
			],
			[
				{ orderBy: [{ field: 'id', direction: 'up' as never }] },
				"Invalid set operation orderBy: 'id' has direction 'up'; use 'asc' or 'desc'.",
			],
			[
				{
					orderBy: [
						{ field: 'id', direction: 'asc', nulls: 'middle' as never },
					],
				},
				"Invalid set operation orderBy: 'id' has nulls 'middle'; use 'first' or 'last'.",
			],
			[
				{ orderBy: [{ field: '', direction: 'asc' }] },
				'Invalid set operation orderBy: a key is the name of an output column of the first query.',
			],
			[
				{
					orderBy: [
						{
							field: 'id',
							direction: 'asc',
							expression: { kind: 'literal', value: 1 },
						} as never,
					],
				},
				'Invalid set operation orderBy: a key is an output column name, not an expression.',
			],
		];
		const opaque = { toString: null } as never;
		cases.push(
			[
				{ orderBy: [{ field: 'id', direction: opaque }] },
				"Invalid set operation orderBy: 'id' has direction of type object; use 'asc' or 'desc'.",
			],
			[
				{ orderBy: [{ field: 'id', direction: 'asc', nulls: opaque }] },
				"Invalid set operation orderBy: 'id' has nulls of type object; use 'first' or 'last'.",
			],
		);
		for (const [fields, message] of cases)
			expect(() => direct(fields)).toThrow(message);
		expect(() =>
			adapter.compileSetOperation(
				{
					kind: 'setOperation',
					op: 'union',
					all: true,
					left: leaf(['id']),
					right: {
						kind: 'setOperation',
						op: 'union',
						all: true,
						left: leaf(['id']),
						right: leaf(['id']),
						limit: -1,
					},
				} as SetOperationIntent,
				db.model,
			),
		).toThrow(
			'Invalid set operation limit: it must be a non-negative safe integer.',
		);
	});
});
