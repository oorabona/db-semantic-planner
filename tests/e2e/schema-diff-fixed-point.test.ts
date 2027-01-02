/**
 * #797 — PostgreSQL catalog details emitted by dbsp must compare back without
 * drift. These tests require the e2e PostgreSQL service.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	type CompareSchemataOptions,
	comparePgDatabaseSchema as comparePhysicalDatabase,
	compareSchemata as comparePhysicalSchemata,
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL as generatePhysicalDDL,
	generateDownSQL as generatePhysicalDownSQL,
	generateMigrationSQL as generatePhysicalMigrationSQL,
	migratePg,
	type PgPhysicalModel,
	ReferencedKeyRemovalError,
} from '@dbsp/adapter-pgsql';
import {
	comparePgDatabaseSchema,
	compareSchemata,
	generateDownSQL,
	generateMigrationSQL,
	migratePgInternal,
} from '@dbsp/adapter-pgsql/internal';
import {
	any,
	type ColumnDef,
	createOrm,
	getSchemaFromDb,
	ModelIRImpl,
	ref,
	schema,
} from '@dbsp/core';
import type {
	ColumnIR,
	DbCasing,
	EnumIR,
	ModelIR,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import { Client, Pool, types } from 'pg';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from 'vitest';

import { readPgIndexInventory } from '../../packages/adapter-pgsql/src/introspection.js';
import {
	connect,
	disconnect,
} from '../../packages/gui/sidecar/connection-manager.js';
import { parsePostgresUrl } from '../../packages/gui/sidecar/profile-resolver.js';
import { handleSchemaApply } from '../../packages/gui/sidecar/schema-apply-handler.js';
import {
	handleSchemaDiff,
	type SchemaDiffParams,
} from '../../packages/gui/sidecar/schema-diff-handler.js';
import { executeCli } from './testkit/cli.js';
import {
	closeTestDb,
	createPgsqlAdapterForSchema,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'schema_diff_fixed_point_797';

function column(
	name: string,
	type: ColumnIR['type'],
	overrides: Partial<ColumnIR> = {},
): ColumnIR {
	return { name, type, nullable: false, ...overrides };
}

function model(
	tables: readonly TableIR[],
	enums?: readonly EnumIR[],
	sequences?: readonly SequenceIR[],
): ModelIR {
	return new ModelIRImpl(
		new Map(tables.map((table) => [table.name, table])),
		new Map(),
		enums
			? new Map(enums.map((enumDef) => [enumDef.name, enumDef]))
			: undefined,
		undefined,
		sequences
			? new Map(sequences.map((sequence) => [sequence.name, sequence]))
			: undefined,
	);
}

function table(
	name: string,
	columns: readonly ColumnIR[],
	overrides: Partial<TableIR> = {},
): TableIR {
	return { name, columns, foreignKeys: [], indexes: [], ...overrides };
}

function fkCoverageModel(prefix: string): ModelIR {
	const projects = `${prefix}_projects`;
	return model([
		table(projects, [column('id', 'integer')], { primaryKey: 'id' }),
		table(`${prefix}_project_state`, [column('project_id', 'integer')], {
			primaryKey: 'project_id',
			foreignKeys: [
				{
					columns: ['project_id'],
					references: { table: projects, columns: ['id'] },
				},
			],
		}),
		table(
			`${prefix}_files`,
			[
				column('id', 'integer'),
				column('project_id', 'integer'),
				column('path', 'string'),
			],
			{
				primaryKey: 'id',
				foreignKeys: [
					{
						columns: ['project_id'],
						references: { table: projects, columns: ['id'] },
					},
				],
				indexes: [
					{
						name: `${prefix}_files_project_id_path_index`,
						columns: ['project_id', 'path'],
					},
				],
			},
		),
	]);
}

/** The statement without the advice comment that precedes a DROP. */
const executableSql = (statement: string): string =>
	statement.replace(/^-- Before dropping [^\n]*\n/u, '');

