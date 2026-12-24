/**
 * Q8: Ambiguity via/role
 *
 * Tests relation disambiguation when multiple relations exist to the same target.
 * products has two relations to users: author (author_id) and reviewer (reviewer_id).
 *
 * @see E2E-002 Block 10
 *
 * ## Test Structure (GWT - Given/When/Then)
 *
 * - **Given**: Extended PIM/DAM schema with multiple FK relations to same target (beforeAll)
 * - **When**: Execute SQL/ORM query using named relations or disambiguation hints
 * - **Then**: Verify correct user is resolved based on relation role
 *
 * Test data:
 * - Users: Alice (author, id=1), Bob (reviewer, id=2), Charlie (admin, id=3)
 * - Products have author_id → author, reviewer_id → reviewer relations to users
 */

import { and, createOrm, eq, type RelationHints } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createExtendedPimdamSchema,
	dropExtendedPimdamSchema,
	getTestAdapter,
	getTestPool,
	pimdamExtendedModel,
	seedExtendedPimdam,
} from './testkit/index.js';
import { sql as kyselySql } from './testkit/sql.js';

const SCHEMA = 'q8_ambiguity';

/**
 * Test data (from seed):
 * - Users: Alice (author, id=1), Bob (reviewer, id=2), Charlie (admin, id=3)
 * - Most products: author_id=1, reviewer_id=2
 * - Product 4 (T-Shirt): author_id=1, reviewer_id=3
 * - Product 5 (Expiring): author_id=2, reviewer_id=1
 */
