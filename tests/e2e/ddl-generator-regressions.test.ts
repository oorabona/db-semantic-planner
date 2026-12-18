/** Restored live guarantees for the current PostgreSQL DDL generator. */

import { randomUUID } from 'node:crypto';
import {
	camelCaseNaming,
	compareSchemata as comparePhysicalSchemata,
	createPgGeneratedManagedStep,
	createPgPhysicalModel,
	derivePgCapabilitiesForVersion,
	generateDDL as generatePhysicalDDL,
	generateDownSQL as generatePhysicalDownSQL,
	generateMigrationSQL as generatePhysicalMigrationSQL,
	IndexFeatureUnsupportedError,
	readGeneratedPostcondition,
	withGeneratedPostconditionSession,
} from '@dbsp/adapter-pgsql';
import {
	compareSchemata,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
} from '@dbsp/adapter-pgsql/internal';
import { ModelIRImpl, schema } from '@dbsp/core';
import type { TableIR } from '@dbsp/types';
import { afterAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const NAMING_SCHEMA = `MixedCaseSchema${suffix}`;
const INDEX_SCHEMA = `ddl_index_features_${suffix}`;

function quoteIdent(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

async function executeDdl(statements: readonly string[]): Promise<void> {
	const pool = await getTestPool();
	for (const statement of statements) await pool.query(statement);
}

afterAll(async () => {
	await dropSchema(NAMING_SCHEMA);
	await dropSchema(INDEX_SCHEMA);
	await closeTestDb();
});

describe('PostgreSQL DDL generator restored guarantees', () => {
	describe('P01 automatic foreign-key index namespace', () => {
		const pk = { name: 'id', type: 'integer', nullable: false } as const;
		const intColumn = (name: string) => ({ ...pk, name });
		const table = (name: string, input: Partial<TableIR> = {}): TableIR => ({
			name,
			columns: [pk],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			...input,
		});
		const fk = (column: string, target: string) => ({
			columns: [column],
			references: { table: target, columns: ['id'] },
		});
		const model = (...tables: TableIR[]) =>
			new ModelIRImpl(
				new Map(tables.map((item) => [item.name, item])),
				new Map(),
			);

		async function checkIndexes(
			render: (target: string) => readonly string[],
			expected: readonly {
				table_name: string;
				index_name: string;
				key: string;
				second_key?: string;
			}[],
		) {
			const target = `p01_ddl_${randomUUID().replaceAll('-', '')}`;
			await createSchema(target);
			try {
				await executeDdl(render(target));
				const pool = await getTestPool();
				const { rows } = await pool.query(
					`
					SELECT t.relname AS table_name, c.relname AS index_name,
					       pg_catalog.pg_get_indexdef(c.oid, 1, false) AS key,
					       CASE WHEN i.indnkeyatts > 1 THEN pg_catalog.pg_get_indexdef(c.oid, 2, false) END AS second_key
					FROM pg_catalog.pg_index i
					JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
					JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
					JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
					WHERE n.nspname = $1 AND NOT i.indisprimary
					ORDER BY t.relname, c.relname
				`,
					[target],
				);
				expect(rows).toEqual(
					expected.map((index) => ({ second_key: null, ...index })),
				);
			} finally {
				await dropSchema(target);
			}
		}

		it('A6 allocates raw migration indexes in the full namespace (#1380)', async () => {
			const desired = model(
				table('parents', {
					indexes: [{ name: 'idx_children_parent_id', columns: ['id'] }],
				}),
				table('children', {
					columns: [pk, intColumn('parent_id')],
					foreignKeys: [fk('parent_id', 'parents')],
					indexes: [
						{
							name: 'children_partial',
							columns: ['parent_id'],
							where: 'parent_id > 0',
						},
					],
				}),
			);
			await checkIndexes(
				(schemaName) =>
					generateMigrationSQL(
						compareSchemata(desired, model(), { schema: schemaName }),
						{ schemaName },
					),
				[
					{
						table_name: 'children',
						index_name: 'children_partial',
						key: 'parent_id',
					},
					{
						table_name: 'children',
						index_name: 'idx_children_parent_id_fk',
						key: 'parent_id',
					},
					{
						table_name: 'parents',
						index_name: 'idx_children_parent_id',
						key: 'id',
					},
				],
			);
			await checkIndexes(
				(schemaName) => {
					const diff = compareSchemata(desired, model(), {
						schema: schemaName,
					});
					const options = { schemaName, fkAutoIndex: false };
					const down = generateDownSQL(diff, options).filter((sql) =>
						sql.startsWith('DROP INDEX'),
					);
					expect(down).toEqual([
						`DROP INDEX IF EXISTS "${schemaName}"."idx_children_parent_id";`,
						`DROP INDEX IF EXISTS "${schemaName}"."children_partial";`,
					]);
					return generateMigrationSQL(diff, options);
				},
				[
					{
						table_name: 'children',
						index_name: 'children_partial',
						key: 'parent_id',
					},
					{
						table_name: 'parents',
						index_name: 'idx_children_parent_id',
						key: 'id',
					},
				],
			);
		});

		it('A7 gives truncation collisions distinct physical addresses in FK order (#1379)', async () => {
			const first = `${'x'.repeat(50)}a`;
			const second = `${'x'.repeat(50)}b`;
			const desired = model(
				table('parents'),
				table('children', {
					columns: [pk, intColumn(first), intColumn(second)],
					foreignKeys: [fk(first, 'parents'), fk(second, 'parents')],
				}),
			);
			await checkIndexes(
				(schema) =>
					generatePhysicalDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: desired,
							schema,
						}),
					),
				[
					{
						table_name: 'children',
						index_name: `idx_children_${'x'.repeat(47)}_fk`,
						key: second,
					},
					{
						table_name: 'children',
						index_name: `idx_children_${'x'.repeat(50)}`,
						key: first,
					},
				],
			);
		});

		it.each(['posts', 'users'] as const)(
			'A8 gives the explicit claim on %s precedence (#1387)',
			async (owner) => {
				const partial = {
					name: 'idx_posts_user_id',
					columns: ['id'],
					where: 'id > 0',
				};
				const desired = model(
					table('users', { indexes: owner === 'users' ? [partial] : [] }),
					table('posts', {
						columns: [pk, intColumn('user_id')],
						foreignKeys: [fk('user_id', 'users')],
						indexes:
							owner === 'posts'
								? [{ ...partial, columns: ['id', 'user_id'] }]
								: [],
					}),
				);
				const explicit = {
					table_name: owner,
					index_name: 'idx_posts_user_id',
					key: 'id',
					...(owner === 'posts' ? { second_key: 'user_id' } : {}),
				};
				const automatic = {
					table_name: 'posts',
					index_name: 'idx_posts_user_id_fk',
					key: 'user_id',
				};
				await checkIndexes(
					(schema) =>
						generatePhysicalDDL(
							createPgPhysicalModel({
								mode: 'logical',
								model: desired,
								schema,
							}),
						),
					owner === 'posts' ? [explicit, automatic] : [automatic, explicit],
				);
			},
		);

		it('keeps the physical and logical namespaces distinct after casing and truncation', async () => {
			const name = 'customerOrderFulfillmentItemArchive';
			const column = 'primaryParentEntity';
			const authored =
				'idx_customerOrderFulfillmentItemArchive_primaryParentEntity_fk';
			const declaration = model(
				table('parents'),
				table(name, {
					columns: [pk, intColumn(column)],
					foreignKeys: [fk(column, 'parents')],
					indexes: [{ name: authored, columns: ['id'], where: 'id > 0' }],
				}),
			);
			await checkIndexes(
				(schemaName) =>
					generatePhysicalDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: declaration,
							schema: schemaName,
							dbCasing: 'snake_case',
						}),
					),
				[
					{
						table_name: 'customer_order_fulfillment_item_archive',
						index_name:
							'idx_customer_order_fulfillment_item_archive_primary_parent__fk1',
						key: 'primary_parent_entity',
					},
					{
						table_name: 'customer_order_fulfillment_item_archive',
						index_name:
							'idx_customer_order_fulfillment_item_archive_primary_parent_enti',
						key: 'id',
					},
				],
			);
		});
	});

	it('executes permissive and restrictive policies with valid PostgreSQL clause ordering', async () => {
		const schemaName = `policy_order_${randomUUID().replaceAll('-', '')}`;
		await createSchema(schemaName);
		const table: TableIR = {
			name: 'policy_events',
			columns: [{ name: 'created_at', type: 'timestamp', nullable: true }],
			foreignKeys: [],
			indexes: [],
			rlsEnabled: true,
			policies: [
				{
					name: 'events_permissive',
					command: 'ALL',
					permissive: true,
					using: 'created_at IS NOT NULL',
					withCheck: 'created_at IS NOT NULL',
				},
				{
					name: 'events_restrictive',
					command: 'ALL',
					permissive: false,
					using: 'created_at IS NOT NULL',
					withCheck: 'created_at IS NOT NULL',
				},
			],
		};
		try {
			const statements = generateDDL(
				new ModelIRImpl(new Map([[table.name, table]]), new Map()),
				{ schemaName },
			);
			await executeDdl(statements);

			const result = await (await getTestPool()).query<{
				policyname: string;
				permissive: string;
				qual: string | null;
				with_check: string | null;
			}>(
				`SELECT policyname, permissive, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY policyname`,
				[schemaName, 'policy_events'],
			);
			expect(result.rows).toHaveLength(2);
			expect(result.rows).toEqual([
				expect.objectContaining({
					policyname: 'events_permissive',
					permissive: 'PERMISSIVE',
					qual: expect.stringContaining('created_at IS NOT NULL'),
					with_check: expect.stringContaining('created_at IS NOT NULL'),
				}),
				expect.objectContaining({
					policyname: 'events_restrictive',
					permissive: 'RESTRICTIVE',
					qual: expect.stringContaining('created_at IS NOT NULL'),
					with_check: expect.stringContaining('created_at IS NOT NULL'),
				}),
			]);
		} finally {
			await dropSchema(schemaName);
		}
	});

	it('OBL-GEN-POST1 mutation: raw catalogue spellings must not reject a numeric/function-default/CHECK quoted table read-back', async () => {
		const schemaName = `postcondition_${randomUUID().replaceAll('-', '')}`;
		await createSchema(schemaName);
		try {
			const step = createPgGeneratedManagedStep({
				change: {
					kind: 'create_table',
					table: 'QuotedTable',
					destructive: false,
					details: 'create quoted postcondition fixture',
					meta: {
						table: {
							name: 'QuotedTable',
							columns: [
								{
									name: 'Amount',
									type: 'number',
									originalDbType: 'numeric(10,2)',
									nullable: false,
								},
								{
									name: 'CreatedAt',
									type: 'timestamp',
									nullable: false,
									default: { sql: 'now()' },
								},
							],
							primaryKey: undefined,
							foreignKeys: [],
							indexes: [],
							checkConstraints: [
								{
									name: 'quoted_amount_nonnegative',
									expression: '"Amount" >= 0',
								},
							],
						},
					},
				},
				database: await getTestPool().then(async (pool) =>
					String(
						(await pool.query('SELECT current_database() AS name')).rows[0]
							?.name,
					),
				),
				schema: schemaName,
				stepKey: 'generator:quoted-postcondition',
				order: 0,
				statements: [
					`CREATE TABLE ${quoteIdent(schemaName)}."QuotedTable" ("Amount" numeric(10,2) NOT NULL, "CreatedAt" timestamptz NOT NULL DEFAULT now(), CONSTRAINT "quoted_amount_nonnegative" CHECK ("Amount" >= 0))`,
				],
			});
			const pool = await getTestPool();
			await executeDdl(step.statementBundle.statements.map((item) => item.sql));
			await expect(
				withGeneratedPostconditionSession(pool, (session) =>
					readGeneratedPostcondition(session, step, step.address!),
				),
			).resolves.toMatchObject({ value: { kind: 'table' } });
			await expect(
				pool.query(
					`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND conname = 'quoted_amount_nonnegative'`,
					[`${schemaName}."QuotedTable"`],
				),
			).resolves.toMatchObject({
				rows: [{ conname: 'quoted_amount_nonnegative' }],
			});
		} finally {
			await dropSchema(schemaName);
		}
	});

	it('provisions a verbatim mixed-case schemaName while camel-case object names transform', async () => {
		const desired = schema({
			orderEvents: {
				id: { type: 'integer', primaryKey: true },
				createdAt: 'timestamp',
			},
		});
		await createSchema(NAMING_SCHEMA);

		const statements = generateDDL(desired.model, {
			schemaName: NAMING_SCHEMA,
			naming: camelCaseNaming,
		});
		expect(statements).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					`CREATE TABLE ${quoteIdent(NAMING_SCHEMA)}."order_events"`,
				),
			]),
		);
		expect(statements.join('\n')).toContain('"created_at"');
		await executeDdl(statements);

		const pool = await getTestPool();
		await expect(
			pool.query(
				`SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
				[NAMING_SCHEMA, 'order_events'],
			),
		).resolves.toMatchObject({
			rows: [{ table_schema: NAMING_SCHEMA, table_name: 'order_events' }],
		});
	});

	it('preserves index capability overrides and provisions INCLUDE with NULLS NOT DISTINCT', async () => {
		const tables = {
			accounts: {
				id: { type: 'integer', primaryKey: true },
				email: { type: 'string', nullable: true },
				displayName: 'string',
			},
		} as const;
		const index = {
			name: 'uq_accounts_email_covering',
			columns: ['email'],
			unique: true,
			nullsNotDistinct: true,
		} as const;
		const desired = schema(tables, {
			accounts: {
				indexes: [{ ...index, include: ['displayName'] }],
			},
		});
		await createSchema(INDEX_SCHEMA);

		const physical = createPgPhysicalModel({
			mode: 'physical',
			model: desired.model,
			schema: INDEX_SCHEMA,
		});
		const withoutIndex = createPgPhysicalModel({
			mode: 'physical',
			model: schema(tables).model,
			schema: INDEX_SCHEMA,
		});
		const added = comparePhysicalSchemata(physical, withoutIndex);
		const removed = comparePhysicalSchemata(withoutIndex, physical);
		const previousIndex = createPgPhysicalModel({
			mode: 'physical',
			model: schema(tables, { accounts: { indexes: [index] } }).model,
			schema: INDEX_SCHEMA,
		});
		const replaced = comparePhysicalSchemata(physical, previousIndex);
		const capabilities = derivePgCapabilitiesForVersion('18');
		const withoutInclude = {
			dialectCapabilities: { ...capabilities, supportsDDLIndexInclude: false },
		};
		expect(() =>
			generatePhysicalMigrationSQL(replaced, withoutInclude),
		).toThrow(
			expect.objectContaining({
				name: IndexFeatureUnsupportedError.name,
				unsupportedFeatures: ['INCLUDE'],
			}),
		);
		expect(generatePhysicalDownSQL(added, withoutInclude)).toStrictEqual([
			`DROP INDEX IF EXISTS ${quoteIdent(INDEX_SCHEMA)}."uq_accounts_email_covering";`,
		]);

		for (const [flag, feature] of [
			['supportsDDLIndexInclude', 'INCLUDE'],
			['supportsDDLIndexNullsNotDistinct', 'NULLS NOT DISTINCT'],
		] as const) {
			const options = {
				dialectCapabilities: { ...capabilities, [flag]: false },
			};
			for (const generate of [
				() => generatePhysicalDDL(physical, options),
				() => generatePhysicalMigrationSQL(added, options),
				() => generatePhysicalDownSQL(removed, options),
			]) {
				expect(generate).toThrow(
					expect.objectContaining({
						name: IndexFeatureUnsupportedError.name,
						unsupportedFeatures: [feature],
						message: `index \`uq_accounts_email_covering\`: ${feature} is not enabled in the supplied dialect capabilities`,
					}),
				);
			}
		}

		const defaultDdl = generateDDL(desired.model, {
			schemaName: INDEX_SCHEMA,
		});
		const latestDdl = generateDDL(desired.model, {
			schemaName: INDEX_SCHEMA,
			dialectCapabilities: capabilities,
		});
		expect(defaultDdl).toEqual(latestDdl);
		expect(defaultDdl.join('\n')).toContain('INCLUDE ("displayName")');
		expect(defaultDdl.join('\n')).toContain('NULLS NOT DISTINCT');

		const pool = await getTestPool();
		const version = await pool.query<{ server_version_num: string }>(
			'SHOW server_version_num',
		);
		expect(Number(version.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(
			150000,
		);
		await executeDdl(latestDdl);
		await expect(
			pool.query<{ definition: string; nulls_not_distinct: boolean }>(
				`SELECT pg_catalog.pg_get_indexdef(index_meta.indexrelid) AS definition, index_meta.indnullsnotdistinct AS nulls_not_distinct FROM pg_catalog.pg_index index_meta JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_meta.indexrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = index_relation.relnamespace WHERE namespace.nspname = $1 AND index_relation.relname = $2`,
				[INDEX_SCHEMA, 'uq_accounts_email_covering'],
			),
		).resolves.toMatchObject({
			rows: [
				{
					nulls_not_distinct: true,
					definition: expect.stringContaining('INCLUDE ("displayName")'),
				},
			],
		});
	});
});
