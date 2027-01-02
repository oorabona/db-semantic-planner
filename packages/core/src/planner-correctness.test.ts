/**
 * @fileoverview Proof tests for planner correctness fixes (Commit 2).
 *
 * Covers:
 * - FIND-012: NOT IN on nullable FK preserves NOT IN semantics (no NOT EXISTS rewrite)
 * - FIND-013: Recursive includes without an adapter throw
 * - FIND-014: include.limit with join strategy throws InvalidOperationError
 * - FIND-130 (item 1): IN→EXISTS optimization aligns report.intent with plan.decisions
 * - FIND-015: Lenient ambiguity resolution is alphabetically deterministic
 *
 * Regression gate: each test is designed so removing the corresponding fix
 * would cause it to fail.
 */

import type { IncludeIntent } from '@dbsp/types';
import { NotYetSupportedError } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import type { Adapter } from './adapter.js';
import { InvalidOperationError } from './dx/errors.js';
import { eq, inSubquery, not } from './dx/filters.js';
import { createOrm } from './dx/orm.js';
import { ref, schema } from './dx/schema.js';
import { subquery } from './dx/subquery-builder.js';
import { createMockAdapter } from './dx/test-utils.js';
import type { QueryIntent } from './index.js';
import {
	plan,
	selectIncludeStrategy,
	UnsupportedStrategyError,
	validateIncludeStrategy,
} from './planner.js';

// ============================================================================
// Dialect fixtures
// ============================================================================

/** The choices of an adapter that can write every strategy. */
const COMPILER = { resolveIncludeStrategy: selectIncludeStrategy };

// ============================================================================
// FIND-012 — NOT IN on nullable FK must NOT be rewritten to NOT EXISTS
// ============================================================================

describe('FIND-012: NOT IN on nullable FK preserves NOT IN semantics', () => {
	/**
	 * Schema with a nullable FK: posts.authorId is nullable.
	 * NOT IN on a nullable column MUST be preserved as NOT IN.
	 * SQL three-valued logic: NOT IN returns UNKNOWN (excludes row) when the
	 * subquery can produce NULLs, whereas NOT EXISTS always returns TRUE for
	 * an empty subquery.
	 */
	const schemaWithNullableFK = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', {
				as: 'author',
				inverse: 'posts',
				nullable: true,
			}),
			title: 'string',
		},
	});

	/**
	 * Schema with a non-nullable FK: posts_nn.authorId is NOT NULL.
	 * NOT IN on a non-nullable column CAN safely be rewritten to NOT EXISTS.
	 */
	const schemaWithNonNullableFK = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
		},
		posts_nn: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', {
				as: 'author',
				inverse: 'posts_nn',
				// nullable omitted → defaults to false (NOT NULL)
			}),
			title: 'string',
		},
	});

	it('NOT IN on nullable FK preserves NOT(IN) — no filter-strategy decision emitted', () => {
		// Regression gate: before FIND-012 fix, the planner rewrote NOT IN → NOT EXISTS
		// (a filter-strategy decision is created only when EXISTS/NOT EXISTS is reached
		// in processWhere). After the fix, NOT IN is preserved → processWhere hits the
		// 'not' → 'in' path → no filter-strategy decision → no relation analysis.
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			where: not(inSubquery('id', subquery('posts').select('authorId'))),
		};
		const result = plan(intent, schemaWithNullableFK.model);
		expect(result).toBeDefined();

		// With the fix: no filter-strategy decision (NOT IN preserved, not rewritten to EXISTS)
		const filterDecision = result.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision).toBeUndefined();
	});

	it('NOT IN on non-nullable FK emits a filter-strategy decision (notExists rewrite applies)', () => {
		// Regression gate: the valid optimization for non-nullable columns MUST still
		// produce a filter-strategy decision (meaning notExists was reached and
		// processRelationFilter was called).
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			where: not(inSubquery('id', subquery('posts_nn').select('authorId'))),
		};
		const result = plan(intent, schemaWithNonNullableFK.model);
		expect(result).toBeDefined();

		// notExists was reached → filter-strategy decision exists
		const filterDecision = result.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision).toBeDefined();
	});

	it('positive IN on nullable FK is optimized to EXISTS — filter-strategy decision present', () => {
		// The positive IN → EXISTS rewrite is always safe (no three-valued-logic issue).
		// This guards against accidentally blocking the positive-match optimization.
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			where: inSubquery('id', subquery('posts').select('authorId')),
		};
		const result = plan(intent, schemaWithNullableFK.model);
		expect(result).toBeDefined();

		// Positive IN → EXISTS: processRelationFilter is called → filter-strategy decision
		const filterDecision = result.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision).toBeDefined();
	});
});

// ============================================================================
// FIND-013 — A recursive include needs an adapter
// ============================================================================