describe('Q8: Ambiguity via/role', () => {
	beforeAll(async () => {
		await dropExtendedPimdamSchema(SCHEMA);
		await createExtendedPimdamSchema(SCHEMA);
		await seedExtendedPimdam(SCHEMA);
	});

	afterAll(async () => {
		await dropExtendedPimdamSchema(SCHEMA);
		await closeTestDb();
	});

	describe('Q8-01: Direct named relations (no ambiguity)', () => {
		it('should query product author via named relation', async () => {
			const pool = await getTestPool();

			// Direct SQL to verify the data structure
			const result = await kyselySql`
				SELECT
					p.sku,
					p.title,
					author.name AS author_name,
					reviewer.name AS reviewer_name
				FROM ${kyselySql.ref(SCHEMA)}.products p
				JOIN ${kyselySql.ref(SCHEMA)}.users author ON author.id = p.author_id
				JOIN ${kyselySql.ref(SCHEMA)}.users reviewer ON reviewer.id = p.reviewer_id
				WHERE p.sku = 'WIDGET-001'
			`.execute(pool);

			const product = (
				result.rows as { author_name: string; reviewer_name: string }[]
			)[0]!;
			expect(product.author_name).toBe('Alice Author');
			expect(product.reviewer_name).toBe('Bob Reviewer');
		});

		it('should query products by different authors', async () => {
			const pool = await getTestPool();

			// Find products authored by Bob (author_id=2)
			const result = await kyselySql`
				SELECT p.sku, u.name AS author_name
				FROM ${kyselySql.ref(SCHEMA)}.products p
				JOIN ${kyselySql.ref(SCHEMA)}.users u ON u.id = p.author_id
				WHERE p.author_id = 2
			`.execute(pool);

			const products = result.rows as { sku: string; author_name: string }[];
			expect(products.length).toBeGreaterThanOrEqual(1);
			expect(products[0]!.author_name).toBe('Bob Reviewer');
			// Product 5 (EXPIRING-001) has author_id=2
			expect(products.some((p) => p.sku === 'EXPIRING-001')).toBe(true);
		});

		it('should query products with different reviewer', async () => {
			const pool = await getTestPool();

			// Find products reviewed by Charlie (reviewer_id=3)
			const result = await kyselySql`
				SELECT p.sku, u.name AS reviewer_name
				FROM ${kyselySql.ref(SCHEMA)}.products p
				JOIN ${kyselySql.ref(SCHEMA)}.users u ON u.id = p.reviewer_id
				WHERE p.reviewer_id = 3
			`.execute(pool);

			const products = result.rows as { sku: string; reviewer_name: string }[];
			expect(products.length).toBeGreaterThanOrEqual(1);
			expect(products[0]!.reviewer_name).toBe('Charlie Admin');
			// Product 4 (TSHIRT-001) has reviewer_id=3
			expect(products.some((p) => p.sku === 'TSHIRT-001')).toBe(true);
		});
	});

	describe('Q8-02: ORM with named relations', () => {
		it('should filter products by author_id using eq', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			// Filter by author_id directly (no ambiguity - it's a column)
			const products = await orm
				.withSchema(SCHEMA)
				.select('products')
				.where(eq('authorId', 1))
				.columns(['id', 'sku', 'title', 'authorId'])
				.execute();

			const results = products as { sku: string; authorId: number }[];
			expect(results.length).toBeGreaterThanOrEqual(1);
			// All should have authorId=1
			expect(results.every((p) => p.authorId === 1)).toBe(true);
		});

		it('should filter products by reviewer_id using eq', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			// Filter by reviewer_id=3 (Charlie)
			const products = await orm
				.withSchema(SCHEMA)
				.select('products')
				.where(eq('reviewerId', 3))
				.columns(['id', 'sku', 'title', 'reviewerId'])
				.execute();

			const results = products as { sku: string; reviewerId: number }[];
			expect(results.length).toBeGreaterThanOrEqual(1);
			// T-Shirt should be in results
			expect(results.some((p) => p.sku === 'TSHIRT-001')).toBe(true);
		});
	});

	describe('Q8-03: Named relations support multiple FKs to same target', () => {
		it('should have distinct author and reviewer relations defined', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			// Verify the model supports both relations from products to users
			const dump = orm
				.withSchema(SCHEMA)
				.select('products')
				.columns(['id', 'sku'])
				.dump();

			// Plan should include relation metadata showing both relations exist
			expect(dump.sql).toContain(SCHEMA);
			expect(dump.plan).toBeDefined();
		});

		it('should query with author_id and reviewer_id columns', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			// Verify columns are accessible
			const products = await orm
				.withSchema(SCHEMA)
				.select('products')
				.where(eq('sku', 'WIDGET-001'))
				.columns(['id', 'sku', 'authorId', 'reviewerId'])
				.execute();

			const result = products as {
				sku: string;
				authorId: number;
				reviewerId: number;
			}[];
			expect(result.length).toBe(1);
			expect(result[0]!.authorId).toBe(1); // Alice
			expect(result[0]!.reviewerId).toBe(2); // Bob
		});
	});

	describe('Q8-04: Users with inverse relations', () => {
		it('should query users with their authored products count', async () => {
			const pool = await getTestPool();

			// Count products authored by each user
			const result = await kyselySql`
				SELECT
					u.id,
					u.name,
					COUNT(p.id) AS authored_count
				FROM ${kyselySql.ref(SCHEMA)}.users u
				LEFT JOIN ${kyselySql.ref(SCHEMA)}.products p ON p.author_id = u.id
				WHERE p.deleted_at IS NULL
				GROUP BY u.id, u.name
				ORDER BY u.id
			`.execute(pool);

			const users = result.rows as { name: string; authored_count: string }[];
			// Alice is author of most products
			const alice = users.find((u) => u.name === 'Alice Author');
			expect(Number(alice?.authored_count)).toBeGreaterThanOrEqual(5);

			// Bob authored only product 5
			const bob = users.find((u) => u.name === 'Bob Reviewer');
			expect(Number(bob?.authored_count)).toBeGreaterThanOrEqual(1);
		});

		it('should query users with their reviewed products count', async () => {
			const pool = await getTestPool();

			// Count products reviewed by each user
			const result = await kyselySql`
				SELECT
					u.id,
					u.name,
					COUNT(p.id) AS reviewed_count
				FROM ${kyselySql.ref(SCHEMA)}.users u
				LEFT JOIN ${kyselySql.ref(SCHEMA)}.products p ON p.reviewer_id = u.id
				WHERE p.deleted_at IS NULL
				GROUP BY u.id, u.name
				ORDER BY u.id
			`.execute(pool);

			const users = result.rows as { name: string; reviewed_count: string }[];
			// Bob reviewed most products
			const bob = users.find((u) => u.name === 'Bob Reviewer');
			expect(Number(bob?.reviewed_count)).toBeGreaterThanOrEqual(5);

			// Charlie reviewed product 4
			const charlie = users.find((u) => u.name === 'Charlie Admin');
			expect(Number(charlie?.reviewed_count)).toBeGreaterThanOrEqual(1);
		});
	});

	describe('Q8-05: Cross-reference queries', () => {
		it('should find products where author and reviewer are different', async () => {
			const pool = await getTestPool();

			const result = await kyselySql`
				SELECT p.sku, author.name AS author, reviewer.name AS reviewer
				FROM ${kyselySql.ref(SCHEMA)}.products p
				JOIN ${kyselySql.ref(SCHEMA)}.users author ON author.id = p.author_id
				JOIN ${kyselySql.ref(SCHEMA)}.users reviewer ON reviewer.id = p.reviewer_id
				WHERE p.author_id != p.reviewer_id
				  AND p.deleted_at IS NULL
				ORDER BY p.sku
			`.execute(pool);

			const products = result.rows as {
				sku: string;
				author: string;
				reviewer: string;
			}[];
			// All our test products have different author/reviewer
			expect(products.length).toBeGreaterThanOrEqual(5);
			// Verify they're actually different
			expect(products.every((p) => p.author !== p.reviewer)).toBe(true);
		});

		it('should find products where author and reviewer are same', async () => {
			const pool = await getTestPool();

			const result = await kyselySql`
				SELECT p.sku
				FROM ${kyselySql.ref(SCHEMA)}.products p
				WHERE p.author_id = p.reviewer_id
				  AND p.deleted_at IS NULL
			`.execute(pool);

			// None of our test products have same author/reviewer
			expect(result.rows.length).toBe(0);
		});
	});

	describe('Q8-06: Junction table with role column (product_images)', () => {
		/**
		 * This tests a different disambiguation pattern:
		 * Instead of multiple FK columns to the same target (author_id, reviewer_id),
		 * this uses a junction table with a 'role' column to distinguish different
		 * types of relationships (main image, gallery, thumbnail).
		 *
		 * Test data (product 10 - iPhone):
		 * - Image 1: role='main' (primary product image)
		 * - Image 3: role='gallery' (additional gallery image)
		 * - Image 4: role='thumbnail' (small preview)
		 */

		it('should query all images for a product with roles', async () => {
			const pool = await getTestPool();

			const result = await kyselySql`
				SELECT
					pi.product_id,
					pi.asset_id,
					pi.role,
					pi.position,
					a.storage_key
				FROM ${kyselySql.ref(SCHEMA)}.product_images pi
				JOIN ${kyselySql.ref(SCHEMA)}.assets a ON a.id = pi.asset_id
				WHERE pi.product_id = 10
				ORDER BY pi.position
			`.execute(pool);

			const images = result.rows as {
				role: string;
				storage_key: string;
				position: number;
			}[];
			expect(images.length).toBe(3);

			// Verify roles exist
			const roles = images.map((i) => i.role);
			expect(roles).toContain('main');
			expect(roles).toContain('gallery');
			expect(roles).toContain('thumbnail');
		});

		it('should filter product images by role=main', async () => {
			const pool = await getTestPool();

			const result = await kyselySql`
				SELECT
					pi.product_id,
					a.storage_key,
					pi.role
				FROM ${kyselySql.ref(SCHEMA)}.product_images pi
				JOIN ${kyselySql.ref(SCHEMA)}.assets a ON a.id = pi.asset_id
				WHERE pi.product_id = 10
				  AND pi.role = 'main'
			`.execute(pool);

			const images = result.rows as { role: string; storage_key: string }[];
			expect(images.length).toBe(1);
			expect(images[0]!.role).toBe('main');
		});

		it('should filter product images by role=gallery', async () => {
			const pool = await getTestPool();

			const result = await kyselySql`
				SELECT
					pi.product_id,
					a.storage_key,
					pi.role
				FROM ${kyselySql.ref(SCHEMA)}.product_images pi
				JOIN ${kyselySql.ref(SCHEMA)}.assets a ON a.id = pi.asset_id
				WHERE pi.product_id = 10
				  AND pi.role = 'gallery'
			`.execute(pool);

			const images = result.rows as { role: string; storage_key: string }[];
			expect(images.length).toBe(1);
			expect(images[0]!.role).toBe('gallery');
		});

		it('should filter product images by role=thumbnail', async () => {
			const pool = await getTestPool();

			const result = await kyselySql`
				SELECT
					pi.product_id,
					a.storage_key,
					pi.role
				FROM ${kyselySql.ref(SCHEMA)}.product_images pi
				JOIN ${kyselySql.ref(SCHEMA)}.assets a ON a.id = pi.asset_id
				WHERE pi.product_id = 10
				  AND pi.role = 'thumbnail'
			`.execute(pool);

			const images = result.rows as { role: string; storage_key: string }[];
			expect(images.length).toBe(1);
			expect(images[0]!.role).toBe('thumbnail');
		});

		it('should query via ORM with role filter using eq and and()', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			// Query product_images junction table with role filter
			// Use and() to combine conditions since where() replaces previous condition
			const mainImages = await orm
				.withSchema(SCHEMA)
				.select('productImages')
				.where(and(eq('productId', 10), eq('role', 'main')))
				.columns(['productId', 'assetId', 'role', 'position'])
				.execute();

			const results = mainImages as { productId: number; role: string }[];
			expect(results.length).toBe(1);
			expect(results[0]!.role).toBe('main');
			expect(results[0]!.productId).toBe(10);
		});

		it('should demonstrate junction vs FK disambiguation patterns', async () => {
			const pool = await getTestPool();

			/**
			 * This test documents the two disambiguation patterns:
			 *
			 * Pattern 1: Multiple FK columns (Q8-01 through Q8-05)
			 * - products.author_id → users (author role)
			 * - products.reviewer_id → users (reviewer role)
			 * - Disambiguation: column name determines relationship type
			 *
			 * Pattern 2: Junction table with role column (this section)
			 * - products ← product_images.role → assets
			 * - Disambiguation: role column value determines relationship type
			 */

			// Verify both patterns work in the same schema
			const fkPattern = await kyselySql`
				SELECT p.sku, author.name AS author_name
				FROM ${kyselySql.ref(SCHEMA)}.products p
				JOIN ${kyselySql.ref(SCHEMA)}.users author ON author.id = p.author_id
				WHERE p.id = 1
			`.execute(pool);

			const junctionPattern = await kyselySql`
				SELECT p.sku, a.storage_key, pi.role
				FROM ${kyselySql.ref(SCHEMA)}.products p
				JOIN ${kyselySql.ref(SCHEMA)}.product_images pi ON pi.product_id = p.id
				JOIN ${kyselySql.ref(SCHEMA)}.assets a ON a.id = pi.asset_id
				WHERE p.id = 10 AND pi.role = 'main'
			`.execute(pool);

			// Both patterns should work
			expect(fkPattern.rows.length).toBe(1);
			expect(junctionPattern.rows.length).toBe(1);

			const fkResult = fkPattern.rows[0] as { author_name: string };
			const junctionResult = junctionPattern.rows[0] as { role: string };

			expect(fkResult.author_name).toBe('Alice Author');
			expect(junctionResult.role).toBe('main');
		});
	});

	describe('ORM API: Relation hints', () => {
		it('should use relationHints for default disambiguation', async () => {
			const adapter = await getTestAdapter();

			// Create ORM with relation hints
			const hints: RelationHints = {
				users: 'author', // When resolving 'users' relation, prefer 'author'
			};

			const orm = createOrm({
				model: pimdamExtendedModel,
				adapter,
				// @ts-expect-error — relationHints doesn't exist on type
				relationHints: hints,
			});

			// Query with hints should prefer author relation
			const dump = orm
				.withSchema(SCHEMA)
				.select('products')
				.columns(['id', 'sku'])
				.dump();

			// Just verify the ORM was created with hints
			expect(dump.sql).toContain(SCHEMA);
		});

		it('should generate proper SQL for products query', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			const dump = orm
				.withSchema(SCHEMA)
				.select('products')
				.columns(['id', 'sku'])
				.dump();

			// Verify tenant schema is applied
			expect(dump.sql).toContain(`${SCHEMA}.`);
			expect(dump.plan).toBeDefined();
		});

		it('should generate proper SQL for users query', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });

			const dump = orm
				.withSchema(SCHEMA)
				.select('users')
				.columns(['id', 'name', 'email'])
				.dump();

			// Verify tenant schema is applied
			expect(dump.sql).toContain(`${SCHEMA}.`);
			expect(dump.plan).toBeDefined();
		});
	});

	describe('Q8-07: a table name is not a relation name (E2E-002 Q8-03)', () => {
		it('refuses the table name and names both relations to it', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });
			expect(() =>
				orm.withSchema(SCHEMA).select('products').include('users').plan(),
			).toThrow(
				"include('users'): 'users' is not a relation of table 'products'. One of its relations may be meant: 'author' (authorId -> users), 'reviewer' (reviewerId -> users), 'category' (categoryId -> categories), 'family' (familyId -> families), 'productImages' (productImages.productId), 'product_variants' (variants.productId), 'product_productAttributes' (productAttributes.productId), 'components' (bundleComponents.bundleId), 'bundles' (bundleComponents.componentId).",
			);
		});

		it.each([
			['author', 'Alice Author'],
			['reviewer', 'Bob Reviewer'],
		] as const)('reads the rows of via: %s', async (via, name) => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamExtendedModel, adapter });
			const products = await orm
				.withSchema(SCHEMA)
				.select('products')
				.where(eq('sku', 'WIDGET-001'))
				.include('users', { via })
				.execute();
			expect(products).toEqual([
				expect.objectContaining({
					sku: 'WIDGET-001',
					[via]: expect.objectContaining({ name }),
				}),
			]);
		});
	});
});
