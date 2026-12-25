/**
 * Regression tests for buildRefColumn — column-level non-PK FK references.
 *
 * Verifies that `ref('table', { references: ['col'] })` correctly propagates
 * the target column into ModelIR ForeignKeyIR instead of always defaulting to 'id'.
 */

import { describe, expect, it } from 'vitest';
import {
	ref,
	SchemaValidationError,
	schema,
	schemaToModelIR,
} from '../schema.js';

describe('buildRefColumn — column-level non-PK FK references', () => {
	it('rejects column-level external FK without a local table because the source type cannot be inferred', () => {
		expect(() =>
			schema({
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorId: ref('users', { schema: 'auth' }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining(
					"Cannot infer column type for foreign key column 'authorId' to external table 'auth.users'",
				),
			}),
		);
	});

	it('rejects column-level external FK even when a same-named local table exists', () => {
		expect(() =>
			schema({
				accounts: {
					id: { type: 'uuid', primaryKey: true },
				},
				sessions: {
					id: { type: 'uuid', primaryKey: true },
					accountId: ref('accounts', { schema: 'auth' }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining(
					"Cannot infer column type for foreign key column 'accountId' to external table 'auth.accounts'",
				),
			}),
		);
	});

	it('round-trips declared referenced schema through typed table-level refs', () => {
		const constraints = {
			posts: {
				foreignKeys: [
					ref('users', {
						schema: 'auth',
						columns: ['authorId'],
						references: ['id'],
					}),
				],
			},
			memberships: {
				foreignKeys: [
					ref('users', {
						schema: 'auth',
						columns: ['tenantId', 'userId'],
						references: ['tenantId', 'id'],
					}),
				],
			},
		};
		const db = schema(
			{
				users: {
					tenantId: 'uuid',
					id: { type: 'uuid', primaryKey: true },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorId: 'uuid',
				},
				memberships: {
					id: { type: 'uuid', primaryKey: true },
					tenantId: 'uuid',
					userId: 'uuid',
				},
			},
			constraints,
		);

		const model = schemaToModelIR(db.definition, constraints);
		const columnFk = model.tables.get('posts')?.foreignKeys?.[0];
		const tableFk = model.tables.get('memberships')?.foreignKeys?.[0];
		expect(columnFk?.references).toMatchObject({
			schema: 'auth',
			table: 'users',
			columns: ['id'],
		});
		expect(tableFk?.references).toMatchObject({
			schema: 'auth',
			table: 'users',
			columns: ['tenantId', 'id'],
		});
		expect(model.externalTables?.has('users')).toBe(false);
		expect(model.getRelation('posts.author')).toBeUndefined();
	});

	it('accepts table-level external FK without validating a local target table or adding externalTables membership', () => {
		const constraints = {
			memberships: {
				foreignKeys: [
					ref('tenants', {
						schema: 'auth',
						columns: ['tenantId'],
						references: ['id'],
					}),
				],
			},
		};
		const db = schema(
			{
				memberships: {
					id: { type: 'uuid', primaryKey: true },
					tenantId: 'uuid',
				},
			},
			constraints,
		);

		const fk = db.model.tables.get('memberships')?.foreignKeys[0];
		expect(db.model.externalTables?.has('tenants')).toBe(false);
		expect(fk?.references).toMatchObject({
			schema: 'auth',
			table: 'tenants',
			columns: ['id'],
		});
	});

	it('rejects table-level external FK whose source column does not exist locally', () => {
		expect(() =>
			schema(
				{
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userId: 'uuid',
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', {
								schema: 'auth',
								columns: ['missingUserId'],
								references: ['id'],
							}),
						],
					},
				},
			),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining(
					"uses non-existent source column 'missingUserId'",
				),
			}),
		);
	});

	it('rejects table-level external FK with mismatched source and target column counts', () => {
		expect(() =>
			schema(
				{
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						tenantId: 'uuid',
						userId: 'uuid',
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', {
								schema: 'auth',
								columns: ['tenantId', 'userId'],
								references: ['id'],
							}),
						],
					},
				},
			),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining(
					'has mismatched column counts: 2 source column(s) but 1 referenced column(s)',
				),
			}),
		);
	});

	it('rejects table-level external FK with zero-length references array', () => {
		expect(() =>
			schema(
				{
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userId: 'uuid',
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', {
								schema: 'auth',
								columns: ['userId'],
								references: [],
							}),
						],
					},
				},
			),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining('has zero-length'),
			}),
		);
	});

	it('does not treat a schema-qualified same-name table-level FK as self-referential or relational', () => {
		const db = schema(
			{
				accounts: {
					id: { type: 'uuid', primaryKey: true },
					parentId: 'uuid',
				},
			},
			{
				accounts: {
					foreignKeys: [
						ref('accounts', {
							schema: 'auth',
							columns: ['parentId'],
							references: ['id'],
						}),
					],
				},
			},
		);

		const table = db.model.tables.get('accounts');
		expect(table?.pseudoColumns ?? []).toHaveLength(0);
		expect(db.model.externalTables?.has('accounts')).toBe(false);
		expect(db.model.getRelationsFrom('accounts')).toEqual([]);
	});

	it('leaves referenced schema undefined when no schema is declared', () => {
		const db = schema({
			users: { id: { type: 'uuid', primaryKey: true } },
			posts: {
				id: { type: 'uuid', primaryKey: true },
				authorId: ref('users'),
			},
		});

		const model = schemaToModelIR(db.definition);
		const fk = model.tables.get('posts')?.foreignKeys?.[0];
		expect(fk?.references.schema).toBeUndefined();
	});

	it('preserves options.references in ModelIR FK declaration', () => {
		const db = schema({
			users: {
				id: { type: 'uuid', primaryKey: true },
				email: { type: 'string', unique: true },
			},
			posts: {
				id: { type: 'uuid', primaryKey: true },
				authorEmail: ref('users', { references: ['email'] }),
			},
		});

		const model = schemaToModelIR(db.definition);
		const fk = model.tables.get('posts')?.foreignKeys?.[0];
		expect(fk?.references.table).toBe('users');
		expect(fk?.references.columns).toEqual(['email']);
	});

	it('defaults to ["id"] when options.references is absent', () => {
		const db = schema({
			users: { id: { type: 'uuid', primaryKey: true } },
			posts: {
				id: { type: 'uuid', primaryKey: true },
				authorId: ref('users'),
			},
		});

		const model = schemaToModelIR(db.definition);
		const fk = model.tables.get('posts')?.foreignKeys?.[0];
		expect(fk?.references.columns).toEqual(['id']);
	});

	it('defaults to ["id"] when other options are set without references', () => {
		const db = schema({
			users: { id: { type: 'uuid', primaryKey: true } },
			posts: {
				id: { type: 'uuid', primaryKey: true },
				authorId: ref('users', { nullable: true }),
			},
		});

		const model = schemaToModelIR(db.definition);
		const fk = model.tables.get('posts')?.foreignKeys?.[0];
		expect(fk?.references.columns).toEqual(['id']);
	});

	it('plumbs onUpdate from options into ForeignKeyIR', () => {
		const db = schema({
			users: { id: { type: 'uuid', primaryKey: true } },
			posts: {
				id: { type: 'uuid', primaryKey: true },
				authorId: ref('users', { onUpdate: 'CASCADE' }),
			},
		});

		const model = schemaToModelIR(db.definition);
		const fk = model.tables.get('posts')?.foreignKeys?.[0];
		expect(fk?.onUpdate).toBe('CASCADE');
	});

	it('throws SchemaValidationError on empty references array', () => {
		expect(() =>
			schema({
				users: { id: { type: 'uuid', primaryKey: true } },
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorId: ref('users', { references: [] }),
				},
			}),
		).toThrow(SchemaValidationError);
	});

	it('throws on multi-column references at column-level (length must be 1)', () => {
		expect(() =>
			schema({
				users: {
					tenantId: { type: 'uuid', primaryKey: true },
					id: { type: 'uuid', primaryKey: true },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorId: ref('users', { references: ['tenantId', 'id'] }),
				},
			}),
		).toThrow(SchemaValidationError);
	});
});