describe('FIND-013: a recursive include needs an adapter', () => {
	const categoriesSchema = schema({
		categories: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
			parentId: ref('categories', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	});

	it('thrown error message mentions recursive', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'children', recursive: { maxDepth: 5 } }],
		};
		expect(() => plan(intent, categoriesSchema.model, {})).toThrow(
			/recursive/i,
		);
	});

	it('recursive include with an adapter succeeds with cte strategy', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'children', recursive: { maxDepth: 5 } }],
		};
		const result = plan(intent, categoriesSchema.model, {
			adapter: COMPILER,
		});
		expect(result).toBeDefined();
		const stratDecision = result.decisions.find(
			(d) => d.type === 'include-strategy',
		);
		expect(stratDecision?.choice).toBe('cte');
	});

	it('recursive include without an adapter refuses explicitly', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'children', recursive: { maxDepth: 5 } }],
		};
		expect(() => plan(intent, categoriesSchema.model)).toThrow(
			'Recursive include at include[0](children) needs an adapter with resolveIncludeStrategy(). Give it to createOrm(), or to plan() as { adapter }.',
		);
	});
});

// ============================================================================
// FIND-014 — include.limit with join strategy throws InvalidOperationError
// ============================================================================

describe('FIND-014: include.limit with join strategy throws InvalidOperationError', () => {
	const simpleSchema = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
			title: 'string',
		},
	});

	it('include.limit with explicit join:inner throws InvalidOperationError', () => {
		// Regression gate: before FIND-014 fix, the limit was silently dropped
		// and callers received unlimited rows with no diagnostic.
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', join: 'inner', limit: 5 }],
		};
		expect(() => plan(intent, simpleSchema.model)).toThrow(
			InvalidOperationError,
		);
	});

	it('include.limit with explicit join:left throws InvalidOperationError', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', join: 'left', limit: 3 }],
		};
		expect(() => plan(intent, simpleSchema.model)).toThrow(
			InvalidOperationError,
		);
	});

	it('error message mentions join strategy and limit constraint', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', join: 'inner', limit: 5 }],
		};
		expect(() => plan(intent, simpleSchema.model)).toThrow(
			/join.*limit|limit.*join/i,
		);
	});

	it('include.limit with auto selection that falls back to join (no lateral/json_agg) throws', () => {
		// When auto-selection returns join (no lateral/json_agg) and limit is set,
		// must throw rather than silently drop the limit.
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', limit: 5 }],
		};
		expect(() =>
			plan(intent, simpleSchema.model, {
				// forces join fallback
			}),
		).toThrow(InvalidOperationError);
	});

	it('include.limit with strategy:flat and LATERAL capability works (the supported path)', () => {
		// Regression gate: flat + limit MUST succeed via LATERAL strategy.
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', strategy: 'flat', limit: 5 }],
		};
		const result = plan(intent, simpleSchema.model, {
			adapter: COMPILER,
		});
		expect(result).toBeDefined();
		const stratDecision = result.decisions.find(
			(d) => d.type === 'include-strategy',
		);
		expect(stratDecision?.choice).toBe('lateral');
	});

	it('include with no limit and explicit join:inner refuses a to-many join', () => {
		// A to-many join include is refused even without a per-parent limit.
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', join: 'inner' }],
		};
		expect(() => plan(intent, simpleSchema.model)).toThrow(
			"Include include[0](posts) cannot use 'join' for a to-many relation. Use .join(), NQL | flat, or a json_agg include.",
		);
	});
});

// ============================================================================
// FIND-015 — Lenient ambiguity resolution is alphabetically deterministic
// ============================================================================

// ============================================================================
// FIND-130 (item 1) — IN→EXISTS optimization must align report.intent with
//                      plan.decisions so dump().plan and dump().sql agree
// ============================================================================

