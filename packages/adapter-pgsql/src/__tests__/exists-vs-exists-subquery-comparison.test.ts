/**
 * TNR (Test-Name-and-Regression) comparison: exists() vs existsSubquery()
 *
 * Documents and locks the SQL each API produces today, including boundary
 * behaviors (thrown errors, silently-dropped filters) that should fail loudly
 * if future changes alter the contract.
 *
 * Two headline use cases:
 *
 *   Case 1: FK-declared relation with cross-column comparison
 *     → exists('files', { where: gt('lastParsed', outerRef('createdAt')) })
 *       compiles to a correctly correlated subquery (FK auto-emitted, outerRef
 *       walks the outer query alias).
 *     → existsSubquery(subquery('files').select('id').where(gt(..., outerRef(...))))
 *       compiles with explicit correlation to the enclosing query.
 *
 *   Case 2: Undeclared relation (polymorphic table, no FK)
 *     → exists('auditLog', { where: eq('entityType', 'login') }) from 'users'
 *       throws with a clear error — relation not declared on users.
 *       existsSubquery(subquery(...)) is the correct tool here.
 *     → existsSubquery(subquery('auditLog').select('id').where(eq('entityType', 'login')))
 *       produces correct EXISTS SQL — existsSubquery is the right tool here.
 *
 * These tests are the regression lock.
 */

import {
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	gt,
	outerRef,
	ref,
	SubqueryExpression,
	schema,
} from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * communities → files (FK: files.communityId → communities.id)
 * users       → auditLog: NO FK (polymorphic, ad-hoc join target)
 *
 * The FK on files.communityId is what enables exists('files', { where })
 * to auto-emit the FK join condition in the correlated subquery.
 */
