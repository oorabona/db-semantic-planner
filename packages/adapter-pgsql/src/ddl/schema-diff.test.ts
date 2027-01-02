import {
	createOrm,
	InvalidOperationError,
	ModelIRImpl,
	POSTGRESQL_CAPABILITIES,
	schema,
} from '@dbsp/core';
import {
	EnumNameMapKeyMismatchError,
	recordForeignKeyName,
} from '@dbsp/core/internal';
import type {
	ColumnIR,
	EnumIR,
	ForeignKeyIR,
	IndexIR,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import type { PartitionIR } from '@dbsp/types/internal';
import { describe, expect, it, vi } from 'vitest';
import {
	canonicalizeCheckConstraints,
	comparePgDatabaseSchema,
	compareSchemata as comparePhysicalSchemata,
	createPgAdapter,
	createPgCompileOnlyAdapter,
	createPgPhysicalModel,
	generateDDL,
	generateDownSQL as generatePublicDownSQL,
	generateMigrationSQL as generatePublicMigrationSQL,
	PgPhysicalNameCollisionError,
} from '../index.js';
import { generateDDL as internalGenerateDDL } from '../internal.js';
import {
	SequenceNameCollisionError,
	SequenceNameMapKeyMismatchError,
} from '../sequence-name.js';
import { generateDDL as generateNamedDDL } from './ddl-generator.js';
import { generateDownSQL, generateMigrationSQL } from './migration-sql.js';
import {
	type CompareSchemataOptions,
	collectExpressionSurfaces,
	compareSchemata,
	ExpressionCanonicalizationUnavailableError,
	indexComparisonKey,
	type LiveForeignKeyFact,
	type SchemaChange,
} from './schema-diff.js';

// ============================================================================
// Helpers
// ============================================================================

function makeTable(overrides: Partial<TableIR> & { name: string }): TableIR {
	return {
		columns: [],
		foreignKeys: [],
		indexes: [],
		...overrides,
	};
}

function makeCol(overrides: Partial<ColumnIR> & { name: string }): ColumnIR {
	return {
		type: 'string',
		nullable: false,
		...overrides,
	};
}

function makeModel(tables: TableIR[], externalTables?: Iterable<string>) {
	const tableMap = new Map(tables.map((t) => [t.name, t]));
	return new ModelIRImpl(
		tableMap,
		new Map(),
		undefined,
		undefined,
		undefined,
		externalTables,
	);
}

function withoutAutomaticCreations(changes: readonly SchemaChange[]) {
	return changes.filter(
		(change) => change.meta?.automaticForeignKeyIndex !== true,
	);
}

function changeKinds(changes: readonly SchemaChange[]) {
	return changes.map((c) => c.kind);
}

function compareSnakeCase(
	desired: ReturnType<typeof makeModel>,
	database: ReturnType<typeof makeModel>,
	options: Omit<CompareSchemataOptions, 'dbCasing'> = {},
) {
	return comparePhysicalSchemata(
		createPgPhysicalModel({
			mode: 'logical',
			model: desired,
			schema: 'app',
			dbCasing: 'snake_case',
		}),
		createPgPhysicalModel({ mode: 'physical', model: database, schema: 'app' }),
		options,
	);
}

// ============================================================================
// Tests
// ============================================================================

describe('compareSchemata', () => {
	it('collects a present non-breaking-space index predicate as an expression surface', () => {
		const model = makeModel([
			makeTable({
				name: 'users',
				indexes: [{ name: 'idx_users_id', columns: ['id'], where: '\u00a0' }],
			}),
		]);

		expect(collectExpressionSurfaces('schema', model)).toEqual([
			'schema.users.INDEX(idx_users_id).WHERE',
		]);
	});

	it('keeps an absent predicate distinct from a present empty predicate', () => {
		const index: Omit<IndexIR, 'where'> = {
			name: 'idx_users_id',
			columns: ['id'],
		};
		expect(indexComparisonKey(index)).not.toBe(
			indexComparisonKey({ ...index, where: '' }),
		);
	});

	describe('table-level changes', () => {
		it('should detect new tables', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);
			const db = makeModel([]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('create_table');
			expect(diff.changes[0]!.table).toBe('users');
			expect(diff.changes[0]!.destructive).toBe(false);
			expect(diff.summary.tables.added).toBe(1);
		});

		it('emits the table and every column comment when creating a table', () => {
			const users = makeTable({
				name: 'users',
				comment: 'Registered user accounts',
				columns: [
					makeCol({ name: 'id', type: 'integer', comment: 'Primary key' }),
					makeCol({ name: 'email', comment: 'Primary login address' }),
				],
			});
			const schema = makeModel([users]);
			const diff = compareSchemata(schema, makeModel([]));

			expect(changeKinds(diff.changes)).toEqual([
				'create_table',
				'add_comment',
				'add_comment',
				'add_comment',
			]);
			expect(diff.changes.slice(1)).toMatchObject([
				{
					table: 'users',
					meta: { target: 'table', comment: 'Registered user accounts' },
				},
				{
					table: 'users',
					column: 'id',
					meta: { target: 'column', comment: 'Primary key' },
				},
				{
					table: 'users',
					column: 'email',
					meta: { target: 'column', comment: 'Primary login address' },
				},
			]);
		});

		it('does not drop empty table or column comments when creating a table', () => {
			const users = makeTable({
				name: 'users',
				comment: '',
				columns: [
					makeCol({ name: 'id', type: 'integer', comment: '' }),
					makeCol({ name: 'email', comment: 'Primary login address' }),
				],
			});

			const diff = compareSchemata(makeModel([users]), makeModel([]));

			expect(changeKinds(diff.changes)).toEqual([
				'create_table',
				'add_comment',
			]);
			expect(diff.changes).not.toContainEqual(
				expect.objectContaining({ kind: 'drop_comment' }),
			);
			expect(diff.changes[1]).toMatchObject({
				table: 'users',
				column: 'email',
				meta: { target: 'column', comment: 'Primary login address' },
			});
		});

		it('should detect dropped tables', () => {
			const schema = makeModel([]);
			const db = makeModel([
				makeTable({
					name: 'legacy',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('drop_table');
			expect(diff.changes[0]!.table).toBe('legacy');
			expect(diff.changes[0]!.destructive).toBe(true);
			expect(diff.hasDestructive).toBe(true);
			expect(diff.summary.tables.dropped).toBe(1);
		});

		it('should not drop declared external tables', () => {
			const posts = makeTable({
				name: 'posts',
				columns: [
					makeCol({ name: 'id', type: 'integer' }),
					makeCol({ name: 'tenant_id', type: 'integer' }),
				],
				foreignKeys: [
					{
						columns: ['tenant_id'],
						references: { table: 'tenants', columns: ['id'] },
					},
				],
			});
			const tenants = makeTable({
				name: 'tenants',
				columns: [makeCol({ name: 'id', type: 'integer' })],
			});
			const schema = makeModel([posts], ['tenants']);
			const db = makeModel([posts, tenants]);

			const diff = compareSchemata(schema, db);

			expect(
				diff.changes.some(
					(c) => c.kind === 'drop_table' && c.table === 'tenants',
				),
			).toBe(false);
		});

		it('should produce no changes for identical schemas', () => {
			const table = makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
				primaryKey: 'id',
			});
			const schema = makeModel([table]);
			const db = makeModel([table]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(0);
			expect(diff.hasDestructive).toBe(false);
		});
	});

	describe('column-level changes', () => {
		it('should detect added columns', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'email', type: 'string' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('add_column');
			expect(diff.changes[0]!.column).toBe('email');
			expect(diff.summary.columns.added).toBe(1);
		});

		it('should detect dropped columns', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'legacy_col', type: 'string' }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('drop_column');
			expect(diff.changes[0]!.destructive).toBe(true);
		});

		it('should detect type changes', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'age', type: 'integer' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'age', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_type');
			expect(diff.changes[0]!.destructive).toBe(true);
		});

		it.each([
			['varchar(120)', 'character varying(120)'],
			['timestamptz', 'timestamp with time zone'],
			['timestamptz(3)', 'timestamp(3) with time zone'],
			['int4', 'integer'],
			['varbit(8)', 'bit varying(8)'],
			['numeric(10,2)', 'numeric(10,2)'],
			['numeric(10, 2)', 'numeric(10,2)'],
		])(
			'does not false-diff equivalent originalDbType spellings (%s vs %s)',
			(authored, introspected) => {
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({ name: 'c', type: 'string', originalDbType: authored }),
						],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({
								name: 'c',
								type: 'string',
								originalDbType: introspected,
							}),
						],
					}),
				]);

				expect(compareSchemata(schema, db).changes).toHaveLength(0);
			},
		);

		it.each(['status', 'status[]'])(
			'does not false-diff target-scoped custom originalDbType identity (%s)',
			(originalDbType) => {
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({
								name: 'c',
								type: 'string',
								originalDbType,
							}),
						],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({
								name: 'c',
								type: 'string',
								originalDbType,
								originalDbTypeSchema: 'tenant_1',
								originalDbTypeSchemaScope: 'target',
							}),
						],
					}),
				]);

				expect(compareSchemata(schema, db).changes).toHaveLength(0);
			},
		);

		it('does not false-diff authored custom types against introspected absolute public identity', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'status',
							type: 'string',
							originalDbType: 'public.status',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'status',
							type: 'string',
							originalDbType: 'status',
							originalDbTypeSchema: 'public',
							originalDbTypeSchemaScope: 'absolute',
						}),
					],
				}),
			]);

			expect(compareSchemata(schema, db).changes).toEqual([]);
		});

		it.each([
			['status', []],
			['public.status', []],
			['"public"."status"', []],
			['tenant_1.status', ['alter_column_type']],
		] as const)(
			'compares %s with the type the catalog puts in the target schema public',
			(originalDbType, kinds) => {
				const model = (column: Partial<ColumnIR>) =>
					makeModel([
						makeTable({
							name: 'users',
							columns: [makeCol({ name: 'status', type: 'string', ...column })],
						}),
					]);

				expect(
					compareSchemata(
						model({ originalDbType }),
						model({
							originalDbType: 'status',
							originalDbTypeSchema: 'public',
							originalDbTypeSchemaScope: 'target',
						}),
					).changes.map(({ kind }) => kind),
				).toEqual(kinds);
			},
		);

		it('diffs absolute public custom type identity against target-scoped identity', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'c',
							type: 'string',
							originalDbType: 'status',
							originalDbTypeSchema: 'public',
							originalDbTypeSchemaScope: 'absolute',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'c',
							type: 'string',
							originalDbType: 'status',
							originalDbTypeSchema: 'tenant_1',
							originalDbTypeSchemaScope: 'target',
						}),
					],
				}),
			]);

			expect(changeKinds(compareSchemata(schema, db).changes)).toEqual([
				'alter_column_type',
			]);
		});

		it('names both schemas when homonymous types differ', () => {
			const typedIn = (
				originalDbTypeSchema: string,
				originalDbTypeSchemaScope: 'absolute' | 'target',
			) =>
				makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({
								name: 'c',
								type: 'string',
								originalDbType: 'status',
								originalDbTypeSchema,
								originalDbTypeSchemaScope,
							}),
						],
					}),
				]);

			expect(
				compareSchemata(
					typedIn('public', 'target'),
					typedIn('tenant_1', 'absolute'),
				).changes.map(({ kind, details }) => ({ kind, details })),
			).toEqual([
				{
					kind: 'alter_column_type',
					details:
						'Change type of "c" from "tenant_1".status to "public".status',
				},
			]);
		});

		it('detects quoted UDT case changes while accepting exact quoted matches', () => {
			const cases = [
				{ authored: '"Money"', introspected: '"money"' },
				{ authored: '"Money"', introspected: '"Money"' },
			];

			expect(
				cases.map(({ authored, introspected }) => {
					const schema = makeModel([
						makeTable({
							name: 'users',
							columns: [
								makeCol({
									name: 'c',
									type: 'string',
									originalDbType: authored,
								}),
							],
						}),
					]);
					const db = makeModel([
						makeTable({
							name: 'users',
							columns: [
								makeCol({
									name: 'c',
									type: 'string',
									originalDbType: introspected,
								}),
							],
						}),
					]);

					return {
						authored,
						introspected,
						changes: changeKinds(compareSchemata(schema, db).changes),
					};
				}),
			).toEqual([
				{
					authored: '"Money"',
					introspected: '"money"',
					changes: ['alter_column_type'],
				},
				{ authored: '"Money"', introspected: '"Money"', changes: [] },
			]);
		});

		it.each([
			['vector(1024)', 'vector(768)'],
			['timestamptz(6)', 'timestamp(3) with time zone'],
			['numeric(12,4)', 'numeric(10,2)'],
			['varchar(200)', 'character varying(120)'],
			['public.status', 'tenant_1.status'],
			['vector(768)', 'tenant_1.vector(1024)'],
		])(
			'detects a real modifier change in originalDbType (%s vs %s)',
			(authored, introspected) => {
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({ name: 'c', type: 'string', originalDbType: authored }),
						],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({
								name: 'c',
								type: 'string',
								originalDbType: introspected,
							}),
						],
					}),
				]);

				expect(changeKinds(compareSchemata(schema, db).changes)).toContain(
					'alter_column_type',
				);
			},
		);

		it('should detect nullable changes', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', nullable: true })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'email', type: 'string', nullable: false }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_nullable');
			expect(diff.changes[0]!.destructive).toBe(false);
		});

		it('should detect default changes', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'active', type: 'boolean', default: true }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'active', type: 'boolean', default: false }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_default');
		});

		it('ignores only absent or generated sequence defaults when both columns are auto-incrementing', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							autoIncrement: true,
						}),
					],
				}),
			]);
			const generatedDefault = { sql: "nextval('users_id_seq'::regclass)" };
			const generatedDb = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							autoIncrement: true,
							default: generatedDefault,
						}),
					],
				}),
			]);

			expect(compareSchemata(schema, generatedDb).changes).toEqual([]);

			const authoredNextvalStringDb = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							autoIncrement: true,
							default: "nextval('users_id_seq'::regclass)",
						}),
					],
				}),
			]);

			expect(
				changeKinds(compareSchemata(schema, authoredNextvalStringDb).changes),
			).toEqual(['alter_column_default']);

			const authoredDefaultDb = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							autoIncrement: true,
							default: 42,
						}),
					],
				}),
			]);

			expect(
				changeKinds(compareSchemata(schema, authoredDefaultDb).changes),
			).toEqual(['alter_column_default']);

			const plainDb = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							default: generatedDefault,
						}),
					],
				}),
			]);

			expect(changeKinds(compareSchemata(schema, plainDb).changes)).toEqual([
				'alter_column_auto_increment',
			]);
		});

		it('compares an authored auto-increment default against a generated default', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							autoIncrement: true,
							default: 42,
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'integer',
							autoIncrement: true,
							default: { sql: "nextval('users_id_seq'::regclass)" },
						}),
					],
				}),
			]);

			expect(changeKinds(compareSchemata(schema, db).changes)).toEqual([
				'alter_column_auto_increment',
			]);
		});

		it.each([
			[
				'enables a generated sequence for a declared auto-increment column',
				makeCol({ name: 'id', type: 'integer', autoIncrement: true }),
				makeCol({ name: 'id', type: 'integer' }),
				true,
				false,
			],
			[
				'disables a live serial column for a plain declaration',
				makeCol({ name: 'id', type: 'integer' }),
				makeCol({
					name: 'id',
					type: 'integer',
					autoIncrement: true,
					default: { sql: "nextval('users_id_seq'::regclass)" },
				}),
				false,
				true,
			],
			[
				'treats an authored default on an auto-increment declaration as a disable',
				makeCol({
					name: 'id',
					type: 'integer',
					autoIncrement: true,
					default: 42,
				}),
				makeCol({
					name: 'id',
					type: 'integer',
					autoIncrement: true,
					default: { sql: "nextval('users_id_seq'::regclass)" },
				}),
				false,
				true,
			],
		] as const)(
			'%s',
			(_, schemaColumn, dbColumn, autoIncrement, previousAutoIncrement) => {
				const schema = makeModel([
					makeTable({ name: 'users', columns: [schemaColumn] }),
				]);
				const db = makeModel([
					makeTable({ name: 'users', columns: [dbColumn] }),
				]);

				expect(compareSchemata(schema, db).changes).toEqual([
					expect.objectContaining({
						kind: 'alter_column_auto_increment',
						table: 'users',
						column: 'id',
						destructive: true,
						meta: {
							column: schemaColumn,
							fromColumn: dbColumn,
							autoIncrement,
							previousAutoIncrement,
							transition: autoIncrement ? 'enable' : 'disable',
						},
					}),
				]);
			},
		);

		it('reports non-default drift alongside an auto-increment transition', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'id',
							type: 'bigint',
							nullable: false,
							autoIncrement: true,
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer', nullable: true })],
				}),
			]);

			expect(changeKinds(compareSchemata(schema, db).changes)).toEqual([
				'alter_column_auto_increment',
				'alter_column_type',
				'alter_column_nullable',
			]);
		});

		it('refuses retyping a generated auto-increment column', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'bigint', autoIncrement: true }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer', autoIncrement: true }),
					],
				}),
			]);
			const diff = compareSchemata(schema, db);

			expect(changeKinds(diff.changes)).toEqual([
				'alter_column_auto_increment',
				'alter_column_type',
			]);
			expect(diff.changes[0]?.meta?.transition).toBe('retype');
			expect(() => generateMigrationSQL(diff)).toThrow(
				expect.objectContaining({ direction: 'retype' }),
			);
			expect(() => generateDownSQL(diff)).toThrow(
				expect.objectContaining({ direction: 'retype' }),
			);
		});

		it('should not flag identical defaults', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'active', type: 'boolean', default: true }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'active', type: 'boolean', default: true }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);
			expect(diff.changes).toHaveLength(0);
		});

		it('should detect unique added without emitting create_index', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: true })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);
			const kinds = changeKinds(diff.changes);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_unique');
			expect(diff.changes[0]!.column).toBe('email');
			expect(diff.changes[0]!.destructive).toBe(false);
			expect(diff.changes[0]!.meta).toEqual({ unique: true });
			expect(diff.summary.columns.altered).toBe(1);
			expect(kinds).not.toContain('create_index');
		});

		it('should detect unique removed without dropping the implicit unique index', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: false })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: true })],
					indexes: [
						{ name: 'users_email_key', columns: ['email'], unique: true },
					],
				}),
			]);

			const diff = compareSchemata(schema, db);
			const kinds = changeKinds(diff.changes);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_unique');
			expect(diff.changes[0]!.column).toBe('email');
			expect(diff.changes[0]!.destructive).toBe(true);
			expect(diff.changes[0]!.meta).toEqual({ unique: false });
			expect(kinds).not.toContain('drop_index');
			expect(kinds).not.toContain('create_index');
		});

		it('should carry the real DB unique constraint name when removing column unique', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: false })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({
							name: 'email',
							type: 'string',
							unique: true,
							uniqueConstraintName: 'users_email_custom_uq',
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_unique');
			expect(diff.changes[0]!.destructive).toBe(true);
			expect(diff.changes[0]!.meta).toEqual({
				unique: false,
				constraintName: 'users_email_custom_uq',
			});
		});

		it('should not flag unchanged missing and false unique values', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: false })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(0);
		});
	});

	describe('primary key changes', () => {
		it('should detect added PK', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('add_primary_key');
		});

		it('should detect dropped PK', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('drop_primary_key');
			expect(diff.changes[0]!.destructive).toBe(true);
			expect(diff.changes[0]!.meta).toEqual({ columns: ['id'] });
		});

		it('should detect PK column change (drop+add)', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'uuid', type: 'uuid' }),
					],
					primaryKey: 'uuid',
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'uuid', type: 'uuid' }),
					],
					primaryKey: 'id',
				}),
			]);

			const diff = compareSchemata(schema, db);

			const kinds = changeKinds(diff.changes);
			expect(kinds).toContain('drop_primary_key');
			expect(kinds).toContain('add_primary_key');
			const dropPK = diff.changes.find((c) => c.kind === 'drop_primary_key');
			const addPK = diff.changes.find((c) => c.kind === 'add_primary_key');
			expect(dropPK?.destructive).toBe(true);
			expect(addPK?.destructive).toBe(true);
			expect(dropPK?.meta).toEqual({ columns: ['id'] });
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				[],
			);
		});

		it('should handle composite PK', () => {
			const schema = makeModel([
				makeTable({
					name: 'order_items',
					columns: [
						makeCol({ name: 'order_id', type: 'integer' }),
						makeCol({ name: 'product_id', type: 'integer' }),
					],
					primaryKey: ['order_id', 'product_id'],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'order_items',
					columns: [
						makeCol({ name: 'order_id', type: 'integer' }),
						makeCol({ name: 'product_id', type: 'integer' }),
					],
					primaryKey: ['order_id', 'product_id'],
				}),
			]);

			const diff = compareSchemata(schema, db);
			expect(diff.changes).toHaveLength(0);
		});
	});

	describe('foreign key changes', () => {
		const usersFk: ForeignKeyIR = {
			columns: ['author_id'],
			references: { table: 'users', columns: ['id'] },
			onDelete: 'CASCADE',
		};

		it('should detect added FK', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
					foreignKeys: [usersFk],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(withoutAutomaticCreations(diff.changes)).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('add_foreign_key');
			expect(diff.summary.constraints.added).toBe(1);
		});

		it('should detect dropped FK', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
					foreignKeys: [usersFk],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('drop_foreign_key');
			expect(diff.changes[0]!.destructive).toBe(true);
		});

		it('should detect onDelete change', () => {
			const fkSetNull: ForeignKeyIR = { ...usersFk, onDelete: 'SET NULL' };

			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
					foreignKeys: [usersFk],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
					foreignKeys: [fkSetNull],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(withoutAutomaticCreations(diff.changes)).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_foreign_key');
			expect(diff.summary.constraints.altered).toBe(1);
		});

		it('should treat referenced schema changes as drop and add', () => {
			const schemaFk: ForeignKeyIR = {
				columns: ['external_id'],
				references: { schema: 'other', table: 'ext', columns: ['id'] },
			};
			const dbFk: ForeignKeyIR = {
				columns: ['external_id'],
				references: { table: 'ext', columns: ['id'] },
			};

			const schema = makeModel(
				[
					makeTable({
						name: 'orders',
						columns: [makeCol({ name: 'external_id', type: 'integer' })],
						foreignKeys: [schemaFk],
					}),
				],
				['ext'],
			);
			const db = makeModel(
				[
					makeTable({
						name: 'orders',
						columns: [makeCol({ name: 'external_id', type: 'integer' })],
						foreignKeys: [dbFk],
					}),
				],
				['ext'],
			);

			const diff = compareSchemata(schema, db);

			expect(
				changeKinds(withoutAutomaticCreations(diff.changes)).sort(),
			).toEqual(['add_foreign_key', 'drop_foreign_key']);
			expect(
				diff.changes.filter((c) => c.kind === 'alter_foreign_key'),
			).toHaveLength(0);
			expect(diff.summary.constraints.added).toBe(1);
			expect(diff.summary.constraints.dropped).toBe(1);
		});
	});

	describe('index changes', () => {
		const emailIdx: IndexIR = {
			name: 'idx_users_email',
			columns: ['email'],
			unique: true,
		};

		it('should detect new index', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [emailIdx],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('create_index');
			expect(diff.summary.indexes.added).toBe(1);
		});

		it('should detect dropped index', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [emailIdx],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('drop_index');
		});

		it('drops one of two live indexes with identical structure', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [{ name: 'idx_users_email', columns: ['email'] }],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [
						{ name: 'idx_users_email_a', columns: ['email'] },
						{ name: 'idx_users_email_b', columns: ['email'] },
					],
				}),
			]);

			expect(compareSchemata(schema, db).changes).toEqual([
				expect.objectContaining({
					kind: 'drop_index',
					meta: { index: { name: 'idx_users_email_b', columns: ['email'] } },
				}),
			]);
		});

		it('matches an unrecreatable duplicate before a recreatable duplicate', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [{ name: 'users_email', columns: ['email'] }],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [
						{ name: 'a_valid', columns: ['email'] },
						{ name: 'z-invalid', columns: ['email'] },
					],
				}),
			]);

			expect(compareSchemata(schema, db).changes).toEqual([
				expect.objectContaining({
					kind: 'drop_index',
					destructive: false,
					meta: { index: { name: 'a_valid', columns: ['email'] } },
				}),
			]);
		});

		it('budgets each automatic FK-index exemption and preserves live drop order', () => {
			const fk: ForeignKeyIR = {
				columns: ['user_id'],
				references: { table: 'users', columns: ['id'] },
			};
			const desired = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'user_id', type: 'integer' }),
					],
					primaryKey: 'id',
					foreignKeys: [fk],
				}),
			]);
			const oneLiveIndex = makeModel([
				...Array.from(desired.tables.values()).filter(
					(table) => table.name !== 'posts',
				),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'user_id', type: 'integer' }),
					],
					primaryKey: 'id',
					foreignKeys: [fk],
					indexes: [{ name: 'idx_posts_user_id', columns: ['user_id'] }],
				}),
			]);
			const twoLiveIndexes = makeModel([
				...Array.from(oneLiveIndex.tables.values()).filter(
					(table) => table.name !== 'posts',
				),
				{
					...oneLiveIndex.getTable('posts')!,
					indexes: [
						{ name: 'idx_posts_user_id', columns: ['user_id'] },
						{ name: 'manual_duplicate', columns: ['user_id'] },
					],
				},
			]);

			const compare = (database: ReturnType<typeof makeModel>) =>
				comparePhysicalSchemata(
					createPgPhysicalModel({
						mode: 'logical',
						model: desired,
						schema: 'app',
					}),
					createPgPhysicalModel({
						mode: 'physical',
						model: database,
						schema: 'app',
					}),
				);

			expect(compare(oneLiveIndex).changes).toEqual([]);
			expect(compare(twoLiveIndexes).changes).toEqual([
				expect.objectContaining({
					kind: 'drop_index',
					table: 'posts',
					meta: expect.objectContaining({
						index: expect.objectContaining({ name: 'manual_duplicate' }),
					}),
				}),
			]);
		});

		it('reserves the allocated automatic FK index before reporting a surplus duplicate', () => {
			const fk: ForeignKeyIR = {
				columns: ['user_id'],
				references: { table: 'users', columns: ['id'] },
			};
			const desired = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'user_id', type: 'integer' }),
					],
					primaryKey: 'id',
					foreignKeys: [fk],
				}),
			]);
			const live = makeModel([
				...Array.from(desired.tables.values()).filter(
					(table) => table.name !== 'posts',
				),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'user_id', type: 'integer' }),
					],
					primaryKey: 'id',
					foreignKeys: [fk],
					indexes: [
						{ name: 'idx_posts_user_id', columns: ['user_id'] },
						{ name: 'z-invalid', columns: ['user_id'] },
					],
				}),
			]);

			const diff = comparePhysicalSchemata(
				createPgPhysicalModel({
					mode: 'logical',
					model: desired,
					schema: 'app',
				}),
				createPgPhysicalModel({ mode: 'physical', model: live, schema: 'app' }),
			);
			expect(diff.changes).toEqual([
				expect.objectContaining({
					kind: 'drop_index',
					table: 'posts',
					destructive: true,
					meta: expect.objectContaining({
						index: expect.objectContaining({ name: 'z-invalid' }),
					}),
				}),
			]);
		});

		it('escapes an unmanaged index name in drop details but keeps metadata raw', () => {
			const index = { name: 'idx_users\\nmanual', columns: ['email'] };
			const diff = compareSchemata(
				makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
					}),
				]),
				makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [index],
					}),
				]),
			);
			const drop = diff.changes[0]!;
			expect(drop.details).toBe('Drop index idx_users\\\\nmanual');
			expect(drop.details).not.toContain('\n');
			expect(drop.meta?.index).toEqual(index);
		});

		it('reports database expression and unrepresentable indexes as destructive drift', () => {
			const plainIdx: IndexIR = {
				name: 'idx_users_email',
				columns: ['email'],
			};
			const uniqueIdx: IndexIR = {
				name: 'uq_users_email',
				columns: ['email'],
				unique: true,
			};
			const expressionIdx: IndexIR = {
				name: 'idx_users_lower_email',
				columns: [],
				expressions: ['lower(email)'],
			};
			const rejectedNameIdx: IndexIR = {
				name: 'idx-users-email',
				columns: ['email'],
			};
			const rejectedMethodIdx: IndexIR = {
				name: 'idx_users_email_rum',
				columns: ['email'],
				method: 'rum',
			};
			const rejectedOpclassIdx: IndexIR = {
				name: 'idx_users_email_pattern',
				columns: ['email'],
				opclass: { email: 'text-pattern-ops' },
			};
			const schemaRejectedIdx: IndexIR = {
				name: 'idx_users_email_nulls_not_distinct',
				columns: ['email'],
				unique: false,
				nullsNotDistinct: true,
			};

			const modelWithoutIndex = () =>
				makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
					}),
				]);
			const modelWithIndex = (idx: IndexIR) =>
				makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [idx],
					}),
				]);
			const diffForDroppedIndex = (idx: IndexIR) =>
				compareSchemata(modelWithoutIndex(), modelWithIndex(idx));
			const expectDestructiveDbIndexDrift = (idx: IndexIR) => {
				const diff = compareSchemata(modelWithoutIndex(), modelWithIndex(idx));
				expect(diff.changes).toEqual([
					expect.objectContaining({
						kind: 'drop_index',
						destructive: true,
						meta: { index: idx },
					}),
				]);
				expect(
					generateMigrationSQL(diff, { includeDestructive: false }),
				).toEqual([]);
			};

			const plainDiff = diffForDroppedIndex(plainIdx);
			const uniqueDiff = diffForDroppedIndex(uniqueIdx);

			expect(plainDiff.changes[0]).toMatchObject({
				kind: 'drop_index',
				destructive: false,
			});
			expect(
				generateMigrationSQL(plainDiff, { includeDestructive: false }),
			).toEqual(['DROP INDEX IF EXISTS "idx_users_email";']);
			expect(uniqueDiff.changes[0]).toMatchObject({
				kind: 'drop_index',
				destructive: true,
			});
			expect(
				generateMigrationSQL(uniqueDiff, { includeDestructive: false }),
			).toEqual([]);
			expect(
				generateDownSQL(uniqueDiff, { includeDestructive: false }),
			).toEqual([]);

			for (const idx of [
				expressionIdx,
				rejectedNameIdx,
				rejectedMethodIdx,
				rejectedOpclassIdx,
				schemaRejectedIdx,
			]) {
				expectDestructiveDbIndexDrift(idx);
			}
		});

		it('emits declared unsupported index requests on existing tables and fails loudly in SQL generation', () => {
			const rumIdx: IndexIR = {
				name: 'idx_users_email_rum',
				columns: ['email'],
				method: 'rum',
			};
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [rumIdx],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toEqual([
				expect.objectContaining({
					kind: 'create_index',
					table: 'users',
					destructive: false,
					meta: expect.objectContaining({ index: rumIdx }),
				}),
			]);
			expect(diff.summary.indexes.added).toBe(1);
			expect(() => generateMigrationSQL(diff)).toThrow(
				/Invalid index method: "rum"/,
			);
		});

		it('emits declared unsupported index requests on new tables and fails loudly in SQL generation', () => {
			const rumIdx: IndexIR = {
				name: 'idx_users_email_rum',
				columns: ['email'],
				method: 'rum',
			};
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [rumIdx],
				}),
			]);
			const db = makeModel([]);

			const diff = compareSchemata(schema, db);

			expect(changeKinds(diff.changes)).toEqual([
				'create_table',
				'create_index',
			]);
			expect(diff.changes[1]).toMatchObject({
				kind: 'create_index',
				table: 'users',
				destructive: false,
				meta: expect.objectContaining({ index: rumIdx }),
			});
			expect(() => generateMigrationSQL(diff)).toThrow(
				/Invalid index method: "rum"/,
			);
		});

		it('does not drop an FK auto-index when a declared FK-column index is unsupported', () => {
			const rumIdx: IndexIR = {
				name: 'idx_posts_author_id_rum',
				columns: ['author_id'],
				method: 'rum',
			};
			const fk: ForeignKeyIR = {
				columns: ['author_id'],
				references: { table: 'users', columns: ['id'] },
			};
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'author_id', type: 'integer' }),
					],
					primaryKey: 'id',
					foreignKeys: [fk],
					indexes: [rumIdx],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'author_id', type: 'integer' }),
					],
					primaryKey: 'id',
					foreignKeys: [fk],
					indexes: [
						{
							name: 'idx_posts_author_id',
							columns: ['author_id'],
							unique: false,
						},
					],
				}),
			]);

			const diff = compareSchemata(schema, db);
			const kinds = changeKinds(diff.changes);

			expect(kinds).toContain('create_index');
			expect(kinds).not.toContain('drop_index');
			expect(() => generateMigrationSQL(diff)).toThrow(
				/Invalid index method: "rum"/,
			);

			const duplicateAutoIndexDb = makeModel(
				Array.from(db.tables.values()).map((table) =>
					table.name === 'posts'
						? {
								...table,
								indexes: [
									...table.indexes,
									{ name: 'manual_duplicate', columns: ['author_id'] },
								],
							}
						: table,
				),
			);
			expect(
				changeKinds(compareSchemata(schema, duplicateAutoIndexDb).changes),
			).toContain('drop_index');
		});

		it('preserves the full lookup index beside a declared partial FK-column index', () => {
			const fk: ForeignKeyIR = {
				columns: ['user_id'],
				references: { table: 'users', columns: ['id'] },
			};
			const partialIndex: IndexIR = {
				name: 'idx_posts_user_id_partial',
				columns: ['user_id'],
				where: 'id > 0',
			};
			const users = makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
				primaryKey: 'id',
			});
			const posts = makeTable({
				name: 'posts',
				columns: [
					makeCol({ name: 'id', type: 'integer' }),
					makeCol({ name: 'user_id', type: 'integer' }),
				],
				primaryKey: 'id',
				foreignKeys: [fk],
				indexes: [partialIndex],
			});
			const dbPosts = {
				...posts,
				indexes: [
					partialIndex,
					{ name: 'idx_posts_user_id', columns: ['user_id'] },
				],
			};

			expect(
				compareSchemata(makeModel([users, posts]), makeModel([users, dbPosts]))
					.changes,
			).toEqual([]);
		});

		it('should match indexes by columns+unique, not name', () => {
			const schemaIdx: IndexIR = {
				name: 'new_name',
				columns: ['email'],
				unique: true,
			};

			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [schemaIdx],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string' })],
					indexes: [emailIdx],
				}),
			]);

			// Same columns, same unique → no change (names differ but that's cosmetic)
			const diff = compareSchemata(schema, db);
			expect(diff.changes).toHaveLength(0);
		});

		describe('Index enhancements', () => {
			it('should detect index method change as drop+create', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_posts_body',
					columns: ['body'],
					method: 'gin',
				};
				const dbIdx: IndexIR = {
					name: 'idx_posts_body',
					columns: ['body'],
					// no method → btree (default)
				};

				const schema = makeModel([
					makeTable({
						name: 'posts',
						columns: [makeCol({ name: 'body', type: 'string' })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'posts',
						columns: [makeCol({ name: 'body', type: 'string' })],
						indexes: [dbIdx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				const kinds = changeKinds(diff.changes);
				expect(kinds).toContain('create_index');
				expect(kinds).toContain('drop_index');
			});

			it('should detect partial index WHERE change', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_users_active_email',
					columns: ['email'],
					where: 'active = true',
				};
				const dbIdx: IndexIR = {
					name: 'idx_users_active_email',
					columns: ['email'],
					// no WHERE
				};

				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [dbIdx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				const kinds = changeKinds(diff.changes);
				expect(kinds).toContain('create_index');
				expect(kinds).toContain('drop_index');
			});

			it('should detect unique NULLS NOT DISTINCT change', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_users_email_unique',
					columns: ['email'],
					unique: true,
					nullsNotDistinct: true,
				};
				const dbIdx: IndexIR = {
					name: 'idx_users_email_unique',
					columns: ['email'],
					unique: true,
				};

				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [dbIdx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				const kinds = changeKinds(diff.changes);
				expect(kinds).toContain('create_index');
				expect(kinds).toContain('drop_index');
			});

			it('should match identical unique NULLS NOT DISTINCT indexes', () => {
				const idx: IndexIR = {
					name: 'idx_users_email_unique',
					columns: ['email'],
					unique: true,
					nullsNotDistinct: true,
				};

				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [idx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [idx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				expect(diff.changes).toHaveLength(0);
			});

			it('should detect drift from plain unique to NULLS NOT DISTINCT unique', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_users_email_unique',
					columns: ['email'],
					unique: true,
				};
				const dbIdx: IndexIR = {
					name: 'idx_users_email_unique',
					columns: ['email'],
					unique: true,
					nullsNotDistinct: true,
				};

				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [dbIdx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				const kinds = changeKinds(diff.changes);
				expect(kinds).toContain('create_index');
				expect(kinds).toContain('drop_index');
			});

			it('should compare covering indexes by INCLUDE columns', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_posts_slug_covering',
					columns: ['slug'],
					include: ['title'],
				};
				const matchingDbIdx: IndexIR = {
					name: 'idx_posts_slug_covering_renamed',
					columns: ['slug'],
					include: ['title'],
				};
				const differentDbIdx: IndexIR = {
					name: 'idx_posts_slug_covering',
					columns: ['slug'],
					include: ['summary'],
				};
				const schema = makeModel([
					makeTable({
						name: 'posts',
						columns: [
							makeCol({ name: 'slug', type: 'string' }),
							makeCol({ name: 'title', type: 'string' }),
							makeCol({ name: 'summary', type: 'string' }),
						],
						indexes: [schemaIdx],
					}),
				]);

				const matchingDiff = compareSchemata(
					schema,
					makeModel([
						makeTable({
							name: 'posts',
							columns: [
								makeCol({ name: 'slug', type: 'string' }),
								makeCol({ name: 'title', type: 'string' }),
								makeCol({ name: 'summary', type: 'string' }),
							],
							indexes: [matchingDbIdx],
						}),
					]),
				);
				const differentDiff = compareSchemata(
					schema,
					makeModel([
						makeTable({
							name: 'posts',
							columns: [
								makeCol({ name: 'slug', type: 'string' }),
								makeCol({ name: 'title', type: 'string' }),
								makeCol({ name: 'summary', type: 'string' }),
							],
							indexes: [differentDbIdx],
						}),
					]),
				);

				expect(matchingDiff.changes).toHaveLength(0);
				expect(changeKinds(differentDiff.changes)).toEqual([
					'create_index',
					'drop_index',
				]);
			});

			it('should detect opclass change', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_posts_title',
					columns: ['title'],
					method: 'gin',
					opclass: { title: 'gin_trgm_ops' },
				};
				const dbIdx: IndexIR = {
					name: 'idx_posts_title',
					columns: ['title'],
					method: 'gin',
					// no opclass → default
				};

				const schema = makeModel([
					makeTable({
						name: 'posts',
						columns: [makeCol({ name: 'title', type: 'string' })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'posts',
						columns: [makeCol({ name: 'title', type: 'string' })],
						indexes: [dbIdx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				const kinds = changeKinds(diff.changes);
				expect(kinds).toContain('create_index');
				expect(kinds).toContain('drop_index');
			});

			it('should detect WITH params change', () => {
				const schemaIdx: IndexIR = {
					name: 'idx_embeddings',
					columns: ['vec'],
					method: 'hnsw',
					with: { m: '16' },
				};
				const dbIdx: IndexIR = {
					name: 'idx_embeddings',
					columns: ['vec'],
					method: 'hnsw',
					// no WITH params
				};

				const schema = makeModel([
					makeTable({
						name: 'embeddings',
						columns: [makeCol({ name: 'vec', type: 'string' })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'embeddings',
						columns: [makeCol({ name: 'vec', type: 'string' })],
						indexes: [dbIdx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				const kinds = changeKinds(diff.changes);
				expect(kinds).toContain('create_index');
				expect(kinds).toContain('drop_index');
			});

			it('should ignore identical enhanced indexes', () => {
				const idx: IndexIR = {
					name: 'idx_posts_title_trgm',
					columns: ['title'],
					method: 'gin',
					opclass: { title: 'gin_trgm_ops' },
					where: 'published = true',
					with: { fastupdate: 'on' },
				};

				const schema = makeModel([
					makeTable({
						name: 'posts',
						columns: [makeCol({ name: 'title', type: 'string' })],
						indexes: [idx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'posts',
						columns: [makeCol({ name: 'title', type: 'string' })],
						indexes: [idx],
					}),
				]);

				const diff = compareSchemata(schema, db);
				expect(diff.changes).toHaveLength(0);
			});

			it('orders structured index options by code unit', () => {
				const composed = '\u00e9';
				const decomposed = 'e\u0301';
				expect(
					indexComparisonKey({
						columns: ['title'],
						with: { [composed]: '1', [decomposed]: '2' },
					}),
				).toEqual(
					indexComparisonKey({
						columns: ['title'],
						with: { [decomposed]: '2', [composed]: '1' },
					}),
				);
			});
		});

		describe('implicit unique index suppression', () => {
			it('should not emit drop_index for col.unique=true implicit index', () => {
				// Schema: column with unique: true (no explicit index in indexes[])
				// DB: introspection adds the implicit unique index to indexes[]
				// Expected: no drop_index emitted — the index is auto-managed
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string', unique: true })],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string', unique: true })],
						indexes: [
							{ name: 'users_email_key', columns: ['email'], unique: true },
						],
					}),
				]);

				const diff = compareSchemata(schema, db);
				expect(diff.changes).toHaveLength(0);
			});

			it('should still emit drop_index for explicit non-auto unique indexes', () => {
				// A unique index NOT backed by col.unique=true should still be dropped
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string' })],
						indexes: [
							{ name: 'idx_users_email', columns: ['email'], unique: true },
						],
					}),
				]);

				const diff = compareSchemata(schema, db);
				expect(diff.changes).toHaveLength(1);
				expect(diff.changes[0]!.kind).toBe('drop_index');
			});

			it('should still emit drop_index for explicit unique indexes when dropping col.unique', () => {
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({ name: 'email', type: 'string', unique: false }),
						],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string', unique: true })],
						indexes: [
							{ name: 'idx_users_email', columns: ['email'], unique: true },
						],
					}),
				]);

				const diff = compareSchemata(schema, db);
				expect(changeKinds(diff.changes)).toEqual([
					'alter_column_unique',
					'drop_index',
				]);
			});

			it('should suppress drop_index for multiple unique columns', () => {
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({ name: 'email', type: 'string', unique: true }),
							makeCol({ name: 'username', type: 'string', unique: true }),
						],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [
							makeCol({ name: 'email', type: 'string', unique: true }),
							makeCol({ name: 'username', type: 'string', unique: true }),
						],
						indexes: [
							{ name: 'users_email_key', columns: ['email'], unique: true },
							{
								name: 'users_username_key',
								columns: ['username'],
								unique: true,
							},
						],
					}),
				]);

				const diff = compareSchemata(schema, db);
				expect(diff.changes).toHaveLength(0);
			});

			it('should not suppress explicit index on a unique col when col.unique differs', () => {
				// Explicit index in schema.indexes[] overrides the auto-unique suppression
				const schemaIdx: IndexIR = {
					name: 'idx_email_custom',
					columns: ['email'],
					unique: true,
				};
				const schema = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string', unique: true })],
						indexes: [schemaIdx],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'email', type: 'string', unique: true })],
						indexes: [schemaIdx],
					}),
				]);

				// Explicit index matches DB index → no diff
				const diff = compareSchemata(schema, db);
				expect(diff.changes).toHaveLength(0);
			});
		});
	});

	describe('complex scenarios', () => {
		it('should handle multiple changes across tables', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'email', type: 'string' }),
					],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'orders',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'user_id', type: 'integer' }),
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
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
					primaryKey: 'id',
				}),
			]);

			const diff = compareSchemata(schema, db);

			const kinds = changeKinds(diff.changes);
			// orders is new table, email is new column
			expect(kinds).toContain('create_table');
			expect(kinds).toContain('add_column');
			expect(diff.summary.tables.added).toBe(1);
			expect(diff.summary.columns.added).toBe(1);
		});

		it('should correctly set hasDestructive', () => {
			// No destructive changes
			const schema1 = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'new_col', type: 'string' }),
					],
				}),
			]);
			const db1 = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);

			expect(compareSchemata(schema1, db1).hasDestructive).toBe(false);

			// With destructive changes
			const schema2 = makeModel([]);
			const db2 = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
			]);

			expect(compareSchemata(schema2, db2).hasDestructive).toBe(true);
		});
	});

	describe('meta enrichment for DOWN SQL', () => {
		it('should include oldNullable in alter_column_nullable meta', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'name', type: 'string', nullable: false }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'name', type: 'string', nullable: true }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			const change = diff.changes.find(
				(c) => c.kind === 'alter_column_nullable',
			);
			expect(change).toBeDefined();
			expect(change!.meta?.nullable).toBe(false);
			expect(change!.meta?.oldNullable).toBe(true);
		});

		it('should include oldDefault in alter_column_default meta', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'status', type: 'string', default: 'active' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'status', type: 'string', default: 'pending' }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			const change = diff.changes.find(
				(c) => c.kind === 'alter_column_default',
			);
			expect(change).toBeDefined();
			expect(change!.meta?.default).toBe('active');
			expect(change!.meta?.oldDefault).toBe('pending');
		});

		it('should include oldDefault as undefined when DB had no default', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'status', type: 'string', default: 'active' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'status', type: 'string' }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			const change = diff.changes.find(
				(c) => c.kind === 'alter_column_default',
			);
			expect(change).toBeDefined();
			expect(change!.meta?.default).toBe('active');
			expect(change!.meta?.oldDefault).toBeUndefined();
		});

		it('should include oldFk in alter_foreign_key meta', () => {
			const schemaFk: ForeignKeyIR = {
				columns: ['author_id'],
				references: { table: 'users', columns: ['id'] },
				onDelete: 'CASCADE',
			};
			const dbFk: ForeignKeyIR = {
				columns: ['author_id'],
				references: { table: 'users', columns: ['id'] },
				onDelete: 'SET NULL',
			};

			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
					foreignKeys: [schemaFk],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'integer' })],
				}),
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'integer' })],
					foreignKeys: [dbFk],
				}),
			]);

			const diff = compareSchemata(schema, db);

			const change = diff.changes.find((c) => c.kind === 'alter_foreign_key');
			expect(change).toBeDefined();
			expect(change!.meta?.fk).toEqual(schemaFk);
			expect(change!.meta?.oldFk).toEqual(dbFk);
			expect(change!.meta?.previousOnDelete).toBe('SET NULL');
		});
	});

	describe('type equivalence', () => {
		it('should not flag timestamp vs datetime as a type change', () => {
			const schema = makeModel([
				makeTable({
					name: 'events',
					columns: [
						makeCol({ name: 'created_at', type: 'timestamp' }),
						makeCol({ name: 'updated_at', type: 'timestamp' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'events',
					columns: [
						makeCol({ name: 'created_at', type: 'datetime' }),
						makeCol({ name: 'updated_at', type: 'datetime' }),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(withoutAutomaticCreations(diff.changes)).toHaveLength(0);
		});

		it('treats an omitted predicate on an implicit unique index as absent', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: true })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'email', type: 'string', unique: true })],
					indexes: [
						{
							name: 'users_email_key',
							columns: ['email'],
							unique: true,
						},
					],
				}),
			]);

			expect(compareSchemata(schema, db).changes).toEqual([]);
		});

		it('should flag number vs integer as a type change (number can be NUMERIC)', () => {
			const schema = makeModel([
				makeTable({
					name: 'counters',
					columns: [makeCol({ name: 'count', type: 'number' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'counters',
					columns: [makeCol({ name: 'count', type: 'integer' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_type');
		});

		it('should still flag genuinely different types', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'data', type: 'jsonb' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'data', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_type');
		});
	});

	describe('default comparison', () => {
		it('compares PostgreSQL casts verbatim on the pure path', () => {
			const schema = makeModel([
				makeTable({
					name: 'tasks',
					columns: [
						makeCol({ name: 'status', type: 'string', default: 'pending' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'tasks',
					columns: [
						makeCol({
							name: 'status',
							type: 'string',
							default: "'pending'::character varying",
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
		});

		it('compares empty-string casts verbatim on the pure path', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({ name: 'description', type: 'text', default: '' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'description',
							type: 'text',
							default: "''::text",
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
		});

		it('should not strip casts from function calls', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'id',
							type: 'uuid',
							default: 'gen_random_uuid()',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'id',
							type: 'uuid',
							default: 'gen_random_uuid()',
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(withoutAutomaticCreations(diff.changes)).toHaveLength(0);
		});

		it('should still flag genuinely different defaults', () => {
			const schema = makeModel([
				makeTable({
					name: 'tasks',
					columns: [
						makeCol({ name: 'status', type: 'string', default: 'active' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'tasks',
					columns: [
						makeCol({
							name: 'status',
							type: 'string',
							default: "'pending'::character varying",
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_default');
		});
	});

	describe('dbCasing: snake_case', () => {
		it('should match camelCase schema columns to snake_case DB columns', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'createdAt', type: 'timestamp' }),
						makeCol({ name: 'emailVerified', type: 'boolean' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'created_at', type: 'timestamp' }),
						makeCol({ name: 'email_verified', type: 'boolean' }),
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('should match camelCase table names to snake_case DB table names', () => {
			const schema = makeModel([
				makeTable({
					name: 'envVariables',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'env_variables',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('should match camelCase PK columns to snake_case DB PK', () => {
			const schema = makeModel([
				makeTable({
					name: 'orderItems',
					columns: [
						makeCol({ name: 'orderId', type: 'integer' }),
						makeCol({ name: 'productId', type: 'integer' }),
					],
					primaryKey: ['orderId', 'productId'],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'order_items',
					columns: [
						makeCol({ name: 'order_id', type: 'integer' }),
						makeCol({ name: 'product_id', type: 'integer' }),
					],
					primaryKey: ['order_id', 'product_id'],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('should match camelCase FK columns and referenced table to snake_case DB', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
				}),
				makeTable({
					name: 'apiTokens',
					columns: [makeCol({ name: 'userId', type: 'uuid' })],
					foreignKeys: [
						{
							columns: ['userId'],
							references: { table: 'users', columns: ['id'] },
							onDelete: 'CASCADE',
						},
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
				}),
				makeTable({
					name: 'api_tokens',
					columns: [makeCol({ name: 'user_id', type: 'uuid' })],
					foreignKeys: [
						{
							columns: ['user_id'],
							references: { table: 'users', columns: ['id'] },
							onDelete: 'CASCADE',
						},
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toEqual([]);
		});

		it('should match camelCase CHECK constraint names to snake_case DB names', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'age', type: 'integer' }),
					],
					checkConstraints: [
						{
							name: 'usersAgeCheck',
							expression: 'CHECK ((age > 0))',
						},
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'age', type: 'integer' }),
					],
					checkConstraints: [
						{
							name: 'users_age_check',
							expression: 'CHECK ((age > 0))',
						},
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('throws when authored CHECK names collide after database casing', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'age', type: 'integer' }),
					],
					checkConstraints: [
						{
							name: 'myCheck',
							expression: 'CHECK ((age > 0))',
						},
						{
							name: 'my_check',
							expression: 'CHECK ((age < 150))',
						},
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'age', type: 'integer' }),
					],
				}),
			]);

			expect(() => compareSnakeCase(schema, db)).toThrow(
				'PostgreSQL physical name collision in constraint',
			);
		});

		it('should not churn an existing old-name FK auto-index', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'authorId', type: 'uuid' }),
					],
					primaryKey: 'id',
					foreignKeys: [
						{
							columns: ['authorId'],
							references: { table: 'users', columns: ['id'] },
						},
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'author_id', type: 'uuid' }),
					],
					primaryKey: 'id',
					foreignKeys: [
						{
							columns: ['author_id'],
							references: { table: 'users', columns: ['id'] },
						},
					],
					indexes: [
						{
							name: 'idx_posts_authorId',
							columns: ['author_id'],
							unique: false,
						},
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('keeps a legacy FK auto-index when a leading composite index now covers it', () => {
			const foreignKey: ForeignKeyIR = {
				columns: ['author_id'],
				references: { table: 'users', columns: ['id'] },
			};
			const compositeIndex: IndexIR = {
				name: 'posts_author_id_id_index',
				columns: ['author_id', 'id'],
			};
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'author_id', type: 'uuid' }),
					],
					primaryKey: 'id',
					foreignKeys: [foreignKey],
					indexes: [compositeIndex],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'id', type: 'uuid' })],
					primaryKey: 'id',
				}),
				makeTable({
					name: 'posts',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'author_id', type: 'uuid' }),
					],
					primaryKey: 'id',
					foreignKeys: [foreignKey],
					indexes: [
						compositeIndex,
						{ name: 'idx_posts_author_id', columns: ['author_id'] },
					],
				}),
			]);

			expect(compareSchemata(schema, db).changes).toEqual([]);
		});

		it('normalizes index names so same-name replacements are all-or-nothing under dbCasing', () => {
			const schema = makeModel([
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'authorId', type: 'uuid' })],
					indexes: [
						{
							name: 'idx_posts_authorId',
							columns: ['authorId'],
							unique: false,
						},
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'posts',
					columns: [makeCol({ name: 'author_id', type: 'uuid' })],
					indexes: [
						{
							name: 'idx_posts_author_id',
							columns: ['author_id'],
							unique: true,
						},
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toEqual([
				expect.objectContaining({
					kind: 'create_index',
					destructive: true,
				}),
				expect.objectContaining({
					kind: 'drop_index',
					destructive: true,
				}),
			]);
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				[],
			);
		});

		it('should keep the names of a target in another schema while normalizing FK casing', () => {
			const schema = makeModel(
				[
					makeTable({
						name: 'apiTokens',
						columns: [makeCol({ name: 'tenantUserId', type: 'uuid' })],
						foreignKeys: [
							{
								columns: ['tenantUserId'],
								references: {
									schema: 'authData',
									table: 'tenant_users',
									columns: ['id'],
								},
							},
						],
					}),
				],
				['tenantUsers'],
			);
			const db = makeModel(
				[
					makeTable({
						name: 'api_tokens',
						columns: [makeCol({ name: 'tenant_user_id', type: 'uuid' })],
						foreignKeys: [
							{
								columns: ['tenant_user_id'],
								references: {
									schema: 'authData',
									table: 'tenant_users',
									columns: ['id'],
								},
							},
						],
					}),
				],
				['tenant_users'],
			);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toEqual([]);
		});

		it('should diff a target in another schema whose table name needs the casing (#1522)', () => {
			const model = (table: string, column: string, target: string) =>
				makeModel([
					makeTable({
						name: table,
						columns: [makeCol({ name: column, type: 'uuid' })],
						foreignKeys: [
							{
								columns: [column],
								references: {
									schema: 'auth',
									table: target,
									columns: ['id'],
								},
							},
						],
					}),
				]);

			const diff = compareSnakeCase(
				model('apiTokens', 'tenantUserId', 'tenantUsers'),
				model('api_tokens', 'tenant_user_id', 'tenant_users'),
			);

			expect(diff.changes.map(({ kind }) => kind).sort()).toEqual([
				'add_foreign_key',
				'drop_foreign_key',
			]);
		});

		it('should diff a target in another schema whose column needs the casing (#1522)', () => {
			const model = (table: string, column: string, target: string) =>
				makeModel([
					makeTable({
						name: table,
						columns: [makeCol({ name: column, type: 'uuid' })],
						foreignKeys: [
							{
								columns: [column],
								references: {
									schema: 'auth',
									table: 'users',
									columns: [target],
								},
							},
						],
					}),
				]);

			const diff = compareSnakeCase(
				model('apiTokens', 'userId', 'AccountID'),
				model('api_tokens', 'user_id', 'account_id'),
			);

			expect(diff.changes.map(({ kind }) => kind).sort()).toEqual([
				'add_foreign_key',
				'drop_foreign_key',
			]);
		});

		it('should diff when only referenced physical schema casing differs', () => {
			const schema = makeModel([
				makeTable({
					name: 'apiTokens',
					columns: [makeCol({ name: 'tenantUserId', type: 'uuid' })],
					foreignKeys: [
						{
							columns: ['tenantUserId'],
							references: {
								schema: 'authData',
								table: 'tenant_users',
								columns: ['id'],
							},
						},
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'api_tokens',
					columns: [makeCol({ name: 'tenant_user_id', type: 'uuid' })],
					foreignKeys: [
						{
							columns: ['tenant_user_id'],
							references: {
								schema: 'auth_data',
								table: 'tenant_users',
								columns: ['id'],
							},
						},
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(
				changeKinds(withoutAutomaticCreations(diff.changes)).sort(),
			).toEqual(['add_foreign_key', 'drop_foreign_key']);
		});

		it('should match camelCase index columns to snake_case DB', () => {
			const schema = makeModel([
				makeTable({
					name: 'apiTokens',
					columns: [makeCol({ name: 'tokenHash', type: 'string' })],
					indexes: [{ columns: ['tokenHash'], unique: true }],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'api_tokens',
					columns: [makeCol({ name: 'token_hash', type: 'string' })],
					indexes: [{ columns: ['token_hash'], unique: true }],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('should still detect real differences with casing normalization', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'createdAt', type: 'timestamp' }),
						makeCol({ name: 'newColumn', type: 'string' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'uuid' }),
						makeCol({ name: 'created_at', type: 'timestamp' }),
					],
				}),
			]);

			const diff = compareSnakeCase(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('add_column');
			expect(diff.changes[0]!.column).toBe('new_column');
		});

		it('should produce no changes without dbCasing for same-casing schemas', () => {
			// Verify backward compatibility: no options = no normalization
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'created_at', type: 'timestamp' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'created_at', type: 'timestamp' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(0);
		});
	});

	// ==========================================================================
	describe('originalDbType comparison', () => {
		it('detects vector dimension change via originalDbType', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'embedding',
							type: 'text',
							originalDbType: 'vector(1024)',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'embedding',
							type: 'text',
							originalDbType: 'vector(768)',
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_type');
			expect(diff.changes[0]!.meta).toMatchObject({
				fromType: 'vector(768)',
				toType: 'vector(1024)',
			});
		});

		it('detects precision change via originalDbType', () => {
			const schema = makeModel([
				makeTable({
					name: 'orders',
					columns: [
						makeCol({
							name: 'price',
							type: 'decimal',
							originalDbType: 'numeric(12,4)',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'orders',
					columns: [
						makeCol({
							name: 'price',
							type: 'decimal',
							originalDbType: 'numeric(10,2)',
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_type');
		});

		it('ignores matching originalDbType', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'embedding',
							type: 'text',
							originalDbType: 'vector(768)',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'embedding',
							type: 'text',
							originalDbType: 'vector(768)',
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(0);
		});

		it('treats an empty declared originalDbType as absent', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'value',
							type: 'string',
							originalDbType: '',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'value',
							type: 'string',
							originalDbType: 'text',
						}),
					],
				}),
			]);

			expect(changeKinds(compareSchemata(schema, db).changes)).not.toContain(
				'alter_column_type',
			);
		});

		it.each([
			{
				name: 'JSONB',
				authoredType: 'json' as ColumnIR['type'],
				authoredDbType: 'JSONB',
				liveType: 'jsonb' as ColumnIR['type'],
				liveDbType: 'jsonb',
			},
			{
				name: 'REAL',
				authoredType: 'number' as ColumnIR['type'],
				authoredDbType: 'REAL',
				liveType: 'decimal' as ColumnIR['type'],
				liveDbType: 'float4',
			},
			{
				name: 'vector(1024)',
				authoredType: 'json' as ColumnIR['type'],
				authoredDbType: 'vector(1024)',
				liveType: 'string' as ColumnIR['type'],
				liveDbType: 'vector(1024)',
			},
		])(
			'does not fall through to neutral types after matching physical %s',
			({ authoredType, authoredDbType, liveType, liveDbType }) => {
				const schema = makeModel([
					makeTable({
						name: 'items',
						columns: [
							makeCol({
								name: 'value',
								type: authoredType,
								originalDbType: authoredDbType,
							}),
						],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'items',
						columns: [
							makeCol({
								name: 'value',
								type: liveType,
								originalDbType: liveDbType,
							}),
						],
					}),
				]);

				expect(changeKinds(compareSchemata(schema, db).changes)).not.toContain(
					'alter_column_type',
				);
			},
		);

		const emittedTypeCases: readonly [
			ColumnIR['type'],
			ColumnIR['type'],
			string,
		][] = [
			['json', 'jsonb', 'jsonb'],
			['number', 'decimal', 'integer'],
			['string', 'string', 'varchar(255)'],
		];

		it.each(emittedTypeCases)(
			'uses the emitted type when only the live column has originalDbType (%s)',
			(authoredType, liveType, liveDbType) => {
				const schema = makeModel([
					makeTable({
						name: 'items',
						columns: [makeCol({ name: 'value', type: authoredType })],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'items',
						columns: [
							makeCol({
								name: 'value',
								type: liveType,
								originalDbType: liveDbType,
							}),
						],
					}),
				]);

				expect(changeKinds(compareSchemata(schema, db).changes)).not.toContain(
					'alter_column_type',
				);
			},
		);

		it.each([
			['integer', 'int4'],
			['json', 'jsonb'],
		] as const)(
			'detects a custom %s type whose bare name collides with a built-in',
			(authoredType, liveDbType) => {
				const schema = makeModel([
					makeTable({
						name: 'items',
						columns: [makeCol({ name: 'value', type: authoredType })],
					}),
				]);
				const db = makeModel([
					makeTable({
						name: 'items',
						columns: [
							makeCol({
								name: 'value',
								type: 'string',
								originalDbType: liveDbType,
								originalDbTypeSchema: 'tenant',
								originalDbTypeSchemaScope: 'absolute',
							}),
						],
					}),
				]);

				expect(changeKinds(compareSchemata(schema, db).changes)).toContain(
					'alter_column_type',
				);
			},
		);

		it('keeps a neutral physical mismatch as an alter_column_type', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [makeCol({ name: 'value', type: 'integer' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'value',
							type: 'text',
							originalDbType: 'text',
						}),
					],
				}),
			]);

			expect(changeKinds(compareSchemata(schema, db).changes)).toContain(
				'alter_column_type',
			);
		});

		it('falls back to base type when no originalDbType', () => {
			const schema = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'bio', type: 'text' })],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'users',
					columns: [makeCol({ name: 'bio', type: 'string' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(1);
			expect(diff.changes[0]!.kind).toBe('alter_column_type');
		});

		it('does not detect change when only schema has originalDbType', () => {
			const schema = makeModel([
				makeTable({
					name: 'orders',
					columns: [
						makeCol({ name: 'price', type: 'decimal', originalDbType: 'real' }),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'orders',
					columns: [makeCol({ name: 'price', type: 'decimal' })],
				}),
			]);

			const diff = compareSchemata(schema, db);

			// Only one side has originalDbType → falls back to base type comparison
			// Both base types are 'decimal' → no change detected
			expect(diff.changes).toHaveLength(0);
		});

		it('case-insensitive originalDbType comparison', () => {
			const schema = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'embedding',
							type: 'text',
							originalDbType: 'vector(768)',
						}),
					],
				}),
			]);
			const db = makeModel([
				makeTable({
					name: 'items',
					columns: [
						makeCol({
							name: 'embedding',
							type: 'text',
							originalDbType: 'VECTOR(768)',
						}),
					],
				}),
			]);

			const diff = compareSchemata(schema, db);

			expect(diff.changes).toHaveLength(0);
		});
	});
});

describe('referenced key removals', () => {
	const parentColumns = [
		makeCol({ name: 'id', type: 'integer' }),
		makeCol({ name: 'tenant', type: 'integer' }),
		makeCol({ name: 'external_id' }),
		makeCol({ name: 'name' }),
	];
	const childForeignKey: ForeignKeyIR = {
		columns: ['parent_external_id'],
		references: { table: 'parents', columns: ['external_id'] },
	};
	const children = (foreignKeys: readonly ForeignKeyIR[] = [childForeignKey]) =>
		makeTable({
			name: 'children',
			columns: [makeCol({ name: 'parent_external_id' })],
			foreignKeys,
		});
	const parent = (overrides: Partial<TableIR> = {}) =>
		makeTable({ name: 'parents', columns: parentColumns, ...overrides });
	const referencedBy = (change: SchemaChange | undefined) =>
		change?.meta?.referencedBy;
	const changeOfKind = (
		diff: ReturnType<typeof compareSchemata>,
		kind: string,
	) => {
		const change = diff.changes.find((candidate) => candidate.kind === kind);
		expect(change).toBeDefined();
		return change;
	};

	it('annotates a qualifying unique-index replacement, but not unrelated index changes', () => {
		const liveIndex: IndexIR = {
			name: 'parents_external_id_unique',
			columns: ['external_id'],
			unique: true,
		};
		const desiredIndex: IndexIR = { ...liveIndex, include: ['name'] };
		const db = makeModel([parent({ indexes: [liveIndex] }), children()]);
		const schema = makeModel([parent({ indexes: [desiredIndex] }), children()]);
		const diff = compareSchemata(schema, db);
		expect(referencedBy(changeOfKind(diff, 'drop_index'))).toEqual([
			{
				keyKind: 'unique_index',
				table: 'parents',
				keyColumns: ['external_id'],
				keyName: 'parents_external_id_unique',
				referencingTable: 'children',
				foreignKeyColumns: ['parent_external_id'],
			},
		]);

		expect(
			changeKinds(
				compareSchemata(
					makeModel([parent({ indexes: [desiredIndex] })]),
					makeModel([parent({ indexes: [liveIndex] })]),
				).changes,
			),
		).toEqual(['create_index', 'drop_index']);
		for (const index of [
			{ ...liveIndex, unique: false },
			{ ...liveIndex, where: 'external_id IS NOT NULL' },
		]) {
			const unrelated = compareSchemata(
				makeModel([
					parent({ indexes: [{ ...index, include: ['name'] }] }),
					children(),
				]),
				makeModel([parent({ indexes: [index] }), children()]),
			);
			expect(
				changeOfKind(unrelated, 'drop_index')?.meta ?? {},
			).not.toHaveProperty('referencedBy');
		}
	});

	it('annotates a qualifying unique-index drop under a live foreign key', () => {
		const db = makeModel([
			parent({
				indexes: [
					{
						name: 'parents_external_id_unique',
						columns: ['external_id'],
						unique: true,
					},
				],
			}),
			children(),
		]);
		const diff = compareSchemata(makeModel([parent(), children()]), db);
		expect(referencedBy(changeOfKind(diff, 'drop_index'))).toMatchObject([
			{ keyKind: 'unique_index' },
		]);
	});

	it('annotates a primary-key replacement under a live foreign key but preserves unreferenced behavior', () => {
		const pkChildren = makeTable({
			name: 'children',
			columns: [makeCol({ name: 'parent_id', type: 'integer' })],
			foreignKeys: [
				{
					columns: ['parent_id'],
					references: { table: 'parents', columns: ['id'] },
				},
			],
		});
		const db = makeModel([parent({ primaryKey: 'id' }), pkChildren]);
		const schema = makeModel([
			parent({ primaryKey: ['id', 'tenant'] }),
			pkChildren,
		]);
		const diff = compareSchemata(schema, db);
		expect(referencedBy(changeOfKind(diff, 'drop_primary_key'))).toMatchObject([
			{ keyKind: 'primary_key', keyColumns: ['id'] },
		]);
		expect(
			changeKinds(
				compareSchemata(
					makeModel([parent({ primaryKey: ['id', 'tenant'] })]),
					makeModel([parent({ primaryKey: 'id' })]),
				).changes,
			),
		).toEqual(['drop_primary_key', 'add_primary_key']);
	});

	it('annotates removing a single-column UNIQUE under a live foreign key', () => {
		const db = makeModel([
			parent({
				columns: parentColumns.map((column) =>
					column.name === 'external_id' ? { ...column, unique: true } : column,
				),
			}),
			children(),
		]);
		const schema = makeModel([parent(), children()]);
		const diff = compareSchemata(schema, db);
		expect(
			referencedBy(changeOfKind(diff, 'alter_column_unique')),
		).toMatchObject([{ keyKind: 'column_unique' }]);
		const unreferenced = compareSchemata(
			makeModel([parent()]),
			makeModel([db.tables.get('parents')!]),
		);
		expect(
			changeOfKind(unreferenced, 'alter_column_unique')?.meta ?? {},
		).not.toHaveProperty('referencedBy');
	});

	it('matches column sets unordered, excludes another schema, and includes self references', () => {
		const compositeIndex: IndexIR = {
			name: 'parents_b_a_unique',
			columns: ['a', 'b'],
			unique: true,
		};
		const compositeParent = (foreignKeys: readonly ForeignKeyIR[] = []) =>
			makeTable({
				name: 'parents',
				columns: [makeCol({ name: 'a' }), makeCol({ name: 'b' })],
				indexes: [compositeIndex],
				foreignKeys,
			});
		const reorderedFk: ForeignKeyIR = {
			columns: ['parent_b', 'parent_a'],
			references: { table: 'parents', columns: ['b', 'a'] },
		};
		const compositeChildren = (foreignKey: ForeignKeyIR) =>
			makeTable({
				name: 'children',
				columns: [makeCol({ name: 'parent_a' }), makeCol({ name: 'parent_b' })],
				foreignKeys: [foreignKey],
			});
		const parentWithoutCompositeIndex = makeTable({
			name: 'parents',
			columns: [makeCol({ name: 'a' }), makeCol({ name: 'b' })],
			indexes: [],
		});
		const reordered = compareSchemata(
			makeModel([parentWithoutCompositeIndex, compositeChildren(reorderedFk)]),
			makeModel([compositeParent(), compositeChildren(reorderedFk)]),
		);
		expect(referencedBy(changeOfKind(reordered, 'drop_index'))).toHaveLength(1);
		const differentColumnSetFk: ForeignKeyIR = {
			...reorderedFk,
			references: { table: 'parents', columns: ['id'] },
		};
		const differentColumns = compareSchemata(
			makeModel([
				parentWithoutCompositeIndex,
				compositeChildren(differentColumnSetFk),
			]),
			makeModel([compositeParent(), compositeChildren(differentColumnSetFk)]),
		);
		expect(
			changeOfKind(differentColumns, 'drop_index')?.meta ?? {},
		).not.toHaveProperty('referencedBy');
		const otherSchema = compareSchemata(
			makeModel([
				parent({ indexes: [] }),
				children([
					{
						...childForeignKey,
						references: {
							schema: 'other',
							table: 'parents',
							columns: ['external_id'],
						},
					},
				]),
			]),
			makeModel([
				parent({
					indexes: [
						{
							name: 'parents_external_id_unique',
							columns: ['external_id'],
							unique: true,
						},
					],
				}),
				children([
					{
						...childForeignKey,
						references: {
							schema: 'other',
							table: 'parents',
							columns: ['external_id'],
						},
					},
				]),
			]),
		);
		expect(
			changeOfKind(otherSchema, 'drop_index')?.meta ?? {},
		).not.toHaveProperty('referencedBy');
		const selfReference = compareSchemata(
			makeModel([parentWithoutCompositeIndex]),
			makeModel([
				compositeParent([
					{
						columns: ['a', 'b'],
						references: { table: 'parents', columns: ['b', 'a'] },
					},
				]),
			]),
		);
		expect(
			referencedBy(changeOfKind(selfReference, 'drop_index')),
		).toHaveLength(1);
	});

	it('annotates every conflict without adding the field to unrelated changes', () => {
		const db = makeModel([
			parent({
				indexes: [
					{
						name: 'parents_external_id_unique',
						columns: ['external_id'],
						unique: true,
					},
				],
			}),
			children(),
			makeTable({
				name: 'audit\nchildren',
				columns: [makeCol({ name: 'parent_external_id' })],
				foreignKeys: [childForeignKey],
			}),
		]);
		const diff = comparePhysicalSchemata(
			createPgPhysicalModel({
				mode: 'logical',
				model: makeModel([parent(), children()]),
				schema: 'app',
				dbCasing: 'snake_case',
			}),
			createPgPhysicalModel({ mode: 'physical', model: db, schema: 'app' }),
		);
		expect(referencedBy(changeOfKind(diff, 'drop_index'))).toEqual([
			{
				keyKind: 'unique_index',
				table: 'parents',
				keyColumns: ['external_id'],
				keyName: 'parents_external_id_unique',
				referencingTable: 'children',
				foreignKeyColumns: ['parent_external_id'],
			},
			{
				keyKind: 'unique_index',
				table: 'parents',
				keyColumns: ['external_id'],
				keyName: 'parents_external_id_unique',
				referencingTable: 'audit\nchildren',
				foreignKeyColumns: ['parent_external_id'],
			},
		]);
	});
});

describe('CHECK constraints', () => {
	it('should detect added CHECK constraint', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
			}),
		]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual(['add_check_constraint']);
	});

	it('should detect dropped CHECK constraint', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual(['drop_check_constraint']);
	});

	it('should detect changed CHECK expression', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age >= 0))' },
				],
			}),
		]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual([
			'drop_check_constraint',
			'add_check_constraint',
		]);
	});

	it('should emit validation change only when CHECK differs only by NOT VALID state', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0))',
						notValid: false,
					},
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0))',
						notValid: true,
					},
				],
			}),
		]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual(['validate_constraint']);
		expect(diff.summary.constraints.altered).toBe(1);
	});

	it('should not churn when schema uses inline CHECK NOT VALID and database has split state', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0)) NOT VALID',
					},
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0))',
						notValid: true,
					},
				],
			}),
		]);

		const diff = compareSchemata(schema, db);

		expect(diff.changes).toEqual([]);
	});

	it('should let explicit CHECK notValid false override an inline legacy suffix', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0)) NOT VALID',
						notValid: false,
					},
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0))',
					},
				],
			}),
		]);

		const diff = compareSchemata(schema, db);

		expect(diff.changes).toEqual([]);
	});

	it('should drop and re-add CHECK when schema asks for NOT VALID on a validated constraint', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0))',
						notValid: true,
					},
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{
						name: 'users_age_check',
						expression: 'CHECK ((age > 0))',
					},
				],
			}),
		]);

		const diff = compareSchemata(schema, db);

		expect(changeKinds(diff.changes)).toEqual([
			'drop_check_constraint',
			'add_check_constraint',
		]);
		expect(diff.changes.every((change) => change.destructive)).toBe(true);
		expect(diff.hasDestructive).toBe(true);
	});

	it('should emit no changes for identical CHECK constraints', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const diff = compareSchemata(schema, db);
		expect(diff.changes).toEqual([]);
	});

	it('should emit CHECK constraints for new tables', () => {
		const schema = makeModel([
			makeTable({
				name: 'products',
				columns: [makeCol({ name: 'price', type: 'number' })],
				checkConstraints: [
					{ name: 'products_price_check', expression: 'CHECK ((price > 0))' },
				],
			}),
		]);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		const kinds = changeKinds(diff.changes);
		expect(kinds).toContain('create_table');
		expect(kinds).toContain('add_check_constraint');
	});

	it('compile-only comparison remains best-effort by default for CHECK strings', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age >= 0))' },
				],
			}),
		]);

		const diff = compareSchemata(schema, db);

		expect(changeKinds(diff.changes)).toEqual([
			'drop_check_constraint',
			'add_check_constraint',
		]);
	});

	it('strict compile-only comparison throws when PostgreSQL canonicalization is required but unavailable', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
			}),
		]);

		expect(() =>
			compareSchemata(schema, db, {
				requireExpressionCanonicalization: true,
			}),
		).toThrow(ExpressionCanonicalizationUnavailableError);
	});

	it('strict compile-only comparison still works when no raw expression surfaces exist', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
			}),
		]);

		const diff = compareSchemata(schema, db, {
			requireExpressionCanonicalization: true,
		});

		expect(diff.changes).toEqual([]);
	});

	it('strict compile-only comparison throws for index predicates because they are raw expression surfaces', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
				indexes: [
					{
						name: 'idx_users_positive_id',
						columns: ['id'],
						where: 'id > 0',
					},
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
			}),
		]);

		expect(() =>
			compareSchemata(schema, db, {
				requireExpressionCanonicalization: true,
			}),
		).toThrow(ExpressionCanonicalizationUnavailableError);
	});
});

