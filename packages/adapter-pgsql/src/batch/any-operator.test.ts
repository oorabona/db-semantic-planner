/**
 * ANY() operator tests — BATCH-001 Block 1
 *
 * Scenarios:
 *   SC-08 — ANY compiles to PostgreSQL ANY($N::int[]) for integer arrays
 *   SC-09 — ANY with text array
 *   SC-10 — ANY with empty array (PostgreSQL handles correctly — returns no rows)
 *   SC-11 — NQL ANY syntax: WHERE id = ANY(:ids)
 */

import { any, plan, schema } from '@dbsp/core';
import { selectIncludeStrategy } from '@dbsp/core/internal';
import { compile } from '@dbsp/nql';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Test schema
// ---------------------------------------------------------------------------
const testSchema = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
});

// ---------------------------------------------------------------------------
// Helper: compile a QueryIntent (with where) → { sql, params }
// ---------------------------------------------------------------------------
function intentToSQL(
	table: string,
	whereIntent: ReturnType<typeof any>,
): { sql: string; params: readonly unknown[] } {
	const queryIntent = {
		type: 'select' as const,
		from: table,
		select: { type: 'all' as const },
		where: whereIntent,
	};
	const planReport = plan(queryIntent, testSchema.model, {
		adapter: { resolveIncludeStrategy: selectIncludeStrategy },
	});
	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model: testSchema.model });
	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

// ---------------------------------------------------------------------------
// Helper: NQL → { sql, params } via full pipeline with named params
// ---------------------------------------------------------------------------
function nqlToSQLWithParams(
	nql: string,
	params?: Record<string, unknown>,
): { sql: string; params: readonly unknown[] } {
	const compiled = compile(
		nql,
		testSchema.model,
		undefined,
		params ? { params } : undefined,
	);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}
	const planReport = plan(compiled.ast.query, testSchema.model, {
		adapter: { resolveIncludeStrategy: selectIncludeStrategy },
	});
	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model: testSchema.model });
	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
describe('ANY() operator — BATCH-001 Block 1', () => {
	describe('SC-08: integer array', () => {
		it('binds integers with the type inferred from the column', () => {
			const result = intentToSQL('symbols', any('id', [1, 2, 3]));

			expect(result.sql).toBe(
				'select symbols.* from symbols where symbols.id = any ($1)',
			);
			expect(result.params[0]).toEqual([1, 2, 3]);
		});
	});

	describe('SC-09: text array', () => {
		it('binds strings with the type inferred from the column', () => {
			const result = intentToSQL('symbols', any('name', ['alice', 'bob']));

			expect(result.sql).toBe(
				'select symbols.* from symbols where symbols.name = any ($1)',
			);
			expect(result.params[0]).toEqual(['alice', 'bob']);
		});
	});

	describe('SC-10: empty array', () => {
		it('leaves the empty array type to PostgreSQL too', () => {
			const result = intentToSQL('symbols', any('name', []));

			expect(result.sql).toBe(
				'select symbols.* from symbols where symbols.name = any ($1)',
			);
			expect(result.params[0]).toEqual([]);
		});
	});

	describe('SC-11: NQL ANY syntax', () => {
		it('binds the NQL array with the type inferred from the column', () => {
			const result = nqlToSQLWithParams('symbols | where id = ANY(:ids)', {
				ids: [1, 2, 3],
			});

			expect(result.sql).toBe(
				'select symbols.* from symbols where symbols.id = any ($1)',
			);
			expect(result.params[0]).toEqual([1, 2, 3]);
		});
	});
});

describe('FEAT-134 NQL scalar params through PostgreSQL adapter', () => {
	it('compiles scalar :param comparison values to SQL params', () => {
		const result = nqlToSQLWithParams('symbols | where id = :id', { id: 7 });

		expect(result.sql).toMatch(/symbols\.id\s*=\s*\$1/i);
		expect(result.params).toEqual([7]);
	});

	it('emits independent $N placeholders when the same :param is referenced twice', () => {
		const result = nqlToSQLWithParams('symbols | where id = :id or id = :id', {
			id: 7,
		});

		expect(result.sql).toMatch(/\$1/);
		expect(result.sql).toMatch(/\$2/);
		expect(result.params).toEqual([7, 7]);
	});
});
