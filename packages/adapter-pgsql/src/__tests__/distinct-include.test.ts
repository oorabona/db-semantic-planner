/** DISTINCT relational joins use .join(); include data cannot be silently dropped (#908). */

import { createOrm, ref, schema } from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Test schema: symbol_parents → symbols (symbols has a vector column)
// ---------------------------------------------------------------------------
const testSchema = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		embedding: { type: 'vector(1024)' as any },
	},
	symbol_parents: {
		id: { type: 'integer', primaryKey: true },
		symbol_id: ref('symbols', { as: 'symbol', inverse: 'parents' }),
	},
});

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DISTINCT-VECTOR: DISTINCT with join include does not leak vector columns', () => {
	it('.distinct().join("symbol") does NOT add symbol.* to SELECT', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('symbol_parents')
			.distinct()
			.join('symbol')
			.dump();

		const sql = normalizeSQL(dump.sql);

		// Must contain DISTINCT keyword
		expect(sql, 'Should contain DISTINCT').toContain('distinct');

		// Must contain JOIN (needed for filtering)
		expect(sql, 'Should contain JOIN').toMatch(/\bjoin\b/i);

		// Must NOT select symbol columns (especially not the vector column)
		// Without fix: "SELECT DISTINCT ..., symbol.id AS "symbol.id", symbol.name AS "symbol.name", symbol.embedding AS "symbol.embedding""
		expect(
			sql,
			'Should NOT include symbol.id in SELECT DISTINCT',
		).not.toContain('"symbol.id"');
		expect(
			sql,
			'Should NOT include symbol.embedding in SELECT DISTINCT',
		).not.toContain('symbol.embedding');
	});

	it('.distinct().join("symbol").columns(["id", "symbol_id"]) selects only explicit columns', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('symbol_parents')
			.distinct()
			.columns(['id', 'symbol_id'])
			.join('symbol')
			.dump();

		const sql = normalizeSQL(dump.sql);

		// Must contain DISTINCT keyword
		expect(sql, 'Should contain DISTINCT').toContain('distinct');

		// Must contain JOIN (needed for filtering)
		expect(sql, 'Should contain JOIN').toMatch(/\bjoin\b/i);

		// Must select id and symbol_id from the root table
		expect(sql, 'Should select id').toContain('symbol_parents.id');
		expect(sql, 'Should select symbol_id').toContain('symbol_id');

		// Must NOT select symbol.embedding (the vector column that breaks DISTINCT)
		expect(
			sql,
			'Should NOT include vector column in SELECT DISTINCT',
		).not.toContain('embedding');
	});

	it('regression guard: without .distinct(), join include still adds symbol.* to SELECT', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('symbol_parents')
			.include('symbol', { join: 'inner' })
			.dump();

		const sql = normalizeSQL(dump.sql);

		// Without DISTINCT, join columns should be included (current behavior)
		expect(sql, 'Should NOT contain DISTINCT').not.toContain('distinct');

		// Must still contain JOIN
		expect(sql, 'Should contain JOIN').toMatch(/\bjoin\b/i);

		// Symbol columns should appear in SELECT (normal include behavior)
		expect(sql, 'Should include symbol.id in non-DISTINCT SELECT').toContain(
			'"symbol.id"',
		);
	});

	it('regression guard: .distinct() without join include keeps DISTINCT behavior', () => {
		const orm = buildOrm();
		const dump = orm.select('symbol_parents').distinct().columns(['id']).dump();

		const sql = normalizeSQL(dump.sql);

		// Must contain DISTINCT
		expect(sql, 'Should contain DISTINCT').toContain('distinct');

		// Must NOT contain JOIN (no include)
		expect(sql, 'Should NOT contain JOIN').not.toMatch(/\bjoin\b/i);
	});
});

describe('DISTINCT compares the related rows of a JSON include (#2117)', () => {
	const read = () =>
		buildOrm().select('symbols').columns(['name']).include('parents');
	const list =
		"COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'symbol_id', __t__.symbol_id) ORDER BY __t__.id ASC NULLS LAST) FROM symbol_parents AS __t__ WHERE __t__.symbol_id = symbols.id), '[]'::json)";

	it('reads them as jsonb, which has an equality', () => {
		expect(read().distinct().dump().sql).toBe(
			`SELECT DISTINCT symbols.name, CAST(${list} AS pg_catalog.jsonb) AS parents_json FROM symbols`,
		);
	});

	it.each([
		['without DISTINCT', () => read(), 'SELECT symbols.name'],
		[
			'under DISTINCT ON, which compares its own columns only',
			() => read().distinctOn('name'),
			'SELECT DISTINCT ON (name) symbols.name',
		],
	])('leaves them as they are %s', (_case, build, select) => {
		expect(build().dump().sql).toBe(
			`${select}, ${list} AS parents_json FROM symbols`,
		);
	});

	it('reads the lists of an NQL binding as jsonb, whatever type the column has', () => {
		const { model } = schema({
			employees: { id: { type: 'integer', primaryKey: true } },
			reviews: {
				id: { type: 'integer', primaryKey: true },
				employeeId: ref('employees', { inverse: 'reviews' }),
				stored: { type: 'json', dbType: 'json' },
				binary: { type: 'json', dbType: 'jsonb' },
			},
		});
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model }),
		});
		const { sql } = orm.nql`employees | select id | bind e
e | select distinct reviews.stored as stored, reviews.binary as binary`.dump();
		expect(sql).toBe(
			'WITH e AS (SELECT employees.id FROM employees) SELECT DISTINCT CAST((SELECT COALESCE(json_agg(rc_0.stored ORDER BY CAST(rc_0.stored AS text) NULLS LAST), \'[]\'::json) FROM reviews AS rc_0 WHERE rc_0."employeeId" = e.id) AS pg_catalog.jsonb) AS stored, CAST((SELECT COALESCE(json_agg(rc_1."binary" ORDER BY CAST(rc_1."binary" AS text) NULLS LAST), \'[]\'::json) FROM reviews AS rc_1 WHERE rc_1."employeeId" = e.id) AS pg_catalog.jsonb) AS "binary" FROM e',
		);
	});
});