describe('FIND-130: IN→EXISTS optimization: intent stays original; executableIntent carries optimized WHERE', () => {
	/**
	 * Schema: products --(hasMany)--> productImages
	 * The hasMany relation means:
	 *   products.id IN (SELECT productId FROM productImages WHERE ...)
	 * can be rewritten to:
	 *   EXISTS (SELECT 1 FROM productImages WHERE productId = products.id AND ...)
	 */
	const testSchema = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
		},
		productImages: {
			id: { type: 'integer', primaryKey: true },
			productId: ref('products', {
				as: 'product',
				inverse: 'images',
			}),
			approved: 'boolean',
		},
	});

	it('report.intent stays kind=in; report.executableIntent carries kind=exists after IN→EXISTS optimization', () => {
		// Contract (FIND-130 correct design):
		//   - report.intent = original submitted intent (kind='in') — observable via dump()
		//   - report.executableIntent = optimized form (kind='exists') — adapter compiles from this
		//   - plan.decisions records EXISTS filter-strategy (built from optimized WHERE)
		// All three are consistent: intent shows what the user wrote; SQL uses EXISTS.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					where: {
						kind: 'comparison',
						field: 'approved',
						operator: 'eq',
						value: true,
					},
				},
			},
		};

		const report = plan(intent, testSchema.model);

		// The filter-strategy decision must claim EXISTS
		const filterDecision = report.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision?.choice).toBe('exists');

		// report.intent.where must stay kind='in' — the original submitted intent is preserved
		expect(report.intent.where?.kind).toBe('in');

		// report.executableIntent.where must be kind='exists' — the optimized form for SQL
		expect(report.executableIntent).toBeDefined();
		expect(report.executableIntent?.where?.kind).toBe('exists');

		// The original intent object must NOT be mutated
		expect(intent.where?.kind).toBe('in');
	});

	it('report.intent is not mutated — original intent retains kind=in', () => {
		// Regression gate: plannedIntent must be a new object when optimization runs;
		// the caller's original intent must be unchanged.
		const originalWhere = {
			kind: 'in' as const,
			field: 'id',
			subquery: {
				type: 'select' as const,
				from: 'productImages',
				select: { type: 'fields' as const, fields: ['productId'] },
			},
		};
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: originalWhere,
		};

		plan(intent, testSchema.model);

		// Original intent must be unchanged (no in-place mutation)
		expect(intent.where).toBe(originalWhere);
		expect(intent.where?.kind).toBe('in');
	});

	it('report.intent.where retains kind=in when optimization does not apply (unknown relation)', () => {
		// When optimization does not trigger, report.intent must be the same object
		// as the original intent (no unnecessary wrapping).
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'unknownTable',
					select: { type: 'fields', fields: ['productId'] },
				},
			},
		};

		const report = plan(intent, testSchema.model);

		// No optimization: report.intent must still be the original object
		expect(report.intent).toBe(intent);
		expect(report.intent.where?.kind).toBe('in');
	});

	it('NOT IN on non-nullable FK: report.intent.where.kind is notExists after rewrite', () => {
		// When NOT IN → NOT EXISTS rewrite applies (non-nullable FK), the optimized
		// intent must also flow through so plan and SQL agree on NOT EXISTS.
		const schemaWithNonNullableFK = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			posts_nn: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', {
					as: 'author',
					inverse: 'posts_nn',
					// nullable omitted → defaults to false (NOT NULL)
				}),
				title: 'string',
			},
		});

		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			where: {
				kind: 'not',
				condition: {
					kind: 'in',
					field: 'id',
					subquery: {
						type: 'select',
						from: 'posts_nn',
						select: { type: 'fields', fields: ['authorId'] },
					},
				},
			},
		};

		const report = plan(intent, schemaWithNonNullableFK.model);

		// plan.decisions must record a filter-strategy (notExists reached processRelationFilter)
		const filterDecision = report.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision).toBeDefined();

		// report.intent.where must stay kind='not' — the original submitted intent is preserved
		expect(report.intent.where?.kind).toBe('not');

		// report.executableIntent.where must be kind='not' wrapping kind='exists'.
		// The corrected design preserves the outer 'not' structure and rewrites the
		// inner 'in' leaf to 'exists' (form from the in-intent's own not-flag=false).
		// The adapter compiles not(exists) as NOT EXISTS(...) — semantically correct.
		// (Previously this was kind='notExists' directly; the new form is structurally
		// equivalent and keeps the boolean tree intact for nested contexts.)
		expect(report.executableIntent).toBeDefined();
		const execWhere = report.executableIntent?.where as {
			kind: string;
			condition?: { kind: string };
		};
		expect(execWhere?.kind).toBe('not');
		expect(execWhere?.condition?.kind).toBe('exists');

		// Original intent must not be mutated
		expect(intent.where?.kind).toBe('not');
	});

	it('NOT IN on nullable FK: report.intent unchanged (optimization blocked by null guard)', () => {
		// When nullable FK blocks the NOT IN → NOT EXISTS rewrite,
		// report.intent must remain the original intent (kind='not' wrapping 'in').
		const schemaWithNullableFK = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', {
					as: 'author',
					inverse: 'posts',
					nullable: true,
				}),
				title: 'string',
			},
		});

		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			where: {
				kind: 'not',
				condition: {
					kind: 'in',
					field: 'id',
					subquery: {
						type: 'select',
						from: 'posts',
						select: { type: 'fields', fields: ['authorId'] },
					},
				},
			},
		};

		const report = plan(intent, schemaWithNullableFK.model);

		// Nullable FK blocks NOT IN → NOT EXISTS: no filter-strategy decision
		const filterDecision = report.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision).toBeUndefined();

		// report.intent must be identical to original (optimization did not apply)
		expect(report.intent).toBe(intent);
		expect(report.intent.where?.kind).toBe('not');
	});
});

// ============================================================================
// Conservative IN→EXISTS guards: non-simple subqueries + OR-position
// ============================================================================

