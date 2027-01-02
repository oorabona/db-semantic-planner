// @ts-nocheck — coverage test: runtime assertions on AST nodes
/**
 * @fileoverview Coverage tests for nql.ts — targeting uncovered branches.
 *
 * The existing nql.test.ts covers basic template usage, plan, dump-without-adapter,
 * all/first errors, and interpolation. This file targets:
 * - Cache hit path (compile called twice returns cached intent)
 * - extractPseudoColumnKeywords with pseudoColumns present
 * - extractPseudoColumnKeywords with empty tables
 * - dump() with an adapter that returns compiled SQL
 * - all() + first() with a working adapter mock
 * - first() returning null on empty result set
 * - Template interpolation with multiple values
 * - Error path: compilation failure with specific error messages
 */

import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { describe, expect, it, vi } from 'vitest';
import type { Adapter, CompiledQuery } from '../adapter.js';
import type { ModelIR, TableIR } from '../model-ir.js';
import { createNqlTag, extractPseudoColumnKeywords, nqlRaw } from './nql.js';
import { ref, schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

// ============================================================================
// Test Setup
// ============================================================================

function createTestSchema() {
	return schema({
		users: {
			id: 'uuid',
			name: 'string',
			email: 'string',
			active: 'boolean',
		},
		posts: {
			id: 'uuid',
			title: 'string',
			content: 'text',
			author: ref('users'),
		},
	});
}

function mockCompiledQuery<T>(fields: {
	sql: string;
	parameters: readonly unknown[];
}): CompiledQuery<T> {
	return fields as CompiledQuery<T>;
}

/**
 * Create a mock adapter that can compile and execute (returns controlled results).
 */
function createCompilableAdapter(rows: unknown[] = []): Adapter {
	const base = createMockAdapter();
	return {
		...base,
		compile: <T>(): CompiledQuery<T> =>
			mockCompiledQuery({
				sql: 'SELECT "id", "name" FROM "users"',
				parameters: [],
			}),
		execute: async <T>(): Promise<T[]> => rows as T[],
	};
}

function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

// ============================================================================
// Cache hit — compile() called twice
// ============================================================================

describe('NqlBuilder compile cache (coverage)', () => {
	it('returns cached intent on second toIntentIR() call', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		const builder = nql<{ name: string }>`users | select name`;

		const intent1 = builder.toIntentIR();
		const intent2 = builder.toIntentIR();

		// Same reference — cached
		expect(intent1).toBe(intent2);
	});

	it('plan() reuses cached intent from prior toIntentIR()', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		const builder = nql<unknown>`users`;

		// First call compiles and caches
		const intent = builder.toIntentIR();
		// plan() internally calls compile() which should hit cache
		const planReport = builder.plan();

		expect(intent.from).toBe('users');
		expect(planReport.rootTable).toBe('users');
	});
});

