/**
 * @fileoverview FEAT-134: NQL tag interpolation binds values as compiler params.
 */

import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { type NqlCompilerOptions, compile as nqlCompile } from '@dbsp/nql';
import type { CompiledNqlQuery, NqlProgramSequenceStep } from '@dbsp/types';
import { NQL_INTERNAL_COMPILER_OPTIONS } from '@dbsp/types/internal';
import { describe, expect, it, vi } from 'vitest';
import type {
	Adapter,
	CompiledQuery,
	CompileOptions,
	Dump,
} from '../adapter.js';
import type { MutationIntent, QueryIntent } from '../intent-ast.js';
import { type PlanReport, plan } from '../planner.js';
import { InvalidOperationError } from './errors.js';
import { eq } from './filters.js';
import {
	createHookManager,
	type ErrorHookContext,
	getHookStore,
	type MutationHookContext,
	type QueryHookContext,
} from './hooks.js';
import type { MutationDump } from './mutation-builders.js';
import { createNqlTag, nqlRaw } from './nql.js';
import { createOrm } from './orm.js';
import { ref, schema } from './schema.js';
import { subquery } from './subquery-builder.js';

function createParamTestTag() {
	const db = schema({
		users: {
			id: 'integer',
			name: 'string',
			active: 'boolean',
			createdAt: 'timestamp',
			profile: 'json',
		},
	} as const);

	return createNqlTag(db.definition, db.model, createPgCompileOnlyAdapter());
}

function createParamTestSchema() {
	return schema({
		users: {
			id: 'integer',
			name: 'string',
			active: 'boolean',
			createdAt: 'timestamp',
			profile: 'json',
		},
	} as const);
}

function createMutationPipelineTestSchema() {
	return schema({
		users: {
			id: 'integer',
			name: 'string',
			active: 'boolean',
		},
		archivedUsers: {
			id: 'integer',
			name: 'string',
			active: 'boolean',
		},
	} as const);
}

function compileNqlBundle(
	source: string,
	model: Parameters<typeof nqlCompile>[1],
	params: Readonly<Record<string, unknown>>,
): CompiledNqlQuery {
	const options = {
		params,
		[NQL_INTERNAL_COMPILER_OPTIONS]: { allowInternalParams: true },
	} satisfies NqlCompilerOptions & {
		readonly [NQL_INTERNAL_COMPILER_OPTIONS]: {
			readonly allowInternalParams: true;
		};
	};
	const result = nqlCompile(source, model, undefined, options);
	if (!result.success || result.ast === undefined) {
		throw new Error(
			`Expected NQL source to compile: ${result.errors?.map((error) => error.message).join(', ') ?? 'no AST produced'}`,
		);
	}
	return result.ast;
}

function markExecutionAvailable(adapter: Adapter): void {
	Object.defineProperty(adapter, 'connectionAvailability', {
		value: { status: 'available' },
		configurable: true,
	});
}

function expectQueryIntent(intent: QueryIntent | MutationIntent): QueryIntent {
	if (intent.type !== 'select') {
		throw new Error(`Expected a query intent, received ${intent.type}`);
	}
	return intent;
}

function expectQueryDump(dump: Dump | MutationDump): Dump & {
	readonly plan: NonNullable<Dump['plan']>;
} {
	if (!('plan' in dump) || dump.plan === undefined) {
		throw new Error('Expected a query dump, received a mutation dump');
	}
	return dump as Dump & { readonly plan: NonNullable<Dump['plan']> };
}

function expectUnplannedReadDump(dump: Dump | MutationDump): Dump {
	if (!('params' in dump)) {
		throw new Error(
			'Expected an unplanned read dump, received a mutation dump.',
		);
	}
	return dump;
}

function expectSelectColumns(intent: QueryIntent): readonly unknown[] {
	if (!intent.select || !('columns' in intent.select)) {
		throw new Error('Expected an expression select');
	}
	return intent.select.columns;
}

function withParameters<T>(
	query: CompiledQuery<T>,
	parameters: readonly unknown[],
): CompiledQuery<T> {
	return Object.defineProperties(Object.create(Object.getPrototypeOf(query)), {
		...Object.getOwnPropertyDescriptors(query),
		parameters: { value: parameters, enumerable: true },
	}) as CompiledQuery<T>;
}

function expectNoOwnSymbols(
	value: unknown,
	seen = new WeakSet<object>(),
): void {
	if (typeof value !== 'object' || value === null || seen.has(value)) {
		return;
	}

	seen.add(value);
	expect(Object.getOwnPropertySymbols(value)).toEqual([]);

	const childValues = Array.isArray(value)
		? value
		: Object.values(value as Record<string, unknown>);
	for (const child of childValues) {
		expectNoOwnSymbols(child, seen);
	}
}

function findObjects(
	value: unknown,
	predicate: (value: Record<string, unknown>) => boolean,
	matches: Record<string, unknown>[] = [],
	seen = new WeakSet<object>(),
): Record<string, unknown>[] {
	if (typeof value !== 'object' || value === null || seen.has(value)) {
		return matches;
	}

	seen.add(value);
	if (!Array.isArray(value) && predicate(value as Record<string, unknown>)) {
		matches.push(value as Record<string, unknown>);
	}

	const childValues = Array.isArray(value)
		? value
		: Object.values(value as Record<string, unknown>);
	for (const child of childValues) {
		findObjects(child, predicate, matches, seen);
	}
	return matches;
}

function findFirstObject(
	value: unknown,
	predicate: (value: Record<string, unknown>) => boolean,
): Record<string, unknown> {
	const match = findObjects(value, predicate)[0];
	expect(match).toBeDefined();
	return match!;
}

