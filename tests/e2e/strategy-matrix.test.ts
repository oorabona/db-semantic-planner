import { getResolvedIncludeNode } from '@dbsp/types/internal';
/**
 * E2E-004: Strategy Matrix - Include Strategy Auto Mode
 *
 * Tests that the planner selects optimal include strategy based on:
 * - Relation cardinality (to-one vs to-many)
 * - Dialect capabilities (json_agg, lateral, CTE)
 * - Explicit overrides (relation hints, planner options)
 *
 * Uses PostgreSQL which supports all features:
 * - supportsRecursiveCTE: true
 * - supportsLateralJoin: true
 * - supportsJsonAgg: true
 */

import type { PlanReport } from '@dbsp/core';
import {
	createOrm,
	eq,
	exists,
	InvalidOperationError,
	ref,
	schema,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
	blogModel,
	closeTestDb,
	createBlogSchema,
	dropBlogSchema,
	getTestAdapter,
	seedBlogData,
} from './testkit/index.js';

/**
 * Helper to extract include-strategy decision from plan report.
 */
function getIncludeStrategyDecision(report: PlanReport, relationName: string) {
	return report.decisions.find((d) => {
		if (d.type !== 'include-strategy') return false;
		const node = getResolvedIncludeNode(report.execution, d);
		return (
			node?.publicKey === relationName || node?.relationName === relationName
		);
	});
}