// ============================================================================
// ENUM Types
// ============================================================================

function makeModelWithEnums(tables: TableIR[], enums: Map<string, EnumIR>) {
	const tableMap = new Map(tables.map((t) => [t.name, t]));
	return new ModelIRImpl(tableMap, new Map(), enums);
}

describe('ENUM types', () => {
	it('refuses a declared enum map key that differs from its physical name', () => {
		const schema = makeModelWithEnums(
			[],
			new Map([['a', { name: 'b\n', values: ['active'] }]]),
		);
		expect(() => compareSchemata(schema, makeModel([]))).toThrow(
			EnumNameMapKeyMismatchError,
		);
		expect(() => compareSchemata(schema, makeModel([]))).toThrow('"b\\n"');
	});

	it('should detect new enum type', () => {
		const schema = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual(['create_enum']);
	});

	it('should detect dropped enum type', () => {
		const schema = makeModel([]);
		const db = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual(['drop_enum']);
	});

	it('should detect enum drop dependencies via bare originalDbType typname', () => {
		const schema = makeModel([]);
		const db = makeModelWithEnums(
			[
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({
							name: 'status',
							type: 'string',
							originalDbType: 'status',
						}),
					],
				}),
			],
			new Map([['status', { name: 'status', values: ['active'] }]]),
		);

		const diff = compareSchemata(schema, db);

		expect(diff.changes).toEqual([
			{
				kind: 'drop_enum',
				table: '',
				destructive: true,
				details: 'Drop enum "status"',
				meta: {
					enum: { name: 'status', values: ['active'] },
					columnTransitions: [],
				},
			},
			{
				kind: 'drop_table',
				table: 'users',
				destructive: true,
				details: 'Drop table "users"',
			},
		]);
	});

	it('should detect qualified enum array drop dependencies only for the same schema', () => {
		const schema = makeModel([]);
		const db = makeModelWithEnums(
			[
				makeTable({
					name: 'users',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({
							name: 'history',
							type: 'string',
							originalDbType: 'tenant_1.status[]',
						}),
						makeCol({
							name: 'public_history',
							type: 'string',
							originalDbType: 'public.status[]',
						}),
					],
				}),
			],
			new Map([
				['status', { name: 'status', schema: 'tenant_1', values: ['active'] }],
			]),
		);

		const diff = compareSchemata(schema, db);

		expect(diff.changes).toEqual([
			{
				kind: 'drop_enum',
				table: '',
				destructive: true,
				details: 'Drop enum "status"',
				meta: {
					enum: { name: 'status', schema: 'tenant_1', values: ['active'] },
					columnTransitions: [],
				},
			},
			{
				kind: 'drop_table',
				table: 'users',
				destructive: true,
				details: 'Drop table "users"',
			},
		]);
	});

	it('should detect new enum value', () => {
		const schema = makeModelWithEnums(
			[],
			new Map([
				[
					'status',
					{ name: 'status', values: ['active', 'inactive', 'pending'] },
				],
			]),
		);
		const db = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toEqual(['alter_enum_add_value']);
	});

	it('reports the removed values of an enum in one change', () => {
		const live: EnumIR = {
			name: 'status',
			values: ['active', 'inactive', 'banned'],
		};
		const diff = compareSchemata(
			makeModelWithEnums(
				[],
				new Map([['status', { name: 'status', values: ['active'] }]]),
			),
			makeModelWithEnums([], new Map([['status', live]])),
		);
		expect(diff.changes).toEqual([
			{
				kind: 'enum_value_removal',
				table: '',
				destructive: true,
				details: `Cannot remove 'inactive', 'banned' from enum "status": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
				meta: { enum: live, removedValues: ['inactive', 'banned'] },
			},
		]);
	});

	describe('label order and position (#1831, #1846)', () => {
		const compareEnum = (declared: string[], live: string[]) => {
			const declaredEnum: EnumIR = { name: 'status', values: declared };
			const liveEnum: EnumIR = { name: 'status', values: live };
			return {
				declaredEnum,
				liveEnum,
				diff: compareSchemata(
					makeModelWithEnums([], new Map([['status', declaredEnum]])),
					makeModelWithEnums([], new Map([['status', liveEnum]])),
				),
			};
		};
		const reorder = (dbOrder: string, declaredOrder: string) =>
			`Cannot reorder enum "status": the labels that the database and the schema both hold are in the order (${dbOrder}) in the database and (${declaredOrder}) in the schema, and PostgreSQL has no statement that moves a label. Write a data migration that replaces the type with one in the declared order; the schema versioning guide shows it for a column with a default and an index`;

		it('reports labels held in another order as one destructive change that counts nothing', () => {
			const { liveEnum, diff } = compareEnum(['blue', 'red'], ['red', 'blue']);
			expect(diff.changes).toEqual([
				{
					kind: 'enum_value_order',
					table: '',
					destructive: true,
					details: reorder("'red', 'blue'", "'blue', 'red'"),
					meta: {
						enum: liveEnum,
						declaredOrder: ['blue', 'red'],
						dbOrder: ['red', 'blue'],
					},
				},
			]);
			expect(diff.hasDestructive).toBe(true);
			expect(diff.summary).toEqual({
				tables: { added: 0, dropped: 0 },
				columns: { added: 0, dropped: 0, altered: 0 },
				indexes: { added: 0, dropped: 0 },
				constraints: { added: 0, dropped: 0, altered: 0 },
			});
		});

		it('reports only the removal when the first label is removed and the others keep their order', () => {
			const { liveEnum, diff } = compareEnum(
				['red', 'blue'],
				['old', 'red', 'blue'],
			);
			expect(diff.changes).toEqual([
				{
					kind: 'enum_value_removal',
					table: '',
					destructive: true,
					details: `Cannot remove 'old' from enum "status": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
					meta: { enum: liveEnum, removedValues: ['old'] },
				},
			]);
		});

		it('reports both the order and the removal when a removed label sits between labels held in another order', () => {
			const { liveEnum, diff } = compareEnum(
				['blue', 'red'],
				['red', 'old', 'blue'],
			);
			expect(diff.changes).toEqual([
				{
					kind: 'enum_value_order',
					table: '',
					destructive: true,
					details: reorder("'red', 'blue'", "'blue', 'red'"),
					meta: {
						enum: liveEnum,
						declaredOrder: ['blue', 'red'],
						dbOrder: ['red', 'blue'],
					},
				},
				{
					kind: 'enum_value_removal',
					table: '',
					destructive: true,
					details: `Cannot remove 'old' from enum "status": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
					meta: { enum: liveEnum, removedValues: ['old'] },
				},
			]);
		});

		it('reports a reorder that keeps the first shared label in place', () => {
			const { liveEnum, diff } = compareEnum(
				['red', 'green', 'blue'],
				['red', 'blue', 'green'],
			);
			expect(diff.changes).toEqual([
				{
					kind: 'enum_value_order',
					table: '',
					destructive: true,
					details: reorder("'red', 'blue', 'green'", "'red', 'green', 'blue'"),
					meta: {
						enum: liveEnum,
						declaredOrder: ['red', 'green', 'blue'],
						dbOrder: ['red', 'blue', 'green'],
					},
				},
			]);
		});

		it('keeps the boundaries of a label that contains quotes, a comma or a backslash', () => {
			const { diff } = compareEnum(
				["x', 'x", 'x', 'a"b\\c'],
				['a"b\\c', 'x', "x', 'x"],
			);
			expect(diff.changes.map(({ details }) => details)).toEqual([
				reorder(`'a"b\\c', 'x', 'x'', ''x'`, `'x'', ''x', 'x', 'a"b\\c'`),
			]);
		});

		it('names an empty label among the labels held in another order', () => {
			const { diff } = compareEnum(['red', ''], ['', 'red']);
			expect(diff.changes.map(({ details }) => details)).toEqual([
				reorder("'', 'red'", "'red', ''"),
			]);
		});

		it('adds a first label before an existing empty label', () => {
			const { declaredEnum, diff } = compareEnum(['a', '', 'b'], ['', 'b']);
			expect(diff.changes).toEqual([
				{
					kind: 'alter_enum_add_value',
					table: '',
					destructive: false,
					details: `Add value 'a' to enum "status" before ''`,
					meta: { enum: declaredEnum, value: 'a', before: '' },
				},
			]);
		});

		it('adds a label after an existing empty label', () => {
			const { declaredEnum, diff } = compareEnum(['', 'b'], ['']);
			expect(diff.changes).toEqual([
				{
					kind: 'alter_enum_add_value',
					table: '',
					destructive: false,
					details: `Add value 'b' to enum "status" after ''`,
					meta: { enum: declaredEnum, value: 'b', after: '' },
				},
			]);
		});

		it('adds a first label without a position when the database holds no declared label', () => {
			const { declaredEnum, liveEnum, diff } = compareEnum(['a'], ['x']);
			expect(diff.changes).toEqual([
				{
					kind: 'alter_enum_add_value',
					table: '',
					destructive: false,
					details: `Add value 'a' to enum "status"`,
					meta: { enum: declaredEnum, value: 'a' },
				},
				{
					kind: 'enum_value_removal',
					table: '',
					destructive: true,
					details: `Cannot remove 'x' from enum "status": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
					meta: { enum: liveEnum, removedValues: ['x'] },
				},
			]);
		});
	});

	it('should detect no changes for identical enums', () => {
		const schema = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const db = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const diff = compareSchemata(schema, db);
		expect(diff.changes).toEqual([]);
	});

	it('should emit alter_enum_add_value with correct position metadata', () => {
		const schema = makeModelWithEnums(
			[],
			new Map([
				[
					'status',
					{ name: 'status', values: ['active', 'inactive', 'pending'] },
				],
			]),
		);
		const db = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'alter_enum_add_value');
		expect(change?.meta?.value).toBe('pending');
		expect(change?.meta?.after).toBe('inactive');
	});

	it('should mark drop_enum as destructive', () => {
		const schema = makeModel([]);
		const db = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active'] }]]),
		);
		const diff = compareSchemata(schema, db);
		expect(diff.hasDestructive).toBe(true);
	});
});