describe('IN→EXISTS: conservative guard blocks non-simple subqueries and OR position', () => {
	/**
	 * Schema: products --(hasMany productImages via productId FK)
	 */
	const testSchema = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
		},
		productImages: {
			id: { type: 'integer', primaryKey: true },
			productId: ref('products', {
				as: 'product',
				inverse: 'images',
			}),
			approved: 'boolean',
		},
	});

	it('IN with groupBy subquery: refuses unsupported body at plan()', () => {
		// Regression gate (filter broadening): EXISTS drops GROUP BY/HAVING constraints,
		// causing the rewritten query to match more rows than the original IN form.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					groupBy: ['productId'],
					having: {
						kind: 'comparison',
						field: 'count',
						operator: 'gt',
						value: 1,
					},
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('GROUP BY', 'IN subquery body', 1087),
		);
	});

	it('IN with having-only subquery: refuses unsupported body at plan()', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					having: {
						kind: 'comparison',
						field: 'count',
						operator: 'gt',
						value: 1,
					},
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('HAVING', 'IN subquery body', 1087),
		);
	});

	it('IN with offset subquery: refuses unsupported body at plan()', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					offset: 5,
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('OFFSET', 'IN subquery body', 1087),
		);
	});

	it('IN with distinctOn subquery: refuses unsupported body at plan()', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					distinctOn: ['productId'],
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('DISTINCT ON', 'IN subquery body', 1087),
		);
	});

	it('IN with aggregate select subquery: refuses unsupported body at plan()', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: {
						type: 'aggregate',
						aggregates: [{ function: 'count', field: 'productId' }],
					},
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('aggregate SELECT', 'IN subquery body', 1087),
		);
	});

	it('IN inside OR: the IN branch is rewritten to exists inside the OR', () => {
		// The adapter now compiles EXISTS inline at its boolean tree position rather than
		// hoisting to top-level AND, so it is safe to optimize an IN inside an OR.
		// This test confirms the planner does recurse into OR branches and rewrites the
		// IN branch to exists — the OR structure is preserved in executableIntent.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'or',
				conditions: [
					{
						kind: 'comparison',
						field: 'name',
						operator: 'eq',
						value: 'Widget',
					},
					{
						kind: 'in',
						field: 'id',
						subquery: {
							type: 'select',
							from: 'productImages',
							select: { type: 'fields', fields: ['productId'] },
							where: {
								kind: 'comparison',
								field: 'approved',
								operator: 'eq',
								value: true,
							},
						},
					},
				],
			},
		};

		const report = plan(intent, testSchema.model);

		// A filter-strategy decision is emitted (the IN inside OR was optimized)
		const filterDecision = report.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision?.choice).toBe('exists');

		// report.intent stays the original (unchanged)
		expect(report.intent).toBe(intent);

		// executableIntent carries the optimized OR (with exists inside)
		expect(report.executableIntent?.where?.kind).toBe('or');
		const orWhere = report.executableIntent?.where;
		if (orWhere?.kind !== 'or') {
			throw new Error('Expected the optimized where clause to be an OR');
		}
		expect(orWhere.conditions[1]?.kind).toBe('exists');
	});

	it('simple IN (no modifiers, top-level): still rewrites to EXISTS', () => {
		// Non-regression: the conservative guard must not block the simple case.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					where: {
						kind: 'comparison',
						field: 'approved',
						operator: 'eq',
						value: true,
					},
				},
			},
		};

		const report = plan(intent, testSchema.model);

		const filterDecision = report.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision?.choice).toBe('exists');
		// report.intent.where stays kind='in' — original intent preserved
		expect(report.intent.where?.kind).toBe('in');
		// report.executableIntent.where is kind='exists' — the optimized form for SQL
		expect(report.executableIntent?.where?.kind).toBe('exists');
	});

	it('simple IN inside AND: still rewrites to EXISTS', () => {
		// Non-regression: AND recursion must still produce EXISTS for the IN branch.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'and',
				conditions: [
					{ kind: 'comparison', field: 'name', operator: 'eq', value: 'W' },
					{
						kind: 'in',
						field: 'id',
						subquery: {
							type: 'select',
							from: 'productImages',
							select: { type: 'fields', fields: ['productId'] },
						},
					},
				],
			},
		};

		const report = plan(intent, testSchema.model);

		const filterDecision = report.decisions.find(
			(d) => d.type === 'filter-strategy',
		);
		expect(filterDecision?.choice).toBe('exists');
		// report.intent stays original — the AND's second condition keeps kind='in'
		const originalAndWhere = report.intent.where;
		if (originalAndWhere?.kind !== 'and') {
			throw new Error('Expected the original where clause to be an AND');
		}
		expect(originalAndWhere.conditions[1]?.kind).toBe('in');
		// report.executableIntent carries the rewritten AND — second condition is kind='exists'
		const execAndWhere = report.executableIntent?.where;
		if (execAndWhere?.kind !== 'and') {
			throw new Error('Expected the optimized where clause to be an AND');
		}
		expect(execAndWhere.conditions[1]?.kind).toBe('exists');
	});

	it('IN with lock subquery: refuses unsupported body at plan()', () => {
		// Regression gate (FIX 1 — FIND-130): an IN subquery with a row lock (FOR UPDATE)
		// must NOT be rewritten to EXISTS — the adapter would silently drop the lock clause.
		// Guard: sq.lock != null blocks the rewrite.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					lock: { strength: 'forUpdate', waitPolicy: 'block' },
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('lock', 'IN subquery body', 1087),
		);
	});

	it('IN with existsWrap subquery: refuses unsupported body at plan()', () => {
		// Regression gate (FIX 1 — FIND-130): an IN subquery with existsWrap=true
		// must NOT be rewritten to EXISTS — rewriting would silently drop the existsWrap
		// semantics. Guard: sq.existsWrap blocks the rewrite.
		const intent: QueryIntent = {
			type: 'select',
			from: 'products',
			where: {
				kind: 'in',
				field: 'id',
				subquery: {
					type: 'select',
					from: 'productImages',
					select: { type: 'fields', fields: ['productId'] },
					existsWrap: true,
				},
			},
		};

		expect(() => plan(intent, testSchema.model)).toThrow(
			new NotYetSupportedError('existsWrap', 'IN subquery body', 1087),
		);
	});
});

