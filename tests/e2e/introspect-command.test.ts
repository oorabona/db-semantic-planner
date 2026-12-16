import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	comparePgDatabaseSchema,
	compareSchemata,
	createPgPhysicalModel,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import {
	createOrm,
	eq,
	getSchemaFromDb,
	ModelIRImpl,
	ref,
	schema,
} from '@dbsp/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { introspectCommand } from '../../packages/cli/src/commands/introspect.js';
import { loadSchema } from '../../packages/cli/src/utils/schema-loader.js';
import {
	createBlogSchema,
	createPgsqlAdapterForSchema,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const schemas: string[] = [];
const directories: string[] = [];
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

function testSchema(): string {
	return `introspect_command_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function schemaStatements(statements: readonly string[]): string[] {
	// The PostgreSQL test image installs database-wide extensions before the fixture runs.
	return statements.filter(
		(statement) => !statement.startsWith('CREATE EXTENSION IF NOT EXISTS '),
	);
}

afterEach(async () => {
	for (const schema of schemas.splice(0)) await dropSchema(schema);
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

describe('dbsp introspect', { concurrent: false }, () => {
	async function exportCatalog(source: string, casing = 'preserve') {
		const url = process.env.DATABASE_URL;
		if (!url) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(
			join(repositoryRoot, '.dbsp-introspect-command-'),
		);
		directories.push(directory);
		const output = join(directory, 'dbsp.schema.ts');
		await introspectCommand.parseAsync(
			[
				'--db',
				url,
				'--schema-name',
				source,
				'--db-casing',
				casing,
				'--out',
				output,
			],
			{ from: 'user' },
		);
		return { ...(await loadSchema(output)), output };
	}

	async function typecheckExport(output: string, consumer: string) {
		const path = join(output, '../consumer.ts');
		await writeFile(
			path,
			`import { dbSchema } from './dbsp.schema.js';\n${consumer}`,
		);
		execFileSync(
			process.execPath,
			[
				join(repositoryRoot, 'node_modules/typescript/bin/tsc'),
				'--ignoreConfig',
				'--noEmit',
				'--strict',
				'--skipLibCheck',
				'--target',
				'ES2022',
				'--module',
				'NodeNext',
				path,
			],
			{ encoding: 'utf8' },
		);
	}

	async function emptySchema() {
		const name = testSchema();
		schemas.push(name);
		await createSchema(name);
		return name;
	}

	it('exports a singleton shared primary-key inverse and keeps hierarchical children as an array (#1359)', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parents (id integer PRIMARY KEY);
			CREATE TABLE "${source}".child (id integer PRIMARY KEY REFERENCES "${source}".parents);
			CREATE TABLE "${source}".nodes (id integer PRIMARY KEY, parent_id integer REFERENCES "${source}".nodes);
			INSERT INTO "${source}".parents VALUES (1), (2);
			INSERT INTO "${source}".child VALUES (1);
			INSERT INTO "${source}".nodes VALUES (1, NULL), (2, 1), (3, 1);
		`);
		const loaded = await exportCatalog(source);
		expect(loaded.model.getRelationsFrom('parents')).toEqual([
			expect.objectContaining({
				name: 'id_child',
				type: 'hasOne',
				target: 'child',
			}),
		]);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model: loaded.model, adapter }).withSchema(source);
		expect(
			await orm.select('parents').orderBy('id').include('id_child').execute(),
		).toEqual([
			{ id: 1, id_child: { id: 1 } },
			{ id: 2, id_child: null },
		]);
		expect(
			await orm
				.select('nodes')
				.where(eq('id', 1))
				.include('children')
				.execute(),
		).toEqual([
			{
				id: 1,
				parent_id: null,
				children: [
					{ id: 2, parent_id: 1 },
					{ id: 3, parent_id: 1 },
				],
			},
		]);
		await typecheckExport(
			loaded.output,
			`
const child = dbSchema.tables.parents.child._type;
const children: readonly unknown[] = dbSchema.tables.nodes.children._type;
type ChildIsSingleton = NonNullable<typeof child> extends readonly unknown[] ? false : true;
const singleton: ChildIsSingleton = true;
void children;
void singleton;
// @ts-expect-error The export exposes the real child accessor.
void dbSchema.tables.parents.childs;
`,
		);
	});

	it('recreates a SERIAL foreign-key primary key, preserving deferred timing (#1367)', async () => {
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parents (id integer PRIMARY KEY);
			CREATE TABLE "${source}".shared (
				id integer NOT NULL,
				parent_id SERIAL PRIMARY KEY REFERENCES "${source}".parents DEFERRABLE INITIALLY DEFERRED
			);
		`);
		const loaded = await exportCatalog(source);
		expect(loaded.model.getTable('shared')?.primaryKey).toBe('parent_id');
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: loaded.model,
			schema: target,
		});
		for (const statement of generateDDL(desired)) await pool.query(statement);
		const facts = await pool.query(
			`SELECT contype, pg_get_constraintdef(oid) AS definition FROM pg_constraint
			 WHERE conrelid = $1::regclass AND contype IN ('p', 'f', 'u') ORDER BY contype`,
			[`${target}.shared`],
		);
		expect(facts.rows).toEqual([
			{
				contype: 'f',
				definition: `FOREIGN KEY (parent_id) REFERENCES ${target}.parents(id) DEFERRABLE INITIALLY DEFERRED`,
			},
			{ contype: 'p', definition: 'PRIMARY KEY (parent_id)' },
		]);
		expect(
			(
				await pool.query(
					"SELECT pg_get_serial_sequence($1, 'parent_id') AS name",
					[`${target}.shared`],
				)
			).rows,
		).toEqual([{ name: `${target}.shared_parent_id_seq` }]);
		const authored = await exportCatalog(source, 'snake_case');
		await typecheckExport(
			authored.output,
			'void dbSchema.tables.shared.parent;',
		);
	});

	it('requires the FK alias when two constraints use one column to reference different keys of the same table', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY, code integer UNIQUE NOT NULL);
			CREATE TABLE "${source}".pair (
				id integer PRIMARY KEY, key integer NOT NULL,
				CONSTRAINT pair_by_id FOREIGN KEY (key) REFERENCES "${source}".parent(id),
				CONSTRAINT pair_by_code FOREIGN KEY (key) REFERENCES "${source}".parent(code)
			);
			INSERT INTO "${source}".parent VALUES (1, 2), (2, 1);
			INSERT INTO "${source}".pair VALUES (1, 1);
		`);
		const { model } = await exportCatalog(source);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model, adapter }).withSchema(source);
		expect(() => orm.select('pair').include('parent').plan()).toThrow(
			expect.objectContaining({
				name: 'AmbiguousRelationError',
				options: expect.arrayContaining(['key_ref', 'key_ref2']),
			}),
		);
		expect(await orm.select('pair').include('key_ref').execute()).toEqual([
			{ id: 1, key: 1, key_ref: { id: 2, code: 1 } },
		]);
		expect(await orm.select('pair').include('key_ref2').execute()).toEqual([
			{ id: 1, key: 1, key_ref2: { id: 1, code: 2 } },
		]);
	});

	it('keeps table-level inverse collections when only the DSL infers a primary key', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${source}".owner (id integer PRIMARY KEY);
			CREATE TABLE "${source}".duplicate (
				id integer, payload integer,
				FOREIGN KEY (id) REFERENCES "${source}".parent(id),
				FOREIGN KEY (id) REFERENCES "${source}".owner(id)
			);
			INSERT INTO "${source}".parent VALUES (1);
			INSERT INTO "${source}".owner VALUES (1);
			INSERT INTO "${source}".duplicate VALUES (1, 10), (1, 20);
		`);
		const { model } = await exportCatalog(source);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model, adapter }).withSchema(source);
		for (const table of ['parent', 'owner']) {
			expect(model.getRelationsFrom(table)).toEqual([
				expect.objectContaining({ name: 'id_duplicate', type: 'hasMany' }),
			]);
			expect(await orm.select(table).include('id_duplicate').execute()).toEqual(
				[
					{
						id: 1,
						id_duplicate: expect.arrayContaining([
							{ id: 1, payload: 10 },
							{ id: 1, payload: 20 },
						]),
					},
				],
			);
		}
	});

	it('reserves the table shortcut when the catalog has FKs in both directions', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".owner (id integer PRIMARY KEY, thing_id integer);
			CREATE TABLE "${source}".thing (
				id integer PRIMARY KEY, owner_id integer REFERENCES "${source}".owner
			);
			ALTER TABLE "${source}".owner ADD FOREIGN KEY (thing_id) REFERENCES "${source}".thing;
			INSERT INTO "${source}".owner VALUES (1, NULL), (2, NULL);
			INSERT INTO "${source}".thing VALUES (10, 1), (20, 2);
			UPDATE "${source}".owner SET thing_id = 20 WHERE id = 1;
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model, adapter }).withSchema(source);
		expect(dbSchema.tables.owner.thing).toBeUndefined();
		const owner = orm.select('owner').where(eq('id', 1));
		expect(() => owner.include('thing').plan()).toThrow('Ambiguous relation');
		expect(
			await owner.include('thing_ref').include('owner_thing').execute(),
		).toEqual([
			{
				id: 1,
				thing_id: 20,
				thing_ref: { id: 20, owner_id: 2 },
				owner_thing: [{ id: 10, owner_id: 1 }],
			},
		]);
	});

	it('preserves hierarchy names when a second FK would claim the children alias', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".owner (id integer PRIMARY KEY);
			CREATE TABLE "${source}".nodes (
				id integer PRIMARY KEY,
				parent_id integer CONSTRAINT z_self REFERENCES "${source}".nodes,
				children_id integer CONSTRAINT a_owner REFERENCES "${source}".owner
			);
			INSERT INTO "${source}".owner VALUES (7);
			INSERT INTO "${source}".nodes VALUES (1, NULL, 7), (2, 1, NULL);
		`);
		const { model } = await exportCatalog(source);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model, adapter }).withSchema(source);
		expect(
			await orm
				.select('nodes')
				.where(eq('id', 1))
				.include('children')
				.include('children_ref')
				.execute(),
		).toEqual([
			{
				id: 1,
				parent_id: null,
				children_id: 7,
				children: [{ id: 2, parent_id: 1, children_id: null }],
				children_ref: { id: 7 },
			},
		]);
	});

	it('allocates an FK alias that remains reachable through a relation proxy', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".owner (id integer PRIMARY KEY);
			CREATE TABLE "${source}".thing (
				id integer PRIMARY KEY, _type_id integer REFERENCES "${source}".owner
			);
			CREATE TABLE "${source}".note (
				id integer PRIMARY KEY, thing_id integer REFERENCES "${source}".thing
			);
			INSERT INTO "${source}".owner VALUES (1);
			INSERT INTO "${source}".thing VALUES (2, 1);
			INSERT INTO "${source}".note VALUES (3, 2);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model, adapter }).withSchema(source);
		expect(dbSchema.tables.note.thing._type_ref).toBeDefined();
		expect(await orm.select('thing').include('_type_ref').execute()).toEqual([
			{ id: 2, _type_id: 1, _type_ref: { id: 1 } },
		]);
	});

	it('allocates separate navigations for authored named table-level FKs', async () => {
		const target = await emptySchema();
		const pool = await getTestPool();
		const declaration = schema(
			{
				owner: { id: 'integer' },
				links: { id: 'integer', owner: 'integer', backup_owner: 'integer' },
			},
			{
				links: {
					foreignKeys: [
						ref('owner', { columns: ['owner'], name: 'primary_owner' }),
						ref('owner', { columns: ['backup_owner'], name: 'other_owner' }),
					],
				},
			},
		);
		for (const statement of generateDDL(
			createPgPhysicalModel({
				mode: 'logical',
				model: declaration.model,
				schema: target,
			}),
		))
			await pool.query(statement);
		await pool.query(`
			INSERT INTO "${target}".owner VALUES (1), (2);
			INSERT INTO "${target}".links VALUES (3, 1, 2);
		`);
		const adapter = await createPgsqlAdapterForSchema(target);
		const orm = createOrm({ model: declaration.model, adapter }).withSchema(
			target,
		);
		expect(
			await orm
				.select('links')
				.include('owner_ref')
				.include('backup_owner_ref')
				.execute(),
		).toEqual([
			{
				id: 3,
				owner: 1,
				backup_owner: 2,
				owner_ref: { id: 1 },
				backup_owner_ref: { id: 2 },
			},
		]);
		expect(
			await orm
				.select('owner')
				.where(eq('id', 2))
				.include('backup_owner_ref_links')
				.execute(),
		).toEqual([
			{ id: 2, backup_owner_ref_links: [{ id: 3, owner: 1, backup_owner: 2 }] },
		]);
		expect(() => orm.select('owner').include('links').plan()).toThrow(
			expect.objectContaining({
				name: 'AmbiguousRelationError',
				options: expect.arrayContaining([
					'owner_ref_links',
					'backup_owner_ref_links',
				]),
			}),
		);
	});

	it('keeps canonical navigations when two foreign keys target the same table (#1368)', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parents (id integer PRIMARY KEY);
			CREATE TABLE "${source}".multi (
				id integer PRIMARY KEY,
				billed_to SERIAL REFERENCES "${source}".parents,
				recipient integer REFERENCES "${source}".parents
			);
			INSERT INTO "${source}".parents VALUES (1), (2);
			INSERT INTO "${source}".multi VALUES (3, 1, 2);
			CREATE TABLE "${source}".owners (id integer PRIMARY KEY);
			CREATE TABLE "${source}".parent_with_owner (
				id integer PRIMARY KEY, owner_registrations integer REFERENCES "${source}".owners
			);
			CREATE TABLE "${source}".registrations (
				owner_id SERIAL REFERENCES "${source}".parent_with_owner
			);
			INSERT INTO "${source}".owners VALUES (4);
			INSERT INTO "${source}".parent_with_owner VALUES (5, 4);
			INSERT INTO "${source}".registrations VALUES (5), (5);
		`);
		const { model } = await exportCatalog(source);
		const adapter = await createPgsqlAdapterForSchema(source);
		const orm = createOrm({ model, adapter }).withSchema(source);
		expect(() => orm.select('parents').include('multi').plan()).toThrow(
			expect.objectContaining({
				options: expect.arrayContaining(['billed_to_multi', 'recipient_multi']),
			}),
		);
		expect(() => orm.select('multi').include('parents').plan()).toThrow(
			expect.objectContaining({
				options: expect.arrayContaining(['billed_to_ref', 'recipient_ref']),
			}),
		);
		expect(
			await orm
				.select('multi')
				.include('billed_to_ref')
				.include('recipient_ref')
				.execute(),
		).toEqual([
			{
				id: 3,
				billed_to: 1,
				recipient: 2,
				billed_to_ref: { id: 1 },
				recipient_ref: { id: 2 },
			},
		]);
		expect(model.getRelationsFrom('parent_with_owner')).toMatchObject([
			{ name: 'owner_registrations_ref', type: 'belongsTo', target: 'owners' },
			{
				name: 'owner_registrations_ref2',
				type: 'hasMany',
				target: 'registrations',
			},
		]);
		expect(
			await orm
				.select('parent_with_owner')
				.include('owner_registrations_ref')
				.include('owner_registrations_ref2')
				.execute(),
		).toEqual([
			{
				id: 5,
				owner_registrations: 4,
				owner_registrations_ref: { id: 4 },
				owner_registrations_ref2: [{ owner_id: 5 }, { owner_id: 5 }],
			},
		]);
	});

	it('retains the exact quoted name in exported creation DDL and SQL', async () => {
		const source = await emptySchema();
		const ddlTarget = await emptySchema();
		const migrationTarget = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${source}".child (
				id integer PRIMARY KEY, parent_id integer,
				CONSTRAINT "billing 'link""x" FOREIGN KEY (parent_id) REFERENCES "${source}".parent(id)
			);
		`);
		const loaded = await exportCatalog(source);
		expect(loaded.model.getTable('child')?.foreignKeys).toMatchObject([
			{
				name: 'billing \'link"x',
				columns: ['parent_id'],
				references: { table: 'parent', columns: ['id'] },
			},
		]);
		const desired = (schema: string) =>
			createPgPhysicalModel({
				mode: 'logical',
				model: loaded.model,
				schema,
				fkAutoIndex: false,
			});
		const empty = createPgPhysicalModel({
			mode: 'physical',
			model: new ModelIRImpl(new Map(), new Map()),
			schema: migrationTarget,
		});
		const diff = compareSchemata(desired(migrationTarget), empty);
		for (const [target, sql] of [
			[ddlTarget, generateDDL(desired(ddlTarget))],
			[migrationTarget, generateMigrationSQL(diff)],
		] as const) {
			for (const statement of sql) await pool.query(statement);
			expect(
				(
					await pool.query(
						`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
						[`${target}.child`],
					)
				).rows,
			).toEqual([{ conname: 'billing \'link"x' }]);
		}
		for (const statement of generateDownSQL(diff)) await pool.query(statement);
		expect(
			(
				await pool.query('SELECT to_regclass($1) AS table_name', [
					`${migrationTarget}.child`,
				])
			).rows,
		).toEqual([{ table_name: null }]);
	});

	it.each(['PRIMARY KEY', ''])(
		'leaves the output intact when an exported FK claims the fabricated PK address (source id %s)',
		async (primaryKey) => {
			const source = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${source}".child (
				id integer ${primaryKey}, parent_id integer,
				CONSTRAINT pk_child FOREIGN KEY (parent_id) REFERENCES "${source}".parent(id)
			);
		`);
			const directory = await mkdtemp(
				join(repositoryRoot, '.dbsp-introspect-command-'),
			);
			directories.push(directory);
			const output = join(directory, 'dbsp.schema.ts');
			await writeFile(output, 'sentinel\n');
			const report = vi.spyOn(console, 'error');
			const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
				throw new Error('introspect refused');
			});
			try {
				await expect(
					introspectCommand.parseAsync(
						[
							'--db',
							process.env.DATABASE_URL!,
							'--schema-name',
							source,
							'--db-casing',
							'preserve',
							'--out',
							output,
						],
						{ from: 'user' },
					),
				).rejects.toThrow('introspect refused');
				expect(exit).toHaveBeenCalledWith(1);
				expect(report).toHaveBeenCalledWith(
					expect.stringMatching(
						/pk_child.*foreign key child\.parent_id.*primary key child/,
					),
				);
				expect(await readFile(output, 'utf8')).toBe('sentinel\n');
			} finally {
				report.mockRestore();
				exit.mockRestore();
			}
		},
	);

	it('validates UTF-8 byte length and refuses conflicting explicit and allocated FK addresses', async () => {
		const target = await emptySchema();
		const pool = await getTestPool();
		const definition = (name: string) =>
			({
				parent: { id: 'integer' },
				child: { id: 'integer', parent_id: ref('parent', { name }) },
			}) as const;
		const desired = (name: string) =>
			createPgPhysicalModel({
				mode: 'logical',
				model: schema(definition(name)).model,
				schema: target,
				fkAutoIndex: false,
			});
		const valid = `${'é'.repeat(31)}x`;
		for (const statement of generateDDL(desired(valid)))
			await pool.query(statement);
		expect(
			(
				await pool.query(
					`SELECT conname, octet_length(conname) AS bytes FROM pg_constraint
			 WHERE conrelid = $1::regclass AND contype = 'f'`,
					[`${target}.child`],
				)
			).rows,
		).toEqual([{ conname: valid, bytes: 63 }]);
		for (const invalid of ['', '\0', 'é'.repeat(32)]) {
			expect(() => desired(invalid)).toThrow(
				'Invalid PostgreSQL catalog identifier',
			);
		}
		const conflict = (name?: string) =>
			schema(
				{
					parent: { id: 'integer' },
					other: { id: 'integer' },
					child: { id: 'integer', parent_id: 'integer' },
				},
				{
					child: {
						foreignKeys: [
							ref('parent', {
								columns: ['parent_id'],
								...(name === undefined ? {} : { name }),
							}),
							ref('other', { columns: ['parent_id'] }),
						],
					},
				},
			);
		for (const name of [undefined, 'fk_child_parent_id']) {
			expect(() =>
				createPgPhysicalModel({
					mode: 'logical',
					model: conflict(name).model,
					schema: target,
				}),
			).toThrow(/fk_child_parent_id.*parent\.id.*other\.id/);
		}
	});

	it('reloads and recreates both named foreign keys sharing a column (#1360)', async () => {
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parents (id integer PRIMARY KEY);
			CREATE TABLE "${source}".guardians (id integer PRIMARY KEY);
			CREATE TABLE "${source}".both (
				id integer PRIMARY KEY REFERENCES "${source}".parents
					ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
					REFERENCES "${source}".guardians
			);
		`);
		const loaded = await exportCatalog(source);
		expect(loaded.model.getTable('both')?.foreignKeys).toMatchObject([
			{
				name: 'both_id_fkey',
				columns: ['id'],
				references: { table: 'parents', columns: ['id'] },
				onDelete: 'CASCADE',
				deferred: true,
			},
			{
				name: 'both_id_fkey1',
				columns: ['id'],
				references: { table: 'guardians', columns: ['id'] },
			},
		]);
		const model = createPgPhysicalModel({
			mode: 'logical',
			model: loaded.model,
			schema: target,
		});
		for (const statement of generateDDL(model)) await pool.query(statement);
		const facts = await pool.query(
			`SELECT conname, confrelid = $2::regclass AS parent,
			        confrelid = $3::regclass AS guardian,
			        confdeltype, condeferred
			   FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'
			   ORDER BY conname`,
			[`${target}.both`, `${target}.parents`, `${target}.guardians`],
		);
		expect(facts.rows).toEqual([
			{
				conname: 'both_id_fkey',
				parent: true,
				guardian: false,
				confdeltype: 'c',
				condeferred: true,
			},
			{
				conname: 'both_id_fkey1',
				parent: false,
				guardian: true,
				confdeltype: 'a',
				condeferred: false,
			},
		]);
		const adapter = await createPgsqlAdapterForSchema(source);
		const observed = createPgPhysicalModel({
			mode: 'physical',
			model: await adapter.introspect({ schema: source }),
			schema: source,
			fkAutoIndex: false,
		});
		const sameSchema = createPgPhysicalModel({
			mode: 'logical',
			model: loaded.model,
			schema: source,
			fkAutoIndex: false,
		});
		expect(
			compareSchemata(sameSchema, observed, { ignoreUnmanagedExtensions: true })
				.changes,
		).toEqual([]);
	});

	it('refuses exported named FK replacement before rendering SQL and preserves the CHECK', async () => {
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${source}".child (
				id integer PRIMARY KEY, parent_id integer,
				CONSTRAINT fk_child_parent_id FOREIGN KEY (parent_id)
					REFERENCES "${source}".parent(id) ON DELETE CASCADE
			);
			CREATE TABLE "${target}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${target}".child (
				id integer PRIMARY KEY, parent_id integer,
				CONSTRAINT actual_fk FOREIGN KEY (parent_id)
					REFERENCES "${target}".parent(id) ON DELETE RESTRICT,
				CONSTRAINT fk_child_parent_id CHECK (id > 0)
			);`);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: (await exportCatalog(source)).model,
			schema: target,
			fkAutoIndex: false,
		});
		const adapter = await createPgsqlAdapterForSchema(target);
		const observed = createPgPhysicalModel({
			mode: 'physical',
			model: await adapter.introspect({ schema: target }),
			schema: target,
			fkAutoIndex: false,
		});
		const constraints = () =>
			pool.query(
				`SELECT oid::text, conname, pg_get_constraintdef(oid) AS definition
			   FROM pg_constraint WHERE conrelid = $1::regclass AND contype IN ('f', 'c')
			   ORDER BY conname`,
				[`${target}.child`],
			);
		const before = await constraints();
		expect(before.rows).toEqual([
			{
				oid: expect.any(String),
				conname: 'actual_fk',
				definition: `FOREIGN KEY (parent_id) REFERENCES ${target}.parent(id) ON DELETE RESTRICT`,
			},
			{
				oid: expect.any(String),
				conname: 'fk_child_parent_id',
				definition: 'CHECK ((id > 0))',
			},
		]);
		for (const render of [generateMigrationSQL, generateDownSQL]) {
			expect(() =>
				render(
					compareSchemata(desired, observed, {
						ignoreUnmanagedExtensions: true,
					}),
				),
			).toThrow(/replacement.*fk_child_parent_id/i);
		}
		expect((await constraints()).rows).toEqual(before.rows);
	});

	it.each([
		['retiming', 'parent_id', 'parent', 'old_fk', 'old_fk', true],
		['the same address', 'other_id', 'other', 'old_fk', 'old_fk', false],
		['the same local vector', 'parent_id', 'other', 'new_fk', 'old_fk', false],
		[
			'the existing-table migration address',
			'other_id',
			'other',
			'new_fk',
			'fk_child_other_id',
			false,
		],
	] as const)(
		'refuses a new logical FK replacement identified by %s before filtering SQL',
		async (_label, column, table, name, oldName, deferred) => {
			const target = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
			CREATE TABLE "${target}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${target}".other (id integer PRIMARY KEY);
			CREATE TABLE "${target}".child (
				id integer PRIMARY KEY, parent_id integer, other_id integer,
				CONSTRAINT ${oldName} FOREIGN KEY (parent_id) REFERENCES "${target}".parent
			);
		`);
			const adapter = await createPgsqlAdapterForSchema(target);
			const observed = createPgPhysicalModel({
				mode: 'physical',
				model: await adapter.introspect({ schema: target }),
				schema: target,
				fkAutoIndex: false,
			});
			const declaration = schema(
				{
					parent: { id: 'integer' },
					other: { id: 'integer' },
					child: {
						id: 'integer',
						parent_id: { type: 'integer', nullable: true },
						other_id: { type: 'integer', nullable: true },
					},
				},
				{
					child: {
						foreignKeys: [ref(table, { columns: [column], name, deferred })],
					},
				},
			);
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model: declaration.model,
				schema: target,
				fkAutoIndex: false,
			});
			expect(() =>
				generateMigrationSQL(
					compareSchemata(desired, observed, {
						ignoreUnmanagedExtensions: true,
					}),
					{ includeDestructive: false },
				),
			).toThrow(
				`Named foreign key replacement is not supported on child: "${name}"`,
			);
		},
	);

	it('uses the ordinary source column for table-level FK nullability and uniqueness', async () => {
		const target = await emptySchema();
		const pool = await getTestPool();
		const columns = {
			parent: { id: 'integer' },
			notes: { id: 'integer', parent_id: { type: 'integer', nullable: true } },
			unique_notes: {
				id: 'integer',
				parent_id: { type: 'integer', unique: true },
			},
		} as const;
		const declaration = schema(columns, {
			notes: {
				foreignKeys: [ref('parent', { columns: ['parent_id'], unique: true })],
			},
			unique_notes: {
				foreignKeys: [ref('parent', { columns: ['parent_id'], unique: false })],
			},
		});
		expect(declaration.model.getRelationsFrom('parent')).toMatchObject([
			{ name: 'notes', type: 'hasMany', optionality: 'optional' },
			{ name: 'unique_notes', type: 'hasOne', optionality: 'optional' },
		]);
		expect(declaration.model.getRelationsFrom('unique_notes')).toMatchObject([
			{ name: 'parent', type: 'belongsTo', optionality: 'required' },
		]);
		for (const statement of generateDDL(
			createPgPhysicalModel({
				mode: 'logical',
				model: declaration.model,
				schema: target,
			}),
		))
			await pool.query(statement);
		await pool.query(
			`INSERT INTO "${target}".notes (id, parent_id) VALUES (1, NULL)`,
		);
		const adapter = await createPgsqlAdapterForSchema(target);
		const orm = createOrm({ schema: declaration, adapter }).withSchema(target);
		expect(await orm.select('notes').include('parent').execute()).toEqual([
			{ id: 1, parent_id: null, parent: null },
		]);
		for (const [table, nullable] of [
			['notes', false],
			['unique_notes', true],
		] as const) {
			expect(() =>
				schema(columns, {
					[table]: {
						foreignKeys: [ref('parent', { columns: ['parent_id'], nullable })],
					},
				}),
			).toThrow(
				`Foreign key nullability contradicts source column '${table}.parent_id'.`,
			);
		}
	});

	it.each([
		['physical', 'manual_fk'],
		['logical', 'fk_child_parent_id'],
	] as const)(
		'still executes a legacy named FK replacement UP in %s mode',
		async (mode, liveName) => {
			const target = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
			CREATE TABLE "${target}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${target}".child (
				id integer PRIMARY KEY, parent_id integer,
				CONSTRAINT "${liveName}" FOREIGN KEY (parent_id)
					REFERENCES "${target}".parent(id) ON DELETE RESTRICT
			);`);
			const adapter = await createPgsqlAdapterForSchema(target);
			const live = await adapter.introspect({ schema: target });
			const tables = new Map(live.tables);
			const child = live.getTable('child');
			if (!child) throw new Error('missing child fixture');
			tables.set('child', {
				...child,
				foreignKeys: [
					{
						name: 'manual_fk',
						columns: ['parent_id'],
						references: { table: 'parent', columns: ['id'] },
						onDelete: 'CASCADE',
					},
				],
			});
			const physical = (model: typeof live | ModelIRImpl) =>
				createPgPhysicalModel({
					mode: 'physical',
					model,
					schema: target,
					fkAutoIndex: false,
				});
			const desired = createPgPhysicalModel({
				mode,
				model: new ModelIRImpl(tables, new Map(), new Map()),
				schema: target,
				fkAutoIndex: false,
			});
			const up = generateMigrationSQL(
				compareSchemata(desired, physical(live), {
					ignoreUnmanagedExtensions: true,
				}),
			);
			expect(up).toEqual([
				`ALTER TABLE "${target}"."child" DROP CONSTRAINT IF EXISTS "${liveName}";\nALTER TABLE "${target}"."child" ADD CONSTRAINT "${liveName}" FOREIGN KEY ("parent_id") REFERENCES "${target}"."parent" ("id") ON DELETE CASCADE;`,
			]);
			for (const statement of up) await pool.query(statement);
			expect(
				(
					await pool.query(
						`SELECT conname, confdeltype FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
						[`${target}.child`],
					)
				).rows,
			).toEqual([{ conname: liveName, confdeltype: 'c' }]);
		},
	);

	it('writes a schema file from the live PostgreSQL fixture', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const schema = testSchema();
		const directory = await mkdtemp(
			join(repositoryRoot, '.dbsp-introspect-command-'),
		);
		const outputPath = join(directory, 'dbsp.schema.ts');
		schemas.push(schema);
		directories.push(directory);
		await createBlogSchema(schema);
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${schema}".serial_parent (id BIGSERIAL PRIMARY KEY)`,
		);
		await pool.query(
			`CREATE TABLE "${schema}".serial_child (
				id SERIAL PRIMARY KEY REFERENCES "${schema}".authors(id) ON DELETE CASCADE ON UPDATE RESTRICT,
				counter BIGSERIAL,
				wide_id BIGSERIAL REFERENCES "${schema}".companies(id),
				narrow_id SERIAL REFERENCES "${schema}".serial_parent(id)
			)`,
		);

		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('introspect command attempted to exit');
		}) as typeof process.exit);
		try {
			await introspectCommand.parseAsync(
				['--db', databaseUrl, '--schema-name', schema, '--out', outputPath],
				{ from: 'user' },
			);
		} finally {
			exitSpy.mockRestore();
		}

		expect(exitSpy).not.toHaveBeenCalled();
		expect(existsSync(outputPath)).toBe(true);
		const generated = await readFile(outputPath, 'utf8');
		expect(generated).toContain('authors: {');
		expect(generated).toContain('posts: {');

		const loaded = await loadSchema(outputPath);
		expect(loaded.model.getTable('posts')?.foreignKeys).toMatchObject([
			{
				name: 'posts_author_id_fkey',
				columns: ['authorId'],
				references: { table: 'authors', columns: ['id'] },
			},
		]);
		expect(loaded.model.getTable('authors')?.columns[0]).toMatchObject({
			name: 'id',
			autoIncrement: true,
		});
		expect(loaded.model.getRelationsFrom('serialChild')).toEqual([
			expect.objectContaining({
				type: 'belongsTo',
				source: 'serialChild',
				target: 'authors',
				foreignKey: 'id',
				targetKey: ['id'],
			}),
			expect.objectContaining({
				type: 'belongsTo',
				source: 'serialChild',
				target: 'companies',
				foreignKey: 'wideId',
				targetKey: ['id'],
			}),
			expect.objectContaining({
				type: 'belongsTo',
				source: 'serialChild',
				target: 'serialParent',
				foreignKey: 'narrowId',
				targetKey: ['id'],
			}),
		]);
		expect(loaded.model.getRelationsFrom('authors')).toContainEqual(
			expect.objectContaining({ source: 'authors', target: 'serialChild' }),
		);
		const target = `${schema}_copy`;
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: loaded.model,
			schema: target,
			dbCasing: 'snake_case',
		});
		const ddl = generateDDL(physical);
		expect(
			ddl.filter((statement) =>
				statement.startsWith(`CREATE TABLE "${target}"."serial_child"`),
			),
		).toEqual([
			`CREATE TABLE "${target}"."serial_child" (\n  "id" SERIAL,\n  "counter" BIGSERIAL,\n  "wide_id" BIGSERIAL,\n  "narrow_id" SERIAL,\n  CONSTRAINT "pk_serial_child" PRIMARY KEY ("id")\n);`,
		]);
		expect(ddl).toContain(
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "serial_child_id_fkey" FOREIGN KEY ("id") REFERENCES "${target}"."authors" ("id") ON DELETE CASCADE ON UPDATE RESTRICT;`,
		);
		expect(ddl).toContain(
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "serial_child_wide_id_fkey" FOREIGN KEY ("wide_id") REFERENCES "${target}"."companies" ("id");`,
		);
		expect(ddl).toContain(
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "serial_child_narrow_id_fkey" FOREIGN KEY ("narrow_id") REFERENCES "${target}"."serial_parent" ("id");`,
		);

		schemas.push(target);
		await createSchema(target);
		for (const statement of ddl) await pool.query(statement);
		const columns = await pool.query(
			`SELECT attname, format_type(atttypid, atttypmod) AS type,
			        pg_get_serial_sequence($1, attname) AS sequence
			 FROM pg_attribute
			 WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
			 ORDER BY attnum`,
			[`${target}.serial_child`],
		);
		expect(columns.rows).toEqual([
			{
				attname: 'id',
				type: 'integer',
				sequence: `${target}.serial_child_id_seq`,
			},
			{
				attname: 'counter',
				type: 'bigint',
				sequence: `${target}.serial_child_counter_seq`,
			},
			{
				attname: 'wide_id',
				type: 'bigint',
				sequence: `${target}.serial_child_wide_id_seq`,
			},
			{
				attname: 'narrow_id',
				type: 'integer',
				sequence: `${target}.serial_child_narrow_id_seq`,
			},
		]);
	});
});

describe('PostgreSQL SERIAL introspection and re-emission', () => {
	const serialDdlSchema = 'dbsp_serial_ddl';

	it.each([
		['serial', 42],
		['SERIAL', 0],
		['"serial"', null],
		['serial2', { sql: '42' }],
		['serial4', 42],
		['serial8', 42],
		['smallserial', 42],
		['bigserial', 42],
	] as const)(
		'refuses the PostgreSQL %s pseudo-type with authored default %j before planning',
		(dbType, defaultValue) => {
			const declaration = schema({
				widgets: { id: { type: 'integer', dbType, default: defaultValue } },
			});
			expect(() =>
				createPgPhysicalModel({
					mode: 'logical',
					model: declaration.model,
					schema: serialDdlSchema,
				}),
			).toThrow(
				'Column "id" cannot combine a SERIAL type with an authored default',
			);
		},
	);

	it('keeps defaults on user-defined types named like SERIAL', () => {
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: schema({
				widgets: {
					id: { type: 'integer', dbType: 'serial' },
					custom: { type: 'integer', dbType: 'app.serial', default: 7 },
					cited: { type: 'integer', dbType: '"Serial"', default: 8 },
				},
			}).model,
			schema: serialDdlSchema,
		});
		expect(generateDDL(desired)).toEqual([
			'CREATE TABLE "dbsp_serial_ddl"."widgets" (\n  "id" SERIAL,\n  "custom" app.serial NOT NULL DEFAULT 7,\n  "cited" "Serial" NOT NULL DEFAULT 8,\n  CONSTRAINT "pk_widgets" PRIMARY KEY ("id")\n);',
		]);
	});

	it('qualifies an introspected domain named serial when emitting into public', async () => {
		const source = 'dbsp_serial_domain';
		await createSchema(source);
		try {
			const pool = await getTestPool();
			await pool.query('CREATE DOMAIN dbsp_serial_domain.serial AS integer');
			await pool.query(
				'CREATE TABLE dbsp_serial_domain.widgets (id dbsp_serial_domain.serial DEFAULT 7)',
			);
			const adapter = await createPgsqlAdapterForSchema(source);
			const model = await adapter.introspect({ schema: source });
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: 'public',
			});
			expect(schemaStatements(generateDDL(desired))).toEqual([
				'CREATE TABLE "public"."widgets" (\n  "id" "public".serial DEFAULT 7\n);',
			]);
		} finally {
			await dropSchema(source);
		}
	});

	it('keeps the explicit default when a numbered sequence cannot establish its origin', async () => {
		const source = 'dbsp_serial_collision';
		const target = 'dbsp_serial_copy';
		await createSchema(source);
		try {
			const pool = await getTestPool();
			await pool.query(
				'CREATE TABLE dbsp_serial_collision.widgets_id_seq (value integer)',
			);
			await pool.query(
				'CREATE TABLE dbsp_serial_collision.widgets (id SERIAL)',
			);
			expect(
				(
					await pool.query(
						"SELECT pg_get_serial_sequence('dbsp_serial_collision.widgets', 'id') AS name",
					)
				).rows,
			).toEqual([{ name: 'dbsp_serial_collision.widgets_id_seq1' }]);
			const adapter = await createPgsqlAdapterForSchema(source);
			const model = await adapter.introspect({
				schema: source,
				include: ['widgets'],
			});
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: target,
			});
			expect(schemaStatements(generateDDL(desired))).toEqual([
				'CREATE TABLE "dbsp_serial_copy"."widgets" (\n  "id" INT4 NOT NULL DEFAULT nextval(\'dbsp_serial_collision.widgets_id_seq1\'::regclass)\n);',
			]);
		} finally {
			await dropSchema(source);
		}
	});

	it('recreates the owned sequence when a late-bound default resolves to an unrelated sequence', async () => {
		const source = testSchema();
		const table = `widget_${source.slice(-12)}`;
		const sequence = `${table}_id_seq`;
		await createSchema(source);
		const pool = await getTestPool();
		try {
			await pool.query(`CREATE SEQUENCE public."${sequence}"`);
			await pool.query(`CREATE TABLE "${source}"."${table}" (id SERIAL)`);
			await pool.query(
				`CREATE TABLE "${source}".consumer (other integer DEFAULT nextval('${sequence}'::text))`,
			);
			expect(
				(
					await pool.query(
						'SELECT to_regclass($1)::oid = to_regclass($2)::oid AS resolves_to_public',
						[sequence, `public.${sequence}`],
					)
				).rows,
			).toEqual([{ resolves_to_public: true }]);
			const adapter = await createPgsqlAdapterForSchema(source);
			const model = await adapter.introspect({
				schema: source,
				include: [table],
			});
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: 'dbsp_serial_copy',
			});
			expect(schemaStatements(generateDDL(desired))).toEqual([
				`CREATE TABLE "dbsp_serial_copy"."${table}" (\n  "id" SERIAL\n);`,
			]);
		} finally {
			await dropSchema(source);
			await pool.query(`DROP SEQUENCE IF EXISTS public."${sequence}"`);
		}
	});

	it('keeps the explicit defaults of late-bound and unlogged sequence users', async () => {
		const source = 'dbsp_serial_late';
		await createSchema(source);
		try {
			const pool = await getTestPool();
			await pool.query(
				"CREATE TABLE dbsp_serial_late.widgets (id SERIAL, other integer DEFAULT nextval('dbsp_serial_late.widgets_id_seq'::text))",
			);
			await pool.query(
				'CREATE UNLOGGED TABLE dbsp_serial_late.sessions (id SERIAL)',
			);
			await pool.query('CREATE TABLE dbsp_serial_late.owned (id SERIAL)');
			await pool.query(
				"CREATE POLICY current_value ON dbsp_serial_late.owned USING (id = currval('dbsp_serial_late.owned_id_seq'::regclass))",
			);
			const adapter = await createPgsqlAdapterForSchema(source);
			const observed = await adapter.introspect({ schema: source });
			expect(observed.getTable('widgets')?.columns[0]?.default).toEqual({
				sql: "nextval('dbsp_serial_late.widgets_id_seq'::regclass)",
			});
			expect(observed.getTable('sessions')?.columns[0]?.default).toEqual({
				sql: "nextval('dbsp_serial_late.sessions_id_seq'::regclass)",
			});
			expect(observed.getTable('owned')?.columns[0]?.default).toEqual({
				sql: "nextval('dbsp_serial_late.owned_id_seq'::regclass)",
			});
		} finally {
			await dropSchema(source);
		}
	});

	it('keeps nextval expressions for owned sequences with nonstandard options', async () => {
		const source = 'dbsp_serial_options';
		await createSchema(source);
		try {
			const pool = await getTestPool();
			await pool.query(
				'CREATE TABLE dbsp_serial_options.items (wide SERIAL, starter SERIAL, bottom SERIAL, top SERIAL, cached SERIAL, cycling SERIAL)',
			);
			for (const statement of [
				'ALTER SEQUENCE dbsp_serial_options.items_wide_seq AS BIGINT',
				'ALTER SEQUENCE dbsp_serial_options.items_starter_seq START WITH 10',
				'ALTER SEQUENCE dbsp_serial_options.items_bottom_seq MINVALUE 0',
				'ALTER SEQUENCE dbsp_serial_options.items_top_seq MAXVALUE 999',
				'ALTER SEQUENCE dbsp_serial_options.items_cached_seq CACHE 3',
				'ALTER SEQUENCE dbsp_serial_options.items_cycling_seq CYCLE',
			])
				await pool.query(statement);
			const adapter = await createPgsqlAdapterForSchema(source);
			const observed = await adapter.introspect({ schema: source });
			expect(
				observed.getTable('items')?.columns.map((column) => column.default),
			).toEqual([
				{ sql: "nextval('dbsp_serial_options.items_wide_seq'::regclass)" },
				{ sql: "nextval('dbsp_serial_options.items_starter_seq'::regclass)" },
				{ sql: "nextval('dbsp_serial_options.items_bottom_seq'::regclass)" },
				{ sql: "nextval('dbsp_serial_options.items_top_seq'::regclass)" },
				{ sql: "nextval('dbsp_serial_options.items_cached_seq'::regclass)" },
				{ sql: "nextval('dbsp_serial_options.items_cycling_seq'::regclass)" },
			]);
		} finally {
			await dropSchema(source);
		}
	});

	it('retains the defaults of customized, shared, renamed, and nullable sequences', async () => {
		const source = 'dbsp_serial_special';
		await createSchema(source);
		try {
			const pool = await getTestPool();
			await pool.query(
				'CREATE TABLE dbsp_serial_special.widgets (custom SERIAL, shared SERIAL, nullable SERIAL, renamed SERIAL)',
			);
			await pool.query(
				'ALTER SEQUENCE dbsp_serial_special.widgets_custom_seq INCREMENT BY 10',
			);
			await pool.query(
				"ALTER TABLE dbsp_serial_special.widgets ADD COLUMN other integer DEFAULT nextval('dbsp_serial_special.widgets_shared_seq'::regclass)",
			);
			await pool.query(
				'ALTER TABLE dbsp_serial_special.widgets ALTER COLUMN nullable DROP NOT NULL',
			);
			await pool.query(
				'ALTER SEQUENCE dbsp_serial_special.widgets_renamed_seq RENAME TO custom_name',
			);
			const adapter = await createPgsqlAdapterForSchema(source);
			const observed = await adapter.introspect({ schema: source });
			expect(
				observed
					.getTable('widgets')
					?.columns.map(
						({ name, autoIncrement, nullable, default: defaultValue }) => ({
							name,
							autoIncrement,
							nullable,
							defaultValue,
						}),
					),
			).toEqual([
				{
					name: 'custom',
					autoIncrement: true,
					nullable: false,
					defaultValue: {
						sql: "nextval('dbsp_serial_special.widgets_custom_seq'::regclass)",
					},
				},
				{
					name: 'shared',
					autoIncrement: true,
					nullable: false,
					defaultValue: {
						sql: "nextval('dbsp_serial_special.widgets_shared_seq'::regclass)",
					},
				},
				{
					name: 'nullable',
					autoIncrement: true,
					nullable: true,
					defaultValue: {
						sql: "nextval('dbsp_serial_special.widgets_nullable_seq'::regclass)",
					},
				},
				{
					name: 'renamed',
					autoIncrement: true,
					nullable: false,
					defaultValue: {
						sql: "nextval('dbsp_serial_special.custom_name'::regclass)",
					},
				},
				{
					name: 'other',
					autoIncrement: undefined,
					nullable: true,
					defaultValue: {
						sql: "nextval('dbsp_serial_special.widgets_shared_seq'::regclass)",
					},
				},
			]);
		} finally {
			await dropSchema(source);
		}
	});

	it('re-emits introspected SERIAL and BIGSERIAL with independent owned sequences', async () => {
		const source = 'dbsp_serial_source';
		const target = 'dbsp_serial_target';
		await createSchema(source);
		await createSchema(target);
		try {
			const pool = await getTestPool();
			await pool.query(
				'CREATE TABLE dbsp_serial_source.widgets (id SERIAL PRIMARY KEY, counter BIGSERIAL)',
			);
			await pool.query('INSERT INTO dbsp_serial_source.widgets DEFAULT VALUES');
			const adapter = await createPgsqlAdapterForSchema(target);
			const introspected = await getSchemaFromDb(adapter, { schema: source });
			expect(introspected.model.getTable('widgets')?.columns).toEqual([
				expect.objectContaining({ name: 'id', autoIncrement: true }),
				expect.objectContaining({ name: 'counter', autoIncrement: true }),
			]);
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model: introspected.model,
				schema: target,
			});
			const statements = generateDDL(desired);
			expect(schemaStatements(statements)).toEqual([
				'CREATE TABLE "dbsp_serial_target"."widgets" (\n  "id" SERIAL,\n  "counter" BIGSERIAL,\n  CONSTRAINT "pk_widgets" PRIMARY KEY ("id")\n);',
			]);
			for (const statement of statements) await pool.query(statement);
			const owned = await pool.query(
				"SELECT pg_get_serial_sequence('dbsp_serial_target.widgets', 'id') AS id, pg_get_serial_sequence('dbsp_serial_target.widgets', 'counter') AS counter",
			);
			expect(owned.rows).toEqual([
				{
					id: 'dbsp_serial_target.widgets_id_seq',
					counter: 'dbsp_serial_target.widgets_counter_seq',
				},
			]);
			expect(
				(
					await pool.query(
						'INSERT INTO dbsp_serial_target.widgets DEFAULT VALUES RETURNING id, counter',
					)
				).rows,
			).toEqual([{ id: 1, counter: '1' }]);
			expect(
				(
					await pool.query(
						'INSERT INTO dbsp_serial_target.widgets DEFAULT VALUES RETURNING id, counter',
					)
				).rows,
			).toEqual([{ id: 2, counter: '2' }]);
			expect(
				(
					await comparePgDatabaseSchema(adapter, desired, {
						ignoreUnmanagedExtensions: true,
					})
				).changes,
			).toEqual([]);
		} finally {
			await dropSchema(target);
			await dropSchema(source);
		}
	});
});