// ============================================================================
// FK Enhancements: onUpdate + deferred
// ============================================================================

describe('FK enhancements — compareForeignKeys', () => {
	const baseFk: ForeignKeyIR = {
		columns: ['user_id'],
		references: { table: 'users', columns: ['id'] },
	};
	const usersTable = makeTable({
		name: 'users',
		columns: [makeCol({ name: 'id', type: 'integer' })],
	});

	it('should detect onUpdate change', () => {
		const schema = makeTable({
			name: 'orders',
			foreignKeys: [{ ...baseFk, onUpdate: 'CASCADE' }],
		});
		const db = makeTable({
			name: 'orders',
			foreignKeys: [baseFk],
		});
		const diff = compareSnakeCase(
			makeModel([usersTable, schema]),
			makeModel([usersTable, db]),
		);
		const change = diff.changes.find((c) => c.kind === 'alter_foreign_key');
		expect(change).toBeDefined();
		expect(change?.details).toBe(
			'Alter FK (user_id) — ON UPDATE NO ACTION → ON UPDATE CASCADE',
		);
	});

	it('should detect deferred change', () => {
		const schema = makeTable({
			name: 'orders',
			foreignKeys: [{ ...baseFk, deferred: true }],
		});
		const db = makeTable({
			name: 'orders',
			foreignKeys: [baseFk],
		});
		const diff = compareSchemata(
			makeModel([usersTable, schema]),
			makeModel([usersTable, db]),
		);
		const change = diff.changes.find((c) => c.kind === 'alter_foreign_key');
		expect(change).toBeDefined();
		expect(change?.details).toBe(
			'Alter FK (user_id) — NOT DEFERRABLE → DEFERRABLE INITIALLY DEFERRED',
		);
	});

	it('should detect combined onDelete+onUpdate+deferred change', () => {
		const schema = makeTable({
			name: 'orders',
			foreignKeys: [
				{
					...baseFk,
					onDelete: 'CASCADE',
					onUpdate: 'SET NULL',
					deferred: true,
				},
			],
		});
		const db = makeTable({
			name: 'orders',
			foreignKeys: [{ ...baseFk, onDelete: 'RESTRICT' }],
		});
		const diff = compareSchemata(
			makeModel([usersTable, schema]),
			makeModel([usersTable, db]),
		);
		const change = diff.changes.find((c) => c.kind === 'alter_foreign_key');
		expect(change).toBeDefined();
		expect(change?.meta?.oldFk).toBeDefined();
	});

	it('should ignore identical FK with onUpdate and deferred', () => {
		const fk: ForeignKeyIR = { ...baseFk, onUpdate: 'CASCADE', deferred: true };
		const schema = makeTable({ name: 'orders', foreignKeys: [fk] });
		const db = makeTable({ name: 'orders', foreignKeys: [fk] });
		const diff = compareSchemata(
			makeModel([usersTable, schema]),
			makeModel([usersTable, db]),
		);
		expect(withoutAutomaticCreations(diff.changes)).toHaveLength(0);
		expect(
			diff.changes.filter((c) => c.kind === 'alter_foreign_key'),
		).toHaveLength(0);
	});
});