describe('FEAT-134 NQL tag params', () => {
	it('compiles public orm.nql tag interpolations through dump', () => {
		const db = createParamTestSchema();
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter(),
		});

		const dump = expectQueryDump(
			orm.nql<{
				id: number;
				name: string;
			}>`users | where id = ${5} and name = ${"O'Brien"}`.dump(),
		);

		expect(dump.params).toEqual([5, "O'Brien"]);
		expect(dump.sql).toMatch(/\$1\b/);
		expect(dump.sql).toMatch(/\$2\b/);
		expect(dump.sql).not.toContain("O'Brien");
	});

	it('binds scalar interpolations as SQL params', () => {
		const nql = createParamTestTag();
		const dump = expectQueryDump(
			nql<{
				id: number;
				name: string;
			}>`users | where id = ${5} and name = ${"O'Brien"}`.dump(),
		);

		expect(dump.params).toEqual([5, "O'Brien"]);
		expect(dump.sql).toMatch(/\$1\b/);
		expect(dump.sql).toMatch(/\$2\b/);
		expect(dump.sql).not.toContain("O'Brien");
	});

	it('binds tag arrays through ANY', () => {
		const nql = createParamTestTag();
		const dump = expectQueryDump(
			nql<{
				id: number;
			}>`users | where id = ANY(${[1, 2, 3]})`.dump(),
		);

		expect(dump.params).toEqual([[1, 2, 3]]);
		expect(dump.sql).toMatch(/ANY\s*\(/i);
		expect(dump.sql).toMatch(/\$1\b/);
	});

	it('refuses a self-containing interpolated array by name (#1170)', () => {
		const nql = createParamTestTag();
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);

		const refusal = new Error(
			'NQL compilation failed: Named parameter :__p0[0] contains a cycle If an interpolation was intended as NQL structure, wrap a trusted fragment with nqlRaw().',
		);
		expect(() => nql`users | where id = ANY(${cyclic})`.dump()).toThrow(
			refusal,
		);
		expect(() => nql`insert into users set name = ${cyclic}`.dump()).toThrow(
			refusal,
		);
	});

	it('keeps limit interpolation working through params', () => {
		const nql = createParamTestTag();

		const intent = expectQueryIntent(
			nql<unknown>`users | limit ${10}`.toIntentIR(),
		);
		const dump = expectQueryDump(nql<unknown>`users | limit ${10}`.dump());

		expect(intent.limit).toEqual({ kind: 'param', value: 10 });
		expect(dump.sql).toMatch(/limit\s+\$1/i);
		expect(dump.params).toEqual([10]);
	});

	it('binds interpolated JSON keys in json_exists()', () => {
		const nql = createParamTestTag();
		const dump = expectQueryDump(
			nql<unknown>`users | where json_exists(profile, ${'email'})`.dump(),
		);

		expect(dump.params).toEqual(['email']);
		expect(dump.sql).toMatch(/\?/);
		expect(dump.sql).toMatch(/\$1\b/);
	});

	it('binds interpolated JSON paths in json_extract()', () => {
		const nql = createParamTestTag();
		const dump = expectQueryDump(
			nql<unknown>`users | where json_extract(profile, ${'role'}) = ${'admin'}`.dump(),
		);

		expect(dump.params).toEqual(['role', 'admin']);
		expect(dump.sql).toMatch(/->/);
		expect(dump.sql).toMatch(/\$1\b/);
		expect(dump.sql).toMatch(/\$2\b/);
	});

	it('binds interpolated JSON keys in ? operator', () => {
		const nql = createParamTestTag();
		const dump = expectQueryDump(
			nql<unknown>`users | where profile ? ${'timezone'}`.dump(),
		);

		expect(dump.params).toEqual(['timezone']);
		expect(dump.sql).toMatch(/\?/);
		expect(dump.sql).toMatch(/\$1\b/);
	});

	it('splices nqlRaw fragments verbatim', () => {
		const nql = createParamTestTag();

		const intent = expectQueryIntent(
			nql<unknown>`users | ${nqlRaw('order by createdAt desc')}`.toIntentIR(),
		);

		expect(intent.orderBy).toEqual([{ field: 'createdAt', direction: 'desc' }]);
	});

	it('binds plain strings instead of treating them as structure', () => {
		const nql = createParamTestTag();

		expect(() => {
			nql<unknown>`users | ${'order by createdAt desc'}`.toIntentIR();
		}).toThrow(/nqlRaw\(\)/);
	});

	it('rejects reserved generated param names in static source', () => {
		const nql = createParamTestTag();

		expect(() => {
			nql<unknown>`users | where id = :__p0`.toIntentIR();
		}).toThrow(/reserved.*__p/i);
	});

	it('allows reserved-looking text inside string literals', () => {
		const nql = createParamTestTag();

		const intent = expectQueryIntent(
			nql<unknown>`users | where name = ':__p0'`.toIntentIR(),
		);

		expect(intent.where).toMatchObject({
			kind: 'comparison',
			field: 'name',
			operator: 'eq',
			value: ':__p0',
		});
	});

	it('rejects reserved generated param names inside raw fragments', () => {
		const nql = createParamTestTag();

		expect(() => {
			nql<unknown>`users | ${nqlRaw('where id = :__p0')}`.toIntentIR();
		}).toThrow(/reserved.*__p/i);
	});

	it('rejects a generated param swallowed by raw quote fragments', () => {
		const nql = createParamTestTag();

		expect(() => {
			nql<unknown>`users | where name = ${nqlRaw("'")}${'Alice'}${nqlRaw("'")}`.toIntentIR();
		}).toThrow(/:__p0.*raw.*fragment/i);
	});

	it('rejects a generated param swallowed by a raw comment fragment', () => {
		const nql = createParamTestTag();

		expect(() => {
			nql<unknown>`users | where id = 1 ${nqlRaw('#')}${2}${nqlRaw(
				'\n',
			)}`.toIntentIR();
		}).toThrow(/:__p0.*raw.*fragment/i);
	});

	it('keeps mixed raw and bound slots deterministic', () => {
		const nql = createParamTestTag();
		const makeDump = () =>
			nql<unknown>`users | where active = ${true} | ${nqlRaw(
				'order by createdAt desc',
			)} | where name = ${'Alice'}`.dump();

		const first = expectQueryDump(makeDump());
		const second = expectQueryDump(makeDump());

		expect(first.params).toEqual([true, 'Alice']);
		expect(second.params).toEqual([true, 'Alice']);
		expect(second.sql).toBe(first.sql);
	});

	it('binds adjacent interpolations in a valid list context', () => {
		const nql = createParamTestTag();

		const intent = expectQueryIntent(
			nql<unknown>`users | where id in (${1}, ${2})`.toIntentIR(),
		);
		const dump = expectQueryDump(
			nql<unknown>`users | where id in (${1}, ${2})`.dump(),
		);

		expect(intent.where).toMatchObject({
			kind: 'in',
			field: 'id',
			values: [
				{ kind: 'param', value: 1 },
				{ kind: 'param', value: 2 },
			],
		});
		expect(dump.params).toEqual([[1, 2]]);
		expect(dump.sql).toMatch(/\$1\b/);
	});

	it('returns public toIntentIR() with explicit param nodes and no value markers', () => {
		const nql = createParamTestTag();

		const intent = expectQueryIntent(
			nql<unknown>`users | where id = ${5} and id in (${1}, ${2}) and createdAt between ${'2026-01-01'} and ${'2026-12-31'} | select case when active = true then ${'yes'} else ${'no'} end as label, coalesce(name, ${'anon'}) as display`.toIntentIR(),
		);

		expectNoOwnSymbols(intent);
		expect(
			findFirstObject(
				intent,
				(node) => node.kind === 'comparison' && node.field === 'id',
			).value,
		).toEqual({ kind: 'param', value: 5 });
		expect(
			findFirstObject(intent, (node) => node.kind === 'in').values,
		).toEqual([
			{ kind: 'param', value: 1 },
			{ kind: 'param', value: 2 },
		]);
		expect(
			findFirstObject(intent, (node) => node.kind === 'range').value,
		).toEqual({
			lower: { kind: 'param', value: '2026-01-01' },
			upper: { kind: 'param', value: '2026-12-31' },
		});

		const caseNode = findFirstObject(intent, (node) => node.kind === 'case');
		expect(
			(caseNode.when as ReadonlyArray<Record<string, unknown>>)[0]?.result,
		).toEqual({ kind: 'param', value: 'yes' });
		expect(caseNode.else).toEqual({ kind: 'param', value: 'no' });

		expect(
			findFirstObject(
				intent,
				(node) => node.kind === 'function' && node.name === 'coalesce',
			).args,
		).toEqual(['name', { kind: 'param', value: 'anon' }]);
	});

	it('returns dump().plan with explicit param nodes while keeping SQL params', () => {
		const nql = createParamTestTag();

		const dump = expectQueryDump(
			nql<unknown>`users | where id = ${5} and id in (${1}, ${2})`.dump(),
		);

		expect(dump.plan).toBeDefined();
		expectNoOwnSymbols(dump.plan);
		expect(
			findFirstObject(
				dump.plan,
				(node) => node.kind === 'comparison' && node.field === 'id',
			).value,
		).toEqual({ kind: 'param', value: 5 });
		expect(dump.params).toEqual([5, [1, 2]]);
	});

	it('returns clean public plan()', () => {
		const nql = createParamTestTag();

		const plan = nql<unknown>`users | where id = ${5}`.plan();

		expectNoOwnSymbols(plan);
		expect(
			findFirstObject(
				plan,
				(node) => node.kind === 'comparison' && node.field === 'id',
			).value,
		).toEqual({ kind: 'param', value: 5 });
	});

	it('passes explicit param nodes to the adapter without sidecar options', () => {
		const db = createParamTestSchema();
		const base = createPgCompileOnlyAdapter() as unknown as Adapter;
		let compileValue: unknown;
		let compileOptions: unknown;
		const adapter: Adapter = {
			...base,
			compile<T = unknown>(
				plan: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			) {
				if (!('intent' in plan)) {
					throw new Error('Expected a query plan');
				}
				const comparison = findFirstObject(
					plan.intent,
					(node) => node.kind === 'comparison' && node.field === 'id',
				);
				compileValue = comparison.value;
				compileOptions = options;
				return base.compile<T>(plan, options);
			},
			createDump(plan, query, meta) {
				return base.createDump(plan, query, meta);
			},
		};
		const nql = createNqlTag(db.definition, db.model, adapter);

		const dump = expectQueryDump(nql<unknown>`users | where id = ${5}`.dump());

		expect(compileValue).toEqual({ kind: 'param', value: 5 });
		expect(compileOptions).toEqual({ model: db.model });
		expect(dump.params).toEqual([5]);
		expect(
			findFirstObject(
				dump.plan,
				(node) => node.kind === 'comparison' && node.field === 'id',
			).value,
		).toEqual({ kind: 'param', value: 5 });
		expectNoOwnSymbols(dump.plan);
	});

	it('keeps top-level SELECT param projection structure and alias', () => {
		const nql = createParamTestTag();

		const intent = expectQueryIntent(
			nql<unknown>`users | select ${5} as x`.toIntentIR(),
		);
		const dump = expectQueryDump(nql<unknown>`users | select ${5} as x`.dump());

		expectNoOwnSymbols(intent);
		expect(expectSelectColumns(intent)[0]).toEqual({
			kind: 'param',
			value: 5,
			as: 'x',
		});
		expect(dump.params).toEqual([5]);
		expect(dump.sql).toMatch(/\$1\b/);
	});

	it('keeps object-shaped SELECT param values as bound values, not structure', () => {
		const nql = createParamTestTag();
		const boundValue = { kind: 'column', column: 'name' };

		const intent = expectQueryIntent(
			nql<unknown>`users | select ${boundValue} as x`.toIntentIR(),
		);
		const dump = expectQueryDump(
			nql<unknown>`users | select ${boundValue} as x`.dump(),
		);

		expectNoOwnSymbols(intent);
		expect(expectSelectColumns(intent)[0]).toEqual({
			kind: 'param',
			value: boundValue,
			as: 'x',
		});
		expect(dump.params).toEqual([boundValue]);
		expect(dump.sql).toMatch(/\$1\b/);
	});

	it('fails cleanly for separator-less adjacent interpolations', () => {
		const nql = createParamTestTag();

		expect(() => {
			nql<unknown>`users | where id in (${1}${2})`.toIntentIR();
		}).toThrow(/NQL compilation failed/);
	});

	it('compiles bound mutation pipelines through the full NQL bundle', () => {
		const db = createMutationPipelineTestSchema();
		const base = createPgCompileOnlyAdapter() as unknown as Adapter;
		let compileInput: PlanReport | CompiledNqlQuery | undefined;
		let compileOptions: CompileOptions | undefined;
		const adapter: Adapter = {
			...base,
			compile<T = unknown>(
				plan: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			) {
				compileInput = plan;
				compileOptions = options;
				return base.compile<T>(plan, options);
			},
			createDump(plan, query, meta) {
				return base.createDump(plan, query, meta);
			},
		};
		const nql = createNqlTag(db.definition, db.model, adapter);

		const dump =
			nql<unknown>`users | where active = ${true} | select id, name, active | bind active_users
insert into archivedUsers from active_users`.dump() as MutationDump;

		expect(compileInput).toBeDefined();
		expect('bindings' in (compileInput as CompiledNqlQuery)).toBe(true);
		expect(
			(compileInput as CompiledNqlQuery).bindings?.has('active_users'),
		).toBe(true);
		expect(compileOptions?.model).toBe(db.model);
		expect(dump.sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT users.id, users.name, users.active FROM users WHERE users.active = $1) INSERT INTO "archivedUsers" (id, name, active) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name, __dbsp_write_source_1.active AS active FROM __dbsp_write_source_1',
		);
		expect(dump.params).toEqual([true]);
	});
});

describe('NQL mutation hook lifecycle', () => {
	it('passes write-source intents and default filters through the ordinary adapter compile entry', async () => {
		const fields = {
			id: { type: 'integer', primaryKey: true },
			active: 'boolean',
		} as const;
		const defaultFilters = { users: eq('active', true) };
		const db = schema({ users: fields, archivedUsers: fields }, undefined, {
			defaultFilters,
		});
		const base = createPgCompileOnlyAdapter() as unknown as Adapter;
		const requests: { input: unknown; options: CompileOptions | undefined }[] =
			[];
		const executeWithMeta = vi.fn(async (_query: CompiledQuery) => ({
			rows: [],
			rowCount: 1,
		}));
		const adapter: Adapter = {
			...base,
			compile<T = unknown>(
				input: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			) {
				requests.push({ input, options });
				return base.compile<T>(input, options);
			},
			executeWithMeta,
		};
		const orm = createOrm({ schema: db, adapter });
		const insert = orm.nql`insert into archivedUsers from users`;
		const upsert = orm.nql`upsert into archivedUsers on id from users`;
		const insertIntent = {
			type: 'insert_from',
			table: 'archivedUsers',
			source: 'users',
			sourceKind: 'declared',
		};
		const upsertIntent = {
			type: 'upsert_from',
			table: 'archivedUsers',
			source: 'users',
			sourceKind: 'declared',
			conflictColumns: ['id'],
		};
		expect(insert.toIntentIR()).toStrictEqual(insertIntent);
		expect(upsert.toIntentIR()).toStrictEqual(upsertIntent);
		await insert.run();
		await upsert.run();
		expect(
			requests.map(({ input }) => (input as CompiledNqlQuery).mutation),
		).toStrictEqual([insertIntent, upsertIntent]);
		expect(requests).toMatchObject([
			{
				input: { mutation: insertIntent },
				options: { defaultFilters, model: db.model },
			},
			{
				input: { mutation: upsertIntent },
				options: { defaultFilters, model: db.model },
			},
		]);
		expect(executeWithMeta).toHaveBeenCalledTimes(2);
	});

	it('runs beforeMutation and afterMutation hooks around NQL tag mutations', async () => {
		const db = createParamTestSchema();
		const base = createPgCompileOnlyAdapter() as unknown as Adapter;
		const events: string[] = [];
		const adapter: Adapter = {
			...base,
			compile<T = unknown>(
				plan: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			) {
				const compiled = base.compile<T>(plan, options);
				return withParameters<T>(compiled, ['compiled-param']);
			},
			executeWithMeta: async (_query: CompiledQuery) => ({
				rows: [{ id: 1 }],
				rowCount: 1,
			}),
		};
		const hooks = createHookManager()
			.beforeMutation((ctx) => {
				events.push(`before:${ctx.table}:${ctx.operation}:${ctx.cardinality}`);
				expect(ctx.sql).toBeUndefined();
				return ctx;
			})
			.afterMutation((ctx, rows) => {
				events.push(`after:${ctx.table}:${ctx.operation}:${rows.length}`);
				expect(ctx.sql).toMatch(/insert/i);
				expect(ctx.parameters).toEqual(['compiled-param']);
				expect(ctx.affectedRows).toBe(1);
				return rows.map(() => ({ id: 2 })) as typeof rows;
			});
		const orm = createOrm({
			schema: db,
			adapter,
			hooks,
		});

		const rows = await orm.nql<{
			id: number;
		}>`insert into users set name = ${'Alice'} | select id`.all();

		expect(events).toEqual([
			'before:users:insert:single',
			'after:users:insert:1',
		]);
		expect(rows).toEqual([{ id: 2 }]);
	});

	it('runs onError hooks when NQL tag mutation execution fails', async () => {
		const db = createParamTestSchema();
		const base = createPgCompileOnlyAdapter() as unknown as Adapter;
		const transformed = new Error('transformed NQL mutation error');
		const failure = new Error('adapter failed');
		const errors: ErrorHookContext[] = [];
		const adapter: Adapter = {
			...base,
			compile<T = unknown>(
				plan: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			) {
				const compiled = base.compile<T>(plan, options);
				return withParameters<T>(compiled, compiled.parameters);
			},
			executeWithMeta: async () => {
				throw failure;
			},
		};
		const hooks = createHookManager().onError((ctx) => {
			errors.push(ctx);
			return transformed;
		});
		const orm = createOrm({
			schema: db,
			adapter,
			hooks,
		});

		await expect(
			orm.nql<unknown>`insert into users set name = ${'Alice'}`.run(),
		).rejects.toBe(transformed);
		expect(errors).toEqual([
			expect.objectContaining({
				table: 'users',
				operation: 'insert',
				phase: 'execute',
				sql: 'INSERT INTO users (name) VALUES ($1)',
			}),
		]);
		expect(errors[0]?.error).toBe(failure);
	});

	it('names the stage of an NQL mutation that fails around its execution', async () => {
		const compileFailure = new Error('compile failed');
		const hookFailure = new Error('hook failed');
		const readFailure = new Error('list unreadable');
		const insert =
			'INSERT INTO users (name) VALUES ($1) RETURNING users.id AS id';
		const run = async (
			failure: Error,
			hooks: ReturnType<typeof createHookManager>,
			compileFails = false,
		) => {
			const base = createPgCompileOnlyAdapter() as unknown as Adapter;
			const executeWithMeta = vi.fn(async () => ({
				rows: [{ id: 1 }],
				rowCount: 1,
			}));
			const errors: ErrorHookContext[] = [];
			const calls: string[] = [];
			const orm = createOrm({
				schema: createParamTestSchema(),
				adapter: {
					...base,
					compile: ((input, options) => {
						calls.push('compile');
						if (compileFails) throw compileFailure;
						return base.compile(input, options);
					}) as Adapter['compile'],
					executeWithMeta,
				} as unknown as Adapter,
				hooks: hooks
					.beforeMutation(() => {
						calls.push('before');
						return undefined;
					})
					.onError((ctx) => {
						errors.push(ctx);
						return undefined;
					}),
			});
			const outcome =
				await orm.nql`insert into users set name = ${'Ada'} | select id`
					.all()
					.catch((error: unknown) => error);
			expect(outcome).toBe(failure);
			expect(errors[0]?.error).toBe(failure);
			return {
				calls,
				executions: executeWithMeta.mock.calls.length,
				errors: errors.map((ctx) => [
					ctx.phase,
					'sql' in ctx ? ctx.sql : 'no sql member',
				]),
			};
		};

		expect(await run(compileFailure, createHookManager(), true)).toEqual({
			calls: ['before', 'compile'],
			executions: 0,
			errors: [['prepare', 'no sql member']],
		});
		expect(
			await run(
				hookFailure,
				createHookManager().afterMutation(() => {
					throw hookFailure;
				}),
			),
		).toEqual({
			calls: ['before', 'compile'],
			executions: 1,
			errors: [['afterMutation', insert]],
		});
		// The statement's result is built from the list the hook returned.
		expect(
			await run(
				readFailure,
				createHookManager().afterMutation((_ctx, rows) => {
					const unreadable = [...(rows as readonly unknown[])];
					unreadable[Symbol.iterator] = () => {
						throw readFailure;
					};
					return unreadable as typeof rows;
				}),
			),
		).toEqual({
			calls: ['before', 'compile'],
			executions: 1,
			errors: [['afterMutation', insert]],
		});
	});
});