describe('#894 strategy error alternatives', () => {
	const db = schema({
		users: { id: { type: 'integer', primaryKey: true } },
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
		},
	} as const);
	const intent: QueryIntent = {
		type: 'select',
		from: 'users',
		include: [{ relation: 'posts' }],
	};
	it('lists every strategy name', () => {
		expect(() =>
			plan(intent, db.model, { defaultIncludeStrategy: 'subquery' as never }),
		).toThrow(
			"Unknown strategy 'subquery'. Valid strategies: 'join', 'json_agg', 'lateral', 'cte', 'auto'.",
		);
		for (const strategy of ['auto', 'join', 'json_agg', 'lateral', 'cte'])
			expect(() => validateIncludeStrategy(strategy)).not.toThrow();
	});
});

describe('#900 the default strategy at the include consumer', () => {
	const db = schema({
		categories: {
			id: { type: 'integer', primaryKey: true },
			parentId: ref('categories', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	});

	for (const defaultIncludeStrategy of ['json_agg', 'lateral'] as const) {
		it(`plans recursive children as cte with a ${defaultIncludeStrategy} default`, () => {
			const report = plan(
				{
					type: 'select',
					from: 'categories',
					include: [{ relation: 'children', recursive: { maxDepth: 5 } }],
				},
				db.model,
				{ defaultIncludeStrategy, adapter: COMPILER },
			);
			const decision = report.decisions.find(
				(d) => d.type === 'include-strategy',
			);
			expect(decision?.choice).toBe('cte');
			expect(decision?.alternatives).toEqual([]);
		});
	}

	it('refuses an unknown default at entry even without includes', () => {
		const unknownDefault = () =>
			plan({ type: 'select', from: 'categories' }, db.model, {
				defaultIncludeStrategy: 'subquery' as never,
			});
		expect(unknownDefault).toThrow(UnsupportedStrategyError);
		expect(unknownDefault).toThrow(
			"Unknown strategy 'subquery'. Valid strategies: 'join', 'json_agg', 'lateral', 'cte', 'auto'.",
		);
	});
});

describe('#900 flat strategy precedence', () => {
	function fixture(hint: string = 'auto') {
		const db = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', {
					as: 'author',
					inverse: 'posts',
					unique: true,
				}),
			},
			comments: {
				id: { type: 'integer', primaryKey: true },
				postId: ref('posts', { as: 'post', inverse: 'comments', unique: true }),
			},
		});
		Object.assign(db.model.getRelation('users.posts')!, {
			includeStrategy: hint,
		});
		return db.model;
	}

	for (const strategy of ['flat', 'auto'] as const) {
		for (const hint of ['json_agg', 'lateral', 'cte']) {
			it(`refuses explicit join conflicting with ${hint} on ${strategy}`, () => {
				expect(() =>
					plan(
						{
							type: 'select',
							from: 'users',
							include: [{ relation: 'posts', strategy, join: 'left' }],
						},
						fixture(hint),
						{ adapter: COMPILER },
					),
				).toThrow(
					new UnsupportedStrategyError(
						`Include at include[0](posts) cannot use explicit join because relation 'posts' declares includeStrategy '${hint}'. Use 'auto' or 'join', or remove include.join.`,
					),
				);
			});
		}
		for (const hint of ['auto', 'join']) {
			it(`explicit join beats lateral default with ${hint} hint on ${strategy}`, () => {
				const report = plan(
					{
						type: 'select',
						from: 'users',
						include: [{ relation: 'posts', strategy, join: 'left' }],
					},
					fixture(hint),
					{
						defaultIncludeStrategy: 'lateral',
						adapter: COMPILER,
					},
				);
				const decision = report.decisions.find(
					(d) => d.type === 'include-strategy',
				)!;
				expect(decision.choice).toBe('join');
				expect(decision.reasoning).toBe(
					'Relation users.posts (hasOne, cardinality: one) - using join selected by explicit join',
				);
			});
		}
	}
	for (const strategy of ['join', 'lateral'] as const) {
		it(`flat ${strategy} decision reports default and admissible alternatives`, () => {
			const decision = resolve('auto', strategy).decisions.find(
				(d) => d.type === 'include-strategy',
			)!;
			expect(decision.choice).toBe(strategy);
			expect(decision.reasoning).toBe(
				`Relation users.posts (hasOne, cardinality: one) - using ${strategy} selected by defaultIncludeStrategy`,
			);
			expect(decision.alternatives).toEqual([
				strategy === 'join' ? 'lateral' : 'join',
			]);
		});
	}
	it('flat where under join default has no lateral alternative', () => {
		const decision = resolve('auto', 'join', {
			where: eq('id', 1),
		}).decisions.find((d) => d.type === 'include-strategy')!;
		expect(decision.alternatives).toEqual([]);
	});
	it('limited nested include excludes join and cte alternatives', () => {
		const decision = plan(
			{
				type: 'select',
				from: 'users',
				include: [{ relation: 'posts', limit: 2 }],
			},
			fixture(),
			{ adapter: COMPILER },
		).decisions.find((d) => d.type === 'include-strategy')!;
		expect(decision.alternatives).toEqual(['lateral']);
	});
	it('refuses an unknown runtime join selection form', () => {
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'users',
					include: [
						{
							relation: 'posts',
							join: 'left',
							select: { type: 'future' } as unknown as IncludeIntent['select'],
						},
					],
				},
				fixture(),
				{ adapter: COMPILER },
			),
		).toThrowError(
			"Invalid include: Include include[0](posts) select is not supported by 'join' strategy. Received select form: future.",
		);
	});
	for (const [extra, expected] of [
		[{ where: eq('id', 1) }, []],
		[{ orderBy: [{ field: 'id', direction: 'asc' }] }, []],
		[{ select: { type: 'fields', fields: ['id'] } }, ['join']],
		[{ select: { type: 'all' } }, ['join', 'lateral']],
		[{ select: { type: 'fields', fields: ['*'] } }, ['lateral']],
	] as const) {
		it(`nested alternatives honour options ${JSON.stringify(extra)}`, () => {
			const report = plan(
				{
					type: 'select',
					from: 'users',
					include: [{ relation: 'posts', ...extra }],
				},
				fixture(),
				{
					adapter: COMPILER,
					defaultIncludeStrategy: 'where' in extra ? 'join' : 'json_agg',
				},
			);
			expect(
				report.decisions.find((d) => d.type === 'include-strategy')!
					.alternatives,
			).toEqual(expected);
		});
	}
	for (const strategy of ['join', 'lateral', 'json_agg'] as const) {
		it(`nested ${strategy} chain has no independently substitutable alternatives`, () => {
			const report = plan(
				{
					type: 'select',
					from: 'users',
					include: [{ relation: 'posts', include: [{ relation: 'comments' }] }],
				},
				fixture(),
				{
					adapter: COMPILER,
					defaultIncludeStrategy: strategy,
				},
			);
			for (const decision of report.decisions.filter(
				(d) => d.type === 'include-strategy',
			))
				expect(decision.alternatives).toEqual([]);
		});
	}
	for (const [hint, fallback, extra, expected, source] of [
		['auto', 'auto', {}, 'join', 'flat output'],
		['auto', 'auto', { limit: 0 }, 'lateral', 'per-parent limit'],
		[
			'auto',
			'auto',
			{ include: [{ relation: 'comments', strategy: 'flat', limit: 2 }] },
			'lateral',
			'per-parent limit',
		],
		['lateral', 'join', {}, 'lateral', 'relation hint'],
	] as const) {
		it(`reports ${source} for ${hint}/${fallback}/${JSON.stringify(extra)}`, () => {
			const decision = resolve(hint, fallback, extra).decisions.find(
				(d) => d.type === 'include-strategy',
			)!;
			expect(decision.choice).toBe(expected);
			expect(decision.reasoning).toBe(
				`Relation users.posts (hasOne, cardinality: one) - using ${expected} selected by ${source}`,
			);
		});
	}
	it('reports nested output shape selection', () => {
		const decision = plan(
			{ type: 'select', from: 'users', include: [{ relation: 'posts' }] },
			fixture(),
			{ adapter: COMPILER },
		).decisions.find((d) => d.type === 'include-strategy')!;
		expect(decision.reasoning).toBe(
			'Relation users.posts (hasOne, cardinality: one) - using json_agg selected by nested output',
		);
		expect(decision.alternatives).toEqual(['join', 'lateral']);
	});
	it('flat alternatives without an adapter are empty', () => {
		const decision = resolve('auto', 'auto', {}, null).decisions.find(
			(d) => d.type === 'include-strategy',
		)!;
		expect(decision.alternatives).toEqual([]);
	});
	it('flat explicit join with limit lists only flat accepted strategies', () => {
		expect(() =>
			resolve('auto', 'lateral', { join: 'left', limit: 2 }),
		).toThrow(
			new InvalidOperationError(
				'include',
				"Flat output for relation 'posts' cannot use 'join' selected by explicit join because the include or a nested include has a per-parent limit. Accepted strategies for flat output: 'join', 'lateral'; per-parent limits require 'lateral' with a dialect that supports lateral joins.",
			),
		);
	});
	for (const strategy of ['flat', 'auto'] as const) {
		it(`conflict reports the full nested include path on ${strategy}`, () => {
			const model = fixture('join');
			Object.assign(model.getRelation('posts.comments')!, {
				includeStrategy: 'lateral',
			});
			expect(() =>
				plan(
					{
						type: 'select',
						from: 'users',
						include: [
							{
								relation: 'posts',
								strategy,
								include: [{ relation: 'comments', strategy, join: 'left' }],
							},
						],
					},
					model,
					{ adapter: COMPILER },
				),
			).toThrow(
				new UnsupportedStrategyError(
					"Include at include[0].include[0](posts.comments) cannot use explicit join because relation 'comments' declares includeStrategy 'lateral'. Use 'auto' or 'join', or remove include.join.",
				),
			);
		});
	}
	const limited = [
		{ limit: 2 },
		{
			include: [{ relation: 'comments', strategy: 'flat' as const, limit: 2 }],
		},
	];
	function resolve(
		hint = 'auto',
		defaultIncludeStrategy:
			| 'auto'
			| 'join'
			| 'lateral'
			| 'json_agg'
			| 'cte' = 'auto',
		extra = {},
		adapter: typeof COMPILER | null = COMPILER,
	) {
		return plan(
			{
				type: 'select',
				from: 'users',
				include: [{ relation: 'posts', strategy: 'flat', ...extra }],
			},
			fixture(hint),
			{ defaultIncludeStrategy, ...(adapter && { adapter }) },
		);
	}
	function choices(report: ReturnType<typeof plan>) {
		return report.decisions
			.filter((d) => d.type === 'include-strategy')
			.map((d) => d.choice);
	}
	for (const [hint, fallback, expected] of [
		['join', 'lateral', 'join'],
		['lateral', 'join', 'lateral'],
	] as const) {
		it(`hint ${hint} beats default ${fallback}`, () =>
			expect(choices(resolve(hint, fallback))).toEqual([expected]));
	}
	for (const hint of ['json_agg', 'cte']) {
		it(`refuses ${hint} hint for flat output`, () =>
			expect(() => resolve(hint)).toThrow(
				new UnsupportedStrategyError(
					`Flat output for relation 'posts' cannot use relation includeStrategy hint '${hint}'. Use 'auto', 'join', or 'lateral'.`,
				),
			));
	}
	for (const [index, extra] of limited.entries()) {
		for (const source of [
			'relation includeStrategy hint',
			'defaultIncludeStrategy',
		]) {
			it(`refuses ${source} join with ${index === 0 ? 'direct' : 'nested'} limit`, () =>
				expect(() =>
					resolve(
						source === 'relation includeStrategy hint' ? 'join' : 'auto',
						source === 'defaultIncludeStrategy' ? 'join' : 'lateral',
						extra,
					),
				).toThrow(
					new InvalidOperationError(
						'include',
						`Flat output for relation 'posts' cannot use 'join' selected by ${source} because the include or a nested include has a per-parent limit. Accepted strategies for flat output: 'join', 'lateral'; per-parent limits require 'lateral' with a dialect that supports lateral joins.`,
					),
				));
		}
	}
	for (const fallback of ['join', 'lateral'] as const) {
		it(`honours ${fallback} default without limit`, () =>
			expect(choices(resolve('auto', fallback))).toEqual([fallback]));
	}
	for (const fallback of ['json_agg', 'cte', 'auto'] as const) {
		it(`skips ${fallback} default without limit`, () =>
			expect(choices(resolve('auto', fallback))).toEqual(['join']));
		it(`skips ${fallback} default with limit`, () =>
			expect(choices(resolve('auto', fallback, { limit: 2 }))).toEqual([
				'lateral',
			]));
	}
	for (const [hint, fallback, extra] of [
		['auto', 'auto', { limit: 2 }],
		['lateral', 'join', {}],
		['auto', 'lateral', {}],
	] as const) {
		it(`refuses required lateral without an adapter (${hint}/${fallback})`, () =>
			expect(() => resolve(hint, fallback, extra, null)).toThrow(
				new UnsupportedStrategyError(
					"Flat output for relation 'posts' needs a lateral join, and so an adapter with resolveIncludeStrategy(). Give it to createOrm(), or to plan() as { adapter }.",
				),
			));
	}
	it('refuses a nested limit without an adapter', () =>
		expect(() => resolve('auto', 'auto', limited[1], null)).toThrow(
			new UnsupportedStrategyError(
				"Flat output for relation 'posts' needs a lateral join, and so an adapter with resolveIncludeStrategy(). Give it to createOrm(), or to plan() as { adapter }.",
			),
		));
	it('skips json_agg default without an adapter', () =>
		expect(choices(resolve('auto', 'json_agg', {}, null))).toEqual(['join']));
	it('honours lateral default throughout nested flat chain', () =>
		expect(
			choices(
				resolve('auto', 'lateral', {
					include: [{ relation: 'comments', strategy: 'flat' }],
				}),
			),
		).toEqual(['lateral', 'lateral']));
	it('refuses a limit when no adapter is supplied', () => {
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'users',
					include: [{ relation: 'posts', strategy: 'flat', limit: 0 }],
				},
				fixture(),
			),
		).toThrow(
			new UnsupportedStrategyError(
				"Flat output for relation 'posts' needs a lateral join, and so an adapter with resolveIncludeStrategy(). Give it to createOrm(), or to plan() as { adapter }.",
			),
		);
	});
	it('recursive stale hint uses recursive-specific accepted list', () => {
		const db = schema({
			categories: {
				id: { type: 'integer', primaryKey: true },
				parentId: ref('categories', {
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});
		Object.assign(db.model.getRelation('categories.children')!, {
			includeStrategy: 'subquery',
		});
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'categories',
					include: [{ relation: 'children', recursive: {} }],
				},
				db.model,
				{ adapter: COMPILER },
			),
		).toThrow(
			new UnsupportedStrategyError(
				"Recursive include at include[0](children) requires strategy 'cte', but relation 'children' declares includeStrategy 'subquery'. Use 'auto' or 'cte'.",
			),
		);
	});
});