// ============================================================================
// Block 5: Column Enhancements — collation, identity, comments
// ============================================================================

describe('Column enhancements', () => {
	it('should detect collation change', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'name', collation: 'en_US' })],
			}),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'name' })] }),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find(
			(c) => c.kind === 'alter_column_collation',
		);
		expect(change).toBeDefined();
		expect(change?.column).toBe('name');
		expect(change?.destructive).toBe(false);
	});

	it('should detect identity added', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', identity: 'always' })],
			}),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'id' })] }),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'alter_column_identity');
		expect(change).toBeDefined();
		expect(change?.column).toBe('id');
		expect(change?.meta?.column).toMatchObject({ identity: 'always' });
		expect(change?.meta?.previousIdentity).toBeUndefined();
	});

	it('should detect identity removed', () => {
		const schema = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'id' })] }),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', identity: 'byDefault' })],
			}),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'alter_column_identity');
		expect(change).toBeDefined();
		expect(change?.meta?.previousIdentity).toBe('byDefault');
	});

	it('should detect identity type change (always → byDefault)', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', identity: 'byDefault' })],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', identity: 'always' })],
			}),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'alter_column_identity');
		expect(change).toBeDefined();
		expect(change?.meta?.column).toMatchObject({ identity: 'byDefault' });
		expect(change?.meta?.previousIdentity).toBe('always');
	});

	it('should detect table comment added', () => {
		const schema = makeModel([
			makeTable({ name: 'users', columns: [], comment: 'User accounts' }),
		]);
		const db = makeModel([makeTable({ name: 'users', columns: [] })]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'add_comment');
		expect(change).toBeDefined();
		expect(change?.table).toBe('users');
		expect(change?.column).toBeUndefined();
		expect(change?.meta?.target).toBe('table');
		expect(change?.meta?.comment).toBe('User accounts');
		expect(change?.meta?.previousComment).toBeUndefined();
	});

	it('should detect table comment changed and remember previous comment', () => {
		const schema = makeModel([
			makeTable({ name: 'users', columns: [], comment: 'New comment' }),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [], comment: 'Old comment' }),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'add_comment');
		expect(change).toBeDefined();
		expect(change?.table).toBe('users');
		expect(change?.column).toBeUndefined();
		expect(change?.meta?.target).toBe('table');
		expect(change?.meta?.comment).toBe('New comment');
		expect(change?.meta?.previousComment).toBe('Old comment');
	});

	it('should detect column comment added', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'email', comment: 'Primary email' })],
			}),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'email' })] }),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'add_comment');
		expect(change).toBeDefined();
		expect(change?.column).toBe('email');
		expect(change?.meta?.target).toBe('column');
		expect(change?.meta?.comment).toBe('Primary email');
		expect(change?.meta?.previousComment).toBeUndefined();
	});

	it('should detect comment removed (→ drop_comment)', () => {
		const schema = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'email' })] }),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'email', comment: 'Old comment' })],
			}),
		]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'drop_comment');
		expect(change).toBeDefined();
		expect(change?.column).toBe('email');
		expect(change?.meta?.target).toBe('column');
		expect(change?.meta?.comment).toBe('Old comment');
	});

	it('should ignore identical collation', () => {
		const col = makeCol({ name: 'name', collation: 'en_US' });
		const schema = makeModel([makeTable({ name: 'users', columns: [col] })]);
		const db = makeModel([makeTable({ name: 'users', columns: [col] })]);
		const diff = compareSchemata(schema, db);
		expect(
			diff.changes.filter((c) => c.kind === 'alter_column_collation'),
		).toHaveLength(0);
	});

	it('should ignore identical identity', () => {
		const col = makeCol({ name: 'id', identity: 'always' });
		const schema = makeModel([makeTable({ name: 'users', columns: [col] })]);
		const db = makeModel([makeTable({ name: 'users', columns: [col] })]);
		const diff = compareSchemata(schema, db);
		expect(
			diff.changes.filter((c) => c.kind === 'alter_column_identity'),
		).toHaveLength(0);
	});

	it('should ignore identical comment', () => {
		const table = makeTable({
			name: 'users',
			columns: [],
			comment: 'Same comment',
		});
		const schema = makeModel([table]);
		const db = makeModel([table]);
		const diff = compareSchemata(schema, db);
		expect(
			diff.changes.filter(
				(c) => c.kind === 'add_comment' || c.kind === 'drop_comment',
			),
		).toHaveLength(0);
	});
});

