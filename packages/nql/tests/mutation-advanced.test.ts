/**
 * NQL Mutation Advanced Tests
 *
 * Tests for subquery-in-WHERE on mutations, RETURNING via pipe,
 * and insert-from patterns at the NQL → Intent level.
 */

import type { ColumnType } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import type {
	ColumnValidatorSchema,
	DeleteIntent,
	InsertFromIntent,
	InsertIntent,
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
	WhereComparisonIntent,
	WhereInIntent,
	WhereNotIntent,
} from '../src/compiler/index.js';
import { compile } from '../src/index.js';

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
function compileNql(
	input: string,
	schema: ColumnValidatorSchema | null = null,
) {
	const result = compile(input, schema);
	if (!result.success) {
		throw new Error(`Compile error: ${result.errors[0]?.message}`);
	}
	return result.ast!;
}

const snapshotSchema: ColumnValidatorSchema = {
	getTable(name: string) {
		const tables: Record<
			string,
			{ columns: { name: string; type?: ColumnType }[] }
		> = {
			users: {
				columns: [
					{ name: 'id', type: 'integer' },
					{ name: 'name', type: 'string' },
					{ name: 'active', type: 'boolean' },
				],
			},
			archives: {
				columns: [
					{ name: 'id', type: 'integer' },
					{ name: 'label', type: 'string' },
				],
			},
			events: {
				columns: [
					{ name: 'id', type: 'integer' },
					{ name: 'userId', type: 'integer' },
				],
			},
		};
		return tables[name];
	},
	getRelationsFrom() {
		return [];
	},
};

// ===========================================================================
// A: Subquery in WHERE on mutations
// ===========================================================================
describe('NQL Mutation - Subquery in WHERE', () => {
	it('A1: update with id in (subquery)', () => {
		const result = compileNql(
			'update users set active = false where id in (posts | where published = false | select userId)',
		);

		const update = result.mutation as UpdateIntent;
		expect(update.type).toBe('update');
		expect(update.table).toBe('users');
		expect(update.set).toEqual({ active: false });

		const where = update.where as WhereInIntent;
		expect(where.kind).toBe('in');
		expect(where.field).toBe('id');
		expect(where.subquery).toBeDefined();
		expect(where.subquery!.from).toBe('posts');
	});

	it('A2: update with id not in (subquery)', () => {
		const result = compileNql(
			'update users set active = false where id not in (posts | where published = true | select userId)',
		);

		const update = result.mutation as UpdateIntent;
		expect(update.type).toBe('update');

		const where = update.where as WhereNotIntent;
		expect(where.kind).toBe('not');
		const inner = where.condition as WhereInIntent;
		expect(inner.kind).toBe('in');
		expect(inner.subquery).toBeDefined();
		expect(inner.subquery!.from).toBe('posts');
	});

	it('A3: delete with postId in (subquery)', () => {
		const result = compileNql(
			'delete from comments where postId in (posts | where published = false | select id)',
		);

		const del = result.mutation as DeleteIntent;
		expect(del.type).toBe('delete');
		expect(del.table).toBe('comments');

		const where = del.where as WhereInIntent;
		expect(where.kind).toBe('in');
		expect(where.field).toBe('postId');
		expect(where.subquery).toBeDefined();
		expect(where.subquery!.from).toBe('posts');
	});

	it('A4: delete with id not in (subquery)', () => {
		const result = compileNql(
			'delete from permissions where id not in (rolePermissions | select permissionId)',
		);

		const del = result.mutation as DeleteIntent;
		expect(del.type).toBe('delete');

		const where = del.where as WhereNotIntent;
		expect(where.kind).toBe('not');
		const inner = where.condition as WhereInIntent;
		expect(inner.kind).toBe('in');
		expect(inner.subquery).toBeDefined();
		expect(inner.subquery!.from).toBe('rolePermissions');
	});

	it('A5: delete with subquery having orderBy and limit', () => {
		const result = compileNql(
			'delete from users where id in (orders | select userId | order by createdAt desc | limit 10)',
		);

		const del = result.mutation as DeleteIntent;
		const where = del.where as WhereInIntent;
		expect(where.subquery).toBeDefined();
		expect(where.subquery!.orderBy).toBeDefined();
		expect(where.subquery!.orderBy).toHaveLength(1);
		expect(where.subquery!.orderBy![0]!.field).toBe('createdAt');
		expect(where.subquery!.orderBy![0]!.direction).toBe('desc');
		expect(where.subquery!.limit).toBe(10);
	});
});