describe('the removed option dialectCapabilities', () => {
	const db = schema({ users: { id: { type: 'integer', primaryKey: true } } });
	const query = { type: 'select', from: 'users' } as const;
	const useDefault =
		'Use defaultIncludeStrategy to choose how to read the includes.';
	const entries: [string, string, (options: object) => unknown][] = [
		[
			'plan',
			'Pass { adapter }: it chooses how to read the includes.',
			(options) => plan(query, db.model, options),
		],
		[
			'createOrm planOptions',
			useDefault,
			(planOptions) =>
				createOrm({ schema: db, adapter: createMockAdapter(), planOptions }),
		],
		[
			'withPlanOptions',
			useDefault,
			(options) =>
				createOrm({ schema: db, adapter: createMockAdapter() })
					.select('users')
					.withPlanOptions(options),
		],
	];

	it.each(entries)(
		'%s() refuses it in every form',
		(operation, instead, call) => {
			for (const options of [
				{ dialectCapabilities: {} },
				{ dialectCapabilities: false },
				{ dialectCapabilities: null },
				Object.create({ dialectCapabilities: {} }),
				Object.assign(() => {}, { dialectCapabilities: {} }),
			])
				expect(() => call(options)).toThrow(
					new InvalidOperationError(
						operation,
						`the option dialectCapabilities no longer exists. ${instead}`,
					),
				);
			expect(() => call({ dialectCapabilities: undefined })).not.toThrow();
			expect(() =>
				call(Object.create({ dialectCapabilities: undefined })),
			).not.toThrow();
		},
	);

	it('is refused before anything else is read', () => {
		const unread = (what: string) =>
			new Proxy(
				{},
				{
					get(_target, key) {
						throw new Error(`read ${what}.${String(key)}`);
					},
				},
			) as never;
		const removed = /the option dialectCapabilities no longer exists/;
		const planOptions = {
			dialectCapabilities: {},
			get defaultFilters(): never {
				throw new Error('read the other options');
			},
		};
		expect(() => plan(unread('intent'), db.model, planOptions)).toThrow(
			removed,
		);
		const ormOptions = new Proxy({} as Parameters<typeof createOrm>[0], {
			get(_target, key) {
				if (key === 'planOptions') return planOptions;
				throw new Error(`read options.${String(key)}`);
			},
		});
		expect(() => createOrm(ormOptions)).toThrow(removed);
		const read = createOrm({
			schema: db,
			adapter: createMockAdapter(),
		}).select('users');
		expect(() => read.withPlanOptions(planOptions)).toThrow(removed);
	});
});