// ============================================================================
// Extensions
// ============================================================================

function makeModelWithExtensions(extensions: string[]) {
	return new ModelIRImpl(
		new Map(),
		new Map(),
		undefined,
		extensions.map((name) => ({ name, schema: 'public' })),
	);
}

describe('Extensions', () => {
	it('should detect new extension', () => {
		const schema = makeModelWithExtensions(['uuid-ossp']);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toContain('create_extension');
		const change = diff.changes.find((c) => c.kind === 'create_extension');
		expect(change?.meta?.extension).toBe('uuid-ossp');
		expect(change?.destructive).toBe(false);
	});

	it('should detect dropped extension', () => {
		const schema = makeModel([]);
		const db = makeModelWithExtensions(['uuid-ossp']);
		const diff = compareSchemata(schema, db, {
			ignoreUnmanagedExtensions: false,
		});
		expect(changeKinds(diff.changes)).toContain('drop_extension');
		const change = diff.changes.find((c) => c.kind === 'drop_extension');
		expect(change?.meta?.extension).toBe('uuid-ossp');
		expect(change?.destructive).toBe(true);
	});

	it('should detect no changes for identical extensions', () => {
		const schema = makeModelWithExtensions(['uuid-ossp', 'pgcrypto']);
		const db = makeModelWithExtensions(['uuid-ossp', 'pgcrypto']);
		const diff = compareSchemata(schema, db);
		const extChanges = diff.changes.filter(
			(c) => c.kind === 'create_extension' || c.kind === 'drop_extension',
		);
		expect(extChanges).toHaveLength(0);
	});

	it('should detect multiple extension changes at once', () => {
		const schema = makeModelWithExtensions(['uuid-ossp', 'pgcrypto']);
		const db = makeModelWithExtensions(['pgcrypto', 'hstore']);
		const diff = compareSchemata(schema, db, {
			ignoreUnmanagedExtensions: false,
		});
		const kinds = changeKinds(diff.changes);
		expect(kinds).toContain('create_extension'); // uuid-ossp to add
		expect(kinds).toContain('drop_extension'); // hstore to drop
	});

	it.each([
		['public.int4', 'int4', []],
		['public.serial4', 'int4', ['alter_column_type']],
		['public.integer', 'int4', ['alter_column_type']],
		['public."uuid"[]', 'uuid[]', []],
		['public."nchar"', '"nchar"', []],
		['nchar', '"nchar"', ['alter_column_type']],
		['uuid', 'uuid', ['alter_column_type']],
		['public."Status"', '"Status"', []],
		['public.status', '"Status"', ['alter_column_type']],
		['public.vector(3)', 'vector(4)', ['alter_column_type']],
		['public.amount( 3 , 2 )', 'amount(3,2)', []],
		['public.status', 'status[]', ['alter_column_type']],
		['text', 'text', ['alter_column_type']],
		['public."char"', '"char"', []],
		['char', '"char"', ['alter_column_type']],
	] as const)(
		'compares %s with the type %s of public by its name',
		(declared, live, kinds) => {
			const model = (column: Partial<ColumnIR>) =>
				makeModel([
					makeTable({
						name: 'users',
						columns: [makeCol({ name: 'value', type: 'string', ...column })],
					}),
				]);

			expect(
				compareSchemata(
					model({ originalDbType: declared }),
					model({
						originalDbType: live,
						originalDbTypeSchema: 'public',
						originalDbTypeSchemaScope: 'target',
					}),
				).changes.map(({ kind }) => kind),
			).toEqual(kinds);
		},
	);

	it.each([
		['absent', {}],
		['empty', { extensions: [] }],
	])('follows ignoreUnmanagedExtensions when the list is %s', (_, declared) => {
		const desired = Object.assign(makeModel([]), declared);
		const live = Object.assign(makeModel([]), {
			extensions: [{ name: 'hstore', schema: 'tenant' }],
		});
		expect(
			compareSchemata(desired, live, { ignoreUnmanagedExtensions: true })
				.changes,
		).toEqual([]);
		expect(
			compareSchemata(desired, live, { ignoreUnmanagedExtensions: false })
				.changes,
		).toEqual([
			{
				kind: 'drop_extension',
				table: '',
				destructive: true,
				details: 'Drop extension "hstore"',
				meta: { extension: 'hstore', schema: 'tenant' },
			},
		]);
	});

	it('reports one difference without SQL for an extension in another schema', () => {
		const withSchema = (schema: string) =>
			new ModelIRImpl(new Map(), new Map(), undefined, [
				{ name: 'hstore', schema },
			]);
		const diff = compareSchemata(
			withSchema('Shared "Ext"'),
			withSchema('tenant'),
			{ ignoreUnmanagedExtensions: false },
		);
		expect(diff.changes).toEqual([
			{
				kind: 'extension_schema_mismatch',
				table: '',
				destructive: false,
				details:
					'extension "hstore": it is installed in schema "tenant", not "Shared ""Ext"""; move it with ALTER EXTENSION "hstore" SET SCHEMA "Shared ""Ext""", or declare it in schema "tenant" (some extensions cannot be moved)',
				meta: {
					extension: 'hstore',
					schema: 'Shared "Ext"',
					installedSchema: 'tenant',
				},
			},
		]);
		expect(diff.hasDestructive).toBe(false);
		expect(generateMigrationSQL(diff)).toEqual([]);
		expect(generateDownSQL(diff)).toEqual([]);
	});

	it('creates missing extensions in the declared order', () => {
		const diff = compareSchemata(
			new ModelIRImpl(new Map(), new Map(), undefined, [
				{ name: 'hstore', schema: 'managed' },
				{ name: 'cube', schema: 'public' },
			]),
			makeModel([]),
		);
		expect(diff.changes.map((change) => change.meta)).toEqual([
			{ extension: 'hstore', schema: 'managed' },
			{ extension: 'cube', schema: 'public' },
		]);
		expect(generateMigrationSQL(diff)).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "managed";',
			'CREATE EXTENSION IF NOT EXISTS "cube" WITH SCHEMA "public";',
		]);
	});

	describe('ignoreUnmanagedExtensions', () => {
		it('should not emit drop_extension for unmanaged DB extensions when option is true', () => {
			// schema declares nothing; DB has image-bundled extensions
			const schema = makeModel([]);
			const db = makeModelWithExtensions([
				'pgvector',
				'pg_search',
				'uuid-ossp',
			]);
			const diff = compareSchemata(schema, db, {
				ignoreUnmanagedExtensions: true,
			});
			const extChanges = diff.changes.filter(
				(c) => c.kind === 'create_extension' || c.kind === 'drop_extension',
			);
			expect(extChanges).toHaveLength(0);
		});

		it('should still emit create_extension for extensions in schema but missing from DB', () => {
			const schema = makeModelWithExtensions(['pgcrypto']);
			const db = makeModelWithExtensions(['pgvector', 'pg_search']); // pgcrypto absent
			const diff = compareSchemata(schema, db, {
				ignoreUnmanagedExtensions: true,
			});
			const creates = diff.changes.filter((c) => c.kind === 'create_extension');
			const drops = diff.changes.filter((c) => c.kind === 'drop_extension');
			expect(creates).toHaveLength(1);
			expect(creates[0]?.meta?.extension).toBe('pgcrypto');
			// pgvector and pg_search are unmanaged — must NOT be dropped
			expect(drops).toHaveLength(0);
		});

		it('uses full-list comparison when the option is explicitly false', () => {
			const schema = makeModel([]);
			const db = makeModelWithExtensions(['pgvector']);
			const diff = compareSchemata(schema, db, {
				ignoreUnmanagedExtensions: false,
			});
			expect(changeKinds(diff.changes)).toContain('drop_extension');
		});

		it('preserves unmanaged extensions when the option is omitted', () => {
			const schema = makeModel([]);
			const db = makeModelWithExtensions(['pgvector']);
			const diff = compareSchemata(schema, db);
			expect(diff.changes).toEqual([]);
		});
	});
});

// ============================================================================
// Sequences
// ============================================================================

function makeModelWithSequences(sequences: SequenceIR[]) {
	const seqMap = new Map(sequences.map((s) => [s.name, s]));
	return new ModelIRImpl(new Map(), new Map(), undefined, undefined, seqMap);
}

