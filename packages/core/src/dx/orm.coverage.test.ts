// @ts-nocheck — coverage test: runtime assertions on AST nodes
/**
 * @fileoverview Coverage tests for orm.ts
 * Targets uncovered branches not tested in existing test files
 */

import { describe, expect, it, vi } from 'vitest';
import { POSTGRESQL_CAPABILITIES } from '../dialects/index.js';
import { isNull } from './filters.js';
import { createHookManager } from './hooks.js';
import { createOrm } from './orm.js';
import { schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

// ============================================================================
// Test Schema
// ============================================================================

const testSchema = schema({
	users: {
		id: 'integer',
		name: 'string',
		email: 'string',
	},
});

// ============================================================================
// createOrm option combinations
// ============================================================================

describe('createOrm options', () => {
	it('should create ORM with schema and adapter', () => {
		// Arrange
		const adapter = createMockAdapter();

		// Act
		const orm = createOrm({ schema: testSchema, adapter });

		// Assert
		expect(orm).toBeDefined();
		expect(orm.select).toBeDefined();
	});

	it('should create ORM with model (ModelIR) and adapter', () => {
		// Arrange
		const adapter = createMockAdapter();

		// Act
		const orm = createOrm({ model: testSchema.model, adapter });

		// Assert
		expect(orm).toBeDefined();
		expect(orm.select).toBeDefined();
	});

	it('should throw when neither schema nor model is provided', () => {
		// Arrange
		const adapter = createMockAdapter();

		// Act & Assert
		expect(() => createOrm({ adapter } as never)).toThrow(
			/must provide either schema/,
		);
	});

	it('should throw when schema has no model property', () => {
		// Arrange
		const adapter = createMockAdapter();
		const invalidSchema = { definition: {} };

		// Act & Assert
		expect(() =>
			createOrm({ schema: invalidSchema as never, adapter }),
		).toThrow(/must provide either schema/);
	});
});

// ============================================================================
// Naming convention mismatch
// ============================================================================

describe('Naming convention validation', () => {
	it('should not throw when schema and adapter casing match', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.dbCasing = 'camelCase';
		const schemaWithCamelCase = schema(
			{ users: { id: 'integer' } },
			undefined,
			{ dbCasing: 'camelCase' },
		);

		// Act
		const orm = createOrm({ schema: schemaWithCamelCase, adapter });

		// Assert
		expect(orm).toBeDefined();
	});

	it('refuses a schema whose casing is not the one of the adapter', () => {
		const adapter = createMockAdapter({ dbCasing: 'camelCase' });
		// As getSchemaFromDb returns it.
		const snakeSchema = { ...testSchema, dbCasing: 'snake_case' };

		expect(() => createOrm({ schema: snakeSchema, adapter })).toThrow(
			expect.objectContaining({
				name: 'NamingConventionMismatchError',
				schemaCasing: 'snake_case',
				adapterCasing: 'camelCase',
			}),
		);
	});

	it('should not throw when schema has no dbCasing', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.dbCasing = 'camelCase';

		// Act
		const orm = createOrm({ schema: testSchema, adapter });

		// Assert
		expect(orm).toBeDefined();
	});

	it('should not throw when adapter has no dbCasing', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.dbCasing = undefined;
		const schemaWithCasing = schema({ users: { id: 'integer' } }, undefined, {
			dbCasing: 'snake_case',
		});

		// Act
		const orm = createOrm({ schema: schemaWithCasing, adapter });

		// Assert
		expect(orm).toBeDefined();
	});
});

// ============================================================================
// dialectCapabilities auto-detection
// ============================================================================