describe('NQL beforeMutation written values', () => {
	/** The real compile-only adapter; the executor records what it receives. */
	function recordingNqlOrm(
		hooks: ReturnType<typeof createHookManager>,
		onHookError?: () => 'continue' | 'abort',
	) {
		const db = createMutationPipelineTestSchema();
		const base = createPgCompileOnlyAdapter() as unknown as Adapter;
		const statements: { sql: string; parameters: unknown[] }[] = [];
		const compile = vi.fn(
			<T = unknown>(
				plan: PlanReport | CompiledNqlQuery,
				options?: CompileOptions,
			) => base.compile<T>(plan, options),
		);
		const adapter: Adapter = {
			...base,
			compile: compile as unknown as Adapter['compile'],
			executeWithMeta: async (query: CompiledQuery) => {
				statements.push({ sql: query.sql, parameters: [...query.parameters] });
				return { rows: [{ id: 1 }], rowCount: 1 };
			},
		};
		const orm = createOrm({
			schema: db,
			adapter,
			hooks,
			...(onHookError && { onHookError }),
		});
		return { orm, statements, compile };
	}
	type Cell = { kind: 'param'; value: unknown };
	const before = (
		hook: (ctx: MutationHookContext<Record<string, unknown>>) => unknown,
	) => createHookManager().beforeMutation(hook as never);
	type Ctx = { data?: unknown; intent: unknown };

	it('executes the data a beforeMutation hook returns for an NQL insert', async () => {
		const { orm, statements } = recordingNqlOrm(
			before((ctx) => ({
				...ctx,
				data: { ...(ctx.data as Record<string, unknown>), name: 'injected' },
			})),
		);

		await orm.nql<unknown>`insert into users set name = ${'caller'}`.run();

		expect(statements).toEqual([
			{ sql: 'INSERT INTO users (name) VALUES ($1)', parameters: ['injected'] },
		]);
	});

	it('gives each run of an NQL tag its own values', async () => {
		const appendH = before((ctx) => {
			const data = ctx.data as Record<string, Cell>;
			if (data.name) data.name.value = `${data.name.value}+h`;
			return undefined;
		});
		const { orm, statements } = recordingNqlOrm(appendH);
		const tag = orm.nql<unknown>`insert into users set name = ${'caller'}`;
		await tag.run();
		await tag.run();
		const dumped = tag.dump() as MutationDump;
		(dumped.intent as unknown as { values: Record<string, Cell>[] }).values[0]!
			.name!.value = 'changed-by-dump';
		await tag.run();
		expect(statements.map((s) => s.parameters)).toEqual([
			['caller+h'],
			['caller+h'],
			['caller+h'],
		]);

		const plain = recordingNqlOrm(createHookManager());
		const upsert = plain.orm
			.nql<unknown>`upsert into users on id set id = ${1}, name = ${'a'} | select id`;
		const upsertDump = upsert.dump() as MutationDump;
		const upsertIntent = upsertDump.intent as unknown as {
			onConflict: { columns: string[] };
			returning: string[];
		};
		upsertIntent.onConflict.columns.push('name');
		upsertIntent.returning.length = 0;
		await upsert.run();
		expect(plain.statements.at(-1)!.sql).toBe(upsertDump.sql);

		const projected = plain.orm
			.nql<unknown>`insert into users set name = ${'a'} | select id as refId`;
		const projectedDump = projected.dump() as MutationDump;
		(
			projectedDump.intent as unknown as {
				returningItems: { source: string }[];
			}
		).returningItems[0]!.source = 'name';
		await projected.run();
		expect(plain.statements.at(-1)!.sql).toBe(projectedDump.sql);

		const upsertFrom = plain.orm
			.nql<unknown>`upsert into archivedUsers on id from users where active = true limit ${2}`;
		const upsertFromDump = upsertFrom.dump() as MutationDump;
		const fromIntent = upsertFromDump.intent as unknown as {
			conflictColumns: string[];
			limit: Cell;
		};
		fromIntent.conflictColumns.push('name');
		fromIntent.limit.value = 99;
		await upsertFrom.run();
		expect(plain.statements.at(-1)).toEqual({
			sql: upsertFromDump.sql,
			parameters: [...upsertFromDump.params],
		});
		expect(upsertFromDump.params).toContain(2);

		const insertFrom = plain.orm
			.nql<unknown>`insert into archivedUsers from users where active = true limit ${3}`;
		const insertFromDump = insertFrom.dump() as MutationDump;
		(insertFromDump.intent as unknown as { limit: Cell }).limit.value = 99;
		await insertFrom.run();
		expect(plain.statements.at(-1)).toEqual({
			sql: insertFromDump.sql,
			parameters: [...insertFromDump.params],
		});
		expect(insertFromDump.params).toContain(3);
	});

	it('feeds both branches of an NQL upsert from its accepted row', async () => {
		const run = async (hook: (ctx: Ctx) => unknown) => {
			const { orm, statements } = recordingNqlOrm(before(hook));
			await orm.nql<unknown>`upsert into users on id set id = ${1}, name = ${'caller'}`.run();
			return statements[0]!.parameters;
		};
		const hookless = recordingNqlOrm(createHookManager());
		await hookless.orm
			.nql<unknown>`upsert into users on id set id = ${1}, name = ${'caller'}`.run();
		expect(hookless.statements[0]!.parameters).toEqual([
			1,
			'caller',
			1,
			'caller',
		]);

		expect(
			await run((ctx) => ({
				...ctx,
				data: { ...(ctx.data as Record<string, unknown>), name: 'injected' },
			})),
		).toEqual([1, 'injected', 1, 'injected']);

		let shared: boolean | undefined;
		expect(
			await run((ctx) => {
				const intent = ctx.intent as {
					values: unknown[];
					action: { set: unknown };
				};
				shared =
					ctx.data === intent.values[0] && ctx.data === intent.action.set;
				(ctx.data as Record<string, Cell>).name!.value = 'edited';
				return undefined;
			}),
		).toEqual([1, 'edited', 1, 'edited']);
		expect(shared).toBe(true);

		expect(
			await run((ctx) => ({
				...ctx,
				data: [{ ...(ctx.data as Record<string, unknown>), name: 'one' }],
			})),
		).toEqual([1, 'one', 1, 'one']);

		for (const [hook, message] of [
			[(ctx: Ctx) => ({ ...ctx, data: [] }), 'No values provided for upsert'],
			[
				(ctx: Ctx) => ({ ...ctx, data: [ctx.data, { id: 2 }] }),
				"beforeMutation hook changed 'data'; a beforeMutation hook may change only data and correlationId",
			],
			[
				(ctx: Ctx) => ({ ...ctx, data: [ctx.data, ctx.data] }),
				"beforeMutation hook changed 'data'; a beforeMutation hook may change only data and correlationId",
			],
		] as const) {
			const onHookError = vi.fn(() => 'abort' as const);
			const refused = recordingNqlOrm(before(hook), onHookError);
			const error = await refused.orm
				.nql<unknown>`upsert into users on id set id = ${1}, name = ${'caller'}`
				.run()
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(InvalidOperationError);
			expect((error as Error).message).toContain(message);
			expect(onHookError).toHaveBeenCalledOnce();
			expect(refused.compile).not.toHaveBeenCalled();
			expect(refused.statements).toEqual([]);
		}

		expect(await run(() => undefined)).toEqual(
			hookless.statements[0]!.parameters,
		);
	});

	it("discards a failed hook's param cell edit under continue", async () => {
		const { orm, statements } = recordingNqlOrm(
			before((ctx) => {
				(ctx.data as Record<string, Cell>).name!.value = 'x';
				throw new Error('hook failed');
			}),
			() => 'continue',
		);

		await orm.nql<unknown>`insert into users set name = ${'caller'}`.run();

		expect(statements[0]!.parameters).toEqual(['caller']);
	});

	it('checks NQL beforeMutation cells as interpolations', async () => {
		const selfContaining: unknown[] = [];
		selfContaining.push(selfContaining);
		for (const [value, message] of [
			[
				undefined,
				"beforeMutation value for column 'name' must not be undefined; use null to bind SQL NULL",
			],
			[
				Number.NaN,
				"beforeMutation value for column 'name' must be a finite number",
			],
			[
				selfContaining,
				"beforeMutation value for column 'name[0]' contains a cycle",
			],
		] as const) {
			const onHookError = vi.fn(() => 'abort' as const);
			const { orm, statements } = recordingNqlOrm(
				before((ctx) => {
					(ctx.data as Record<string, Cell>).name!.value = value;
					return undefined;
				}),
				onHookError,
			);
			const error =
				await orm.nql<unknown>`insert into users set name = ${'caller'}`
					.run()
					.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(InvalidOperationError);
			expect((error as Error).message).toContain(message);
			expect(onHookError).toHaveBeenCalledOnce();
			expect(statements).toEqual([]);
		}

		const nulled = recordingNqlOrm(
			before((ctx) => {
				(ctx.data as Record<string, Cell>).name!.value = null;
				return undefined;
			}),
		);
		await nulled.orm
			.nql<unknown>`insert into users set name = ${'caller'}`.run();
		expect(nulled.statements[0]!.parameters).toEqual([null]);
	});

	it('executes the NQL cell values it checked', async () => {
		let reads = 0;
		const { orm, statements } = recordingNqlOrm(
			before((ctx) => {
				const data = { ...(ctx.data as Record<string, unknown>) };
				Object.defineProperty(data, 'name', {
					enumerable: true,
					get: () => (reads++ === 0 ? 'checked' : Number.NaN),
				});
				return { ...ctx, data };
			}),
		);

		await orm.nql<unknown>`insert into users set name = ${'caller'}`.run();

		expect(statements[0]!.parameters).toEqual(['checked']);
	});

	it('discards a failed hook edit of a null-prototype param cell under continue', async () => {
		const { orm, statements } = recordingNqlOrm(
			createHookManager()
				.beforeMutation(((
					ctx: MutationHookContext<Record<string, unknown>>,
				) => {
					const cell = Object.assign(Object.create(null), {
						kind: 'param',
						value: 'first',
					});
					return { ...ctx, data: { name: cell } };
				}) as never)
				.beforeMutation(((ctx: MutationHookContext<Record<string, Cell>>) => {
					(ctx.data as Record<string, Cell>).name!.value = 'failed';
					throw new Error('hook failed');
				}) as never),
			() => 'continue',
		);

		await orm.nql<unknown>`insert into users set name = ${'caller'}`.run();

		expect(statements[0]!.parameters).toEqual([
			{ kind: 'param', value: 'first' },
		]);
	});

	it('refuses an expression value in NQL beforeMutation data', async () => {
		const { orm, statements, compile } = recordingNqlOrm(
			before((ctx) => ({
				...ctx,
				data: {
					...(ctx.data as Record<string, unknown>),
					name: subquery('users').select('name'),
				},
			})),
		);

		const error =
			await orm.nql<unknown>`insert into users set name = ${'caller'}`
				.run()
				.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect((error as Error).message).toContain(
			"beforeMutation value for column 'name' is a query builder; an NQL mutation's hook data must be a plain value or a param cell",
		);
		expect(compile).not.toHaveBeenCalled();
		expect(statements).toEqual([]);
	});
});