describe('Sequences', () => {
	it('should detect new sequence', () => {
		const seq: SequenceIR = { name: 'order_seq', startWith: 1, incrementBy: 1 };
		const schema = makeModelWithSequences([seq]);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toContain('create_sequence');
		const change = diff.changes.find((c) => c.kind === 'create_sequence');
		expect(change?.meta?.sequence).toMatchObject({ name: 'order_seq' });
		expect(change?.destructive).toBe(false);
	});

	it('uses the physical sequence name in comparison metadata and migration SQL', () => {
		const diff = compareSnakeCase(
			makeModelWithSequences([{ name: 'orderNumberSeq' }]),
			makeModel([]),
		);

		expect(diff.changes).toMatchObject([
			{
				kind: 'create_sequence',
				details: 'Create sequence "order_number_seq"',
				meta: { sequence: { name: 'order_number_seq' } },
			},
		]);
		expect(generateMigrationSQL(diff)).toContain(
			'CREATE SEQUENCE "order_number_seq";',
		);
	});

	it('matches an authored sequence against its physical live name', () => {
		const schema = makeModelWithSequences([{ name: 'orderNumberSeq' }]);
		const db = makeModelWithSequences([{ name: 'order_number_seq' }]);

		expect(compareSnakeCase(schema, db).changes).toEqual([]);
	});

	it('keeps the raw sequence name without a casing option', () => {
		const diff = compareSchemata(
			makeModelWithSequences([{ name: 'orderNumberSeq' }]),
			makeModel([]),
		);

		expect(diff.changes[0]?.meta?.sequence).toMatchObject({
			name: 'orderNumberSeq',
		});
	});

	it('refuses a raw authored sequence instead of create/drop drift', () => {
		const schema = makeModelWithSequences([{ name: 'orderNumberSeq' }]);
		const db = makeModelWithSequences([{ name: 'orderNumberSeq' }]);

		expect(() => compareSnakeCase(schema, db)).toThrow(
			'ALTER SEQUENCE "app"."orderNumberSeq" RENAME TO "order_number_seq"',
		);
	});

	it.each([
		[
			'key/name mismatch',
			new Map([['a', { name: 'b' }]]),
			SequenceNameMapKeyMismatchError,
		],
		[
			'physical name collision',
			new Map([
				['orderSeq', { name: 'orderSeq' }],
				['order_seq', { name: 'order_seq' }],
			]),
			SequenceNameCollisionError,
		],
	] as const)('refuses a declared sequence %s', (_, sequences, error) => {
		const schema = new ModelIRImpl(
			new Map(),
			new Map(),
			undefined,
			undefined,
			sequences,
		);
		expect(() => compareSnakeCase(schema, makeModel([]))).toThrow(
			error === SequenceNameCollisionError
				? 'Sequence name collision'
				: undefined,
		);
	});

	it('should detect dropped sequence', () => {
		const seq: SequenceIR = { name: 'order_seq', startWith: 1 };
		const schema = makeModel([]);
		const db = makeModelWithSequences([seq]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toContain('drop_sequence');
		const change = diff.changes.find((c) => c.kind === 'drop_sequence');
		expect(change?.destructive).toBe(true);
	});

	it('should detect altered sequence (incrementBy changed)', () => {
		const schema = makeModelWithSequences([
			{ name: 'order_seq', startWith: 1, incrementBy: 5 },
		]);
		const db = makeModelWithSequences([
			{ name: 'order_seq', startWith: 1, incrementBy: 1 },
		]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toContain('alter_sequence');
		const change = diff.changes.find((c) => c.kind === 'alter_sequence');
		expect(change?.destructive).toBe(false);
	});

	it('compares PostgreSQL int64 sequence values by canonical exact spelling', () => {
		const schema = makeModelWithSequences([
			{ name: 'order_seq', startWith: '9007199254740993' },
		]);
		const db = makeModelWithSequences([
			{ name: 'order_seq', startWith: '9007199254740993' },
		]);
		expect(changeKinds(compareSchemata(schema, db).changes)).not.toContain(
			'alter_sequence',
		);
	});

	it.each([
		[
			'explicit start and increment',
			{ startWith: 1, incrementBy: 1 },
			{
				startWith: '1',
				incrementBy: '1',
				minValue: '1',
				maxValue: '9223372036854775807',
				cycle: false,
			},
		],
		[
			'descending increment',
			{ incrementBy: -1 },
			{
				startWith: '-1',
				incrementBy: '-1',
				minValue: '-9223372036854775808',
				maxValue: '-1',
				cycle: false,
			},
		],
		[
			'explicit minimum',
			{ minValue: 10 },
			{
				startWith: '10',
				incrementBy: '1',
				minValue: '10',
				maxValue: '9223372036854775807',
				cycle: false,
			},
		],
		[
			'all defaults',
			{},
			{
				startWith: '1',
				incrementBy: '1',
				minValue: '1',
				maxValue: '9223372036854775807',
				cycle: false,
			},
		],
	] as const)(
		'does not alter PostgreSQL defaulted sequence options (%s)',
		(_, declared, live) => {
			const schema = makeModelWithSequences([
				{ name: 'order_seq', ...declared },
			]);
			const db = makeModelWithSequences([{ name: 'order_seq', ...live }]);

			expect(changeKinds(compareSchemata(schema, db).changes)).not.toContain(
				'alter_sequence',
			);
		},
	);

	it('still detects a hand-altered defaulted maximum', () => {
		const schema = makeModelWithSequences([{ name: 'order_seq' }]);
		const db = makeModelWithSequences([
			{
				name: 'order_seq',
				startWith: '1',
				incrementBy: '1',
				minValue: '1',
				maxValue: '1000',
				cycle: false,
			},
		]);

		expect(changeKinds(compareSchemata(schema, db).changes)).toContain(
			'alter_sequence',
		);
	});

	it('should detect altered sequence (cycle changed)', () => {
		const schema = makeModelWithSequences([{ name: 'order_seq', cycle: true }]);
		const db = makeModelWithSequences([{ name: 'order_seq', cycle: false }]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toContain('alter_sequence');
	});

	it('rejects a null cycle just as sequence emission does', () => {
		const schema = makeModelWithSequences([
			{ name: 'order_seq', cycle: null as unknown as boolean },
		]);
		const db = makeModelWithSequences([{ name: 'order_seq', cycle: false }]);

		expect(() => compareSchemata(schema, db)).toThrow(
			'sequence CYCLE: expected a boolean',
		);
	});

	it.each([
		[
			'has a minimum that is not less than its maximum',
			{ name: 'order_seq', minValue: 10, maxValue: 5 },
			'sequence "order_seq": minValue must be less than maxValue',
		],
		[
			'has a start outside its effective bounds',
			{ name: 'order_seq', startWith: 0 },
			'sequence "order_seq": startWith must be within minValue and maxValue',
		],
		[
			'has a bound outside the bigint range',
			{ name: 'order_seq', maxValue: '9223372036854775808' },
			'sequence MAXVALUE: outside PostgreSQL sequence bounds',
		],
	] as const)('refuses a declared sequence that %s', (_, sequence, rule) => {
		expect(() =>
			compareSchemata(
				makeModelWithSequences([sequence]),
				makeModelWithSequences([]),
			),
		).toThrow(rule);
	});

	it('should detect altered sequence (minValue/maxValue changed)', () => {
		const schema = makeModelWithSequences([
			{ name: 'order_seq', minValue: 10, maxValue: 1000 },
		]);
		const db = makeModelWithSequences([
			{ name: 'order_seq', minValue: 1, maxValue: 9999 },
		]);
		const diff = compareSchemata(schema, db);
		expect(changeKinds(diff.changes)).toContain('alter_sequence');
	});

	it('should detect no changes for identical sequences', () => {
		const seq: SequenceIR = {
			name: 'order_seq',
			startWith: 1,
			incrementBy: 1,
			cycle: false,
		};
		const schema = makeModelWithSequences([seq]);
		const db = makeModelWithSequences([seq]);
		const diff = compareSchemata(schema, db);
		const seqChanges = diff.changes.filter(
			(c) =>
				c.kind === 'create_sequence' ||
				c.kind === 'alter_sequence' ||
				c.kind === 'drop_sequence',
		);
		expect(seqChanges).toHaveLength(0);
	});

	it('should store previousSequence in alter_sequence meta', () => {
		const schema = makeModelWithSequences([
			{ name: 'order_seq', incrementBy: 5 },
		]);
		const db = makeModelWithSequences([{ name: 'order_seq', incrementBy: 1 }]);
		const diff = compareSchemata(schema, db);
		const change = diff.changes.find((c) => c.kind === 'alter_sequence');
		expect(change?.meta?.previousSequence).toMatchObject({ incrementBy: 1 });
	});
});

// ============================================================================
// Partitioning Tests
// ============================================================================

describe('Partitioning', () => {
	function makePartitionedTable(
		name: string,
		partition?: PartitionIR,
	): TableIR {
		return {
			name,
			columns: [{ name: 'created_at', type: 'timestamp', nullable: false }],
			foreignKeys: [],
			indexes: [],
			...(partition ? { partition } : {}),
		};
	}

	const range: PartitionIR = { strategy: 'RANGE', columns: ['created_at'] };

	it('should not flag identical partition config', () => {
		expect(
			compareSchemata(
				makeModel([makePartitionedTable('events', range)]),
				makeModel([makePartitionedTable('events', { ...range })]),
			).changes,
		).toEqual([]);
	});

	it.each<[string, PartitionIR | undefined, PartitionIR | undefined, string]>([
		[
			'a changed strategy',
			{ strategy: 'LIST', columns: ['created_at'] },
			range,
			'from LIST (created_at) to RANGE (created_at)',
		],
		[
			'changed columns',
			range,
			{ strategy: 'RANGE', columns: ['updated_at', 'id'] },
			'from RANGE (created_at) to RANGE (updated_at, id)',
		],
		[
			'an added partitioning',
			undefined,
			range,
			'from none to RANGE (created_at)',
		],
		[
			'a removed partitioning',
			{ strategy: 'HASH', columns: ['id'] },
			undefined,
			'from HASH (id) to none',
		],
	])(
		'reports %s as a change that needs a data migration',
		(_name, from, to, words) => {
			expect(
				compareSchemata(
					makeModel([makePartitionedTable('events', to)]),
					makeModel([makePartitionedTable('events', from)]),
				).changes,
			).toEqual([
				{
					kind: 'partition_change',
					table: 'events',
					destructive: true,
					details: `Cannot change the partitioning of "events" ${words}: PostgreSQL cannot do it in place, and the rows would have to be copied to a new table`,
					meta: { from, to },
				},
			]);
		},
	);

	it.each(['absolute', undefined] as const)(
		'plans once a type of public that the partition writes in another way (%s)',
		(leafScope) => {
			const events = (
				name: string,
				column: Partial<ColumnIR>,
				leaf: boolean,
			) => ({
				...makePartitionedTable(name, leaf ? undefined : range),
				columns: [makeCol({ name: 'note', type: 'string', ...column })],
				catalog: {
					schema: 'public',
					partitioned: !leaf,
					ancestors: leaf ? [{ schema: 'public', name: 'events' }] : [],
				},
			});
			const shade = (scope: 'target' | 'absolute') =>
				({
					originalDbType: 'shade',
					originalDbTypeSchema: 'public',
					originalDbTypeSchemaScope: scope,
				}) as const;
			const live = { originalDbType: 'text' };
			const { changes } = compareSchemata(
				makeModel([
					events('events', shade('target'), false),
					events(
						'events_2024',
						leafScope === undefined
							? { originalDbType: 'shade' }
							: shade(leafScope),
						true,
					),
				]),
				makeModel([
					events('events', live, false),
					events('events_2024', live, true),
				]),
				{ schema: 'public' },
			);
			expect(changes.map(({ kind, table }) => ({ kind, table }))).toEqual([
				{ kind: 'alter_column_type', table: 'events' },
			]);
		},
	);

	describe('undeclared partitions', () => {
		const at = (schema: string, name: string) => ({ schema, name });
		const live = (
			name: string,
			ancestors: readonly { schema: string; name: string }[],
			partition?: PartitionIR,
		): TableIR => ({
			...makePartitionedTable(name, partition),
			catalog: {
				schema: 'app',
				partitioned: partition !== undefined,
				ancestors,
			},
		});
		const events = live('events', [], range);
		const left = (
			name: string,
			ancestor: { schema: string; name: string },
		) => ({
			kind: 'undeclared_partition',
			table: name,
			destructive: false,
			details: `Leave undeclared table "${name}" in place: it is a partition of "${ancestor.schema}"."${ancestor.name}", which this diff does not remove`,
			meta: { ancestor },
		});
		const dropped = (table: TableIR) => ({
			kind: 'drop_table',
			table: table.name,
			destructive: true,
			details: `Drop table "${table.name}"`,
			meta: { catalog: table.catalog },
		});
		const child = live('events_2024', [at('app', 'events')]);

		it('leaves a partition whose parent is declared', () => {
			expect(
				compareSchemata(
					makeModel([makePartitionedTable('events', range)]),
					makeModel([events, child]),
				).changes,
			).toEqual([left('events_2024', at('app', 'events'))]);
		});

		it('leaves every level under a declared root', () => {
			const middle = live('events_eu', [at('app', 'events')], range);
			const leaf = live('events_eu_1', [
				at('app', 'events_eu'),
				at('app', 'events'),
			]);
			expect(
				compareSchemata(
					makeModel([makePartitionedTable('events', range)]),
					makeModel([events, middle, leaf]),
				).changes,
			).toEqual([
				left('events_eu', at('app', 'events')),
				left('events_eu_1', at('app', 'events')),
			]);
		});

		it('leaves a partition below another schema, even under the name of a removed table', () => {
			const homonym = live('archive', []);
			const leaf = live('events_1', [at('other', 'archive')]);
			expect(
				compareSchemata(makeModel([]), makeModel([homonym, leaf])).changes,
			).toEqual([dropped(homonym), left('events_1', at('other', 'archive'))]);
		});

		it('leaves a partition whose parent the comparison does not see', () => {
			expect(
				compareSchemata(makeModel([]), makeModel([child])).changes,
			).toEqual([left('events_2024', at('app', 'events'))]);
		});

		it('leaves a partition of an external table', () => {
			expect(
				compareSchemata(makeModel([], ['events']), makeModel([events, child]))
					.changes,
			).toEqual([left('events_2024', at('app', 'events'))]);
		});

		it('leaves a partition whose parent is being re-addressed', () => {
			const renamed: TableIR = {
				...makePartitionedTable('occurrences', range),
				readdress: { from: { name: 'events' }, to: { name: 'occurrences' } },
			};
			const diff = compareSchemata(
				makeModel([renamed]),
				makeModel([events, child]),
			);
			expect(diff.changes.map(({ kind, table }) => ({ kind, table }))).toEqual([
				{ kind: 'readdress_table', table: 'occurrences' },
				{ kind: 'undeclared_partition', table: 'events_2024' },
			]);
			const renameAlone = compareSchemata(
				makeModel([renamed]),
				makeModel([events]),
			);
			expect(renameAlone.changes).toHaveLength(1);
			for (const [render, expected] of [
				[generateMigrationSQL, []],
				[
					generateDownSQL,
					[
						'-- WARNING: Cannot reverse readdress_table "occurrences" without a new declared re-addressing',
					],
				],
			] as const) {
				expect(render(diff)).toEqual(expected);
				expect(render(renameAlone)).toEqual(expected);
			}
		});

		it('removes a tree none of whose tables is declared', () => {
			expect(
				compareSchemata(makeModel([]), makeModel([events, child])).changes,
			).toEqual([dropped(events), dropped(child)]);
		});
	});
});

// ============================================================================
// Regression: F-006 — buildSummary missing ChangeKind cases
// ============================================================================

describe('buildSummary — missing ChangeKind cases (F-006 regression)', () => {
	it('F-006: alter_column_collation counts as columns.altered', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'name', collation: 'en_US' })],
			}),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'name' })] }),
		]);
		const diff = compareSchemata(schema, db);
		expect(diff.summary.columns.altered).toBeGreaterThanOrEqual(1);
	});

	it('F-006: alter_column_identity counts as columns.altered', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', identity: 'always' })],
			}),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'id' })] }),
		]);
		const diff = compareSchemata(schema, db);
		expect(diff.summary.columns.altered).toBeGreaterThanOrEqual(1);
	});

	it('F-006: alter_column_auto_increment counts as columns.altered', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [
					makeCol({ name: 'id', type: 'integer', autoIncrement: true }),
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id', type: 'integer' })],
			}),
		]);
		const diff = compareSchemata(schema, db);
		expect(diff.summary.columns.altered).toBe(1);
	});

	it('F-006: create_extension does not throw and does not count in tables/columns/indexes/constraints', () => {
		const schema = makeModelWithExtensions(['uuid-ossp']);
		const db = makeModel([]);
		// Must not throw (was hitting unhandled default in switch before fix)
		expect(() => compareSchemata(schema, db)).not.toThrow();
		const diff = compareSchemata(schema, db);
		expect(diff.summary.tables.added).toBe(0);
		expect(diff.summary.columns.added).toBe(0);
		expect(diff.summary.indexes.added).toBe(0);
		expect(diff.summary.constraints.added).toBe(0);
	});

	it('F-006: drop_extension does not count in summary', () => {
		const schema = makeModel([]);
		const db = makeModelWithExtensions(['pgcrypto']);
		const diff = compareSchemata(schema, db, {
			ignoreUnmanagedExtensions: false,
		});
		expect(changeKinds(diff.changes)).toEqual(['drop_extension']);
		expect(diff.summary.tables).toEqual({ added: 0, dropped: 0 });
		expect(diff.summary.constraints).toEqual({
			added: 0,
			altered: 0,
			dropped: 0,
		});
	});

	it('F-006: create_sequence does not count in summary', () => {
		const seq: SequenceIR = { name: 'order_seq', startWith: 1, incrementBy: 1 };
		const schema = makeModelWithSequences([seq]);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		expect(diff.summary.tables.added).toBe(0);
		expect(diff.summary.columns.added).toBe(0);
	});

	it('F-006: alter_sequence does not count in summary', () => {
		const seq1: SequenceIR = {
			name: 'order_seq',
			startWith: 1,
			incrementBy: 1,
		};
		const seq2: SequenceIR = {
			name: 'order_seq',
			startWith: 100,
			incrementBy: 1,
		};
		const schema = makeModelWithSequences([seq1]);
		const db = makeModelWithSequences([seq2]);
		const diff = compareSchemata(schema, db);
		expect(diff.summary.tables.added + diff.summary.tables.dropped).toBe(0);
		expect(diff.summary.columns.altered).toBe(0);
	});

	it('F-006: drop_sequence does not count in summary', () => {
		const seq: SequenceIR = { name: 'order_seq', startWith: 1 };
		const schema = makeModel([]);
		const db = makeModelWithSequences([seq]);
		const diff = compareSchemata(schema, db);
		expect(diff.summary.tables.dropped).toBe(0);
		expect(diff.summary.indexes.dropped).toBe(0);
	});

	it('F-006: add_comment does not count in summary', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'id' })],
				comment: 'User accounts',
			}),
		]);
		const db = makeModel([
			makeTable({ name: 'users', columns: [makeCol({ name: 'id' })] }),
		]);
		const diff = compareSchemata(schema, db);
		// add_comment should not inflate any summary bucket
		expect(diff.summary.tables.added).toBe(0);
		expect(diff.summary.columns.added).toBe(0);
		expect(diff.summary.constraints.added).toBe(0);
	});
});

describe('the removed option dialectCapabilities', () => {
	const physicalOf = (tables: readonly TableIR[], more = {}) =>
		createPgPhysicalModel({
			mode: 'physical',
			schema: 'public',
			model: Object.assign(makeModel([...tables]), more),
		});
	const unread = new Proxy(
		{},
		{
			get(_target, key) {
				throw new Error(`read ${String(key)}`);
			},
		},
	) as never;
	const wholeSchema =
		'Remove the option: every part of the schema that dbsp can generate is written. generateDDL() returns a list of statements; to leave something out, read the list and keep the statements that you want to run. dbsp does not check what is left.';
	const everyChange =
		'Remove the option: every change is compared and written. generateMigrationSQL() and generateDownSQL() return a list of statements; to leave something out, read the list and keep the statements that you want to run. dbsp does not check what is left.';
	const empty = physicalOf([]);
	const offices = physicalOf([
		makeTable({ name: 'offices', columns: [makeCol({ name: 'code' })] }),
	]);
	const officesDDL = [
		'CREATE TABLE "public"."offices" (\n  "code" VARCHAR(255) NOT NULL\n);',
	];
	const noChange = expect.objectContaining({ changes: [] });
	const live = {
		introspect: async () => makeModel([]),
		executeRaw: async () => [],
	} as never;
	const entries: [
		string,
		string,
		(options: never) => unknown,
		(options: object) => unknown,
		unknown,
	][] = [
		[
			'generateDDL',
			wholeSchema,
			(options) => generateDDL(unread, options),
			(options) => generateDDL(offices, options),
			officesDDL,
		],
		[
			'generateDDL',
			wholeSchema,
			(options) => internalGenerateDDL(unread, options),
			(options) =>
				internalGenerateDDL(
					offices.model,
					Object.assign(options, { schemaName: 'public' }),
				),
			officesDDL,
		],
		[
			'generateDDL',
			wholeSchema,
			(options) => createPgCompileOnlyAdapter().generateDDL(unread, options),
			(options) => createPgCompileOnlyAdapter().generateDDL(offices, options),
			officesDDL,
		],
		[
			'compareSchemata',
			everyChange,
			(options) => comparePhysicalSchemata(unread, unread, options),
			(options) => comparePhysicalSchemata(empty, empty, options),
			noChange,
		],
		[
			'comparePgDatabaseSchema',
			everyChange,
			(options) => comparePgDatabaseSchema(unread, unread, options),
			(options) =>
				comparePgDatabaseSchema(
					live,
					empty,
					Object.assign(options, { canonicalizeExpressions: false }),
				),
			noChange,
		],
		[
			'generateMigrationSQL',
			everyChange,
			(options) => generatePublicMigrationSQL(unread, options),
			(options) =>
				generatePublicMigrationSQL(
					comparePhysicalSchemata(empty, empty),
					options,
				),
			[],
		],
		[
			'generateDownSQL',
			everyChange,
			(options) => generatePublicDownSQL(unread, options),
			(options) =>
				generatePublicDownSQL(comparePhysicalSchemata(empty, empty), options),
			[],
		],
		[
			'canonicalizeCheckConstraints',
			'Remove the option. Pass canonicalizeCheckConstraints: false to skip the work.',
			(options) =>
				canonicalizeCheckConstraints(unread, unread, unread, options),
			(options) =>
				canonicalizeCheckConstraints(
					live,
					empty.model,
					empty.model,
					Object.assign(options, { canonicalizeCheckConstraints: false }),
				),
			empty.model,
		],
	];

	it.each(entries)(
		'%s() refuses it in every form, before it reads anything',
		async (operation, instead, call, valid, result) => {
			for (const options of [
				{ dialectCapabilities: {} },
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
				{ dialectCapabilities: false },
				{ dialectCapabilities: null },
				Object.create({ dialectCapabilities: {} }),
				Object.assign(() => {}, { dialectCapabilities: {} }),
			]) {
				const refused = (async () => call(options as never))();
				await expect(refused).rejects.toBeInstanceOf(InvalidOperationError);
				await expect(refused).rejects.toHaveProperty(
					'message',
					`Invalid ${operation}: the option dialectCapabilities no longer exists. ${instead}`,
				);
			}
			for (const options of [
				{ dialectCapabilities: undefined },
				Object.create({ dialectCapabilities: undefined }),
			])
				expect(await valid(options)).toEqual(result);
		},
	);
});

it('no flag of the PostgreSQL profile takes a part out of the DDL', async ({
	onTestFinished,
}) => {
	const flags = { ...POSTGRESQL_CAPABILITIES };
	onTestFinished(() => {
		Object.assign(POSTGRESQL_CAPABILITIES, flags);
	});
	for (const name of Object.keys(flags))
		if (name !== 'name')
			Object.assign(POSTGRESQL_CAPABILITIES, { [name]: false });
	const model = Object.assign(
		makeModelWithEnums(
			[
				makeTable({
					name: 'employees',
					comment: 'people',
					columns: [
						makeCol({ name: 'id', type: 'integer' }),
						makeCol({ name: 'label', type: 'text', comment: 'shown' }),
					],
					checkConstraints: [{ name: 'label_set', expression: "label <> ''" }],
					indexes: [
						{
							name: 'employees_label',
							columns: ['label'],
							unique: true,
							include: ['id'],
							nullsNotDistinct: true,
							where: 'id > 0',
						},
					],
				}),
			],
			new Map([['mood', { name: 'mood', values: ['ok'] }]]),
		),
		{
			extensions: [{ name: 'hstore', schema: 'public' }],
			sequences: new Map([['tickets', { name: 'tickets' }]]),
		},
	);
	const execute = vi.fn(async (_sql: string) => ({ rows: [] }));
	const adapter = createPgAdapter({ query: execute } as never, { model });
	expect(
		adapter.generateDDL(
			createPgPhysicalModel({
				mode: 'physical',
				schema: 'public',
				model,
			}),
		),
	).toEqual([
		'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "public";',
		'CREATE SEQUENCE "public"."tickets";',
		'CREATE TYPE "public"."mood" AS ENUM (\'ok\');',
		'CREATE TABLE "public"."employees" (\n  "id" INTEGER NOT NULL,\n  "label" TEXT NOT NULL\n);',
		'ALTER TABLE "public"."employees" ADD CONSTRAINT "label_set" CHECK (label <> \'\');',
		'CREATE UNIQUE INDEX "employees_label" ON "public"."employees" ("label") INCLUDE ("id") NULLS NOT DISTINCT WHERE id > 0;',
		'COMMENT ON TABLE "public"."employees" IS \'people\';',
		'COMMENT ON COLUMN "public"."employees"."label" IS \'shown\';',
	]);
	await createOrm({
		model,
		adapter,
		unsupportedFeatures: 'ignore',
	}).tables.employees!.indexes.create({
		name: 'employees_key',
		columns: ['label'],
		unique: true,
		dialectOptions: {
			method: 'btree',
			include: ['id'],
			nullsNotDistinct: true,
			where: 'id > 0',
		},
	});
	expect(execute.mock.calls.map(([sql]) => sql)).toEqual([
		'CREATE UNIQUE INDEX "employees_key" ON "public"."employees" USING btree ("label") INCLUDE ("id") NULLS NOT DISTINCT WHERE id > 0',
	]);
});

describe('compareSchemata: enums and CHECK constraints', () => {
	it('should emit enum changes', () => {
		const schema = makeModelWithEnums(
			[],
			new Map([['status', { name: 'status', values: ['active', 'inactive'] }]]),
		);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		const enumChanges = diff.changes.filter((c) => c.kind === 'create_enum');
		expect(enumChanges).toHaveLength(1);
	});

	it('should emit an enum beside its table', () => {
		const schema = makeModelWithEnums(
			[makeTable({ name: 'users', columns: [makeCol({ name: 'id' })] })],
			new Map([['status', { name: 'status', values: ['active'] }]]),
		);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		expect(diff.changes.some((c) => c.kind === 'create_enum')).toBe(true);
		expect(diff.changes.some((c) => c.kind === 'create_table')).toBe(true);
	});

	it('runs the CHECK name collision preflight', () => {
		const schema = makeModel([
			makeTable({
				name: 'userProfiles',
				columns: [makeCol({ name: 'id' }), makeCol({ name: 'profileAge' })],
				checkConstraints: [
					{ name: 'profileAgeCheck', expression: 'CHECK ((profileAge > 0))' },
					{
						name: 'profile_age_check',
						expression: 'CHECK ((profileAge < 150))',
					},
				],
			}),
		]);
		const db = makeModel([]);

		expect(() => compareSnakeCase(schema, db)).toThrow(
			/PostgreSQL physical name collision in constraint/,
		);
	});

	it('requires CHECK expression canonicalization', () => {
		const schema = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
				checkConstraints: [
					{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
				],
			}),
		]);
		const db = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol({ name: 'age', type: 'number' })],
			}),
		]);

		expect(() =>
			compareSchemata(schema, db, {
				requireExpressionCanonicalization: true,
			}),
		).toThrow(ExpressionCanonicalizationUnavailableError);
	});

	it('should emit check constraints', () => {
		const schema = makeModel([
			makeTable({
				name: 'orders',
				columns: [makeCol({ name: 'id' }), makeCol({ name: 'amount' })],
				checkConstraints: [
					{ name: 'orders_amount_check', expression: 'CHECK ((amount > 0))' },
				],
			}),
		]);
		const db = makeModel([]);
		const diff = compareSchemata(schema, db);
		const checkChanges = diff.changes.filter(
			(c) => c.kind === 'add_check_constraint',
		);
		expect(checkChanges).toHaveLength(1);
	});
});