describe('SEC-182 binding-final relation-filter proof guard', () => {
	it('allows compiler-produced binding-final relation filters with trusted proof', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		const builder = nql<unknown>`posts | select id, author | bind projected_posts
projected_posts | where some(author).email = 'alice@example.com' | select id`;

		expect(() => builder.plan()).not.toThrow();
	});

	it('rejects forged binding-final relation filters with only public metadata', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		const builder = nql<unknown>`posts | select id, author | bind projected_posts
projected_posts | select id`;
		const intent = builder.toIntentIR();
		intent.where = {
			kind: 'relationFilter',
			relation: 'fabricatedAuthor',
			mode: 'some',
			where: {
				kind: 'comparison',
				field: 'email',
				operator: 'eq',
				value: 'mallory@example.com',
			},
			targetTable: 'users',
			sourceColumn: 'author',
			targetColumn: 'id',
		};

		expect(() => builder.plan()).toThrow(
			/binding-final query 'projected_posts'.*relation filters/i,
		);
	});

	it.each(['existsSubquery', 'notExistsSubquery'] as const)(
		'refuses %s added to a binding-final query',
		(kind) => {
			const s = createTestSchema();
			const nql = createNqlTag(s.definition, s.model);

			const builder = nql<unknown>`posts | select id, author | bind projected_posts
projected_posts | select id`;
			builder.toIntentIR().where = {
				kind,
				subquery: { type: 'select', from: 'users' },
			};

			expect(() => builder.plan()).toThrow(
				"NQL binding-final query 'projected_posts' cannot select relation columns, use includes, joins, or relation filters. Relation planning requires a physical model table, not a CTE binding.",
			);
		},
	);

	it('uses frozen proof payload after public relation metadata is mutated', () => {
		const s = createTestSchema();
		const adapter = createPgCompileOnlyAdapter({
			model: s.model,
		}) as Adapter;
		const nql = createNqlTag(s.definition, s.model, adapter);

		const builder = nql<unknown>`posts | select id, author | bind projected_posts
projected_posts | where some(author).email = 'alice@example.com' | select id`;
		const intent = builder.toIntentIR();
		const relationFilter = intent.where;
		expect(relationFilter).toMatchObject({
			kind: 'relationFilter',
			relation: ['author'],
			targetTable: 'users',
			sourceColumn: ['author'],
			targetColumn: ['id'],
		});

		relationFilter.relation = 'forgedRoles';
		relationFilter.targetTable = 'roles';
		relationFilter.sourceColumn = 'id';
		relationFilter.targetColumn = 'admin_id';

		const dump = builder.dump();
		const sql = ws(dump.sql);
		expect(sql).toContain(
			'EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE projected_posts.author = users_exists_0.id',
		);
		expect(sql).not.toContain('roles');
		expect(sql).not.toContain('forgedRoles');
		expect(sql).not.toContain('admin_id');
	});

	it('uses frozen proof payload after public relation-column metadata is mutated', () => {
		const s = createTestSchema();
		const adapter = createPgCompileOnlyAdapter({
			model: s.model,
		}) as Adapter;
		const nql = createNqlTag(s.definition, s.model, adapter);

		const builder = nql<unknown>`posts | select id, author | bind projected_posts
projected_posts | select id, author.email`;
		const intent = builder.toIntentIR();
		const relationColumn =
			intent.type === 'select' && intent.select?.type === 'expressions'
				? intent.select.columns.find(
						(column) => column.kind === 'relationColumn',
					)
				: undefined;
		expect(relationColumn).toMatchObject({
			kind: 'relationColumn',
			relation: 'author',
			column: 'email',
		});

		if (relationColumn?.kind !== 'relationColumn') {
			throw new Error('Expected relationColumn intent');
		}
		relationColumn.relation = 'forgedRoles';
		relationColumn.column = 'adminFlag';

		const dump = builder.dump();
		const sql = ws(dump.sql);
		expect(sql).toContain(
			'(SELECT rc_0.email FROM users AS rc_0 WHERE rc_0.id = projected_posts.author)',
		);
		expect(sql).not.toContain('forgedRoles');
		expect(sql).not.toContain('adminFlag');
		expect(sql).not.toContain('roles');
	});
});

// ============================================================================
// Template interpolation — multiple values
// ============================================================================

describe('NqlBuilder template interpolation (coverage)', () => {
	it('handles multiple interpolated values in single template', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		// Table names are structural identifiers. Use a literal table name in the
		// template; value positions are bound as generated named params.
		const limit = 10;
		const builder = nql<unknown>`users | limit ${limit}`;
		const intent = builder.toIntentIR();

		expect(intent.from).toBe('users');
		expect(intent.limit).toEqual({ kind: 'param', value: 10 });
	});

	it('handles template with multiple interpolated value positions', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		// Column names are structural identifiers; value operands are bound.
		const name = 'Alice';
		const limit = 5;
		const builder = nql<unknown>`users | where name = ${name} | limit ${limit}`;
		const intent = builder.toIntentIR();

		expect(intent.from).toBe('users');
		expect(intent.limit).toEqual({ kind: 'param', value: 5 });
		expect(intent.where).toEqual({
			kind: 'comparison',
			field: 'name',
			operator: 'eq',
			value: { kind: 'param', value: 'Alice' },
		});
	});
});