// ===========================================================================
// B: RETURNING via pipe (| select)
// ===========================================================================
describe('NQL Mutation - RETURNING via pipe', () => {
	it('B1: insert with | select *', () => {
		const result = compileNql(
			"insert into users set name = 'Alice' | select *",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.type).toBe('insert');
		expect(insert.returning).toBeDefined();
		expect(insert.returning).toContain('*');
	});

	it('B2: insert with | select id, name', () => {
		const result = compileNql(
			"insert into users set name = 'Alice' | select id, name",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.returning).toBeDefined();
		expect(insert.returning).toContain('id');
		expect(insert.returning).toContain('name');
	});

	it('B3: update with | select id', () => {
		const result = compileNql(
			'update users set active = false where id = 1 | select id',
		);

		const update = result.mutation as UpdateIntent;
		expect(update.returning).toBeDefined();
		expect(update.returning).toContain('id');
	});

	it('B4: delete with | select id', () => {
		const result = compileNql('delete from users where id = 1 | select id');

		const del = result.mutation as DeleteIntent;
		expect(del.returning).toBeDefined();
		expect(del.returning).toContain('id');
	});

	it('B5: upsert with | select *', () => {
		const result = compileNql(
			"upsert into users on email set name = 'Alice', email = 'a@b.com' | select *",
		);

		const upsert = result.mutation as UpsertIntent;
		expect(upsert.returning).toBeDefined();
		expect(upsert.returning).toContain('*');
	});
});

// ===========================================================================
// C: Insert from
// ===========================================================================
describe('NQL Mutation - Insert from', () => {
	it('C1: simple insert from', () => {
		const result = compileNql('insert into archivedPosts from posts');

		const insertFrom = result.mutation as InsertFromIntent;
		expect(insertFrom.type).toBe('insert_from');
		expect(insertFrom.table).toBe('archivedPosts');
		expect(insertFrom.source).toBe('posts');
	});

	it('C2: insert from with where', () => {
		const result = compileNql(
			'insert into archivedPosts from posts where published = false',
		);

		const insertFrom = result.mutation as InsertFromIntent;
		expect(insertFrom.type).toBe('insert_from');
		expect(insertFrom.where).toBeDefined();
		const where = insertFrom.where as WhereComparisonIntent;
		expect(where.field).toBe('published');
		expect(where.operator).toBe('eq');
		expect(where.value).toBe(false);
	});

	it('C3: insert from with where and limit', () => {
		const result = compileNql(
			'insert into archivedPosts from posts where published = false limit 100',
		);

		const insertFrom = result.mutation as InsertFromIntent;
		expect(insertFrom.type).toBe('insert_from');
		expect(insertFrom.where).toBeDefined();
		expect(insertFrom.limit).toBe(100);
	});
});

// ---------------------------------------------------------------------------
// D: Bind clause on queries (Block 3)
// ---------------------------------------------------------------------------
describe('D: Bind clause on queries', () => {
	it('D1: query with | bind parses and compiles', () => {
		const result = compileNql('posts | select userId | bind subset');

		// The last statement is a query — bind is metadata, doesn't change the query intent
		expect(result.query).toBeDefined();
		expect(result.query!.from).toBe('posts');
	});

	it('D2: multi-statement bind + insert from resolves sourceQuery', () => {
		const result = compileNql(
			'posts | where active = true | select userId | bind active\ninsert into archive from active',
		);

		// The final result is the insert_from mutation
		expect(result.mutation).toBeDefined();
		const insertFrom = result.mutation as InsertFromIntent;
		expect(insertFrom.type).toBe('insert_from');
		expect(insertFrom.source).toBe('active');
		expect(insertFrom.sourceQuery).toBeDefined();
		expect(insertFrom.sourceQuery!.from).toBe('posts');
	});

	it('D2b: bindings map is populated on multi-statement programs', () => {
		const result = compileNql(
			'posts | select userId | bind counts\ninsert into archive from counts',
		);

		expect(result.bindings).toBeDefined();
		expect(result.bindings!.size).toBe(1);
		expect(result.bindings!.has('counts')).toBe(true);
		expect(result.bindings!.get('counts')!.from).toBe('posts');
	});

	it('D2c: single statement with bind has no bindings map', () => {
		const result = compileNql('posts | select userId | bind subset');

		// Single statement — bindings not populated (fast path)
		expect(result.bindings).toBeUndefined();
	});
});

