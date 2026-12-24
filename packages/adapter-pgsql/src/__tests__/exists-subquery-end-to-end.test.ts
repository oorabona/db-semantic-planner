/**
 * End-to-end regression tests for existsSubquery / notExistsSubquery through the
 * full SELECT pipeline: DX API → planner → intent-to-decisions → compiler → SQL.
 *
 * All tests use createPgCompileOnlyAdapter + createOrm (compile-only path,
 * no database connection required).
 */

import {
	and,
	createOrm,
	eq,
	existsSubquery,
	notExists,
	notExistsSubquery,
	or,
	outerRef,
	SubqueryExpression,
	schema,
} from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const testSchema = schema({
	communities: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		created_at: { type: 'timestamp' },
	},
	files: {
		id: { type: 'integer', primaryKey: true },
		community_id: { type: 'integer' },
		last_parsed: { type: 'timestamp' },
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

/** Normalize whitespace for SQL comparison. */
function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('existsSubquery / notExistsSubquery — SELECT pipeline', () => {
	it('existsSubquery emits WHERE EXISTS clause', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('communities')
			.where(
				existsSubquery(
					new SubqueryExpression({ type: 'select', from: 'files' }),
				),
			)
			.dump();

		const sql = ws(dump.sql);

		expect(sql).toBe(
			'SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_sq)',
		);
	});

	/**
	 * 2. notExistsSubquery emits WHERE NOT EXISTS clause.
	 */
	it('notExistsSubquery emits WHERE NOT EXISTS clause', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('communities')
			.where(
				notExistsSubquery(
					new SubqueryExpression({ type: 'select', from: 'files' }),
				),
			)
			.dump();

		const sql = ws(dump.sql);

		expect(sql).toBe(
			'SELECT communities.* FROM communities WHERE NOT (EXISTS (SELECT 1 FROM files AS files_sq))',
		);
	});

	it('a missing relation points to the helper of the same polarity', () => {
		const orm = buildOrm();
		expect(() =>
			(orm as any).select('communities').where(notExists('files')).dump(),
		).toThrow(
			"notExists('files'): 'files' is not a relation of table 'communities'. Table 'communities' has no relation. Use notExistsSubquery(orm.select(...)) with a projection-free body for a NOT EXISTS over an undeclared or uncorrelated subquery.",
		);
	});

	it.each(['rawExists', 'rawNotExists'])(
		"the value '%s' in a column named kind is a plain comparison",
		(kind) => {
			const db = schema({ jobs: { kind: 'text', subquery: 'text' } } as const);
			const dump = createOrm({
				schema: db,
				adapter: createPgCompileOnlyAdapter(),
			})
				.select('jobs')
				.where({ kind, subquery: 'pending' })
				.dump();
			expect(dump.sql).toBe(
				'SELECT jobs.* FROM jobs WHERE jobs.kind = $1 AND jobs.subquery = $2',
			);
			expect(dump.params).toEqual([kind, 'pending']);
		},
	);

	/** Explicit existsSubquery correlation resolves against the enclosing query. */
	it('existsSubquery with outerRef keeps outer qualifier', () => {
		const orm = buildOrm();
		expect(
			(orm as any)
				.select('communities')
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'files',
							where: eq('community_id', outerRef('id')),
						}),
					),
				)
				.dump().sql,
		).toBe(
			'SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE files_sq.community_id = communities.id)',
		);
	});

	/**
	 * 4. existsSubquery combined with another WHERE filter via and() — both conditions
	 *    must appear in the SQL.
	 */
	it('existsSubquery combined with and() produces both conditions in SQL', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('communities')
			.where(
				and(
					eq('name', 'acme'),
					existsSubquery(
						new SubqueryExpression({ type: 'select', from: 'files' }),
					),
				),
			)
			.dump();

		const sql = ws(dump.sql);

		expect(sql).toMatch(/WHERE/i);
		expect(sql).toMatch(/EXISTS\s*\(/i);
		// The scalar comparison must also appear.
		expect(sql).toContain('$1');
		expect(dump.params).toEqual(['acme']);
	});

	/**
	 * 5. existsSubquery with subquery that has no WHERE — empty subquery does not crash
	 *    and emits EXISTS (SELECT ... FROM ...).
	 */
	it('existsSubquery with no-WHERE subquery does not crash and emits EXISTS', () => {
		const orm = buildOrm();

		expect(() => {
			const dump = (orm as any)
				.select('communities')
				.where(
					existsSubquery(
						new SubqueryExpression({ type: 'select', from: 'files' }),
					),
				)
				.dump();

			const sql = ws(dump.sql);
			expect(sql).toMatch(/EXISTS\s*\(/i);
			expect(sql).toContain('files');
		}).not.toThrow();
	});

	/**
	 * 6. existsSubquery with inner WHERE parameter — parameter propagates correctly.
	 */
	it('existsSubquery with parameterized inner WHERE propagates parameters', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('communities')
			.where(
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'files',
						where: eq('community_id', 42),
					}),
				),
			)
			.dump();

		const sql = ws(dump.sql);

		expect(sql).toMatch(/WHERE/i);
		expect(sql).toMatch(/EXISTS\s*\(/i);
		expect(dump.params).toContain(42);
	});

	/**
	 * 7. existsSubquery inside or() — exercises convertLogicalGroup recursion path.
	 *    Locks the regression that OR routing also walks through the WHERE lowering.
	 */
	it('existsSubquery in or() group propagates EXISTS to SQL', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('communities')
			.where(
				or(
					eq('id', 1),
					existsSubquery(
						new SubqueryExpression({ type: 'select', from: 'files' }),
					),
				),
			)
			.dump();

		const sql = ws(dump.sql);

		expect(sql).toMatch(/WHERE/i);
		expect(sql).toMatch(/EXISTS\s*\(/i);
		// Both branches of OR must appear
		expect(sql).toMatch(/OR/i);
	});

	/** Query WHERE subquery bodies retain their own scope and outer correlation. */
	it('nested existsSubquery on the same table allocates unique aliases', () => {
		const orm = buildOrm();
		const result = (orm as any)
			.select('communities')
			.where(
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'files',
						where: existsSubquery(
							new SubqueryExpression({ type: 'select', from: 'files' }),
						),
					}),
				),
			)
			.dump();
		expect(result.sql).toBe(
			'SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE EXISTS (SELECT 1 FROM files AS files_sq_1))',
		);
		expect(result.params).toEqual([]);
	});
});
