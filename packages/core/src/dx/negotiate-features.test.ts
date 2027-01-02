import type {
	DDLFeature,
	EnumIR,
	FeatureBehaviorConfig,
	ModelIR,
	SequenceIR,
	TableIR,
	UnsupportedFeatureBehavior,
} from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { ModelIRImpl } from '../model-impl.js';
import { DEFAULT_FEATURE_CHECKERS } from './feature-checkers.js';
import {
	applySchemaFeaturePolicy,
	UnsupportedFeatureError,
	unsupportedSchemaFeatures,
} from './negotiate-features.js';

// ============================================================================
// Test helpers
// ============================================================================

/** Minimal table with no FK, index, check, or partition features */
const MINIMAL_TABLE: TableIR = {
	name: 'users',
	columns: [{ name: 'id', type: 'number', nullable: false }],
	foreignKeys: [],
	indexes: [],
};

/** Build a ModelIR with no relations and an optional overrides map */
function makeModel(
	tables: Map<string, TableIR>,
	opts?: {
		enums?: Map<string, EnumIR>;
		extensions?: ModelIR['extensions'];
		sequences?: Map<string, SequenceIR>;
	},
): ModelIR {
	return new ModelIRImpl(
		tables,
		new Map(),
		opts?.enums,
		opts?.extensions,
		opts?.sequences,
	);
}

const EVERY_FEATURE = DEFAULT_FEATURE_CHECKERS.map(({ feature }) => feature);

/** What an adapter without these features gives for a schema. */
function negotiate(
	model: ModelIR,
	missing: readonly DDLFeature[],
	behavior: UnsupportedFeatureBehavior | FeatureBehaviorConfig = 'warning',
) {
	return applySchemaFeaturePolicy(
		{
			adapter: 'test-adapter',
			unsupported: unsupportedSchemaFeatures(model, missing),
		},
		behavior,
	);
}

// ============================================================================
// SC-04: Default warning mode
// ============================================================================