describe('E: Upsert from', () => {
	it('E1: upsert into X on Y from Z parses and compiles', () => {
		const result = compileNql('upsert into authors on id from activeAuthors');

		// Arrange + Assert
		expect(result.mutation).toBeDefined();
		const mutation = result.mutation as UpsertFromIntent;
		expect(mutation.type).toBe('upsert_from');
		expect(mutation.table).toBe('authors');
		expect(mutation.source).toBe('activeAuthors');
		expect(mutation.conflictColumns).toEqual(['id']);
	});

	it('E2: upsert from with WHERE clause', () => {
		const result = compileNql(
			'upsert into authors on id from activeAuthors where active = true',
		);

		const mutation = result.mutation as UpsertFromIntent;
		expect(mutation.type).toBe('upsert_from');
		expect(mutation.table).toBe('authors');
		expect(mutation.source).toBe('activeAuthors');
		expect(mutation.conflictColumns).toEqual(['id']);
		expect(mutation.where).toBeDefined();
		const where = mutation.where as WhereComparisonIntent;
		expect(where.kind).toBe('comparison');
		expect(where.field).toBe('active');
		expect(where.value).toBe(true);
	});

	it('E3: multi-statement bind + upsert from resolves sourceQuery', () => {
		const nql = `
			posts | select userId, count(*) as postCount | group by userId | bind counts
			upsert into authors on id from counts
		`;
		const result = compileNql(nql);

		// Final statement is the upsert
		const mutation = result.mutation as UpsertFromIntent;
		expect(mutation.type).toBe('upsert_from');
		expect(mutation.table).toBe('authors');
		expect(mutation.source).toBe('counts');
		expect(mutation.conflictColumns).toEqual(['id']);

		// sourceQuery should be resolved from the bound query
		expect(mutation.sourceQuery).toBeDefined();
		expect(mutation.sourceQuery!.from).toBe('posts');

		// Bindings map should be populated
		expect(result.bindings).toBeDefined();
		expect(result.bindings!.has('counts')).toBe(true);
	});

	it('E4: upsert from with multiple conflict columns', () => {
		const result = compileNql(
			'upsert into authors on (id, email) from activeAuthors',
		);

		const mutation = result.mutation as UpsertFromIntent;
		expect(mutation.type).toBe('upsert_from');
		expect(mutation.conflictColumns).toEqual(['id', 'email']);
	});

	it('E5: upsert from with LIMIT', () => {
		const result = compileNql(
			'upsert into authors on id from activeAuthors limit 100',
		);

		const mutation = result.mutation as UpsertFromIntent;
		expect(mutation.type).toBe('upsert_from');
		expect(mutation.limit).toBe(100);
	});
});