describe('FEAT-134 nqlRaw brand guard', () => {
	it('uses a non-enumerable own symbol brand', () => {
		const raw = nqlRaw('order by createdAt desc');
		const symbols = Object.getOwnPropertySymbols(raw);

		expect(symbols).toHaveLength(1);
		expect(Object.getOwnPropertyDescriptor(raw, symbols[0]!)?.enumerable).toBe(
			false,
		);
	});

	it('does not accept forged raw-shaped objects', () => {
		const nql = createParamTestTag();
		const forged = { fragment: 'order by createdAt desc' };

		expect(() => {
			nql<unknown>`users | ${forged}`.toIntentIR();
		}).toThrow(/nqlRaw\(\)/);
	});

	it('does not accept structuredClone output as raw', () => {
		const nql = createParamTestTag();
		const cloned = structuredClone(nqlRaw('order by createdAt desc'));

		expect(() => {
			nql<unknown>`users | ${cloned}`.toIntentIR();
		}).toThrow(/nqlRaw\(\)/);
	});

	it('does not accept an inherited raw brand', () => {
		const nql = createParamTestTag();
		const inherited = Object.create(nqlRaw('order by createdAt desc'));

		expect(() => {
			nql<unknown>`users | ${inherited}`.toIntentIR();
		}).toThrow(/nqlRaw\(\)/);
	});
});

