/**
 * @module dx/orm-options.test
 * Tests for global ORM options (NQL-ALIGN Block 3).
 *
 * Tests verify that maxDepth, maxTableHops, and maxNestedCase options
 * are correctly accepted and propagated through the ORM.
 */

import { describe, expect, it } from 'vitest';
import { plan } from '../planner.js';
import { ErrorCode, Errors } from './errors.js';
import { createOrm } from './orm.js';
import { schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

/**
 * Minimal schema for testing options propagation.
 */
const testSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
});

describe('options of the automatic relation choice', () => {
	it('are absent from the types, with their error code and helpers', () => {
		const options = { schema: testSchema, adapter: createMockAdapter() };
		const orm = createOrm(options);
		const query = orm.select('users');
		// @ts-expect-error -- a relation is never chosen automatically
		createOrm({ ...options, strictMode: true });
		// @ts-expect-error -- `via` or the relation's name replaces it
		createOrm({ ...options, planOptions: { disambiguate: {} } });
		// @ts-expect-error -- `via` or the relation's name replaces it
		query.withPlanOptions({ disambiguate: {} });
		const intent = { type: 'select', from: 'users' } as const;
		// @ts-expect-error -- `via` or the relation's name replaces it
		plan(intent, testSchema.model, { disambiguate: {} });
		expect(orm).not.toHaveProperty('strictMode');
		// @ts-expect-error -- absent from the ORM's type as well
		expect(orm.strictMode).toBeUndefined();
		expect(query).not.toHaveProperty('withStrictMode');
		// @ts-expect-error -- absent from the builder's type as well
		expect(query.withStrictMode).toBeUndefined();
		expect(ErrorCode).not.toHaveProperty('AMBIGUOUS_RELATION');
		expect(Errors).not.toHaveProperty('ambiguousRelation');
		expect(Errors).not.toHaveProperty('isAmbiguousRelation');
	});
});

describe('compileCache limits', () => {
	it('rejects an invalid bound without reading accessors or proxies', () => {
		const create = (compileCache: unknown) =>
			createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
				compileCache: compileCache as never,
			});
		let effects = 0;
		const accessor = {
			get maxBytes() {
				effects++;
				return 1;
			},
		};
		const proxy = new Proxy(
			{},
			{
				ownKeys() {
					effects++;
					return [];
				},
				getPrototypeOf() {
					effects++;
					return null;
				},
				getOwnPropertyDescriptor() {
					effects++;
					return undefined;
				},
				get() {
					effects++;
					return undefined;
				},
				has() {
					effects++;
					return false;
				},
			},
		);
		for (const value of [
			{ maxEntries: 0 },
			{ maxEntries: 1.5 },
			{ maxEntries: NaN },
			{ maxEntries: '10' },
			{ maxBytes: 0 },
			{ maxBytes: '1' },
			{ maxBytes: 2 ** 53 },
			{ maxEntryBytes: 1.5 },
			{ maxEntryBytes: -1 },
			null,
			{ maxEntries: 5, extra: 1 },
			{ maxSize: 1 },
			'yes',
			Object.create({ maxBytes: 1 }),
			proxy,
			accessor,
		]) {
			let error: unknown;
			try {
				create(value);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(TypeError);
			expect((error as Error).message).toContain('compileCache');
		}
		expect(effects).toBe(0);
		for (const value of [
			{},
			{ maxBytes: undefined },
			{ maxBytes: 1, maxEntryBytes: 65_536, maxEntries: 1 },
		]) {
			expect(() => create(value)).not.toThrow();
		}
	});
});

describe('NQL-ALIGN Block 3: Global ORM Options', () => {
	describe('options acceptance', () => {
		it('should accept maxDepth option in createOrm', () => {
			// Arrange & Act - should not throw
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
				maxDepth: 5,
			});

			// Assert - ORM is created successfully
			expect(orm).toBeDefined();
			expect(orm.select).toBeDefined();
		});

		it('should accept maxTableHops option in createOrm', () => {
			// Arrange & Act - should not throw
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
				maxTableHops: 3,
			});

			// Assert - ORM is created successfully
			expect(orm).toBeDefined();
			expect(orm.select).toBeDefined();
		});

		it('should accept maxNestedCase option in createOrm', () => {
			// Arrange & Act - should not throw
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
				maxNestedCase: 8,
			});

			// Assert - ORM is created successfully
			expect(orm).toBeDefined();
			expect(orm.select).toBeDefined();
		});

		it('should accept all global options together', () => {
			// Arrange & Act - should not throw
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
				maxDepth: 15,
				maxTableHops: 7,
				maxNestedCase: 12,
			});

			// Assert - ORM is created successfully with all options
			expect(orm).toBeDefined();
			expect(orm.select).toBeDefined();
		});
	});

	describe('options with other settings', () => {
		it('should work with several limits', () => {
			// Arrange & Act
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
				maxDepth: 10,
				maxTableHops: 5,
				maxNestedCase: 10,
			});

			// Assert
			expect(orm).toBeDefined();
		});

		it('should work without any options (uses defaults)', () => {
			// Arrange & Act - no options provided
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: testSchema,
			});

			// Assert - ORM uses default values internally
			expect(orm).toBeDefined();
			expect(orm.select).toBeDefined();
		});
	});
});