// ============================================================================
// dump() with adapter
// ============================================================================

describe('NqlBuilder.dump() with adapter (coverage)', () => {
	it('returns compiled SQL and parameters when adapter is present', () => {
		const s = createTestSchema();
		const adapter = createCompilableAdapter();
		const nql = createNqlTag(s.definition, s.model, adapter);

		const dump = nql<{ name: string }>`users | select name`.dump();

		expect(dump.plan).toBeDefined();
		expect(dump.plan.rootTable).toBe('users');
		expect(dump.sql).toBe('SELECT "id", "name" FROM "users"');
		expect(dump.params).toEqual([]);
	});
});

describe('a set operation in NQL asks the compiled statement for its tails', () => {
	const limited = (nql: ReturnType<typeof createNqlTag>, before = '') =>
		nql<{
			id: string;
		}>`${nqlRaw(before)}users | select id | union all (users | select id | limit 1)`;

	it('refuses a limit that the statement does not answer, before it runs', async () => {
		const s = createTestSchema();
		const execute = vi.fn(async () => []);
		const explain = vi.fn(async () => '');
		const transaction = vi.fn();
		const adapter = {
			...createCompilableAdapter(),
			execute,
			explain,
			transaction,
		};
		adapter.capabilities = {
			...adapter.capabilities,
			supportsTransactions: true,
		};
		const nql = createNqlTag(s.definition, s.model, adapter);
		const refused = {
			name: 'InvalidOperationError',
			operation: 'limit',
		};
		expect(() => limited(nql).dump()).toThrow(expect.objectContaining(refused));
		for (const run of ['all', 'first', 'explain'] as const)
			await expect(limited(nql)[run](), run).rejects.toMatchObject(refused);
		// Each clause alone, on the first SELECT and on an operand. NQL has no
		// clause for the result of the whole operation.
		for (const [operation, clause] of [
			['limit', 'limit 0'],
			['offset', 'offset 0'],
			['orderBy', 'order by id'],
		] as const)
			for (const text of [
				`users | select id | ${clause} | union all (users | select id)`,
				`users | select id | union all (users | select id | ${clause})`,
			])
				expect(() => nql`${nqlRaw(text)}`.dump(), text).toThrow(
					expect.objectContaining({ ...refused, operation }),
				);
		// The SELECT can be at the end of a longer chain.
		expect(() =>
			nql`users | select id | union all (users | select id | union all (users | select id | limit 1))`.dump(),
		).toThrow(expect.objectContaining(refused));
		// The program is refused before its write opens a transaction.
		const program = limited(
			nql,
			"insert into users set name = 'a' | select id | bind written\n",
		);
		expect(() => program.dump()).toThrow(expect.objectContaining(refused));
		await expect(program.all()).rejects.toMatchObject(refused);
		expect(execute).not.toHaveBeenCalled();
		expect(explain).not.toHaveBeenCalled();
		expect(transaction).not.toHaveBeenCalled();
	});
});

describe('NQL on an adapter that compiles nothing', () => {
	it('plans a table and gives its intent, whatever the adapter declared', () => {
		const s = createTestSchema();
		const adapter = createMockAdapter();
		const nqlRefusal = { position: 'in a query', issue: 1 };
		Object.assign(adapter, {
			capabilities: { ...adapter.capabilities, nqlRefusal },
		});
		const nql = createNqlTag(s.definition, s.model, adapter);
		expect(nql`users | select id`.plan().rootTable).toBe('users');
		expect(nql`users | select id`.toIntentIR().from).toBe('users');
	});

	it('gives the refusal of validateNqlBundle() from toIntentIR()', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model, {
			...createMockAdapter(),
			validateNqlBundle: () => {
				throw new Error('refused bundle');
			},
		});
		expect(() => nql`users | select id`.toIntentIR()).toThrow('refused bundle');
	});
});