describe('NQL CTE and set-operation bundles', () => {
	const cteSource = [
		'with active_users as (users | where active = :__p0 | select id, name)',
		'active_users | where name = :__p1 | select id, name',
	].join('\n');
	const setOperationSource =
		'users | where active = :__p0 | select id, name | union (users | where name = :__p1 | select id, name)';

	it.each([
		['CTE', cteSource],
		['set operation', setOperationSource],
	])(
		'%s dumps the original bundle without a semantic plan',
		(shape, source) => {
			const db = createParamTestSchema();
			const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
			const expectedBundle = compileNqlBundle(source, db.model, {
				__p0: true,
				__p1: 'Ada',
			});
			const expected = adapter.compile(expectedBundle, { model: db.model });
			const orm = createOrm({ schema: db, adapter });
			const dumpResult =
				shape === 'CTE'
					? orm.nql<unknown>`with active_users as (users | where active = ${true} | select id, name)
active_users | where name = ${'Ada'} | select id, name`.dump({
							queryName: 'top-users',
							correlationId: 'corr-752',
						})
					: orm.nql<unknown>`users | where active = ${true} | select id, name | union (users | where name = ${'Ada'} | select id, name)`.dump(
							{
								queryName: 'top-users',
								correlationId: 'corr-752',
							},
						);
			const dump = expectUnplannedReadDump(dumpResult);

			expect(dump.sql).toBe(expected.sql);
			expect(dump.params).toEqual(expected.parameters);
			expect('plan' in dump).toBe(false);
			expect(dump.meta).toMatchObject({
				queryName: 'top-users',
				correlationId: 'corr-752',
			});
			expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
		},
	);

	it('AC10 unplanned-read-dump: a read binding before a union dumps one statement without plan or sequence', () => {
		const db = createParamTestSchema();
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter(),
		});

		const dump = expectUnplannedReadDump(
			orm.nql<unknown>`users | where active = ${true} | select id | bind a
a | select id | union (users | where name = ${'Ada'} | select id)`.dump({
				queryName: 'bound-union',
				correlationId: 'corr-1055',
			}),
		);

		expect(dump.sql).toBe(
			'WITH a AS (SELECT users.id FROM users WHERE users.active = $1) SELECT a.id FROM a UNION SELECT users.id FROM users WHERE users.name = $2',
		);
		expect(dump.params).toEqual([true, 'Ada']);
		expect('plan' in dump).toBe(false);
		expect('sequence' in dump).toBe(false);
		expect(dump.meta).toMatchObject({
			queryName: 'bound-union',
			correlationId: 'corr-1055',
		});
		expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
	});

	it.each([
		['CTE', cteSource, ''],
		['set operation', setOperationSource, ''],
		['CTE after a write', cteSource, 'write'],
		['set operation after a write', setOperationSource, 'write'],
	])('%s refuses semantic planning and IntentIR', (_, source, write) => {
		const db = createParamTestSchema();
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter(),
		});
		const text =
			(write &&
				"update users set name = 'Eve' where id = 1 | select id | bind w\n") +
			source.replace(':__p0', 'true').replace(':__p1', "'Ada'");
		const builder = orm.nql<unknown>(
			Object.assign([text], { raw: [text] }) as TemplateStringsArray,
		);

		expect(() => builder.plan()).toThrow(
			'NQL CTE and set-operation queries do not have execution plans.',
		);
		expect(() => builder.toIntentIR()).toThrow(
			'NQL CTE and set-operation queries do not have IntentIR.',
		);
	});

	it('compiles and executes the original CTE bundle through all()', async () => {
		const db = createParamTestSchema();
		const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
		const expectedBundle = compileNqlBundle(cteSource, db.model, {
			__p0: true,
			__p1: 'Ada',
		});
		const compile = vi.spyOn(adapter, 'compile');
		const execute = vi.fn<NonNullable<Adapter['execute']>>(
			async <T>() => [{ id: 1, name: 'Ada' }] as T[],
		);
		adapter.execute = execute as unknown as NonNullable<Adapter['execute']>;
		markExecutionAvailable(adapter);
		const orm = createOrm({ schema: db, adapter });

		const rows = await orm.nql<{
			id: number;
			name: string;
		}>`with active_users as (users | where active = ${true} | select id, name)
active_users | where name = ${'Ada'} | select id, name`.all();

		expect(rows).toEqual([{ id: 1, name: 'Ada' }]);
		expect(compile).toHaveBeenCalledTimes(1);
		expect(compile.mock.calls[0]?.[0]).toEqual(expectedBundle);
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it('compiles a final set operation over a prior read binding as one bundle', () => {
		const db = createParamTestSchema();
		const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
		const source = [
			'users | where active = :__p0 | select id, name | bind active_users',
			'active_users | select id, name | union (users | where name = :__p1 | select id, name)',
		].join('\n');
		const expectedBundle = compileNqlBundle(source, db.model, {
			__p0: true,
			__p1: 'Ada',
		});
		const expected = adapter.compile(expectedBundle, { model: db.model });
		const orm = createOrm({ schema: db, adapter });

		const dumpResult =
			orm.nql<unknown>`users | where active = ${true} | select id, name | bind active_users
active_users | select id, name | union (users | where name = ${'Ada'} | select id, name)`.dump();
		const dump = expectUnplannedReadDump(dumpResult);

		expect(dump.sql).toBe(expected.sql);
		expect(dump.params).toEqual(expected.parameters);
		expect('plan' in dump).toBe(false);
	});

	it('refuses a CTE that takes the name of a bind before execution (#2096)', async () => {
		const db = createMutationPipelineTestSchema();
		const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
		const execute = vi.fn<NonNullable<Adapter['execute']>>(
			async <T>() => [] as T[],
		);
		adapter.execute = execute as unknown as NonNullable<Adapter['execute']>;
		markExecutionAvailable(adapter);
		const orm = createOrm({ schema: db, adapter });

		await expect(
			orm.nql<unknown>`users | where name = ${'Ada'} | select id | bind picked
with a as (picked | select id), picked as (users | select id) a | select id`.all(),
		).rejects.toThrow(
			"NQL name 'picked' is used by the bind of statement 1 and by the with clause of statement 2. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		);
		expect(execute).not.toHaveBeenCalled();
	});

	it('explain() of an NQL read follows the beforeQuery hooks', async () => {
		const db = createParamTestSchema();
		const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
		const explain = vi.fn(async (_query: CompiledQuery) => 'the plan');
		Object.assign(adapter, { explain });
		markExecutionAvailable(adapter);
		const orm = createOrm({
			schema: db,
			adapter,
			hooks: createHookManager().beforeQuery((ctx) => ({
				...ctx,
				intent: { ...ctx.intent, limit: 1 },
			})),
		});

		await expect(orm.nql`users | select id`.explain()).resolves.toBe(
			'the plan',
		);
		expect(explain.mock.calls.map(([query]) => query.sql)).toEqual([
			'SELECT users.id FROM users LIMIT 1',
		]);
		explain.mockClear();

		for (const fixed of [
			orm.nql`users | select id, name | bind found
found | select id`,
			orm.nql`with found as (users | select id, name) found | select id`,
			orm.nql`users | select id | union (users | select id)`,
		])
			await expect(fixed.explain()).rejects.toThrow(
				'beforeQuery cannot replace intent on a fixed',
			);
		expect(explain).not.toHaveBeenCalled();

		const execute = vi.fn();
		Object.assign(adapter, { execute });
		const { nql } = createOrm({ schema: db, adapter });
		await nql`with found as (users | select id, name) found | select id`.explain();
		await nql`users | select id | union (users | where id = ${2} | select id)`.explain();
		expect(
			explain.mock.calls.map(([query]) => [query.sql, query.parameters]),
		).toEqual([
			[
				'WITH found AS (SELECT users.id, users.name FROM users) SELECT found.id FROM found',
				[],
			],
			[
				'SELECT users.id FROM users UNION SELECT users.id FROM users WHERE users.id = $1',
				[2],
			],
		]);
		expect(execute).not.toHaveBeenCalled();
	});

	it('explain() refuses an NQL tag without an adapter', async () => {
		const db = createParamTestSchema();
		const hook = vi.fn();
		const nql = createNqlTag(
			db.definition,
			db.model,
			undefined,
			undefined,
			getHookStore(createHookManager().beforeQuery(hook).onError(hook)),
		);
		await expect(nql`users | select id`.explain()).rejects.toThrow(/adapter/);
		expect(hook).not.toHaveBeenCalled();
	});

	it('explain() refuses a program that writes before anything is sent', async () => {
		const db = createMutationPipelineTestSchema();
		const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
		const execute = vi.fn();
		const explain = vi.fn();
		const transaction = vi.fn();
		const beforeQuery = vi.fn();
		const beforeMutation = vi.fn();
		const onError = vi.fn();
		Object.assign(adapter, {
			execute,
			explain,
			transaction,
		});
		Object.defineProperty(adapter, 'capabilities', {
			value: { ...adapter.capabilities, supportsTransactions: true },
		});
		markExecutionAvailable(adapter);
		const orm = createOrm({
			schema: db,
			adapter,
			hooks: createHookManager()
				.beforeQuery(beforeQuery)
				.beforeMutation(beforeMutation)
				.onError(onError),
		});
		const programs = [
			orm.nql`insert into archivedUsers set name = ${'Ada'}`,
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id`,
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id | bind inserted
inserted | select id`,
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id | bind inserted
with active_users as (users | select id, name) active_users | select id, name`,
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id | bind inserted
users | select id | except inserted`,
			orm.nql`users | select id, name | bind source
insert into archivedUsers from source | select id, name`,
		];
		for (const program of programs) {
			for (const options of [undefined, { analyze: true }]) {
				await expect(program.explain(options)).rejects.toThrow(
					'this NQL program writes data, and only reads are explained',
				);
			}
		}
		for (const call of [
			execute,
			explain,
			transaction,
			beforeQuery,
			beforeMutation,
			onError,
		])
			expect(call).not.toHaveBeenCalled();
	});

	it.each([
		[
			'with',
			(orm: ReturnType<typeof createOrm>) =>
				orm.nql<unknown>`users | where active = ${true} | select id, name | bind old
insert into archivedUsers set name = ${'Ada'} | select id as made | bind added
with q as (old | where name = ${'Eve'} | select id) q | where id not in (added | select made) and id = ${7} | select id`,
			'WITH old(id, name) AS (SELECT NULL::integer AS id, NULL::text AS name WHERE false), added(made) AS (SELECT NULL::integer AS made WHERE false), q AS (SELECT old.id FROM old WHERE old.name = $1) SELECT q.id FROM q WHERE NOT (q.id = ANY (SELECT added_subq_0.made FROM added AS added_subq_0)) AND q.id = $2',
			['Eve', 7],
		],
		[
			'set operation',
			(orm: ReturnType<typeof createOrm>) =>
				orm.nql<unknown>`users | where active = ${true} | select id, name | bind old
insert into archivedUsers set name = ${'Ada'} | select id as made | bind added
old | where name = ${'Eve'} | select id | except added`,
			'WITH old(id, name) AS (SELECT NULL::integer AS id, NULL::text AS name WHERE false), added(made) AS (SELECT NULL::integer AS made WHERE false) SELECT old.id FROM old WHERE old.name = $1 EXCEPT SELECT added.made FROM added',
			['Eve'],
		],
	])(
		'dumps every statement of a program that writes before a final %s (#2174)',
		(_, program, sql, params) => {
			const db = createMutationPipelineTestSchema();
			const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
			const calls = {
				execute: vi.fn(),
				executeWithMeta: vi.fn(),
				transaction: vi.fn(),
			};
			Object.assign(adapter, calls);
			Object.defineProperty(adapter, 'capabilities', {
				value: { ...adapter.capabilities, supportsTransactions: true },
			});
			markExecutionAvailable(adapter);
			const orm = createOrm({ schema: db, adapter });

			const dump = expectUnplannedReadDump(program(orm as never).dump());

			for (const call of Object.values(calls))
				expect(call).not.toHaveBeenCalled();
			const alone = createNqlTag(db.definition, db.model);
			expect(() => program({ nql: alone } as never).dump()).toThrow(
				'Cannot execute dump: Adapter not configured',
			);

			expect(dump.sequence).toEqual([
				{
					kind: 'query',
					bindName: 'old',
					sql: 'SELECT users.id, users.name FROM users WHERE users.active = $1',
					params: [true],
				},
				{
					kind: 'mutation',
					bindName: 'added',
					sql: 'INSERT INTO "archivedUsers" (name) VALUES ($1) RETURNING "archivedUsers".id AS made',
					params: ['Ada'],
				},
				{ kind: 'query', sql, params },
			]);
			expect(dump.sql).toBe(sql);
			expect(dump.params).toEqual(params);
			expect('plan' in dump).toBe(false);
		},
	);

	it('dumps the schema and the default filter of a final with after a write (#2174)', () => {
		const db = schema(
			{ users: { id: 'integer', name: 'string', active: 'boolean' } } as const,
			undefined,
			{ defaultFilters: { users: eq('active', true) } },
		);
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter(),
		}).withSchema('tenant');

		const dump = expectUnplannedReadDump(
			orm.nql<unknown>`update users set name = ${'Ada'} where id = ${3} | select id | bind w
with q as (users | where name = ${'Eve'} and id not in (w | select id) | select id) q | where id = ${7} | select id`.dump(),
		);

		expect([dump.sql, dump.params]).toEqual([
			'WITH w(id) AS (SELECT NULL::integer AS id WHERE false), q AS (SELECT users.id FROM tenant.users WHERE users.active = $1 AND users.name = $2 AND NOT (users.id = ANY (SELECT w_subq_0.id FROM w AS w_subq_0))) SELECT q.id FROM q WHERE q.id = $3',
			[true, 'Eve', 7],
		]);

		const union = expectUnplannedReadDump(
			orm.nql<unknown>`update users set name = ${'Ada'} where id = ${3} | select id | bind w
users | where name = ${'Eve'} | select id | union (w | where id = ${7} | select id)`.dump(),
		);

		expect([union.sql, union.params]).toEqual([
			'WITH w(id) AS (SELECT NULL::integer AS id WHERE false) SELECT users.id FROM tenant.users WHERE users.active = $1 AND users.name = $2 UNION SELECT w.id FROM w WHERE w.id = $3',
			[true, 'Eve', 7],
		]);
	});

	it.each([
		['a plain read', 'users | select id', 'SELECT users.id FROM users'],
		[
			'a with',
			'with q as (users | select id) q | select id',
			'WITH q AS (SELECT users.id FROM users) SELECT q.id FROM q',
		],
		[
			'a set operation',
			"users | select id | union (users | where name = 'Ada' | select id)",
			'SELECT users.id FROM users UNION SELECT users.id FROM users WHERE users.name = $1',
		],
		[
			'a second write',
			"insert into archivedUsers set name = 'Eve' | select id",
			'INSERT INTO "archivedUsers" (name) VALUES ($1) RETURNING "archivedUsers".id AS id',
		],
	])(
		'leaves the binds that read a kept bind out of %s that reads none of them (#1976)',
		(_, final, sql) => {
			const db = createMutationPipelineTestSchema();
			const orm = createOrm({
				schema: db,
				adapter: createPgCompileOnlyAdapter(),
			});
			for (const [source, before] of [
				['old', 'users | select id | bind old\n'],
				['added', ''],
			]) {
				const text = `${before}insert into archivedUsers set name = 'Ada' | select id | bind added
${source} | select id | bind derived
derived | select id | bind again
${final}`;
				const dump = orm
					.nql<unknown>(
						Object.assign([text], { raw: [text] }) as TemplateStringsArray,
					)
					.dump() as Dump;
				expect(dump.sequence?.at(-1)?.sql).toBe(sql);
			}
		},
	);

	it('keeps an unused bind that also reads as a table (#1976)', () => {
		const orm = createOrm({
			schema: createMutationPipelineTestSchema(),
			adapter: createPgCompileOnlyAdapter(),
		});
		const write =
			orm.nql<unknown>`update users set name = ${'Ada'} where id = ${2} | select id | bind archivedUsers
archivedUsers | where id = ${17} | select id | bind picked
insert into users set name = ${'Eve'} | select id`.dump();
		expect([write.sql, write.params]).toEqual([
			'WITH picked AS (SELECT "archivedUsers".id FROM "archivedUsers" WHERE "archivedUsers".id = $1) INSERT INTO users (name) VALUES ($2) RETURNING users.id AS id',
			[17, 'Eve'],
		]);

		const dump =
			orm.nql<unknown>`update users set name = ${'Ada'} where id = ${2} | select id | bind archivedUsers
archivedUsers | where id = ${17} | select id | bind picked
users | select id`.dump() as Dump;

		expect([dump.sql, dump.params]).toEqual([
			'WITH picked AS (SELECT "archivedUsers".id FROM "archivedUsers" WHERE "archivedUsers".id = $1) SELECT users.id FROM users',
			[17],
		]);
		expect(dump.sequence?.at(-1)).toEqual({
			kind: 'query',
			sql: dump.sql,
			params: dump.params,
		});
	});

	it.each([
		[
			'with q as (users | select id) q | select id',
			'WITH q AS (SELECT users.id FROM users) SELECT q.id FROM q',
		],
		[
			'users | select id | union (users | select id)',
			'SELECT users.id FROM users UNION SELECT users.id FROM users',
		],
	])(
		'leaves out an unused bind that no table can answer before %s (#2174)',
		(final, sql) => {
			const text = `update users set name = 'Ada' where id = 2 | select id as made | bind archivedUsers
archivedUsers | select made | bind picked
update users set name = 'Eve' where id = 5 | select id | bind added
${final}`;
			const dump = createOrm({
				schema: createMutationPipelineTestSchema(),
				adapter: createPgCompileOnlyAdapter(),
			})
				.nql<unknown>(
					Object.assign([text], { raw: [text] }) as TemplateStringsArray,
				)
				.dump() as Dump;

			expect([dump.sql, dump.params]).toEqual([sql, []]);
			expect(dump.sequence?.map((step) => step.sql)).toEqual([
				'UPDATE users SET name = $1 WHERE users.id = $2 RETURNING users.id AS made',
				'WITH "archivedUsers"(made) AS (SELECT NULL::integer AS made WHERE false) SELECT "archivedUsers".made FROM "archivedUsers"',
				'UPDATE users SET name = $1 WHERE users.id = $2 RETURNING users.id AS id',
				sql,
			]);
		},
	);

	it('reads a write whose columns the compiler does not know by its bare name (#2174)', () => {
		const db = createMutationPipelineTestSchema();
		for (const operand of ['added', '(added | select *)'])
			expect(
				createPgCompileOnlyAdapter().compile(
					compileNqlBundle(
						`insert into archivedUsers set name = 'Ada' | select * | bind added
archivedUsers | select * | except ${operand}`,
						undefined as never,
						{},
					),
					{ model: db.model },
				).sql,
			).toBe(
				'WITH added AS (INSERT INTO "archivedUsers" (name) VALUES ($1) RETURNING *) SELECT "archivedUsers".* FROM "archivedUsers" EXCEPT SELECT added.* FROM added',
			);
	});

	it('gives a kept bind by its bare name to a set operation, and no public sequence (#2174)', () => {
		const db = createMutationPipelineTestSchema();
		const bundle = compileNqlBundle(
			`insert into archivedUsers set name = 'Ada' | select id as made | bind added
users | select id | except added`,
			db.model,
			{},
		);

		expect('nqlProgramSequence' in bundle).toBe(false);
		expect(
			'nqlProgramSequence' in
				compileNqlBundle(
					`insert into archivedUsers set name = 'Ada' | select id as made | bind added
with q as (added | select made) q | select made`,
					db.model,
					{},
				),
		).toBe(false);
		expect(bundle.setOperation?.right).toEqual({
			type: 'select',
			from: 'added',
			select: { type: 'fields', fields: ['made'] },
		});
		expect(
			createPgCompileOnlyAdapter().compile(bundle, { model: db.model }).sql,
		).toBe(
			'WITH added AS (INSERT INTO "archivedUsers" (name) VALUES ($1) RETURNING "archivedUsers".id AS made) SELECT users.id FROM users EXCEPT SELECT added.made FROM added',
		);
	});

	it('keeps the two kinds of a public program step (#2174)', () => {
		const target = (step: NqlProgramSequenceStep): string => {
			switch (step.kind) {
				case 'query':
					return step.query.from;
				case 'mutation':
					return step.mutation.table;
				default: {
					const none: never = step;
					return none;
				}
			}
		};
		const bundle = compileNqlBundle(
			`insert into archivedUsers set name = 'Ada' | select id | bind added
added | select id`,
			createMutationPipelineTestSchema().model,
			{},
		);
		expect(bundle.nqlProgramSequence?.map(target)).toEqual([
			'archivedUsers',
			'added',
		]);
	});

	it('keeps the limits of a set operation after a write (#2174)', () => {
		const db = schema({
			teams: { id: 'integer', label: 'string' },
			users: {
				id: 'integer',
				team_id: ref('teams', { as: 'team', inverse: 'users' }),
			},
		} as const);
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter(),
		});

		expect(() =>
			orm.nql<unknown>`update users set id = ${2} where id = ${1} | select id | bind w
users | select id, team.* | union (users | select id, team.*)`.dump(),
		).toThrow(
			'Set operations with nested relation output are not supported; use | flat in every branch.',
		);
		expect(
			orm.nql<unknown>`update users set id = ${2} where id = ${1} | select id | bind w
users | select id, team.* | flat | union (users | select id, team.* | flat)`.dump()
				.sql,
		).toBe(
			'SELECT users.id, team.id AS "team.id", team.label AS "team.label" FROM users JOIN teams AS team ON users.team_id = team.id UNION SELECT users.id, team.id AS "team.id", team.label AS "team.label" FROM users JOIN teams AS team ON users.team_id = team.id',
		);
		expect(() =>
			orm.nql<unknown>`users | bind old
update users set id = ${2} where id = ${1} | select id | bind w
with q as (old | select id, extra) q | select id`.dump(),
		).toThrow("CTE 'old' does not project column 'extra'.");
	});
});

