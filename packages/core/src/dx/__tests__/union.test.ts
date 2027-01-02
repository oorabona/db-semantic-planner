/**
 * Tests for QueryBuilder set operations: union / unionAll / intersect / except
 *
 * Tests verify:
 * 1. Intent shape produced by each method
 * 2. all: true/false for ALL variants
 * 3. Chaining produces nested SetOperationIntent tree
 * 4. dump() compiles to valid SQL with correct keyword
 * 5. No adapter → ExecutionError on dump() / all()
 */

import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { projectionlessCompiledQuery } from '@dbsp/types/adapter-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ExecutionError, InvalidOperationError } from '../errors.js';
import { createHookManager } from '../hooks.js';
import { createOrm } from '../orm.js';
import { QueryBuilderImpl } from '../query-builder.js';
import { ref, schema, schemaToModelIR } from '../schema.js';
import { createMockAdapter } from '../test-utils.js';

// ---------------------------------------------------------------------------
// Test schema
// ---------------------------------------------------------------------------
const testSchema = schema({
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		active: 'boolean',
		departmentId: ref('departments'),
	},
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	contractors: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		active: 'boolean',
	},
});

// ---------------------------------------------------------------------------
// ORM instances
// ---------------------------------------------------------------------------

/** ORM with mock adapter (plan-only, no SQL compilation) */
const orm = createOrm({ schema: testSchema, adapter: createMockAdapter() });

/** ORM with compile-only adapter (SQL compilation without DB) */
const compilableOrm = createOrm({
	schema: testSchema,
	adapter: createPgCompileOnlyAdapter(),
});

// ---------------------------------------------------------------------------
// Intent shape tests
// ---------------------------------------------------------------------------