// ============================================================================
// Live foreign-key facts and matches
// ============================================================================

describe('live foreign-key facts and matches', () => {
	const parent = makeTable({
		name: 'parent',
		columns: [makeCol({ name: 'id', type: 'integer' })],
	});
	const childColumns = [
		makeCol({ name: 'id', type: 'integer' }),
		makeCol({ name: 'parent_id', type: 'integer' }),
	];
	const toParent = (overrides: Partial<ForeignKeyIR> = {}): ForeignKeyIR => ({
		columns: ['parent_id'],
		references: { table: 'parent', columns: ['id'] },
		...overrides,
	});
	const fact = (
		table: string,
		name: string,
		state: {
			notValid?: boolean;
			notEnforced?: boolean;
			period?: boolean;
		} = {},
	): LiveForeignKeyFact => ({
		table,
		name,
		columns: ['parent_id'],
		references: { table: 'parent', columns: ['id'] },
		notValid: state.notValid ?? false,
		notEnforced: state.notEnforced ?? false,
		...(state.period === undefined ? {} : { period: state.period }),
	});

	it('binds each table its own fact for one key, so only the NOT VALID one plans a validation', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'a',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'a_fk' })],
			}),
			makeTable({
				name: 'b',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'b_fk' })],
			}),
		]);
		const diff = compareSchemata(declared, declared, {
			schema: 'app',
			liveForeignKeyFacts: [
				fact('a', 'a_fk', { notValid: true }),
				fact('b', 'b_fk'),
			],
		});
		expect(
			withoutAutomaticCreations(diff.changes).map((change) => [
				change.kind,
				change.table,
			]),
		).toEqual([['validate_constraint', 'a']]);
	});

	it.each([
		['the same columns in another order', ['c', 'b'], []],
		['another column', ['b', 'a'], ['alter_foreign_key']],
	])(
		'compares a list of some of the key columns with %s',
		(_label, onDeleteColumns, kinds) => {
			const columns = ['a', 'b', 'c'];
			const withList = (list: readonly string[]) =>
				makeModel([
					makeTable({
						name: 'parent',
						columns: columns.map((name) => makeCol({ name, type: 'integer' })),
					}),
					makeTable({
						name: 'child',
						columns: columns.map((name) =>
							makeCol({ name, type: 'integer', nullable: true }),
						),
						foreignKeys: [
							{
								name: 'child_fk',
								columns,
								references: { table: 'parent', columns },
								onDelete: 'SET NULL',
								onDeleteColumns: list,
							},
						],
					}),
				]);
			expect(
				changeKinds(
					withoutAutomaticCreations(
						compareSchemata(withList(onDeleteColumns), withList(['b', 'c']))
							.changes,
					),
				),
			).toEqual(kinds);
		},
	);

	it('attaches the retained occurrence fact when two live foreign keys share one key', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'z_fk' })],
			}),
		]);
		const live = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'a_fk' }), toParent({ name: 'z_fk' })],
			}),
		]);
		const diff = compareSchemata(declared, live, {
			schema: 'app',
			liveForeignKeyFacts: [
				fact('child', 'a_fk'),
				fact('child', 'z_fk', { notValid: true }),
			],
		});
		expect(diff.matches?.foreignKeys.map((pair) => pair.liveFacts)).toEqual([
			fact('child', 'z_fk', { notValid: true }),
		]);
		expect(
			withoutAutomaticCreations(diff.changes).map((change) => change.kind),
		).toEqual(['validate_constraint']);
		expect(() =>
			compareSchemata(declared, live, {
				schema: 'app',
				liveForeignKeyFacts: [fact('child', 'a_fk')],
			}),
		).toThrow(
			'live schema comparison has no catalogue facts for foreign key parent_id on child',
		);

		// Recorded names bind each fact, whatever the order the facts come in.
		const complete = (name: string, notValid: boolean) => ({
			...fact('child', name, { notValid }),
			period: false,
			deferrable: false,
			initiallyDeferred: false,
			matchFull: false,
			deleteColumnList: false,
		});
		const recorded = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: ['a_fk', 'z_fk'].map((name) =>
					recordForeignKeyName(toParent(), { name, source: 'catalog' }),
				),
			}),
		]);
		const undeclared = makeModel([
			parent,
			makeTable({ name: 'child', columns: childColumns }),
		]);
		const removal = compareSchemata(undeclared, recorded, {
			schema: 'app',
			liveForeignKeyFacts: [complete('z_fk', true), complete('a_fk', false)],
		});
		expect(generateMigrationSQL(removal)).toEqual([
			'ALTER TABLE "child" DROP CONSTRAINT IF EXISTS "a_fk";',
			'ALTER TABLE "child" DROP CONSTRAINT IF EXISTS "z_fk";',
		]);
		expect(generateDownSQL(removal)).toEqual([
			'ALTER TABLE "child" ADD CONSTRAINT "a_fk" FOREIGN KEY ("parent_id") REFERENCES "parent" ("id");',
			'ALTER TABLE "child" ADD CONSTRAINT "z_fk" FOREIGN KEY ("parent_id") REFERENCES "parent" ("id") NOT VALID;',
		]);
		// A recorded name comes before a name the model merely states.
		const stated = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [
					toParent({ name: 'z_fk', onUpdate: 'CASCADE' }),
					recordForeignKeyName(toParent(), { name: 'z_fk', source: 'catalog' }),
				],
			}),
		]);
		expect(
			generateDownSQL(
				compareSchemata(undeclared, stated, {
					schema: 'app',
					liveForeignKeyFacts: [
						complete('a_fk', false),
						complete('z_fk', true),
					],
				}),
			),
		).toEqual([
			'ALTER TABLE "child" ADD CONSTRAINT "a_fk" FOREIGN KEY ("parent_id") REFERENCES "parent" ("id") ON UPDATE CASCADE;',
			'ALTER TABLE "child" ADD CONSTRAINT "z_fk" FOREIGN KEY ("parent_id") REFERENCES "parent" ("id") NOT VALID;',
		]);
		for (const only of ['a_fk', 'z_fk'])
			expect(() =>
				compareSchemata(undeclared, recorded, {
					schema: 'app',
					liveForeignKeyFacts: [complete(only, false)],
				}),
			).toThrow(
				'live schema comparison has no catalogue facts for foreign key parent_id on child',
			);
	});

	it('does not match a composite declaration with a single column whose name holds the separators', () => {
		const columns = ['a', 'b', 'a,b'].map((name) =>
			makeCol({ name, type: 'integer' }),
		);
		const target = makeTable({
			name: 'parent',
			columns: ['x', 'y', 'x,y'].map((name) =>
				makeCol({ name, type: 'integer' }),
			),
		});
		const diff = compareSchemata(
			makeModel([
				target,
				makeTable({
					name: 'child',
					columns,
					foreignKeys: [
						{
							columns: ['a', 'b'],
							references: { table: 'parent', columns: ['x', 'y'] },
						},
					],
				}),
			]),
			makeModel([
				target,
				makeTable({
					name: 'child',
					columns,
					foreignKeys: [
						{
							columns: ['a,b'],
							references: { table: 'parent', columns: ['x,y'] },
						},
					],
				}),
			]),
		);
		expect(changeKinds(diff.changes)).toEqual([
			'add_foreign_key',
			'drop_foreign_key',
		]);
	});

	it('records each declared foreign key and index with the live one it consumed, in declared order', () => {
		const columns = [
			makeCol({ name: 'id', type: 'integer' }),
			makeCol({ name: 'p', type: 'integer' }),
			makeCol({ name: 'q', type: 'integer' }),
			makeCol({ name: 'r', type: 'integer' }),
			makeCol({ name: 'c', type: 'integer' }),
		];
		const fkP: ForeignKeyIR = {
			name: 'fk_p',
			columns: ['p'],
			references: { table: 'parent', columns: ['id'] },
		};
		const fkQ: ForeignKeyIR = {
			name: 'fk_q',
			columns: ['q'],
			references: { table: 'parent', columns: ['id'] },
		};
		const fkR: ForeignKeyIR = {
			name: 'fk_r',
			columns: ['r'],
			references: { table: 'parent', columns: ['id'] },
		};
		const first: IndexIR = { name: 'declared_first', columns: ['c'] };
		const second: IndexIR = { name: 'declared_second', columns: ['c'] };
		const liveOne: IndexIR = { name: 'live_one', columns: ['c'] };
		const liveTwo: IndexIR = { name: 'live_two', columns: ['c'] };
		const autoP: IndexIR = { name: 'idx_child_p', columns: ['p'] };
		const diff = compareSchemata(
			makeModel([
				parent,
				makeTable({
					name: 'child',
					columns,
					foreignKeys: [fkQ, fkP, fkR],
					indexes: [first, second],
				}),
			]),
			makeModel([
				parent,
				makeTable({
					name: 'child',
					columns,
					foreignKeys: [fkP, fkQ],
					indexes: [autoP, liveOne, liveTwo],
				}),
			]),
		);
		expect(diff.matches).toEqual({
			foreignKeys: [
				{ table: 'child', declared: fkQ, live: fkQ },
				{ table: 'child', declared: fkP, live: fkP },
			],
			indexes: [
				{ table: 'child', declared: first, live: liveOne },
				{ table: 'child', declared: second, live: liveTwo },
			],
		});
		expect(changeKinds(withoutAutomaticCreations(diff.changes))).toEqual([
			'add_foreign_key',
		]);
	});

	it('pairs a declared index with the auto-unique live index it consumes', () => {
		const columns = [
			makeCol({ name: 'id', type: 'integer' }),
			makeCol({ name: 'email', unique: true }),
		];
		const declared: IndexIR = {
			name: 'users_email_unique',
			columns: ['email'],
			unique: true,
		};
		const live: IndexIR = {
			name: 'users_email_key',
			columns: ['email'],
			unique: true,
		};
		const diff = compareSchemata(
			makeModel([makeTable({ name: 'users', columns, indexes: [declared] })]),
			makeModel([makeTable({ name: 'users', columns, indexes: [live] })]),
		);
		expect(diff.matches?.indexes).toEqual([{ table: 'users', declared, live }]);
	});

	for (const { label, schema, declaredSchema, expected } of [
		{
			label: 'keys a reference to the compared schema as local',
			schema: 'app' as string | undefined,
			declaredSchema: 'app',
			expected: [] as string[],
		},
		{
			label: 'keeps a reference to another schema qualified',
			schema: 'app' as string | undefined,
			declaredSchema: 'other',
			expected: ['add_foreign_key', 'drop_foreign_key'],
		},
		{
			label: 'keys a reference to public as local with no compared schema',
			schema: undefined,
			declaredSchema: 'public',
			expected: [] as string[],
		},
	])
		it(label, () => {
			const table = (references: ForeignKeyIR['references']) =>
				makeTable({
					name: 'child',
					columns: childColumns,
					foreignKeys: [{ columns: ['parent_id'], references }],
				});
			const diff = compareSchemata(
				makeModel([
					parent,
					table({ schema: declaredSchema, table: 'parent', columns: ['id'] }),
				]),
				makeModel([parent, table({ table: 'parent', columns: ['id'] })]),
				schema === undefined ? {} : { schema },
			);
			expect(changeKinds(withoutAutomaticCreations(diff.changes))).toEqual(
				expected,
			);
		});

	it('emits only the alter when a NOT VALID foreign key also changes its actions, live and model-to-model', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'child_fk', onDelete: 'CASCADE' })],
			}),
		]);
		const live = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'child_fk', notValid: true })],
			}),
		]);
		expect(
			changeKinds(
				withoutAutomaticCreations(compareSchemata(declared, live).changes),
			),
		).toEqual(['alter_foreign_key']);
		expect(
			changeKinds(
				withoutAutomaticCreations(
					compareSchemata(declared, live, {
						schema: 'app',
						liveForeignKeyFacts: [
							fact('child', 'child_fk', { notValid: true }),
						],
					}).changes,
				),
			),
		).toEqual(['alter_foreign_key']);
	});

	it('emits only the NOT ENFORCED diagnostic when the actions also differ', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'child_fk', onDelete: 'CASCADE' })],
			}),
		]);
		const live = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'child_fk', notValid: true })],
			}),
		]);
		const diff = compareSchemata(declared, live, {
			schema: 'app',
			liveForeignKeyFacts: [
				fact('child', 'child_fk', { notValid: true, notEnforced: true }),
			],
		});
		expect(withoutAutomaticCreations(diff.changes)).toEqual([
			{
				kind: 'foreign_key_not_enforced',
				table: 'child',
				destructive: false,
				details:
					'foreign key child_fk on child: it is NOT ENFORCED; remove the rows that break it, then run ALTER TABLE "app"."child" ALTER CONSTRAINT "child_fk" ENFORCED',
				meta: {
					fk: toParent({ name: 'child_fk', onDelete: 'CASCADE' }),
					liveName: 'child_fk',
					declaredName: 'child_fk',
					repair:
						'ALTER TABLE "app"."child" ALTER CONSTRAINT "child_fk" ENFORCED',
				},
			},
		]);
	});

	const childOf = (overrides: Partial<ForeignKeyIR>) =>
		makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'child_fk', ...overrides })],
			}),
		]);

	it.each<[string, Partial<ForeignKeyIR>, Partial<ForeignKeyIR>, string]>([
		[
			'validated',
			{ period: true, notValid: true },
			{ period: true },
			'NOT VALID → VALID',
		],
		[
			'enforced',
			{ period: true, notEnforced: true },
			{ period: true },
			'NOT ENFORCED → ENFORCED',
		],
		[
			'ordinary and enforced',
			{ period: true, notEnforced: true },
			{},
			'PERIOD → no PERIOD; NOT ENFORCED → ENFORCED',
		],
		[
			'temporal',
			{ name: 'ordinary_fk' },
			{ period: true },
			'no PERIOD → PERIOD',
		],
		[
			'temporal and enforced',
			{ name: 'ordinary_fk', notEnforced: true },
			{ period: true },
			'no PERIOD → PERIOD; NOT ENFORCED → ENFORCED',
		],
		[
			'temporal and validated',
			{ name: 'ordinary_fk', notValid: true },
			{ period: true },
			'no PERIOD → PERIOD; NOT VALID → VALID',
		],
	])(
		'refuses both renderings of a key that is or becomes temporal: declared %s',
		(_label, live, declared, difference) => {
			const diff = compareSchemata(childOf(declared), childOf(live), {
				schema: 'app',
			});
			expect(withoutAutomaticCreations(diff.changes)).toMatchObject([
				{
					kind: 'alter_foreign_key',
					details: `Alter FK (parent_id) — ${difference}`,
				},
			]);
			for (const render of [generateMigrationSQL, generateDownSQL])
				expect(() => render(diff)).toThrow(
					'Cannot change foreign key child_fk on child: it uses PERIOD, which dbsp cannot render',
				);
		},
	);

	it('compares an ordinary declaration with the ordinary key and reports the temporal one', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent()],
			}),
		]);
		const live = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent({ name: 'a_fk' }), toParent({ name: 'z_fk' })],
			}),
		]);
		const diff = compareSchemata(declared, live, {
			schema: 'app',
			liveForeignKeyFacts: [
				fact('child', 'a_fk'),
				fact('child', 'z_fk', { period: true }),
			],
		});
		expect(diff.matches?.foreignKeys.map((pair) => pair.liveFacts)).toEqual([
			fact('child', 'a_fk'),
		]);
		expect(withoutAutomaticCreations(diff.changes)).toMatchObject([
			{
				kind: 'undeclared_temporal_foreign_key',
				table: 'child',
				destructive: false,
				details:
					'foreign key z_fk on child: it is temporal (PERIOD); dbsp cannot declare it and does not plan its removal',
			},
		]);
	});

	it('validates a renamed NOT VALID foreign key under its live name', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [toParent()],
			}),
		]);
		const diff = compareSchemata(declared, declared, {
			schema: 'app',
			liveForeignKeyFacts: [fact('child', 'renamed "fk', { notValid: true })],
		});
		expect(withoutAutomaticCreations(diff.changes)).toEqual([
			{
				kind: 'validate_constraint',
				table: 'child',
				destructive: false,
				details: 'Validate FK constraint on (parent_id)',
				meta: {
					fk: toParent(),
					live: { name: 'renamed "fk', period: false },
				},
			},
		]);
	});

	it('refuses two declarations of one key, model-to-model and live', () => {
		const declared = makeModel([
			parent,
			makeTable({
				name: 'child',
				columns: childColumns,
				foreignKeys: [
					toParent({ name: 'fk_one' }),
					toParent({
						name: 'fk_two',
						references: { schema: 'app', table: 'parent', columns: ['id'] },
					}),
				],
			}),
		]);
		const message =
			'schema comparison refuses table child: foreign keys fk_one and fk_two declare the same columns and reference';
		expect(() =>
			compareSchemata(declared, declared, { schema: 'app' }),
		).toThrow(message);
		expect(() =>
			compareSchemata(declared, declared, {
				schema: 'app',
				liveForeignKeyFacts: [],
			}),
		).toThrow(message);
		// The table does not exist yet: the declaration refuses all the same.
		expect(() =>
			compareSchemata(declared, makeModel([parent]), {
				schema: 'app',
				liveForeignKeyFacts: [],
			}),
		).toThrow(message);
	});
});