// ============================================================================
// all() and first() with adapter
// ============================================================================

describe('NqlBuilder.all() with adapter (coverage)', () => {
	it('executes query and returns rows', async () => {
		const s = createTestSchema();
		const mockRows = [
			{ name: 'Alice', email: 'alice@test.com' },
			{ name: 'Bob', email: 'bob@test.com' },
		];
		const adapter = createCompilableAdapter(mockRows);
		const nql = createNqlTag(s.definition, s.model, adapter);

		const results = await nql<{
			name: string;
			email: string;
		}>`users | select name, email`.all();

		expect(results).toEqual(mockRows);
		expect(results).toHaveLength(2);
	});
});

describe('NqlBuilder.first() (coverage)', () => {
	it('returns first row when results exist', async () => {
		const s = createTestSchema();
		const mockRows = [{ name: 'Alice' }, { name: 'Bob' }];
		const adapter = createCompilableAdapter(mockRows);
		const nql = createNqlTag(s.definition, s.model, adapter);

		const result = await nql<{ name: string }>`users | select name`.first();

		expect(result).toEqual({ name: 'Alice' });
	});

	it('returns null when result set is empty', async () => {
		const s = createTestSchema();
		const adapter = createCompilableAdapter([]);
		const nql = createNqlTag(s.definition, s.model, adapter);

		const result = await nql<{ name: string }>`users | select name`.first();

		expect(result).toBeNull();
	});
});

// ============================================================================
// createNqlTag with schemaName
// ============================================================================

describe('createNqlTag with schemaName (coverage)', () => {
	it('accepts schemaName parameter without error', () => {
		const s = createTestSchema();
		const adapter = createCompilableAdapter();
		const nql = createNqlTag(s.definition, s.model, adapter, 'tenant_42');

		// Should construct without error; schemaName is stored internally
		const builder = nql<unknown>`users`;
		expect(builder.toIntentIR().from).toBe('users');
	});
});

// ============================================================================
// Error path — NQL compilation failure
// ============================================================================

describe('NqlBuilder compilation errors (coverage)', () => {
	it('throws with error details when NQL has unknown pipe operator', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		expect(() => {
			nql<unknown>`users | foobarbaz`.toIntentIR();
		}).toThrow('NQL compilation failed');
	});

	it('includes error details in the thrown message', () => {
		const s = createTestSchema();
		const nql = createNqlTag(s.definition, s.model);

		try {
			nql<unknown>`users | invalid_operator`.toIntentIR();
			// Should not reach here
			expect.unreachable('Expected NQL compilation to throw');
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toMatch(/NQL compilation failed:/);
		}
	});
});

// ============================================================================
// extractPseudoColumnKeywords
// ============================================================================