describe('QueryBuilder set operations — intent shape', () => {
	it('union() produces setOperation intent with op=union, all=false', () => {
		const q1 = orm.select('employees').columns(['id', 'name', 'active']);
		const q2 = orm.select('contractors').columns(['id', 'name', 'active']);
		const builder = q1.union(q2);

		const intent = builder.intent;
		expect(intent.kind).toBe('setOperation');
		expect(intent.op).toBe('union');
		expect(intent.all).toBe(false);
		expect(intent.left).toMatchObject({ type: 'select', from: 'employees' });
		expect(intent.right).toMatchObject({ type: 'select', from: 'contractors' });
	});

	it('unionAll() produces setOperation intent with all=true', () => {
		const builder = orm
			.select('employees')
			.columns(['id', 'name', 'active'])
			.unionAll(orm.select('contractors').columns(['id', 'name', 'active']));
		expect(builder.intent.op).toBe('union');
		expect(builder.intent.all).toBe(true);
	});

	it('intersect() produces setOperation intent with op=intersect, all=false', () => {
		const builder = orm
			.select('employees')
			.columns(['id', 'name', 'active'])
			.intersect(orm.select('contractors').columns(['id', 'name', 'active']));
		expect(builder.intent.op).toBe('intersect');
		expect(builder.intent.all).toBe(false);
	});

	it('intersectAll() produces setOperation intent with op=intersect, all=true', () => {
		const builder = orm
			.select('employees')
			.columns(['id', 'name', 'active'])
			.intersectAll(
				orm.select('contractors').columns(['id', 'name', 'active']),
			);
		expect(builder.intent.op).toBe('intersect');
		expect(builder.intent.all).toBe(true);
	});

	it('except() produces setOperation intent with op=except, all=false', () => {
		const builder = orm
			.select('employees')
			.columns(['id', 'name', 'active'])
			.except(orm.select('contractors').columns(['id', 'name', 'active']));
		expect(builder.intent.op).toBe('except');
		expect(builder.intent.all).toBe(false);
	});

	it('exceptAll() produces setOperation intent with op=except, all=true', () => {
		const builder = orm
			.select('employees')
			.columns(['id', 'name', 'active'])
			.exceptAll(orm.select('contractors').columns(['id', 'name', 'active']));
		expect(builder.intent.op).toBe('except');
		expect(builder.intent.all).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Chaining tests
// ---------------------------------------------------------------------------

describe('QueryBuilder set operations — chaining', () => {
	it('chain union().intersect() nests correctly: (left UNION right) INTERSECT other', () => {
		const q1 = orm.select('employees').columns(['id', 'name']);
		const q2 = orm.select('contractors').columns(['id', 'name']);
		const q3 = orm.select('departments').columns(['id', 'name']);

		const chained = q1.union(q2).intersect(q3);
		const intent = chained.intent;

		expect(intent.op).toBe('intersect');
		expect(intent.all).toBe(false);

		// Left side is the union result
		expect(intent.left).toMatchObject({
			kind: 'setOperation',
			op: 'union',
			all: false,
		});
		// Right side is q3
		expect(intent.right).toMatchObject({ type: 'select', from: 'departments' });
	});

	it('chain union().except() nests correctly', () => {
		const chained = orm
			.select('employees')
			.columns(['id', 'name'])
			.union(orm.select('contractors').columns(['id', 'name']))
			.except(orm.select('departments').columns(['id', 'name']));

		expect(chained.intent.op).toBe('except');
		expect(chained.intent.left).toMatchObject({
			kind: 'setOperation',
			op: 'union',
		});
	});

	it('SetOperationBuilder.union() further combines correctly', () => {
		const q1 = orm.select('employees').columns(['id', 'name']);
		const q2 = orm.select('contractors').columns(['id', 'name']);
		const q3 = orm.select('departments').columns(['id', 'name']);

		const step1 = q1.union(q2);
		const step2 = step1.union(q3);

		expect(step2.intent.op).toBe('union');
		expect(step2.intent.left).toMatchObject({
			kind: 'setOperation',
			op: 'union',
		});
		expect(step2.intent.right).toMatchObject({
			type: 'select',
			from: 'departments',
		});
	});
});

// ---------------------------------------------------------------------------
// SQL compilation tests (compile-only adapter)
// ---------------------------------------------------------------------------

describe('QueryBuilder set operations — SQL compilation', () => {
	it('union() dump() compiles to SQL with UNION keyword', () => {
		const dump = compilableOrm
			.select('employees')
			.union(compilableOrm.select('contractors'))
			.dump();

		expect(dump.sql.toUpperCase()).toContain('UNION');
		expect(dump.sql.toUpperCase()).not.toContain('UNION ALL');
		expect(dump.sql).toContain('employees');
		expect(dump.sql).toContain('contractors');
	});

	it('unionAll() dump() compiles to SQL with UNION ALL keyword', () => {
		const dump = compilableOrm
			.select('employees')
			.unionAll(compilableOrm.select('contractors'))
			.dump();

		expect(dump.sql.toUpperCase()).toContain('UNION ALL');
	});

	it('intersect() dump() compiles to SQL with INTERSECT keyword', () => {
		const dump = compilableOrm
			.select('employees')
			.intersect(compilableOrm.select('contractors'))
			.dump();

		expect(dump.sql.toUpperCase()).toContain('INTERSECT');
		expect(dump.sql.toUpperCase()).not.toContain('INTERSECT ALL');
	});

	it('intersectAll() dump() compiles to SQL with INTERSECT ALL keyword', () => {
		const dump = compilableOrm
			.select('employees')
			.intersectAll(compilableOrm.select('contractors'))
			.dump();

		expect(dump.sql.toUpperCase()).toContain('INTERSECT ALL');
	});

	it('except() dump() compiles to SQL with EXCEPT keyword', () => {
		const dump = compilableOrm
			.select('employees')
			.except(compilableOrm.select('contractors'))
			.dump();

		expect(dump.sql.toUpperCase()).toContain('EXCEPT');
		expect(dump.sql.toUpperCase()).not.toContain('EXCEPT ALL');
	});

	it('exceptAll() dump() compiles to SQL with EXCEPT ALL keyword', () => {
		const dump = compilableOrm
			.select('employees')
			.exceptAll(compilableOrm.select('contractors'))
			.dump();

		expect(dump.sql.toUpperCase()).toContain('EXCEPT ALL');
	});

	it('dump() returns sql and params fields', () => {
		const dump = compilableOrm
			.select('employees')
			.union(compilableOrm.select('contractors'))
			.dump();

		expect(dump).toHaveProperty('sql');
		expect(dump).toHaveProperty('params');
		expect(typeof dump.sql).toBe('string');
		expect(Array.isArray(dump.params)).toBe(true);
	});

	it('chained union().intersect() produces correct SQL structure', () => {
		const dump = compilableOrm
			.select('employees')
			.union(compilableOrm.select('contractors'))
			.intersect(compilableOrm.select('departments'))
			.dump();

		const sql = dump.sql.toUpperCase();
		expect(sql).toContain('UNION');
		expect(sql).toContain('INTERSECT');
	});
});

// ---------------------------------------------------------------------------
// Error tests — no adapter configured
// ---------------------------------------------------------------------------

describe('QueryBuilder set operations — no adapter errors', () => {
	it('dump() throws ExecutionError when no adapter configured', () => {
		const model = schemaToModelIR(testSchema.definition);
		const builder = new QueryBuilderImpl({ model }, 'employees');
		const otherBuilder = new QueryBuilderImpl({ model }, 'contractors');
		const setOpBuilder = builder.union(otherBuilder);

		expect(() => setOpBuilder.dump()).toThrow(ExecutionError);
	});

	it('all() throws ExecutionError when no adapter configured', async () => {
		const model = schemaToModelIR(testSchema.definition);
		const builder = new QueryBuilderImpl({ model }, 'employees');
		const otherBuilder = new QueryBuilderImpl({ model }, 'contractors');
		const setOpBuilder = builder.union(otherBuilder);

		await expect(setOpBuilder.all()).rejects.toThrow(ExecutionError);
	});
});

// ---------------------------------------------------------------------------
// orderBy / limit / offset on the set-operation builder (#271)
// ---------------------------------------------------------------------------
describe('ordering, limiting and offsetting a set operation (#271)', () => {
	const arm = () => compilableOrm.select('employees').columns(['id', 'name']);
	const ARMS =
		'SELECT employees.id, employees.name FROM employees UNION ALL SELECT employees.id, employees.name FROM employees';

	it('derives a new builder each time and leaves the original unchanged (AC-15)', () => {
		const s = arm().unionAll(arm());
		const o = s.orderBy('id');
		expect(s.dump().sql).toBe(ARMS);
		o.limit(1);
		o.offset(1);
		expect(o.dump().sql).toBe(`${ARMS} ORDER BY id ASC`);
		expect(o.orderBy('name').dump().sql).toBe(
			`${ARMS} ORDER BY id ASC, name ASC`,
		);
		expect(o.orderBy('id', 'desc').dump().sql).toBe(
			`${ARMS} ORDER BY id ASC, id DESC`,
		);
	});

	// The class, the method it names and the reason of an InvalidOperationError.
	const refusal = (call: () => unknown) => {
		try {
			call();
		} catch (error) {
			expect(error).toBeInstanceOf(InvalidOperationError);
			const { operation, reason } = error as InvalidOperationError;
			return { operation, reason };
		}
		throw new Error('expected a refusal');
	};

	it.each([undefined, ['matchInput']] as const)(
		'refuses a tail that the compiled statement does not answer, before it runs (answers: %s)',
		async (answers) => {
			const reason =
				'ordering, limiting or offsetting a set operation is not supported by this adapter; its compiled statement does not say that it does it';
			const execute = vi.fn(async () => [{ id: 1 }, { id: 2 }]);
			const explain = vi.fn(async () => '');
			const silent = () =>
				projectionlessCompiledQuery<never>(
					{ sql: 'SELECT 1', parameters: [], ...(answers && { answers }) },
					'set operation tail test',
				);
			const compileSetOperation = vi.fn((intent: object) => {
				// The demand is read before the adapter gets the intent.
				for (const name of ['orderBy', 'limit', 'offset'])
					Reflect.deleteProperty(intent, name);
				return silent();
			});
			const adapter = {
				...createMockAdapter(),
				compileSetOperation: compileSetOperation as never,
				execute: execute as never,
				explain,
			};
			const o = createOrm({ schema: testSchema, adapter });
			const arm = () => o.select('employees').columns(['id']);
			const s = () => arm().unionAll(arm());
			// Each tail alone, at each place of the tree.
			for (const operation of ['orderBy', 'limit', 'offset'] as const) {
				const tail = <T>(read: T): T => {
					const r = read as unknown as Record<string, (value: unknown) => T>;
					const call = r[operation] as (value: unknown) => T;
					return call.call(r, operation === 'orderBy' ? 'id' : 0);
				};
				for (const [place, tailed] of Object.entries({
					root: () => tail(s()),
					'left set': () => tail(s()).unionAll(arm()),
					'left SELECT': () => tail(arm()).unionAll(arm()),
					'right SELECT': () => arm().unionAll(tail(arm())),
				})) {
					expect(
						refusal(() => tailed().dump()),
						place,
					).toEqual({ operation, reason });
					for (const run of [
						() => tailed().all(),
						() => tailed().first(),
						() => tailed().explain(),
					])
						await expect(run(), place).rejects.toMatchObject({
							name: 'InvalidOperationError',
							reason,
						});
				}
			}
			// first() asks for one row, and never cuts the rows in memory.
			await expect(s().first()).rejects.toMatchObject({ operation: 'limit' });
			expect(execute).not.toHaveBeenCalled();
			expect(explain).not.toHaveBeenCalled();
			await s().all();
			expect(execute).toHaveBeenCalledOnce();
			// An afterQuery hook sees every row, so first() then asks for no limit.
			const hooks = createHookManager().afterQuery((_ctx, rows) => rows);
			const hooked = createOrm({ schema: testSchema, adapter, hooks });
			const ids = () => hooked.select('employees').columns(['id']);
			expect(await ids().unionAll(ids()).first()).toEqual({ id: 1 });
			await expect(ids().unionAll(ids()).limit(2).first()).rejects.toThrow(
				reason,
			);
		},
	);

	it('reads a chain of 12,000 operands, and refuses answers that are no list', () => {
		const compileSetOperation = vi.fn(() => ({
			sql: 'SELECT 1',
			parameters: [],
		}));
		const o = createOrm({
			schema: testSchema,
			adapter: {
				...createMockAdapter(),
				compileSetOperation: compileSetOperation as never,
			},
		});
		const ids = () => o.select('employees').columns(['id']);
		let chain = ids().unionAll(ids());
		for (let index = 2; index < 12_000; index++) chain = chain.unionAll(ids());
		expect(chain.dump().sql).toBe('SELECT 1');
		compileSetOperation.mockReturnValue({
			sql: 'SELECT 1',
			parameters: [],
			answers: 'setOperationTail',
		} as never);
		expect(refusal(() => chain.limit(1).dump()).operation).toBe('limit');
	});

	it('refuses invalid builder input (RF-3)', () => {
		const s = () => arm().unionAll(arm());
		const cases: [() => unknown, string, string][] = [
			[
				() => s().orderBy('id', 'ascending' as never),
				'orderBy',
				"direction of 'id' must be 'asc' or 'desc'",
			],
			[
				() => s().orderBy([{ column: 'id', nulls: 'middle' as never }]),
				'orderBy',
				"nulls of 'id' must be 'first' or 'last'",
			],
			[
				() => s().orderBy(Array(1)),
				'orderBy',
				'a set operation is ordered by the name of an output column of its first query',
			],
			[
				() => s().orderBy([]),
				'orderBy',
				'a set operation is ordered by an output column name, or a non-empty list of { column, direction?, nulls? }',
			],
			[
				() => s().orderBy(''),
				'orderBy',
				'a set operation is ordered by the name of an output column of its first query',
			],
			[
				() => s().orderBy([{ column: 1 as never }]),
				'orderBy',
				'a set operation is ordered by the name of an output column of its first query',
			],
			[
				() => s().orderBy(compilableOrm.tables.employees.id as never, 'desc'),
				'orderBy',
				'a set operation is ordered by an output column name; column refs and expressions are not accepted',
			],
			[
				() =>
					(s().orderBy as (...args: unknown[]) => unknown)(
						[{ column: 'id' }],
						'desc',
					),
				'orderBy',
				'a list of keys carries its direction and nulls in each entry, not as further arguments',
			],
			[
				() =>
					(s().orderBy as (...args: unknown[]) => unknown)(
						[{ column: 'id' }],
						undefined,
						{ nulls: 'first' },
					),
				'orderBy',
				'a list of keys carries its direction and nulls in each entry, not as further arguments',
			],
			[
				() => s().limit(-1),
				'limit',
				'limit must be a non-negative safe integer',
			],
			[
				() => s().offset(1.5),
				'offset',
				'offset must be a non-negative safe integer',
			],
			[
				() => s().offset(2 ** 53),
				'offset',
				'offset must be a non-negative safe integer',
			],
		];
		for (const [call, operation, reason] of cases) {
			const refused = refusal(call);
			expect(refused.operation).toBe(operation);
			expect(refused.reason).toBe(reason);
		}
		expect(() => s().orderBy('id', null as never)).toThrow(
			"Invalid orderBy: direction of 'id' must be 'asc' or 'desc'",
		);
	});
});
