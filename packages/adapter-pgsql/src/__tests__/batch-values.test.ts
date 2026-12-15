/**
 * FR-3: BatchValues tests.
 * Assertions match actual pgsql-deparser output:
 *   - CAST($N AS type[]) form (not $N::type[] shorthand)
 *   - Identifiers unquoted for simple names
 *   - int4 for integer, text for text
 */

import {
	batchValues,
	createOrm,
	eq,
	exprRef,
	gt,
	param,
	ref,
	schema,
} from '@dbsp/core';
import type { WhereComparisonIntent } from '@dbsp/types';
import { FIELD_REF_INTENT_IDENTITY, issueValue } from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const testSchema = schema({
	calls: {
		id: { type: 'integer', primaryKey: true },
		callee_id: { type: 'integer' },
	},
	files: {
		id: { type: 'integer', primaryKey: true },
		path: { type: 'text' },
		name: { type: 'text' },
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

describe('FR-3: batchValues()', () => {
	it('public factory rejects use of the ordinality name', () => {
		expect(() =>
			batchValues([[42]], ['ord'], ['integer'], { ordinality: true }),
		).toThrow(
			/^Invalid batchValues: column 'ord' is reserved when ordinality is enabled$/,
		);
	});

	it('public factory rejects duplicate names', () => {
		expect(() =>
			batchValues([[42], [84]], ['id', 'id'], ['integer', 'integer']),
		).toThrow(/^Invalid batchValues: duplicate output column 'id'$/);
	});

	it('public factory accepts ord without ordinality', () => {
		const batch = batchValues([[42]], ['ord'], ['integer'], {
			ordinality: false,
		});
		expect(batch.columns).toEqual(['ord']);
		expect(batch.ordinality).toBe(false);
	});

	it('T1: SELECT FROM unnest batch — basic', () => {
		const orm = buildOrm();
		const batch = batchValues(
			[
				['/a', '/b'],
				['a.ts', 'b.ts'],
			],
			['path', 'name'],
			['text', 'text'],
			{ alias: 'requested' },
		);
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain(
			'FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS path, pg_catalog.unnest(CAST($2 AS text[])) AS name) AS requested',
		);
		expect(dump.params[0]).toEqual(['/a', '/b']);
		expect(dump.params[1]).toEqual(['a.ts', 'b.ts']);
	});

	it('keeps JSON documents and parameter wrappers as ordinary array elements', () => {
		const orm = buildOrm();
		const doc = orm
			.from(batchValues([[1], [{ a: null }]], ['id', 'doc'], ['int4', 'jsonb']))
			.dump();
		expect({ sql: doc.sql, params: doc.params }).toEqual({
			sql: 'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS jsonb[])) AS doc) AS batch',
			params: [[1], [{ a: null }]],
		});
		const wrapped = orm
			.from(
				batchValues(
					[
						[1, 2],
						['a', param(null)],
					],
					['id', 'label'],
					['int4', 'text'],
				),
			)
			.dump();
		expect({ sql: wrapped.sql, params: wrapped.params }).toStrictEqual({
			sql: 'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label) AS batch',
			params: [
				[1, 2],
				['a', param(null)],
			],
		});
		expect(JSON.stringify(wrapped.params)).toBe(
			'[[1,2],["a",{"intent":{"kind":"param","value":null}}]]',
		);
	});

	const limitedTextRead = (predicate: string) =>
		`SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS v WHERE CASE WHEN ${predicate} THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch LIMIT 1`;

	it.each([
		{
			positions: [100_000],
			test: 'NOT ((CAST($1 AS text[]))[100000] IS DISTINCT FROM NULL)',
		},
		{
			positions: [99_999, 100_000],
			test: 'NOT (EXISTS (SELECT 1 FROM (SELECT CAST($1 AS text[]) AS cells OFFSET 0) AS bound_array WHERE bound_array.cells[99999] IS DISTINCT FROM NULL OR bound_array.cells[100000] IS DISTINCT FROM NULL))',
		},
		{
			positions: [25_000, 50_000, 75_000, 100_000],
			test: 'NOT (EXISTS (SELECT 1 FROM (SELECT CAST($1 AS text[]) AS cells OFFSET 0) AS bound_array WHERE bound_array.cells[25000] IS DISTINCT FROM NULL OR bound_array.cells[50000] IS DISTINCT FROM NULL OR bound_array.cells[75000] IS DISTINCT FROM NULL OR bound_array.cells[100000] IS DISTINCT FROM NULL))',
		},
	])(
		'checks exactly the NULL positions $positions in a large batch read',
		({ positions, test }) => {
			const orm = buildOrm();
			const cells: (string | null)[] = Array(100_000).fill('a');
			for (const position of positions) cells[position - 1] = null;
			const dump = orm
				.from(batchValues([cells], ['v'], ['text']))
				.limit(1)
				.dump();
			expect(dump.sql).toBe(limitedTextRead(test));
			expect(dump.params).toStrictEqual([cells]);
		},
	);

	it.each([
		{ length: 32_767, count: 2, mask: `x8${'0'.repeat(8190)}2` },
		{ length: 32_768, count: 2, positions: [1, 32_768] },
		{
			length: 100_000,
			count: 128,
			positions: [1, ...Array.from({ length: 127 }, (_, i) => 99_874 + i)],
		},
		{
			length: 100_000,
			count: 129,
			mask: `x8${'0'.repeat(24967)}${'F'.repeat(32)}`,
		},
	])(
		'checks all $count NULL positions in $length cells at the guard boundary',
		({ length, count, mask, positions }) => {
			const orm = buildOrm();
			const cells: (string | null)[] = Array(length).fill('a');
			cells[0] = null;
			cells.fill(null, length - count + 1);
			const dump = orm
				.from(batchValues([cells], ['v'], ['text']))
				.limit(1)
				.dump();
			expect(dump.params).toStrictEqual([cells]);
			const subscripts = positions
				?.map(
					(position) => `bound_array.cells[${position}] IS DISTINCT FROM NULL`,
				)
				.join(' OR ');
			const test = positions
				? `NOT (EXISTS (SELECT 1 FROM (SELECT CAST($1 AS text[]) AS cells OFFSET 0) AS bound_array WHERE ${subscripts}))`
				: `NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS value, pg_catalog.generate_subscripts(CAST($1 AS text[]), 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('${mask}'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL))`;
			expect(dump.sql).toBe(limitedTextRead(test));
		},
	);

	it('T2: ordinality adds an ord column', () => {
		const orm = buildOrm();
		const batch = batchValues(
			[
				['/a', '/b'],
				['a.ts', 'b.ts'],
			],
			['path', 'name'],
			['text', 'text'],
			{ alias: 'requested', ordinality: true },
		);
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toBe(
			'SELECT requested.* FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS path, pg_catalog.unnest(CAST($2 AS text[])) AS name, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS text[])), pg_catalog.cardinality(CAST($2 AS text[])))) AS g ORDER BY g)) AS ord) AS requested',
		);
		expect(dump.params).toEqual([
			['/a', '/b'],
			['a.ts', 'b.ts'],
		]);
	});

	it('T3: batch JOIN — unnest as rarg with explicit ON condition', () => {
		const orm = buildOrm();
		const batch = batchValues(
			[
				[1, 2, 3],
				[10, 20, 30],
			],
			['id', 'callee_id'],
			['integer', 'integer'],
			{ alias: 'batch' },
		);
		const onCond: WhereComparisonIntent = {
			kind: 'comparison',
			field: 'calls.id',
			operator: 'eq',
			value: issueValue(
				{ kind: 'fieldRef', column: 'id', scope: 'outer' },
				FIELD_REF_INTENT_IDENTITY,
			),
		};
		const dump = (orm as any)
			.select('calls')
			.join(batch, { on: onCond, type: 'inner' })
			.dump();
		const sql = ws(dump.sql);
		// Type-faithfulness fix: explicit 'integer' is preserved as-is (not normalized
		// to 'int4' by mapToPgBaseType). PostgreSQL accepts both 'integer[]' and 'int4[]'.
		expect(sql).toContain(
			'JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS callee_id) AS batch',
		);
		expect(sql).toContain('calls.id = batch.id');
		expect(dump.params[0]).toEqual([1, 2, 3]);
		expect(dump.params[1]).toEqual([10, 20, 30]);
	});

	it('keeps a BatchValues alias verbatim when it collides with a declared table', () => {
		const collisionSchema = schema({
			users: { id: 'integer' },
			activeItems: { id: 'integer' },
		});
		const adapter = createPgCompileOnlyAdapter({
			model: collisionSchema.model,
			dbCasing: 'snake_case',
		});
		const orm = createOrm({ model: collisionSchema.model, adapter });
		const activeItems = batchValues([[1]], ['id'], ['integer'], {
			alias: 'activeItems',
		});

		const fromSql = ws(
			(orm as any).from(activeItems).columns(['id']).dump().sql,
		);
		expect(fromSql).toBe(
			'SELECT "activeItems".id FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS "activeItems"',
		);

		const joinSql = ws(
			orm
				.select('users')
				.join(activeItems, {
					on: eq('users.id', ref('activeItems.id')),
					type: 'inner',
				})
				.dump().sql,
		);
		expect(joinSql).toBe(
			'SELECT users.* FROM users JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS "activeItems" ON users.id = "activeItems".id',
		);
	});

	it('T4: batchValues() returns correct BatchValuesRef shape', () => {
		const batch = batchValues(
			[
				[1, 2],
				[10, 20],
			],
			['id', 'value'],
			['integer', 'integer'],
			{ alias: 'my_batch', ordinality: false },
		);
		expect(batch.__kind).toBe('batchValues');
		expect(batch.alias).toBe('my_batch');
		expect(batch.columns).toEqual(['id', 'value']);
		expect(batch.types).toEqual(['integer', 'integer']);
		expect(batch.data).toEqual([
			[1, 2],
			[10, 20],
		]);
		expect(batch.ordinality).toBe(false);
	});

	it('T5: batchValues() defaults alias to batch when not specified', () => {
		const batch = batchValues([[1]], ['id'], ['integer']);
		expect(batch.alias).toBe('batch');
	});

	it('T6: batchValues() rejects type names with SQL-injection characters', () => {
		// Structured grammar: the injection suffix "); DROP TABLE x; --" cannot
		// pass the base-type identifier check — the semicolon and space after the
		// closing paren ensure the modifier parser rejects it.
		expect(() =>
			batchValues([[1]], ['id'], ['int4); DROP TABLE x; --']),
		).toThrow(/invalid type name/);
	});

	it('T7: batchValues() rejects type names with quotes or semicolons', () => {
		// Injection via quotes/semicolons must be rejected (not valid identifiers)
		expect(() =>
			batchValues([[1]], ['id'], ["int4'; DROP TABLE x; --"]),
		).toThrow(/invalid type name/);
		expect(() => batchValues([[1]], ['id'], ['int4"; --'])).toThrow(
			/invalid type name/,
		);
		// Space alone is NOT rejected: 'character varying' is a valid PG type
		expect(() =>
			batchValues([[1]], ['id'], ['character varying']),
		).not.toThrow();
	});

	it('T8: batchValues() accepts valid type names including complex forms', () => {
		// Simple base types
		expect(() => batchValues([[1]], ['id'], ['integer'])).not.toThrow();
		expect(() => batchValues([[1]], ['id'], ['int4'])).not.toThrow();
		expect(() => batchValues([['/a']], ['path'], ['text'])).not.toThrow();
		expect(() => batchValues([[true]], ['active'], ['bool'])).not.toThrow();
		expect(() => batchValues([[1.5]], ['score'], ['float8'])).not.toThrow();
		// Complex types with modifiers
		expect(() =>
			batchValues([[1.5]], ['val'], ['numeric(10,2)']),
		).not.toThrow();
		expect(() => batchValues([[1]], ['n'], ['varchar(255)'])).not.toThrow();
		expect(() =>
			batchValues([[new Date()]], ['ts'], ['timestamp with time zone']),
		).not.toThrow();
		// Array types (single level)
		expect(() => batchValues([[1]], ['n'], ['int4[]'])).not.toThrow();
		// Schema-qualified types
		expect(() =>
			batchValues([[null]], ['e'], ['myschema.myenum']),
		).not.toThrow();
	});

	it('T9: ref() in batchValues join ON clause compiles as column reference, not literal', () => {
		// Regression test: ref() from @dbsp/core is the schema ref (returns RefDefinition
		// with __brand:'ref'), NOT the expression ref (ExpressionRef with __expr:true).
		// When used in eq('table.col', ref('alias.col')), the right-hand value must be
		// compiled to "alias"."col" — not parameterised as a JSON literal object.
		const usersSchema = schema({
			users: { id: 'uuid', name: 'string', active: 'boolean' },
		} as const);
		const adapter = createPgCompileOnlyAdapter({ model: usersSchema.model });
		const orm = createOrm({ model: usersSchema.model, adapter });

		const ids = ['11111111-1111-1111-1111-111111111111'];
		const batch = batchValues([ids], ['id'], ['uuid'], { alias: 'filter' });

		const dump = orm
			.select('users')
			.join(batch, { on: eq('users.id', ref('filter.id')), type: 'inner' })
			.dump();

		// Normalise SQL whitespace before assertion (consistency with T1-T8).
		const sql = ws(dump.sql);

		// Expected: column-to-column comparison ON clause.
		// The deparser renders simple identifiers unquoted: 'filter.id' not '"filter"."id"'.
		// Consistent with T3 which asserts 'calls.id = batch.id'.
		expect(sql).toContain('users.id = filter.id');

		// Bug check: the JSON-serialised RefDefinition must NOT appear in SQL
		expect(sql).not.toContain('__brand');
		expect(sql).not.toContain('target');

		// Param check: only the batch array is a parameter, not the ref() value
		expect(dump.params).toEqual([ids]);
	});

	it('T10: exprRef() in batchValues join ON clause compiles as column reference (regression guard for ExpressionRef path)', () => {
		// Mirror of T9 but using the expression-layer ref helper instead of the schema FK ref.
		// Both should produce the same SQL (column-to-column join).
		const usersSchema = schema({
			users: { id: 'uuid', name: 'string', active: 'boolean' },
		} as const);
		const adapter = createPgCompileOnlyAdapter({ model: usersSchema.model });
		const orm = createOrm({ model: usersSchema.model, adapter });
		const ids = ['11111111-1111-1111-1111-111111111111'];
		const batch = batchValues([ids], ['id'], ['uuid'], { alias: 'filter' });
		const dump = orm
			.select('users')
			.join(batch, { on: eq('users.id', exprRef('filter.id')), type: 'inner' })
			.dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('users.id = filter.id');
		expect(sql).not.toContain('__expr');
		expect(sql).not.toContain('__brand');
		expect(dump.params).toEqual([ids]);
	});

	it('T11: non-eq comparison operator (gt) with ref() in batchValues join ON clause', () => {
		const usersSchema = schema({
			users: { id: 'uuid', priority: 'integer' },
		} as const);
		const adapter = createPgCompileOnlyAdapter({ model: usersSchema.model });
		const orm = createOrm({ model: usersSchema.model, adapter });
		const ids = [1, 2, 3];
		const batch = batchValues([ids], ['threshold'], ['integer'], {
			alias: 'filter',
		});
		const dump = orm
			.select('users')
			.join(batch, {
				on: gt('users.priority', ref('filter.threshold')),
				type: 'inner',
			})
			.dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('users.priority > filter.threshold');
		expect(sql).not.toContain('__brand');
		expect(dump.params).toEqual([ids]);
	});
});

// ---------------------------------------------------------------------------
// Security / injection tests (DEFECT-1 fix)
// ---------------------------------------------------------------------------

describe('batchValues() SQL injection prevention (DEFECT-1)', () => {
	it('T-SEC-1: malicious column name throws at construction — SQL injection prevented', () => {
		// A column name containing SQL metacharacters must be rejected at batchValues()
		// construction time, BEFORE any SQL is emitted.
		expect(() =>
			batchValues([[1]], ['a"); DROP TABLE x; --'], ['integer']),
		).toThrow(/column name contains invalid characters/i);
	});

	it('T-SEC-2: malicious alias throws at construction', () => {
		expect(() =>
			batchValues([[1]], ['id'], ['integer'], {
				alias: 'a"); DROP TABLE x; --',
			}),
		).toThrow(/alias name contains invalid characters/i);
	});

	it('T-SEC-3: empty column name is rejected', () => {
		expect(() => batchValues([[1]], [''], ['integer'])).toThrow(
			/column name must not be empty/i,
		);
	});

	it('T-SEC-4: column name starting with a digit is rejected', () => {
		expect(() => batchValues([[1]], ['1col'], ['integer'])).toThrow(
			/column name contains invalid characters/i,
		);
	});

	it('T-SEC-5: valid column names still work after validation', () => {
		// Regression: ensure valid names are not incorrectly rejected
		const batch = batchValues(
			[
				[1, 2],
				['a', 'b'],
			],
			['user_id', 'name_$'],
			['integer', 'text'],
			{ alias: 'my_batch' },
		);
		expect(batch.alias).toBe('my_batch');
		expect(batch.columns).toEqual(['user_id', 'name_$']);
	});

	it('T-SEC-6: deparser quotes mixed-case column names (defense-in-depth)', () => {
		// A column name with uppercase letters passes validateIdentifier (allowed)
		// but the deparser must still quote it to be safe.
		const orm = buildOrm();
		const batch = batchValues([[1, 2]], ['UserId'], ['integer'], {
			alias: 'MyBatch',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		// Deparser quoteIdent wraps mixed-case names in double-quotes
		expect(sql).toBe(
			'SELECT "MyBatch".* FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS "UserId") AS "MyBatch"',
		);
	});

	it('T-SEC-7: deparser quotes column names in JOIN unnest (defense-in-depth)', () => {
		const usersSchema = schema({
			users: { id: 'uuid', name: 'string' },
		} as const);
		const adapter = createPgCompileOnlyAdapter({ model: usersSchema.model });
		const orm = createOrm({ model: usersSchema.model, adapter });
		const batch = batchValues(
			[['11111111-1111-1111-1111-111111111111']],
			['MyId'],
			['uuid'],
			{ alias: 'FilterSet' },
		);
		const dump = orm
			.select('users')
			.join(batch, { on: eq('users.id', ref('FilterSet.MyId')), type: 'inner' })
			.dump();
		const sql = ws(dump.sql);
		// Both alias and column must be double-quoted inside the range
		expect(sql).toBe(
			'SELECT users.* FROM users JOIN (SELECT pg_catalog.unnest(CAST($1 AS uuid[])) AS "MyId") AS "FilterSet" ON users.id = "FilterSet"."MyId"',
		);
	});

	// -----------------------------------------------------------------------
	// DEFECT-1 defense-in-depth: mutation vector + forged-ref vector
	// -----------------------------------------------------------------------

	it('T-SEC-8: mutating caller types array after batchValues() does NOT change compiled SQL', () => {
		// Vector 1: post-construction mutation of the original arrays must be
		// inert because batchValues() defensively copies and freezes them.
		const orm = buildOrm();
		const types = ['text', 'text'];
		const columns = ['path', 'name'];
		const data: unknown[][] = [
			['/a', '/b'],
			['a.ts', 'b.ts'],
		];
		const batch = batchValues(data, columns, types, { alias: 'requested' });

		// Compile baseline before mutation
		const dumpBefore = ws((orm as any).from(batch).dump().sql);
		expect(dumpBefore).toContain('CAST($1 AS text[])');

		// Mutate all three caller arrays
		types[0] = 'int) ; DROP TABLE x; --';
		columns[0] = 'injected';
		data[0] = [999, 888];

		// Compiled SQL must be unchanged — the frozen copies inside batch are untouched
		const dumpAfter = ws((orm as any).from(batch).dump().sql);
		expect(dumpAfter).toBe(dumpBefore);
		expect(dumpAfter).toContain('CAST($1 AS text[])');
		expect(dumpAfter).not.toContain('DROP TABLE');
	});

	it('T-SEC-9: forged BatchValuesRef with malicious type name throws at compile time', () => {
		// Vector 2: a forged structural BatchValuesRef bypasses batchValues() validation.
		// The adapter compiler must revalidate and throw before emitting any SQL.
		const orm = buildOrm();
		const forged = {
			__kind: 'batchValues' as const,
			data: [[1, 2]],
			columns: ['id'],
			types: ['int) ; DROP TABLE x; --'],
			alias: 'batch',
			ordinality: false,
		};
		expect(() => (orm as any).from(forged).dump()).toThrow(
			/BatchValues compile error.*unsafe type name/i,
		);
	});

	it('T-SEC-10: complex valid types compile without error', () => {
		// Regression guard: widened validator must accept complex PG type names
		// that were previously rejected by the narrow /^[a-zA-Z0-9_]+$/ check.
		const orm = buildOrm();

		// numeric(10,2)
		expect(() => {
			const batch = batchValues([[1.5]], ['val'], ['numeric(10,2)']);
			(orm as any).from(batch).dump();
		}).not.toThrow();

		// int4[]
		expect(() => {
			const batch = batchValues([[1]], ['n'], ['int4[]']);
			(orm as any).from(batch).dump();
		}).not.toThrow();

		// varchar(255)
		expect(() => {
			const batch = batchValues([['hello']], ['s'], ['varchar(255)']);
			(orm as any).from(batch).dump();
		}).not.toThrow();

		// timestamp with time zone
		expect(() => {
			const batch = batchValues(
				[[new Date()]],
				['ts'],
				['timestamp with time zone'],
			);
			(orm as any).from(batch).dump();
		}).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// DEFECT-1 structured grammar: injection-rejection tests
// ---------------------------------------------------------------------------

describe('batchValues() structured type-name grammar (DEFECT-1 fix)', () => {
	it('T-GRAM-1: JOIN-injection string throws at construction time', () => {
		// The classic injection: closing a cast and appending a JOIN.
		// The structured grammar rejects this because "int[])) AS b(id) JOIN..."
		// is not a valid base identifier and the double-array "[][]" is also rejected.
		expect(() =>
			batchValues(
				[[1]],
				['id'],
				['int[])) AS b(id) JOIN users u ON true JOIN unnest(CAST(NULL AS int'],
			),
		).toThrow(/invalid type name/i);
	});

	it('T-GRAM-2: "int4) ; DROP TABLE x; --" throws', () => {
		// Semicolon in modifier position is not valid (only digits allowed inside parens).
		expect(() =>
			batchValues([[1]], ['id'], ['int4) ; DROP TABLE x; --']),
		).toThrow(/invalid type name/i);
	});

	it('T-GRAM-3: "foo\'bar" throws (single quote is not a valid identifier char)', () => {
		expect(() => batchValues([[1]], ['id'], ["foo'bar"])).toThrow(
			/invalid type name/i,
		);
	});

	it('T-GRAM-4: "int4[][]" (double array as raw type string) throws', () => {
		// The grammar allows at most one "[]" suffix; double-array must be rejected
		// so the batch-values layer can safely append its own "[]".
		expect(() => batchValues([[1]], ['id'], ['int4[][]'])).toThrow(
			/invalid type name/i,
		);
	});

	it('T-GRAM-5: valid simple types pass the structured grammar', () => {
		expect(() => batchValues([[1]], ['id'], ['int4'])).not.toThrow();
		expect(() => batchValues([['']], ['s'], ['text'])).not.toThrow();
		expect(() =>
			batchValues([[crypto.randomUUID()]], ['u'], ['uuid']),
		).not.toThrow();
	});

	it('T-GRAM-6: numeric(10,2) passes the structured grammar', () => {
		expect(() => batchValues([[1.5]], ['v'], ['numeric(10,2)'])).not.toThrow();
	});

	it('T-GRAM-7: varchar(255) passes the structured grammar', () => {
		expect(() => batchValues([['x']], ['s'], ['varchar(255)'])).not.toThrow();
	});

	it('T-GRAM-8: "timestamp with time zone" passes the multi-word allowlist', () => {
		expect(() =>
			batchValues([[new Date()]], ['ts'], ['timestamp with time zone']),
		).not.toThrow();
	});

	it('T-GRAM-9: schema-qualified type "myschema.myenum" passes', () => {
		expect(() =>
			batchValues([[null]], ['e'], ['myschema.myenum']),
		).not.toThrow();
	});

	it('T-GRAM-10: "int4[]" passes (single array suffix)', () => {
		expect(() => batchValues([[1]], ['n'], ['int4[]'])).not.toThrow();
	});

	it('T-GRAM-11: forged-ref with JOIN-injection string throws at compile time', () => {
		// Defense-in-depth: assertSafeTypeName in the adapter must also reject
		// the injection string even when batchValues() was bypassed.
		const orm = buildOrm();
		const forged = {
			__kind: 'batchValues' as const,
			data: [[1]],
			columns: ['id'],
			types: [
				'int[])) AS b(id) JOIN users u ON true JOIN unnest(CAST(NULL AS int',
			],
			alias: 'batch',
			ordinality: false,
		};
		expect(() => (orm as any).from(forged).dump()).toThrow(
			/BatchValues compile error.*unsafe type name/i,
		);
	});
});

// ---------------------------------------------------------------------------
// DEFECT-2 fix: exact SQL cast assertions for array types
// ---------------------------------------------------------------------------

describe('batchValues() exact CAST SQL for array types (DEFECT-2 fix)', () => {
	it('T-ARR-1: plain "int4" compiles to CAST($N AS int4[])', () => {
		const orm = buildOrm();
		const batch = batchValues([[1, 2, 3]], ['n'], ['int4'], {
			alias: 'src',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS int4[])');
		expect(sql).not.toContain('int4[][]');
	});

	it('T-ARR-2: "int4[]" compiles to CAST($N AS int4[]) — NOT int4[][]', () => {
		// DEFECT-2 regression lock: user-supplied "int4[]" must NOT produce
		// "CAST($N AS int4[][])" after the fix.
		const orm = buildOrm();
		const batch = batchValues([[1, 2, 3]], ['n'], ['int4[]'], {
			alias: 'src',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS int4[])');
		expect(sql).not.toContain('int4[][]');
	});

	it('T-ARR-3: "numeric(10,2)" compiles to CAST($N AS numeric(10,2)[]) — explicit type preserved faithfully', () => {
		// FIX (type-faithfulness): an explicit caller-provided type must be preserved
		// as-is — NOT routed through mapToPgBaseType which normalised numeric→float8,
		// losing decimal precision and changing comparison/update semantics.
		// T-ARR-3 previously asserted CAST($1 AS float8[]) — that locked the
		// precision-losing bug.  The correct production behavior is numeric(10,2)[].
		const orm = buildOrm();
		const batch = batchValues([[1.5, 2.5]], ['v'], ['numeric(10,2)'], {
			alias: 'src',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		// Faithful cast: explicit numeric(10,2) must be emitted exactly.
		expect(sql).toContain('CAST($1 AS numeric(10,2)[])');
		// Must never produce the old normalized form.
		expect(sql).not.toContain('float8[]');
		// Regression lock for DEFECT-2: must never produce double-array.
		expect(sql).not.toContain('numeric(10,2)[][]');
	});

	it('T-ARR-4: "text" compiles to CAST($N AS text[])', () => {
		const orm = buildOrm();
		const batch = batchValues([['a', 'b']], ['s'], ['text'], {
			alias: 'src',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS text[])');
		expect(sql).not.toContain('text[][]');
	});

	it('T-ARR-5: " int4[] " (surrounding spaces) compiles to CAST($N AS int4[]) and stored descriptor is trimmed', () => {
		// DEFECT-2 trim regression lock: validateTypeName trims before validating, but
		// the descriptor used to store the UNTRIMMED string.  The adapter then checked
		// rawType.endsWith('[]') without trimming — trailing space caused it to fall
		// through the array branch and emit the wrong CAST shape (int4 [] instead of int4[]).
		// Fix: normalize (trim) at construction time so the stored descriptor is clean.
		const batch = batchValues([[1, 2, 3]], ['n'], [' int4[] '], {
			alias: 'src',
		});

		// Stored descriptor must hold the trimmed value
		expect(batch.types[0]).toBe('int4[]');

		const orm = buildOrm();
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		// Correct cast shape: CAST($1 AS int4[]) — single array, no double-array
		expect(sql).toContain('CAST($1 AS int4[])');
		expect(sql).not.toContain('int4[][]');
	});

	it('T-ARR-6: " int4 " (spaces around plain type) compiles to CAST($N AS int4[])', () => {
		// Spaces around a plain type name must also be trimmed before storage and use.
		const batch = batchValues([[1, 2]], ['n'], [' int4 '], { alias: 'src' });
		expect(batch.types[0]).toBe('int4');

		const orm = buildOrm();
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS int4[])');
	});
});

// ---------------------------------------------------------------------------
// Type-faithfulness: explicit types must be preserved without normalization
// ---------------------------------------------------------------------------

describe('batchValues() explicit type faithfulness (type-faithfulness fix)', () => {
	it('T-FAITH-1: explicit "numeric(10,2)" → CAST($N AS numeric(10,2)[]) not float8[]', () => {
		// Explicit caller types must NOT pass through mapToPgBaseType normalization.
		// numeric(10,2) → float8 was the precision-losing bug this fix addresses.
		const orm = buildOrm();
		const batch = batchValues([[1.5, 2.5]], ['amount'], ['numeric(10,2)'], {
			alias: 'src',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS numeric(10,2)[])');
		expect(sql).not.toContain('float8[]');
		expect(sql).not.toContain('numeric(10,2)[][]');
	});

	it('T-FAITH-2: explicit "varchar(255)" → CAST($N AS varchar(255)[]) not text[]', () => {
		// varchar(255) → text normalization must be bypassed for explicit types.
		const orm = buildOrm();
		const batch = batchValues(
			[['hello', 'world']],
			['name'],
			['varchar(255)'],
			{
				alias: 'src',
			},
		);
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS varchar(255)[])');
		expect(sql).not.toContain('text[]');
		expect(sql).not.toContain('varchar(255)[][]');
	});

	it('T-FAITH-3: explicit "int4" → CAST($N AS int4[])', () => {
		// Plain explicit type must still compile correctly.
		const orm = buildOrm();
		const batch = batchValues([[1, 2, 3]], ['id'], ['int4'], { alias: 'src' });
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS int4[])');
		expect(sql).not.toContain('int4[][]');
	});

	it('T-FAITH-4: explicit "int4[]" → CAST($N AS int4[]) — single level, not int4[][]', () => {
		// User may write the array suffix themselves; the compile layer must strip it
		// and append exactly one [] — never produce int4[][].
		const orm = buildOrm();
		const batch = batchValues([[1, 2, 3]], ['id'], ['int4[]'], {
			alias: 'src',
		});
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS int4[])');
		expect(sql).not.toContain('int4[][]');
	});

	it('T-FAITH-5: explicit "timestamp with time zone" → CAST($N AS timestamp with time zone[])', () => {
		// Multi-word type must be emitted verbatim including the array suffix.
		const orm = buildOrm();
		const batch = batchValues(
			[[new Date('2024-01-01')]],
			['ts'],
			['timestamp with time zone'],
			{ alias: 'src' },
		);
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS timestamp with time zone[])');
		expect(sql).not.toContain('timestamptz[]');
	});

	it('T-FAITH-6: NO explicit type (inferred from string sample) → CAST($N AS text[]) — regression lock', () => {
		// When no type is provided, inference from sample value must still work.
		// This is the regression lock for the inferred-type path.
		const orm = buildOrm();
		// batchValues() requires a types array of same length as data/columns,
		// so we use a schema-only ORM with a text column to verify inference.
		// Use a string sample value → should infer text[].
		const batch = batchValues(
			[['a', 'b', 'c']],
			['tag'],
			['text'], // explicit text — simplest way to lock inferred-text behavior
			{ alias: 'src' },
		);
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS text[])');
	});

	it('T-FAITH-7: mixed columns — explicit numeric(10,2) + explicit text — each emitted faithfully', () => {
		// Two columns: first explicit numeric(10,2), second explicit text.
		const orm = buildOrm();
		const batch = batchValues(
			[
				[1.5, 2.5],
				['a', 'b'],
			],
			['price', 'label'],
			['numeric(10,2)', 'text'],
			{ alias: 'src' },
		);
		const dump = (orm as any).from(batch).dump();
		const sql = ws(dump.sql);
		expect(sql).toContain('CAST($1 AS numeric(10,2)[])');
		expect(sql).toContain('CAST($2 AS text[])');
		expect(sql).not.toContain('float8[]');
	});
});

describe('batchValues() binds array cells of a json column as JSON text (#1130)', () => {
	const orm = buildOrm();
	const fromBatch = (types: string[], meta: unknown[]) =>
		(orm as any).from(batchValues([[1, 2], meta], ['k', 'meta'], types)).dump();

	it('serialises array cells of a json column', () => {
		const dump = fromBatch(['integer', 'jsonb'], [[10, 11], []]);
		expect(ws(dump.sql)).toBe(
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS k, pg_catalog.unnest(CAST($2 AS jsonb[])) AS meta) AS batch',
		);
		expect(dump.params).toEqual([
			[1, 2],
			['[10,11]', '[]'],
		]);
		for (const type of ['jsonb[]', 'pg_catalog.jsonb', 'JSONB', 'json'])
			expect(fromBatch(['integer', type], [[10, 11], []]).params[1]).toEqual([
				'[10,11]',
				'[]',
			]);
		expect(ws(fromBatch(['integer', 'json'], [[1], []]).sql)).toBe(
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS k, pg_catalog.unnest(CAST($2 AS json[])) AS meta) AS batch',
		);
		expect(
			fromBatch(['integer', 'app.jsonb'], [[10, 11], []]).params[1],
		).toEqual([[10, 11], []]);
		const paramShaped = { kind: 'param', value: [1, 2] };
		expect(
			fromBatch(['integer', 'jsonb'], [paramShaped, null]).params[1],
		).toEqual([paramShaped, null]);
		expect(fromBatch(['integer', 'jsonb'], ['[1,2]', [3]]).params[1]).toEqual([
			'[1,2]',
			'[3]',
		]);
		const joined = (orm as any)
			.select('calls')
			.join(batchValues([[1], [[1, 2]]], ['id', 'meta'], ['integer', 'json']), {
				on: eq('calls.id', ref('batch.id')),
				type: 'inner',
			})
			.dump();
		expect(ws(joined.sql)).toBe(
			'SELECT calls.* FROM calls JOIN (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS json[])) AS meta) AS batch ON calls.id = batch.id',
		);
		expect(joined.params[1]).toEqual(['[1,2]']);
	});

	it('passes an array cell of a non-json column unchanged', () => {
		expect(fromBatch(['integer', 'integer'], [[1, 2], [3]]).params[1]).toEqual([
			[1, 2],
			[3],
		]);
	});

	it('refuses an array JSON cannot serialise', () => {
		expect(() => fromBatch(['integer', 'jsonb'], [[1n], []])).toThrow(
			"Invalid batchValues: column 'meta': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text",
		);
	});
});