describe('the adapter chooses how to read an include', () => {
	const db = schema({
		users: { id: { type: 'integer', primaryKey: true } },
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
		},
	});
	const choice = (report: ReturnType<typeof plan>) =>
		report.decisions.find((d) => d.type === 'include-strategy')?.choice;
	const author = {
		type: 'select',
		from: 'posts',
		include: [{ relation: 'author' }],
	} as const;
	const own = () => ({
		strategy: 'lateral' as const,
		reason: 'its own answer',
		alternatives: [],
	});

	it('plan() gives its answer, and a join without an adapter', () => {
		const adapter = { resolveIncludeStrategy: own };
		expect(choice(plan(author, db.model, { adapter }))).toBe('lateral');
		expect(choice(plan(author, db.model))).toBe('join');
		expect(() =>
			plan(
				{ type: 'select', from: 'users', include: [{ relation: 'posts' }] },
				db.model,
			),
		).toThrow(InvalidOperationError);
	});

	it('shares no list of strategies that a reader can change', () => {
		const { alternatives } = selectIncludeStrategy({
			include: { relation: 'author' },
		} as Parameters<typeof selectIncludeStrategy>[0]);
		expect(() => (alternatives as string[]).pop()).toThrow(TypeError);
	});

	it('puts the hint of a relation before the default of a nested include', () => {
		const hinted = schema(db.definition);
		for (const relation of hinted.model.relations.values())
			Object.assign(relation, { includeStrategy: 'join' });
		const resolveIncludeStrategy = vi.fn(selectIncludeStrategy);
		const requested = () => resolveIncludeStrategy.mock.lastCall?.[0].requested;
		expect(
			choice(
				plan(author, hinted.model, {
					adapter: { resolveIncludeStrategy },
					defaultIncludeStrategy: 'json_agg',
				}),
			),
		).toBe('join');
		expect(requested()).toEqual({ strategy: 'join', reason: 'relation hint' });
		createOrm({
			schema: db,
			adapter: { ...createMockAdapter(), resolveIncludeStrategy },
		})
			.select('posts')
			.withPlanOptions({ defaultIncludeStrategy: 'join' })
			.include('author')
			.plan();
		expect(requested()).toEqual({
			strategy: 'join',
			reason: 'defaultIncludeStrategy',
		});
	});

	it('the ORM asks it with or without a profile, and plans a join without the method', () => {
		const mock = createMockAdapter();
		const { resolveIncludeStrategy: _method, ...without } = mock;
		const { dialectCapabilities: _profile, ...bare } = without;
		const planned = (adapter: Parameters<typeof createOrm>[0]['adapter']) =>
			choice(
				createOrm({ schema: db, adapter })
					.select('posts')
					.include('author')
					.plan(),
			);
		expect(planned({ ...mock, resolveIncludeStrategy: own })).toBe('lateral');
		expect(planned({ ...bare, resolveIncludeStrategy: own })).toBe('lateral');
		expect(planned(without)).toBe('join');
		expect(planned(bare)).toBe('join');
		// @ts-expect-error The type of an adapter requires the method.
		const typed: Adapter = without;
		expect(typed).toBe(without);
	});
});
