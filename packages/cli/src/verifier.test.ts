/**
 * Tests for Schema Verifier — Drift Detection via Comparison Engine
 */

import type { SchemaDiff } from '@dbsp/adapter-pgsql';
import { compareSchemata } from '@dbsp/adapter-pgsql/internal';
import type { ModelIR, TableIR } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { formatVerifyResult, verifyFromDiff } from './verifier.js';

// ============================================================================
// Helpers
// ============================================================================

function makeModel(tables: [string, TableIR][]): ModelIR {
	return {
		tables: new Map(tables),
		relations: new Map(),
		enums: new Map(),
		getTable: (name: string) =>
			tables.find(([tableName]) => tableName === name)?.[1],
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

function makeTable(overrides: Partial<TableIR> & { name: string }): TableIR {
	return {
		columns: [],
		foreignKeys: [],
		indexes: [],
		...overrides,
	};
}

function verify(schemaModel: ModelIR, dbModel: ModelIR) {
	const diff = compareSchemata(schemaModel, dbModel);
	const schemaTables = Array.from(schemaModel.tables.keys());
	const dbTables = Array.from(dbModel.tables.keys());
	return verifyFromDiff(diff, schemaTables, dbTables);
}

// ============================================================================
// Tests
// ============================================================================

describe('verify (via compareSchemata)', () => {
	it('reports declared readdress drift with its state and blocks refused work', () => {
		const desired = makeModel([
			[
				'accounts',
				makeTable({
					name: 'accounts',
					readdress: {
						from: { name: 'users' },
						to: { name: 'accounts' },
					},
				}),
			],
		]);
		const refused = verify(desired, makeModel([]));
		expect(refused).toMatchObject({
			valid: false,
			issues: [
				{
					type: 'readdress_table',
					severity: 'error',
					readdress: { state: 'source-missing' },
				},
			],
		});

		const executable = verify(
			desired,
			makeModel([['users', makeTable({ name: 'users' })]]),
		);
		expect(executable).toMatchObject({
			valid: true,
			issues: [
				{
					type: 'readdress_table',
					severity: 'warning',
					readdress: { state: 'source-only' },
				},
			],
		});
	});

	it.each<[string, SchemaDiff['changes'][number], string, string]>([
		[
			'partition_change',
			{
				kind: 'partition_change',
				table: 'events',
				destructive: true,
				details: 'Cannot change the partitioning of "events"',
			},
			'partition_mismatch',
			'warning',
		],
		[
			'undeclared_partition',
			{
				kind: 'undeclared_partition',
				table: 'events_2024',
				destructive: false,
				details: 'Leave undeclared table "events_2024" in place',
			},
			'undeclared_partition',
			'info',
		],
		[
			'enum_value_removal',
			{
				kind: 'enum_value_removal',
				table: '',
				destructive: true,
				details: 'Cannot remove a value from enum "shade"',
			},
			'enum_value_mismatch',
			'warning',
		],
	])('reports %s without failing', (_kind, change, type, severity) => {
		const result = verifyFromDiff(
			{ ...compareSchemata(makeModel([]), makeModel([])), changes: [change] },
			[],
			[],
		);
		expect(result.valid).toBe(true);
		expect(
			result.issues.map((issue) => [issue.type, issue.severity, issue.message]),
		).toEqual([[type, severity, change.details]]);
	});

	it.each([
		[
			undefined,
			'Column "users"."id" is an identity column, which a schema file cannot declare',
		],
		['always', 'Change identity of "id" to always'],
	] as const)(
		'reports a live identity without suggesting its removal (declared: %s)',
		(identity, message) => {
			const users = (live: 'always' | 'byDefault' | undefined) =>
				makeModel([
					[
						'users',
						makeTable({
							name: 'users',
							columns: [
								{
									name: 'id',
									type: 'integer',
									nullable: false,
									...(live === undefined ? {} : { identity: live }),
								},
							],
							primaryKey: 'id',
						}),
					],
				]);
			const result = verifyFromDiff(
				compareSchemata(users(identity), users('byDefault')),
				[],
				[],
			);
			expect(result.valid).toBe(true);
			expect(result.issues).toEqual([
				{
					type: 'identity_mismatch',
					severity: 'warning',
					table: 'users',
					column: 'id',
					message,
				},
			]);
		},
	);

	describe('table-level drift', () => {
		it('should detect missing table in database', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
				[
					'posts',
					makeTable({
						name: 'posts',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'title', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.valid).toBe(false);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'error',
					type: 'missing_table_in_db',
					table: 'posts',
				}),
			);
		});

		it('should detect extra table in database', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [{ name: 'id', type: 'uuid', nullable: false }],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [{ name: 'id', type: 'uuid', nullable: false }],
						primaryKey: 'id',
					}),
				],
				[
					'legacy_table',
					makeTable({
						name: 'legacy_table',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			// Extra tables are warnings, not errors
			expect(result.valid).toBe(true);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'warning',
					type: 'missing_table_in_schema',
					table: 'legacy_table',
				}),
			);
		});

		it('should return valid when schemas match', () => {
			const model = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(model, model);

			expect(result.valid).toBe(true);
			expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(
				0,
			);
		});
	});

	describe('column-level drift', () => {
		it('classifies generated auto-increment transitions as errors', () => {
			const diff: SchemaDiff = {
				changes: [
					{
						kind: 'alter_column_auto_increment',
						table: 'users',
						column: 'id',
						destructive: true,
						details: 'Enable generated auto-increment for "id"',
					},
				],
				hasDestructive: true,
				summary: {
					tables: { added: 0, dropped: 0 },
					columns: { added: 0, dropped: 0, altered: 1 },
					indexes: { added: 0, dropped: 0 },
					constraints: { added: 0, dropped: 0, altered: 0 },
				},
			};

			const result = verifyFromDiff(diff, ['users'], ['users']);

			expect(result.issues).toEqual([
				{
					severity: 'error',
					type: 'auto_increment_mismatch',
					table: 'users',
					column: 'id',
					message: 'Enable generated auto-increment for "id"',
				},
			]);
		});

		it('should detect missing column in database', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
							{ name: 'email', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.valid).toBe(false);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'error',
					type: 'missing_column_in_db',
					table: 'users',
					column: 'email',
				}),
			);
		});

		it('should detect extra column in database', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'name', type: 'string', nullable: true },
							{ name: 'avatar', type: 'text', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			// Extra columns are info, not errors
			expect(result.valid).toBe(true);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'info',
					type: 'missing_column_in_schema',
					table: 'users',
					column: 'avatar',
				}),
			);
		});

		it('should detect type mismatch', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'age', type: 'integer', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'age', type: 'text', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.valid).toBe(false);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'error',
					type: 'type_mismatch',
					table: 'users',
					column: 'age',
				}),
			);
		});

		it('should detect nullable mismatch', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: false },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: true },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'warning',
					type: 'nullable_mismatch',
					table: 'users',
					column: 'email',
				}),
			);
		});

		it('should classify unique mismatch as a warning', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{
								name: 'email',
								type: 'string',
								nullable: false,
								unique: true,
							},
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: false },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.diff.changes).toContainEqual(
				expect.objectContaining({
					kind: 'alter_column_unique',
					table: 'users',
					column: 'email',
				}),
			);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'warning',
					type: 'unique_mismatch',
					table: 'users',
					column: 'email',
				}),
			);
		});
	});

	describe('foreign key drift', () => {
		it('should detect missing FK in database', () => {
			const schemaModel = makeModel([
				[
					'posts',
					makeTable({
						name: 'posts',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'user_id', type: 'uuid', nullable: false },
						],
						primaryKey: 'id',
						foreignKeys: [
							{
								columns: ['user_id'],
								references: { table: 'users', columns: ['id'] },
								onDelete: 'CASCADE',
							},
						],
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'posts',
					makeTable({
						name: 'posts',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'user_id', type: 'uuid', nullable: false },
						],
						primaryKey: 'id',
						foreignKeys: [],
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.valid).toBe(false);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'error',
					type: 'missing_fk_in_db',
					table: 'posts',
				}),
			);
		});

		it('should detect FK onDelete mismatch', () => {
			const fkBase = {
				columns: ['user_id'],
				references: { table: 'users', columns: ['id'] },
			};

			const schemaModel = makeModel([
				[
					'posts',
					makeTable({
						name: 'posts',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'user_id', type: 'uuid', nullable: false },
						],
						primaryKey: 'id',
						foreignKeys: [{ ...fkBase, onDelete: 'CASCADE' }],
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'posts',
					makeTable({
						name: 'posts',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'user_id', type: 'uuid', nullable: false },
						],
						primaryKey: 'id',
						foreignKeys: [{ ...fkBase, onDelete: 'NO ACTION' }],
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.issues).toContainEqual(
				expect.objectContaining({
					type: 'fk_on_delete_mismatch',
					table: 'posts',
				}),
			);
		});
	});

	describe('index drift', () => {
		it('should detect missing index in database', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: false },
						],
						primaryKey: 'id',
						indexes: [
							{ name: 'idx_users_email', columns: ['email'], unique: true },
						],
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: false },
						],
						primaryKey: 'id',
						indexes: [],
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.issues).toContainEqual(
				expect.objectContaining({
					type: 'missing_index_in_db',
					table: 'users',
				}),
			);
		});

		it('should detect extra index in database', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [{ name: 'id', type: 'uuid', nullable: false }],
						primaryKey: 'id',
						indexes: [],
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [{ name: 'id', type: 'uuid', nullable: false }],
						primaryKey: 'id',
						indexes: [{ name: 'idx_old', columns: ['id'], unique: false }],
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'info',
					type: 'missing_index_in_schema',
					table: 'users',
				}),
			);
		});
	});

	describe('default drift', () => {
		it('should detect default value mismatch', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{
								name: 'role',
								type: 'string',
								nullable: false,
								default: 'user',
							},
						],
						primaryKey: 'id',
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{
								name: 'role',
								type: 'string',
								nullable: false,
								default: 'admin',
							},
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.issues).toContainEqual(
				expect.objectContaining({
					severity: 'warning',
					type: 'default_mismatch',
					table: 'users',
					column: 'role',
				}),
			);
		});
	});

	describe('primary key drift', () => {
		it('should detect PK change', () => {
			const schemaModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: false },
						],
						primaryKey: ['id', 'email'],
					}),
				],
			]);

			const dbModel = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'email', type: 'string', nullable: false },
						],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.valid).toBe(false);
			expect(result.issues).toContainEqual(
				expect.objectContaining({
					type: 'primary_key_mismatch',
				}),
			);
		});
	});

	describe('result metadata', () => {
		it('should include diff in result', () => {
			const model = makeModel([
				[
					'users',
					makeTable({
						name: 'users',
						columns: [{ name: 'id', type: 'uuid', nullable: false }],
						primaryKey: 'id',
					}),
				],
			]);

			const result = verify(model, model);

			expect(result.diff).toBeDefined();
			expect(result.diff.changes).toEqual([]);
			expect(result.diff.hasDestructive).toBe(false);
		});

		it('should populate schemaTables and dbTables', () => {
			const schemaModel = makeModel([
				['users', makeTable({ name: 'users' })],
				['posts', makeTable({ name: 'posts' })],
			]);

			const dbModel = makeModel([
				['users', makeTable({ name: 'users' })],
				['comments', makeTable({ name: 'comments' })],
			]);

			const result = verify(schemaModel, dbModel);

			expect(result.schemaTables).toEqual(['users', 'posts']);
			expect(result.dbTables).toEqual(['users', 'comments']);
		});
	});
});