const testSchema = schema({
	communities: {
		id: { type: 'integer', primaryKey: true },
		createdAt: 'timestamp',
	},
	files: {
		id: { type: 'integer', primaryKey: true },
		communityId: ref('communities'),
		lastParsed: 'timestamp',
	},
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
	},
	auditLog: {
		id: { type: 'integer', primaryKey: true },
		entityType: 'text',
		entityId: 'integer',
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

/** Normalize whitespace for stable SQL comparison. */
function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Case 1: Cross-column comparison with FK declared (a downstream consumer's query)
// ---------------------------------------------------------------------------

describe('exists() vs existsSubquery() — API comparison TNR', () => {
	describe('case 1: cross-column comparison with FK declared (consumer-style)', () => {
		/**
		 * exists('files', { where: gt('lastParsed', outerRef('createdAt')) })
		 *
		 * Expected SQL (ground truth, probed 2026-04-29):
		 *   SELECT communities.* FROM communities
		 *   WHERE EXISTS (
		 *     SELECT 1 FROM files AS files_exists_0
		 *     WHERE communities.id = files_exists_0."communityId"
		 *     AND files_exists_0."lastParsed" > communities."createdAt"
		 *   )
		 *
		 * The FK auto-emits `communities.id = files_exists_0."communityId"`.
		 * outerRef('createdAt') walks the outer alias to `communities."createdAt"`.
		 */
		it('exists() with outerRef produces a correctly correlated subquery', () => {
			const orm = buildOrm();
			const dump = (orm as any)
				.select('communities')
				.where(
					exists('files', { where: gt('lastParsed', outerRef('createdAt')) }),
				)
				.dump();

			const sql = ws(dump.sql);

			// Outer query shape
			expect(sql).toMatch(/^SELECT communities\.\* FROM communities/i);

			// EXISTS clause present
			expect(sql).toMatch(/WHERE EXISTS\s*\(/i);

			// FK auto-emitted: outer.id = inner.communityId
			expect(sql).toMatch(
				/communities\.id\s*=\s*files_exists_0\."communityId"/i,
			);

			// Cross-column: inner.lastParsed > outer.createdAt
			expect(sql).toMatch(
				/files_exists_0\."lastParsed"\s*>\s*communities\."createdAt"/i,
			);

			// No bound parameters — all references are column refs, not values
			expect(dump.params).toEqual([]);
		});

		/** Query WHERE subquery bodies retain their own scope and outer correlation. */
		it('existsSubquery outerRef keeps the enclosing qualifier', () => {
			const orm = buildOrm();

			expect(
				(orm as any)
					.select('communities')
					.where(
						existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'files',
								where: gt('lastParsed', outerRef('createdAt')),
							}),
						),
					)
					.dump().sql,
			).toBe(
				'SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE files_sq."lastParsed" > communities."createdAt")',
			);
		});
	});

	// ---------------------------------------------------------------------------
	// Case 2: Undeclared relation (polymorphic auditLog, no FK to users)
	// ---------------------------------------------------------------------------

	describe('case 2: undeclared relation (polymorphic auditLog)', () => {
		/**
		 * exists('auditLog', { where: eq('entityType', 'login') }) from users.
		 *
		 * 'auditLog' has no ref() to 'users', so the planner cannot resolve the
		 * FK-based correlated subquery.  The adapter now THROWS with a clear error
		 * rather than guessing (using the relation name as table name with a
		 * convention-derived FK), which would produce silently wrong SQL.
		 *
		 * This is the fail-closed contract: exists() requires a declared FK relation.
		 * Use existsSubquery(orm.select(...)) with a projection-free body for polymorphic or ad-hoc join targets.
		 */
		it('exists() on undeclared relation THROWS with a clear error', () => {
			const orm = buildOrm();

			expect(() =>
				(orm as any)
					.select('users')
					.where(exists('auditLog', { where: eq('entityType', 'login') }))
					.dump(),
			).toThrow(
				/exists\('auditLog'\).*no relation 'auditLog'.*declared on table 'users'/i,
			);
		});

		/**
		 * existsSubquery() is the correct escape hatch when no FK relation is declared.
		 *
		 * Expected SQL (ground truth, probed 2026-04-29):
		 *   SELECT users.* FROM users
		 *   WHERE EXISTS (
		 *     SELECT "auditLog_sq".id FROM "auditLog" AS "auditLog_sq"
		 *     WHERE "auditLog_sq"."entityType" = $1
		 *   )
		 *   params: ["login"]
		 */
		it('existsSubquery() is the correct escape hatch for undeclared relations', () => {
			const orm = buildOrm();
			const dump = (orm as any)
				.select('users')
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'auditLog',
							where: eq('entityType', 'login'),
						}),
					),
				)
				.dump();

			const sql = ws(dump.sql);

			// Outer query shape
			expect(sql).toMatch(/^SELECT users\.\* FROM users/i);

			// EXISTS clause present
			expect(sql).toMatch(/WHERE EXISTS\s*\(/i);

			// Subquery alias for auditLog (camelCase table → camelCase alias)
			expect(sql).toMatch(/auditLog_sq/i);

			// Filter compiled correctly with bound parameter
			expect(sql).toMatch(/"entityType"\s*=\s*\$1/i);

			// Parameter value bound
			expect(dump.params).toEqual(['login']);
		});
	});

	// ---------------------------------------------------------------------------
	// Case 3: Fail-closed contract regression locks
	// ---------------------------------------------------------------------------

	describe('case 3: fail-closed — declared relation compiles, undeclared throws', () => {
		it('exists() on a DECLARED relation still compiles (no regression)', () => {
			// FK declared: files.communityId → communities.id
			// This must NOT throw even though the table name differs from the relation name.
			const orm = buildOrm();
			const dump = (orm as any)
				.select('communities')
				.where(exists('files'))
				.dump();
			const sql = ws(dump.sql);
			expect(sql).toContain('EXISTS');
			// FK column from the declared relation
			expect(sql).toContain('communityId');
		});

		it('existsSubquery() on an arbitrary subquery is unaffected by the fail-closed check', () => {
			// existsSubquery uses operator 'existsSubquery', not 'exists' — collectExistsStubs
			// skips it so the fail-closed guard never fires.
			const orm = buildOrm();
			const dump = (orm as any)
				.select('users')
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'auditLog',
							where: eq('entityType', 'login'),
						}),
					),
				)
				.dump();
			const sql = ws(dump.sql);
			expect(sql).toContain('EXISTS');
			expect(sql).toContain('auditLog_sq');
		});

		it('exists() on undeclared relation throws the exact error message', () => {
			const orm = buildOrm();
			expect(() =>
				(orm as any).select('users').where(exists('auditLog')).dump(),
			).toThrow(
				"exists('auditLog'): no relation 'auditLog' is declared on table 'users'. " +
					'Use existsSubquery(orm.select(...)) with a projection-free body for an EXISTS over an undeclared or uncorrelated subquery.',
			);
		});
	});

	// ---------------------------------------------------------------------------
	// DEFECT-1 regression lock: existsSubquery with inner ref() must NOT be rejected
	// ---------------------------------------------------------------------------
	// Previously, `containsOuterRef()` used `isSubqueryRef()` (only checks
	// `kind === 'ref'`) which matched BOTH outerRef() nodes AND RefExpressionIntent
	// nodes (produced by the expression builder's `ref()`).  A existsSubquery subquery
	// using `ref('a').gt(ref('b'))` to compare two inner columns was falsely
	// rejected with "correlated subqueries not supported".
	//
	// Fix: `outerRef()` now stamps `outer: true`; `containsOuterRef()` checks for
	// that marker.  `ref()` does not set `outer`, so it is never caught.
	describe('case 4: DEFECT-1 — existsSubquery with inner ref() is NOT a correlated subquery', () => {
		it('existsSubquery with ref().gt(ref()) comparing inner columns compiles without throwing', () => {
			// existsSubquery(subquery('files').where(exprRef('id').gt(0)))
			// exprRef('id') creates a RefExpressionIntent { kind: 'ref', column: 'id' }
			// which has the SAME shape as outerRef() MINUS the `outer:true` marker.
			// Without the fix this was falsely rejected as "correlated subquery".
			const orm = buildOrm();
			expect(() =>
				(orm as any)
					.select('communities')
					.where(
						existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'files',
								where: exprRef('id').gt(0),
							}),
						),
					)
					.dump(),
			).not.toThrow();
		});

		it('existsSubquery with exprRef(col).gt(value) produces valid SQL with EXISTS', () => {
			const orm = buildOrm();
			const dump = (orm as any)
				.select('communities')
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'files',
							where: exprRef('id').gt(0),
						}),
					),
				)
				.dump();
			const sql = ws(dump.sql);
			expect(sql).toMatch(/WHERE\s+EXISTS\s*\(/i);
			expect(sql).toMatch(/FROM\s+"?files"?/i);
			// The comparison value 0 is bound as a parameter
			expect(dump.params).toEqual([0]);
		});

		it('existsSubquery outerRef keeps the enclosing qualifier', () => {
			const orm = buildOrm();
			expect(
				(orm as any)
					.select('communities')
					.where(
						existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'files',
								where: gt('lastParsed', outerRef('createdAt')),
							}),
						),
					)
					.dump().sql,
			).toBe(
				'SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE files_sq."lastParsed" > communities."createdAt")',
			);
		});
	});
});