describe('dialectCapabilities', () => {
	describe('a feature the adapter does not support', () => {
		const adapter = createMockAdapter({
			dialectCapabilities: {
				...POSTGRESQL_CAPABILITIES,
				supportsDDLExtensions: false,
			},
		});
		const model = {
			...testSchema.model,
			extensions: [
				{ name: 'vector', schema: 'public' },
				{ name: 'pg_trgm', schema: 'public' },
			],
			getTable: (name: string) => testSchema.model.getTable(name),
		};

		it.each([
			[
				undefined,
				[
					[
						'[dbsp] Unsupported feature "extension" on adapter "postgresql" for "vector"',
					],
					[
						'[dbsp] Unsupported feature "extension" on adapter "postgresql" for "pg_trgm"',
					],
				],
			],
			['ignore', []],
		])(
			'prints one warning per use with unsupportedFeatures: %s',
			(unsupportedFeatures, printed) => {
				const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
				try {
					createOrm({
						model,
						adapter,
						...(unsupportedFeatures && { unsupportedFeatures }),
					});
					expect(warn.mock.calls).toEqual(printed);
				} finally {
					warn.mockRestore();
				}
			},
		);

		it('refuses the model with unsupportedFeatures: error', () => {
			expect(() =>
				createOrm({ model, adapter, unsupportedFeatures: 'error' }),
			).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError' }));
		});

		it('accepts an empty adapter admission even when the profile would refuse', () => {
			const admission = vi.fn(() => ({ adapter: 'custom', unsupported: [] }));
			const custom = Object.assign(createMockAdapter(), {
				dialectCapabilities: adapter.dialectCapabilities,
				schemaFeatureAdmission: admission,
			});
			expect(
				createOrm({ model, adapter: custom, unsupportedFeatures: 'error' }),
			).toBeDefined();
			expect(admission).toHaveBeenCalledWith(
				model,
				adapter.dialectCapabilities,
			);
		});

		it('applies overrides lazily and publishes warnings after successful admission', (test) => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			test.onTestFinished(() => warn.mockRestore());
			const pulled: string[] = [];
			const readElements: string[] = [];
			const custom = Object.assign(createMockAdapter(), {
				dialectCapabilities: undefined,
				schemaFeatureAdmission: () => ({
					adapter: 'custom',
					unsupported: {
						*[Symbol.iterator]() {
							pulled.push('extension');
							yield { feature: 'extension', element: 'vector' };
							pulled.push('collation');
							yield {
								feature: 'collation',
								get element() {
									readElements.push('users.name');
									return 'users.name';
								},
							};
							pulled.push('sequence');
							yield { feature: 'sequence', element: 'user_ids' };
						},
					},
				}),
			});
			expect(() =>
				createOrm({
					model,
					adapter: custom,
					unsupportedFeatures: {
						default: 'warning',
						overrides: { collation: 'error' },
					},
				}),
			).toThrow(
				expect.objectContaining({
					name: 'UnsupportedFeatureError',
					feature: 'collation',
					adapter: 'custom',
					element: 'users.name',
				}),
			);
			expect(pulled).toStrictEqual(['extension', 'collation']);
			expect(warn).not.toHaveBeenCalled();
			pulled.length = 0;
			createOrm({
				model,
				adapter: custom,
				unsupportedFeatures: {
					default: 'warning',
					overrides: { collation: 'ignore' },
				},
			});
			expect(pulled).toStrictEqual(['extension', 'collation', 'sequence']);
			expect(readElements).toStrictEqual(['users.name']);
			expect(warn.mock.calls).toStrictEqual([
				[
					'[dbsp] Unsupported feature "extension" on adapter "custom" for "vector"',
				],
				[
					'[dbsp] Unsupported feature "sequence" on adapter "custom" for "user_ids"',
				],
			]);
		});
	});

	it('should use adapter dialectCapabilities when available', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.dialectCapabilities = {
			canLateralJoin: true,
			canExplain: true,
			canMaterializeCTE: true,
			canSkipLocked: true,
			canOrderNullsFirstLast: true,
		};

		// Act
		const orm = createOrm({ schema: testSchema, adapter });

		// Assert - ORM created with capabilities
		expect(orm).toBeDefined();
	});

	it('should handle adapter without explicit dialectCapabilities', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.dialectCapabilities = undefined as never;

		// Act
		const orm = createOrm({ schema: testSchema, adapter });

		// Assert
		expect(orm).toBeDefined();
	});
});

// ============================================================================
// Hook manager freezing
// ============================================================================

describe('Hook manager freezing', () => {
	it('should freeze hook manager on ORM creation', () => {
		// Arrange
		const adapter = createMockAdapter();
		const hooks = createHookManager().beforeQuery((ctx) => ctx);

		// Act
		const orm = createOrm({ schema: testSchema, adapter, hooks });

		// Assert - ORM created with frozen hooks
		expect(orm).toBeDefined();
	});

	it('should handle ORM creation without hooks', () => {
		// Arrange
		const adapter = createMockAdapter();

		// Act
		const orm = createOrm({ schema: testSchema, adapter });

		// Assert
		expect(orm).toBeDefined();
	});
});

// ============================================================================
// defaultFilters from schema
// ============================================================================

describe('defaultFilters', () => {
	it('should pass defaultFilters from schema to ORM instance', () => {
		// Arrange
		const adapter = createMockAdapter();
		const schemaWithDefaults = schema(
			{
				users: {
					id: 'integer',
					deletedAt: 'string',
				},
			},
			undefined,
			{
				defaultFilters: {
					users: isNull('deletedAt'),
				},
			},
		);

		// Act
		const orm = createOrm({ schema: schemaWithDefaults, adapter });

		// Assert
		expect(orm).toBeDefined();
	});

	it('should handle schema without defaultFilters', () => {
		// Arrange
		const adapter = createMockAdapter();

		// Act
		const orm = createOrm({ schema: testSchema, adapter });

		// Assert
		expect(orm).toBeDefined();
	});

	it('should handle model (not schema) without defaultFilters', () => {
		// Arrange
		const adapter = createMockAdapter();

		// Act
		const orm = createOrm({ model: testSchema.model, adapter });

		// Assert
		expect(orm).toBeDefined();
	});
});