describe('the report and the policy of the features of a schema', () => {
	describe('SC-04: warning mode (default)', () => {
		it('should emit a warning for an unsupported enum type', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([
					['status', { name: 'status', values: ['active', 'inactive'] }],
				]),
			});
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('enum');
			expect(result.warnings[0]!.adapter).toBe('test-adapter');
			expect(result.warnings[0]!.element).toBe('status');
			expect(result.warnings[0]!.message).toContain('"enum"');
			expect(result.warnings[0]!.message).toContain('"test-adapter"');
		});

		it('should default to warning behavior when behavior param is omitted', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				extensions: [{ name: 'pgvector', schema: 'public' }],
			});
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing);

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('extension');
			expect(result.warnings[0]!.element).toBe('pgvector');
		});
	});

	// ============================================================================
	// SC-05: Error mode — fail-fast (ERR-02)
	// ============================================================================

	describe('SC-05: error mode (fail-fast)', () => {
		it('should throw UnsupportedFeatureError on first unsupported feature', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['active'] }]]),
			});
			const missing = EVERY_FEATURE;

			// Act & Assert
			expect(() => negotiate(model, missing, 'error')).toThrow(
				UnsupportedFeatureError,
			);
		});

		it('should include feature, adapter, and element in the thrown error', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				sequences: new Map([['seq1', { name: 'seq1' } satisfies SequenceIR]]),
			});
			const missing = EVERY_FEATURE;

			// Act & Assert
			expect(() => negotiate(model, missing, 'error')).toThrow(
				expect.objectContaining({
					feature: 'sequence',
					adapter: 'test-adapter',
					element: 'seq1',
				}),
			);
		});
	});

	// ============================================================================
	// SC-06: Ignore mode — silent
	// ============================================================================

	describe('SC-06: ignore mode (silent)', () => {
		it('should produce no warnings and no errors', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
				sequences: new Map([['seq1', { name: 'seq1' } satisfies SequenceIR]]),
				extensions: [{ name: 'pgvector', schema: 'public' }],
			});
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'ignore');

			// Assert
			expect(result.warnings).toHaveLength(0);
		});
	});

	// ============================================================================
	// SC-07: Warning mode collects ALL warnings (ERR-03)
	// ============================================================================

	describe('SC-07: warning mode collects ALL unsupported features', () => {
		it('should collect warnings for enum, sequence, and extension simultaneously', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
				sequences: new Map([['seq1', { name: 'seq1' } satisfies SequenceIR]]),
				extensions: [{ name: 'pgvector', schema: 'public' }],
			});
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert — 3 features unsupported → 3 warnings
			expect(result.warnings).toHaveLength(3);
			const features = result.warnings.map((w) => w.feature);
			expect(features).toContain('enum');
			expect(features).toContain('sequence');
			expect(features).toContain('extension');
		});
	});

	// ============================================================================
	// SC-08: Fully supported adapter (PostgreSQL) → no warnings
	// ============================================================================

	describe('SC-08: all features supported (PostgreSQL)', () => {
		it('should produce zero warnings for schema-level DDL features', () => {
			// Arrange — schema with enum, sequence, extension
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
				sequences: new Map([['seq1', { name: 'seq1' } satisfies SequenceIR]]),
				extensions: [{ name: 'pgcrypto', schema: 'public' }],
			});

			// Act
			const result = negotiate(model, [], 'warning');

			// Assert
			expect(result.warnings).toHaveLength(0);
		});
	});

	// ============================================================================
	// FeatureBehaviorConfig — per-feature overrides
	// ============================================================================

	describe('FeatureBehaviorConfig: per-feature overrides', () => {
		it('should throw for a feature with override=error even when default is warning', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
			});
			const missing = EVERY_FEATURE;
			const config: FeatureBehaviorConfig = {
				default: 'warning',
				overrides: { enum: 'error' },
			};

			// Act & Assert
			expect(() => negotiate(model, missing, config)).toThrow(
				UnsupportedFeatureError,
			);
		});

		it('should ignore a feature set to ignore even when default is warning', () => {
			// Arrange — enum: ignore, extension: warning (default)
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
				extensions: [{ name: 'pgvector', schema: 'public' }],
			});
			const missing = EVERY_FEATURE;
			const config: FeatureBehaviorConfig = {
				default: 'warning',
				overrides: { enum: 'ignore' },
			};

			// Act
			const result = negotiate(model, missing, config);

			// Assert — only extension warning (enum ignored)
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('extension');
		});

		it('should warn for all features when override has no match for the feature', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
				sequences: new Map([['seq1', { name: 'seq1' } satisfies SequenceIR]]),
			});
			const missing = EVERY_FEATURE;
			const config: FeatureBehaviorConfig = {
				default: 'warning',
				overrides: { extension: 'ignore' }, // irrelevant — no extensions in model
			};

			// Act
			const result = negotiate(model, missing, config);

			// Assert — both enum and sequence should warn
			expect(result.warnings).toHaveLength(2);
		});
	});

	// ============================================================================
	// Table-level feature checks
	// ============================================================================

	describe('table-level: columns (identity, collation, comment)', () => {
		it('should detect identity columns when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'users',
				columns: [
					{ name: 'id', type: 'number', nullable: false, identity: 'always' },
				],
				foreignKeys: [],
				indexes: [],
			};
			const model = makeModel(new Map([['users', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('identity');
			expect(result.warnings[0]!.element).toBe('users.id');
		});

		it('should detect column collation when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'users',
				columns: [
					{
						name: 'name',
						type: 'string',
						nullable: false,
						collation: 'en_US.utf8',
					},
				],
				foreignKeys: [],
				indexes: [],
			};
			const model = makeModel(new Map([['users', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('collation');
			expect(result.warnings[0]!.element).toBe('users.name');
		});

		it('should detect column comments when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'users',
				columns: [
					{
						name: 'id',
						type: 'number',
						nullable: false,
						comment: 'Primary key',
					},
				],
				foreignKeys: [],
				indexes: [],
			};
			const model = makeModel(new Map([['users', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('comment');
			expect(result.warnings[0]!.element).toContain('users.id');
		});
	});

	describe('table-level: indexes (method, opclass, include, partial, expression, nulls not distinct)', () => {
		it('should detect non-btree index method when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'posts',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [{ columns: ['body'], method: 'gin' }],
			};
			const model = makeModel(new Map([['posts', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('indexMethod');
		});

		it('should NOT warn for btree method (always supported)', () => {
			// Arrange
			const table: TableIR = {
				name: 'posts',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [{ columns: ['id'], method: 'btree' }],
			};
			const model = makeModel(new Map([['posts', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(0);
		});

		it('should detect partial index (WHERE clause) when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'posts',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [{ columns: ['id'], where: 'active = true' }],
			};
			const model = makeModel(new Map([['posts', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('partialIndex');
		});

		it('should detect expression index when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'posts',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [{ columns: [], expressions: ['lower(email)'] }],
			};
			const model = makeModel(new Map([['posts', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('expressionIndex');
		});

		it('should detect index INCLUDE columns when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'posts',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [{ columns: ['id'], include: ['title', 'status'] }],
			};
			const model = makeModel(new Map([['posts', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('indexInclude');
		});

		it('should reject NULLS NOT DISTINCT when unsupported and pass when supported', () => {
			// Arrange
			const table: TableIR = {
				name: 'users',
				columns: [{ name: 'email', type: 'string', nullable: true }],
				foreignKeys: [],
				indexes: [
					{
						name: 'uk_users_email_nulls',
						columns: ['email'],
						unique: true,
						nullsNotDistinct: true,
					},
				],
			};
			const model = makeModel(new Map([['users', table]]));

			// Act + Assert
			expect(() =>
				negotiate(model, ['indexNullsNotDistinct'], 'error'),
			).toThrow(
				expect.objectContaining({
					feature: 'indexNullsNotDistinct',
					element: 'uk_users_email_nulls',
				}),
			);
			expect(() => negotiate(model, [], 'error')).not.toThrow();
		});

		it('should detect opclass when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'posts',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [{ columns: ['title'], opclass: { title: 'gin_trgm_ops' } }],
			};
			const model = makeModel(new Map([['posts', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('indexOpclass');
		});

		it('should detect multiple index warnings in one pass', () => {
			// Arrange
			const table: TableIR = {
				name: 'users',
				columns: [
					{ name: 'id', type: 'number', nullable: false, identity: 'always' },
					{
						name: 'name',
						type: 'string',
						nullable: false,
						collation: 'en_US.utf8',
					},
				],
				foreignKeys: [],
				indexes: [
					{ columns: ['name'], method: 'gin' },
					{ columns: ['id'], where: 'active = true' },
				],
			};
			const model = makeModel(new Map([['users', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert — identity, collation, indexMethod, partialIndex = 4 warnings
			expect(result.warnings).toHaveLength(4);
			const features = result.warnings.map((w) => w.feature);
			expect(features).toContain('identity');
			expect(features).toContain('collation');
			expect(features).toContain('indexMethod');
			expect(features).toContain('partialIndex');
		});
	});

	describe('table-level: CHECK constraints', () => {
		it('should detect CHECK constraints when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'orders',
				columns: [{ name: 'amount', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [],
				checkConstraints: [
					{ name: 'chk_positive_amount', expression: 'amount > 0' },
				],
			};
			const model = makeModel(new Map([['orders', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('checkConstraint');
			expect(result.warnings[0]!.element).toBe('orders.chk_positive_amount');
		});
	});

	describe('table-level: foreign key features (onUpdate, deferred)', () => {
		it('should detect ON UPDATE FK action when unsupported', () => {
			// Arrange — users table is the FK target
			const usersTable: TableIR = {
				name: 'users',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [],
			};
			const postsTable: TableIR = {
				name: 'posts',
				columns: [{ name: 'user_id', type: 'number', nullable: false }],
				foreignKeys: [
					{
						columns: ['user_id'],
						references: { table: 'users', columns: ['id'] },
						onUpdate: 'CASCADE',
					},
				],
				indexes: [],
			};
			const model = makeModel(
				new Map([
					['users', usersTable],
					['posts', postsTable],
				]),
			);
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('onUpdateFK');
			expect(result.warnings[0]!.element).toContain('posts FK → users');
		});

		it('should NOT warn for onUpdate=NO ACTION (always safe)', () => {
			// Arrange
			const usersTable: TableIR = {
				name: 'users',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [],
			};
			const postsTable: TableIR = {
				name: 'posts',
				columns: [{ name: 'user_id', type: 'number', nullable: false }],
				foreignKeys: [
					{
						columns: ['user_id'],
						references: { table: 'users', columns: ['id'] },
						onUpdate: 'NO ACTION',
					},
				],
				indexes: [],
			};
			const model = makeModel(
				new Map([
					['users', usersTable],
					['posts', postsTable],
				]),
			);
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(0);
		});

		it.each(['deferred', 'deferrable'])(
			'should detect a %s FK when unsupported',
			(timing) => {
				// Arrange
				const usersTable: TableIR = {
					name: 'users',
					columns: [{ name: 'id', type: 'number', nullable: false }],
					foreignKeys: [],
					indexes: [],
				};
				const postsTable: TableIR = {
					name: 'posts',
					columns: [{ name: 'user_id', type: 'number', nullable: false }],
					foreignKeys: [
						{
							columns: ['user_id'],
							references: { table: 'users', columns: ['id'] },
							[timing]: true,
						},
					],
					indexes: [],
				};
				const model = makeModel(
					new Map([
						['users', usersTable],
						['posts', postsTable],
					]),
				);
				const missing = EVERY_FEATURE;

				// Act
				const result = negotiate(model, missing, 'warning');

				// Assert
				expect(result.warnings).toHaveLength(1);
				expect(result.warnings[0]!.feature).toBe('deferredFK');
			},
		);
	});

	describe('table-level: table comment', () => {
		it('should detect table comment when unsupported', () => {
			// Arrange
			const table: TableIR = {
				name: 'users',
				columns: [{ name: 'id', type: 'number', nullable: false }],
				foreignKeys: [],
				indexes: [],
				comment: 'User accounts',
			};
			const model = makeModel(new Map([['users', table]]));
			const missing = EVERY_FEATURE;

			// Act
			const result = negotiate(model, missing, 'warning');

			// Assert
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]!.feature).toBe('comment');
			expect(result.warnings[0]!.element).toBe('users (table)');
		});
	});

	describe('no modifications to ModelIR (INV-06)', () => {
		it('should not mutate the model object', () => {
			// Arrange
			const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
				enums: new Map([['status', { name: 'status', values: ['a'] }]]),
			});
			const missing = EVERY_FEATURE;
			const enumsBefore = model.enums?.size;

			// Act
			negotiate(model, missing, 'warning');

			// Assert
			expect(model.enums?.size).toBe(enumsBefore);
		});
	});

	it('has one checker for each feature', () => {
		expect(new Set(EVERY_FEATURE).size).toBe(16);
		expect(EVERY_FEATURE).toHaveLength(16);
	});

	it('looks only for the features of the list, in the order of dbsp', () => {
		const model = makeModel(new Map([['users', MINIMAL_TABLE]]), {
			enums: new Map([['status', { name: 'status', values: ['a'] }]]),
			sequences: new Map([['seq1', { name: 'seq1' } satisfies SequenceIR]]),
			extensions: [{ name: 'pgcrypto', schema: 'public' }],
		});
		expect([
			...unsupportedSchemaFeatures(model, ['extension', 'enum']),
		]).toEqual([
			{ feature: 'enum', element: 'status' },
			{ feature: 'extension', element: 'pgcrypto' },
		]);
	});
});
