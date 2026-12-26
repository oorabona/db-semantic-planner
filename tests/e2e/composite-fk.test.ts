import { createOrm, eq, exists, nqlRaw } from '@dbsp/core';
import { compile } from '@dbsp/nql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	compositeFkModel,
	createCompositeFkSchema,
	dropCompositeFkSchema,
	getTestAdapter,
	seedCompositeFkData,
} from './testkit/index.js';

const SCHEMA = 'composite_fk_e2e';

beforeAll(async () => {
	await dropCompositeFkSchema(SCHEMA);
	await createCompositeFkSchema(SCHEMA);
	await seedCompositeFkData(SCHEMA);
});

afterAll(async () => {
	await dropCompositeFkSchema(SCHEMA);
	await closeTestDb();
});

// Top-level result labels map back to the logical ModelIR keys (orderId and
// tenantId). Nested json_agg items keep their raw to_jsonb DB names.
function orderKey(row: { orderId: number; tenantId: number }): string {
	return `${row.orderId}:${row.tenantId}`;
}

describe('Composite FK correlation', () => {
	it('include() hydrates only rows matching the full composite key', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: compositeFkModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('orders')
			.include('items')
			.columns(['orderId', 'tenantId', 'status'])
			.execute()) as unknown as Array<{
			orderId: number;
			tenantId: number;
			status: string;
			items: Array<{ sku: string }>;
		}>;

		const skusByOrder = new Map(
			rows.map((row) => [
				orderKey(row),
				row.items.map((item) => item.sku).sort(),
			]),
		);

		expect(skusByOrder.get('100:1')).toEqual(['sku-a', 'sku-b']);
		expect(skusByOrder.get('100:2')).toEqual(['sku-c']);
		expect(skusByOrder.get('101:1')).toEqual(['sku-a']);
	});

	it('exists() filters on the full composite key', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: compositeFkModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('orders')
			.where(exists('items', { where: eq('sku', 'sku-a') }))
			.columns(['orderId', 'tenantId'])
			.execute()) as unknown as Array<{ orderId: number; tenantId: number }>;

		expect(rows.map(orderKey).sort()).toEqual(['100:1', '101:1']);
	});

	it('binding relation columns resolve through the full composite key', async () => {
		const adapter = await getTestAdapter();
		const compiled = compile(
			`order_items | select id, orderId, tenantId, sku | bind projected_items
projected_items | select id, sku, order.status`,
			compositeFkModel,
		);
		if (!compiled.success || !compiled.ast) {
			throw new Error(
				`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
			);
		}

		const query = adapter.compile(compiled.ast, {
			model: compositeFkModel,
			schemaName: SCHEMA,
		});
		const rows = (await adapter.execute(query)) as Array<{
			id: number;
			sku: string;
			'order.status': string;
		}>;

		const statusByItem = new Map(
			rows.map((row) => [row.id, row['order.status']]),
		);

		expect(statusByItem.get(1)).toBe('tenant-1-open');
		expect(statusByItem.get(2)).toBe('tenant-1-open');
		expect(statusByItem.get(3)).toBe('tenant-2-open');
		expect(statusByItem.get(4)).toBe('tenant-1-review');
	});

	it.each(['order_items', 'orders', 'b'])(
		'includes the relation of a binding by both keys that it renames: %s',
		async (name) => {
			const orm = createOrm({
				model: compositeFkModel,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			// Orders 100 of the two tenants differ only by the second key.
			if (name !== 'orders') {
				const items =
					(await orm.nql`${nqlRaw(`order_items | select id, orderId as ownOrder, tenantId as ownTenant | bind ${name}
${name} | select id, order.* | order by id`)}`.all()) as Array<{
						id: number;
						order: { status: string };
					}>;
				expect(items.map((item) => [item.id, item.order.status])).toEqual([
					[1, 'tenant-1-open'],
					[2, 'tenant-1-open'],
					[3, 'tenant-2-open'],
					[4, 'tenant-1-review'],
				]);
			}
			if (name !== 'order_items') {
				const orders =
					(await orm.nql`${nqlRaw(`orders | select orderId as ownOrder, tenantId as ownTenant | bind ${name}
${name} | select ownOrder, ownTenant, items.* | order by ownTenant, ownOrder`)}`.all()) as Array<{
						ownOrder: number;
						ownTenant: number;
						items: Array<{ sku: string }>;
					}>;
				expect(
					orders.map((order) => [
						order.ownTenant,
						order.ownOrder,
						order.items.map((item) => item.sku).sort(),
					]),
				).toEqual([
					[1, 100, ['sku-a', 'sku-b']],
					[1, 101, ['sku-a']],
					[2, 100, ['sku-c']],
				]);
			}
		},
	);

	it('reads a relation of a grouped binding only when its whole key is grouped (#2178)', async () => {
		const orm = createOrm({
			model: compositeFkModel,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const bind =
			'order_items | select id, orderId as ownOrder, tenantId as ownTenant | bind b\n';
		for (const read of ['order.status', 'order.*']) {
			expect(() =>
				orm.nql`${nqlRaw(`${bind}b | group by ownOrder | select ownOrder, count(*) as n, ${read}`)}`.dump(),
			).toThrow(
				"'order' of the binding 'b' is read by 'ownTenant', which is not in the group by. Add ownTenant to the group by.",
			);
		}
		const rows =
			(await orm.nql`${nqlRaw(`${bind}b | group by ownOrder, ownTenant | select ownOrder, ownTenant, count(*) as n, order.status | order by ownTenant, ownOrder`)}`.all()) as Array<{
				ownOrder: number;
				ownTenant: number;
				n: bigint;
				'order.status': string;
			}>;
		expect(
			rows.map((row) => [
				row.ownTenant,
				row.ownOrder,
				row.n,
				row['order.status'],
			]),
		).toEqual([
			[1, 100, 2n, 'tenant-1-open'],
			[1, 101, 1n, 'tenant-1-review'],
			[2, 100, 1n, 'tenant-2-open'],
		]);
	});
});