describe('FK target uniqueness gate (post-build validateFkTargets)', () => {
	it('accepts FK to a unique non-PK column', () => {
		expect(() =>
			schema({
				users: {
					id: { type: 'uuid', primaryKey: true },
					email: { type: 'string', unique: true },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorEmail: ref('users', { references: ['email'] }),
				},
			}),
		).not.toThrow();
	});

	it('rejects FK to a column that exists but is not PK or unique', () => {
		expect(() =>
			schema({
				users: {
					id: { type: 'uuid', primaryKey: true },
					email: { type: 'string' },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorEmail: ref('users', { references: ['email'] }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining('neither primary key nor unique'),
			}),
		);
	});

	it('rejects FK to a non-existent column', () => {
		expect(() =>
			schema({
				users: {
					id: { type: 'uuid', primaryKey: true },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorId: ref('users', { references: ['nonexistent'] }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining('non-existent column'),
			}),
		);
	});

	it('accepts default ref() (target=id with primaryKey:true)', () => {
		expect(() =>
			schema({
				users: {
					id: { type: 'uuid', primaryKey: true },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorId: ref('users'),
				},
			}),
		).not.toThrow();
	});

	it('rejects FK targeting a member of a composite PK alone (singleton-only rule)', () => {
		// Composite PK members do not make individual columns unique — matches PG semantics
		expect(() =>
			schema({
				users: {
					tenantId: { type: 'uuid', primaryKey: true },
					userId: { type: 'uuid', primaryKey: true },
					name: { type: 'string' },
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					// targeting only 'userId' which is part of composite PK but not singleton PK
					authorId: ref('users', { references: ['userId'] }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining('neither primary key nor unique'),
			}),
		);
	});

	it('R6-4a: error message suggests unique/PK instead of defaultPkColumnName when target has an explicit PK', () => {
		// When the target table already has an explicit PK, suggesting
		// defaultPkColumnName is misleading — the right fix is to make the target
		// column unique or change the FK to reference the existing PK.
		expect(() =>
			schema({
				users: {
					userId: { type: 'uuid', primaryKey: true }, // explicit PK ≠ 'id'
					email: { type: 'string' }, // neither PK nor unique
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorEmail: ref('users', { references: ['email'] }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringMatching(
					/change the FK to target the existing primary key column/,
				),
			}),
		);
	});

	it('R6-4b: error message includes defaultPkColumnName hint when target has no explicit PK', () => {
		// When the target table has NO explicit PK, suggesting defaultPkColumnName is valid.
		expect(() =>
			schema({
				users: {
					email: { type: 'string' }, // not PK, not unique
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					authorEmail: ref('users', { references: ['email'] }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringMatching(/defaultPkColumnName/),
			}),
		);
	});

	it('R6-4c: error message handles composite-PK target without suggesting a single column', () => {
		// When the target table has a COMPOSITE primary key, the suggestion must
		// not say "change the FK to target the existing primary key column" (singular).
		// Instead, point at unique:true / unique index, or the composite-FK path.
		expect(() =>
			schema({
				users: {
					tenantId: { type: 'uuid', primaryKey: true },
					userId: { type: 'uuid', primaryKey: true },
					email: { type: 'string' }, // not unique, not in PK
				},
				memberships: {
					id: { type: 'uuid', primaryKey: true },
					authorEmail: ref('users', { references: ['email'] }),
				},
			}),
		).toThrow(
			expect.objectContaining({
				message: expect.stringMatching(/composite primary key/),
			}),
		);
	});

	it('accepts FK to a column with unique:true even when not PK', () => {
		expect(() =>
			schema({
				accounts: {
					id: { type: 'uuid', primaryKey: true },
					externalId: { type: 'string', unique: true },
				},
				sessions: {
					id: { type: 'uuid', primaryKey: true },
					accountExtId: ref('accounts', { references: ['externalId'] }),
				},
			}),
		).not.toThrow();
	});

	it('rejects FK targeting a non-PK column named like the implicit-PK convention', () => {
		// Edge case: target table has BOTH a column named 'id' (which is NOT PK)
		// AND a different actual PK. The FK targets 'id'. This must be rejected
		// because PostgreSQL would reject it (42830) — the 'id' column is neither
		// PK nor unique despite matching the implicit-PK convention name.
		expect(() =>
			schema({
				tags: {
					tagKey: { type: 'uuid', primaryKey: true }, // actual PK
					id: { type: 'string' }, // looks like implicit-PK by name, but isn't unique/PK
				},
				posts: {
					id: { type: 'uuid', primaryKey: true },
					tagRef: ref('tags', { references: ['id'] }),
				},
			}),
		).toThrow(SchemaValidationError);
	});

	it('accepts FK to implicit-id PK on a target without explicit primaryKey flag', () => {
		// After the inferPrimaryKey priority swap, a target table with `id: 'uuid'`
		// (short-form, no flag) AND additional FK columns still resolves the PK as 'id',
		// not the FK column. The FK targeting 'id' must pass.
		expect(() =>
			schema({
				users: { id: 'uuid' }, // implicit PK via convention
				permissions: { id: 'uuid', userRef: ref('users') }, // userRef is FK column
				audits: {
					id: { type: 'uuid', primaryKey: true },
					permissionRef: ref('permissions'), // permissions.id resolves as PK, not userRef
				},
			}),
		).not.toThrow();
	});

	it('accepts FK to a column made unique via table-level unique index', () => {
		// Edge case: target column has no column-level `unique` flag, but the schema's
		// SchemaConstraints declares a single-column UNIQUE index covering it. PostgreSQL
		// accepts FKs to such columns; the gate must too.
		expect(() =>
			schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string', // no column-level unique
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userEmail: ref('users', { references: ['email'] }),
					},
				},
				{
					users: {
						indexes: [{ columns: ['email'], unique: true }],
					},
				},
			),
		).not.toThrow();
	});

	it('rejects FK to a column with a non-unique table-level index', () => {
		// Sanity check: a non-unique index does NOT qualify for FK target.
		expect(() =>
			schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string',
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userEmail: ref('users', { references: ['email'] }),
					},
				},
				{
					users: {
						indexes: [{ columns: ['email'] /* no unique */ }],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});

	it('rejects FK to a column covered only by a multi-column unique index', () => {
		// PG strict: a multi-column unique index does NOT make individual columns
		// referenceable (same rule as composite PK).
		expect(() =>
			schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string',
						tenantId: 'uuid',
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userEmail: ref('users', { references: ['email'] }),
					},
				},
				{
					users: {
						indexes: [{ columns: ['tenantId', 'email'], unique: true }],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});

	it('rejects FK to a column covered only by a partial unique index (WHERE clause)', () => {
		// PG strict: partial unique indexes (WHERE clause) do NOT make a column referenceable
		// for foreign keys. The gate must reject these schemas at construction time.
		expect(() =>
			schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string',
						deletedAt: { type: 'datetime', nullable: true },
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userEmail: ref('users', { references: ['email'] }),
					},
				},
				{
					users: {
						indexes: [
							{ columns: ['email'], unique: true, where: 'deleted_at IS NULL' },
						],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});

	it('rejects constraint-level FK to a non-existent table', () => {
		// validateRefs only checks column-level refs; constraint-level FKs to missing
		// tables must be caught by validateFkTargets instead.
		expect(() =>
			schema(
				{
					orders: { id: { type: 'uuid', primaryKey: true }, total: 'number' },
				},
				{
					orders: {
						foreignKeys: [ref('ghost_table', { columns: ['total'] })],
					},
				},
			),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining("non-existent table 'ghost_table'"),
			}),
		);
	});

	it('rejects composite FK referencing non-existent target columns (R6-3b)', () => {
		// A composite (table-level) FK where one of the referenced columns does not
		// exist on the target table must be caught at schema()-time, not at DDL apply time.
		expect(() =>
			schema(
				{
					users: {
						a: { type: 'uuid', primaryKey: true },
						b: { type: 'uuid', primaryKey: true },
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						aRef: { type: 'uuid' },
						bRef: { type: 'uuid' },
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', {
								columns: ['aRef', 'bRef'],
								references: ['a', 'nonExistent'], // 'nonExistent' is not on users
							}),
						],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});

	it('rejects FK with mismatched source/target column counts (R6-3a)', () => {
		// source has 2 columns, referenced has 1 — PostgreSQL would reject this; the gate must too.
		expect(() =>
			schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						a: { type: 'uuid' },
						b: { type: 'uuid' },
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', {
								columns: ['a', 'b'], // 2 source columns
								references: ['id'], // 1 referenced — mismatch
							}),
						],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});

	it('accepts FK to a column with a single-column UNIQUE btree index (explicit method)', () => {
		// btree is a uniqueness-capable method — must be accepted.
		expect(() =>
			schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string',
					},
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						userEmail: ref('users', { references: ['email'] }),
					},
				},
				{
					users: {
						indexes: [{ columns: ['email'], unique: true, method: 'btree' }],
					},
				},
			),
		).not.toThrow();
	});

	it.each(['gin', 'hash'])(
		'rejects FK to a column whose UNIQUE index uses the %s method',
		(method) => {
			// PostgreSQL makes only btree indexes unique ("access method \"hash\" does
			// not support unique indexes"), so unique: true on another method proves nothing.
			expect(() =>
				schema(
					{
						users: {
							id: { type: 'uuid', primaryKey: true },
							email: 'string',
						},
						memberships: {
							id: { type: 'uuid', primaryKey: true },
							userEmail: ref('users', { references: ['email'] }),
						},
					},
					{
						users: {
							indexes: [{ columns: ['email'], unique: true, method }],
						},
					},
				),
			).toThrow(SchemaValidationError);
		},
	);
});

describe('defaultPkColumnName option', () => {
	it('default behavior: short-form id is implicit PK and FK to it succeeds', () => {
		// Both tables use short-form 'uuid' for id — implicit PK convention
		expect(() =>
			schema({
				users: { id: 'uuid' },
				posts: { id: 'uuid', authorId: ref('users') },
			}),
		).not.toThrow();
	});

	it('defaultPkColumnName: null — short-form id is NOT implicit PK; FK to it throws', () => {
		expect(() =>
			schema(
				{
					users: { id: 'uuid' },
					posts: { id: 'uuid', authorId: ref('users') },
				},
				undefined,
				{ defaultPkColumnName: null },
			),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining('neither primary key nor unique'),
			}),
		);
	});

	it('defaultPkColumnName: null — explicit primaryKey:true on id makes FK pass', () => {
		expect(() =>
			schema(
				{
					users: { id: { type: 'uuid', primaryKey: true } },
					posts: {
						id: { type: 'uuid', primaryKey: true },
						authorId: ref('users'),
					},
				},
				undefined,
				{ defaultPkColumnName: null },
			),
		).not.toThrow();
	});

	it('custom defaultPkColumnName: short-form pk_uuid treated as PK', () => {
		expect(() =>
			schema(
				{
					users: { pk_uuid: 'uuid' },
					posts: {
						id: 'uuid',
						userPk: ref('users', { references: ['pk_uuid'] }),
					},
				},
				undefined,
				{ defaultPkColumnName: 'pk_uuid' },
			),
		).not.toThrow();
	});

	it('R6-L1: rejects empty string defaultPkColumnName at schema() time', () => {
		expect(() =>
			schema({ users: { id: 'uuid' } }, undefined, { defaultPkColumnName: '' }),
		).toThrow(
			expect.objectContaining({
				message: expect.stringContaining(
					'cannot be an empty or whitespace-only',
				),
			}),
		);
	});

	it('defaultPkColumnName: null — explicit primaryKey:true on pk_uuid works regardless of convention', () => {
		// With explicit primaryKey:true, the FK passes even when the implicit convention is disabled
		expect(() =>
			schema(
				{
					users: { pk_uuid: { type: 'uuid', primaryKey: true } },
					posts: {
						id: { type: 'uuid', primaryKey: true },
						userPk: ref('users', { references: ['pk_uuid'] }),
					},
				},
				undefined,
				{ defaultPkColumnName: null },
			),
		).not.toThrow();
	});

	it('rejects constraint-level FK whose source column does not exist on the local table', () => {
		expect(() =>
			schema(
				{
					users: { id: { type: 'uuid', primaryKey: true } },
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						realCol: { type: 'uuid' },
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', { columns: ['nonExistentSrc'], references: ['id'] }),
						],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});

	it('rejects constraint-level FK with zero-length references array', () => {
		expect(() =>
			schema(
				{
					users: { id: { type: 'uuid', primaryKey: true } },
					memberships: {
						id: { type: 'uuid', primaryKey: true },
						realCol: { type: 'uuid' },
					},
				},
				{
					memberships: {
						foreignKeys: [
							ref('users', { columns: ['realCol'], references: [] }),
						],
					},
				},
			),
		).toThrow(SchemaValidationError);
	});
});

describe('getReferencedColumnType chain resolution (R5-1, R6-5)', () => {
	it('FK source column type matches the referenced non-PK unique column type (R5-1)', () => {
		const db = schema({
			users: {
				id: { type: 'uuid', primaryKey: true },
				email: { type: 'string', unique: true },
			},
			memberships: {
				id: { type: 'uuid', primaryKey: true },
				userEmail: ref('users', { references: ['email'] }),
			},
		});
		const model = schemaToModelIR(db.definition);
		const fkCol = model.tables
			.get('memberships')
			?.columns.find((c) => c.name === 'userEmail');
		// Must be 'string' (matches users.email type), NOT 'uuid' (which is users.id type)
		expect(fkCol?.type).toBe('string');
	});

	it('R6-5: resolves FK source column type through a chained ref()', () => {
		// roles.orgId = ref('orgs', { unique: true }) where orgs.id is 'string'.
		// unique:true makes orgId a valid FK target AND lets us test chained type resolution.
		// userRoles.roleOrg = ref('roles', { references: ['orgId'] }) should
		// resolve userRoles.roleOrg.type as 'string' by following the chain.
		const db = schema({
			orgs: {
				id: { type: 'string', primaryKey: true },
				name: 'string',
			},
			roles: {
				id: { type: 'uuid', primaryKey: true },
				// unique: true — makes orgId a valid FK target AND gives it a concrete type path
				orgId: ref('orgs', { unique: true }),
			},
			userRoles: {
				id: { type: 'uuid', primaryKey: true },
				// References roles.orgId which is a ref(orgs) — chained ref case.
				// Expected resolved type: 'string' (= orgs.id type), not 'uuid' (= roles.id type).
				roleOrg: ref('roles', { references: ['orgId'] }),
			},
		});
		const model = schemaToModelIR(db.definition);
		const fkCol = model.tables
			.get('userRoles')
			?.columns.find((c) => c.name === 'roleOrg');
		expect(fkCol?.type).toBe('string');
	});

	it('takes the type of a non-key id column when references is absent (#1743)', () => {
		const db = schema({
			departments: {
				departmentKey: { type: 'uuid', primaryKey: true },
				id: { type: 'integer', unique: true },
			},
			employees: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('departments'),
			},
		});
		expect(db.model.getTable('employees')?.columns).toEqual([
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'departmentId', type: 'integer', nullable: false },
		]);
	});

	it('follows a chain of shared primary keys declared with ref() (#1530)', () => {
		const db = schema({
			parent: { id: { type: 'integer', primaryKey: true } },
			middle: { id: ref('parent', { isPrimaryKey: true }) },
			leaf: { id: ref('middle', { isPrimaryKey: true }) },
		});
		expect(
			['middle', 'leaf'].map((name) => db.model.getTable(name)?.columns),
		).toEqual([
			[{ name: 'id', type: 'integer', nullable: false }],
			[{ name: 'id', type: 'integer', nullable: false }],
		]);
	});

	it('gives uuid to an id that references itself without a type (#1743)', () => {
		const db = schema({
			nodes: {
				nodeKey: { type: 'integer', primaryKey: true },
				id: ref('nodes', {
					unique: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});
		expect(db.model.getTable('nodes')?.columns).toEqual([
			{ name: 'nodeKey', type: 'integer', nullable: false },
			{ name: 'id', type: 'uuid', nullable: false, unique: true },
		]);
	});

	it('refuses two referenced columns before it reads their types (#1743)', () => {
		expect(() =>
			schema({
				departments: { id: 'bigint', active: 'boolean' },
				employees: {
					id: 'integer',
					departmentId: ref('departments', {
						references: ['active', 'id'],
						js: 'number',
					}),
				},
			}),
		).toThrow(
			"FK column 'departmentId' got 'references' with 2 columns; column-level FK requires exactly one target column (use table-level foreignKeys for composite FKs).",
		);
	});

	it('R6-5b: visited-Set cycle guard prevents infinite recursion on circular ref chains', () => {
		// Construct a schema where two tables point to each other via non-PK ref()
		// columns with explicit references clauses, forming a cycle in the
		// getReferencedColumnType resolution chain. The visited-Set guard must
		// short-circuit and return undefined before hitting a stack overflow.
		//
		// validateFkTargets will likely throw SchemaValidationError (FK targets are
		// not PK/unique) before getReferencedColumnType even runs — that is also an
		// acceptable outcome. The contract is: NO RangeError / stack overflow under
		// any circumstances.
		let caughtError: unknown;
		try {
			schema({
				a: {
					id: { type: 'uuid', primaryKey: true },
					bRef: ref('b', { references: ['aRef'] }),
				},
				b: {
					id: { type: 'uuid', primaryKey: true },
					aRef: ref('a', { references: ['bRef'] }),
				},
			});
		} catch (err) {
			caughtError = err;
		}
		// validateFkTargets throws SchemaValidationError on this malformed schema
		// (FK targets are not PK/unique), and that throw fires AFTER the cycle
		// guard short-circuits. Assert an error fired AND it's the expected kind —
		// a silent-pass future regression should fail this test, not silently
		// accept it.
		expect(caughtError).toBeDefined();
		expect(caughtError).not.toBeInstanceOf(RangeError);
		expect((caughtError as Error).message).not.toMatch(
			/Maximum call stack|stack overflow/i,
		);
		expect(caughtError).toBeInstanceOf(SchemaValidationError);
	});
});
