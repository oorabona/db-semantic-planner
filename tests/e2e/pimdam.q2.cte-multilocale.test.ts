/**
 * Q2: Products with approved images in BOTH FR and EN
 *
 * Two conditions read the same relation.
 */

import { and, createOrm, eq, exists } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createPimdamSchema,
	dropPimdamSchema,
	getTestAdapter,
	pimdamModel,
	seedAcmeTenant,
	seedGlobexTenant,
} from './testkit/index.js';

describe('Q2: Products with approved FR AND EN images', () => {
	beforeAll(async () => {
		await dropPimdamSchema('acme');
		await dropPimdamSchema('globex');
		await createPimdamSchema('acme');
		await createPimdamSchema('globex');
		await seedAcmeTenant();
		await seedGlobexTenant();
	});

	afterAll(async () => {
		await dropPimdamSchema('acme');
		await dropPimdamSchema('globex');
		await closeTestDb();
	});

	/**
	 * Build the Q2 query: products with approved FR main image AND approved EN main image
	 */
	const buildQ2Query = (orm: ReturnType<typeof createOrm>, tenant: string) =>
		orm
			.withSchema(tenant)
			.select('products')
			.where(
				and(
					exists('productImages', {
						where: and(
							eq('locale', 'FR'),
							eq('isMain', true),
							eq('status', 'approved'),
						),
					}),
					exists('productImages', {
						where: and(
							eq('locale', 'EN'),
							eq('isMain', true),
							eq('status', 'approved'),
						),
					}),
				),
			)
			.columns(['id', 'sku']);

	it('names no CTE in the plan, as the SQL has none (#2182)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: pimdamModel, adapter });

		const { plan, sql } = buildQ2Query(orm, 'acme').dump();

		expect(sql).toBe(
			'SELECT products.id, products.sku FROM acme.products WHERE EXISTS (SELECT 1 FROM acme.product_images AS "productImages_exists_0" WHERE products.id = "productImages_exists_0".product_id AND "productImages_exists_0".locale = $1 AND "productImages_exists_0".is_main = $2 AND "productImages_exists_0".status = $3) AND EXISTS (SELECT 1 FROM acme.product_images AS "productImages_exists_1" WHERE products.id = "productImages_exists_1".product_id AND "productImages_exists_1".locale = $4 AND "productImages_exists_1".is_main = $5 AND "productImages_exists_1".status = $6)',
		);
		expect(plan!.ctes).toEqual([]);
		expect(plan!.decisions.map(({ type }) => type)).toEqual([
			'filter-strategy',
			'filter-strategy',
		]);
	});

	describe('execute() results', () => {
		it('should return only products with BOTH FR and EN approved main images (Acme)', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const products = await buildQ2Query(orm, 'acme').execute();

			// Acme: Only PROD-001 has both FR and EN approved main images
			expect(products).toHaveLength(1);
			expect(products[0]).toMatchObject({ sku: 'PROD-001' });
		});

		it('should return different results per tenant (Globex)', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const products = await buildQ2Query(orm, 'globex').execute();

			// Globex: Only GLX-001 has both FR and EN approved main images
			expect(products).toHaveLength(1);
			expect(products[0]).toMatchObject({ sku: 'GLX-001' });
		});

		it('should return deterministic results with multiple executions', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: pimdamModel, adapter });

			const query = buildQ2Query(orm, 'acme');

			const result1 = await query.execute();
			const result2 = await query.execute();

			expect(result1).toEqual(result2);
		});
	});
});