describe('declared multi-column UNIQUE constraints (#1763)', () => {
	const physicalWith = (
		constraints: TableIR['uniqueConstraints'],
		mode: 'logical' | 'physical' = 'logical',
	) =>
		createPgPhysicalModel({
			mode,
			schema: 'app',
			model: makeModel([
				makeTable({
					name: 'employees',
					columns: [
						makeCol({ name: 'area' }),
						makeCol({ name: 'code' }),
						makeCol({ name: 'note' }),
					],
					...(constraints ? { uniqueConstraints: constraints } : {}),
				}),
			]),
			...(mode === 'logical' ? { dbCasing: 'snake_case' as const } : {}),
		} as Parameters<typeof createPgPhysicalModel>[0]);
	const named = (name: string) => [{ name, columns: ['area', 'code'] }];

	it.each(['logical', 'physical'] as const)(
		'accepts a %s name of 63 bytes and refuses what PostgreSQL would change',
		(mode) => {
			const longest = `${'é'.repeat(31)}a`;
			expect(
				physicalWith(named(longest), mode).model.getTable('employees')
					?.uniqueConstraints,
			).toEqual(named(longest));
			const tooLong = 'é'.repeat(32);
			expect(() => physicalWith(named(tooLong), mode)).toThrow(
				`UNIQUE constraint "${tooLong}" on table "employees" has a name longer than 63 bytes`,
			);
			expect(() => physicalWith(named('a\0b'), mode)).toThrow(
				'UNIQUE constraint "a\\u0000b" on table "employees" has a name that PostgreSQL cannot store',
			);
			expect(() => physicalWith(named('a\ud800'), mode)).toThrow(
				'UNIQUE constraint "a\\ud800" on table "employees" has a name that PostgreSQL cannot store',
			);
		},
	);

	it.each([
		{
			owner: 'CHECK employees.PairKey',
			taken: 'pair_key',
			table: {
				checkConstraints: [{ name: 'PairKey', expression: 'area > 0' }],
			},
		},
		{
			owner: 'foreign key employees.area to boss.id',
			taken: 'fk_employees_area',
			table: {
				foreignKeys: [
					{ columns: ['area'], references: { table: 'boss', columns: ['id'] } },
				],
			},
		},
	] satisfies { owner: string; taken: string; table: Partial<TableIR> }[])(
		'refuses the name that $owner has in the schema',
		({ owner, taken, table }) => {
			expect(() =>
				createPgPhysicalModel({
					mode: 'logical',
					schema: 'app',
					dbCasing: 'snake_case',
					model: makeModel([
						makeTable({ name: 'boss', columns: [makeCol({ name: 'id' })] }),
						makeTable({
							name: 'employees',
							columns: [makeCol({ name: 'area' }), makeCol({ name: 'code' })],
							...table,
							uniqueConstraints: named(taken),
						}),
					]),
				}),
			).toThrow(
				`PostgreSQL physical name collision in constraint schema "app" table "employees": "${taken}" is claimed by ${owner} and UNIQUE constraint employees.${taken}. Remove the declaration of UNIQUE constraint "${taken}", or rename it in the database and in the schema`,
			);
		},
	);

	describe('names that dbsp computes (#1881)', () => {
		const unique = (name: string) => makeCol({ name, unique: true });
		const employees = (options: Partial<TableIR>) =>
			makeTable({
				name: 'employees',
				columns: ['id', 'area', 'code', 'area_code'].map((name) =>
					makeCol({ name }),
				),
				...options,
			});
		const physical = (...tables: TableIR[]) =>
			createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: makeModel(tables),
			});
		const catalogue = (...tables: TableIR[]) =>
			createPgPhysicalModel({
				mode: 'physical',
				schema: 'app',
				model: makeModel(tables),
			});
		const taken = named('employees_area_code_key');
		const columns = ['id', 'area', 'code'].map((name) => makeCol({ name }));
		const COLUMN =
			'"employees_area_code_key" is claimed by column-UNIQUE employees.area_code and UNIQUE constraint employees.employees_area_code_key';
		const KEY =
			'"pk_employees" is claimed by primary key employees and UNIQUE constraint employees.pk_employees';

		it.each([
			{
				subject: 'the UNIQUE constraint of a column',
				table: {
					columns: [...columns, unique('area_code')],
					uniqueConstraints: taken,
				},
				message: COLUMN,
			},
			{
				subject: 'a primary key',
				table: { primaryKey: 'id', uniqueConstraints: named('pk_employees') },
				message: KEY,
			},
		])('refuses to create $subject whose name is declared', (row) => {
			const desired = physical(employees(row.table));
			expect(() => generateDDL(desired)).toThrow(row.message);
			expect(() => comparePhysicalSchemata(desired, catalogue())).toThrow(
				row.message,
			);
		});

		it.each([
			{
				holder: 'a UNIQUE constraint',
				table: { uniqueConstraints: taken },
				message:
					'PostgreSQL physical name collision in constraint schema "app" table "employees": "employees_area_code_key" is claimed by column-UNIQUE employees.area_code and UNIQUE constraint employees.employees_area_code_key. Remove the declaration of UNIQUE constraint "employees_area_code_key", or rename it in the database and in the schema',
			},
			{
				holder: 'a CHECK',
				table: {
					checkConstraints: [
						{ name: 'employees_area_code_key', expression: 'area > 0' },
					],
				},
				message:
					'PostgreSQL physical name collision in constraint schema "app" table "employees": "employees_area_code_key" is claimed by column-UNIQUE employees.area_code and CHECK employees.employees_area_code_key',
			},
			{
				holder: 'a foreign key',
				table: {
					foreignKeys: [
						recordForeignKeyName(
							{
								columns: ['area'],
								references: { table: 'departments', columns: ['id'] },
							},
							{ name: 'employees_area_code_key', source: 'declaration' },
						),
					],
				},
				message:
					'PostgreSQL physical name collision in constraint schema "app" table "employees": "employees_area_code_key" is claimed by column-UNIQUE employees.area_code and foreign key employees.area to departments.id',
			},
			{
				holder: 'a named primary key',
				table: { primaryKey: 'id', primaryKeyName: 'employees_area_code_key' },
				message:
					'PostgreSQL physical name collision in constraint schema "app" table "employees": "employees_area_code_key" is claimed by column-UNIQUE employees.area_code and primary key employees',
			},
			{
				holder: 'an index',
				table: {
					indexes: [{ name: 'employees_area_code_key', columns: ['area'] }],
				},
				message:
					'PostgreSQL physical name collision in pg_class schema "app": "employees_area_code_key" is claimed by column-UNIQUE backing index employees.area_code and declared index employees.employees_area_code_key',
			},
			{
				holder: 'another table',
				table: {},
				other: 'employees_area_code_key',
				message:
					'PostgreSQL physical name collision in pg_class schema "app": "employees_area_code_key" is claimed by table employees_area_code_key and column-UNIQUE backing index employees.area_code',
			},
		] satisfies {
			holder: string;
			table: Partial<TableIR>;
			other?: string;
			message: string;
		}[])(
			'refuses in generateDDL() the name of a column constraint that $holder has',
			({ table, other, message }) => {
				const desired = physical(
					makeTable({
						name: other ?? 'departments',
						columns: [makeCol({ name: 'id' })],
						primaryKey: 'id',
					}),
					employees({
						columns: [...columns, unique('area_code')],
						...table,
					}),
				);
				expect(() => generateDDL(desired)).toThrow(
					expect.objectContaining({
						name: 'PgPhysicalNameCollisionError',
						message,
					}),
				);
			},
		);

		it('lists both objects of a collision in the claims of the model', () => {
			expect(
				physical(
					employees({
						columns: [...columns, unique('area_code')],
						uniqueConstraints: taken,
					}),
				)
					.claims.filter(({ namespace }) => namespace === 'constraint')
					.map(({ logicalOrigin }) => logicalOrigin),
			).toEqual([
				'column-UNIQUE employees.area_code',
				'UNIQUE constraint employees.employees_area_code_key',
			]);
		});

		it('refuses a model whose named primary key and UNIQUE constraint have one name', () => {
			expect(() =>
				physical(
					employees({
						primaryKey: 'id',
						primaryKeyName: 'employees_area_code_key',
						uniqueConstraints: taken,
					}),
				),
			).toThrow('"employees_area_code_key" is claimed by');
		});

		it('refuses to add a primary key whose name is declared', () => {
			const uniqueConstraints = named('pk_employees');
			// The comparison adds both.
			expect(() =>
				comparePhysicalSchemata(
					physical(employees({ primaryKey: 'id', uniqueConstraints })),
					catalogue(employees({})),
				),
			).toThrow(KEY);
			expect(() =>
				comparePhysicalSchemata(
					physical(employees({ primaryKey: 'id', uniqueConstraints })),
					catalogue(employees({ uniqueConstraints })),
				),
			).toThrow(KEY);
			// Other columns for the key: it is dropped and added again.
			expect(() =>
				comparePhysicalSchemata(
					physical(
						employees({ primaryKey: ['id', 'area'], uniqueConstraints }),
					),
					catalogue(
						employees({
							primaryKey: 'id',
							primaryKeyName: 'employees_pkey',
							uniqueConstraints,
						}),
					),
				),
			).toThrow(KEY);
		});

		it('refuses to make a column unique when its name is declared, and accepts another column', () => {
			const live = catalogue(
				employees({
					columns: [
						...columns,
						makeCol({
							name: 'area_code',
							unique: true,
							uniqueConstraintName: 'area_uq',
						}),
					],
					uniqueConstraints: taken,
				}),
			);
			const both = physical(
				employees({
					columns: [
						makeCol({ name: 'id' }),
						makeCol({ name: 'area' }),
						unique('code'),
						unique('area_code'),
					],
					uniqueConstraints: taken,
				}),
			);
			expect(
				comparePhysicalSchemata(both, live).changes.map(({ kind, column }) => [
					kind,
					column,
				]),
			).toEqual([['alter_column_unique', 'code']]);
			expect(() =>
				comparePhysicalSchemata(
					both,
					catalogue(employees({ uniqueConstraints: taken })),
				),
			).toThrow(COLUMN);
			// The comparison adds both.
			expect(() =>
				comparePhysicalSchemata(both, catalogue(employees({}))),
			).toThrow(COLUMN);
			const checkConstraints = [
				{ name: 'employees_area_code_key', expression: 'area > 0' },
			];
			expect(() =>
				comparePhysicalSchemata(
					physical(
						employees({
							columns: [...columns, unique('area_code')],
							checkConstraints,
						}),
					),
					catalogue(employees({ checkConstraints })),
				),
			).toThrow('and CHECK employees.employees_area_code_key');
		});

		it('keeps the constraints of a table that gets another address', () => {
			const options = {
				primaryKey: 'id',
				uniqueConstraints: named('pk_employees'),
			};
			const desired = physical({
				...employees(options),
				readdress: { from: { name: 'staff' }, to: { name: 'employees' } },
			});
			expect(
				comparePhysicalSchemata(
					desired,
					catalogue({
						...employees(options),
						name: 'staff',
						primaryKeyName: 'staff_pkey',
					}),
				).changes.map(({ kind }) => kind),
			).toEqual(['readdress_table']);
		});

		it('names the schema of a relation that has a computed name', () => {
			expect(() =>
				generateDDL(
					physical(
						employees({
							primaryKey: 'id',
							indexes: [{ name: 'pk_employees', columns: ['area'] }],
						}),
					),
				),
			).toThrow(
				'PostgreSQL physical name collision in pg_class schema "app": "pk_employees" is claimed by primary-key index employees and declared index employees.pk_employees',
			);
		});

		it('accepts a new table whose index has the name computed for an existing one', () => {
			const badges = makeTable({
				name: 'badges',
				columns: [makeCol({ name: 'area' })],
				indexes: [{ name: 'pk_employees', columns: ['area'] }],
			});
			expect(
				comparePhysicalSchemata(
					physical(employees({ primaryKey: 'id' }), badges),
					catalogue(employees({ primaryKey: 'id' })),
				).changes.map(({ kind, table }) => [kind, table]),
			).toEqual([
				['create_table', 'badges'],
				['create_index', 'badges'],
			]);
		});

		it('gives each caller, also with a copy of the model, its own whole error', () => {
			const desired = physical(
				employees({
					primaryKey: 'id',
					uniqueConstraints: named('pk_employees'),
				}),
			);
			const copy = { ...desired, claims: [...desired.claims] };
			const errors = [
				() => generateDDL(desired),
				() => generateDDL(copy),
				() => comparePhysicalSchemata(copy, catalogue()),
				// The generator below the public one, with the names already in the model.
				() => generateNamedDDL(desired.model, { schemaName: 'app' }),
			].map((call) => {
				try {
					call();
				} catch (error) {
					return error;
				}
				return undefined;
			});
			for (const error of errors) {
				expect(error).toBeInstanceOf(PgPhysicalNameCollisionError);
				expect(error).toMatchObject({
					namespace: 'constraint',
					schema: 'app',
					table: 'employees',
					physicalName: 'pk_employees',
					message: `PostgreSQL physical name collision in constraint schema "app" table "employees": ${KEY}. Remove the declaration of UNIQUE constraint "pk_employees", or rename it in the database and in the schema`,
				});
			}
			expect(new Set(errors).size).toBe(errors.length);
		});

		it('names the collision before the changes that a named foreign key forbids', () => {
			expect(() =>
				comparePhysicalSchemata(
					physical(
						makeTable({
							name: 'departments',
							columns: [makeCol({ name: 'id' })],
							primaryKey: 'id',
						}),
						employees({
							primaryKey: 'id',
							foreignKeys: [
								recordForeignKeyName(
									{
										columns: ['area'],
										references: { table: 'departments', columns: ['id'] },
									},
									{ name: 'pk_employees', source: 'declaration' },
								),
							],
						}),
					),
					catalogue(
						makeTable({ name: 'legacy', columns: [makeCol({ name: 'id' })] }),
					),
				),
			).toThrow('"pk_employees" is claimed by');
		});

		it('refuses two declared constraints of one name beside a computed one', () => {
			expect(() =>
				physical(
					employees({
						primaryKey: 'id',
						uniqueConstraints: named('pk_employees'),
						checkConstraints: [
							{ name: 'pk_employees', expression: 'area > 0' },
						],
					}),
				),
			).toThrow(
				'"pk_employees" is claimed by CHECK employees.pk_employees and UNIQUE constraint employees.pk_employees',
			);
		});

		it('refuses to create two columns whose UNIQUE constraints have one name', () => {
			const desired = physical(
				employees({ columns: [...columns, unique('area_code')] }),
				makeTable({ name: 'employees_area', columns: [unique('code')] }),
			);
			const message =
				'"employees_area_code_key" is claimed by column-UNIQUE backing index employees.area_code and column-UNIQUE backing index employees_area.code';
			expect(() => generateDDL(desired)).toThrow(message);
			const live = [
				employees({
					columns: [
						...columns,
						makeCol({
							name: 'area_code',
							unique: true,
							uniqueConstraintName: 'employees_area_code_key',
						}),
					],
				}),
				makeTable({
					name: 'employees_area',
					columns: [
						makeCol({
							name: 'code',
							unique: true,
							uniqueConstraintName: 'employees_area_code_key1',
						}),
					],
				}),
			];
			for (const existing of [[], live.slice(0, 1), live.slice(1)])
				expect(() =>
					comparePhysicalSchemata(desired, catalogue(...existing)),
				).toThrow(message);
			expect(
				comparePhysicalSchemata(desired, catalogue(...live)).changes,
			).toEqual([]);
		});
	});

	it.each([
		{
			option: { include: ['note'] },
			feature: 'INCLUDE',
			clause: '("area", "code") INCLUDE ("note")',
		},
		{
			option: { nullsNotDistinct: true },
			feature: 'NULLS NOT DISTINCT',
			clause: 'NULLS NOT DISTINCT ("area", "code")',
		},
	])('writes $feature, in fresh and in migration SQL', ({ option, clause }) => {
		const declared = physicalWith([
			{ ...named('employees_pair')[0]!, ...option },
		]);
		const diff = comparePhysicalSchemata(declared, physicalWith(undefined));
		const statement = `ALTER TABLE "app"."employees" ADD CONSTRAINT "employees_pair" UNIQUE ${clause};`;
		expect(generatePublicMigrationSQL(diff)).toEqual([statement]);
		expect(generateDDL(declared).at(-1)).toBe(statement);
	});
});

describe('declared column types, through the physical model', () => {
	/** `items.n` as `schema()` declares it, or as introspection reads it. */
	const declared = (n: object) =>
		createPgPhysicalModel({
			mode: 'logical',
			model: schema({
				items: {
					id: { type: 'integer', primaryKey: true },
					n: { type: 'integer', ...n },
				},
			}).model,
			schema: 'app',
		});
	const live = (n: Partial<ColumnIR>) =>
		createPgPhysicalModel({
			mode: 'physical',
			model: makeModel([
				makeTable({
					name: 'items',
					primaryKey: 'id',
					primaryKeyName: 'pk_items',
					columns: [
						makeCol({ name: 'id', type: 'integer', originalDbType: 'int4' }),
						makeCol({ name: 'n', type: 'integer', ...n }),
					],
				}),
			]),
			schema: 'app',
		});
	const noSequence =
		'Enable generated auto-increment for "n": its default is not the one of a serial column on a sequence that the column owns. Write an integer type without autoIncrement and without a serial word, or give the column that default';

	describe.each([
		['serial', 'int4', 'SERIAL'],
		['serial4', 'int4', 'SERIAL'],
		['SERIAL', 'int4', 'SERIAL'],
		['"serial"', 'int4', 'SERIAL'],
		['smallserial', 'int2', 'SMALLSERIAL'],
		['serial2', 'int2', 'SMALLSERIAL'],
		['bigserial', 'int8', 'BIGSERIAL'],
		['serial8', 'int8', 'BIGSERIAL'],
	])("dbType '%s' (#2194)", (dbType, originalDbType, word) => {
		it('reports a live column without a sequence', () => {
			expect(
				comparePhysicalSchemata(
					declared({ dbType }),
					live({ originalDbType }),
				).changes.map(({ kind, details }) => ({ kind, details })),
			).toEqual([{ kind: 'alter_column_auto_increment', details: noSequence }]);
		});

		it('equals a live column with its sequence, and no other width', () => {
			const kinds = (type: string) =>
				changeKinds(
					comparePhysicalSchemata(
						declared({ dbType }),
						live({ originalDbType: type, autoIncrement: true }),
					).changes,
				);
			expect(kinds(originalDbType)).toEqual([]);
			expect(kinds(originalDbType === 'int8' ? 'int4' : 'int8')).toEqual([
				'alter_column_auto_increment',
				'alter_column_type',
			]);
		});

		it.each([{}, { autoIncrement: true }])(
			'creates the column with its sequence, with %j',
			(option) => {
				const desired = declared({ dbType, ...option });
				expect(generateDDL(desired)).toEqual([
					`CREATE TABLE "app"."items" (\n  "id" INTEGER NOT NULL,\n  "n" ${word},\n  CONSTRAINT "pk_items" PRIMARY KEY ("id")\n);`,
				]);
				expect(
					comparePhysicalSchemata(
						desired,
						live({ originalDbType, autoIncrement: true }),
					).changes,
				).toEqual([]);
			},
		);

		it('reports a live column that has a constant default and no sequence', () => {
			expect(
				changeKinds(
					comparePhysicalSchemata(
						declared({ dbType }),
						live({ originalDbType, default: { sql: '1' } }),
					).changes,
				),
			).toEqual(['alter_column_auto_increment']);
		});

		it('reports a live column that accepts NULL', () => {
			expect(
				changeKinds(
					comparePhysicalSchemata(
						declared({ dbType }),
						live({ originalDbType, autoIncrement: true, nullable: true }),
					).changes,
				),
			).toEqual(['alter_column_nullable']);
		});

		it('refuses a default, which the sequence already gives', () => {
			expect(() => declared({ dbType, default: 1 })).toThrow(
				'Column "n" cannot combine a SERIAL type with an authored default',
			);
		});

		it('refuses nullable: true before any comparison or creation, as PostgreSQL makes the column NOT NULL', () => {
			expect(() => declared({ dbType, nullable: true })).toThrow(
				expect.objectContaining({
					name: 'AutoIncrementNullableColumnError',
					message: `generator planning refuses autoIncrement: ${originalDbType} emits SMALLSERIAL/SERIAL/BIGSERIAL, which PostgreSQL makes NOT NULL while the column is nullable. Remove nullable: true from the column "n", or write its integer type without autoIncrement and without a serial word`,
				}),
			);
		});
	});

	it.each(['char varying(1,2)', 'dec(x)', 'nchar varying(y)'])(
		'refuses to write %s in the DDL',
		(dbType) => {
			expect(() => generateDDL(declared({ dbType }))).toThrow(
				`Unsafe database type name: "${dbType}"`,
			);
		},
	);

	it('leaves a type named serial of a schema alone', () => {
		expect(
			generateDDL(declared({ dbType: 'app.serial', nullable: true })),
		).toEqual([
			'CREATE TABLE "app"."items" (\n  "id" INTEGER NOT NULL,\n  "n" app.serial,\n  CONSTRAINT "pk_items" PRIMARY KEY ("id")\n);',
		]);
	});

	// The second name is the one that introspection reads for what PostgreSQL stores.
	it.each([
		['pg_catalog.uuid', 'uuid'],
		['pg_catalog.int4', 'int4'],
		['pg_catalog."int4"', 'int4'],
		['"pg_catalog".int4', 'int4'],
		['pg_catalog.int8', 'int8'],
		['pg_catalog.text', 'text'],
		['pg_catalog.jsonb', 'jsonb'],
		['pg_catalog.timestamptz', 'timestamptz'],
		['pg_catalog.numeric(10,2)', 'numeric(10,2)'],
		['pg_catalog.varchar(20)', 'character varying(20)'],
		['pg_catalog.int4[]', 'integer[]'],
		['pg_catalog.bpchar', 'bpchar'],
		['pg_catalog."char"', '"char"'],
		['pg_catalog.char', '"char"'],
		['char', 'character(1)'],
		['character', 'character(1)'],
		['nchar', 'character(1)'],
		['nchar(4)', 'character(4)'],
		['char[]', 'character(1)[]'],
		['bit', 'bit(1)'],
		['pg_catalog.bit', '"bit"'],
		['pg_catalog.pg_enum', 'pg_enum'],
		['pg_catalog.interval', 'interval'],
		['numeric(5)', 'numeric(5,0)'],
		['dec(5,2)', 'numeric(5,2)'],
		['char varying(8)', 'character varying(8)'],
		['float(10)', 'float4'],
		['float(53)', 'float8'],
	])(
		'finds no change between the declared %s and the live %s (#1888)',
		(dbType, originalDbType) => {
			expect(
				comparePhysicalSchemata(declared({ dbType }), live({ originalDbType }))
					.changes,
			).toEqual([]);
		},
	);

	it.each([
		['char', 'bpchar'],
		['character', 'bpchar'],
		['char', '"char"'],
		['"char"', 'character(1)'],
		['pg_catalog.int4', 'int8'],
		['pg_catalog.numeric(10,2)', 'numeric(10,3)'],
		['float(24)', 'float8'],
		['bit', 'bit(8)'],
		['bit', '"bit"'],
		['pg_catalog.bit', 'bit(1)'],
		['pg_catalog.pg_enum', 'pg_type'],
		['pg_catalog.interval(4)', 'interval(4)'],
		['pg_catalog.interval(4)[]', 'interval(4)[]'],
	])(
		'reports the declared %s against the live %s (#1888)',
		(dbType, originalDbType) => {
			expect(
				comparePhysicalSchemata(
					declared({ dbType }),
					live({ originalDbType }),
				).changes.map(({ kind, details }) => `${kind}: ${details}`),
			).toEqual([
				`alter_column_type: Change type of "n" from ${originalDbType} to ${dbType}`,
			]);
		},
	);

	it.each([
		['_int4', 'integer[]', 'integer[]'],
		['pg_catalog._int4', 'integer[]', 'integer[]'],
		['_text', 'text[]', 'text[]'],
		['"int4"', 'int4', 'integer'],
		['"text"', 'text', 'text'],
		['"varchar"(20)', 'character varying(20)', 'varchar(20)'],
		['"varchar"(20)[]', 'character varying(20)[]', 'varchar(20)[]'],
		['pg_catalog._varchar(20)', 'character varying(20)[]', 'varchar(20)[]'],
		['_numeric(5,2)', 'numeric(5,2)[]', 'numeric(5,2)[]'],
		['_bpchar(3)', 'character(3)[]', 'bpchar(3)[]'],
	])(
		'reports the declared %s against the live %s, and says to write %s',
		(dbType, originalDbType, plain) => {
			expect(
				comparePhysicalSchemata(
					declared({ dbType }),
					live({ originalDbType }),
				).changes.map(({ kind, details }) => `${kind}: ${details}`),
			).toEqual([
				`alter_column_type: Change type of "n" from ${originalDbType} to ${dbType}. For the built-in type, write ${plain}`,
			]);
		},
	);

	// Written without its quotes or its underscore, each could be another type.
	it.each([
		'"BIT"',
		'"dec"',
		'"integer"',
		'_bit(3)',
		'_char',
		'"interval"(4)',
		'"int4x"',
	])('gives no spelling in place of %s', (dbType) => {
		expect(
			comparePhysicalSchemata(
				declared({ dbType }),
				live({ originalDbType: 'text' }),
			).changes.map(({ details }) => details),
		).toEqual([`Change type of "n" from text to ${dbType}`]);
	});

	it('keeps a type of another schema apart from the built-in type of its name', () => {
		const other = { originalDbType: 'int4', originalDbTypeSchema: 'other' };
		expect(
			changeKinds(
				comparePhysicalSchemata(
					declared({ dbType: 'pg_catalog.int4' }),
					live({ ...other, originalDbTypeSchemaScope: 'absolute' }),
				).changes,
			),
		).toEqual(['alter_column_type']);
	});
});