describe('E2E-004: Strategy Matrix', () => {
	const SCHEMA = 'strategy_matrix_e2e';

	beforeAll(async () => {
		await dropBlogSchema(SCHEMA);
		await createBlogSchema(SCHEMA);
		await seedBlogData(SCHEMA);
	});

	afterAll(async () => {
		await dropBlogSchema(SCHEMA);
		await closeTestDb();
	});

	// =========================================================================
	// Section A: To-One Relations (json_agg by default, like all relations)
	// =========================================================================
	describe('Section A: To-One Relations (json_agg by default)', () => {
		describe('E2E-004-A1: belongsTo uses json_agg strategy', () => {
			it('should auto-select json_agg for belongsTo relation', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// When: posts include author (belongsTo)
				const query = orm
					.withSchema(SCHEMA)
					.select('posts')
					.include('author')
					.columns(['id', 'title']);

				const dump = query.dump();

				// Then: planner decides strategy: 'json_agg' (same as all relations)
				const decision = getIncludeStrategyDecision(dump.plan!, 'author');
				expect(decision).toBeDefined();
				expect(decision?.choice).toBe('json_agg');

				// And: SQL contains json_agg subquery pattern
				expect(dump.sql.toLowerCase()).toContain('json_agg');
			});

			it('should return correct author object for each post', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				const posts = (await orm
					.withSchema(SCHEMA)
					.select('posts')
					.include('author')
					.columns(['id', 'title'])
					.execute()) as any[];

				// All posts should have author object (unwrapped from array for to-one)
				expect(posts.length).toBeGreaterThan(0);
				for (const post of posts) {
					expect(post.author).toBeDefined();
					expect(post.author.name).toBeDefined();
				}
			});
		});

		describe('E2E-004-A2: hasOne uses json_agg strategy', () => {
			it('should auto-select json_agg for hasOne relation', async () => {
				// ARCH-005: Create schema with hasOne relationship using schema() + ref()
				// unique: true on FK creates 1:1 (hasOne on inverse)
				const schemaWithProfile = schema({
					users: {
						id: { type: 'integer', primaryKey: true },
						name: 'string',
					},
					profiles: {
						id: { type: 'integer', primaryKey: true },
						// unique: true makes this 1:1 (hasOne relationship)
						userId: ref('users', { unique: true }),
						bio: 'string',
					},
				});

				const adapter = await getTestAdapter();
				const orm = createOrm({
					schema: schemaWithProfile,
					adapter,
				});

				// When: users include profile (hasOne via user_profiles relation)
				// ARCH-005: relation name is user_profiles (auto-inferred: localRelation 'user' + '_' + sourceTable 'profiles')
				const query = orm.select('users').include('user_profiles');

				const dump = query.dump();

				// Then: planner decides strategy: 'json_agg' (same as all relations)
				const decision = getIncludeStrategyDecision(
					dump.plan!,
					'user_profiles',
				);
				expect(decision).toBeDefined();
				expect(decision?.choice).toBe('json_agg');

				// And: SQL contains json_agg
				expect(dump.sql.toLowerCase()).toContain('json_agg');
			});
		});
	});

	// =========================================================================
	// Section B: To-Many with json_agg (PostgreSQL)
	// =========================================================================
	describe('Section B: To-Many with json_agg', () => {
		describe('E2E-004-B1: hasMany auto-selects json_agg on PostgreSQL', () => {
			it('should auto-select json_agg for hasMany relation', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// When: authors include posts (hasMany) with PostgreSQL
				const query = orm
					.withSchema(SCHEMA)
					.select('authors')
					.include('posts')
					.columns(['id', 'name']);

				const dump = query.dump();

				// Then: planner decides strategy: 'json_agg'
				// ARCH-005: inverse relation from authorId: ref('authors', { inverse: 'posts' })
				const decision = getIncludeStrategyDecision(dump.plan!, 'posts');
				expect(decision).toBeDefined();
				expect(decision?.choice).toBe('json_agg');

				// And: SQL contains json_agg
				expect(dump.sql.toLowerCase()).toMatch(/json_agg|coalesce/);
			});

			it('should return authors with posts array (no row explosion)', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// DEBUG: check dump first
				const dump = orm
					.withSchema(SCHEMA)
					.select('authors')
					.include('posts')
					.columns(['id', 'name'])
					.dump();
				console.log('[B1-DEBUG] SQL:', dump.sql.substring(0, 300));
				console.log(
					'[B1-DEBUG] plan decisions:',
					dump
						.plan!.decisions.filter((d) => d.type === 'include-strategy')
						.map((d) => ({ type: d.type, choice: d.choice, ctx: d.context })),
				);

				const authors = (await orm
					.withSchema(SCHEMA)
					.select('authors')
					.include('posts')
					.columns(['id', 'name'])
					.execute()) as any[];

				console.log('[B1-DEBUG] result count:', authors.length);
				if (authors.length > 0) {
					console.log('[B1-DEBUG] first author keys:', Object.keys(authors[0]));
					console.log(
						'[B1-DEBUG] first author:',
						JSON.stringify(authors[0]).substring(0, 500),
					);
				}

				// Should have exactly 2 authors (Alice and Bob from seed)
				expect(authors).toHaveLength(2);

				// Each author should have posts array
				for (const author of authors) {
					expect(Array.isArray(author.posts)).toBe(true);
				}

				// Total posts across authors should match seed data (5 posts)
				const totalPosts = authors.reduce(
					(sum: number, a: { posts: unknown[] }) => sum + a.posts.length,
					0,
				);
				expect(totalPosts).toBe(5);
			});
		});

		describe('E2E-004-B2: Nested hasMany relations', () => {
			it('should use json_agg for nested to-many includes', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// When: posts include comments (hasMany)
				const query = orm
					.withSchema(SCHEMA)
					.select('posts')
					.include('comments')
					.columns(['id', 'title']);

				const dump = query.dump();

				// Then: strategy is json_agg
				// ARCH-005: inverse relation from postId: ref('posts', { inverse: 'comments' })
				const decision = getIncludeStrategyDecision(dump.plan!, 'comments');
				expect(decision).toBeDefined();
				expect(decision?.choice).toBe('json_agg');
			});
		});
	});

	// =========================================================================
	// Section F: Explicit Overrides
	// =========================================================================
	describe('Section F: Explicit Overrides', () => {
		describe('E2E-004-F1: relation hint overrides auto', () => {
			it('should refuse a to-many JOIN selected by a schema hint', async () => {
				// Create schema with relations
				const schemaWithJoinHint = schema({
					users: {
						id: { type: 'integer', primaryKey: true },
						name: 'string',
					},
					posts: {
						id: { type: 'integer', primaryKey: true },
						userId: ref('users'),
						title: 'string',
					},
				});

				// ARCH-005: Set includeStrategy directly on the relation in ModelIR
				// Relations are stored at model.relations keyed by "source.relationName"
				const model = schemaWithJoinHint.model;
				const usersPostsRel = model.relations.get('users.user_posts');
				expect(usersPostsRel).toBeDefined();
				if (!usersPostsRel)
					throw new Error('Missing users.user_posts relation');
				(usersPostsRel as { includeStrategy?: string }).includeStrategy =
					'join';

				const adapter = await getTestAdapter();
				const orm = createOrm({
					model,
					adapter,
				});

				// ARCH-005: relation name is user_posts (auto-inferred: localRelation 'user' + '_' + sourceTable 'posts')
				const query = orm.select('users').include('user_posts');
				expect(() => query.plan()).toThrow(
					"Invalid include: Include include[0](user_posts) cannot use 'join' for a to-many relation. Use .join(), NQL | flat, or a json_agg include.",
				);
			});
		});

		describe('E2E-004-F2: planner option overrides auto', () => {
			it('should use lateral when defaultIncludeStrategy specified via planOptions', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
					planOptions: {
						defaultIncludeStrategy: 'lateral',
					},
				});

				const query = orm.withSchema(SCHEMA).select('posts').include('author');
				const dump = query.dump();

				// Uses lateral instead of the automatic json_agg due to planner option.
				const decision = getIncludeStrategyDecision(dump.plan!, 'author');
				expect(decision).toBeDefined();
				expect(decision?.choice).toBe('lateral');
			});
		});
	});

	// =========================================================================
	// Section G: Filter Strategies (EXISTS vs JOIN)
	// =========================================================================
	describe('Section G: Filter Strategies', () => {
		describe('E2E-004-G1: to-many filter uses EXISTS', () => {
			it('should use EXISTS for hasMany filter', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// When: filter authors by having published posts
				const query = orm
					.withSchema(SCHEMA)
					.select('authors')
					.where(exists('posts', { where: eq('published', true) }))
					.columns(['id', 'name']);

				const dump = query.dump();

				// Then: SQL contains EXISTS (not JOIN for filter)
				expect(dump.sql.toUpperCase()).toContain('EXISTS');
				expect(dump.sql.toUpperCase()).toContain('SELECT 1');
			});

			it('should return correct filtered results without duplicates', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				const authorsWithPublished = (await orm
					.withSchema(SCHEMA)
					.select('authors')
					.where(exists('posts', { where: eq('published', true) }))
					.columns(['id', 'name'])
					.execute()) as any[];

				// Both Alice and Bob have published posts (from seed)
				expect(authorsWithPublished).toHaveLength(2);

				// No duplicates - each author appears once
				const ids = authorsWithPublished.map((a: any) => a.id);
				const uniqueIds = [...new Set(ids)];
				expect(uniqueIds.length).toBe(ids.length);
			});
		});

		describe('E2E-004-G2: to-one filter uses JOIN', () => {
			// TODO: Qualified path filtering (eq('author.name', 'value')) is not yet implemented.
			// This would require the planner to recognize relation path syntax and generate
			// appropriate JOINs for to-one relations when filtering.
			// For now, use exists() for relation filtering.
			it.todo(
				'should use JOIN for belongsTo filter with qualified path syntax',
			);
		});

		describe('E2E-004-G3: multi-level relation filter', () => {
			it('should find posts with comments using EXISTS', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				const query = orm
					.withSchema(SCHEMA)
					.select('posts')
					.where(exists('comments'))
					.columns(['id', 'title']);

				const dump = query.dump();

				// Then: EXISTS subquery for to-many filter
				expect(dump.sql.toUpperCase()).toContain('EXISTS');
			});

			it('should correctly filter posts with comments', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				const postsWithComments = (await orm
					.withSchema(SCHEMA)
					.select('posts')
					.where(exists('comments'))
					.columns(['id', 'title'])
					.execute()) as any[];

				// Posts 1, 2, 3 have comments according to seed
				expect(postsWithComments.length).toBeGreaterThanOrEqual(3);
			});
		});
	});

	// =========================================================================
	// Section H: Pagination Correctness
	// =========================================================================
	describe('Section H: Pagination Correctness', () => {
		describe('E2E-004-H1: json_agg preserves pagination', () => {
			it('should return correct number of parents with limit', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// When: limit 1 author with posts
				const authors = (await orm
					.withSchema(SCHEMA)
					.select('authors')
					.include('posts')
					.limit(1)
					.execute()) as any[];

				// Then: exactly 1 author returned
				expect(authors).toHaveLength(1);

				// And: that author has all their posts (not limited)
				expect(Array.isArray(authors[0].posts)).toBe(true);
				expect(authors[0].posts.length).toBeGreaterThan(0);
			});

			it('should work with offset for pagination', async () => {
				const adapter = await getTestAdapter();
				const orm = createOrm({
					model: blogModel,
					adapter,
				});

				// Get first author
				const firstPage = (await orm
					.withSchema(SCHEMA)
					.select('authors')
					.include('posts')
					.orderBy('id', 'asc')
					.limit(1)
					.execute()) as any[];

				// Get second author
				const secondPage = (await orm
					.withSchema(SCHEMA)
					.select('authors')
					.include('posts')
					.orderBy('id', 'asc')
					.limit(1)
					.offset(1)
					.execute()) as any[];

				// Different authors
				expect(firstPage[0].id).not.toBe(secondPage[0].id);

				// Both have their posts
				expect(firstPage[0].posts.length).toBeGreaterThan(0);
				expect(secondPage[0].posts.length).toBeGreaterThan(0);
			});
		});
	});

	describe('Section I: non-recursive include results and cte refusals', () => {
		const CTE_REFUSAL = (path: string) =>
			`Invalid include: Include ${path} cannot use 'cte', the defaultIncludeStrategy: only a recursive include reads its relation through a CTE. Remove that default.`;
		const chosen = (query: {
			plan(): { decisions: readonly { type: string; choice?: unknown }[] };
		}) =>
			query.plan().decisions.find((d) => d.type === 'include-strategy')?.choice;
		const ALICE = {
			id: 1,
			name: 'Alice Johnson',
			email: 'alice@example.com',
			companyId: 1,
		};
		const BOB = {
			id: 2,
			name: 'Bob Smith',
			email: 'bob@example.com',
			companyId: null,
		};
		const authorsOfPosts = [
			{ id: 1, author: ALICE },
			{ id: 2, author: ALICE },
			{ id: 3, author: BOB },
			{ id: 4, author: ALICE },
			{ id: 5, author: BOB },
		];
		const postsOfAuthors = [
			{ id: 1, posts: [{ id: 1 }, { id: 2 }, { id: 4 }] },
			{ id: 2, posts: [{ id: 3 }, { id: 5 }] },
		];

		async function blogOrm() {
			return createOrm({
				model: blogModel,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
		}

		it.each([
			['join', 'join'],
			['lateral', 'lateral'],
			['json_agg', 'json_agg'],
			['auto', 'json_agg'],
		] as const)(
			'returns the author of each post with %s',
			async (strategy, physical) => {
				const orm = await blogOrm();
				const query = orm
					.select('posts')
					.withPlanOptions({ defaultIncludeStrategy: strategy })
					.columns(['id'])
					.include('author')
					.orderBy('id');
				expect(chosen(query)).toBe(physical);
				expect(await query.all()).toEqual(authorsOfPosts);
			},
		);

		it.each(['json_agg', 'auto', 'lateral'] as const)(
			'returns the posts of each author with %s',
			async (strategy) => {
				const orm = await blogOrm();
				const query = orm
					.select('authors')
					.withPlanOptions({ defaultIncludeStrategy: strategy })
					.columns(['id'])
					.include('posts', {
						select: { type: 'fields', fields: ['id'] },
						orderBy: [{ field: 'id', direction: 'asc' }],
					})
					.orderBy('id');
				expect(chosen(query)).toBe('json_agg');
				expect(await query.all()).toEqual(postsOfAuthors);
			},
		);

		// A lateral join gives one output row per related row, so an include that
		// holds a to-many relation takes json_agg at every level.
		describe.each(['json_agg', 'lateral'] as const)(
			'a to-many relation asked with %s',
			(strategy) => {
				const PLAN = { defaultIncludeStrategy: strategy };
				const ids = { type: 'fields', fields: ['id'] } as const;
				const byId = [{ field: 'id', direction: 'asc' }] as const;
				const lastFirst = [{ field: 'id', direction: 'desc' }] as const;

				it('limits and orders the rows of each parent, and gives [] for none', async () => {
					const orm = await blogOrm();
					const query = orm
						.select('posts')
						.withPlanOptions(PLAN)
						.columns(['id'])
						.include('comments', { limit: 2, orderBy: lastFirst })
						.orderBy('id');
					const rows = (await query.all()) as unknown as {
						id: number;
						comments: { id: number }[];
					}[];
					expect(
						rows.map((row) => [row.id, row.comments.map(({ id }) => id)]),
					).toEqual([
						[1, [9, 3]],
						[2, [10, 5]],
						[3, [8, 7]],
						[4, []],
						[5, []],
					]);
				});

				it('nests a to-many relation under another', async () => {
					const orm = await blogOrm();
					const query = orm
						.select('authors')
						.withPlanOptions(PLAN)
						.columns(['id'])
						.include('posts', {
							select: ids,
							orderBy: byId,
							include: [{ relation: 'comments', select: ids, orderBy: byId }],
						})
						.orderBy('id');
					expect(await query.all()).toEqual([
						{
							id: 1,
							posts: [
								{
									id: 1,
									comments: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 9 }],
								},
								{ id: 2, comments: [{ id: 4 }, { id: 5 }, { id: 10 }] },
								{ id: 4, comments: [] },
							],
						},
						{
							id: 2,
							posts: [
								{ id: 3, comments: [{ id: 6 }, { id: 7 }, { id: 8 }] },
								{ id: 5, comments: [] },
							],
						},
					]);
				});

				it('nests a to-many relation under a to-one relation', async () => {
					const orm = await blogOrm();
					const query = orm
						.select('posts')
						.withPlanOptions(PLAN)
						.columns(['id'])
						.include('author', {
							select: ids,
							include: [{ relation: 'posts', select: ids, orderBy: byId }],
						})
						.orderBy('id')
						.limit(3);
					expect(await query.all()).toEqual([
						{
							id: 1,
							author: { id: 1, posts: [{ id: 1 }, { id: 2 }, { id: 4 }] },
						},
						{
							id: 2,
							author: { id: 1, posts: [{ id: 1 }, { id: 2 }, { id: 4 }] },
						},
						{ id: 3, author: { id: 2, posts: [{ id: 3 }, { id: 5 }] } },
					]);
				});

				it('counts root rows in limit, offset and exists', async () => {
					const orm = await blogOrm();
					const read = () =>
						orm
							.select('authors')
							.withPlanOptions(PLAN)
							.columns(['id'])
							.include('posts', { select: ids, orderBy: byId });
					expect(await read().orderBy('id').limit(1).all()).toEqual([
						postsOfAuthors[0],
					]);
					expect(await read().orderBy('id').limit(1).offset(1).all()).toEqual([
						postsOfAuthors[1],
					]);
					expect(await read().offset(1).exists()).toBe(true);
					expect(await read().offset(2).exists()).toBe(false);
				});
			},
		);

		it('keeps lateral for a to-one include beside a to-many one', async () => {
			const orm = await blogOrm();
			const query = orm
				.select('posts')
				.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
				.columns(['id'])
				.include('author')
				.include('comments', {
					select: { type: 'fields', fields: ['id'] },
					orderBy: [{ field: 'id', direction: 'asc' }],
				})
				.where(eq('id', 3));
			expect(
				query
					.plan()
					.decisions.filter((d) => d.type === 'include-strategy')
					.map((d) => d.choice),
			).toEqual(['lateral', 'json_agg']);
			expect(await query.all()).toEqual([
				{ id: 3, author: BOB, comments: [{ id: 6 }, { id: 7 }, { id: 8 }] },
			]);
		});

		it('takes json_agg at every level when a relation asks for lateral', async () => {
			const hinted = schema({
				users: { id: { type: 'integer', primaryKey: true } },
				posts: {
					id: { type: 'integer', primaryKey: true },
					userId: ref('users', { inverse: 'posts' }),
				},
			});
			const relation = hinted.model.relations.get('posts.user');
			if (!relation) throw new Error('Missing posts.user relation');
			(relation as { includeStrategy?: string }).includeStrategy = 'lateral';
			const orm = createOrm({
				model: hinted.model,
				adapter: await getTestAdapter(),
			});
			const choices = (query: Parameters<typeof chosen>[0]) =>
				query
					.plan()
					.decisions.filter((d) => d.type === 'include-strategy')
					.map((d) => d.choice);
			expect(choices(orm.select('posts').include('user'))).toEqual(['lateral']);
			expect(
				choices(
					orm
						.select('posts')
						.include('user', { include: [{ relation: 'posts' }] }),
				),
			).toEqual(['json_agg', 'json_agg']);
		});

		it('refuses cte on a to-one include, chosen by the plan default', async () => {
			const orm = await blogOrm();
			const query = orm
				.select('posts')
				.withPlanOptions({ defaultIncludeStrategy: 'cte' })
				.include('author');
			expect(() => query.plan()).toThrow(CTE_REFUSAL('include[0](author)'));
		});

		it('refuses cte on a to-many include, chosen by the plan default', async () => {
			const orm = await blogOrm();
			const query = orm
				.select('authors')
				.withPlanOptions({ defaultIncludeStrategy: 'cte' })
				.include('posts');
			await expect(query.all()).rejects.toThrow(
				CTE_REFUSAL('include[0](posts)'),
			);
			await expect(query.all()).rejects.toBeInstanceOf(InvalidOperationError);
		});

		it('refuses cte chosen by the hint of a relation that is not recursive', async () => {
			const hinted = schema({
				users: { id: { type: 'integer', primaryKey: true }, name: 'string' },
				posts: {
					id: { type: 'integer', primaryKey: true },
					userId: ref('users'),
					title: 'string',
				},
			});
			const relation = hinted.model.relations.get('posts.user');
			if (!relation) throw new Error('Missing posts.user relation');
			(relation as { includeStrategy?: string }).includeStrategy = 'cte';
			const orm = createOrm({
				model: hinted.model,
				adapter: await getTestAdapter(),
			});
			expect(() => orm.select('posts').include('user').plan()).toThrow(
				"Invalid include: Include include[0](user) cannot use 'cte', the includeStrategy hint of relation 'user': only a recursive include reads its relation through a CTE. Change that hint.",
			);
		});
	});
});