describe('extractPseudoColumnKeywords (coverage)', () => {
	it('returns undefined when model has no tables', () => {
		const emptyModel: ModelIR = {
			tables: new Map(),
			relations: [],
		};

		const result = extractPseudoColumnKeywords(emptyModel);
		expect(result).toBeUndefined();
	});

	it('returns undefined when tables have no pseudoColumns', () => {
		const s = createTestSchema();
		// Standard schema has no self-referential FKs → no pseudoColumns
		const result = extractPseudoColumnKeywords(s.model);
		expect(result).toBeUndefined();
	});

	it('returns keywords when tables have pseudoColumns', () => {
		// Build a model with pseudoColumns metadata
		const tableWithPseudo: TableIR = {
			name: 'categories',
			columns: new Map([
				[
					'id',
					{
						name: 'id',
						type: 'integer',
						nullable: false,
						isPrimaryKey: true,
						dbName: 'id',
					},
				],
				[
					'parentId',
					{
						name: 'parentId',
						type: 'integer',
						nullable: true,
						isPrimaryKey: false,
						dbName: 'parent_id',
					},
				],
			]),
			primaryKey: ['id'],
			pseudoColumns: [
				{
					table: 'categories',
					foreignKeyColumn: 'parentId',
					targetColumn: 'id',
					parentRole: 'parent',
					childRole: 'children',
					ascendantKeyword: 'ascendant',
					descendantKeyword: 'descendant',
				},
			],
		};

		const model: ModelIR = {
			tables: new Map([['categories', tableWithPseudo]]),
			relations: [],
		};

		const result = extractPseudoColumnKeywords(model);

		expect(result).toBeDefined();
		expect(result?.pseudoColumnKeywords).toEqual(
			expect.arrayContaining(['parent', 'children', 'ascendant', 'descendant']),
		);
		expect(result?.recursiveKeywords).toEqual(
			expect.arrayContaining(['ascendant', 'descendant']),
		);
		// Non-recursive keywords should NOT be in recursiveKeywords
		expect(result?.recursiveKeywords).not.toContain('parent');
		expect(result?.recursiveKeywords).not.toContain('children');
	});

	it('collects keywords from multiple tables with pseudoColumns', () => {
		const makeTable = (
			name: string,
			parentRole: string,
			childRole: string,
			asc: string,
			desc: string,
		): TableIR => ({
			name,
			columns: new Map([
				[
					'id',
					{
						name: 'id',
						type: 'integer',
						nullable: false,
						isPrimaryKey: true,
						dbName: 'id',
					},
				],
			]),
			primaryKey: ['id'],
			pseudoColumns: [
				{
					table: name,
					foreignKeyColumn: 'parentId',
					targetColumn: 'id',
					parentRole,
					childRole,
					ascendantKeyword: asc,
					descendantKeyword: desc,
				},
			],
		});

		const model: ModelIR = {
			tables: new Map([
				[
					'categories',
					makeTable(
						'categories',
						'parent',
						'children',
						'ascendant',
						'descendant',
					),
				],
				[
					'employees',
					makeTable(
						'employees',
						'manager',
						'subordinates',
						'manager.ascendant',
						'manager.descendant',
					),
				],
			]),
			relations: [],
		};

		const result = extractPseudoColumnKeywords(model);

		expect(result).toBeDefined();
		// All roles from both tables
		expect(result?.pseudoColumnKeywords).toEqual(
			expect.arrayContaining([
				'parent',
				'children',
				'ascendant',
				'descendant',
				'manager',
				'subordinates',
				'manager.ascendant',
				'manager.descendant',
			]),
		);
		// Recursive keywords from both tables
		expect(result?.recursiveKeywords).toEqual(
			expect.arrayContaining([
				'ascendant',
				'descendant',
				'manager.ascendant',
				'manager.descendant',
			]),
		);
	});

	it('deduplicates keywords across tables', () => {
		const makeTable = (name: string): TableIR => ({
			name,
			columns: new Map([
				[
					'id',
					{
						name: 'id',
						type: 'integer',
						nullable: false,
						isPrimaryKey: true,
						dbName: 'id',
					},
				],
			]),
			primaryKey: ['id'],
			pseudoColumns: [
				{
					table: name,
					foreignKeyColumn: 'parentId',
					targetColumn: 'id',
					parentRole: 'parent',
					childRole: 'children',
					ascendantKeyword: 'ascendant',
					descendantKeyword: 'descendant',
				},
			],
		});

		const model: ModelIR = {
			tables: new Map([
				['a', makeTable('a')],
				['b', makeTable('b')],
			]),
			relations: [],
		};

		const result = extractPseudoColumnKeywords(model);

		expect(result).toBeDefined();
		// Sets deduplicate, so we should get exactly 4 pseudo keywords
		expect(result?.pseudoColumnKeywords).toHaveLength(4);
		expect(result?.recursiveKeywords).toHaveLength(2);
	});
});