describe('#797 schema-diff fixed points (real PG)', () => {
	let adapter: Awaited<ReturnType<typeof createPgsqlAdapterForSchema>>;

	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		adapter = await createPgsqlAdapterForSchema(SCHEMA);
	});

	beforeEach(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
	});

	afterAll(async () => {
		try {
			await dropSchema(SCHEMA);
		} finally {
			await closeTestDb();
		}
	});

	async function apply(
		modelToApply: ModelIR,
		dbCasing?: DbCasing,
	): Promise<void> {
		const current = await adapter.introspect({ schema: SCHEMA });
		const statements = generateMigrationSQL(
			compareSchemata(modelToApply, current, {
				...(dbCasing === undefined ? {} : { dbCasing }),
			}),
			{ includeDestructive: false, schemaName: SCHEMA },
		) as readonly string[];
		const pool = await getTestPool();
		for (const statement of statements) await pool.query(statement);
	}

	async function changes(modelToCompare: ModelIR, dbCasing?: DbCasing) {
		return comparePgDatabaseSchema(adapter, modelToCompare, {
			schema: SCHEMA,
			...(dbCasing === undefined ? {} : { dbCasing }),
			ignoreUnmanagedExtensions: true,
		});
	}

	describe('P01 automatic foreign-key index identity', () => {
		const parents = table('parents', [column('id', 'integer')], {
			primaryKey: 'id',
		});
		const children = table(
			'children',
			[column('id', 'integer'), column('parent_id', 'integer')],
			{ primaryKey: 'id' },
		);
		const fk = {
			columns: ['parent_id'],
			references: { table: 'parents', columns: ['id'] },
		};
		const childrenWithFk = { ...children, foreignKeys: [fk] };
		const desired = (source: TableIR, fkAutoIndex = true) =>
			createPgPhysicalModel({
				mode: 'logical',
				schema: SCHEMA,
				model: model([parents, source]),
				fkAutoIndex,
			});
		const lookupName = 'idx_children_parent_id';
		const qualified = (name: string) => `"${SCHEMA}"."${name}"`;
		const comparePhysical = (input: PgPhysicalModel) =>
			comparePhysicalDatabase(adapter, input, {
				ignoreUnmanagedExtensions: true,
			});

		async function execute(statements: readonly string[]) {
			const pool = await getTestPool();
			for (const statement of statements) await pool.query(statement);
		}

		async function foreignKeyOid(): Promise<string | null> {
			const pool = await getTestPool();
			const { rows } = await pool.query<{ oid: string }>(
				`SELECT oid::text FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
				[qualified('children')],
			);
			return rows[0]?.oid ?? null;
		}

		async function withGuiDiff(
			declaration: ModelIR,
			check: (params: SchemaDiffParams) => Promise<void>,
		): Promise<void> {
			const schemaPath = await mkdtemp(
				join(process.cwd(), '.dbsp-fk-retirement-'),
			);
			let connectionId: string | undefined;
			try {
				await writeFile(
					join(schemaPath, 'dbsp.schema.js'),
					`import { ModelIRImpl, schema } from '@dbsp/core';
export default { ...schema({}), model: new ModelIRImpl(
	new Map(${JSON.stringify([...declaration.tables])}), new Map(),
	undefined, undefined, new Map(${JSON.stringify([...(declaration.sequences ?? [])])}),
) };`,
				);
				const parsed = parsePostgresUrl(process.env.DATABASE_URL!);
				const connection = await connect({
					host: parsed.host,
					port: parsed.port,
					database: parsed.database,
					user: parsed.user,
					password: parsed.password,
					schema: SCHEMA,
				});
				connectionId = connection.connectionId;
				await check({ connectionId, schemaPath });
			} finally {
				if (connectionId !== undefined) await disconnect(connectionId);
				await rm(schemaPath, { recursive: true, force: true });
			}
		}

		const note = column('note', 'text', { nullable: true });
		const withoutFk = { ...children, columns: [...children.columns, note] };
		const receiver = table(
			'receiver',
			[column('id', 'integer'), column('code', 'integer')],
			{
				primaryKey: 'id',
			},
		);

		it('preserves the lookup of a foreign key retained by GUI Schema Apply (#1440)', async () => {
			const target = qualified('children');
			const manualLookup = 'children_manual_lookup';
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk)),
				`CREATE INDEX "${manualLookup}" ON ${target} ("parent_id");`,
			]);
			const priorFk = await foreignKeyOid();
			const priorLookup = await indexOid(lookupName);
			expect(priorFk).not.toBeNull();
			expect(priorLookup).not.toBeNull();
			expect(await indexOid(manualLookup)).not.toBeNull();
			await withGuiDiff(model([parents, withoutFk]), async (params) => {
				const preview = await handleSchemaDiff(params);
				expect(preview.upSQL).toEqual([
					`DROP INDEX IF EXISTS ${qualified(manualLookup)};`,
					`ALTER TABLE ${target} ADD COLUMN "note" TEXT;`,
				]);
				expect(preview.downSQL).toEqual([
					`ALTER TABLE ${target} DROP COLUMN "note";`,
					`CREATE INDEX "${manualLookup}" ON ${target} ("parent_id");`,
				]);
				await expect(
					handleSchemaApply({
						connectionId: params.connectionId,
						statements: preview.upSQL,
					}),
				).resolves.toEqual({ applied: 2, success: true });
				expect(await foreignKeyOid()).toBe(priorFk);
				expect(await indexOid(lookupName)).toBe(priorLookup);
				expect(await indexOid(manualLookup)).toBeNull();
				const repeated = await handleSchemaDiff(params);
				expect(repeated.upSQL).toEqual([]);
				expect(repeated.downSQL).toEqual([]);

				const diff = await comparePhysical(desired(withoutFk));
				const full = generatePhysicalMigrationSQL(diff);
				expect(full).toEqual([
					`ALTER TABLE ${target} DROP CONSTRAINT IF EXISTS "fk_children_parent_id";`,
					`DROP INDEX IF EXISTS ${qualified(lookupName)};`,
				]);
				await execute(full);
				expect(await foreignKeyOid()).toBeNull();
				expect(await indexOid(lookupName)).toBeNull();
			});
		});

		const uniqueOwner = table('idx_children', [column('parent_id', 'integer')]);
		const constraintColumn = 'parent_id_key';
		const constraintLookup = 'idx_children_parent_id_key';
		const fkSource = table('source', [column('code', 'integer')]);
		it.each([
			{
				claim: 'an index',
				before: [receiver],
				after: [
					{ ...receiver, indexes: [{ name: lookupName, columns: ['code'] }] },
				],
			},
			{
				claim: 'a table',
				before: [],
				after: [table(lookupName, [column('id', 'integer')])],
			},
			{
				claim: 'a sequence',
				before: [],
				after: [],
				sequences: [{ name: lookupName }],
			},
			{
				claim: 'a UNIQUE constraint',
				before: [uniqueOwner],
				after: [
					{
						...uniqueOwner,
						columns: [column('parent_id', 'integer', { unique: true })],
					},
				],
				columnName: constraintColumn,
				address: constraintLookup,
			},
			{
				claim: 'a declared UNIQUE constraint over several columns',
				before: [receiver],
				after: [
					{
						...receiver,
						uniqueConstraints: [{ name: lookupName, columns: ['id', 'code'] }],
					},
				],
			},
			{
				claim: 'the unique index needed by an added foreign key',
				before: [receiver, fkSource],
				after: [
					{
						...receiver,
						indexes: [{ name: lookupName, columns: ['code'], unique: true }],
					},
					{
						...fkSource,
						foreignKeys: [
							{
								columns: ['code'],
								references: { table: receiver.name, columns: ['code'] },
							},
						],
					},
				],
			},
		])(
			'refuses before applying $claim that reuses the retained lookup address (#1440)',
			async (fixture) => {
				const child =
					fixture.columnName === undefined
						? childrenWithFk
						: {
								...childrenWithFk,
								columns: [
									children.columns[0]!,
									column(fixture.columnName, 'integer'),
								],
								foreignKeys: [{ ...fk, columns: [fixture.columnName] }],
							};
				const address = fixture.address ?? lookupName;
				const physical = (input: ModelIR) =>
					createPgPhysicalModel({
						mode: 'logical',
						schema: SCHEMA,
						model: input,
					});
				await execute(
					generatePhysicalDDL(
						physical(model([parents, child, ...fixture.before])),
					),
				);
				const priorFk = await foreignKeyOid();
				const priorLookup = await indexOid(address);
				expect(priorFk).not.toBeNull();
				expect(priorLookup).not.toBeNull();
				const requested = model(
					[
						parents,
						{ ...child, foreignKeys: [], columns: [...child.columns, note] },
						...fixture.after,
					],
					undefined,
					fixture.sequences,
				);
				const refusal = `Cannot reuse relation name ${address} in a non-destructive migration while a retained foreign-key lookup holds it. Submit the foreign-key retirement and name reuse separately.`;
				await withGuiDiff(requested, async (params) => {
					await expect(handleSchemaDiff(params)).rejects.toThrow(refusal);
				});
				const diff = await comparePhysical(physical(requested));
				expect(() =>
					generatePhysicalDownSQL(diff, { includeDestructive: false }),
				).toThrow(refusal);
				expect(await foreignKeyOid()).toBe(priorFk);
				expect(await indexOid(address)).toBe(priorLookup);
				expect(
					(await adapter.introspect({ schema: SCHEMA }))
						.getTable('children')
						?.columns.some((item) => item.name === note.name),
				).toBe(false);

				await execute(generatePhysicalMigrationSQL(diff));
				expect(await foreignKeyOid()).toBeNull();
				expect(await indexOid(address)).not.toBe(priorLookup);
				expect((await comparePhysical(physical(requested))).changes).toEqual(
					[],
				);
			},
		);

		it('keeps registered authorship when the model retires its last foreign key (#1440)', async () => {
			const declared = {
				...childrenWithFk,
				indexes: [{ name: lookupName, columns: ['parent_id'] }],
			};
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model([parents, declared]), {
					schema: SCHEMA,
					initialize: 'pristine',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			const original = await foreignKeyOid();
			expect(original).not.toBeNull();
			expect(await indexOid(lookupName)).not.toBeNull();
			const requested = model([
				parents,
				{ ...withoutFk, columns: children.columns },
			]);
			await withGuiDiff(requested, async (params) => {
				const preview = await handleSchemaDiff(params);
				expect(preview.upSQL).toContain(
					`DROP INDEX IF EXISTS ${qualified(lookupName)};`,
				);
				await expect(
					handleSchemaApply({
						connectionId: params.connectionId,
						statements: preview.upSQL,
					}),
				).resolves.toEqual({ applied: 1, success: true });
			});
			expect(await foreignKeyOid()).toBe(original);
			expect(await indexOid(lookupName)).toBeNull();
		});

		async function indexOid(name: string): Promise<string | null> {
			const pool = await getTestPool();
			const { rows } = await pool.query<{ oid: string | null }>(
				'SELECT pg_catalog.to_regclass($1)::oid::text AS oid',
				[qualified(name)],
			);
			return rows[0]!.oid;
		}

		it('keeps the automatic lookup when comparing equivalent physical snapshots', () => {
			const physical = desired(childrenWithFk);
			const rehydrated = createPgPhysicalModel({
				mode: 'physical',
				schema: SCHEMA,
				model: model([...physical.model.tables.values()]),
			});
			expect(comparePhysicalSchemata(physical, physical).changes).toEqual([]);
			expect(comparePhysicalSchemata(physical, rehydrated).changes).toEqual([]);
		});

		it('uses an observed lookup for only one equivalent declaration (#1718)', async () => {
			await execute(generatePhysicalDDL(desired(childrenWithFk)));
			const design = desired({
				...childrenWithFk,
				indexes: [
					{ name: 'first_alias', columns: ['parent_id'] },
					{ name: 'second_alias', columns: ['parent_id'] },
				],
			});
			const diff = await comparePhysical(design);
			expect(
				diff.matches?.indexes.map(({ declared, live }) => [
					declared.name,
					live.name,
				]),
			).toEqual([['first_alias', lookupName]]);
			expect(diff.matches?.indexes.map(({ live }) => live)).toEqual([
				{
					name: lookupName,
					columns: ['parent_id'],
					valid: true,
					ready: true,
				},
			]);
			const statements = generatePhysicalMigrationSQL(diff);
			expect(statements).toEqual([
				`CREATE INDEX "second_alias" ON ${qualified('children')} ("parent_id");`,
			]);

			// A physical snapshot reconstructed from tables has no schema namespace inventory.
			const observed = await adapter.introspect({ schema: SCHEMA });
			const snapshot = createPgPhysicalModel({
				mode: 'physical',
				schema: SCHEMA,
				model: model([...observed.tables.values()]),
			});
			const snapshotDiff = comparePhysicalSchemata(design, snapshot);
			expect(snapshotDiff.matches?.indexes).toEqual([]);
			expect(generatePhysicalMigrationSQL(snapshotDiff)).toEqual([
				`CREATE INDEX "first_alias" ON ${qualified('children')} ("parent_id");`,
				`CREATE INDEX "second_alias" ON ${qualified('children')} ("parent_id");`,
			]);
			const { schema, names, indexes, partitionLookupKeys } =
				await readPgIndexInventory(await getTestPool(), SCHEMA);
			expect(indexes.get(lookupName)?.automatic).toBe(true);
			const incompleteDiff = comparePhysicalSchemata(design, snapshot, {
				observedIndexInventory: { schema, names, indexes, partitionLookupKeys },
			});
			expect(incompleteDiff.matches?.indexes).toEqual([]);
			expect(generatePhysicalMigrationSQL(incompleteDiff)).toEqual([
				`CREATE INDEX "first_alias" ON ${qualified('children')} ("parent_id");`,
				`CREATE INDEX "second_alias" ON ${qualified('children')} ("parent_id");`,
			]);

			// A later exact declaration owns its occurrence before any alias can match.
			const exactDiff = await comparePhysical(
				desired({
					...childrenWithFk,
					indexes: [
						{ name: 'first_alias', columns: ['parent_id'] },
						{ name: lookupName, columns: ['parent_id'] },
					],
				}),
			);
			expect(
				exactDiff.matches?.indexes.map(({ declared, live }) => [
					declared.name,
					live.name,
				]),
			).toEqual([[lookupName, lookupName]]);
			expect(generatePhysicalMigrationSQL(exactDiff)).toEqual([
				`CREATE INDEX "first_alias" ON ${qualified('children')} ("parent_id");`,
			]);

			const historicalOid = await indexOid(lookupName);
			expect(historicalOid).not.toBeNull();
			await execute(statements);
			const fixedPoint = await comparePhysical(design);
			expect(fixedPoint.changes).toEqual([]);
			expect(
				fixedPoint.matches?.indexes.map(({ declared, live }) => [
					declared.name,
					live.name,
				]),
			).toEqual([
				['first_alias', lookupName],
				['second_alias', 'second_alias'],
			]);
			expect(await indexOid(lookupName)).toBe(historicalOid);
		});

		it('prefers an ordinary equivalent index over a retained lookup (#1718)', async () => {
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk)),
				`CREATE INDEX ordinary_lookup ON ${qualified('children')} (parent_id);`,
			]);
			const diff = await comparePhysical(
				desired({
					...childrenWithFk,
					indexes: [
						{ name: 'new_alias', columns: ['parent_id'] },
						{ name: 'second_alias', columns: ['parent_id'] },
					],
				}),
			);
			expect(diff.changes).toEqual([]);
			expect(
				diff.matches?.indexes.map(({ declared, live }) => [
					declared.name,
					live.name,
				]),
			).toEqual([
				['new_alias', 'ordinary_lookup'],
				['second_alias', lookupName],
			]);
		});

		it('uses a retained lookup only for the free address with an equivalent key (#1718)', async () => {
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk)),
				`CREATE INDEX occupied_alias ON ${qualified('children')} (id);`,
				`CREATE VIEW ${qualified('occupied_view')} AS SELECT 1 AS id;`,
			]);
			const diff = await comparePhysical(
				desired({
					...childrenWithFk,
					indexes: [
						{ name: 'occupied_alias', columns: ['parent_id'] },
						{ name: 'occupied_view', columns: ['parent_id'] },
						{ name: 'unique_alias', columns: ['parent_id'], unique: true },
						{ name: 'free_alias', columns: ['parent_id'] },
					],
				}),
			);
			expect(
				diff.matches?.indexes.map(({ declared, live }) => [
					declared.name,
					live.name,
				]),
			).toEqual([['free_alias', lookupName]]);
			expect(
				diff.changes.filter(
					({ kind }) => kind === 'create_index' || kind === 'drop_index',
				),
			).toEqual([
				expect.objectContaining({
					kind: 'create_index',
					destructive: false,
					meta: expect.objectContaining({
						index: expect.objectContaining({
							name: 'occupied_alias',
							columns: ['parent_id'],
						}),
					}),
				}),
				expect.objectContaining({
					kind: 'create_index',
					meta: expect.objectContaining({
						index: expect.objectContaining({ name: 'occupied_view' }),
					}),
				}),
				expect.objectContaining({
					kind: 'create_index',
					meta: expect.objectContaining({
						index: expect.objectContaining({ name: 'unique_alias' }),
					}),
				}),
				expect.objectContaining({
					kind: 'drop_index',
					destructive: false,
					meta: expect.objectContaining({
						index: expect.objectContaining({
							name: 'occupied_alias',
							columns: ['id'],
						}),
					}),
				}),
			]);
		});

		it('keeps an alias creation when another table holds its name (#1718)', async () => {
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk)),
				`CREATE INDEX first_alias ON ${qualified('parents')} (id);`,
			]);
			const diff = await comparePhysical(
				desired({
					...childrenWithFk,
					indexes: [{ name: 'first_alias', columns: ['parent_id'] }],
				}),
			);
			expect(diff.matches?.indexes).toEqual([]);
			expect(
				generatePhysicalMigrationSQL(diff, { includeDestructive: false }),
			).toEqual([
				`DROP INDEX IF EXISTS ${qualified('first_alias')};`,
				`CREATE INDEX "first_alias" ON ${qualified('children')} ("parent_id");`,
			]);
		});

		it.each([
			{
				index: { name: 'hash_alias', columns: ['parent_id'], method: 'hash' },
				statement: `CREATE INDEX "hash_alias" ON ${qualified('children')} USING hash ("parent_id");`,
			},
			{
				index: {
					name: 'storage_alias',
					columns: ['parent_id'],
					with: { fillfactor: '70' },
				},
				statement: `CREATE INDEX "storage_alias" ON ${qualified('children')} ("parent_id") WITH (fillfactor = 70);`,
			},
			{
				index: {
					name: 'partial_alias',
					columns: ['parent_id'],
					where: 'id > 0',
				},
				statement: `CREATE INDEX "partial_alias" ON ${qualified('children')} ("parent_id") WHERE (id > 0);`,
			},
		])(
			'builds the different definition at $index.name (#1718)',
			async ({ index, statement }) => {
				await execute(generatePhysicalDDL(desired(childrenWithFk)));
				const historicalOid = await indexOid(lookupName);
				expect(historicalOid).not.toBeNull();
				const design = desired({ ...childrenWithFk, indexes: [index] });
				const statements = generatePhysicalMigrationSQL(
					await comparePhysical(design),
				);
				expect(statements).toEqual([statement]);
				await execute(statements);
				expect(await indexOid(index.name)).not.toBeNull();
				expect(await indexOid(lookupName)).toBe(historicalOid);
				expect((await comparePhysical(design)).changes).toEqual([]);
			},
		);

		it.each(['dropping', 'creating'] as const)(
			'creates independent leaf coverage when %s the parent index (#1718)',
			async (operation) => {
				const leaf = 'children_low';
				const attached = 'idx_children_low_parent_id';
				const dropping = operation === 'dropping';
				const createParent = `CREATE INDEX "root_lookup" ON ${qualified('children')} ("parent_id");`;
				await execute([
					`CREATE TABLE ${qualified('parents')} (id integer PRIMARY KEY);`,
					`CREATE TABLE ${qualified('children')} (id integer NOT NULL, parent_id integer NOT NULL) PARTITION BY RANGE (id);`,
					`CREATE TABLE ${qualified(leaf)} PARTITION OF ${qualified('children')} FOR VALUES FROM (0) TO (100);`,
					`ALTER TABLE ${qualified(leaf)} ADD CONSTRAINT fk_children_low_parent_id FOREIGN KEY (parent_id) REFERENCES ${qualified('parents')}(id);`,
					...(dropping
						? [
								createParent,
								`ALTER INDEX ${qualified('children_low_parent_id_idx')} RENAME TO ${attached};`,
							]
						: [`CREATE INDEX ${attached} ON ${qualified(leaf)} (parent_id);`]),
					`INSERT INTO ${qualified('parents')} VALUES (1);`,
					`INSERT INTO ${qualified(leaf)} VALUES (2,1);`,
				]);
				const pool = await getTestPool();
				const existing = await indexOid(attached);
				expect(existing).not.toBeNull();
				await expect(
					pool.query(
						'SELECT p.relname AS parent FROM pg_inherits h JOIN pg_class p ON p.oid = h.inhparent WHERE h.inhrelid = $1::oid',
						[existing],
					),
				).resolves.toMatchObject({
					rows: dropping ? [{ parent: 'root_lookup' }] : [],
				});
				const live = await adapter.introspect({ schema: SCHEMA });
				const requested = model([
					live.getTable('parents')!,
					{
						...live.getTable('children')!,
						indexes: dropping
							? []
							: [{ name: 'root_lookup', columns: ['parent_id'] }],
					},
					{
						...live.getTable(leaf)!,
						indexes: [{ name: 'by_parent', columns: ['parent_id'] }],
					},
				]);
				const physical = await comparePhysical(
					createPgPhysicalModel({
						mode: 'logical',
						schema: SCHEMA,
						model: requested,
					}),
				);
				const modelDiff = await changes(requested);
				const createLeaf = `CREATE INDEX "by_parent" ON ${qualified(leaf)} ("parent_id");`;
				const expected = dropping
					? [`DROP INDEX IF EXISTS ${qualified('root_lookup')};`, createLeaf]
					: [createLeaf, createParent];
				const leafIndexes = [
					{
						name: 'by_parent',
						definition: `CREATE INDEX by_parent ON ${SCHEMA}.${leaf} USING btree (parent_id)`,
						parent: null,
					},
					...(dropping
						? []
						: [
								{
									name: attached,
									definition: `CREATE INDEX ${attached} ON ${SCHEMA}.${leaf} USING btree (parent_id)`,
									parent: 'root_lookup',
								},
							]),
				];
				const client = await pool.connect();
				try {
					for (const includeDestructive of [false, true]) {
						const statements = [
							generatePhysicalMigrationSQL(physical, { includeDestructive }),
							generateMigrationSQL(modelDiff, {
								includeDestructive,
								schemaName: SCHEMA,
							}),
						];
						for (const batch of statements) {
							await client.query('BEGIN');
							try {
								for (const statement of batch) await client.query(statement);
								await expect(
									client.query(
										`SELECT c.relname AS name, pg_get_indexdef(c.oid) AS definition, p.relname AS parent
								FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
								LEFT JOIN pg_inherits h ON h.inhrelid = c.oid
								LEFT JOIN pg_class p ON p.oid = h.inhparent
								WHERE i.indrelid = $1::regclass ORDER BY c.relname`,
										[qualified(leaf)],
									),
								).resolves.toMatchObject({ rows: leafIndexes });
								await expect(
									client.query(`SELECT * FROM ${qualified(leaf)}`),
								).resolves.toMatchObject({ rows: [{ id: 2, parent_id: 1 }] });
								expect(batch).toEqual(expected);
							} finally {
								await client.query('ROLLBACK');
							}
						}
					}
				} finally {
					client.release();
				}
				expect(await indexOid(attached)).toBe(existing);
			},
		);

		it('keeps a declared alias creation on a partitioned root (#1718)', async () => {
			await execute([
				`CREATE TABLE ${qualified('parents')} (id integer PRIMARY KEY);`,
				`CREATE TABLE ${qualified('children')} (id integer NOT NULL, parent_id integer NOT NULL REFERENCES ${qualified('parents')}(id)) PARTITION BY RANGE (id);`,
				`CREATE TABLE ${qualified('children_low')} PARTITION OF ${qualified('children')} FOR VALUES FROM (0) TO (100);`,
				`CREATE INDEX ${lookupName} ON ${qualified('children')} (parent_id);`,
			]);
			const live = await adapter.introspect({ schema: SCHEMA });
			const requested = model([
				live.getTable('parents')!,
				{
					...live.getTable('children')!,
					indexes: [{ name: 'by_parent', columns: ['parent_id'] }],
				},
				live.getTable('children_low')!,
			]);
			const diff = await comparePhysical(
				createPgPhysicalModel({
					mode: 'logical',
					schema: SCHEMA,
					model: requested,
				}),
			);
			const historical = await indexOid(lookupName);
			expect(historical).not.toBeNull();
			const statements = generatePhysicalMigrationSQL(diff, {
				includeDestructive: false,
			});
			expect(statements).toEqual([
				`CREATE INDEX "by_parent" ON ${qualified('children')} ("parent_id");`,
			]);
			await execute(statements);
			expect(await indexOid('by_parent')).not.toBeNull();
			expect(await indexOid(lookupName)).toBe(historical);
		});

		it('keeps PostgreSQL observations of a missing lookup free of index requirements', async () => {
			await execute(generatePhysicalDDL(desired(childrenWithFk, false)));
			const observed = await adapter.introspect({ schema: SCHEMA });
			const snapshot = createPgPhysicalModel({
				mode: 'physical',
				schema: SCHEMA,
				model: observed,
			});
			expect(snapshot.model.getTable('children')?.foreignKeys).toHaveLength(1);
			expect(await indexOid(lookupName)).toBeNull();
			expect(comparePhysicalSchemata(snapshot, snapshot).changes).toEqual([]);
			expect(
				generatePhysicalMigrationSQL(
					comparePhysicalSchemata(desired(childrenWithFk), snapshot, {
						ignoreUnmanagedExtensions: true,
					}),
				),
			).toEqual([
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} ("parent_id");`,
			]);
		});

		it('keeps a raw observation stable through partial index canonicalization', async () => {
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk, false)),
				`CREATE TABLE ${qualified('independent')} (id integer NOT NULL);`,
				`CREATE INDEX independent_partial ON ${qualified('independent')} (id) WHERE id > 0;`,
			]);
			const observed = await adapter.introspect({ schema: SCHEMA });
			expect(await indexOid(lookupName)).toBeNull();
			expect((await changes(observed)).changes).toEqual([]);

			const declaration = model([...observed.tables.values()]);
			expect(generateMigrationSQL(await changes(declaration))).toEqual([
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} ("parent_id");`,
			]);
		});

		it('keeps the canonical index OID for an unnamed raw declaration', async () => {
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk, false)),
				`CREATE INDEX "aaa_full" ON ${qualified('children')} ("parent_id");`,
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} ("parent_id");`,
			]);
			const canonical = await indexOid(lookupName);
			expect(canonical).not.toBeNull();
			expect(await indexOid('aaa_full')).not.toBeNull();

			const declaration = model([
				parents,
				{ ...childrenWithFk, indexes: [{ columns: ['parent_id'] }] },
			]);
			const up = generateMigrationSQL(await changes(declaration));
			expect(up.map(executableSql)).toEqual([
				`DROP INDEX IF EXISTS ${qualified('aaa_full')};`,
			]);
			await execute(up);
			expect(await indexOid(lookupName)).toBe(canonical);
			expect(await indexOid('aaa_full')).toBeNull();
			expect((await changes(declaration)).changes).toEqual([]);
		});

		it.each([
			{
				case: 'repeated index keys',
				columnName: 'parent_id',
				keys: ['parent_id', 'parent_id'],
				indexName: 'idx_children_parent_id_parent_id',
			},
			{
				case: 'a quoted column name',
				columnName: 'parent-id',
				keys: ['parent-id'],
				indexName: 'idx_children_parent-id',
			},
		])('matches an unnamed physical index with $case', async (fixture) => {
			const { columnName, keys, indexName } = fixture;
			const indexKeys = keys.map((key) => `"${key}"`).join(', ');
			await execute([
				`CREATE TABLE ${qualified('children')} ("${columnName}" integer NOT NULL);`,
				`CREATE INDEX "${indexName}" ON ${qualified('children')} (${indexKeys});`,
			]);
			const declaration = model([
				table('children', [column(columnName, 'integer')], {
					indexes: [{ columns: keys }],
				}),
			]);
			const observed = await adapter.introspect({ schema: SCHEMA });
			const physical = (input: ModelIR) =>
				createPgPhysicalModel({
					mode: 'physical',
					schema: SCHEMA,
					model: input,
				});
			expect(await indexOid(indexName)).not.toBeNull();
			expect(
				comparePhysicalSchemata(physical(declaration), physical(observed), {
					ignoreUnmanagedExtensions: true,
				}).changes,
			).toEqual([]);
			expect((await changes(declaration)).changes).toEqual([]);
		});

		const conflictingImplicitIndexModel = () =>
			model([
				table('customers', [column('id', 'integer')], { primaryKey: 'id' }),
				table('order_items', [column('customer_id', 'integer')], {
					indexes: [{ columns: ['customer_id'] }],
				}),
				table('order', [column('items_customer_id', 'integer')], {
					foreignKeys: [
						{
							columns: ['items_customer_id'],
							references: { table: 'customers', columns: ['id'] },
						},
					],
				}),
			]);

		it('reserves an unnamed declaration across tables in both physical model modes', async () => {
			const declaration = conflictingImplicitIndexModel();
			const empty = createPgPhysicalModel({
				mode: 'physical',
				schema: SCHEMA,
				model: model([]),
			});
			const expected = [
				`CREATE INDEX "idx_order_items_customer_id" ON ${qualified('order_items')} ("customer_id");`,
				`CREATE INDEX "idx_order_items_customer_id_fk" ON ${qualified('order')} ("items_customer_id");`,
			];
			for (const mode of ['logical', 'physical'] as const) {
				const design = createPgPhysicalModel({
					mode,
					schema: SCHEMA,
					model: declaration,
				});
				const up = generatePhysicalMigrationSQL(
					comparePhysicalSchemata(design, empty),
				);
				expect(
					up.filter((statement) => statement.startsWith('CREATE INDEX ')),
				).toEqual(expected);
				if (mode === 'physical') await execute(up);
			}
			expect(await indexOid('idx_order_items_customer_id')).not.toBeNull();
			expect(await indexOid('idx_order_items_customer_id_fk')).not.toBeNull();
		});

		it('keeps the existing index name and OID when its definition matches', async () => {
			const declaration = createPgPhysicalModel({
				mode: 'physical',
				schema: SCHEMA,
				model: conflictingImplicitIndexModel(),
			});
			const declaredName = 'idx_order_items_customer_id';
			const existingLookup = 'idx_order_items_customer_id_fk4';
			await execute([
				`CREATE TABLE ${qualified('customers')} (id integer PRIMARY KEY);`,
				`CREATE TABLE ${qualified('order_items')} (customer_id integer NOT NULL);`,
				`CREATE TABLE ${qualified('order')} (items_customer_id integer NOT NULL, CONSTRAINT fk_order_items_customer_id FOREIGN KEY (items_customer_id) REFERENCES ${qualified('customers')} (id));`,
				`CREATE INDEX "${declaredName}" ON ${qualified('order_items')} (customer_id);`,
				`CREATE INDEX "${existingLookup}" ON ${qualified('order')} (items_customer_id);`,
			]);
			const declaredOid = await indexOid(declaredName);
			const lookupOid = await indexOid(existingLookup);
			expect(declaredOid).not.toBeNull();
			expect(lookupOid).not.toBeNull();
			expect(
				declaration.automaticIndexes.map(({ index }) => index.name),
			).toEqual(['idx_order_items_customer_id_fk']);
			const diff = await comparePhysical(declaration);
			const up = generatePhysicalMigrationSQL(diff);
			expect(up).toEqual([]);
			await execute(up);
			expect(await indexOid(declaredName)).toBe(declaredOid);
			expect(await indexOid(existingLookup)).toBe(lookupOid);
		});

		it('reserves the authored index name when allocating a lookup against an empty database', async () => {
			const tableName = `project${'a'.repeat(52)}`;
			const columnName = 'customer_number';
			const declaredName = `idx_${tableName}_${columnName}_fk`;
			const expectedLookup = `idx_project${'a'.repeat(48)}_fk1`;
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: SCHEMA,
				model: model([
					table('customers', [column('id', 'integer')], { primaryKey: 'id' }),
					table(tableName, [column(columnName, 'integer')], {
						foreignKeys: [
							{
								columns: [columnName],
								references: { table: 'customers', columns: ['id'] },
							},
						],
						indexes: [
							{
								name: declaredName,
								columns: [columnName],
								where: 'customer_number > 0',
							},
						],
					}),
				]),
			});
			const statement = `CREATE INDEX "${expectedLookup}" ON ${qualified(tableName)} ("customer_number");`;
			expect(generatePhysicalDDL(physical)).toContain(statement);
			const compare = () => comparePhysical(physical);
			const migration = generatePhysicalMigrationSQL(await compare());
			expect(migration).toContain(statement);
			await execute(migration);
			expect(await indexOid(expectedLookup)).not.toBeNull();
			expect((await compare()).changes).toEqual([]);
		});

		it('reserves the backing sequence name in an ordinary raw migration', async () => {
			const sequenceOwner = table(
				'idx_parent',
				[column('id', 'integer', { autoIncrement: true })],
				{ primaryKey: 'id' },
			);
			const lookupOwner = table('parent', [column('id_seq', 'integer')], {
				foreignKeys: [
					{
						columns: ['id_seq'],
						references: { table: 'idx_parent', columns: ['id'] },
					},
				],
			});
			const diff = compareSchemata(
				model([sequenceOwner, lookupOwner]),
				model([]),
			);
			const up = generateMigrationSQL(diff, { schemaName: SCHEMA });
			expect(up).toContain(
				`CREATE INDEX "idx_parent_id_seq_fk" ON ${qualified('parent')} ("id_seq");`,
			);
			await execute(up);
			const pool = await getTestPool();
			await expect(
				pool.query('SELECT pg_get_serial_sequence($1, $2) AS sequence', [
					qualified('idx_parent'),
					'id',
				]),
			).resolves.toMatchObject({
				rows: [{ sequence: `${SCHEMA}.idx_parent_id_seq` }],
			});
			expect(await indexOid('idx_parent_id_seq_fk')).not.toBeNull();
		});

		it('reserves an implicit UNIQUE address supplied only by the previous pure snapshot', async () => {
			const occupied = table('idx_children', [
				column('parent_id', 'integer', { unique: true }),
			]);
			await execute([
				`CREATE TABLE ${qualified('idx_children')} (parent_id integer NOT NULL UNIQUE);`,
			]);
			const child = table('children', [column('parent_id_key', 'integer')], {
				foreignKeys: [
					{
						columns: ['parent_id_key'],
						references: { table: 'parents', columns: ['id'] },
					},
				],
			});
			const before = model([occupied]);
			const after = {
				...model([parents, child]),
				externalTables: new Set(['idx_children']),
			};
			const up = generateMigrationSQL(compareSchemata(after, before), {
				schemaName: SCHEMA,
			});
			expect(up).toContain(
				`CREATE INDEX "idx_children_parent_id_key_fk" ON ${qualified('children')} ("parent_id_key");`,
			);
			await execute(up);
			expect(await indexOid('idx_children_parent_id_key')).not.toBeNull();
			expect(await indexOid('idx_children_parent_id_key_fk')).not.toBeNull();
		});

		it('A1 drops only the surplus declared-shaped index and keeps the automatic OID (#1382)', async () => {
			const physical = desired(childrenWithFk);
			await execute(generatePhysicalDDL(physical));
			const original = await indexOid(lookupName);
			expect(original).not.toBeNull();
			await execute([
				`CREATE INDEX "aaa_full" ON ${qualified('children')} ("parent_id");`,
			]);
			const pool = await getTestPool();
			const definition = () =>
				pool.query(
					`SELECT c.oid::text AS oid, i.indrelid::text AS "tableOid",
				        pg_get_indexdef(c.oid) AS definition, t.spcname AS tablespace
				 FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
				 JOIN pg_database d ON d.datname = current_database()
				 JOIN pg_tablespace t ON t.oid = COALESCE(NULLIF(c.reltablespace, 0), d.dattablespace)
				 WHERE c.oid = $1::regclass`,
					[qualified('aaa_full')],
				);
			const expected = [
				{
					definition: `CREATE INDEX aaa_full ON ${SCHEMA}.children USING btree (parent_id)`,
					tablespace: 'pg_default',
				},
			];
			await expect(definition()).resolves.toMatchObject({ rows: expected });
			const observation = (await definition()).rows[0]!;
			const withTwin = desired({
				...childrenWithFk,
				indexes: [{ name: 'aaa_full', columns: ['parent_id'] }],
			});
			const withoutDrift = await comparePhysical(withTwin);
			expect(withoutDrift.changes).toEqual([]);
			expect(withoutDrift.matches?.indexes).toEqual([
				{
					table: 'children',
					declared: expect.objectContaining({ name: 'aaa_full' }),
					live: expect.objectContaining({ name: 'aaa_full' }),
				},
			]);
			const diff = await comparePhysical(physical);
			expect(diff.changes).toEqual([
				expect.objectContaining({
					kind: 'drop_index',
					table: 'children',
					destructive: true,
				}),
			]);
			expect(
				generatePhysicalMigrationSQL(diff, { includeDestructive: false }),
			).toEqual([]);
			const up = generatePhysicalMigrationSQL(diff);
			expect(up).toEqual([
				`-- Before dropping ${qualified('aaa_full')}, verify the reviewed index observation ${JSON.stringify(observation)} and that its dependencies still permit removal.\nDROP INDEX IF EXISTS ${qualified('aaa_full')};`,
			]);
			await execute(up);
			expect(await indexOid('aaa_full')).toBeNull();
			expect(await indexOid(lookupName)).toBe(original);
			expect((await comparePhysical(physical)).changes).toEqual([]);
			await execute(generatePhysicalDownSQL(diff));
			expect(await indexOid('aaa_full')).not.toBeNull();
			expect(await indexOid(lookupName)).toBe(original);
			await expect(definition()).resolves.toMatchObject({ rows: expected });
		});

		it('A4 builds and reverses the lookup for an FK added to an existing table (#1238)', async () => {
			await execute(generatePhysicalDDL(desired(children)));
			const physical = desired(childrenWithFk);
			const diff = await comparePhysical(physical);
			const up = generatePhysicalMigrationSQL(diff);
			expect(up).toEqual([
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} ("parent_id");`,
				`ALTER TABLE ${qualified('children')} ADD CONSTRAINT "fk_children_parent_id" FOREIGN KEY ("parent_id") REFERENCES ${qualified('parents')} ("id");`,
			]);
			await execute(up);
			expect(await indexOid(lookupName)).not.toBeNull();
			expect((await comparePhysical(physical)).changes).toEqual([]);
			const down = generatePhysicalDownSQL(diff);
			expect(down).toContain(`DROP INDEX IF EXISTS ${qualified(lookupName)};`);
			expect(
				generatePhysicalDownSQL(diff, { includeDestructive: false }),
			).not.toContain(`DROP INDEX IF EXISTS ${qualified(lookupName)};`);
			await execute(down);
			expect(await indexOid(lookupName)).toBeNull();
			expect((await comparePhysical(desired(children))).changes).toEqual([]);
		});

		it('A2 removes an undeclared explicit lookup with automatic indexes disabled (#1382)', async () => {
			const partial = {
				name: 'children_partial',
				columns: ['parent_id'],
				where: 'parent_id > 0',
			};
			await execute(
				generatePhysicalDDL(
					desired(
						{
							...childrenWithFk,
							indexes: [partial, { name: 'by_parent', columns: ['parent_id'] }],
						},
						false,
					),
				),
			);
			const physical = desired(
				{ ...childrenWithFk, indexes: [partial] },
				false,
			);
			const partialOid = await indexOid('children_partial');
			expect(partialOid).not.toBeNull();
			const diff = await comparePhysical(physical);
			const up = generatePhysicalMigrationSQL(diff);
			expect(up.map(executableSql)).toEqual([
				`DROP INDEX IF EXISTS ${qualified('by_parent')};`,
			]);
			await execute(up);
			expect(await indexOid('by_parent')).toBeNull();
			expect(await indexOid('children_partial')).toBe(partialOid);
			expect((await comparePhysical(physical)).changes).toEqual([]);
		});

		it('A3 keeps a recognized index beside a newly declared covering index (#1382)', async () => {
			const partial = {
				name: 'children_partial',
				columns: ['parent_id'],
				where: 'parent_id > 0',
			};
			await execute(
				generatePhysicalDDL(desired({ ...childrenWithFk, indexes: [partial] })),
			);
			const oid = await indexOid(lookupName);
			expect(oid).not.toBeNull();
			const physical = desired({
				...childrenWithFk,
				indexes: [
					partial,
					{
						name: 'children_covering',
						columns: ['parent_id'],
						include: ['id'],
					},
				],
			});
			const diff = await comparePhysical(physical);
			const up = generatePhysicalMigrationSQL(diff);
			expect(up).toEqual([
				`CREATE INDEX "children_covering" ON ${qualified('children')} ("parent_id") INCLUDE ("id");`,
			]);
			await execute(up);
			expect(await indexOid(lookupName)).toBe(oid);
			expect(await indexOid('children_covering')).not.toBeNull();
			expect((await comparePhysical(physical)).changes).toEqual([]);
		});

		it('A5 keeps the legacy suffix OID when another table claims its stem (#1381)', async () => {
			const customer = table('customers', [column('id', 'integer')], {
				primaryKey: 'id',
			});
			const orderItems = table(
				'order_items',
				[column('id', 'integer'), column('customer_id', 'integer')],
				{
					primaryKey: 'id',
					foreignKeys: [
						{
							columns: ['customer_id'],
							references: { table: 'customers', columns: ['id'] },
						},
					],
				},
			);
			const physical = (...tables: TableIR[]) =>
				createPgPhysicalModel({
					mode: 'logical',
					schema: SCHEMA,
					model: model(tables),
				});
			await execute(
				generatePhysicalDDL(
					physical(customer, {
						...orderItems,
						indexes: [
							{
								name: 'idx_order_items_customer_id',
								columns: ['customer_id'],
								where: 'customer_id > 0',
							},
						],
					}),
				),
			);
			const original = await indexOid('idx_order_items_customer_id_fk');
			expect(original).not.toBeNull();
			const next = physical(
				customer,
				orderItems,
				table(
					'order',
					[column('id', 'integer'), column('items_customer_id', 'integer')],
					{
						primaryKey: 'id',
						foreignKeys: [
							{
								columns: ['items_customer_id'],
								references: { table: 'customers', columns: ['id'] },
							},
						],
					},
				),
			);
			const diff = await comparePhysical(next);
			const up = generatePhysicalMigrationSQL(diff);
			expect(up).toContain(
				`CREATE INDEX "idx_order_items_customer_id_fk1" ON ${qualified('order')} ("items_customer_id");`,
			);
			await execute(up);
			expect(await indexOid('idx_order_items_customer_id_fk')).toBe(original);
			expect(await indexOid('idx_order_items_customer_id_fk1')).not.toBeNull();
			expect((await comparePhysical(next)).changes).toEqual([]);
		});

		it('keeps the canonical OID when fresh allocation would project a suffix onto that table', async () => {
			const referencing = (name: string, key: string) =>
				table(name, [column(key, 'integer')], {
					foreignKeys: [
						{
							columns: [key],
							references: { table: 'parents', columns: ['id'] },
						},
					],
				});
			const original = referencing('order_items', 'parent_id');
			const newTable = referencing('order', 'items_parent_id');
			const physical = (...tables: TableIR[]) =>
				createPgPhysicalModel({
					mode: 'logical',
					schema: SCHEMA,
					model: model([parents, ...tables]),
				});
			await execute(generatePhysicalDDL(physical(original)));
			await execute([
				`CREATE INDEX "idx_order_items_parent_id_fk" ON ${qualified('order_items')} ("parent_id");`,
			]);
			const oid = await indexOid('idx_order_items_parent_id');
			expect(oid).not.toBeNull();
			const requested = physical(newTable, original);
			const up = generatePhysicalMigrationSQL(await comparePhysical(requested));
			expect(up.map(executableSql)).toContain(
				`DROP INDEX IF EXISTS ${qualified('idx_order_items_parent_id_fk')};`,
			);
			expect(up).toContain(
				`CREATE INDEX "idx_order_items_parent_id_fk1" ON ${qualified('order')} ("items_parent_id");`,
			);
			await execute(up);
			expect(await indexOid('idx_order_items_parent_id')).toBe(oid);
			expect((await comparePhysical(requested)).changes).toEqual([]);
		});

		it('R4 refuses to attach a pre-existing partition index to a new automatic parent', async () => {
			await execute([
				`CREATE TABLE ${qualified('parents')} (id integer PRIMARY KEY);`,
				`CREATE TABLE ${qualified('children')} (id integer, parent_id integer REFERENCES ${qualified('parents')}(id)) PARTITION BY RANGE (id);`,
			]);
			const snapshot = async () => {
				const current = await adapter.introspect({ schema: SCHEMA });
				return createPgPhysicalModel({
					mode: 'physical',
					schema: SCHEMA,
					model: model([...current.tables.values()]),
				});
			};
			const empty = await comparePhysical(await snapshot());
			await execute(generatePhysicalMigrationSQL(empty));
			expect(await indexOid(lookupName)).not.toBeNull();
			await execute(generatePhysicalDownSQL(empty));
			expect(await indexOid(lookupName)).toBeNull();
			await execute([
				`CREATE TABLE ${qualified('children_first')} PARTITION OF ${qualified('children')} FOR VALUES FROM (0) TO (100);`,
				`CREATE INDEX "existing_child_lookup" ON ${qualified('children_first')} ("parent_id");`,
			]);
			const oid = await indexOid('existing_child_lookup');
			expect(oid).not.toBeNull();
			const diff = await comparePhysical(await snapshot());
			expect(() => generatePhysicalMigrationSQL(diff)).toThrow(
				'existing partitioned table children',
			);
			expect(await indexOid('existing_child_lookup')).toBe(oid);
			expect(await indexOid(lookupName)).toBeNull();
		});

		it('R6 refuses a column removal that could implicitly remove a lookup before its replacement', async () => {
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk, false)),
				`ALTER TABLE ${qualified('children')} ADD COLUMN hidden integer;`,
				`CREATE INDEX ${lookupName} ON ${qualified('children')} (parent_id) WHERE hidden IS NOT NULL;`,
			]);
			const before = await indexOid(lookupName);
			expect(before).not.toBeNull();
			const diff = await comparePhysical(desired(childrenWithFk));
			expect(() => generatePhysicalMigrationSQL(diff)).toThrow(
				`Cannot drop column hidden while replacing index ${lookupName}`,
			);
			expect(() => generatePhysicalDownSQL(diff)).toThrow(
				`Cannot drop column hidden while replacing index ${lookupName}`,
			);
			await execute(
				generatePhysicalMigrationSQL(diff, { includeDestructive: false }),
			);
			expect(await indexOid(lookupName)).toBe(before);
			expect(await indexOid('idx_children_parent_id_fk')).not.toBeNull();
		});

		it('R3 rejects a same-address partial lookup as the automatic index', async () => {
			await execute(generatePhysicalDDL(desired(childrenWithFk)));
			await execute([
				`DROP INDEX ${qualified(lookupName)};`,
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} ("parent_id") WHERE parent_id > 0;`,
			]);
			const physical = desired(childrenWithFk);
			const diff = await comparePhysical(physical);
			const sql = generatePhysicalMigrationSQL(diff, {
				includeDestructive: false,
			});
			expect(sql).toEqual([
				`CREATE INDEX "idx_children_parent_id_fk" ON ${qualified('children')} ("parent_id");`,
			]);
			const oldOid = await indexOid(lookupName);
			await execute(sql);
			expect(await indexOid(lookupName)).toBe(oldOid);
			expect(await indexOid('idx_children_parent_id_fk')).not.toBeNull();
		});

		it('R3 refuses an address reuse if its protected removal must follow a distinct lookup', async () => {
			const index = {
				name: lookupName,
				columns: ['parent_id'],
				where: 'parent_id > 0',
			};
			await execute(
				generatePhysicalDDL(
					desired({ ...childrenWithFk, indexes: [index] }, false),
				),
			);
			const original = await indexOid(lookupName);
			const diff = await comparePhysical(
				desired({
					...childrenWithFk,
					indexes: [{ ...index, where: 'parent_id > 1' }],
				}),
			);
			expect(() => generatePhysicalMigrationSQL(diff)).toThrow(
				'apply the distinct lookup first',
			);
			expect(await indexOid(lookupName)).toBe(original);
			expect(await indexOid('idx_children_parent_id_fk')).toBeNull();
		});

		it('refuses reuse of a protected lookup name on another table in the same schema', async () => {
			const other = table('aaa_other', [column('id', 'integer')]);
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk, false)),
				`CREATE TABLE ${qualified('aaa_other')} (id integer NOT NULL);`,
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} (parent_id) WHERE parent_id > 0;`,
			]);
			const original = await indexOid(lookupName);
			expect(original).not.toBeNull();
			const next = model([
				{ ...other, indexes: [{ name: lookupName, columns: ['id'] }] },
				parents,
				childrenWithFk,
			]);
			const plan = await changes(next);
			const options = { schemaName: SCHEMA };
			expect(() => generateMigrationSQL(plan, options)).toThrow(
				'apply the distinct lookup first',
			);
			expect(() =>
				generateMigrationSQL(plan, { ...options, includeDestructive: false }),
			).toThrow('apply the distinct lookup first');
			expect(await indexOid(lookupName)).toBe(original);
			expect(await indexOid('idx_children_parent_id_fk')).toBeNull();

			const lookupOnly = await changes(model([other, parents, childrenWithFk]));
			await execute(generateMigrationSQL(lookupOnly, options));
			await execute(generateMigrationSQL(await changes(next), options));
			expect((await changes(next)).changes).toEqual([]);
		});

		it('preserves ordinary removal of an independent hash index on a foreign-key column', async () => {
			const named = desired(childrenWithFk, false);
			await execute([
				...generatePhysicalDDL(named),
				`CREATE INDEX hash_lookup ON ${qualified('children')} USING hash (parent_id);`,
			]);
			const diff = await comparePhysical(named);
			const statements = generatePhysicalMigrationSQL(diff);
			expect(statements).toEqual([
				`DROP INDEX IF EXISTS ${qualified('hash_lookup')};`,
			]);
			await execute(statements);
			expect(await indexOid('hash_lookup')).toBeNull();
		});

		it('restores a protected partial lookup with a search-path-visible predicate function', async () => {
			const predicateFunction = qualified('is_positive');
			await execute([
				...generatePhysicalDDL(desired(childrenWithFk, false)),
				`CREATE FUNCTION ${predicateFunction}(integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 > 0';`,
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} (parent_id) WHERE ${predicateFunction}(parent_id);`,
			]);
			const pool = await getTestPool();
			const lookupDefinition = async () =>
				(
					await pool.query<{ definition: string }>(
						'SELECT pg_catalog.pg_get_indexdef(pg_catalog.to_regclass($1)) AS definition',
						[qualified(lookupName)],
					)
				).rows[0]?.definition;
			const original = await lookupDefinition();
			expect(original).toContain(`${SCHEMA}.is_positive(parent_id)`);
			const replacementName = 'idx_children_parent_id_fk';
			const next = model([parents, childrenWithFk]);
			const client = await pool.connect();
			let diff: Awaited<ReturnType<typeof comparePgDatabaseSchema>>;
			try {
				await client.query('BEGIN');
				await client.query(`SET LOCAL search_path TO "${SCHEMA}", public`);
				const visible = createPgAdapter(client, {
					borrowedClient: true,
					managedTransactions: true,
				});
				diff = await comparePgDatabaseSchema(visible, next, {
					schema: SCHEMA,
					ignoreUnmanagedExtensions: true,
				});
			} finally {
				await client.query('ROLLBACK');
				client.release();
			}
			const up = generateMigrationSQL(diff);
			const down = generateDownSQL(diff);
			await execute(up);
			expect(await indexOid(lookupName)).toBeNull();
			expect(await indexOid(replacementName)).not.toBeNull();
			expect((await changes(next)).changes).toEqual([]);
			await execute(down);
			expect(await lookupDefinition()).toBe(original);
			expect(await indexOid(replacementName)).toBeNull();
		});

		it.each(['descending', 'replica identity'] as const)(
			'R4 withholds destructive removal of the %s lookup while offering an independent create',
			async (kind) => {
				await execute(generatePhysicalDDL(desired(childrenWithFk)));
				await execute([
					`DROP INDEX ${qualified(lookupName)};`,
					kind === 'descending'
						? `CREATE INDEX "${lookupName}" ON ${qualified('children')} (parent_id DESC);`
						: `CREATE UNIQUE INDEX "${lookupName}" ON ${qualified('children')} (parent_id);`,
					...(kind === 'replica identity'
						? [
								`ALTER TABLE ${qualified('children')} REPLICA IDENTITY USING INDEX "${lookupName}";`,
							]
						: []),
				]);
				const prior = await indexOid(lookupName);
				const diff = await comparePhysical(desired(childrenWithFk));
				expect(diff.changes).toContainEqual(
					expect.objectContaining({
						kind: 'drop_index',
						table: 'children',
						destructive: true,
					}),
				);
				expect(() => generatePhysicalMigrationSQL(diff)).toThrow(
					`Cannot remove index ${lookupName}`,
				);
				expect(() => generatePhysicalDownSQL(diff)).toThrow(
					`Cannot remove index ${lookupName}`,
				);
				const safe = generatePhysicalMigrationSQL(diff, {
					includeDestructive: false,
				});
				expect(safe).toEqual([
					`CREATE INDEX "idx_children_parent_id_fk" ON ${qualified('children')} ("parent_id");`,
				]);
				await execute(safe);
				expect(await indexOid(lookupName)).toBe(prior);
				expect(await indexOid('idx_children_parent_id_fk')).not.toBeNull();
			},
		);

		it('R4 keeps a pure snapshot diagnostic available without granting destructive SQL', () => {
			const previous = model([
				parents,
				{
					...childrenWithFk,
					indexes: [{ name: 'by_parent', columns: ['parent_id'] }],
				},
			]);
			const diff = compareSchemata(model([parents, childrenWithFk]), previous);
			expect(diff.changes).toContainEqual(
				expect.objectContaining({
					kind: 'drop_index',
					table: 'children',
					destructive: true,
					meta: expect.objectContaining({
						index: expect.objectContaining({ name: 'by_parent' }),
					}),
				}),
			);
			expect(() => generateMigrationSQL(diff)).toThrow(
				'Cannot remove index by_parent',
			);
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				['CREATE INDEX "idx_children_parent_id" ON "children" ("parent_id");'],
			);
		});

		it.each(['parent', 'attached'] as const)(
			'R4 withholds destructive removal of a %s partition lookup',
			async (kind) => {
				await execute([
					`CREATE TABLE ${qualified('parents')} (id integer PRIMARY KEY);`,
					`CREATE TABLE ${qualified('children')} (id integer, parent_id integer REFERENCES ${qualified('parents')}(id)) PARTITION BY RANGE (id);`,
					`CREATE TABLE ${qualified('children_first')} PARTITION OF ${qualified('children')} FOR VALUES FROM (0) TO (100);`,
					`ALTER TABLE ${qualified('children_first')} ADD CONSTRAINT local_parent_id FOREIGN KEY (parent_id) REFERENCES ${qualified('parents')}(id);`,
					`CREATE INDEX by_parent ON ${qualified('children')} (parent_id);`,
				]);
				const name =
					kind === 'parent' ? 'by_parent' : 'children_first_parent_id_idx';
				const owner = kind === 'parent' ? 'children' : 'children_first';
				const original = await indexOid(name);
				expect(original).not.toBeNull();
				const observed = await adapter.introspect({ schema: SCHEMA });
				const desiredShape = createPgPhysicalModel({
					mode: 'physical',
					schema: SCHEMA,
					fkAutoIndex: false,
					model: model(
						[...observed.tables.values()].map((item) =>
							item.name === owner ? { ...item, indexes: [] } : item,
						),
					),
				});
				const diff = await comparePhysical(desiredShape);
				expect(diff.changes).toContainEqual(
					expect.objectContaining({
						kind: 'drop_index',
						table: owner,
						destructive: true,
					}),
				);
				expect(() => generatePhysicalMigrationSQL(diff)).toThrow(
					`Cannot remove index ${name}`,
				);
				expect(await indexOid(name)).toBe(original);
			},
		);

		it('R6 qualifies an explicit public target even behind a shadow index', async () => {
			const pool = await getTestPool();
			const client = await pool.connect();
			const shadow = `${SCHEMA}_public_shadow`;
			await createSchema(shadow);
			const parent = table('p01_default_parent', [column('id', 'integer')], {
				primaryKey: 'id',
			});
			const child = table(
				'p01_default_child',
				[column('parent_id', 'integer')],
				{
					foreignKeys: [
						{
							columns: ['parent_id'],
							references: { table: parent.name, columns: ['id'] },
						},
					],
				},
			);
			const declared = model([parent, child]);
			try {
				await execute(
					generatePhysicalDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: declared,
							schema: 'public',
						}),
					),
				);
				await client.query(`
					CREATE INDEX p01_default_surplus ON public.p01_default_child (parent_id);
					CREATE TABLE "${shadow}".shadow (id integer);
					CREATE INDEX p01_default_surplus ON "${shadow}".shadow (id);
					SET search_path = "${shadow}", public;
				`);
				const diff = await comparePgDatabaseSchema(adapter, declared, {
					schema: 'public',
				});
				const intended = {
					...diff,
					changes: diff.changes.filter((change) => change.table === child.name),
				};
				const sql = generateMigrationSQL(intended);
				expect(sql.map(executableSql)).toEqual([
					'DROP INDEX IF EXISTS "public"."p01_default_surplus";',
				]);
				const read = () =>
					client.query(
						'SELECT to_regclass($1)::oid::text AS shadow, to_regclass($2)::oid::text AS surplus',
						[`"${shadow}".p01_default_surplus`, 'public.p01_default_surplus'],
					);
				const original = (await read()).rows[0]!;
				expect(original).toEqual({
					shadow: expect.any(String),
					surplus: expect.any(String),
				});
				await client.query(sql[0]!);
				expect((await read()).rows).toEqual([
					{ shadow: original.shadow, surplus: null },
				]);
			} finally {
				await client.query('RESET search_path');
				client.release();
				await pool.query(
					'DROP TABLE IF EXISTS public.p01_default_child; DROP TABLE IF EXISTS public.p01_default_parent;',
				);
				await dropSchema(shadow);
			}
		});

		// As PostgreSQL reports it: compareSchemata compares predicate texts.
		const presentRows = {
			name: 'children_by_parent',
			columns: ['parent_id'],
			where: '(parent_id IS NOT NULL)',
		};
		const optionalChildren = {
			...childrenWithFk,
			columns: [
				column('id', 'integer'),
				column('parent_id', 'integer', { nullable: true }),
			],
		};

		it('counts an index on the present keys as the lookup and keeps a full one beside it (#2348)', async () => {
			const declared = desired({
				...optionalChildren,
				indexes: [presentRows],
			});
			await execute(generatePhysicalDDL(declared));
			expect(await indexOid(presentRows.name)).not.toBeNull();
			expect(await indexOid(lookupName)).toBeNull();
			expect((await comparePhysical(declared)).changes).toEqual([]);
			expect(
				compareSchemata(
					declared.model,
					await adapter.introspect({ schema: SCHEMA }),
				).changes,
			).toEqual([]);

			await execute([
				`CREATE INDEX "${lookupName}" ON ${qualified('children')} ("parent_id");`,
			]);
			expect((await comparePhysical(declared)).changes).toEqual([]);
			expect(
				compareSchemata(
					declared.model,
					await adapter.introspect({ schema: SCHEMA }),
				).changes,
			).toEqual([]);
		});

		it('builds an index on the present keys before it drops the full lookup it replaces (#2348)', async () => {
			const full = { name: 'children_parent', columns: ['parent_id'] };
			await execute(
				generatePhysicalDDL(
					desired({ ...optionalChildren, indexes: [full] }, false),
				),
			);
			const declared = desired({
				...optionalChildren,
				indexes: [presentRows],
			});
			const up = generateMigrationSQL(await comparePhysical(declared));
			expect(up).toHaveLength(1);
			const creation = up[0]!.indexOf(`CREATE INDEX "${presentRows.name}"`);
			expect(creation).toBeGreaterThanOrEqual(0);
			expect(
				up[0]!.indexOf(`DROP INDEX IF EXISTS ${qualified(full.name)}`),
			).toBeGreaterThan(creation);
			await execute(up);
			expect(await indexOid(presentRows.name)).not.toBeNull();
			expect(await indexOid(full.name)).toBeNull();
			expect(await indexOid(lookupName)).toBeNull();
			expect((await comparePhysical(declared)).changes).toEqual([]);
		});

		it('does not pair a dropped lookup with an index on some of the present keys (#2348)', async () => {
			const full = { name: 'children_parent', columns: ['parent_id'] };
			await execute(
				generatePhysicalDDL(
					desired({ ...optionalChildren, indexes: [full] }, false),
				),
			);
			const diff = await comparePhysical(
				desired(
					{
						...optionalChildren,
						indexes: [{ ...presentRows, where: 'parent_id > 0' }],
					},
					false,
				),
			);
			expect(generateMigrationSQL(diff, { schemaName: SCHEMA })).toEqual([
				expect.stringMatching(
					/^-- Before dropping [^\n]+\nDROP INDEX IF EXISTS "schema_diff_fixed_point_797"\."children_parent";$/,
				),
				`CREATE INDEX "${presentRows.name}" ON ${qualified('children')} ("parent_id") WHERE (parent_id > 0);`,
			]);
		});

		it('replaces the only lookup, on the present keys, by the automatic one (#2348)', async () => {
			await execute(
				generatePhysicalDDL(
					desired({ ...optionalChildren, indexes: [presentRows] }),
				),
			);
			const declared = desired(optionalChildren);
			await execute(
				generateMigrationSQL(await comparePhysical(declared), {
					schemaName: SCHEMA,
				}),
			);
			expect(await indexOid(lookupName)).not.toBeNull();
			expect(await indexOid(presentRows.name)).toBeNull();
			expect((await comparePhysical(declared)).changes).toEqual([]);
		});

		it('redefines the only lookup under its own name (#2348)', async () => {
			await execute(
				generatePhysicalDDL(
					desired({ ...optionalChildren, indexes: [presentRows] }),
				),
			);
			const declared = desired({
				...optionalChildren,
				indexes: [{ ...presentRows, where: 'parent_id > 0' }],
			});
			await execute(
				generateMigrationSQL(await comparePhysical(declared), {
					schemaName: SCHEMA,
				}),
			);
			expect(await indexOid(lookupName)).not.toBeNull();
			expect((await comparePhysical(declared)).changes).toEqual([]);
		});

		it.each(['automatic', 'authored'] as const)(
			'R6 preserves lookup coverage when either half of an %s replacement fails',
			async (kind) => {
				const priorName = lookupName;
				const replacementName = 'idx_children_parent_id_fk';
				await execute(
					generatePhysicalDDL(
						desired(
							{
								...childrenWithFk,
								indexes: [
									{
										name: priorName,
										columns: ['parent_id'],
										where: 'parent_id > 0',
									},
								],
							},
							false,
						),
					),
				);
				const source =
					kind === 'authored'
						? {
								...childrenWithFk,
								indexes: [{ name: replacementName, columns: ['parent_id'] }],
							}
						: childrenWithFk;
				const diff = await changes(model([parents, source]));
				const original = await indexOid(priorName);
				expect(original).not.toBeNull();
				const optedOut = generateMigrationSQL(diff, { fkAutoIndex: false });
				if (kind === 'automatic') expect(optedOut).toEqual([]);
				else expect(optedOut).toEqual(generateMigrationSQL(diff));
				expect(() =>
					generateMigrationSQL(diff, { schemaName: 'other_namespace' }),
				).toThrow('different from its observation');
				const up = generateMigrationSQL(diff);
				const down = generateDownSQL(diff);
				expect(up).toHaveLength(1);
				expect(down).toHaveLength(1);
				expect(
					up[0]!.indexOf(`CREATE INDEX "${replacementName}"`),
				).toBeGreaterThanOrEqual(0);
				expect(
					up[0]!.indexOf(`DROP INDEX IF EXISTS ${qualified(priorName)}`),
				).toBeGreaterThan(up[0]!.indexOf(`CREATE INDEX "${replacementName}"`));
				const safe = generateMigrationSQL(diff, { includeDestructive: false });
				expect(safe).toEqual([
					`CREATE INDEX "${replacementName}" ON ${qualified('children')} ("parent_id");`,
				]);
				await execute(safe);
				const applied = {
					...diff,
					changes: diff.changes.filter((change) => !change.destructive),
				};
				const rollback = generateDownSQL(applied);
				expect(rollback).toEqual([
					`DROP INDEX IF EXISTS ${qualified(replacementName)};`,
				]);
				await execute(rollback);
				expect(await indexOid(priorName)).toBe(original);
				expect(await indexOid(replacementName)).toBeNull();
				const pool = await getTestPool();
				const client = await pool.connect();
				const shadow = `${SCHEMA}_shadow`;
				await createSchema(shadow);
				try {
					await client.query(`
					CREATE TABLE "${shadow}".children (parent_id integer);
					CREATE INDEX "${priorName}" ON "${shadow}".children (parent_id);
					SET search_path = "${shadow}", "${SCHEMA}";
					CREATE TABLE ${qualified(replacementName)} (marker integer);
				`);
					const executeContinuing = async (statements: readonly string[]) => {
						const errors: string[] = [];
						for (const statement of statements) {
							try {
								await client.query(statement);
							} catch (error) {
								errors.push((error as { code: string }).code);
							}
						}
						return errors;
					};
					const shadowLookup = () =>
						client.query('SELECT to_regclass($1)::oid::text AS oid', [
							`"${shadow}"."${priorName}"`,
						]);
					const shadowOid = (await shadowLookup()).rows[0]!.oid;
					expect(await executeContinuing(up)).toEqual(['42P07']);
					expect(await indexOid(priorName)).toBe(original);
					await client.query(`DROP TABLE ${qualified(replacementName)}`);
					expect(await executeContinuing(up)).toEqual([]);
					expect(await indexOid(priorName)).toBeNull();
					const replacement = await indexOid(replacementName);
					expect(replacement).not.toBeNull();
					expect((await shadowLookup()).rows).toEqual([{ oid: shadowOid }]);
					await client.query(
						`CREATE TABLE ${qualified(priorName)} (marker integer)`,
					);
					expect(await executeContinuing(down)).toEqual(['42P07']);
					expect(await indexOid(replacementName)).toBe(replacement);
					await client.query(`DROP TABLE ${qualified(priorName)}`);
					expect(await executeContinuing(down)).toEqual([]);
					expect(await indexOid(replacementName)).toBeNull();
					expect(await indexOid(priorName)).not.toBeNull();
					await expect(
						client.query(
							'SELECT pg_get_expr(indpred, indrelid) AS predicate FROM pg_index WHERE indexrelid = $1::regclass',
							[qualified(priorName)],
						),
					).resolves.toMatchObject({
						rows: [{ predicate: '(parent_id > 0)' }],
					});
					expect((await shadowLookup()).rows).toEqual([{ oid: shadowOid }]);
				} finally {
					await client.query('RESET search_path');
					client.release();
					await dropSchema(shadow);
				}
			},
		);
	});

	it.each([
		['pg_catalog.pg_enum', '(1,2,1,blue)', 'pg_catalog.pg_enum'],
		[`${SCHEMA}_types.proof_pair`, '(7,blue)', `"${SCHEMA}_types".proof_pair`],
	] as const)(
		'leaves the schema plan empty for composite type %s (#1401)',
		async (dbType, input, castType) => {
			const typesSchema = `${SCHEMA}_types`;
			await createSchema(typesSchema);
			try {
				const pool = await getTestPool();
				await pool.query(`
				CREATE TYPE "${typesSchema}".proof_pair AS (n int4, label text);
				CREATE TABLE "${SCHEMA}".composite_labels (id int4 PRIMARY KEY, label ${dbType} NOT NULL)
			`);
				await pool.query(
					`INSERT INTO "${SCHEMA}".composite_labels VALUES (1, $1)`,
					[input],
				);
				const declaration = schema({
					composite_labels: {
						id: { type: 'integer', primaryKey: true },
						label: { type: 'text', dbType, dbTypeKind: 'composite' },
					},
				});
				const current = await adapter.introspect({ schema: SCHEMA });
				const options = { schema: SCHEMA, ignoreUnmanagedExtensions: true };
				expect
					.soft(compareSchemata(declaration.model, current, options).changes)
					.toEqual([]);
				expect
					.soft(
						comparePhysicalSchemata(
							createPgPhysicalModel({
								mode: 'logical',
								model: declaration.model,
								schema: SCHEMA,
							}),
							createPgPhysicalModel({
								mode: 'physical',
								model: current,
								schema: SCHEMA,
							}),
							options,
						).changes,
					)
					.toEqual([]);
				for (const source of [declaration.model, current]) {
					const label = source.getTable('composite_labels')!.columns[1]!;
					expect.soft(label.originalDbTypeKind).toBe('composite');
					expect.soft(Object.keys(label)).not.toContain('originalDbTypeKind');
					expect
						.soft(Object.keys(label))
						.not.toContain('originalCompositeColumnSchema');
					const query = createOrm({ model: source, adapter })
						.withSchema(SCHEMA)
						.select('composite_labels')
						.columns(['id'])
						.where(any('label', [input]));
					expect.soft(query.dump()).toMatchObject({
						sql: `SELECT composite_labels.id FROM ${SCHEMA}.composite_labels WHERE composite_labels.label = ANY (CAST($1 AS ${source === current ? castType : dbType}[]))`,
						params: [[input]],
					});
					await expect.soft(query.all()).resolves.toEqual([{ id: 1 }]);
				}
			} finally {
				await dropSchema(typesSchema);
			}
		},
	);

	it('converges SERIAL and BIGSERIAL columns generated from autoIncrement', async () => {
		const desired = model([
			table(
				'projects',
				[
					column('id', 'integer', { autoIncrement: true }),
					column('big_id', 'bigint', { autoIncrement: true }),
				],
				{ primaryKey: 'id' },
			),
		]);
		await apply(desired);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('compares a live custom primary key and a CHECK named like dbsp primary key without rejecting the catalogue', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."custom_constraint_names" ("id" integer CONSTRAINT "custom_constraint_primary" PRIMARY KEY, CONSTRAINT "pk_custom_constraint_names" CHECK ("id" > 0))`,
		);
		await expect(changes(model([]), 'preserve')).resolves.toBeDefined();
	});

	it('compares an undeclared live Unicode table without rejecting the catalogue', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE "${SCHEMA}"."café" ("id" integer)`);
		await expect(changes(model([]), 'preserve')).resolves.toBeDefined();
	});

	it('does not create or remove automatic indexes for FK coverage and legacy indexes', async () => {
		const prefix = 'fk_coverage_diff';
		const desired = fkCoverageModel(prefix);
		const current = await adapter.introspect({ schema: SCHEMA });
		const sql = generateMigrationSQL(compareSchemata(desired, current), {
			includeDestructive: false,
			schemaName: SCHEMA,
		});
		expect(
			sql.some((statement) =>
				statement.includes(`"idx_${prefix}_project_state_project_id"`),
			),
		).toBe(false);
		expect(
			sql.some((statement) =>
				statement.includes(`"idx_${prefix}_files_project_id"`),
			),
		).toBe(false);
		const pool = await getTestPool();
		for (const statement of sql) await pool.query(statement);
		expect((await changes(desired)).changes).toEqual([]);

		await pool.query(
			`CREATE INDEX "idx_${prefix}_files_project_id" ON "${SCHEMA}"."${prefix}_files" ("project_id")`,
		);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('converges an unnamed partial FK index alongside the automatic lookup index', async () => {
		const desired = model([
			table('fk_auto_index_users', [column('id', 'integer')], {
				primaryKey: 'id',
			}),
			table(
				'fk_auto_index_posts',
				[column('id', 'integer'), column('user_id', 'integer')],
				{
					primaryKey: 'id',
					foreignKeys: [
						{
							columns: ['user_id'],
							references: {
								table: 'fk_auto_index_users',
								columns: ['id'],
							},
						},
					],
					indexes: [{ columns: ['user_id'], where: 'id > 0' }],
				},
			),
		]);

		await apply(desired);
		const pool = await getTestPool();
		const indexes = await pool.query(
			'SELECT indexname, indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname',
			[SCHEMA, 'fk_auto_index_posts'],
		);
		expect(indexes.rows).toEqual([
			{
				indexname: 'idx_fk_auto_index_posts_user_id',
				indexdef: `CREATE INDEX idx_fk_auto_index_posts_user_id ON ${SCHEMA}.fk_auto_index_posts USING btree (user_id) WHERE (id > 0)`,
			},
			{
				indexname: 'idx_fk_auto_index_posts_user_id_fk',
				indexdef: `CREATE INDEX idx_fk_auto_index_posts_user_id_fk ON ${SCHEMA}.fk_auto_index_posts USING btree (user_id)`,
			},
			{
				indexname: 'pk_fk_auto_index_posts',
				indexdef: `CREATE UNIQUE INDEX pk_fk_auto_index_posts ON ${SCHEMA}.fk_auto_index_posts USING btree (id)`,
			},
		]);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it.each(['index', 'table'] as const)(
		'reuses an index name after the migration drops its former %s',
		async (owner) => {
			const old = table('old', [column('id', 'integer')], {
				indexes: [{ name: 'by_tag', columns: ['id'] }],
			});
			const posts = table('posts', [column('id', 'integer')]);
			await apply(model([old, posts]));
			const desired = model([
				...(owner === 'index' ? [{ ...old, indexes: [] }] : []),
				{
					...posts,
					indexes: [{ name: 'by_tag', columns: ['id'], where: 'id > 0' }],
				},
			]);
			const diff = await changes(desired);
			const statements = generateMigrationSQL(diff, { schemaName: SCHEMA });
			expect(statements).toEqual([
				owner === 'index'
					? `DROP INDEX IF EXISTS "${SCHEMA}"."by_tag";`
					: `DROP TABLE "${SCHEMA}"."old";`,
				`CREATE INDEX "by_tag" ON "${SCHEMA}"."posts" ("id") WHERE (id > 0);`,
			]);
			if (owner === 'table') {
				expect(
					generateMigrationSQL(diff, {
						schemaName: SCHEMA,
						includeDestructive: false,
					}),
				).toEqual([]);
			}
			const pool = await getTestPool();
			for (const statement of statements) await pool.query(statement);
			expect((await changes(desired)).changes).toEqual([]);
		},
	);

	it.each([
		[
			'primary key',
			'id integer NOT NULL, CONSTRAINT pk_old PRIMARY KEY (id)',
			'pk_old',
			'ALTER TABLE "schema_diff_fixed_point_797"."old" DROP CONSTRAINT IF EXISTS "pk_old";',
		],
		[
			'column with a unique constraint',
			'id integer NOT NULL, legacy integer, CONSTRAINT by_tag UNIQUE (id, legacy)',
			'by_tag',
			'ALTER TABLE "schema_diff_fixed_point_797"."old" DROP CONSTRAINT IF EXISTS "by_tag";',
			'ALTER TABLE "schema_diff_fixed_point_797"."old" DROP COLUMN "legacy";',
		],
	])(
		'reuses an index name after dropping its %s',
		async (_label, ddl, name, ...drops) => {
			const old = table('old', [column('id', 'integer')]);
			const posts = table('posts', [column('id', 'integer')]);
			await apply(model([posts]));
			const pool = await getTestPool();
			await pool.query(`CREATE TABLE "${SCHEMA}"."old" (${ddl})`);
			const desired = model([
				old,
				{ ...posts, indexes: [{ name, columns: ['id'], where: 'id > 0' }] },
			]);
			const diff = await changes(desired);
			const statements = generateMigrationSQL(diff, { schemaName: SCHEMA });
			expect(statements).toEqual([
				...drops,
				`CREATE INDEX "${name}" ON "${SCHEMA}"."posts" ("id") WHERE (id > 0);`,
			]);
			expect(
				generateMigrationSQL(diff, {
					schemaName: SCHEMA,
					includeDestructive: false,
				}),
			).toEqual([]);
			for (const statement of statements) await pool.query(statement);
			expect((await changes(desired)).changes).toEqual([]);
		},
	);

	it('refuses an index name held by a retained exclusion constraint', async () => {
		const old = table('old', [column('id', 'integer')]);
		const posts = table('posts', [column('id', 'integer')]);
		await apply(model([old, posts]));
		const pool = await getTestPool();
		await pool.query(
			`ALTER TABLE "${SCHEMA}"."old" ADD CONSTRAINT by_tag EXCLUDE USING gist (int4range(id, id + 1) WITH &&)`,
		);
		const diff = await changes(
			model([
				old,
				{
					...posts,
					indexes: [{ name: 'by_tag', columns: ['id'], where: 'id > 0' }],
				},
			]),
		);
		expect(() => generateMigrationSQL(diff, { schemaName: SCHEMA })).toThrow(
			'Cannot add partial index by_tag on posts: an index of that name already exists; give the new partial index a distinct name',
		);
	});

	it.each([
		{ ledger: false, occupant: 'index' },
		{ ledger: false, occupant: 'constraint' },
		{ ledger: true, occupant: 'none' },
	])(
		'refuses to compare through a replaced boolean parser (ledger=$ledger, occupant=$occupant, #1733)',
		async ({ ledger, occupant }) => {
			const old = table('old', [column('id', 'integer')], {
				primaryKey: 'id',
				...(occupant === 'index' && {
					indexes: [{ name: 'by_tag', columns: ['id'] }],
				}),
			});
			const posts = table(
				'posts',
				[column('id', 'integer'), column('oldId', 'integer')],
				{
					...(ledger
						? {
								foreignKeys: [
									{
										columns: ['oldId'],
										references: { table: 'old', columns: ['id'] },
									},
								],
							}
						: {}),
				},
			);
			await apply(model([old, posts]));
			const pool = await getTestPool();
			if (occupant === 'constraint')
				await pool.query(
					`ALTER TABLE "${SCHEMA}"."old" ADD CONSTRAINT by_tag EXCLUDE USING gist (int4range(id, id + 1) WITH &&)`,
				);
			// The answer about the ledger is false: it does not exist.
			const { rows } = await pool.query(
				`SELECT to_regclass('"${SCHEMA}"."dbsp_ledger_event"') IS NULL AS absent`,
			);
			expect(rows).toEqual([{ absent: true }]);
			const desired = ledger
				? model([old, posts])
				: model([
						{ ...old, indexes: [] },
						{
							...posts,
							indexes: [{ name: 'by_tag', columns: ['id'], where: 'id > 0' }],
						},
					]);
			const compare = (pool: Pool) =>
				comparePgDatabaseSchema(createPgAdapter(pool), desired, {
					schema: SCHEMA,
					ignoreUnmanagedExtensions: true,
					respectIndexLedger: ledger,
				});
			await expect(compare(pool)).resolves.toBeDefined();
			const replaced = new Pool({
				connectionString: process.env.DATABASE_URL!,
				types: {
					getTypeParser: ((oid: number, format?: 'text') =>
						oid === 16
							? (value: string) => (value === 't' ? 1 : 0)
							: types.getTypeParser(oid, format)) as typeof types.getTypeParser,
				},
			});
			try {
				await expect(compare(replaced)).rejects.toThrow(
					ledger
						? /reading the index ledger: the database returned a boolean/
						: /comparing partial indexes: the database returned a boolean/,
				);
			} finally {
				await replaced.end();
			}
		},
	);

	it('refuses a ledger whose privilege the boolean parser hides (#1733)', async () => {
		const old = table('old', [column('id', 'integer')], { primaryKey: 'id' });
		const posts = (linked: boolean) =>
			table('posts', [column('id', 'integer'), column('oldId', 'integer')], {
				indexes: [{ name: 'by_old', columns: ['oldId'] }],
				...(linked && {
					foreignKeys: [
						{
							columns: ['oldId'],
							references: { table: 'old', columns: ['id'] },
						},
					],
				}),
			});
		await apply(model([old, posts(true)]));
		const role = `schema_diff_reader_${randomUUID().slice(0, 8)}`;
		const owner = await getTestPool();
		await owner.query(
			`CREATE TABLE "${SCHEMA}"."dbsp_ledger_event" (event_id integer);
			 CREATE ROLE ${role};
			 GRANT USAGE, CREATE ON SCHEMA "${SCHEMA}" TO ${role};
			 ALTER TABLE "${SCHEMA}"."old" OWNER TO ${role};
			 ALTER TABLE "${SCHEMA}"."posts" OWNER TO ${role};
			 -- Another test file of the same database may have created it.
			 DO $$ BEGIN
			   IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
			     GRANT USAGE ON SCHEMA dbsp_meta TO ${role};
			     GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO ${role};
			   END IF;
			 END $$`,
		);
		const compare = async (parse?: (value: string) => unknown) => {
			const reader = new Pool({
				connectionString: process.env.DATABASE_URL!,
				options: `-c role=${role}`,
				types: {
					getTypeParser: ((oid: number, format?: 'text') =>
						oid === 16 && parse
							? parse
							: types.getTypeParser(oid, format)) as typeof types.getTypeParser,
				},
			});
			try {
				return await comparePgDatabaseSchema(
					createPgAdapter(reader),
					model([old, posts(false)]),
					{ schema: SCHEMA, ignoreUnmanagedExtensions: true },
				);
			} finally {
				await reader.end();
			}
		};
		try {
			await expect(compare()).resolves.toBeDefined();
			await expect(
				compare((value) => (value === 't' ? true : value)),
			).rejects.toThrow(
				/reading the index ledger: the database returned a boolean and the driver gave a value of type string/,
			);
			await expect(
				compare((value) => (value === 't' ? 1 : false)),
			).rejects.toThrow(
				/reading the index ledger: the database returned a boolean and the driver gave a value of type number/,
			);
		} finally {
			await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
		}
	});

	it('refuses each boolean of a ledger row that is not one (#1733)', async () => {
		const desired = model([
			table('old', [column('id', 'integer')], { primaryKey: 'id' }),
			table('posts', [column('id', 'integer'), column('oldId', 'integer')], {
				primaryKey: 'id',
				indexes: [{ name: 'by_old', columns: ['oldId'] }],
				foreignKeys: [
					{
						columns: ['oldId'],
						references: { table: 'old', columns: ['id'] },
					},
				],
			}),
		]);
		const pool = await getTestPool();
		await migratePgInternal(pool, desired, {
			schema: SCHEMA,
			initialize: 'pristine',
		});
		const adapter = createPgAdapter(pool);
		const compare = () =>
			comparePgDatabaseSchema(adapter, desired, {
				schema: SCHEMA,
				ignoreUnmanagedExtensions: true,
				respectIndexLedger: true,
			});
		await expect(compare()).resolves.toBeDefined();
		const original = Client.prototype.query;
		// The ledger exists, and this role can read it: the second boolean. Then its
		// history gives two: whether the index is authored, and whether it is an
		// active automatic one.
		for (const [answer, misread] of [
			['AS readable', 2],
			['AS active_automatic', 1],
			['AS active_automatic', 2],
		] as const) {
			let rows = 0;
			const query = vi
				.spyOn(Client.prototype, 'query')
				.mockImplementation(function (this: Client, ...args: unknown[]) {
					if (typeof args[0] === 'string' && args[0].includes(answer)) {
						let position = 0;
						args[0] = {
							text: args[0],
							types: {
								getTypeParser: (oid: number, format?: 'text') => {
									if (oid !== 16 || ++position !== misread)
										return types.getTypeParser(oid, format);
									return (value: string) => {
										rows += 1;
										return value === 't' ? 1 : 0;
									};
								},
							},
						};
					}
					return Reflect.apply(original, this, args);
				} as typeof original);
			try {
				await expect(compare()).rejects.toThrow(
					/reading the index ledger: the database returned a boolean and the driver gave a value of type number/,
				);
			} finally {
				query.mockRestore();
			}
			expect(rows).toBeGreaterThan(0);
		}
	});

	it('refuses an index name held by an attached partition index', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."old" (id integer NOT NULL) PARTITION BY RANGE (id);
			 CREATE TABLE "${SCHEMA}"."old_leaf" PARTITION OF "${SCHEMA}"."old" FOR VALUES FROM (0) TO (100);
			 CREATE INDEX "parent_index" ON "${SCHEMA}"."old" (id);
			 ALTER INDEX "${SCHEMA}"."old_leaf_id_idx" RENAME TO "by_tag";
			 CREATE TABLE "${SCHEMA}"."posts" (id integer NOT NULL)`,
		);
		const live = await adapter.introspect({ schema: SCHEMA });
		const old = live.getTable('old')!;
		const leaf = live.getTable('old_leaf')!;
		const posts = live.getTable('posts')!;
		const diff = await changes(
			model([
				old,
				{ ...leaf, indexes: [] },
				{
					...posts,
					indexes: [{ name: 'by_tag', columns: ['id'], where: 'id > 0' }],
				},
			]),
		);
		expect(() => generateMigrationSQL(diff, { schemaName: SCHEMA })).toThrow(
			'Cannot add partial index by_tag on posts: an index of that name already exists; give the new partial index a distinct name',
		);
	});

	it('keeps a non-owned nextval default and its free-standing sequence', async () => {
		const desired = model(
			[
				table(
					'projects',
					[
						column('id', 'integer', {
							default: { sql: `nextval('${SCHEMA}.free_seq'::regclass)` },
						}),
					],
					{ primaryKey: 'id' },
				),
			],
			undefined,
			[
				{
					name: 'free_seq',
					startWith: 7,
					incrementBy: 3,
					minValue: 7,
					maxValue: 999,
					cycle: true,
				},
			],
		);
		await apply(desired);
		const live = await adapter.introspect({ schema: SCHEMA });
		expect(
			live.getTable('projects')?.columns[0]?.autoIncrement,
		).toBeUndefined();
		expect(
			Array.from(live.sequences?.values() ?? []).map(
				(sequence) => sequence.name,
			),
		).toContain('free_seq');
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('keeps a declared free-standing sequence out of create_sequence changes', async () => {
		const desired = model([], undefined, [{ name: 'catalog_free_seq' }]);
		await apply(desired);

		expect(
			(await changes(desired)).changes.map((change) => change.kind),
		).not.toContain('create_sequence');
	});

	it('uses the physical sequence name consistently under snake_case', async () => {
		const desired = model(
			[
				table('orders', [
					column('orderNumber', 'integer', {
						default: {
							sql: `nextval('${SCHEMA}.order_number_seq')`,
						},
					}),
				]),
			],
			undefined,
			[{ name: 'orderNumberSeq' }],
		);
		const current = await adapter.introspect({ schema: SCHEMA });
		const diff = comparePhysicalSchemata(
			createPgPhysicalModel({
				mode: 'logical',
				model: desired,
				schema: SCHEMA,
				dbCasing: 'snake_case',
			}),
			createPgPhysicalModel({
				mode: 'physical',
				model: current,
				schema: SCHEMA,
			}),
		);
		const statements = generatePhysicalMigrationSQL(diff, {
			includeDestructive: false,
		});

		expect(statements).toContain(
			`CREATE SEQUENCE "${SCHEMA}"."order_number_seq";`,
		);
		const pool = await getTestPool();
		for (const statement of statements) await pool.query(statement);
		expect((await changes(desired, 'snake_case')).changes).toEqual([]);
	});

	it('keeps a declared mixed-case enum physical under snake_case', async () => {
		const desired = model(
			[
				table('moods', [
					column('mood', 'string', {
						originalDbType: '"moodType"',
						originalDbTypeSchema: SCHEMA,
						originalDbTypeSchemaScope: 'target',
					}),
				]),
			],
			[{ name: 'moodType', values: ['happy', 'sad'] }],
		);
		await apply(desired, 'snake_case');
		expect((await changes(desired, 'snake_case')).changes).toEqual([]);
	});

	it('refuses a legacy raw sequence under snake_case without changing it', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE SEQUENCE "${SCHEMA}"."orderNumberSeq"`);
		const desired = model([], undefined, [{ name: 'orderNumberSeq' }]);

		await expect(changes(desired, 'snake_case')).rejects.toThrow(
			`ALTER SEQUENCE "${SCHEMA}"."orderNumberSeq" RENAME TO "order_number_seq"`,
		);
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present', [
				`"${SCHEMA}"."orderNumberSeq"`,
			]),
		).resolves.toMatchObject({
			rows: [{ present: true }],
		});
	});

	it('does not treat a generated serial sequence as an authored legacy sequence under snake_case', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE SEQUENCE "${SCHEMA}"."invoiceItems_id_seq"`);
		const desired = model([
			table('invoiceItems', [column('id', 'integer', { autoIncrement: true })]),
		]);
		await expect(changes(desired, 'snake_case')).resolves.toMatchObject({
			changes: expect.any(Array),
		});
	});

	it('creates a qualifying unique index before its referencing foreign key and re-diffs empty', async () => {
		const desired = model([
			table('parents', [column('external_id', 'string')], {
				indexes: [
					{
						name: 'parents_external_id_unique',
						columns: ['external_id'],
						unique: true,
					},
				],
			}),
			table('children', [column('parent_external_id', 'string')], {
				foreignKeys: [
					{
						columns: ['parent_external_id'],
						references: { table: 'parents', columns: ['external_id'] },
					},
				],
			}),
		]);

		await apply(desired);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('annotates then refuses rendering a live foreign key backing unique index', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."parents" ("external_id" text NOT NULL, "name" text NOT NULL)`,
		);
		await pool.query(
			`CREATE UNIQUE INDEX "parents_external_id_unique" ON "${SCHEMA}"."parents" ("external_id")`,
		);
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."children" ("parent_external_id" text NOT NULL, CONSTRAINT "children_parent_external_id_fkey" FOREIGN KEY ("parent_external_id") REFERENCES "${SCHEMA}"."parents" ("external_id"))`,
		);
		const desired = model([
			table(
				'parents',
				[column('external_id', 'string'), column('name', 'string')],
				{
					indexes: [
						{
							name: 'parents_external_id_unique',
							columns: ['external_id'],
							unique: true,
							include: ['name'],
						},
					],
				},
			),
			table('children', [column('parent_external_id', 'string')], {
				foreignKeys: [
					{
						columns: ['parent_external_id'],
						references: { table: 'parents', columns: ['external_id'] },
					},
				],
			}),
		]);

		const observable = await changes(desired);
		expect(
			observable.changes.find((change) => change.kind === 'drop_index')?.meta
				?.referencedBy,
		).toEqual([
			{
				keyKind: 'unique_index',
				table: 'parents',
				keyColumns: ['external_id'],
				keyName: 'parents_external_id_unique',
				referencingTable: 'children',
				foreignKeyColumns: ['parent_external_id'],
			},
		]);
		expect(() =>
			generateMigrationSQL(observable, { includeDestructive: true }),
		).toThrow(ReferencedKeyRemovalError);
		expect(() =>
			generateMigrationSQL(observable, { includeDestructive: true }),
		).toThrow('unique index "parents_external_id_unique"');
		expect(() =>
			generateMigrationSQL(observable, { includeDestructive: true }),
		).toThrow('foreign key "children"("parent_external_id")');
		const live = await adapter.introspect({ schema: SCHEMA });
		expect(
			compareSchemata(desired, live, { schema: SCHEMA }).changes.find(
				(change) => change.kind === 'drop_index',
			)?.meta?.referencedBy,
		).toEqual(
			observable.changes.find((change) => change.kind === 'drop_index')?.meta
				?.referencedBy,
		);
		await expect(
			pool.query(
				`SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = 'parents' AND indexname = 'parents_external_id_unique'`,
				[SCHEMA],
			),
		).resolves.toMatchObject({
			rows: [{ indexname: 'parents_external_id_unique' }],
		});
		await expect(
			pool.query(
				`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
				[`${SCHEMA}.children`],
			),
		).resolves.toMatchObject({
			rows: [{ conname: 'children_parent_external_id_fkey' }],
		});
	});

	it.each([
		['named by PostgreSQL', 'PRIMARY KEY (id)', 'employees_pkey'],
		[
			'named by hand',
			'CONSTRAINT "Staff ""key""" PRIMARY KEY (id)',
			'Staff "key"',
		],
		[
			'named by dbsp',
			'CONSTRAINT pk_employees PRIMARY KEY (id)',
			'pk_employees',
		],
	])(
		'removes and replaces the primary key %s (#1847)',
		async (_label, key, name) => {
			const pool = await getTestPool();
			const quoted = `"${name.replaceAll('"', '""')}"`;
			const employees = `"${SCHEMA}"."employees"`;
			const columns = [column('id', 'integer'), column('badge', 'integer')];
			const primaryKeys = async () =>
				(
					await pool.query(
						`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'`,
						[employees],
					)
				).rows;
			await pool.query(
				`CREATE TABLE ${employees} (id integer NOT NULL, badge integer NOT NULL, ${key})`,
			);
			const original = [{ conname: name, definition: 'PRIMARY KEY (id)' }];
			expect(await primaryKeys()).toEqual(original);

			const copy = generatePhysicalDDL(
				createPgPhysicalModel({
					mode: 'physical',
					model: await adapter.introspect({ schema: SCHEMA }),
					schema: SCHEMA,
				}),
			);
			await pool.query(`DROP TABLE ${employees}`);
			for (const statement of copy) await pool.query(statement);
			expect(await primaryKeys()).toEqual(original);

			const removed = model([table('employees', columns)]);
			const removal = await changes(removed);
			const up = generateMigrationSQL(removal, { schemaName: SCHEMA });
			expect(up).toEqual([
				`ALTER TABLE ${employees} DROP CONSTRAINT IF EXISTS ${quoted};`,
			]);
			const down = generateDownSQL(removal, { schemaName: SCHEMA });
			expect(down).toEqual([
				`ALTER TABLE ${employees} ADD CONSTRAINT ${quoted} PRIMARY KEY ("id");`,
			]);
			for (const statement of up) await pool.query(statement);
			expect(await primaryKeys()).toEqual([]);
			expect((await changes(removed)).changes).toEqual([]);
			for (const statement of down) await pool.query(statement);
			expect(await primaryKeys()).toEqual(original);

			const replaced = model([
				table('employees', columns, { primaryKey: 'badge' }),
			]);
			const replacement = generateMigrationSQL(await changes(replaced), {
				schemaName: SCHEMA,
			});
			expect(replacement).toEqual([
				`ALTER TABLE ${employees} DROP CONSTRAINT IF EXISTS ${quoted};`,
				`ALTER TABLE ${employees} ADD CONSTRAINT "pk_employees" PRIMARY KEY ("badge");`,
			]);
			for (const statement of replacement) await pool.query(statement);
			expect(await primaryKeys()).toEqual([
				{ conname: 'pk_employees', definition: 'PRIMARY KEY (badge)' },
			]);
			expect((await changes(replaced)).changes).toEqual([]);
		},
	);

	it.each([
		['keeps', ['year', 'id'], [], ['year', 'id']],
		[
			'replaces',
			['year'],
			[
				`ALTER TABLE "${SCHEMA}"."orders" DROP CONSTRAINT IF EXISTS "orders_pkey";`,
				`ALTER TABLE "${SCHEMA}"."orders_2024" DROP CONSTRAINT IF EXISTS "key of 2024";`,
				`ALTER TABLE "${SCHEMA}"."orders_2024_q1" DROP CONSTRAINT IF EXISTS "key of q1";`,
				`ALTER TABLE "${SCHEMA}"."orders" ADD CONSTRAINT "pk_orders" PRIMARY KEY ("year");`,
			],
			['year'],
		],
		[
			'removes',
			undefined,
			[
				`ALTER TABLE "${SCHEMA}"."orders" DROP CONSTRAINT IF EXISTS "orders_pkey";`,
				`ALTER TABLE "${SCHEMA}"."orders_2024" DROP CONSTRAINT IF EXISTS "key of 2024";`,
				`ALTER TABLE "${SCHEMA}"."orders_2024_q1" DROP CONSTRAINT IF EXISTS "key of q1";`,
			],
			undefined,
		],
	])(
		'leaves the primary keys of a partition tree to a root that %s its own (#1847)',
		async (_label, primaryKey, expected, left) => {
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${SCHEMA}"."orders" (year integer NOT NULL, id integer NOT NULL, PRIMARY KEY (year, id)) PARTITION BY RANGE (year);
				 CREATE TABLE "${SCHEMA}"."orders_2024" PARTITION OF "${SCHEMA}"."orders" FOR VALUES FROM (2024) TO (2025) PARTITION BY RANGE (year);
				 CREATE TABLE "${SCHEMA}"."orders_2024_q1" PARTITION OF "${SCHEMA}"."orders_2024" FOR VALUES FROM (2024) TO (2025);
				 ALTER TABLE "${SCHEMA}"."orders_2024" RENAME CONSTRAINT "orders_2024_pkey" TO "key of 2024";
				 ALTER TABLE "${SCHEMA}"."orders_2024_q1" RENAME CONSTRAINT "orders_2024_q1_pkey" TO "key of q1"`,
			);
			const keys = async () =>
				(
					await pool.query<{ name: string; definition: string }>(
						`SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_catalog.pg_constraint WHERE connamespace = $1::regnamespace AND contype = 'p' ORDER BY 1`,
						[SCHEMA],
					)
				).rows;
			const before = await keys();
			expect(before).toHaveLength(3);
			const columns = [column('year', 'integer'), column('id', 'integer')];
			const desired = model([
				table('orders', columns, {
					partition: { strategy: 'RANGE', columns: ['year'] },
					...(primaryKey === undefined ? {} : { primaryKey }),
				}),
				table('orders_2024', columns, {
					partition: { strategy: 'RANGE', columns: ['year'] },
				}),
				table('orders_2024_q1', columns),
			]);
			const diff = await changes(desired);
			const up = generateMigrationSQL(diff, { schemaName: SCHEMA });
			expect(up).toEqual(expected);
			for (const statement of up) await pool.query(statement);
			expect((await changes(desired)).changes).toEqual([]);
			expect((await keys()).map(({ definition }) => definition)).toEqual(
				left === undefined
					? []
					: Array(3).fill(`PRIMARY KEY (${left.join(', ')})`),
			);
			for (const statement of generateDownSQL(diff, { schemaName: SCHEMA }))
				await pool.query(statement);
			expect(await keys()).toEqual(before);
		},
	);

	it.each([
		['the same schema', SCHEMA],
		['another schema', `${SCHEMA}_archive`],
	])(
		'keeps the primary key that a partition has through an undeclared one in %s (#1847)',
		async (_label, middle) => {
			const pool = await getTestPool();
			const columns = [column('year', 'integer')];
			const tree = (leaf: Partial<TableIR>) =>
				model([
					table('orders', columns, {
						primaryKey: 'year',
						partition: { strategy: 'RANGE', columns: ['year'] },
					}),
					table('orders_2024_q1', columns, leaf),
				]);
			await pool.query(`CREATE SCHEMA IF NOT EXISTS "${middle}"`);
			try {
				await pool.query(
					`CREATE TABLE "${SCHEMA}"."orders" (year integer NOT NULL, PRIMARY KEY (year)) PARTITION BY RANGE (year);
					 CREATE TABLE "${middle}"."orders_2024" PARTITION OF "${SCHEMA}"."orders" FOR VALUES FROM (2024) TO (2025) PARTITION BY RANGE (year);
					 CREATE TABLE "${SCHEMA}"."orders_2024_q1" PARTITION OF "${middle}"."orders_2024" FOR VALUES FROM (2024) TO (2025)`,
				);
				await migratePgInternal(pool, tree({ primaryKey: 'year' }), {
					schema: SCHEMA,
					initialize: 'adopt-existing',
				});
				await expect(
					migratePgInternal(pool, tree({}), { schema: SCHEMA, mode: 'check' }),
				).resolves.toEqual({ kind: 'no-drift' });
				expect(
					(await changes(tree({}))).changes.filter(
						({ kind }) => kind === 'drop_primary_key',
					),
				).toEqual([]);
			} finally {
				if (middle !== SCHEMA)
					await pool.query(`DROP SCHEMA "${middle}" CASCADE`);
			}
		},
	);

	it('reports the primary key of a partition whose owner is not declared (#1847)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."orders" (year integer NOT NULL) PARTITION BY RANGE (year);
			 CREATE TABLE "${SCHEMA}"."orders_2024" PARTITION OF "${SCHEMA}"."orders" (PRIMARY KEY (year)) FOR VALUES FROM (2024) TO (2025) PARTITION BY RANGE (year);
			 CREATE TABLE "${SCHEMA}"."orders_2024_q1" PARTITION OF "${SCHEMA}"."orders_2024" FOR VALUES FROM (2024) TO (2025)`,
		);
		const columns = [column('year', 'integer')];
		const diff = await changes(
			model([
				table('orders', columns, {
					partition: { strategy: 'RANGE', columns: ['year'] },
				}),
				table('orders_2024_q1', columns),
			]),
		);
		expect(
			diff.changes.filter(({ kind }) => kind === 'drop_primary_key'),
		).toMatchObject([{ table: 'orders_2024_q1' }]);
	});

	it('reports the primary key of a partition whose owner is a homonym in another schema (#1847)', async () => {
		const pool = await getTestPool();
		const archive = `${SCHEMA}_archive`;
		const columns = [column('year', 'integer')];
		await pool.query(`CREATE SCHEMA "${archive}"`);
		try {
			await pool.query(
				`CREATE TABLE "${archive}"."orders" (year integer NOT NULL, PRIMARY KEY (year)) PARTITION BY RANGE (year);
				 CREATE TABLE "${SCHEMA}"."orders_2024" PARTITION OF "${archive}"."orders" FOR VALUES FROM (2024) TO (2025);
				 CREATE TABLE "${SCHEMA}"."orders" (year integer NOT NULL, PRIMARY KEY (year))`,
			);
			const diff = await changes(
				model([
					table('orders', columns, { primaryKey: 'year' }),
					table('orders_2024', columns),
				]),
			);
			expect(
				diff.changes.filter(({ kind }) => kind === 'drop_primary_key'),
			).toMatchObject([{ table: 'orders_2024' }]);
		} finally {
			await pool.query(`DROP SCHEMA "${archive}" CASCADE`);
		}
	});

	it('reads the catalogue once to plan the adoption of tables without a primary key (#1847)', async () => {
		const pool = await getTestPool();
		const columns = [column('year', 'integer')];
		const names = ['orders', 'invoices'];
		await migratePgInternal(pool, model([table('customers', columns)]), {
			schema: SCHEMA,
			initialize: 'pristine',
		});
		for (const name of names)
			await pool.query(
				`CREATE TABLE "${SCHEMA}"."${name}" (year integer NOT NULL)`,
			);
		const query = vi.spyOn(Client.prototype, 'query');
		try {
			await expect(
				migratePgInternal(
					pool,
					model([
						table('customers', columns),
						...names.map((name) => table(name, columns, { adopt: true })),
					]),
					{ schema: SCHEMA, mode: 'check' },
				),
			).resolves.toMatchObject({ kind: 'would-apply' });
			expect(
				query.mock.calls.filter(([statement]) =>
					JSON.stringify(statement)?.includes('partition_lookup_columns'),
				),
			).toHaveLength(1);
		} finally {
			query.mockRestore();
		}
	});

	it.each([
		['check', undefined],
		['check', []],
		['apply', undefined],
		['apply', []],
	] as const)(
		'refuses to adopt a partition declared without its primary key, in %s mode with %j (#1847)',
		async (mode, primaryKey) => {
			const pool = await getTestPool();
			const columns = [column('year', 'integer')];
			await migratePgInternal(pool, model([table('customers', columns)]), {
				schema: SCHEMA,
				initialize: 'pristine',
			});
			await pool.query(
				`CREATE TABLE "${SCHEMA}"."orders" (year integer NOT NULL, PRIMARY KEY (year)) PARTITION BY RANGE (year);
				 CREATE TABLE "${SCHEMA}"."orders_2024" PARTITION OF "${SCHEMA}"."orders" FOR VALUES FROM (2024) TO (2025)`,
			);
			const desired = model([
				table('customers', columns),
				table('orders', columns, {
					adopt: true,
					primaryKey: 'year',
					partition: { strategy: 'RANGE', columns: ['year'] },
				}),
				table('orders_2024', columns, {
					adopt: true,
					...(primaryKey === undefined ? {} : { primaryKey }),
				}),
			]);
			await expect(
				mode === 'check'
					? migratePgInternal(pool, desired, { schema: SCHEMA, mode })
					: migratePgInternal(pool, desired, { schema: SCHEMA }),
			).rejects.toMatchObject({
				refusal: 'adoption-refused',
				changes: [{ kind: 'drop_primary_key', table: 'orders_2024' }],
			});
		},
	);

	it('annotates then refuses rendering a primary-key replacement under a live foreign key', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."parents" ("id" integer NOT NULL, "tenant" integer NOT NULL, PRIMARY KEY ("id"))`,
		);
		await pool.query(
			`CREATE TABLE "${SCHEMA}"."children" ("parent_id" integer NOT NULL, CONSTRAINT "children_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "${SCHEMA}"."parents" ("id"))`,
		);
		const desired = model([
			table('parents', [column('id', 'integer'), column('tenant', 'integer')], {
				primaryKey: ['id', 'tenant'],
			}),
			table('children', [column('parent_id', 'integer')], {
				foreignKeys: [
					{
						columns: ['parent_id'],
						references: { table: 'parents', columns: ['id'] },
					},
				],
			}),
		]);

		const observable = await changes(desired);
		expect(
			observable.changes.find((change) => change.kind === 'drop_primary_key')
				?.meta?.referencedBy,
		).toEqual([
			{
				keyKind: 'primary_key',
				table: 'parents',
				keyColumns: ['id'],
				referencingTable: 'children',
				foreignKeyColumns: ['parent_id'],
			},
		]);
		expect(() =>
			generateMigrationSQL(observable, { includeDestructive: true }),
		).toThrow(ReferencedKeyRemovalError);
		const live = await adapter.introspect({ schema: SCHEMA });
		expect(
			compareSchemata(desired, live, { schema: SCHEMA }).changes.find(
				(change) => change.kind === 'drop_primary_key',
			)?.meta?.referencedBy,
		).toEqual(
			observable.changes.find((change) => change.kind === 'drop_primary_key')
				?.meta?.referencedBy,
		);
		await expect(
			pool.query(
				`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'`,
				[`${SCHEMA}.parents`],
			),
		).resolves.toMatchObject({ rows: [{ conname: 'parents_pkey' }] });
		await expect(
			pool.query(
				`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
				[`${SCHEMA}.children`],
			),
		).resolves.toMatchObject({
			rows: [{ conname: 'children_parent_id_fkey' }],
		});
	});

	it('still reports a live SERIAL column against a plain integer declaration', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE ${SCHEMA}.projects (id SERIAL PRIMARY KEY)`);
		const desired = model([
			table('projects', [column('id', 'integer')], { primaryKey: 'id' }),
		]);
		expect(
			(await changes(desired)).changes.map((change) => change.kind),
		).toEqual(['alter_column_auto_increment']);
	});

	it('refuses both auto-increment transitions without changing defaults or sequence ownership', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${SCHEMA}.plain_projects (id integer NOT NULL)`,
		);
		await pool.query(
			`CREATE TABLE ${SCHEMA}.serial_projects (id SERIAL PRIMARY KEY)`,
		);
		const plainProjects = table('plain_projects', [column('id', 'integer')]);
		const serialProjects = table(
			'serial_projects',
			[column('id', 'integer', { autoIncrement: true })],
			{ primaryKey: 'id' },
		);

		const cases = [
			{
				name: 'plain_projects',
				desired: model([
					table('plain_projects', [
						column('id', 'integer', { autoIncrement: true }),
					]),
					serialProjects,
				]),
			},
			{
				name: 'serial_projects',
				desired: model([
					plainProjects,
					table('serial_projects', [column('id', 'integer')], {
						primaryKey: 'id',
					}),
				]),
			},
		] as const;

		for (const { name, desired } of cases) {
			const diff = await changes(desired);
			expect(diff.changes.map((change) => change.kind)).toEqual([
				'alter_column_auto_increment',
			]);
			const before = (
				await pool.query(
					`SELECT column_default, pg_get_serial_sequence('${SCHEMA}.${name}', 'id') AS sequence FROM information_schema.columns WHERE table_schema = '${SCHEMA}' AND table_name = '${name}' AND column_name = 'id'`,
				)
			).rows;

			expect(() =>
				generateMigrationSQL(diff, {
					includeDestructive: false,
					schemaName: SCHEMA,
				}),
			).toThrow(
				expect.objectContaining({
					name: 'AutoIncrementTransitionUnsupportedError',
					message: expect.stringContaining(`${name}.id`),
				}),
			);
			const after = (
				await pool.query(
					`SELECT column_default, pg_get_serial_sequence('${SCHEMA}.${name}', 'id') AS sequence FROM information_schema.columns WHERE table_schema = '${SCHEMA}' AND table_name = '${name}' AND column_name = 'id'`,
				)
			).rows;
			expect(after).toEqual(before);
		}
	});

	it('does not report internal identity sequences as free-standing sequences', async () => {
		const desired = model([
			table('projects', [
				column('by_default', 'integer', { identity: 'byDefault' }),
				column('always', 'integer', { identity: 'always' }),
			]),
		]);
		await apply(desired);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('keeps the identity and the collation of a column added to a table with rows (#2404)', async () => {
		const pool = await getTestPool();
		const employees = (...columns: readonly ColumnIR[]) =>
			createPgPhysicalModel({
				mode: 'logical',
				model: model([
					table('employees', [column('id', 'integer'), ...columns], {
						primaryKey: 'id',
					}),
				]),
				schema: SCHEMA,
			});
		const live = async () =>
			createPgPhysicalModel({
				mode: 'physical',
				model: await adapter.introspect({ schema: SCHEMA }),
				schema: SCHEMA,
			});
		const catalogue = async () =>
			(
				await pool.query(
					`SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
					        a.attnotnull AS required, a.attidentity::text AS identity, c.collname::text AS collation
					   FROM pg_catalog.pg_attribute a
					   LEFT JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation
					  WHERE a.attrelid = '${SCHEMA}.employees'::pg_catalog.regclass
					    AND a.attnum > 0 AND NOT a.attisdropped
					  ORDER BY a.attnum`,
				)
			).rows;
		const code = column('code', 'text', {
			nullable: true,
			originalDbType: 'varchar(20)',
			collation: 'C',
		});
		for (const statement of generatePhysicalDDL(employees(code)))
			await pool.query(statement);
		await pool.query(
			`INSERT INTO ${SCHEMA}.employees (id, code) VALUES (1, 'a'), (2, 'B')`,
		);
		const before = await live();
		const catalogueBefore = await catalogue();

		const after = employees(
			{ ...code, originalDbType: 'text' },
			column('badge', 'integer', { identity: 'always' }),
			column('number', 'bigint', { identity: 'byDefault' }),
			column('label', 'text', { nullable: true, collation: 'C' }),
		);
		const diff = comparePhysicalSchemata(after, before);
		for (const statement of generatePhysicalMigrationSQL(diff))
			await pool.query(statement);

		expect(await catalogue()).toEqual([
			{
				name: 'id',
				type: 'integer',
				required: true,
				identity: '',
				collation: null,
			},
			{
				name: 'code',
				type: 'text',
				required: false,
				identity: '',
				collation: 'C',
			},
			{
				name: 'badge',
				type: 'integer',
				required: true,
				identity: 'a',
				collation: null,
			},
			{
				name: 'number',
				type: 'bigint',
				required: true,
				identity: 'd',
				collation: null,
			},
			{
				name: 'label',
				type: 'text',
				required: false,
				identity: '',
				collation: 'C',
			},
		]);
		await pool.query(`INSERT INTO ${SCHEMA}.employees (id) VALUES (3)`);
		expect(
			(
				await pool.query(
					`SELECT id, badge, number::integer AS number FROM ${SCHEMA}.employees ORDER BY id`,
				)
			).rows,
		).toEqual([
			{ id: 1, badge: 1, number: 1 },
			{ id: 2, badge: 2, number: 2 },
			{ id: 3, badge: 3, number: 3 },
		]);
		expect(comparePhysicalSchemata(after, await live()).changes).toEqual([]);

		for (const statement of generatePhysicalDownSQL(diff))
			await pool.query(statement);
		expect(await catalogue()).toEqual(catalogueBefore);
		expect(comparePhysicalSchemata(before, await live()).changes).toEqual([]);
	});

	it('converges emitted original and neutral PostgreSQL column types', async () => {
		const desired = model([
			table('type_fixed_points', [
				column('settings', 'json', { originalDbType: 'JSONB' }),
				column('confidence', 'number', { originalDbType: 'REAL' }),
				column('j', 'json'),
				column('n', 'number'),
			]),
		]);

		await apply(desired);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('converges defaulted sequence options and detects a changed default', async () => {
		const desired = model([], undefined, [
			{ name: 'explicit_sequence', startWith: 1, incrementBy: 1 },
			{ name: 'descending_sequence', incrementBy: -1 },
			{ name: 'minimum_sequence', minValue: 10 },
			{ name: 'default_sequence' },
		]);

		await apply(desired);
		expect((await changes(desired)).changes).toEqual([]);

		const pool = await getTestPool();
		await pool.query(`ALTER SEQUENCE ${SCHEMA}.default_sequence MAXVALUE 1000`);
		expect(
			(await changes(desired)).changes.map((change) => change.kind),
		).toEqual(['alter_sequence']);
	});

	it('#317 preserves undeclared extensions on the default PostgreSQL comparison paths', async () => {
		const administrator = await getTestPool();
		const database = `p16_${randomUUID().replaceAll('-', '')}`;
		const url = new URL(process.env.DATABASE_URL!);
		if (url.protocol === 'socket:') {
			url.searchParams.set('db', database);
		} else {
			url.pathname = `/${database}`;
			url.searchParams.delete('database');
		}
		await administrator.query(
			`CREATE DATABASE "${database}" TEMPLATE template0`,
		);
		const fixture = new Pool({ connectionString: url.toString() });
		onTestFinished(async () => {
			await fixture.end();
			await administrator.query(`DROP DATABASE "${database}"`);
		});
		expect(
			(await fixture.query('SELECT current_database() AS database')).rows,
		).toEqual([{ database }]);
		const target = 'p16_application';
		await fixture.query(
			'CREATE SCHEMA p16_application; CREATE EXTENSION pg_trgm WITH SCHEMA public;',
		);
		const inventory = () =>
			fixture.query(`
					SELECT current_database() AS database, e.extname, n.nspname AS namespace
					FROM pg_catalog.pg_extension e
					JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
					WHERE e.extname <> 'plpgsql'
				`);
		const installed = [{ database, extname: 'pg_trgm', namespace: 'public' }];
		expect((await inventory()).rows).toEqual(installed);
		const scopedAdapter = createPgAdapter(fixture);
		const physical = (model: ModelIR) =>
			createPgPhysicalModel({ mode: 'physical', model, schema: target });
		const observed = physical(
			await scopedAdapter.introspect({ schema: target }),
		);
		const declaration = (extensions: string[]) =>
			physical(
				new ModelIRImpl(
					new Map(),
					new Map(),
					undefined,
					extensions.map((name) => ({ name, schema: 'public' })),
				),
			);
		const compare = async (
			desired: PgPhysicalModel,
			options?: CompareSchemataOptions,
		) => [
			comparePhysicalSchemata(desired, observed, options),
			await comparePhysicalDatabase(scopedAdapter, desired, options),
		];

		const empty = declaration([]);
		for (const diff of await compare(empty)) {
			expect(diff).toMatchObject({ changes: [], hasDestructive: false });
			expect(generatePhysicalMigrationSQL(diff)).toEqual([]);
		}
		for (const diff of await compare(empty, {
			ignoreUnmanagedExtensions: false,
		})) {
			expect(diff).toMatchObject({
				hasDestructive: true,
				changes: [
					{
						kind: 'drop_extension',
						destructive: true,
						meta: { extension: 'pg_trgm', schema: 'public' },
					},
				],
			});
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				'DROP EXTENSION "pg_trgm";',
			]);
		}
		for (const diff of await compare(declaration(['hstore']))) {
			expect(diff.changes).toEqual([
				{
					kind: 'create_extension',
					table: '',
					destructive: false,
					details: 'Create extension "hstore"',
					meta: { extension: 'hstore', schema: 'public' },
				},
			]);
			expect(diff.hasDestructive).toBe(false);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "public";',
			]);
		}

		const directory = await mkdtemp(join(process.cwd(), '.dbsp-p16-verify-'));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const schemaFile = join(directory, 'dbsp.schema.ts');
		const verify = async (extensions: readonly string[]) => {
			await writeFile(
				schemaFile,
				`import { schema } from '@dbsp/core';
export default schema({}, undefined, undefined, { extensions: ${JSON.stringify(extensions.map((name) => ({ name, schema: 'public' })))} });`,
			);
			return executeCli(directory, [
				'verify',
				'--db',
				url.toString(),
				'--schema-name',
				target,
				'--json',
			]);
		};
		const matching = await verify([]);
		expect(matching.status, matching.stderr).toBe(0);
		expect(JSON.parse(matching.stdout)).toMatchObject({
			valid: true,
			issues: [],
			hasDestructive: false,
		});
		const missing = await verify(['hstore']);
		expect(missing.status, missing.stderr).toBe(1);
		expect(JSON.parse(missing.stdout)).toMatchObject({
			valid: false,
			issues: [
				{
					severity: 'error',
					type: 'missing_extension',
					table: '',
					message: 'Create extension "hstore"',
				},
			],
			hasDestructive: false,
		});
		expect((await inventory()).rows).toEqual(installed);
	});

	it('converges non-default GIN/GiST opclasses and INCLUDE columns', async () => {
		const pool = await getTestPool();
		await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
		const desired = model([
			table(
				'symbols',
				[column('name', 'string'), column('covered', 'string')],
				{
					indexes: [
						{
							name: 'idx_symbols_name_gin',
							columns: ['name'],
							method: 'gin',
							opclass: { name: 'gin_trgm_ops' },
						},
						{
							name: 'idx_symbols_name_gist',
							columns: ['name'],
							method: 'gist',
							opclass: { name: 'gist_trgm_ops' },
						},
						{
							name: 'idx_symbols_name_include',
							columns: ['name'],
							include: ['covered'],
						},
					],
				},
			),
		]);
		await apply(desired);
		expect((await changes(desired)).changes).toEqual([]);
	});

	it('still reports a requested opclass when the live index uses the default', async () => {
		const pool = await getTestPool();
		await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
		const liveModel = model([
			table('symbols', [column('name', 'string')], {
				indexes: [
					{
						name: 'idx_symbols_name_gin',
						columns: ['name'],
						method: 'gin',
					},
				],
			}),
		]);
		await apply(liveModel);
		const desired = model([
			table('symbols', [column('name', 'string')], {
				indexes: [
					{
						name: 'idx_symbols_name_gin',
						columns: ['name'],
						method: 'gin',
						opclass: { name: 'gin_trgm_ops' },
					},
				],
			}),
		]);
		expect(
			(await changes(desired)).changes.map((change) => change.kind),
		).toEqual(['create_index', 'drop_index']);
	});

	it('creates, retypes and drops public custom types behind homonyms on the search_path (#1664, #1680)', async () => {
		const pool = await getTestPool();
		const shadow = `${SCHEMA}_type_shadow`;
		const typedBy = (type: string): ModelIR =>
			model(
				[
					table('p1664_paints', [
						column('color', 'string', {
							originalDbType: type,
							originalDbTypeSchema: 'public',
							originalDbTypeSchemaScope: 'target',
						}),
					]),
				],
				[{ name: 'p1664_shade', schema: 'public', values: ['red'] }],
			);
		// `public` also holds the objects of other files: keep this test's own.
		const migration = async (desired: ModelIR): Promise<readonly string[]> => {
			const diff = await comparePgDatabaseSchema(adapter, desired, {
				schema: 'public',
			});
			return generateMigrationSQL(
				{
					...diff,
					changes: diff.changes.filter((change) =>
						JSON.stringify([change.table, change.details]).includes('p1664_'),
					),
				},
				{ schemaName: 'public' },
			);
		};
		const columnType = async () =>
			(
				await client.query(
					`SELECT n.nspname || '.' || t.typname AS type
					 FROM pg_attribute a
					 JOIN pg_type t ON t.oid = a.atttypid
					 JOIN pg_namespace n ON n.oid = t.typnamespace
					 WHERE a.attrelid = 'public.p1664_paints'::regclass AND a.attname = 'color'`,
				)
			).rows;
		await createSchema(shadow);
		const client = await pool.connect();
		try {
			await client.query(`
				CREATE TYPE "${shadow}".p1664_shade AS ENUM ('blue');
				CREATE DOMAIN "${shadow}".p1664_tone AS text;
				CREATE DOMAIN public.p1664_tone AS text;
				SET search_path = "${shadow}", public;
			`);
			const created = generatePhysicalDDL(
				createPgPhysicalModel({
					mode: 'logical',
					model: typedBy('p1664_shade'),
					schema: 'public',
				}),
			);
			expect(created).toEqual([
				`CREATE TYPE "public"."p1664_shade" AS ENUM ('red');`,
				'CREATE TABLE "public"."p1664_paints" (\n  "color" "public".p1664_shade NOT NULL\n);',
			]);
			for (const statement of created) await client.query(statement);
			await client.query(
				`INSERT INTO public.p1664_paints (color) VALUES ('red')`,
			);
			expect(await columnType()).toEqual([{ type: 'public.p1664_shade' }]);

			const retyped = await migration(typedBy('p1664_tone'));
			expect(retyped.map(executableSql)).toEqual([
				'ALTER TABLE "public"."p1664_paints" ALTER COLUMN "color" TYPE "public".p1664_tone;',
			]);
			for (const statement of retyped) await client.query(statement);
			expect(await columnType()).toEqual([{ type: 'public.p1664_tone' }]);
			expect(await migration(typedBy('p1664_tone'))).toEqual([]);

			const dropped = await migration(
				model([...typedBy('p1664_tone').tables.values()]),
			);
			expect(dropped.map(executableSql)).toEqual([
				'DROP TYPE "public"."p1664_shade";',
			]);
			for (const statement of dropped) await client.query(statement);
			expect(
				(
					await client.query(
						`SELECT to_regtype('public.p1664_shade')::text AS target,
						        to_regtype($1) IS NOT NULL AS homonym`,
						[`"${shadow}".p1664_shade`],
					)
				).rows,
			).toEqual([{ target: null, homonym: true }]);
		} finally {
			// Discarded, so its search_path cannot reach another test.
			client.release(true);
			await pool.query(
				'DROP TABLE IF EXISTS public.p1664_paints; DROP TYPE IF EXISTS public.p1664_shade; DROP DOMAIN IF EXISTS public.p1664_tone;',
			);
			await dropSchema(shadow);
		}
	});

	it('preserves separators in enum labels', async () => {
		const enumValues = ['a,b', 'say "hi"', 'back\\slash'];
		const desired = model(
			[
				table('catalog_names', [
					column('state', 'string', {
						originalDbType: 'catalog_status',
						originalDbTypeSchema: SCHEMA,
						originalDbTypeSchemaScope: 'target',
					}),
				]),
			],
			[{ name: 'catalog_status', schema: SCHEMA, values: enumValues }],
		);
		await apply(desired);
		const live = await adapter.introspect({ schema: SCHEMA });
		expect((await changes(desired)).changes).toEqual([]);
		expect(live.enums?.get('catalog_status')?.values).toEqual(enumValues);
	});

	describe('declared column types', () => {
		const refKey = {
			type: 'integer',
			dbType: 'int8',
			primaryKey: true,
		} as const;
		const refId = { type: 'integer', primaryKey: true } as const;
		const refs = (legacy: boolean) =>
			schema(
				{
					departments: { id: refKey },
					employees: {
						id: refId,
						department_id: ref('departments', {
							...(legacy && { type: 'integer' as const }),
							default: 7,
						}),
						note: 'text',
					},
				},
				{
					employees: {
						checkConstraints: [
							{ name: 'positive_department', expression: 'department_id > 0' },
						],
					},
				},
			);
		const refPhysical = (model: ModelIR) =>
			createPgPhysicalModel({ mode: 'logical', model, schema: SCHEMA });

		it('creates an inherited int8 reference and reads a key above the integer range', async () => {
			const authored = refs(false);
			const physical = refPhysical(authored.model);
			const ddl = generatePhysicalDDL(physical);
			expect(ddl).toEqual([
				`CREATE TABLE "${SCHEMA}"."departments" (
  "id" INT8 NOT NULL,
  CONSTRAINT "pk_departments" PRIMARY KEY ("id")
);`,
				`CREATE TABLE "${SCHEMA}"."employees" (
  "id" INTEGER NOT NULL,
  "department_id" INT8 NOT NULL DEFAULT 7,
  "note" TEXT NOT NULL,
  CONSTRAINT "pk_employees" PRIMARY KEY ("id")
);`,
				`ALTER TABLE "${SCHEMA}"."employees" ADD CONSTRAINT "fk_employees_department_id" FOREIGN KEY ("department_id") REFERENCES "${SCHEMA}"."departments" ("id");`,
				`ALTER TABLE "${SCHEMA}"."employees" ADD CONSTRAINT "positive_department" CHECK (department_id > 0);`,
				`CREATE INDEX "idx_employees_department_id" ON "${SCHEMA}"."employees" ("department_id");`,
			]);
			const pool = await getTestPool();
			for (const statement of ddl) await pool.query(statement);
			await pool.query(
				`INSERT INTO "${SCHEMA}".departments VALUES (5000000000); INSERT INTO "${SCHEMA}".employees VALUES (1, 5000000000, 'Ada')`,
			);
			const orm = createOrm({ schema: authored, adapter }).withSchema(SCHEMA);
			await expect(orm.select('employees').all()).resolves.toEqual([
				{ id: 1, department_id: 5000000000n, note: 'Ada' },
			]);
			expect(
				(await comparePhysicalDatabase(adapter, physical)).changes,
			).toEqual([]);
		});

		it('copies a UUID through a reference chain and a serial key without its sequence', async () => {
			const authored = schema({
				departments: {
					id: { type: 'string', dbType: 'uuid', primaryKey: true },
				},
				employees: { id: ref('departments', { isPrimaryKey: true }) },
				tickets: {
					id: { type: 'integer', dbType: 'serial', primaryKey: true },
				},
				assignments: {
					id: refId,
					employee_id: ref('employees'),
					ticket_id: ref('tickets', { nullable: true, default: 7 }),
				},
			});
			const physical = refPhysical(authored.model);
			const pool = await getTestPool();
			await expect(
				migratePg(pool, { physical }, { initialize: 'adopt-existing' }),
			).resolves.toMatchObject({ kind: 'applied' });
			const facts = await pool.query<{
				name: string;
				type: string;
				default_text: string | null;
			}>(
				`SELECT column_name AS name, data_type AS type, column_default AS default_text FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'assignments' ORDER BY ordinal_position`,
				[SCHEMA],
			);
			expect(facts.rows).toEqual([
				{ name: 'id', type: 'integer', default_text: null },
				{ name: 'employee_id', type: 'uuid', default_text: null },
				{ name: 'ticket_id', type: 'integer', default_text: '7' },
			]);
			expect(
				(await comparePhysicalDatabase(adapter, physical)).changes,
			).toEqual([]);
		});

		it('keeps an existing integer reference and adds a nullable inherited reference', async () => {
			const pool = await getTestPool();
			const legacy = refs(true);
			const authored = refs(false);
			const physical = refPhysical(authored.model);
			await expect(
				migratePg(
					pool,
					{ physical: refPhysical(legacy.model) },
					{ initialize: 'adopt-existing' },
				),
			).resolves.toMatchObject({ kind: 'applied' });
			await pool.query(
				`INSERT INTO "${SCHEMA}".departments VALUES (7); INSERT INTO "${SCHEMA}".employees VALUES (1, 7, 'Ada')`,
			);
			expect(
				(await comparePhysicalDatabase(adapter, physical)).changes,
			).toEqual([]);
			await expect(migratePg(pool, { physical })).resolves.toMatchObject({
				kind: 'no-drift',
			});
			const exported = await getSchemaFromDb(createPgAdapter(pool), {
				schema: SCHEMA,
			});
			expect(exported.definition.employees?.department_id).toMatchObject({
				options: { type: 'integer' },
			});
			const both = schema(
				{
					departments: authored.definition.departments,
					employees: {
						...authored.definition.employees,
						department_id: ref('departments', { as: 'department', default: 7 }),
						backup_department_id: ref('departments', {
							as: 'backup',
							nullable: true,
						}),
					},
				},
				{
					employees: {
						...authored.constraints?.employees,
						indexes: [{ columns: ['backup_department_id'] }],
					},
				},
			);
			const program = {
				physical: refPhysical(both.model),
				existingTableIndexes: 'build-in-transaction',
			} as const;
			await expect(migratePg(pool, program)).resolves.toMatchObject({
				kind: 'applied',
				applied: [
					'add_column',
					'create_index',
					'add_foreign_key',
					'validate_constraint',
				],
			});
			const stored = await pool.query<{ name: string; type: string }>(
				`SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 ORDER BY attnum`,
				[`${SCHEMA}.employees`],
			);
			expect(stored.rows).toEqual([
				{ name: 'id', type: 'integer' },
				{ name: 'department_id', type: 'integer' },
				{ name: 'note', type: 'text' },
				{ name: 'backup_department_id', type: 'bigint' },
			]);
			const orm = createOrm({ schema: both, adapter }).withSchema(SCHEMA);
			await expect(orm.select('employees').all()).resolves.toEqual([
				{ id: 1, department_id: 7, note: 'Ada', backup_department_id: null },
			]);
			await expect(migratePg(pool, program)).resolves.toMatchObject({
				kind: 'no-drift',
			});
		});

		const declaring = (
			name: string,
			columns: Readonly<Record<string, ColumnDef>>,
		) =>
			createPgPhysicalModel({
				mode: 'logical',
				model: schema({
					[name]: { id: { type: 'integer', primaryKey: true }, ...columns },
				}).model,
				schema: SCHEMA,
			});
		const compared = async (physical: PgPhysicalModel) =>
			(
				await comparePhysicalDatabase(adapter, physical, {
					ignoreUnmanagedExtensions: true,
				})
			).changes;
		const run = async (sql: string) =>
			(await getTestPool()).query(
				`SET search_path = ${SCHEMA}; ${sql}; RESET search_path`,
			);
		/** What PostgreSQL stores for each column: the type, its modifier, NOT NULL, and a sequence or another default. */
		const stored = async (name: string) =>
			(
				await (
					await getTestPool()
				).query<{ column: string; fact: string }>(
					`SELECT a.attname AS column, pg_catalog.concat_ws(' ', a.atttypid, a.atttypmod, a.attnotnull, CASE WHEN pg_catalog.pg_get_serial_sequence($1, a.attname) IS NOT NULL THEN 'sequence' WHEN a.atthasdef THEN 'default' END) AS fact
					   FROM pg_catalog.pg_attribute a
					  WHERE a.attrelid = $1::pg_catalog.regclass AND a.attnum > 0 ORDER BY a.attnum`,
					[`${SCHEMA}.${name}`],
				)
			).rows
				.slice(1)
				.map(({ fact }) => fact);
		/** The type with its modifier, and whether a sequence gives the values. */
		const splitFact = (fact: string) => {
			const [oid, modifier, , origin] = fact.split(' ');
			return [`${oid} ${modifier}`, origin];
		};
		const columnsOfItems = async () =>
			(
				await (
					await getTestPool()
				).query<{ name: string }>(
					`SELECT attname AS name FROM pg_catalog.pg_attribute WHERE attrelid = to_regclass('${SCHEMA}.items') AND attnum > 0 ORDER BY attnum`,
				)
			).rows.map(({ name }) => name);
		const migrated = async (
			physical: PgPhysicalModel,
			mode: 'apply' | 'check' = 'apply',
		) => {
			const pool = await getTestPool();
			try {
				return (
					mode === 'check'
						? await migratePg(pool, { physical }, { mode })
						: await migratePg(
								pool,
								{ physical },
								{ initialize: 'adopt-existing' },
							)
				).kind;
			} catch (error) {
				return (error as Error).message;
			}
		};
		const ofSerial = { type: 'integer', dbType: 'serial' } as const;
		const missingSequence =
			'Enable generated auto-increment for "n": its default is not the one of a serial column on a sequence that the column owns. Write an integer type without autoIncrement and without a serial word, or give the column that default';

		// biome-ignore format: one line for each family.
		const spellings = [
			'smallint', 'int2', 'integer', 'int', 'int4', 'INT4', 'pg_catalog.int4', 'pg_catalog."int4"', 'bigint', 'int8', 'pg_catalog.int8',
			'serial', 'serial4', 'SERIAL', '"serial"', 'smallserial', 'serial2', 'bigserial', 'serial8',
			'numeric', 'decimal', 'numeric(10,2)', 'numeric(10, 2)', 'decimal(10,2)', 'pg_catalog.numeric(10,2)', 'numeric(5,0)', 'numeric(5)', 'dec', 'dec(5,2)',
			'real', 'float4', 'float(10)', 'float', 'float8', 'float(53)', 'double precision',
			'varchar', 'character varying', 'varchar(20)', 'character varying(20)', 'pg_catalog.varchar(20)', 'char varying', 'char varying(20)', 'nchar varying(20)', 'national character varying(20)',
			'char', 'character', 'nchar', 'char(1)', 'char(4)', 'character(4)', 'nchar(4)', 'bpchar', 'bpchar(4)', 'pg_catalog.bpchar', '"char"', 'pg_catalog."char"', 'pg_catalog.char',
			'text', 'pg_catalog.text', 'boolean', 'bool', 'pg_catalog.bool', 'uuid', 'UUID', 'pg_catalog.uuid', 'oid', 'regdictionary', 'pg_catalog.regdictionary', 'json', 'jsonb', 'pg_catalog.jsonb', 'bytea',
			'date', 'time', 'time without time zone', 'timetz', 'time with time zone', 'timestamp', 'timestamp without time zone', 'timestamptz', 'timestamp with time zone', 'pg_catalog.timestamptz', 'timestamptz(3)', 'timestamp(3) with time zone',
			'interval', 'interval(3)', 'interval day to second', 'bit', 'bit(1)', 'bit(8)', 'varbit', 'bit varying', 'varbit(8)', 'pg_catalog.bit', '"bit"', 'int4range',
			'integer[]', 'int4[]', 'pg_catalog.int4[]', 'int8[]', 'text[]', 'varchar(20)[]', 'char[]', 'char(1)[]', '"char"[]',
			`${SCHEMA}.mood`, `"${SCHEMA}"."mood"`, `${SCHEMA}.mood[]`, `${SCHEMA}.code`, `${SCHEMA}.int4`,
		];
		/** The same type as another spelling, and still reported as a change. */
		const stillReported = [
			'"int4"',
			'"text"',
			'"varchar"(20)',
			'_int4',
			'_text',
			'pg_catalog._int4',
		];
		const createTypes = `CREATE TYPE mood AS ENUM ('a', 'b'); CREATE DOMAIN code AS varchar(20); CREATE DOMAIN int4 AS text`;

		it('says that two types are the same when PostgreSQL stores the same type (#2194, #1888)', async () => {
			const declared = [...spellings, ...stillReported];
			const columns = (types: readonly string[]) =>
				types.map((type, index) => `c${index} ${type} NOT NULL`).join(', ');
			await run(
				`${createTypes}; CREATE TABLE made (id int, ${columns(declared)}); CREATE TABLE items (id int CONSTRAINT pk_items PRIMARY KEY, ${columns(spellings)})`,
			);
			const made = await stored('made');
			const live = await stored('items');
			const silent: string[] = [];
			const reported = new Set<string>();
			for (const [index, dbType] of declared.entries()) {
				const changed = new Set(
					(
						await compared(
							declaring(
								'items',
								Object.fromEntries(
									spellings.map((_, position) => [
										`c${position}`,
										{ type: 'text', dbType },
									]),
								),
							),
						)
					).map(({ table: name, column: of, kind }) =>
						name === 'items' ? `${of} ${kind}` : undefined,
					),
				);
				const [type, generated] = splitFact(made[index]!);
				for (const [position, fact] of live.entries()) {
					const [liveType, liveGenerated] = splitFact(fact);
					for (const [same, kind] of [
						[type === liveType, 'alter_column_type'],
						[generated === liveGenerated, 'alter_column_auto_increment'],
					] as const) {
						const change = changed.has(`c${position} ${kind}`);
						if (
							same &&
							change &&
							type === liveType &&
							generated === liveGenerated
						)
							reported.add(dbType);
						if (!same && !change)
							silent.push(`${dbType} = ${spellings[position]}: ${kind}`);
					}
				}
			}
			expect(silent).toEqual([]);
			expect([...reported].sort()).toEqual(stillReported);
		}, 120_000);

		it('creates a table with each spelling and finds no difference on it afterwards', async () => {
			await run(createTypes);
			const physical = declaring(
				'items',
				Object.fromEntries(
					spellings.map((dbType, index) => [
						`c${index}`,
						{ type: 'text', dbType },
					]),
				),
			);
			expect(await migrated(physical)).toBe('applied');
			expect(await migrated(physical, 'check')).toBe('no-drift');
			expect(
				(await compared(physical)).filter(
					({ table: name }) => name === 'items',
				),
			).toEqual([]);
			expect(await migrated(physical)).toBe('no-drift');
			await run(
				`CREATE TABLE made (id int, ${spellings.map((type, index) => `c${index} ${type} NOT NULL`).join(', ')})`,
			);
			expect(await stored('items')).toEqual(await stored('made'));
		});

		it('keeps a bit column without a length when it is read and created again, and tells it from bit (#1888)', async () => {
			await run(
				'CREATE TABLE items (id int CONSTRAINT pk_items PRIMARY KEY, c "bit" NOT NULL)',
			);
			await run("INSERT INTO items VALUES (1, B'1010')");
			const read = await adapter.introspect({ schema: SCHEMA });
			expect(
				(
					await compared(
						declaring('items', { c: { type: 'string', dbType: 'bit(1)' } }),
					)
				).map(({ details }) => details),
			).toEqual(['Change type of "c" from "bit" to bit(1)']);
			expect(
				await migrated(
					declaring('items', { c: { type: 'string', dbType: 'bit' } }),
				),
			).toBe('declared adoption for items refuses live shape mismatch');
			const copy = createPgPhysicalModel({
				mode: 'logical',
				model: read,
				schema: 'schema_copy',
			});
			expect(
				generatePhysicalDDL(copy).filter((sql) =>
					sql.startsWith('CREATE TABLE'),
				),
			).toEqual([
				'CREATE TABLE "schema_copy"."items" (\n  "id" INT4 NOT NULL,\n  "c" "bit" NOT NULL,\n  CONSTRAINT "pk_items" PRIMARY KEY ("id")\n);',
			]);
		});

		it('refuses a serial column over a column without a sequence, until one of the two changes (#2194)', async () => {
			const items =
				'CREATE TABLE items (id int CONSTRAINT pk_items PRIMARY KEY, n int NOT NULL)';
			await run(items);
			const serial = declaring('items', { n: ofSerial });
			expect(
				(await compared(serial)).map(({ kind, details }) => [kind, details]),
			).toEqual([['alter_column_auto_increment', missingSequence]]);
			expect(await migrated(serial)).toBe(
				`declared adoption for items refuses live shape mismatch; ${missingSequence}`,
			);

			// The declaration gives way.
			expect(await migrated(declaring('items', { n: 'integer' }))).toBe(
				'applied',
			);
			expect(await migrated(serial, 'check')).toBe(
				`converge refuses change alter_column_auto_increment; items: ${missingSequence}`,
			);

			// The database gives way, with the statements of the upgrading guide.
			const repair = `BEGIN;
				LOCK TABLE items IN ACCESS EXCLUSIVE MODE;
				CREATE SEQUENCE items_n_seq AS integer OWNED BY items.n;
				SELECT setval('items_n_seq', GREATEST(max(n)::bigint, 0) + 1, false) FROM items;
				ALTER TABLE items ALTER COLUMN n SET DEFAULT nextval('items_n_seq');
				COMMIT`;
			const pool = await getTestPool();
			for (const [values, next] of [
				['(1, 2147483647)', undefined],
				['(1, -1)', 1],
				['(1, 7)', 8],
				[undefined, 1],
			] as const) {
				await run(
					'ALTER TABLE items ALTER COLUMN n DROP DEFAULT; DROP SEQUENCE IF EXISTS items_n_seq; TRUNCATE items',
				);
				if (values !== undefined)
					await run(`INSERT INTO items VALUES ${values}`);
				if (next === undefined) {
					const client = await pool.connect();
					try {
						await expect(
							client.query(`SET search_path = ${SCHEMA}; ${repair}`),
						).rejects.toMatchObject({ code: '22003' });
					} finally {
						client.release(true);
					}
					expect(await stored('items')).toEqual(['23 -1 t']);
					continue;
				}
				await run(repair);
				expect(await migrated(serial, 'check')).toBe('no-drift');
				await run('INSERT INTO items (id) VALUES (2)');
				expect(
					(await pool.query(`SELECT n FROM ${SCHEMA}.items WHERE id = 2`)).rows,
				).toEqual([{ n: next }]);
			}
			const live = await adapter.introspect({ schema: SCHEMA });
			expect(live.getTable('items')?.columns[1]).toMatchObject({
				name: 'n',
				autoIncrement: true,
			});

			// The sequence exists and the default is lost: its counter never goes back.
			for (const [given, values, next] of [
				[`setval('items_n_seq', 100)`, '(1, 20)', 101],
				[`setval('items_n_seq', 5)`, '(1, 20)', 21],
				[`setval('items_n_seq', 20)`, '(1, 20)', 21],
				[`setval('items_n_seq', 1, false)`, '(1, 1)', 2],
				[`setval('items_n_seq', 1, false)`, '(1, -3)', 1],
				[`setval('items_n_seq', 7)`, undefined, 8],
			] as const) {
				await run(
					`ALTER TABLE items ALTER COLUMN n DROP DEFAULT; TRUNCATE items; SELECT ${given}`,
				);
				if (values !== undefined)
					await run(`INSERT INTO items VALUES ${values}`);
				expect(await migrated(serial, 'check')).toBe(
					`converge refuses change alter_column_auto_increment; items: ${missingSequence}`,
				);
				await run(`BEGIN;
					LOCK TABLE items IN ACCESS EXCLUSIVE MODE;
					SELECT setval('items_n_seq', max(n)) FROM items HAVING max(n) >= (SELECT last_value FROM items_n_seq);
					ALTER TABLE items ALTER COLUMN n SET DEFAULT nextval('items_n_seq');
					COMMIT`);
				expect(await migrated(serial, 'check')).toBe('no-drift');
				await run('INSERT INTO items (id) VALUES (2)');
				expect(
					(await pool.query(`SELECT n FROM ${SCHEMA}.items WHERE id = 2`)).rows,
				).toEqual([{ n: next }]);
			}
		});

		it.each([
			['DEFAULT 1', 'the column has a constant default'],
			[
				`DEFAULT nextval('${SCHEMA}.shared')`,
				'the sequence belongs to no column',
			],
		])(
			'refuses a serial column over "n int NOT NULL %s": %s (#2194)',
			async (live) => {
				await run(
					`CREATE SEQUENCE shared; CREATE TABLE items (id int CONSTRAINT pk_items PRIMARY KEY, n int NOT NULL ${live})`,
				);
				const serial = declaring('items', { n: ofSerial });
				expect(
					(await compared(serial))
						.filter(({ table: name }) => name === 'items')
						.map(({ details }) => details),
				).toEqual([missingSequence]);
				expect(await migrated(serial)).toBe(
					`declared adoption for items refuses live shape mismatch; ${missingSequence}`,
				);
			},
		);

		describe.each([
			ofSerial,
			{ type: 'integer', autoIncrement: true },
		] as const)(
			'where the name of the sequence of %j is taken (#2194)',
			(n) => {
				const id = { type: 'integer', primaryKey: true } as const;
				const named = (
					tables: Readonly<Record<string, Readonly<Record<string, ColumnDef>>>>,
					constraints?: Parameters<typeof schema>[1],
					sequences?: Readonly<Record<string, object>>,
				) =>
					createPgPhysicalModel({
						mode: 'logical',
						model: schema(
							tables,
							constraints,
							undefined,
							sequences && { sequences },
						).model,
						schema: SCHEMA,
					});
				const sequenceOfItems = async () =>
					(
						await (
							await getTestPool()
						).query<{ name: string }>(
							`SELECT replace(pg_get_serial_sequence('${SCHEMA}.items', 'n'), '${SCHEMA}.', '') AS name`,
						)
					).rows[0]?.name;

				it('creates and keeps a table that comes after a table of that name', async () => {
					const physical = named({ items_n_seq: { id }, items: { id, n } });
					expect(await migrated(physical)).toBe('applied');
					expect(await sequenceOfItems()).toBe('items_n_seq1');
					expect(await compared(physical)).toEqual([]);
					expect(await migrated(physical, 'check')).toBe('no-drift');
				});

				it('creates a table beside a declared sequence of that name', async () => {
					const physical = named({ items: { id, n } }, undefined, {
						items_n_seq: {},
					});
					for (const sql of generatePhysicalDDL(physical)) await run(sql);
					expect(await sequenceOfItems()).toBe('items_n_seq1');
					expect(await compared(physical)).toEqual([]);
				});

				it('keeps a table made after an index of that name, and cannot make the index after it', async () => {
					const physical = named(
						{ notes: { id }, items: { id, n } },
						{ notes: { indexes: [{ name: 'items_n_seq', columns: ['id'] }] } },
					);
					const statements = generatePhysicalDDL(physical);
					await run(statements[0]!);
					await run(statements[1]!);
					await expect(run(statements[2]!)).rejects.toMatchObject({
						code: '42P07',
					});
					await (await getTestPool()).query('RESET search_path');

					await run('DROP TABLE items');
					await run(statements[2]!);
					await run(statements[1]!);
					expect(await sequenceOfItems()).toBe('items_n_seq1');
					expect(await compared(physical)).toEqual([]);
					expect(await migrated(physical)).toBe('applied');
					expect(await migrated(physical, 'check')).toBe('no-drift');
				});
			},
		);

		it.each([
			['_int4', 'integer[]', 'integer[]'],
			['"varchar"(20)', 'varchar(20)', 'character varying(20)'],
		])(
			'says what to write in place of %s: %s (#1888)',
			async (dbType, plain, live) => {
				const physical = declaring('items', { n: { type: 'text', dbType } });
				const advice = `For the built-in type, write ${plain}`;
				expect(await migrated(physical)).toBe(
					`generated table items structural postcondition differs at columns[1].type: value mismatch (values redacted). ${advice}`,
				);
				expect(await columnsOfItems()).toEqual([]);

				const ids = declaring('items', {});
				expect(await migrated(ids)).toBe('applied');
				const added = { type: 'text', dbType, nullable: true } as const;
				expect(await migrated(declaring('items', { n: added }))).toBe(
					`generated column n type postcondition differs. ${advice}`,
				);
				expect(await columnsOfItems()).toEqual(['id']);

				await run(
					`CREATE TABLE notes (id int CONSTRAINT pk_notes PRIMARY KEY, n ${plain} NOT NULL)`,
				);
				const notes = (type: string) =>
					declaring('notes', { n: { type: 'text', dbType: type } });
				const detail = `Change type of "n" from ${live} to ${dbType}. ${advice}`;
				expect(
					(await compared(notes(dbType)))
						.filter(({ table: name }) => name === 'notes')
						.map(({ details }) => details),
				).toEqual([detail]);
				expect(await migrated(notes(dbType))).toBe(
					`declared adoption for notes refuses live shape mismatch; ${detail}`,
				);
				expect(await migrated(notes(plain))).toBe('applied');
				expect(await migrated(notes(dbType), 'check')).toBe(
					`converge refuses change alter_column_type; notes: ${detail}`,
				);
			},
		);

		it('refuses to adopt a bpchar column of any length declared as char, which holds one character (#1888)', async () => {
			await run(
				'CREATE TABLE items (id int CONSTRAINT pk_items PRIMARY KEY, n bpchar NOT NULL)',
			);
			const physical = declaring('items', {
				n: { type: 'string', dbType: 'char' },
			});
			expect((await compared(physical)).map(({ details }) => details)).toEqual([
				'Change type of "n" from bpchar to char',
			]);
			expect(await migrated(physical)).toBe(
				'declared adoption for items refuses live shape mismatch',
			);
		});
	});
});