describe('formatVerifyResult', () => {
	it('should format valid result', () => {
		const result = verifyFromDiff(
			{
				changes: [],
				hasDestructive: false,
				summary: {
					tables: { added: 0, dropped: 0 },
					columns: { added: 0, dropped: 0, altered: 0 },
					indexes: { added: 0, dropped: 0 },
					constraints: { added: 0, dropped: 0, altered: 0 },
				},
			},
			['users', 'posts'],
			['users', 'posts'],
		);

		const output = formatVerifyResult(result);

		expect(output.split('\n')[0]).toBe('✅ Schema matches database');
		expect(output).toContain('Tables in schema: 2');
		expect(output).toContain('Tables in database: 2');
	});

	it('should format result with errors', () => {
		const diff = compareSchemata(
			makeModel([
				['users', makeTable({ name: 'users' })],
				['posts', makeTable({ name: 'posts' })],
			]),
			makeModel([['users', makeTable({ name: 'users' })]]),
		);
		const result = verifyFromDiff(diff, ['users', 'posts'], ['users']);

		const output = formatVerifyResult(result);

		expect(output.split('\n')[0]).toBe('❌ Schema drift detected');
		expect(output).toContain('1 error(s)');
	});

	it('should format result with warnings', () => {
		const diff = compareSchemata(
			makeModel([['users', makeTable({ name: 'users' })]]),
			makeModel([
				['users', makeTable({ name: 'users' })],
				['legacy', makeTable({ name: 'legacy' })],
			]),
		);
		const result = verifyFromDiff(diff, ['users'], ['users', 'legacy']);

		const output = formatVerifyResult(result);

		expect(result.valid).toBe(true);
		expect(output.split('\n')[0]).toBe('⚠️  Schema drift detected (no errors)');
		expect(output).toContain('1 warning(s)');
	});
});

describe('extension installed in another schema', () => {
	it('reports an error of its own type and escapes its terminal text', () => {
		const withSchema = (schema: string): ModelIR => ({
			...makeModel([]),
			extensions: [{ name: 'hstore', schema }],
		});
		const result = verifyFromDiff(
			compareSchemata(withSchema('managed'), withSchema('ten\nant')),
			[],
			[],
		);

		expect(result.valid).toBe(false);
		expect(result.issues).toEqual([
			{
				severity: 'error',
				type: 'extension_schema_mismatch',
				table: '',
				message:
					'extension "hstore": it is installed in schema "ten\nant", not "managed"; move it with ALTER EXTENSION "hstore" SET SCHEMA "managed", or declare it in schema "ten\nant" (some extensions cannot be moved)',
			},
		]);
		expect(formatVerifyResult(result)).toContain(
			'installed in schema "ten\\nant", not "managed"',
		);
	});
});