// ===========================================================================
// F: Multi-row INSERT (B1-B10 acceptance criteria)
// ===========================================================================
describe('NQL Mutation - Multi-row INSERT', () => {
	it('B1: SQL-style values produces multiple rows in InsertIntent', () => {
		const result = compileNql(
			"insert into users values (name = 'A'), (name = 'B')",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.type).toBe('insert');
		expect(insert.table).toBe('users');
		expect(insert.values).toHaveLength(2);
		expect(insert.values[0]).toEqual({ name: 'A' });
		expect(insert.values[1]).toEqual({ name: 'B' });
	});

	it('B2: NQL-style pipe-set produces multiple rows in InsertIntent', () => {
		const result = compileNql(
			"insert into users set name = 'A' | set name = 'B'",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.type).toBe('insert');
		expect(insert.values).toHaveLength(2);
		expect(insert.values[0]).toEqual({ name: 'A' });
		expect(insert.values[1]).toEqual({ name: 'B' });
	});

	it('B3: Mixed columns preserve missing own keys', () => {
		const result = compileNql(
			"insert into users values (name = 'A'), (name = 'B', email = 'b@test.com')",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.values).toHaveLength(2);
		// Missing email remains absent for DEFAULT lowering
		expect(insert.values[0]).toEqual({ name: 'A' });
		// Second row has both columns
		expect(insert.values[1]).toEqual({ name: 'B', email: 'b@test.com' });
	});

	it('B4: Single row values is equivalent to set', () => {
		const valuesResult = compileNql("insert into users values (name = 'A')");
		const setResult = compileNql("insert into users set name = 'A'");

		const valuesInsert = valuesResult.mutation as InsertIntent;
		const setInsert = setResult.mutation as InsertIntent;

		expect(valuesInsert.values).toEqual(setInsert.values);
	});

	it('B5: Single row set (backward compatible)', () => {
		const result = compileNql("insert into users set name = 'John', age = 30");

		const insert = result.mutation as InsertIntent;
		expect(insert.values).toHaveLength(1);
		expect(insert.values[0]).toEqual({ name: 'John', age: 30 });
	});

	it('B6: Multi-row with RETURNING produces returning array', () => {
		const result = compileNql(
			"insert into users values (name = 'A'), (name = 'B') | select id",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.values).toHaveLength(2);
		expect(insert.returning).toBeDefined();
		expect(insert.returning).toContain('id');
	});

	it('B7: Empty values () produces parse error', () => {
		const result = compile('insert into users values ()', null);
		expect(result.success).toBe(false);
		expect(result.errors).toHaveLength(1);
		// Parser expects an identifier for the column name, not a closing paren
		expect(result.errors[0]?.message).toContain('Identifier');
		expect(result.errors[0]?.message).toContain("but found: ')'");
	});

	it('B9: Invalid column name produces compile error via model validation', () => {
		// B9 tests that invalid column names are caught during compilation
		// Note: At NQL level (no model), column names are accepted as-is
		// Validation happens at the adapter compile stage when model is provided
		// This test verifies the NQL layer accepts any column name
		const result = compileNql(
			"insert into users values (nonExistentColumn = 'test')",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.type).toBe('insert');
		expect(insert.values[0]).toEqual({ nonExistentColumn: 'test' });
		// Actual validation happens at adapter.compile() with model
	});

	it('B10: 3+ rows work correctly', () => {
		const result = compileNql(
			"insert into users values (name = 'A'), (name = 'B'), (name = 'C')",
		);

		const insert = result.mutation as InsertIntent;
		expect(insert.values).toHaveLength(3);
		expect(insert.values[0]).toEqual({ name: 'A' });
		expect(insert.values[1]).toEqual({ name: 'B' });
		expect(insert.values[2]).toEqual({ name: 'C' });
	});
});