describe('NQL read hook lifecycle', () => {
	type Row = Record<string, unknown>;
	const recorder = (rows: () => Row[] = () => [{ id: 1, name: 'Ada' }]) => {
		const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
		const log: string[] = [];
		const executed: CompiledQuery[] = [];
		adapter.execute = vi.fn(async <T>(query: CompiledQuery<T>) => {
			log.push('execute');
			executed.push(query as CompiledQuery);
			return rows() as T[];
		}) as unknown as NonNullable<Adapter['execute']>;
		markExecutionAvailable(adapter);
		return { adapter, log, executed };
	};
	const recordingHooks = (log: string[]) =>
		createHookManager()
			.beforeQuery((ctx) => {
				log.push(
					`before:${ctx.table}:${ctx.resultType}${ctx.fixed ? ':fixed' : ''}${ctx.statement ? `:${ctx.statement.kind}` : ''}`,
				);
				return ctx;
			})
			.observeAfterQuery((ctx) => {
				log.push(`observe:${ctx.table}`);
			})
			.afterQuery((ctx, rows) => {
				log.push(`after:${ctx.table}:${ctx.resultType}`);
				return rows;
			});
	const narrowing = () =>
		createHookManager().beforeQuery((ctx) => ({
			...ctx,
			intent: { ...ctx.intent, where: eq('id', 2) },
		}));

	it('runs the query hooks once around the execution for all, first and run', async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		const orm = createOrm({ schema: db, adapter, hooks: recordingHooks(log) });
		await orm.nql`users | select id, name`.all();
		await orm.nql`users | select id, name`.first();
		await orm.nql`users | select id, name`.run();
		expect(log).toEqual([
			'before:users:all',
			'execute',
			'observe:users',
			'after:users:all',
			'before:users:first',
			'execute',
			'observe:users',
			'after:users:first',
			'before:users:all',
			'execute',
			'observe:users',
			'after:users:all',
		]);
	});

	it('returns the afterQuery result, and its first row or null from first()', async () => {
		const db = createParamTestSchema();
		const { adapter } = recorder(() => [
			{ id: 1, name: 'Ada' },
			{ id: 2, name: 'Bob' },
		]);
		let replace: Row[] = [
			{ id: 9, name: 'Zed' },
			{ id: 8, name: 'Yan' },
		];
		const hooks = createHookManager().afterQuery(
			(_ctx, _rows) => replace as never,
		);
		const orm = createOrm({ schema: db, adapter, hooks });
		expect(await orm.nql`users | select id, name`.all()).toEqual([
			{ id: 9, name: 'Zed' },
			{ id: 8, name: 'Yan' },
		]);
		expect(await orm.nql`users | select id, name`.first()).toEqual({
			id: 9,
			name: 'Zed',
		});
		replace = [];
		expect(await orm.nql`users | select id, name`.first()).toBeNull();
		// run() discards what afterQuery returns.
		replace = [{ id: 7, name: 'Sentinel' }];
		expect(await orm.nql`users | select id, name`.run()).toBeUndefined();
	});

	it('executes the intent beforeQuery returns, for this call only', async () => {
		const db = createParamTestSchema();
		const { adapter, executed } = recorder();
		let narrow = true;
		const hooks = createHookManager().beforeQuery((ctx) =>
			narrow
				? { ...ctx, intent: { ...ctx.intent, where: eq('id', 2) } }
				: undefined,
		);
		const orm = createOrm({ schema: db, adapter, hooks });
		const read = orm.nql`users | select id`;
		await read.all();
		await orm.select('users').columns(['id']).all();
		narrow = false;
		await read.all();
		expect(executed.map((query) => [query.sql, query.parameters])).toEqual([
			['SELECT users.id FROM users WHERE users.id = $1', [2]],
			['SELECT users.id FROM users WHERE users.id = $1', [2]],
			['SELECT users.id FROM users', []],
		]);
		expect(read.dump().sql).toBe('SELECT users.id FROM users');
	});

	it('applies default filters after the hook and reports them as fluent does', async () => {
		const db = schema(
			{ users: { id: 'integer', name: 'string', active: 'boolean' } } as const,
			undefined,
			{ defaultFilters: { users: eq('active', true) } },
		);
		const { adapter, executed } = recorder();
		const received: unknown[] = [];
		const reported: unknown[] = [];
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				received.push(ctx.intent.where);
				return { ...ctx, intent: { ...ctx.intent, where: eq('id', 2) } };
			})
			.afterQuery((ctx, rows) => {
				reported.push(ctx.intent.where);
				return rows;
			});
		const orm = createOrm({ schema: db, adapter, hooks });
		await orm.nql`users | select id`.all();
		await orm.select('users').columns(['id']).all();
		expect(received).toEqual([undefined, undefined]);
		expect(executed[0]?.sql).toBe(
			'SELECT users.id FROM users WHERE users.active = $1 AND users.id = $2',
		);
		expect(executed[0]?.parameters).toEqual([true, 2]);
		// The fluent read executes and reports the same.
		expect(executed[1]?.sql).toBe(executed[0]?.sql);
		expect(executed[1]?.parameters).toEqual([true, 2]);
		const conjunction = {
			kind: 'and',
			conditions: [
				{ kind: 'comparison', field: 'active', operator: 'eq', value: true },
				{ kind: 'comparison', field: 'id', operator: 'eq', value: 2 },
			],
		};
		expect(reported).toEqual([conjunction, conjunction]);
	});

	it('reports an intent whose default filter a new plan does not repeat (#1514)', async () => {
		const filters = { users: eq('active', true) };
		const db = schema(
			{ users: { id: 'integer', active: 'boolean' } } as const,
			undefined,
			{ defaultFilters: filters },
		);
		const { adapter } = recorder();
		const reported: QueryIntent[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			reported.push(ctx.intent);
			return rows;
		});
		const orm = createOrm({ schema: db, adapter, hooks });
		await orm.nql`users | select id`.all();
		await orm.nql`users | where id = 2 | select id`.all();
		expect(reported[0]?.where).toEqual({
			kind: 'comparison',
			field: 'active',
			operator: 'eq',
			value: true,
		});
		expect(
			reported.map((intent) => {
				const { sql, parameters } = adapter.compile(
					plan(intent, db.model, { defaultFilters: filters }),
					{ model: db.model },
				);
				return [sql, parameters];
			}),
		).toEqual([
			['SELECT users.id FROM users WHERE users.active = $1', [true]],
			[
				'SELECT users.id FROM users WHERE users.active = $1 AND users.id = $2',
				[true, 2],
			],
		]);
	});

	it('copies a planned default filter stored as a document before a hook edits it (#1514)', async () => {
		const db = schema(
			{ users: { id: 'integer', active: 'boolean', profile: 'json' } } as const,
			undefined,
			{ defaultFilters: { users: eq('active', true) } },
		);
		const { adapter } = recorder();
		const executed: CompiledQuery[] = [];
		adapter.executeWithMeta = async <T>(query: CompiledQuery<T>) => {
			executed.push(query as CompiledQuery);
			return { rows: [] as T[], rowCount: 1 };
		};
		const failure = new Error('hook failed after its edit');
		const received: unknown[] = [];
		const hooks = createHookManager().beforeMutation((ctx) => {
			const data = ctx.data as { profile: { value: unknown } };
			received.push({ ...data.profile });
			data.profile.value = false;
			throw failure;
		});
		const onHookError = vi.fn((_error: Error) => 'continue' as const);
		const orm = createOrm({
			schema: db,
			adapter,
			hooks,
			onHookError,
		});
		const profile = orm.select('users').plan().intent
			.where as unknown as Record<string, boolean | string>;
		await orm.insert('users').values({ id: 1, profile }).execute();
		expect(executed[0]?.parameters).toEqual([
			1,
			{ kind: 'comparison', field: 'active', operator: 'eq', value: true },
		]);
		expect(profile).toEqual(eq('active', true));
		// The hook received the document and reached its edit: its own error
		// stopped it, once.
		expect(received).toEqual([
			{ kind: 'comparison', field: 'active', operator: 'eq', value: true },
		]);
		expect(onHookError.mock.calls.map(([error]) => error)).toEqual([failure]);
	});

	it('ignores a return that changes the source, as a whole', async () => {
		const db = createMutationPipelineTestSchema();
		const onHookError = vi.fn(() => 'continue' as const);
		const onError = vi.fn((ctx: { error: Error }) => ctx.error);
		const narrow = (ctx: QueryHookContext) => ({
			...ctx,
			intent: { ...ctx.intent, where: eq('id', 2) },
		});
		const seen: string[] = [];
		const hooked = recorder();
		const orm = createOrm({
			schema: db,
			adapter: hooked.adapter,
			onHookError,
			hooks: createHookManager()
				.beforeQuery(narrow)
				.beforeQuery((ctx) => ({
					...ctx,
					intent: {
						...ctx.intent,
						from: 'archivedUsers',
						where: eq('id', 3),
						limit: 1,
					},
					correlationId: 'c',
				}))
				.beforeQuery((ctx) => {
					seen.push(
						`${ctx.intent.from}:${JSON.stringify(ctx.intent.where)}:${ctx.intent.limit}:${ctx.correlationId}`,
					);
					return ctx;
				})
				.onError(onError),
		});
		await orm.nql`users | select id`.all();
		const kindChange = createOrm({
			schema: db,
			adapter: hooked.adapter,
			onHookError,
			hooks: createHookManager()
				.beforeQuery((ctx) => ({
					...ctx,
					intent: {
						...ctx.intent,
						batchValuesSource: {
							data: [[1]],
							columns: ['id'],
							types: ['integer'],
							alias: 'users',
							ordinality: false,
						},
					},
					correlationId: 'batch-change',
				}))
				.beforeQuery((ctx) => {
					seen.push(
						`${ctx.intent.from}:${String(ctx.intent.batchValuesSource)}:${ctx.correlationId}`,
					);
					return ctx;
				})
				.onError(onError),
		});
		await kindChange.nql`users | select id`.all();
		// The same reads with only the narrowing hook, and with no hook.
		const expected = recorder();
		await createOrm({
			schema: db,
			adapter: expected.adapter,
			hooks: createHookManager().beforeQuery(narrow),
		}).nql`users | select id`.all();
		await createOrm({ schema: db, adapter: expected.adapter })
			.nql`users | select id`.all();
		const sqlOf = (queries: readonly CompiledQuery[]) =>
			queries.map((query) => [query.sql, query.parameters]);
		expect(sqlOf(hooked.executed)).toEqual(sqlOf(expected.executed));
		expect(sqlOf(expected.executed)).toHaveLength(2);
		expect(seen).toEqual([
			'users:{"kind":"comparison","field":"id","operator":"eq","value":2}:undefined:c',
			'users:undefined:batch-change',
		]);
		expect(onHookError).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
	});

	it('runs the hooks once for a read with bindings and refuses changes', async () => {
		const db = createParamTestSchema();
		const { adapter, log, executed } = recorder();
		const orm = createOrm({ schema: db, adapter, hooks: recordingHooks(log) });
		await orm.nql`users | select id | bind a
a | select id`.all();
		await orm.nql`users | select id | bind a
users | where id in (a | select id) | select id`.all();
		expect(log).toEqual([
			'before:a:all:fixed',
			'execute',
			'observe:a',
			'after:a:all',
			'before:users:all:fixed',
			'execute',
			'observe:users',
			'after:users:all',
		]);

		executed.length = 0;
		log.length = 0;
		const compile = vi.spyOn(adapter, 'compile');
		const onError = vi.fn((ctx: ErrorHookContext) => ctx.error);
		(adapter as unknown as { transaction: unknown }).transaction = async (
			fn: (tx: Adapter) => Promise<unknown>,
		) => fn(adapter);
		Object.defineProperty(adapter, 'capabilities', {
			value: { ...adapter.capabilities, supportsTransactions: true },
			configurable: true,
		});
		let changeStatement = false;
		const narrowed = createOrm({
			schema: db,
			adapter,
			hooks: createHookManager()
				.beforeQuery((ctx) =>
					changeStatement
						? {
								...ctx,
								statement: { kind: 'cteQuery', ctes: [], query: ctx.intent },
							}
						: { ...ctx, intent: { ...ctx.intent, where: eq('id', 2) } },
				)
				.beforeQuery(() => {
					log.push('next');
				})
				.observeAfterQuery(() => {
					log.push('observe');
				})
				.afterQuery((_, rows) => {
					log.push('after');
					return rows;
				})
				.onError(onError),
		});
		await expect(
			narrowed.nql`users | select id | bind a
a | select id`.all(),
		).rejects.toHaveProperty(
			'message',
			'beforeQuery cannot replace intent on a fixed NQL read with bindings. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.',
		);
		await expect(
			narrowed.nql`users | where active = ${true} | select id | bind a
a | select id | union (users | where name = ${'Ada'} | select id)`.all(),
		).rejects.toHaveProperty(
			'message',
			'beforeQuery cannot replace intent on a fixed set-operation read. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.',
		);
		changeStatement = true;
		await expect(
			narrowed.nql`users | select id | bind a
a | select id`.all(),
		).rejects.toHaveProperty(
			'message',
			'beforeQuery cannot replace statement on a fixed NQL read with bindings. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.',
		);
		await expect(
			narrowed.transaction((tx) =>
				tx.nql`users | select id | bind a
a | select id`.all(),
			),
		).rejects.toHaveProperty(
			'message',
			'beforeQuery cannot replace statement on a fixed NQL read with bindings. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.',
		);
		expect(
			onError.mock.calls.map(([ctx]) => [ctx.phase, ctx.inTransaction]),
		).toEqual([
			['beforeQuery', undefined],
			['beforeQuery', undefined],
			['beforeQuery', undefined],
			['beforeQuery', true],
		]);
		expect(compile).not.toHaveBeenCalled();
		expect(executed).toEqual([]);
		expect(log).toEqual([]);

		changeStatement = false;
		await narrowed.nql`users | select id | bind src`.all();
		expect([executed[0]?.sql, executed[0]?.parameters]).toEqual([
			'SELECT users.id FROM users WHERE users.id = $1',
			[2],
		]);
		expect(log).toEqual(['next', 'execute', 'observe', 'after']);
	});

	it('runs the hooks once for CTE and set-operation reads', async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		const compile = vi.spyOn(adapter, 'compile');
		const statements: unknown[] = [];
		const intents: unknown[] = [];
		const hooks = recordingHooks(log).beforeQuery((ctx) => {
			statements.push(ctx.statement);
			intents.push(ctx.intent);
			return ctx;
		});
		const orm = createOrm({ schema: db, adapter, hooks });
		await orm.nql`with active_users as (users | where active = ${true} | select id, name)
active_users | select id, name`.all();
		await orm.nql`users | where active = ${true} | select id | union (users | where name = ${'Ada'} | select id)`.first();
		expect(log).toEqual([
			'before:active_users:all:fixed:cteQuery',
			'execute',
			'observe:active_users',
			'after:active_users:all',
			'before:users:first:fixed:setOperation',
			'execute',
			'observe:users',
			'after:users:first',
		]);
		const cte = statements[0] as { ctes: { name: string }[]; query: unknown };
		expect(cte.ctes.map((c) => c.name)).toEqual(['active_users']);
		expect(intents[0]).toBe(cte.query);
		const setOp = statements[1] as { left: unknown };
		expect(intents[1]).toBe(setOp.left);
		// The hooks see the whole statement the adapter compiles.
		const [cteBundle, setBundle] = compile.mock.calls.map(
			([bundle]) => bundle as { cteQuery?: unknown; setOperation?: unknown },
		);
		expect(cteBundle?.cteQuery).toBe(statements[0]);
		expect(setBundle?.setOperation).toBe(statements[1]);
	});

	it('runs a final with or set operation after the writes (#2174)', async () => {
		const db = createMutationPipelineTestSchema();
		const { adapter, log, executed } = recorder(() =>
			executed.length < 3 ? [] : [{ id: 1 }, { id: 2 }],
		);
		(adapter as unknown as { transaction: unknown }).transaction = async (
			fn: (tx: Adapter) => Promise<unknown>,
		) => {
			log.push('begin');
			try {
				const result = await fn(adapter);
				log.push('commit');
				return result;
			} catch (error) {
				log.push('rollback');
				throw error;
			}
		};
		Object.defineProperty(adapter, 'capabilities', {
			value: { ...adapter.capabilities, supportsTransactions: true },
			configurable: true,
		});
		adapter.executeWithMeta = (async (query: CompiledQuery) => ({
			rows: await adapter.execute(query),
		})) as never;
		const contexts: QueryHookContext[] = [];
		const received: unknown[] = [];
		const transformed: unknown[] = [];
		const compiled = vi.spyOn(adapter, 'compile');
		const watched = createOrm({
			schema: db,
			adapter,
			hooks: recordingHooks(log)
				.beforeQuery((ctx) => {
					contexts.push(ctx);
					return ctx;
				})
				.observeAfterQuery((ctx) => {
					received.push([ctx.sql, ctx.parameters, ctx.statement]);
				})
				.afterQuery((ctx, rows) => {
					transformed.push([
						ctx.sql,
						ctx.parameters,
						ctx.statement,
						ctx.fixed,
						ctx.inTransaction,
					]);
					return rows;
				}),
		});
		const programs = (orm: typeof watched) => [
			orm.nql<unknown>`users | where active = ${true} | select id | bind old
insert into archivedUsers set name = ${'Ada'} | select id | bind added
users | where name = ${'Eve'} | select id | bind plain
with q as (users | where id in (old | select id) or id in (plain | select id) | select id) q | where id = ${7} | select id`,
			orm.nql<unknown>`users | where active = ${true} | select id | bind old
insert into archivedUsers set name = ${'Ada'} | select id | bind added
old | where id = ${7} | select id | except added`,
		];
		const lines = (table: string, kind: string, type: string) => [
			'begin',
			'before:users:all:fixed',
			'execute',
			'observe:users',
			'after:users:all',
			'execute',
			`before:${table}:${type}:fixed:${kind}`,
			'execute',
			`observe:${table}`,
			`after:${table}:${type}`,
			'commit',
		];
		const [withRead, setRead] = programs(watched);
		for (const [program, table, kind, sql, params] of [
			[
				withRead,
				'q',
				'cteQuery',
				'WITH old(id) AS (SELECT NULL::integer AS id WHERE false), plain AS (SELECT users.id FROM users WHERE users.name = $1), q AS (SELECT users.id FROM users WHERE users.id = ANY (SELECT old_subq_0.id FROM old AS old_subq_0) OR users.id = ANY (SELECT plain_subq_1.id FROM plain AS plain_subq_1)) SELECT q.id FROM q WHERE q.id = $2',
				['Eve', 7],
			],
			[
				setRead,
				'old',
				'setOperation',
				'WITH old(id) AS (SELECT NULL::integer AS id WHERE false), added(id) AS (SELECT NULL::integer AS id WHERE false) SELECT old.id FROM old WHERE old.id = $1 EXCEPT SELECT added.id FROM added',
				[7],
			],
		] as const) {
			for (const [run, type, result] of [
				[() => program!.all(), 'all', [{ id: 1 }, { id: 2 }]],
				[() => program!.first(), 'first', { id: 1 }],
				[() => program!.run(), 'all', undefined],
			] as const) {
				log.length = executed.length = contexts.length = received.length = 0;
				transformed.length = 0;
				expect(await run()).toEqual(result);
				const { cteQuery, setOperation } = compiled.mock.lastCall![0] as {
					cteQuery?: unknown;
					setOperation?: unknown;
				};
				const statement = cteQuery ?? setOperation;
				expect(statement).toMatchObject({ kind });
				expect(log).toEqual(lines(table, kind, type));
				expect(executed.map((query) => [query.sql, query.parameters])).toEqual([
					['SELECT users.id FROM users WHERE users.active = $1', [true]],
					[
						'INSERT INTO "archivedUsers" (name) VALUES ($1) RETURNING "archivedUsers".id AS id',
						['Ada'],
					],
					[sql, params],
				]);
				expect(contexts[1]).toMatchObject({
					fixed: true,
					inTransaction: true,
					resultType: type,
				});
				expect(contexts[1]?.statement).toBe(statement);
				expect(received[1]).toEqual([sql, params, statement]);
				expect(transformed[1]).toEqual([sql, params, statement, true, true]);
			}
		}

		for (const [key, changed] of [
			['intent', { intent: { type: 'select', from: 'users' } }],
			['statement', { statement: { kind: 'cteQuery', ctes: [], query: {} } }],
		] as const) {
			const changing = createOrm({
				schema: db,
				adapter,
				hooks: createHookManager().beforeQuery((ctx) =>
					ctx.statement ? ({ ...ctx, ...changed } as never) : ctx,
				),
			});
			const [withFinal, setFinal] = programs(changing);
			for (const [program, kind] of [
				[withFinal, 'CTE'],
				[setFinal, 'set-operation'],
			] as const) {
				log.length = executed.length = 0;
				await expect(program!.all()).rejects.toThrow(
					`beforeQuery cannot replace ${key} on a fixed ${kind} read.`,
				);
				expect(log).toEqual(['begin', 'execute', 'execute', 'rollback']);
			}
		}

		const onHookError = vi.fn(() => 'abort' as const);
		const throwing = createOrm({
			schema: db,
			adapter,
			onHookError,
			hooks: createHookManager().afterQuery((ctx, rows) => {
				if (ctx.statement) throw new Error('stopped');
				return rows;
			}),
		});
		for (const program of programs(throwing)) {
			log.length = executed.length = 0;
			onHookError.mockClear();
			await expect(program.all()).rejects.toThrow('stopped');
			expect(onHookError).toHaveBeenCalledTimes(1);
			expect(log).toEqual([
				'begin',
				'execute',
				'execute',
				'execute',
				'rollback',
			]);
		}
	});

	it('compiles a CTE or set-operation read after beforeQuery', async () => {
		const db = createParamTestSchema();
		const { adapter } = recorder();
		const order: string[] = [];
		const compile = adapter.compile.bind(adapter);
		adapter.compile = ((...args: Parameters<typeof compile>) => {
			order.push('compile');
			return compile(...args);
		}) as typeof adapter.compile;
		const orm = createOrm({
			schema: db,
			adapter,
			hooks: createHookManager().beforeQuery((ctx) => {
				order.push('before');
				return ctx;
			}),
		});
		await orm.nql`with a as (users | select id) a | select id`.all();
		await orm.nql`users | select id | union (users | select id)`.all();
		expect(order).toEqual(['before', 'compile', 'before', 'compile']);
	});

	it('carries the transaction and schema', async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		const contexts: string[] = [];
		(adapter as unknown as { transaction: unknown }).transaction = async (
			fn: (tx: Adapter) => Promise<unknown>,
		) => fn(adapter);
		Object.defineProperty(adapter, 'capabilities', {
			value: { ...adapter.capabilities, supportsTransactions: true },
			configurable: true,
		});
		const scoped = recorder();
		const withSchema = adapter.withSchema?.bind(adapter);
		(adapter as unknown as { withSchema: unknown }).withSchema = (
			name: string,
		) => {
			const inner = withSchema?.(name) as Adapter;
			inner.execute = scoped.adapter.execute;
			markExecutionAvailable(inner);
			return inner;
		};
		const record = (phase: string, ctx: QueryHookContext) =>
			contexts.push(
				`${phase}:${ctx.inTransaction === true}:${ctx.schemaName ?? '-'}`,
			);
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				record('before', ctx);
				return ctx;
			})
			.observeAfterQuery((ctx) => {
				record('observe', ctx);
			})
			.afterQuery((ctx, rows) => {
				record('after', ctx);
				return rows;
			});
		const orm = createOrm({ schema: db, adapter, hooks });
		await orm.transaction((tx) => tx.nql`users | select id`.all());
		await orm.withSchema('tenant').nql`users | select id`.all();
		expect(contexts).toEqual([
			'before:true:-',
			'observe:true:-',
			'after:true:-',
			'before:false:tenant',
			'observe:false:tenant',
			'after:false:tenant',
		]);
		expect(log).toEqual(['execute']);
		expect(scoped.executed.map((query) => query.sql)).toEqual([
			'SELECT users.id FROM tenant.users',
		]);
	});

	it('routes failures to onError by phase', async () => {
		const db = createParamTestSchema();
		// Hooks and the driver write to one log, in call order.
		const calls: string[] = [];
		const lost = new Error('connection lost');
		const read = (
			hooks: ReturnType<typeof createHookManager>,
			fail = false,
		) => {
			const { adapter } = recorder();
			const execute = adapter.execute;
			adapter.execute = (async (query: CompiledQuery) => {
				calls.push(fail ? 'execute-failed' : 'execute');
				if (fail) throw lost;
				return execute?.(query);
			}) as unknown as NonNullable<Adapter['execute']>;
			return createOrm({ schema: db, adapter, hooks })
				.nql`users | select id`.all();
		};
		const seen: string[] = [];
		const received: Error[] = [];
		const onError = (ctx: { phase: string; sql?: string; error: Error }) => {
			received.push(ctx.error);
			seen.push(
				`${ctx.phase}:${String(JSON.stringify(ctx.sql))}:${ctx.error.message}`,
			);
			return ctx.error;
		};
		await expect(
			read(
				createHookManager()
					.beforeQuery(() => {
						calls.push('before-1');
						throw new Error('before failed');
					})
					.beforeQuery((ctx) => {
						calls.push('before-2');
						return ctx;
					})
					.observeAfterQuery(() => {
						calls.push('observe-after-before-failure');
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after-after-before-failure');
						return rows;
					})
					.onError(onError),
			),
		).rejects.toThrow('before failed');
		await expect(
			read(
				createHookManager()
					.beforeQuery((ctx) => {
						calls.push('before-exec');
						return ctx;
					})
					.observeAfterQuery(() => {
						calls.push('observe');
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after');
						return rows;
					})
					.onError(onError),
				true,
			),
		).rejects.toThrow('connection lost');
		await expect(
			read(
				createHookManager()
					.beforeQuery((ctx) => {
						calls.push('before-ok');
						return ctx;
					})
					.observeAfterQuery(() => {
						calls.push('observe-ok');
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after-later');
						return rows;
					})
					.afterQuery(() => {
						calls.push('after-first');
						throw new Error('after failed');
					})
					.onError(onError),
			),
		).rejects.toThrow('after failed');
		await expect(read(createHookManager().onError(onError), true)).rejects.toBe(
			lost,
		);
		expect(received[1]).toBe(lost);
		expect(received[3]).toBe(lost);
		// No execution after a failing beforeQuery; no observer or afterQuery
		// after a failed execution; the observers and the failing afterQuery
		// after a successful one, the later afterQuery skipped.
		expect(calls).toEqual([
			'before-1',
			'before-exec',
			'execute-failed',
			'before-ok',
			'execute',
			'observe-ok',
			'after-first',
			'execute-failed',
		]);
		expect(seen).toEqual([
			'beforeQuery:undefined:before failed',
			'execute:"SELECT users.id FROM users":connection lost',
			'afterQuery:"SELECT users.id FROM users":after failed',
			'execute:"SELECT users.id FROM users":connection lost',
		]);
	});

	it('routes a compile failure to onError as prepare, without SQL', async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		const failure = new Error('compile failed');
		adapter.compile = vi.fn(() => {
			log.push('compile');
			throw failure;
		}) as unknown as Adapter['compile'];
		const onError = vi.fn((_ctx: ErrorHookContext) => {
			log.push('onError');
			return undefined;
		});
		const orm = createOrm({
			schema: db,
			adapter,
			hooks: createHookManager()
				.beforeQuery(() => {
					log.push('before');
				})
				.onError(onError),
		});
		await expect(orm.nql`users | select id`.all()).rejects.toBe(failure);
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ phase: 'prepare' }),
		);
		expect(onError.mock.calls[0]?.[0].error).toBe(failure);
		expect(onError.mock.calls[0]?.[0]).not.toHaveProperty('sql');
		expect(log).toEqual(['before', 'compile', 'onError']);
	});

	it('runs no hook for plan and dump', async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		// Every hook kind registered, onError and mutation hooks included.
		const hooks = recordingHooks(log)
			.onError((ctx) => {
				log.push('onError');
				return ctx.error;
			})
			.beforeMutation((ctx) => {
				log.push('beforeMutation');
				return ctx;
			})
			.afterMutation((_ctx, result) => {
				log.push('afterMutation');
				return result;
			});
		const orm = createOrm({ schema: db, adapter, hooks });
		orm.nql`users | select id`.plan();
		orm.nql`users | select id`.dump();
		orm
			.select('users')
			.columns(['id'])
			.union(orm.select('users').columns(['id']))
			.dump();
		expect(log).toEqual([]);
	});

	it("keeps a read's bindings through the runner", async () => {
		const db = createParamTestSchema();
		for (const withObserver of [false, true]) {
			const { adapter, executed } = recorder();
			let observed = 0;
			let hooks = createHookManager().beforeMutation((ctx) => ctx);
			if (withObserver)
				hooks = hooks.observeAfterQuery(() => {
					observed++;
				});
			const orm = createOrm({ schema: db, adapter, hooks });
			expect(
				await orm.nql`users | select id | bind a
a | select id`.all(),
			).toEqual([{ id: 1, name: 'Ada' }]);
			expect(executed[0]?.sql).toBe(
				'WITH a AS (SELECT users.id FROM users) SELECT a.id FROM a',
			);
			expect(observed).toBe(withObserver ? 1 : 0);
		}
	});

	it('refuses changed NQL CTE and set-operation reads', async () => {
		const db = createParamTestSchema();
		const { adapter, log, executed } = recorder();
		const compile = vi.spyOn(adapter, 'compile');
		const onHookError = vi.fn(() => 'continue' as const);
		const replacement = new Error('handled NQL read refusal');
		const onError = vi.fn((_ctx: ErrorHookContext) => replacement);
		const changing = (change: 'intent' | 'statement' | 'omit' | 'both') =>
			createOrm({
				schema: db,
				adapter,
				onHookError,
				hooks: createHookManager()
					.beforeQuery((ctx) => {
						const { statement, ...withoutStatement } = ctx;
						if (statement === undefined) throw new Error('Missing statement');
						const intent = { ...ctx.intent, limit: 1 };
						switch (change) {
							case 'intent':
								return { ...ctx, intent };
							case 'statement':
								return { ...ctx, statement: { ...statement } };
							case 'omit':
								return withoutStatement;
							case 'both':
								return { ...ctx, intent, statement: { ...statement } };
						}
					})
					.beforeQuery(() => {
						log.push('next');
					})
					.observeAfterQuery(() => {
						log.push('observe');
					})
					.afterQuery((_, rows) => {
						log.push('after');
						return rows;
					})
					.onError(onError),
			});
		for (const [change, member] of [
			['intent', 'intent'],
			['statement', 'statement'],
			['omit', 'statement'],
			['both', 'intent and statement'],
		] as const) {
			const orm = changing(change);
			await expect(
				orm.nql`with a as (users | select id) a | select id`.all(),
			).rejects.toBe(replacement);
			expect(onError.mock.lastCall?.[0]).toMatchObject({
				phase: 'beforeQuery',
				error: {
					message: `beforeQuery cannot replace ${member} on a fixed CTE read. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.`,
				},
			});
			await expect(
				orm.nql`users | select id | union (users | select id)`.all(),
			).rejects.toBe(replacement);
			expect(onError.mock.lastCall?.[0]).toMatchObject({
				phase: 'beforeQuery',
				error: {
					message: `beforeQuery cannot replace ${member} on a fixed set-operation read. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.`,
				},
			});
		}
		expect(compile).not.toHaveBeenCalled();
		expect(executed).toEqual([]);
		expect(log).toEqual([]);
		expect(onHookError).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(8);

		const branches: string[] = [];
		for (const guard of [
			(ctx: QueryHookContext) => {
				branches.push(ctx.fixed ? 'fixed:ctx' : 'plain');
				return ctx.fixed ? ctx : undefined;
			},
			(ctx: QueryHookContext) => {
				branches.push(ctx.fixed ? 'fixed:undefined' : 'plain');
				return ctx.fixed ? undefined : ctx;
			},
		]) {
			const guarded = createOrm({
				schema: db,
				adapter,
				hooks: createHookManager().beforeQuery(guard),
			});
			await guarded.nql`with a as (users | select id) a | select id`.all();
			await guarded.nql`users | select id | union (users | select id)`.all();
			await guarded.nql`users | select id | bind a
a | select id`.all();
		}
		expect(log).toEqual(Array(6).fill('execute'));
		expect(branches).toEqual([
			...Array(3).fill('fixed:ctx'),
			...Array(3).fill('fixed:undefined'),
		]);
	});

	it("rebuilds a fixed read's context between hooks", async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		const seen: string[] = [];
		const hooks = createHookManager()
			.beforeQuery((ctx) => ({
				table: 'other',
				operation: ctx.operation,
				intent: ctx.intent,
				resultType: 'first',
				schemaName: 'elsewhere',
				correlationId: 'r',
			}))
			.beforeQuery((ctx) => {
				seen.push(
					`${ctx.table}:${ctx.resultType}:${ctx.schemaName ?? '-'}:${ctx.fixed}:${ctx.correlationId}`,
				);
				if (ctx.fixed) return ctx;
				return { ...ctx, intent: { ...ctx.intent, limit: 1 } };
			});
		const orm = createOrm({ schema: db, adapter, hooks });
		await orm.nql`users | select id | bind a
a | select id`.all();
		// The read's own fields come back; only the correlation id is taken.
		expect(seen).toEqual(['a:all:-:true:r']);
		expect(log).toEqual(['execute']);
	});

	it('guards an NQL read issued from a hook', async () => {
		const db = createParamTestSchema();
		const { adapter, log } = recorder();
		let calls = 0;
		let nested: (() => Promise<unknown>) | undefined;
		const hooks = createHookManager().beforeQuery(async (ctx) => {
			calls++;
			if (calls === 1) await nested?.();
			return ctx;
		});
		const orm = createOrm({ schema: db, adapter, hooks });
		nested = () => orm.nql`users | select id`.all();
		await orm.nql`users | select name`.all();
		expect(calls).toBe(1);
		expect(log).toEqual(['execute', 'execute']);
	});

	it('runs no hook for a read refused by its preconditions', async () => {
		const db = createMutationPipelineTestSchema();
		const { adapter, log } = recorder();
		const hookCalls: string[] = [];
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				hookCalls.push('before');
				return ctx;
			})
			.onError((ctx) => {
				hookCalls.push('onError');
				return ctx.error;
			})
			.beforeMutation((ctx) => {
				hookCalls.push('beforeMutation');
				return ctx;
			})
			.observeAfterQuery(() => {
				hookCalls.push('observe');
			})
			.afterQuery((_ctx, rows) => {
				hookCalls.push('after');
				return rows;
			});
		const orm = createOrm({ schema: db, adapter, hooks });
		for (const program of [
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id | bind inserted
users | select id | bind src
update users set active = ${false} where id in (src | select id) | select id | bind u
src | select id`,
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id | bind inserted
with q as (inserted | select id) q | select id`,
			orm.nql`insert into archivedUsers set name = ${'Ada'} | select id | bind inserted
users | select id | except inserted`,
		])
			await expect(program.all()).rejects.toThrow(
				'NQL programs with mutation bindings require adapter transaction support',
			);
		expect(hookCalls).toEqual([]);
		expect(log).toEqual([]);
	});
});