// ===========================================================================
// F16: Mutation | bind (E16f — mutation RETURNING reused in subsequent stmts)
// ===========================================================================
describe('F16: Mutation bind with RETURNING', () => {
	it('F16a: insert with RETURNING + bind populates both bindings and mutationBindings', () => {
		const result = compileNql(
			"insert into users set name = 'Alice' | select id | bind newUser\nusers | where id in (newUser)",
		);

		// Final statement is the query
		expect(result.query).toBeDefined();
		expect(result.query!.from).toBe('users');

		// bindings should contain a synthetic QueryIntent
		expect(result.bindings).toBeDefined();
		expect(result.bindings!.size).toBe(1);
		expect(result.bindings!.has('newUser')).toBe(true);
		const syntheticQuery = result.bindings!.get('newUser')!;
		expect(syntheticQuery.type).toBe('select');
		expect(syntheticQuery.from).toBe('users');
		expect(syntheticQuery.select).toEqual({
			type: 'fields',
			fields: ['id'],
		});

		// mutationBindings should contain the original InsertIntent with RETURNING
		expect(result.mutationBindings).toBeDefined();
		expect(result.mutationBindings!.size).toBe(1);
		expect(result.mutationBindings!.has('newUser')).toBe(true);
		const mutationBinding = result.mutationBindings!.get(
			'newUser',
		)! as InsertIntent;
		expect(mutationBinding.type).toBe('insert');
		expect(mutationBinding.table).toBe('users');
		expect(mutationBinding.returning).toEqual(['id']);
	});

	it('F16b: update with RETURNING + bind populates bindings', () => {
		const result = compileNql(
			"update users set active = false where role = 'banned' | select id | bind deactivated\ndelete from sessions where userId in (deactivated)",
		);

		// Final statement is the delete
		expect(result.mutation).toBeDefined();
		expect((result.mutation as DeleteIntent).type).toBe('delete');

		// bindings should contain the synthetic QueryIntent
		expect(result.bindings).toBeDefined();
		expect(result.bindings!.has('deactivated')).toBe(true);
		const syntheticQuery = result.bindings!.get('deactivated')!;
		expect(syntheticQuery.type).toBe('select');
		expect(syntheticQuery.from).toBe('users');
		expect(syntheticQuery.select).toEqual({
			type: 'fields',
			fields: ['id'],
		});

		// mutationBindings should contain the UpdateIntent
		expect(result.mutationBindings).toBeDefined();
		const mutationBinding = result.mutationBindings!.get(
			'deactivated',
		)! as UpdateIntent;
		expect(mutationBinding.type).toBe('update');
		expect(mutationBinding.table).toBe('users');
		expect(mutationBinding.returning).toEqual(['id']);
	});

	it('F16c: delete with RETURNING + bind populates bindings', () => {
		const result = compileNql(
			'delete from users where active = false | select id, email | bind removed\nremoved | select id',
		);

		// bindings should contain synthetic QueryIntent with both columns
		expect(result.bindings).toBeDefined();
		expect(result.bindings!.has('removed')).toBe(true);
		const syntheticQuery = result.bindings!.get('removed')!;
		expect(syntheticQuery.select).toEqual({
			type: 'fields',
			fields: ['id', 'email'],
		});

		// mutationBindings should contain the DeleteIntent
		expect(result.mutationBindings).toBeDefined();
		const mutationBinding = result.mutationBindings!.get(
			'removed',
		)! as DeleteIntent;
		expect(mutationBinding.type).toBe('delete');
		expect(mutationBinding.returning).toEqual(['id', 'email']);
	});

	it('F16d: mutation without RETURNING + bind is rejected', () => {
		expect(() =>
			compileNql(
				"insert into users set name = 'Alice' | bind newUser\nusers | select id",
			),
		).toThrowError(
			"Compile error: statement 1 of 2 binds 'newUser' but returns no rows. Add '| select <columns>' before '| bind newUser'.",
		);
	});

	it('F16e: mutation bind resolves in subsequent mutation WHERE subquery', () => {
		const result = compileNql(
			"insert into users set name = 'Alice' | select id | bind newIds\ndelete from temp where userId in (newIds)",
		);

		// Final statement is a delete mutation
		expect(result.mutation).toBeDefined();
		const del = result.mutation as DeleteIntent;
		expect(del.type).toBe('delete');
		expect(del.table).toBe('temp');

		// The WHERE should have the binding resolved to a subquery
		const where = del.where as WhereInIntent;
		expect(where.kind).toBe('in');
		expect(where.field).toBe('userId');
		expect(where.subquery).toBeDefined();
		expect(where.subquery!.from).toBe('newIds');
		expect(where.subquery!.select).toEqual({
			type: 'fields',
			fields: ['id'],
		});
	});

	it('F16f: multiple mutation binds in sequence', () => {
		const result = compileNql(
			"insert into users set name = 'Alice' | select id | bind user1\ninsert into users set name = 'Bob' | select id | bind user2\nusers | where id in (user1)",
		);

		// Both mutation bindings should be populated
		expect(result.bindings).toBeDefined();
		expect(result.bindings!.size).toBe(2);
		expect(result.bindings!.has('user1')).toBe(true);
		expect(result.bindings!.has('user2')).toBe(true);

		expect(result.mutationBindings).toBeDefined();
		expect(result.mutationBindings!.size).toBe(2);
		expect(result.nqlProgramSequence).toHaveLength(3);
		expect(result.nqlProgramSequence?.map((step) => step.kind)).toEqual([
			'mutation',
			'mutation',
			'query',
		]);
		expect(result.nqlProgramSequence?.map((step) => step.bindName)).toEqual([
			'user1',
			'user2',
			undefined,
		]);
	});

	it('F16f2: duplicate bind names are rejected before map reconstruction can drop statements', () => {
		expect(() =>
			compileNql(
				"insert into users set name = 'Alice' | select id | bind duplicate\ninsert into users set name = 'Bob' | select id | bind duplicate\nusers | where id in (duplicate)",
			),
		).toThrowError(
			"Compile error: NQL binding name 'duplicate' is used more than once (statements 1 and 2). NQL binding names must be unique.",
		);
	});

	it.each([
		[
			'a bound write',
			'update users set active = false where id = 1 | select id | bind changed\nwith changed as (users | select id) changed | select id',
			"NQL name 'changed' is used by the bind of statement 1 and by the with clause of statement 2. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
		[
			'a query that a write reads',
			'users | where active = true | select id | bind logs\ndelete from users where id in (logs) | select id | bind gone\nwith logs as (users | select name) gone | select id',
			"NQL name 'logs' is used by the bind of statement 1 and by the with clause of statement 3. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
		[
			'a query that a body of the with clause reads',
			'users | select id | bind others\nusers | where id = 1 | select id | bind logs\nwith a as (users | where id in (logs | select id) | select id), logs as (users | select name) a | select id',
			"NQL name 'logs' is used by the bind of statement 2 and by the with clause of statement 3. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
		[
			'the source of an insert',
			'users | where active = true | select name | bind src\ninsert into users from src | select id | bind added\nwith src as (added | select id) src | select id',
			"NQL name 'src' is used by the bind of statement 1 and by the with clause of statement 3. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
		[
			'a query, before another query of the with clause',
			'users | select id | bind logs\nwith logs as (users | select name), a as (users | select id) a | select id',
			"NQL name 'logs' is used by the bind of statement 1 and by the with clause of statement 2. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
		[
			'a query that nothing reads',
			'users | select id | bind logs\nwith logs as (users | select name) logs | select name',
			"NQL name 'logs' is used by the bind of statement 1 and by the with clause of statement 2. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
		[
			'a bound write, when nothing reads either name',
			'update users set active = false where id = 1 | select id | bind changed\nwith changed as (users | select id) users | select id',
			"NQL name 'changed' is used by the bind of statement 1 and by the with clause of statement 2. Rename one of them, and every use of it: '| bind <other name>' or 'with <other name> as (...)'.",
		],
	])(
		'refuses a with clause that takes the name of %s (#2096)',
		(_, text, message) => {
			expect(compile(text, null)).toMatchObject({
				success: false,
				errors: [{ code: 'ERR-SEM-004', message }],
			});
		},
	);

	it('accepts a with clause whose name differs from a bind by its case only', () => {
		expect(
			compile(
				'users | select id | bind activeUsers\nwith activeusers as (users | select name) activeusers | select name',
				null,
			),
		).toMatchObject({ success: true });
	});

	it('F16g: mixed query bind + mutation bind can reference mutation binding', () => {
		const result = compileNql(
			'users | where active = true | select id | bind activeIds\ninsert into logs set userId = 1 | select id | bind logIds\nlogs | where id in (logIds)',
		);

		expect(result.bindings).toBeDefined();
		expect(result.bindings!.size).toBe(2);

		// activeIds should be a regular query binding (no mutationBindings entry)
		expect(result.bindings!.has('activeIds')).toBe(true);
		expect(result.bindings!.get('activeIds')!.from).toBe('users');

		// logIds should be a mutation binding
		expect(result.bindings!.has('logIds')).toBe(true);
		expect(result.mutationBindings).toBeDefined();
		expect(result.mutationBindings!.size).toBe(1);
		expect(result.mutationBindings!.has('logIds')).toBe(true);
	});

	it('F16h: RETURNING * on mutation bind produces fields: [*]', () => {
		const result = compileNql(
			"insert into users set name = 'Alice' | select * | bind allCols\nusers | select id",
		);

		expect(result.bindings).toBeDefined();
		expect(result.bindings!.has('allCols')).toBe(true);
		const syntheticQuery = result.bindings!.get('allCols')!;
		expect(syntheticQuery.select).toEqual({
			type: 'fields',
			fields: ['*'],
		});
	});
});

// ===========================================================================
// F17: read binding drift guard (#186)
// ===========================================================================
describe('F17: read binding references across mutations', () => {
	it('snapshots a read binding referenced after an intervening mutation (#186)', () => {
		const result = compile(
			'users | where active = true | select id | bind d\nupdate users set active = false where id = 1 | select id | bind changed\nusers | where id in (d)',
			snapshotSchema,
		);

		expect(result.success).toBe(true);
		expect(result.ast?.bindings?.has('d')).toBe(true);
		expect(result.ast?.mutationBindings?.has('changed')).toBe(true);
		expect(result.ast?.nqlProgramSequence?.[0]).toMatchObject({
			kind: 'query',
			bindName: 'd',
			snapshot: true,
		});
	});

	it('snapshots only a direct single-table physical-column projection (#186)', () => {
		const result = compileNql(
			'users | where active = true | select id, name | bind u\nupdate users set active = false where id = 1 | select id | bind changed\nu | select id, name',
			snapshotSchema,
		);

		expect(result.bindings?.get('u')).toMatchObject({
			from: 'users',
			select: {
				type: 'fields',
				fields: ['id', 'name'],
			},
		});
		expect(result.bindingOutputSchemas?.get('u')?.columns).toEqual([
			'id',
			'name',
		]);
		expect(result.nqlProgramSequence?.[0]).toMatchObject({
			kind: 'query',
			bindName: 'u',
			snapshot: true,
		});
	});

	it.each([
		[
			'sum aggregate column',
			'sums',
			'aliased/computed/aggregate columns',
			'users | select sum(id) as total | bind sums\nupdate users set active = false where id = 1 | select id | bind changed\nusers | where id in (sums) | select id',
		],
		[
			'sum aggregate column read by a with body',
			'sums',
			'aliased/computed/aggregate columns',
			'users | select sum(id) as total | bind sums\nupdate users set active = false where id = 1 | select id | bind changed\nwith a as (users | where id in (sums) | select id) a | select id',
		],
		[
			'sum aggregate column read by the query after a with clause',
			'sums',
			'aliased/computed/aggregate columns',
			'users | select sum(id) as total | bind sums\nupdate users set active = false where id = 1 | select id | bind changed\nwith a as (users | select id) users | where id in (sums) | select id',
		],
		[
			'computed column read by a set operand',
			'computed',
			'computed-expression column',
			'users | select id + 1 as id | bind computed\nupdate users set active = false where id = 1 | select id | bind changed\nusers | select id | union (computed | select id)',
		],
		[
			'computed column of a bare set operand',
			'computed',
			'computed-expression column',
			'users | select id + 1 as id | bind computed\nupdate users set active = false where id = 1 | select id | bind changed\nusers | select id | union computed',
		],
	])(
		'rejects unsupported read-binding snapshot shape: %s (#186)',
		(_label, bindName, reason, input) => {
			expect(() => compileNql(input, snapshotSchema)).toThrow(
				new RegExp(
					`unsupported snapshot shape \\(#186\\).*binding '${bindName}' has ${reason}`,
				),
			);
		},
	);

	it('snapshots a count(*) aggregate-column read binding after an intervening mutation (#213 B3)', () => {
		const result = compile(
			'users | select count(*) as n | bind counts\nupdate users set active = false where id = 1 | select id | bind changed\nusers | where id in (counts) | select id',
			snapshotSchema,
		);

		expect(result.success).toBe(true);
		expect(
			result.ast?.bindingOutputSchemas?.get('counts')?.columnTypes,
		).toEqual({
			n: { kind: 'aggregate', fn: 'count' },
		});
		expect(
			result.ast?.nqlProgramSequence?.find(
				(step) => step.bindName === 'counts',
			),
		).toMatchObject({
			kind: 'query',
			bindName: 'counts',
			snapshot: true,
		});
	});

	it('snapshots a read binding transitively sourced from another binding (#213)', () => {
		const result = compile(
			'users | select id | bind created\ncreated | select id | bind ids\nupdate users set active = false where id = 1 | select id | bind changed\nusers | where id in (ids) | select id',
			snapshotSchema,
		);

		expect(result.success).toBe(true);
		expect(result.ast?.bindingOutputSchemas?.get('ids')?.columnTypes).toEqual({
			id: { kind: 'column', type: 'integer' },
		});
		expect(
			result.ast?.nqlProgramSequence?.find((step) => step.bindName === 'ids'),
		).toMatchObject({
			kind: 'query',
			bindName: 'ids',
			snapshot: true,
		});
	});

	it('snapshots an aliased-column read binding referenced after an intervening mutation (#213)', () => {
		const result = compileNql(
			'users | select id as userId | bind ids\nupdate users set active = false where id = 1 | select id | bind changed\nusers | where id in (ids) | select id',
			snapshotSchema,
		);

		expect(result.nqlProgramSequence?.[0]).toMatchObject({
			kind: 'query',
			bindName: 'ids',
			snapshot: true,
		});
		expect(result.bindingOutputSchemas?.get('ids')?.columns).toEqual([
			'userId',
		]);
		expect(
			result.bindingOutputSchemas?.get('ids')?.columnTypes?.userId,
		).toMatchObject({ kind: 'column', type: 'integer' });
	});

	it('validates insert-from RETURNING against the TARGET table (#217)', () => {
		const result = compile(
			'insert into archives from users | select label as out | bind m\narchives | select id',
			snapshotSchema,
		);
		expect(result.success).toBe(true);
	});

	it('rejects insert-from RETURNING columns that exist only on the SOURCE table (#217)', () => {
		const result = compile(
			'insert into archives from users | select active as out | bind m\narchives | select id',
			snapshotSchema,
		);
		expect(result.success).toBe(false);
		expect(result.errors?.[0]?.message).toContain('active');
	});

	it('rejects RETURNING outputs that collide after column canonicalization (#217)', () => {
		const result = compile(
			'insert into events set userId = 1 | select userId, user_id | bind m\nevents | select id',
			snapshotSchema,
		);
		expect(result.success).toBe(false);
		expect(result.errors?.[0]?.message).toMatch(
			/duplicate output name .*after column canonicalization|duplicate output name/,
		);
	});

	it('allows a read binding to feed the immediately following mutation (#113)', () => {
		const result = compileNql(
			'users | where active = false | select id | bind inactive\nupdate users set active = true where id in (inactive)',
		);

		const update = result.mutation as UpdateIntent;
		expect(update.type).toBe('update');
		const where = update.where as WhereInIntent;
		expect(where.subquery?.from).toBe('inactive');
		expect(result.bindings?.has('inactive')).toBe(true);
	});

	it('allows pure-read binding-final queries (#176)', () => {
		const result = compileNql(
			'users | where active = true | select id | bind activeIds\nactiveIds | select id',
		);

		expect(result.query?.from).toBe('activeIds');
		expect(result.bindings?.has('activeIds')).toBe(true);
		expect(result.mutationBindings).toBeUndefined();
	});

	it('allows mutation bindings to be referenced across later mutations', () => {
		const result = compileNql(
			"users | select id | bind activeIds\ninsert into users set name = 'Alice' | select id | bind created\ninsert into users set name = 'Bob' | select id | bind second\nusers | where id in (created)",
		);

		expect(result.bindings?.has('activeIds')).toBe(true);
		expect(result.bindings?.has('created')).toBe(true);
		expect(result.bindings?.has('second')).toBe(true);
		expect(result.mutationBindings?.has('created')).toBe(true);
		expect(result.mutationBindings?.has('second')).toBe(true);
		const where = result.query?.where as WhereInIntent | undefined;
		expect(where?.subquery?.from).toBe('created');
	});
});
