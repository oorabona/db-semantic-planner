import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	comparePgDatabaseSchema,
	compareSchemata,
	createPgAdapter,
	createPgPhysicalModel,
	escapeDiagnosticText,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
	migratePg,
	readPgLedgerAddressChain,
	withRowSecurity,
} from '@dbsp/adapter-pgsql';
import { managedSchemaDiff, rowSecurityOf } from '@dbsp/adapter-pgsql/internal';
import {
	createOrm,
	eq,
	getSchemaFromDb,
	lt,
	ModelIRImpl,
	ref,
	schema,
} from '@dbsp/core';
import { projectLedgerChain, readForeignKeyName } from '@dbsp/core/internal';
import type { IntrospectionResult, ModelIR, TableIR } from '@dbsp/types';
import type { IntrospectionOptions } from '@dbsp/types/internal';
import { Client, Pool } from 'pg';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { generateCommand } from '../../packages/cli/src/commands/generate.js';
import { introspectCommand } from '../../packages/cli/src/commands/introspect.js';
import { verifyCommand } from '../../packages/cli/src/commands/verify.js';
import { loadSchema } from '../../packages/cli/src/utils/schema-loader.js';
import { verifyFromDiff } from '../../packages/cli/src/verifier.js';
import {
	RELATION_META,
	RELATION_PATH,
} from '../../packages/core/src/dx/symbols.js';
import { CliFixtures, executeCli } from './testkit/cli.js';
import {
	COMPOSITE_FOREIGN_KEY_CASES,
	createForeignKeySource,
	readForeignKeys,
	SINGLE_COLUMN_FOREIGN_KEY_CASES,
} from './testkit/foreign-key-attributes.js';
import {
	createBlogSchema,
	createPgsqlAdapterForSchema,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';
import {
	UNSAID_FACTS_DECLARATIONS,
	UNSAID_FACTS_SQL,
	UNSAID_FACTS_WARNINGS,
} from './testkit/unsaid-facts.js';

const schemas: string[] = [];
const directories: string[] = [];
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

function testSchema(): string {
	return `introspect_command_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/** The header lists the warnings, which name what the declarations leave out. */
function afterHeader(file: string): string {
	return file.slice(file.indexOf(' */\n') + ' */\n'.length);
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

describe('dbsp introspect', { concurrent: false }, () => {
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
			{ stdio: 'inherit' },
		);
	}

	async function emptySchema() {
		const name = testSchema();
		schemas.push(name);
		await createSchema(name);
		return name;
	}

	it('exports a bit column without a length as one (#1888)', async () => {
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE "${source}".flags (bits "bit", one bit)`);
		const { model } = await exportCatalog(source);
		for (const statement of generateDDL(
			createPgPhysicalModel({ mode: 'logical', model, schema: target }),
		))
			await pool.query(statement);
		await pool.query(`INSERT INTO "${target}".flags VALUES (B'1010', B'1')`);
		await expect(
			pool.query(`INSERT INTO "${target}".flags (one) VALUES (B'1010')`),
		).rejects.toMatchObject({ code: '22026' });
	});

	it('exports a zero-column table as a loadable schema with no database drift (#1392)', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE "${source}".empty_table ()`);
		await pool.query(
			`CREATE VIEW "${source}".empty_view AS SELECT FROM "${source}".empty_table`,
		);

		const { model } = await exportCatalog(source);
		expect([...model.tables.keys()]).toEqual(['empty_table']);
		expect(model.getTable('empty_table')?.columns).toEqual([]);
		const adapter = await createPgsqlAdapterForSchema(source);
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model,
			schema: source,
		});
		expect(
			(
				await comparePgDatabaseSchema(adapter, physical, {
					ignoreUnmanagedExtensions: true,
				})
			).changes,
		).toEqual([]);
	});

	it('exports a singleton shared primary-key inverse and keeps hierarchical children as an array (#1359)', async () => {
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parents (id integer PRIMARY KEY);
			CREATE TABLE "${source}".child (id integer PRIMARY KEY REFERENCES "${source}".parents);
			CREATE TABLE "${source}".nodes (id integer PRIMARY KEY, parent_id integer REFERENCES "${source}".nodes);
			CREATE TABLE "${source}".badge (
				id integer PRIMARY KEY, parent_id integer NOT NULL UNIQUE REFERENCES "${source}".parents
			);
			INSERT INTO "${source}".parents VALUES (1), (2);
			INSERT INTO "${source}".child VALUES (1);
			INSERT INTO "${source}".nodes VALUES (1, NULL), (2, 1), (3, 1);
			INSERT INTO "${source}".badge VALUES (3, 2);
		`);
		const loaded = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(loaded.output).href);
		const parents = dbSchema.tables.parents;
		for (const accessor of [
			parents.id_child,
			dbSchema.tables.child.id_ref.id_child,
		]) {
			expect(accessor[RELATION_META]).toEqual({
				target: 'child',
				type: 'hasOne',
			});
		}
		expect(parents.child).toBeUndefined();
		expect(dbSchema.tables.child.id_ref.id_child[RELATION_PATH]).toEqual([
			'id_ref',
			'id_child',
		]);
		expect(dbSchema.tables.nodes.parent[RELATION_META]).toEqual({
			target: 'nodes',
			type: 'belongsTo',
		});
		expect(dbSchema.tables.nodes.children[RELATION_META]).toEqual({
			target: 'nodes',
			type: 'hasMany',
		});
		expect(loaded.model.getRelationsFrom('parents')).toEqual([
			expect.objectContaining({
				name: 'parent_badge',
				type: 'hasOne',
				target: 'badge',
			}),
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
				.select('parents')
				.orderBy('id')
				.include('parent_badge')
				.execute(),
		).toEqual([
			{ id: 1, parent_badge: null },
			{ id: 2, parent_badge: { id: 3, parent_id: 2 } },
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
const children = dbSchema.tables.nodes.children._type;
type Equal<A, B> = 0 extends (1 & A) ? false : [A] extends [B] ? [B] extends [A] ? true : false : false;
const collection: Equal<typeof children, { id: number; parent_id: number | string | null }[]> = true;
void children;
void collection;
// @ts-expect-error Introspection emits a string inverse, which stays dynamic.
void dbSchema.tables.parents.child;
`,
		);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: loaded.model,
			schema: target,
		});
		for (const statement of generateDDL(desired)) await pool.query(statement);
		const constraints = await pool.query(
			`SELECT conrelid::regclass::text AS relation, contype
			 FROM pg_constraint WHERE conrelid IN ($1::regclass, $2::regclass) AND contype IN ('f', 'p', 'u')
			 ORDER BY relation, contype`,
			[`${target}.badge`, `${target}.child`],
		);
		expect(constraints.rows).toEqual([
			{ relation: `${target}.badge`, contype: 'f' },
			{ relation: `${target}.badge`, contype: 'p' },
			{ relation: `${target}.badge`, contype: 'u' },
			{ relation: `${target}.child`, contype: 'f' },
			{ relation: `${target}.child`, contype: 'p' },
		]);
		expect(
			(
				await pool.query(
					`SELECT indexrelid::regclass::text AS name
			 FROM pg_index WHERE indrelid = $1::regclass AND NOT indisprimary`,
					[`${target}.nodes`],
				)
			).rows,
		).toEqual([{ name: `${target}.idx_nodes_parent_id` }]);
		const recreated = await createPgsqlAdapterForSchema(target);
		expect(
			(
				await comparePgDatabaseSchema(recreated, desired, {
					ignoreUnmanagedExtensions: true,
				})
			).changes,
		).toEqual([]);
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
		await pool.query(`INSERT INTO "${target}".parents VALUES (1), (2)`);
		expect(
			(
				await pool.query(
					`INSERT INTO "${target}".shared (id) VALUES (10), (20) RETURNING parent_id`,
				)
			).rows,
		).toEqual([{ parent_id: 1 }, { parent_id: 2 }]);
		const recreated = await createPgsqlAdapterForSchema(target);
		expect(
			(
				await comparePgDatabaseSchema(recreated, desired, {
					ignoreUnmanagedExtensions: true,
				})
			).changes,
		).toEqual([]);
		const authored = await exportCatalog(source, 'snake_case');
		await typecheckExport(
			authored.output,
			'void dbSchema.tables.shared.parent;',
		);
	});

	it('recreates the type of each foreign key column, and a chain of shared primary keys (#1743, #1530)', async () => {
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".departments (department_key uuid PRIMARY KEY, id integer UNIQUE NOT NULL);
			CREATE TABLE "${source}".employees (
				id integer PRIMARY KEY, department_id integer REFERENCES "${source}".departments (id)
			);
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${source}".middle (id integer PRIMARY KEY REFERENCES "${source}".parent);
			CREATE TABLE "${source}".leaf (id integer PRIMARY KEY REFERENCES "${source}".middle);
			CREATE TABLE "${source}".archives (id bigint PRIMARY KEY REFERENCES "${source}".departments (id));
			CREATE TABLE "${source}".left_side (left_key integer PRIMARY KEY, id integer UNIQUE);
			CREATE TABLE "${source}".right_side (
				right_key integer PRIMARY KEY, id integer UNIQUE REFERENCES "${source}".left_side (id)
			);
			ALTER TABLE "${source}".left_side ADD FOREIGN KEY (id) REFERENCES "${source}".right_side (id);
		`);
		const loaded = await exportCatalog(source);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: loaded.model,
			schema: target,
		});
		for (const statement of generateDDL(desired)) await pool.query(statement);
		const { rows } = await pool.query(
			`SELECT conrelid::regclass::text AS source_table, format_type(atttypid, atttypmod) AS type,
			        pg_get_constraintdef(c.oid) AS definition
			 FROM pg_constraint c JOIN pg_attribute ON attrelid = conrelid AND attnum = conkey[1]
			 WHERE connamespace = $1::regnamespace AND contype IN ('f', 'p') ORDER BY 1, contype`,
			[target],
		);
		expect(rows).toEqual([
			{
				source_table: `${target}.archives`,
				type: 'bigint',
				definition: `FOREIGN KEY (id) REFERENCES ${target}.departments(id)`,
			},
			{
				source_table: `${target}.archives`,
				type: 'bigint',
				definition: 'PRIMARY KEY (id)',
			},
			{
				source_table: `${target}.departments`,
				type: 'uuid',
				definition: 'PRIMARY KEY (department_key)',
			},
			{
				source_table: `${target}.employees`,
				type: 'integer',
				definition: `FOREIGN KEY (department_id) REFERENCES ${target}.departments(id)`,
			},
			{
				source_table: `${target}.employees`,
				type: 'integer',
				definition: 'PRIMARY KEY (id)',
			},
			{
				source_table: `${target}.leaf`,
				type: 'integer',
				definition: `FOREIGN KEY (id) REFERENCES ${target}.middle(id)`,
			},
			{
				source_table: `${target}.leaf`,
				type: 'integer',
				definition: 'PRIMARY KEY (id)',
			},
			{
				source_table: `${target}.left_side`,
				type: 'integer',
				definition: `FOREIGN KEY (id) REFERENCES ${target}.right_side(id)`,
			},
			{
				source_table: `${target}.left_side`,
				type: 'integer',
				definition: 'PRIMARY KEY (left_key)',
			},
			{
				source_table: `${target}.middle`,
				type: 'integer',
				definition: `FOREIGN KEY (id) REFERENCES ${target}.parent(id)`,
			},
			{
				source_table: `${target}.middle`,
				type: 'integer',
				definition: 'PRIMARY KEY (id)',
			},
			{
				source_table: `${target}.parent`,
				type: 'integer',
				definition: 'PRIMARY KEY (id)',
			},
			{
				source_table: `${target}.right_side`,
				type: 'integer',
				definition: `FOREIGN KEY (id) REFERENCES ${target}.left_side(id)`,
			},
			{
				source_table: `${target}.right_side`,
				type: 'integer',
				definition: 'PRIMARY KEY (right_key)',
			},
		]);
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
				name: 'RelationNotFoundError',
				available: ['pair_by_code', 'pair_by_id'],
			}),
		);
		expect(await orm.select('pair').include('pair_by_code').execute()).toEqual([
			{ id: 1, key: 1, pair_by_code: { id: 2, code: 1 } },
		]);
		expect(await orm.select('pair').include('pair_by_id').execute()).toEqual([
			{ id: 1, key: 1, pair_by_id: { id: 1, code: 2 } },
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

	it('preserves the historical local alias when the catalog has FKs in both directions', async () => {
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
		expect(dbSchema.tables.owner.thing[RELATION_META]).toEqual({
			target: 'thing',
			type: 'belongsTo',
		});
		const owner = orm.select('owner').where(eq('id', 1));
		expect(
			await owner.include('thing').include('owner_thing').execute(),
		).toEqual([
			{
				id: 1,
				thing_id: 20,
				thing: { id: 20, owner_id: 2 },
				owner_thing: [{ id: 10, owner_id: 1 }],
			},
		]);
	});

	it('gives the children name to neither of two foreign keys that could take it (#1898)', async () => {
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
				.include('children_nodes')
				.include('children_owner')
				.execute(),
		).toEqual([
			{
				id: 1,
				parent_id: null,
				children_id: 7,
				children_nodes: [{ id: 2, parent_id: 1, children_id: null }],
				children_owner: { id: 7 },
			},
		]);
	});

	it('allocates an FK alias that remains reachable through a relation proxy', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".owner (id integer PRIMARY KEY);
			CREATE TABLE "${source}".thing (
				id integer PRIMARY KEY,
				_type_id integer REFERENCES "${source}".owner,
				"*_id" integer REFERENCES "${source}".owner
			);
			CREATE TABLE "${source}".note (
				id integer PRIMARY KEY, thing_id integer REFERENCES "${source}".thing
			);
			INSERT INTO "${source}".owner VALUES (1);
			INSERT INTO "${source}".thing VALUES (2, 1, 1);
			INSERT INTO "${source}".note VALUES (3, 2);
		`);
		const { output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		expect(dbSchema.tables.note.thing._type_ref[RELATION_META]).toEqual({
			target: 'owner',
			type: 'belongsTo',
		});
		expect(dbSchema.tables.note.thing['*_ref'][RELATION_META]).toEqual({
			target: 'owner',
			type: 'belongsTo',
		});
	});

	it.each([
		['truncate_id', 'truncate_id', 'integer CONSTRAINT truncate_owner'],
		['vacuum_id', 'vacuum_id', 'integer CONSTRAINT vacuum_owner'],
		['storageSize_id', 'storageSize_id', 'integer CONSTRAINT storage_owner'],
		['exportCsv_id', 'exportCsv_id', 'integer CONSTRAINT export_owner'],
		['importCsv_id', 'importCsv_id', 'integer CONSTRAINT import_owner'],
		['alterColumn_id', 'alterColumn_id', 'integer CONSTRAINT alter_owner'],
		['indexes_id', 'indexes_id', 'integer CONSTRAINT indexes_owner'],
		['part.owner_id', 'part.owner_id', 'integer CONSTRAINT part_owner'],
		['_id', '_id', 'integer CONSTRAINT empty_owner'],
		['partOwnerId', 'part_owner_id', 'integer CONSTRAINT camel_owner'],
	])(
		'exports a reachable FK for column %s',
		async (column, physical, declaration) => {
			const source = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
			CREATE TABLE "${source}".owners (id integer PRIMARY KEY);
			CREATE TABLE "${source}".things (
				id integer PRIMARY KEY,
				"${physical}" ${declaration} REFERENCES "${source}".owners
			);
		`);
			const dbCasing = column === physical ? 'preserve' : 'snake_case';
			const { model, output } = await exportCatalog(source, dbCasing);
			const { dbSchema } = await import(pathToFileURL(output).href);
			const read = await getSchemaFromDb(
				createPgAdapter(pool, { schemaName: source, dbCasing }),
				{ schema: source },
			);
			const [local] = model.getRelationsFrom('things');
			const [inverse] = model.getRelationsFrom('owners');
			if (!local || !inverse)
				throw new Error('Expected both exported relations');
			expect(local).toMatchObject({
				foreignKey: column,
				target: 'owners',
				type: 'belongsTo',
			});
			expect(inverse).toMatchObject({
				foreignKey: column,
				target: 'things',
				type: 'hasMany',
			});
			const readRelations = [...read.model.relations.values()];
			expect(readRelations).toHaveLength(2);
			for (const { name } of [local, inverse, ...readRelations])
				expect(name).not.toMatch(/^$|\.|^(truncate|exportCsv|importCsv)$/);
			for (const relation of [local, inverse]) {
				expect(
					dbSchema.tables[relation.source][relation.name][RELATION_META],
				).toEqual({
					target: relation.target,
					type: relation.type,
				});
			}
		},
	);

	it('gives a name to neither of two foreign keys when one repairs a dotted alias to it (#1898)', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".clients (id integer PRIMARY KEY);
			CREATE TABLE "${source}".suppliers (id integer PRIMARY KEY);
			CREATE TABLE "${source}".posts (
				id integer PRIMARY KEY,
				"part.owner_id" integer CONSTRAINT a_client REFERENCES "${source}".clients,
				part_owner_id integer CONSTRAINT b_supplier REFERENCES "${source}".suppliers
			);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		expect(
			model
				.getRelationsFrom('posts')
				.map(({ name, foreignKey, target }) => ({ name, foreignKey, target })),
		).toEqual([
			{
				name: 'part_owner_clients',
				foreignKey: 'part.owner_id',
				target: 'clients',
			},
			{
				name: 'part_owner_suppliers',
				foreignKey: 'part_owner_id',
				target: 'suppliers',
			},
		]);
		for (const target of ['clients', 'suppliers'])
			expect(
				dbSchema.tables.posts[`part_owner_${target}`][RELATION_META],
			).toEqual({ target, type: 'belongsTo' });
	});

	it('keeps a valid hierarchy role when reserving a table shortcut (#1695)', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${source}".nodes (
				id integer PRIMARY KEY,
				parent_id integer CONSTRAINT a_self REFERENCES "${source}".nodes,
				mother_id integer CONSTRAINT b_mother REFERENCES "${source}".parent,
				father_id integer CONSTRAINT c_father REFERENCES "${source}".parent
			);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		expect(model.getRelation('nodes.parent')).toMatchObject({
			foreignKey: 'parent_id',
			target: 'nodes',
		});
		expect(dbSchema.tables.nodes.parent[RELATION_META]).toEqual({
			target: 'nodes',
			type: 'belongsTo',
		});
		for (const [name, foreignKey] of [
			['mother', 'mother_id'],
			['father', 'father_id'],
		] as const) {
			expect(model.getRelation(`nodes.${name}`)).toMatchObject({
				foreignKey,
				target: 'parent',
			});
			expect(dbSchema.tables.nodes[name][RELATION_META]).toEqual({
				target: 'parent',
				type: 'belongsTo',
			});
		}
	});

	it('allocates hierarchy roles around occupied columns and suffixes', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".hierarchy (
				id integer PRIMARY KEY,
				parent integer,
				parent_ref integer,
				parent_ref2 integer,
				parent_id integer CONSTRAINT self_parent REFERENCES "${source}".hierarchy
			);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		const relations = model.getRelationsFrom('hierarchy');
		expect(relations).toHaveLength(4);
		expect(relations.filter(({ type }) => type === 'belongsTo')).toHaveLength(
			1,
		);
		expect(
			relations
				.map(({ recursive }) => recursive?.direction)
				.filter(Boolean)
				.sort(),
		).toEqual(['down', 'up']);
		for (const relation of relations) {
			expect(relation).toMatchObject({
				target: 'hierarchy',
				foreignKey: 'parent_id',
			});
			expect(dbSchema.tables.hierarchy[relation.name][RELATION_META]).toEqual({
				target: 'hierarchy',
				type: relation.type,
			});
		}
	});

	it('repairs a hierarchy role that would use an inherited property name', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".hierarchy (
				id integer PRIMARY KEY,
				constructor_id integer CONSTRAINT self_constructor REFERENCES "${source}".hierarchy
			);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		const parent = model
			.getRelationsFrom('hierarchy')
			.find(({ type }) => type === 'belongsTo');
		if (!parent) throw new Error('Expected the repaired parent relation');
		expect(parent).toMatchObject({
			foreignKey: 'constructor_id',
			target: 'hierarchy',
		});
		expect(parent.name).not.toBe('constructor');
		expect(dbSchema.tables.hierarchy[parent.name][RELATION_META]).toEqual({
			target: 'hierarchy',
			type: 'belongsTo',
		});
	});

	it.each([
		['prototype_id', 'prototype'],
		['_type_id', '_type'],
	])('preserves the valid hierarchy role for %s', async (column, role) => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".nodes (
				id integer PRIMARY KEY,
				"${column}" integer CONSTRAINT self_parent REFERENCES "${source}".nodes
			);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		expect(model.getRelation(`nodes.${role}`)).toMatchObject({
			foreignKey: column,
			target: 'nodes',
			type: 'belongsTo',
		});
		expect(dbSchema.tables.nodes[role][RELATION_META]).toEqual({
			target: 'nodes',
			type: 'belongsTo',
		});
	});

	it('names a composite self-reference beside foreign keys that could take its names (#1898)', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".owners (id integer PRIMARY KEY);
			CREATE TABLE "${source}".nodes (
				id integer NOT NULL,
				region integer NOT NULL,
				parent_id integer,
				parent_region integer,
				nodes_id integer CONSTRAINT nodes_owner REFERENCES "${source}".owners,
				"parentId" integer CONSTRAINT named_owner REFERENCES "${source}".owners,
				PRIMARY KEY (id, region),
				CONSTRAINT nodes_parent FOREIGN KEY (parent_id, parent_region)
					REFERENCES "${source}".nodes (id, region)
			);
		`);
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		const names = Object.fromEntries(
			model.getRelationsFrom('nodes').map(({ name, foreignKey }) => [
				name,
				{
					...dbSchema.tables.nodes[name][RELATION_META],
					columns: [foreignKey].flat(),
				},
			]),
		);
		expect(names).toEqual({
			nodes_owners: {
				target: 'owners',
				type: 'belongsTo',
				columns: ['nodes_id'],
			},
			parent_owners: {
				target: 'owners',
				type: 'belongsTo',
				columns: ['parentId'],
			},
			parent_parent_region: {
				target: 'nodes',
				type: 'belongsTo',
				columns: ['parent_id', 'parent_region'],
			},
			parent_parent_region_nodes_ref: {
				target: 'nodes',
				type: 'hasMany',
				columns: ['parent_id', 'parent_region'],
			},
		});
	});

	it('preserves the historical composite navigation alongside an unnamed singleton', async () => {
		const target = await emptySchema();
		const pool = await getTestPool();
		const declaration = schema(
			{
				parents: { id: 'integer', label: 'text' },
				tenant_parents: {
					id: { type: 'integer', primaryKey: true },
					tenant_id: { type: 'integer', primaryKey: true },
					label: 'text',
				},
				child: { id: 'integer', parent_id: 'integer', tenant_id: 'integer' },
			},
			{
				child: {
					foreignKeys: [
						ref('parents', { columns: ['parent_id'] }),
						ref('tenant_parents', {
							columns: ['parent_id', 'tenant_id'],
							references: ['id', 'tenant_id'],
						}),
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
			INSERT INTO "${target}".parents VALUES (1, 'ordinary');
			INSERT INTO "${target}".tenant_parents VALUES (1, 7, 'tenant');
			INSERT INTO "${target}".child VALUES (4, 1, 7);
		`);
		const adapter = await createPgsqlAdapterForSchema(target);
		const orm = createOrm({ model: declaration.model, adapter });
		expect(await orm.select('child').include('parent').execute()).toEqual([
			{
				id: 4,
				parent_id: 1,
				tenant_id: 7,
				parent: { id: 1, tenant_id: 7, label: 'tenant' },
			},
		]);
	});

	async function introspectInto(
		source: string,
		options: readonly string[] = [],
		url = process.env.DATABASE_URL as string,
	) {
		const directory = await mkdtemp(
			join(repositoryRoot, '.dbsp-introspect-command-'),
		);
		directories.push(directory);
		const output = join(directory, 'dbsp.schema.ts');
		await writeFile(output, 'previous export');
		const result = executeCli(directory, [
			'introspect',
			'--db',
			url,
			'--schema-name',
			source,
			'--out',
			output,
			...options,
		]);
		return { result, output, written: await readFile(output, 'utf8') };
	}

	/** The address of a new role that can select these columns of the schema only. */
	async function readerOf(source: string, columns: readonly string[]) {
		const pool = await getTestPool();
		const role = `${source}_reader`;
		await pool.query(`
			CREATE ROLE "${role}" LOGIN PASSWORD 'reader';
			GRANT USAGE ON SCHEMA "${source}" TO "${role}";
			${columns.map((item) => `GRANT SELECT ${item.replace(' ON ', ` ON "${source}".`)} TO "${role}";`).join('\n')}
			DO $$ BEGIN
				IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
					GRANT USAGE ON SCHEMA dbsp_meta TO "${role}";
					GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO "${role}";
				END IF;
			END $$;
		`);
		onTestFinished(async () => {
			await pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
		});
		const url = new URL(process.env.DATABASE_URL as string);
		url.username = role;
		url.password = 'reader';
		return url.toString();
	}

	describe('relation names after another foreign key is added (#1898)', () => {
		const names = async (source: string, casing?: 'snake_case') => {
			const { model } = await exportCatalog(source, casing);
			return Object.fromEntries(
				[...model.relations.values()].map(
					({ name, source: table, type, foreignKey, target, ...keys }) => [
						`${table}.${name}`,
						`${type} ${[foreignKey].flat().join(',')} to ${target} by ${[keys.sourceKey ?? keys.targetKey].flat().join(',')}`,
					],
				),
			);
		};

		it.each([
			{
				title: 'a composite key with the same first column',
				tables: `
					CREATE TABLE $S.members (tenant_id integer, id integer, PRIMARY KEY (tenant_id, id));
					CREATE TABLE $S.orders (id integer PRIMARY KEY, tenant_id integer, buyer_id integer, seller_id integer,
						CONSTRAINT z_buyer FOREIGN KEY (tenant_id, buyer_id) REFERENCES $S.members)`,
				added: `ALTER TABLE $S.orders ADD CONSTRAINT a_seller FOREIGN KEY (tenant_id, seller_id) REFERENCES $S.members`,
				before: {
					'orders.tenant':
						'belongsTo tenant_id,buyer_id to members by tenant_id,id',
					'members.tenant_orders':
						'hasMany tenant_id,buyer_id to orders by tenant_id,id',
				},
				after: {
					'orders.tenant_seller':
						'belongsTo tenant_id,seller_id to members by tenant_id,id',
					'members.tenant_seller_orders':
						'hasMany tenant_id,seller_id to orders by tenant_id,id',
					'orders.tenant_buyer':
						'belongsTo tenant_id,buyer_id to members by tenant_id,id',
					'members.tenant_buyer_orders':
						'hasMany tenant_id,buyer_id to orders by tenant_id,id',
				},
			},
			{
				title: 'a key on the same column',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY, code integer UNIQUE);
					CREATE TABLE $S.things (id integer PRIMARY KEY, owner_id integer,
						CONSTRAINT z_id FOREIGN KEY (owner_id) REFERENCES $S.owners (id))`,
				added: `ALTER TABLE $S.things ADD CONSTRAINT a_code FOREIGN KEY (owner_id) REFERENCES $S.owners (code)`,
				before: {
					'things.owner': 'belongsTo owner_id to owners by id',
					'owners.owner_things': 'hasMany owner_id to things by id',
				},
				after: {
					'things.a_code': 'belongsTo owner_id to owners by code',
					'owners.a_code_things': 'hasMany owner_id to things by code',
					'things.z_id': 'belongsTo owner_id to owners by id',
					'owners.z_id_things': 'hasMany owner_id to things by id',
				},
			},
			{
				title: 'a key whose column has the name that avoids a column',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY);
					CREATE TABLE $S.things (id integer PRIMARY KEY, owner integer CONSTRAINT z_owner REFERENCES $S.owners, owner_ref_id integer)`,
				added: `ALTER TABLE $S.things ADD CONSTRAINT a_ref FOREIGN KEY (owner_ref_id) REFERENCES $S.owners`,
				before: {
					'things.owner_ref': 'belongsTo owner to owners by id',
					'owners.owner_things': 'hasMany owner to things by id',
				},
				after: {
					'things.owner_owners': 'belongsTo owner to owners by id',
					'owners.owner_things': 'hasMany owner to things by id',
					'things.owner_ref_ref': 'belongsTo owner_ref_id to owners by id',
					'owners.owner_ref_things': 'hasMany owner_ref_id to things by id',
				},
			},
			{
				title: 'a key of the table to itself',
				tables: `
					CREATE TABLE $S.regions (parent_id integer, area integer, PRIMARY KEY (parent_id, area));
					CREATE TABLE $S.nodes (id integer PRIMARY KEY, parent_id integer, area integer,
						CONSTRAINT a_region FOREIGN KEY (parent_id, area) REFERENCES $S.regions)`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT z_self FOREIGN KEY (parent_id) REFERENCES $S.nodes`,
				before: {
					'nodes.parent':
						'belongsTo parent_id,area to regions by parent_id,area',
					'regions.parent_nodes':
						'hasMany parent_id,area to nodes by parent_id,area',
				},
				after: {
					'nodes.parent_nodes': 'belongsTo parent_id to nodes by id',
					'nodes.children': 'hasMany parent_id to nodes by id',
					'nodes.ancestors': 'hasMany parent_id to nodes by id',
					'nodes.descendants': 'hasMany parent_id to nodes by id',
					'nodes.parent_area':
						'belongsTo parent_id,area to regions by parent_id,area',
					'regions.parent_nodes':
						'hasMany parent_id,area to nodes by parent_id,area',
				},
			},
			{
				title: 'a composite key of the table to itself',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY);
					CREATE TABLE $S.nodes (id integer, area integer, nodes_id integer CONSTRAINT z_owner REFERENCES $S.owners,
						up_id integer, up_area integer, PRIMARY KEY (id, area))`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT a_up FOREIGN KEY (up_id, up_area) REFERENCES $S.nodes`,
				before: {
					'nodes.nodes': 'belongsTo nodes_id to owners by id',
					'owners.nodes_nodes': 'hasMany nodes_id to nodes by id',
				},
				after: {
					'nodes.nodes_owners': 'belongsTo nodes_id to owners by id',
					'owners.nodes_nodes': 'hasMany nodes_id to nodes by id',
					'nodes.up': 'belongsTo up_id,up_area to nodes by id,area',
					'nodes.up_up_area_nodes_ref':
						'hasMany up_id,up_area to nodes by id,area',
				},
			},
			{
				title:
					'a key with the constraint name children, on the column of a hierarchy',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY);
					CREATE TABLE $S.nodes (id integer PRIMARY KEY, parent_owners integer, parent_id integer CONSTRAINT z_self REFERENCES $S.nodes)`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT children FOREIGN KEY (parent_id) REFERENCES $S.owners`,
				before: {
					'nodes.parent': 'belongsTo parent_id to nodes by id',
					'nodes.children': 'hasMany parent_id to nodes by id',
					'nodes.ancestors': 'hasMany parent_id to nodes by id',
					'nodes.descendants': 'hasMany parent_id to nodes by id',
				},
				after: {
					'nodes.parent_nodes': 'belongsTo parent_id to nodes by id',
					'nodes.children_ref': 'hasMany parent_id to nodes by id',
					'nodes.children_5920abd3': 'belongsTo parent_id to owners by id',
					'owners.parent_nodes': 'hasMany parent_id to nodes by id',
				},
			},
			{
				title: 'a second key of the table to itself on one column',
				tables: `
					CREATE TABLE $S.nodes (id integer PRIMARY KEY, code integer UNIQUE, parent_id integer CONSTRAINT z_self REFERENCES $S.nodes)`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT a_code FOREIGN KEY (parent_id) REFERENCES $S.nodes (code)`,
				before: {
					'nodes.parent': 'belongsTo parent_id to nodes by id',
					'nodes.children': 'hasMany parent_id to nodes by id',
					'nodes.ancestors': 'hasMany parent_id to nodes by id',
					'nodes.descendants': 'hasMany parent_id to nodes by id',
				},
				after: {
					'nodes.a_code_parent': 'belongsTo parent_id to nodes by code',
					'nodes.a_code_children': 'hasMany parent_id to nodes by code',
					'nodes.z_self_parent': 'belongsTo parent_id to nodes by id',
					'nodes.z_self_children': 'hasMany parent_id to nodes by id',
				},
			},
			{
				title: 'a key whose column has the constraint name of another',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY, z_owner_things integer, owner_things integer, owner_things_ref integer);
					CREATE TABLE $S.things (id integer PRIMARY KEY, owner_id integer CONSTRAINT z_owner REFERENCES $S.owners,
						owner integer, owner_ref integer, owner_owners integer, z_owner integer, z_owner_2_id integer);
					CREATE TABLE $S.things_2 (id integer PRIMARY KEY, z_owner_id integer)`,
				added: `
					ALTER TABLE $S.things ADD CONSTRAINT a_two FOREIGN KEY (z_owner_2_id) REFERENCES $S.owners;
					ALTER TABLE $S.things_2 ADD CONSTRAINT b_two FOREIGN KEY (z_owner_id) REFERENCES $S.owners`,
				before: {
					'things.z_owner_2e2e6e42': 'belongsTo owner_id to owners by id',
					'owners.z_owner_things_caeabdd4': 'hasMany owner_id to things by id',
				},
				after: {
					'things.z_owner_2e2e6e42': 'belongsTo owner_id to owners by id',
					'owners.z_owner_things_caeabdd4': 'hasMany owner_id to things by id',
					'things.z_owner_2': 'belongsTo z_owner_2_id to owners by id',
					'owners.z_owner_2_things': 'hasMany z_owner_2_id to things by id',
					'things_2.z_owner': 'belongsTo z_owner_id to owners by id',
					'owners.z_owner_things_2': 'hasMany z_owner_id to things_2 by id',
				},
			},
			{
				title: 'a key whose constraint is not a word',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY, code integer UNIQUE);
					CREATE TABLE $S.nodes (id integer PRIMARY KEY, parent integer, parent_ref integer, parent_nodes integer,
						parent_id integer CONSTRAINT "z self" REFERENCES $S.nodes,
						owner_id integer CONSTRAINT "owner-$id" REFERENCES $S.owners)`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT "owner-$code" FOREIGN KEY (owner_id) REFERENCES $S.owners (code)`,
				before: {
					'nodes.z_self_parent': 'belongsTo parent_id to nodes by id',
					'nodes.children': 'hasMany parent_id to nodes by id',
					'nodes.ancestors': 'hasMany parent_id to nodes by id',
					'nodes.descendants': 'hasMany parent_id to nodes by id',
					'nodes.owner': 'belongsTo owner_id to owners by id',
					'owners.owner_nodes': 'hasMany owner_id to nodes by id',
				},
				after: {
					'nodes.z_self_parent': 'belongsTo parent_id to nodes by id',
					'nodes.children': 'hasMany parent_id to nodes by id',
					'nodes.ancestors': 'hasMany parent_id to nodes by id',
					'nodes.descendants': 'hasMany parent_id to nodes by id',
					'nodes.owner_$code': 'belongsTo owner_id to owners by code',
					'owners.owner_$code_nodes': 'hasMany owner_id to nodes by code',
					'nodes.owner_$id': 'belongsTo owner_id to owners by id',
					'owners.owner_$id_nodes': 'hasMany owner_id to nodes by id',
				},
			},
			{
				title: 'a key whose column has a name that former exports numbered',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY, code integer UNIQUE, rank integer UNIQUE);
					CREATE TABLE $S.nodes (id integer, area integer, up_id integer, up_area integer, PRIMARY KEY (id, area),
						CONSTRAINT z_up FOREIGN KEY (up_id, up_area) REFERENCES $S.nodes);
					CREATE TABLE $S.things (id integer PRIMARY KEY, owner_ref2_id integer, owner_id integer,
						CONSTRAINT a FOREIGN KEY (owner_id) REFERENCES $S.owners (id),
						CONSTRAINT b FOREIGN KEY (owner_id) REFERENCES $S.owners (code),
						CONSTRAINT c FOREIGN KEY (owner_id) REFERENCES $S.owners (rank))`,
				added: `ALTER TABLE $S.things ADD CONSTRAINT d FOREIGN KEY (owner_ref2_id) REFERENCES $S.owners;
					CREATE TABLE $S.things_ref2 (id integer PRIMARY KEY, owner_id integer CONSTRAINT e REFERENCES $S.owners)`,
				before: {
					'nodes.up': 'belongsTo up_id,up_area to nodes by id,area',
					'nodes.nodes': 'hasMany up_id,up_area to nodes by id,area',
					'things.a': 'belongsTo owner_id to owners by id',
					'owners.a_things': 'hasMany owner_id to things by id',
					'things.b': 'belongsTo owner_id to owners by code',
					'owners.b_things': 'hasMany owner_id to things by code',
					'things.c': 'belongsTo owner_id to owners by rank',
					'owners.c_things': 'hasMany owner_id to things by rank',
				},
				after: {
					'things.owner_ref2_ref': 'belongsTo owner_ref2_id to owners by id',
					'owners.owner_ref2_things': 'hasMany owner_ref2_id to things by id',
					'things_ref2.owner': 'belongsTo owner_id to owners by id',
					'owners.owner_things_ref2_ref':
						'hasMany owner_id to things_ref2 by id',
					'nodes.up': 'belongsTo up_id,up_area to nodes by id,area',
					'nodes.nodes': 'hasMany up_id,up_area to nodes by id,area',
					'things.a': 'belongsTo owner_id to owners by id',
					'owners.a_things': 'hasMany owner_id to things by id',
					'things.b': 'belongsTo owner_id to owners by code',
					'owners.b_things': 'hasMany owner_id to things by code',
					'things.c': 'belongsTo owner_id to owners by rank',
					'owners.c_things': 'hasMany owner_id to things by rank',
				},
			},
			{
				title: 'a key whose column ends like a numbered name',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY);
					CREATE TABLE $S.things (id integer PRIMARY KEY, owner_id integer, owner_ref2_id integer CONSTRAINT b REFERENCES $S.owners)`,
				added: `ALTER TABLE $S.things ADD CONSTRAINT a FOREIGN KEY (owner_id) REFERENCES $S.owners`,
				before: {
					'things.owner_ref2': 'belongsTo owner_ref2_id to owners by id',
					'owners.owner_ref2_things': 'hasMany owner_ref2_id to things by id',
				},
				after: {
					'things.owner': 'belongsTo owner_id to owners by id',
					'owners.owner_things': 'hasMany owner_id to things by id',
					'things.owner_ref2': 'belongsTo owner_ref2_id to owners by id',
					'owners.owner_ref2_things': 'hasMany owner_ref2_id to things by id',
				},
			},
			{
				title: 'a key whose constraint differs by a dot',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY, code integer UNIQUE, rank integer UNIQUE);
					CREATE TABLE $S.things (id integer PRIMARY KEY, owner_id integer,
						CONSTRAINT "z.owner_key" FOREIGN KEY (owner_id) REFERENCES $S.owners (id),
						CONSTRAINT z_owner_key FOREIGN KEY (owner_id) REFERENCES $S.owners (code))`,
				added: `ALTER TABLE $S.things ADD CONSTRAINT "z.owner.key" FOREIGN KEY (owner_id) REFERENCES $S.owners (rank)`,
				before: {
					'things.z_owner_key_5390b521': 'belongsTo owner_id to owners by id',
					'owners.z_owner_key_things_768c1913':
						'hasMany owner_id to things by id',
					'things.z_owner_key_7054f7d5': 'belongsTo owner_id to owners by code',
					'owners.z_owner_key_things_7c214413':
						'hasMany owner_id to things by code',
				},
				after: {
					'things.z_owner_key_c8007961': 'belongsTo owner_id to owners by rank',
					'owners.z_owner_key_things_dc443cc8':
						'hasMany owner_id to things by rank',
					'things.z_owner_key_5390b521': 'belongsTo owner_id to owners by id',
					'owners.z_owner_key_things_768c1913':
						'hasMany owner_id to things by id',
					'things.z_owner_key_7054f7d5': 'belongsTo owner_id to owners by code',
					'owners.z_owner_key_things_7c214413':
						'hasMany owner_id to things by code',
				},
			},
			{
				title: 'a hierarchy that needs ancestors and descendants',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY);
					CREATE TABLE $S.nodes (id integer PRIMARY KEY, parent_id integer,
						ancestors_id integer CONSTRAINT a REFERENCES $S.owners, descendants_id integer CONSTRAINT d REFERENCES $S.owners)`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT z_self FOREIGN KEY (parent_id) REFERENCES $S.nodes`,
				before: {
					'nodes.ancestors_ref': 'belongsTo ancestors_id to owners by id',
					'owners.ancestors_nodes': 'hasMany ancestors_id to nodes by id',
					'nodes.descendants_ref': 'belongsTo descendants_id to owners by id',
					'owners.descendants_nodes': 'hasMany descendants_id to nodes by id',
				},
				after: {
					'nodes.parent': 'belongsTo parent_id to nodes by id',
					'nodes.children': 'hasMany parent_id to nodes by id',
					'nodes.ancestors': 'hasMany parent_id to nodes by id',
					'nodes.descendants': 'hasMany parent_id to nodes by id',
					'nodes.ancestors_ref': 'belongsTo ancestors_id to owners by id',
					'owners.ancestors_nodes': 'hasMany ancestors_id to nodes by id',
					'nodes.descendants_ref': 'belongsTo descendants_id to owners by id',
					'owners.descendants_nodes': 'hasMany descendants_id to nodes by id',
				},
			},
			{
				title: 'a key whose constraint has the name that a hierarchy uses',
				tables: `
					CREATE TABLE $S.owners (id integer PRIMARY KEY);
					CREATE TABLE $S.nodes (id integer PRIMARY KEY, _type_id integer CONSTRAINT z_self REFERENCES $S.nodes, owner_id integer)`,
				added: `ALTER TABLE $S.nodes ADD CONSTRAINT ".type" FOREIGN KEY (owner_id) REFERENCES $S.owners`,
				before: {
					'nodes._type': 'belongsTo _type_id to nodes by id',
					'nodes._types': 'hasMany _type_id to nodes by id',
					'nodes.ancestors': 'hasMany _type_id to nodes by id',
					'nodes.descendants': 'hasMany _type_id to nodes by id',
				},
				after: {
					'nodes._type': 'belongsTo _type_id to nodes by id',
					'nodes._types': 'hasMany _type_id to nodes by id',
					'nodes.ancestors': 'hasMany _type_id to nodes by id',
					'nodes.descendants': 'hasMany _type_id to nodes by id',
					'nodes.owner': 'belongsTo owner_id to owners by id',
					'owners.owner_nodes': 'hasMany owner_id to nodes by id',
				},
			},
			{
				title: 'a key when a table name could mean two relations',
				tables: `
					CREATE TABLE $S.members (id integer PRIMARY KEY);
					CREATE TABLE $S.owner_items (id integer PRIMARY KEY, members_id integer CONSTRAINT z_member REFERENCES $S.members, reviewer_id integer);
					CREATE TABLE $S.items (id integer PRIMARY KEY, owner_id integer CONSTRAINT z_owner REFERENCES $S.members)`,
				added: `ALTER TABLE $S.owner_items ADD CONSTRAINT a_reviewer FOREIGN KEY (reviewer_id) REFERENCES $S.members`,
				before: {
					'items.owner': 'belongsTo owner_id to members by id',
					'members.owner_items': 'hasMany owner_id to items by id',
					'owner_items.members': 'belongsTo members_id to members by id',
					'members.members_owner_items':
						'hasMany members_id to owner_items by id',
				},
				after: {
					'items.owner': 'belongsTo owner_id to members by id',
					'members.owner_items_ref': 'hasMany owner_id to items by id',
					'owner_items.members_ref': 'belongsTo members_id to members by id',
					'members.members_owner_items':
						'hasMany members_id to owner_items by id',
					'owner_items.reviewer': 'belongsTo reviewer_id to members by id',
					'members.reviewer_owner_items':
						'hasMany reviewer_id to owner_items by id',
				},
			},
		])(
			'never gives a name to $title',
			async ({ tables, added, before, after }) => {
				const source = await emptySchema();
				const pool = await getTestPool();
				await pool.query(tables.replaceAll('$S', `"${source}"`));
				expect(await names(source)).toEqual(before);
				await pool.query(added.replaceAll('$S', `"${source}"`));
				expect(await names(source)).toEqual(after);
				const { model } = await exportCatalog(source);
				const { rows } = await pool.query(
					`SELECT conname AS name,
						ARRAY(SELECT attname::text FROM unnest(conkey) WITH ORDINALITY k (n, i) JOIN pg_attribute ON attrelid = conrelid AND attnum = n ORDER BY i) AS columns,
						ARRAY(SELECT attname::text FROM unnest(confkey) WITH ORDINALITY k (n, i) JOIN pg_attribute ON attrelid = confrelid AND attnum = n ORDER BY i) AS "references"
					FROM pg_constraint WHERE contype = 'f' AND connamespace = $1::regnamespace ORDER BY conname COLLATE "C"`,
					[source],
				);
				expect(
					[...model.tables.values()]
						.flatMap(({ foreignKeys }) => foreignKeys)
						.map((fk) => ({
							name: readForeignKeyName(fk)?.name ?? '',
							columns: fk.columns,
							references: fk.references.columns,
						}))
						.sort((a, b) => (a.name < b.name ? -1 : 1)),
				).toEqual(rows);
			},
		);

		it.each([
			['a column', '', 'z_owner_2e2e6e42 integer'],
			[
				'another foreign key',
				'',
				'z_owner_2e2e6e42_id integer CONSTRAINT a REFERENCES $S.owners',
			],
			[
				'a column of the other table',
				', z_owner_things_caeabdd4 integer',
				'spare integer',
			],
		])(
			'refuses the export when %s has the last name of a relation',
			async (_, inOwners, inThings) => {
				const source = await emptySchema();
				await (await getTestPool()).query(
					`CREATE TABLE $S.owners (id integer PRIMARY KEY, z_owner_things integer, owner_things integer, owner_things_ref integer${inOwners});
				CREATE TABLE $S.things (id integer PRIMARY KEY, owner_id integer CONSTRAINT z_owner REFERENCES $S.owners,
					owner integer, owner_ref integer, owner_owners integer, z_owner integer, ${inThings})`.replaceAll(
						'$S',
						`"${source}"`,
					),
				);
				const { result, written } = await introspectInto(source, [
					'--db-casing',
					'preserve',
				]);
				expect(result.status).toBe(1);
				expect(result.stderr.trim()).toBe(
					inOwners
						? '❌ No relation name is left on table "owners" for one of its foreign keys. These names are not free: owner_things, owner_things_ref, z_owner_things, z_owner_things_caeabdd4. Rename the constraint of the foreign key: the last name comes from it.'
						: '❌ No relation name is left on table "things" for one of its foreign keys. These names are not free: owner, owner_ref, owner_owners, z_owner, z_owner_2e2e6e42. Rename the constraint of the foreign key: the last name comes from it.',
				);
				expect(written).toBe('previous export');
			},
		);

		it('refuses the export when a key could have the last name of a hierarchy', async () => {
			const source = await emptySchema();
			await (await getTestPool()).query(`
				CREATE TABLE "${source}".owners (id integer PRIMARY KEY);
				CREATE TABLE "${source}".nodes (id integer PRIMARY KEY, parent integer, parent_ref integer, parent_nodes integer, z_self_parent integer,
					parent_owners integer, parent_id integer CONSTRAINT z_self REFERENCES "${source}".nodes);
				ALTER TABLE "${source}".nodes ADD CONSTRAINT z_self_parent_29f0909b FOREIGN KEY (parent_id) REFERENCES "${source}".owners;
			`);
			const { result, written } = await introspectInto(source, [
				'--db-casing',
				'preserve',
			]);
			expect(result.status).toBe(1);
			expect(result.stderr.trim()).toBe(
				'❌ No relation name is left on table "nodes" for one of its foreign keys. These names are not free: parent, parent_ref, parent_nodes, z_self_parent, z_self_parent_29f0909b. Rename the constraint of the foreign key: the last name comes from it.',
			);
			expect(written).toBe('previous export');
		});

		it.each([
			['a', 'b'],
			['b', 'a'],
		])(
			'names two composite keys after their columns when their constraints are %s and %s',
			async (first, second) => {
				const source = await emptySchema();
				await (await getTestPool()).query(`
				CREATE TABLE "${source}".members (tenant_id integer, id integer, PRIMARY KEY (tenant_id, id));
				CREATE TABLE "${source}".orders (id integer PRIMARY KEY, tenant_id integer, buyer_id integer, shop_seller_id integer,
					CONSTRAINT ${first} FOREIGN KEY (tenant_id, buyer_id) REFERENCES "${source}".members,
					CONSTRAINT ${second} FOREIGN KEY (tenant_id, shop_seller_id) REFERENCES "${source}".members);
			`);
				expect(await names(source, 'snake_case')).toEqual({
					'orders.tenant_buyer':
						'belongsTo tenantId,buyerId to members by tenantId,id',
					'members.tenant_buyer_orders':
						'hasMany tenantId,buyerId to orders by tenantId,id',
					'orders.tenant_shopSeller':
						'belongsTo tenantId,shopSellerId to members by tenantId,id',
					'members.tenant_shopSeller_orders':
						'hasMany tenantId,shopSellerId to orders by tenantId,id',
				});
			},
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
			CREATE TABLE "${source}".note (id integer PRIMARY KEY, multi_id integer REFERENCES "${source}".multi);
			CREATE TABLE "${source}".tag (id integer PRIMARY KEY, parent_id integer REFERENCES "${source}".parents);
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
		const { model, output } = await exportCatalog(source);
		const { dbSchema } = await import(pathToFileURL(output).href);
		expect(dbSchema.tables.parents.multi).toBeUndefined();
		expect(dbSchema.tables.tag.parent.multi).toBeUndefined();
		expect(dbSchema.tables.multi.parents).toBeUndefined();
		expect(dbSchema.tables.note.multi.parents).toBeUndefined();
		const navigations = (table: string) =>
			model
				.getRelationsFrom(table)
				.filter(({ target }) => target === 'multi' || target === 'parents')
				.map(({ name, type, target, foreignKey, sourceKey, targetKey }) => ({
					name,
					type,
					target,
					foreignKey,
					key: sourceKey ?? targetKey,
				}));
		expect(navigations('parents')).toEqual([
			{
				name: 'billed_to_multi',
				type: 'hasMany',
				target: 'multi',
				foreignKey: 'billed_to',
				key: ['id'],
			},
			{
				name: 'recipient_multi',
				type: 'hasMany',
				target: 'multi',
				foreignKey: 'recipient',
				key: ['id'],
			},
		]);
		expect(navigations('multi')).toEqual([
			{
				name: 'billed_to_ref',
				type: 'belongsTo',
				target: 'parents',
				foreignKey: 'billed_to',
				key: ['id'],
			},
			{
				name: 'recipient_ref',
				type: 'belongsTo',
				target: 'parents',
				foreignKey: 'recipient',
				key: ['id'],
			},
		]);
		const adapter = await createPgsqlAdapterForSchema(source);
		const compile = vi.spyOn(adapter, 'compile');
		const execute = vi.spyOn(adapter, 'execute');
		const orm = createOrm({ model, adapter });
		try {
			await expect(
				orm.select('multi').include('parents').execute(),
			).rejects.toMatchObject({
				name: 'RelationNotFoundError',
				available: expect.arrayContaining(['billed_to_ref', 'recipient_ref']),
			});
			expect(compile).not.toHaveBeenCalled();
			expect(execute).not.toHaveBeenCalled();
			expect(
				await orm
					.select('multi')
					.include('parents', { via: 'recipient_ref' })
					.execute(),
			).toEqual([
				{ id: 3, billed_to: 1, recipient: 2, recipient_ref: { id: 2 } },
			]);
			expect(execute).toHaveBeenCalled();
		} finally {
			compile.mockRestore();
			execute.mockRestore();
		}
		expect(() => orm.select('parents').include('multi').plan()).toThrow(
			expect.objectContaining({
				available: expect.arrayContaining([
					'billed_to_multi',
					'recipient_multi',
				]),
			}),
		);
		expect(() => orm.select('multi').include('parents').plan()).toThrow(
			expect.objectContaining({
				available: expect.arrayContaining(['billed_to_ref', 'recipient_ref']),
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
		expect(
			await orm
				.select('parents')
				.orderBy('id')
				.include('billed_to_multi')
				.include('recipient_multi')
				.execute(),
		).toEqual([
			{
				id: 1,
				billed_to_multi: [{ id: 3, billed_to: 1, recipient: 2 }],
				recipient_multi: [],
			},
			{
				id: 2,
				billed_to_multi: [],
				recipient_multi: [{ id: 3, billed_to: 1, recipient: 2 }],
			},
		]);
		expect(model.getRelationsFrom('parent_with_owner')).toMatchObject([
			{
				name: 'owner_registrations_owners',
				type: 'belongsTo',
				target: 'owners',
			},
			{
				name: 'registrations_owner_id_fkey_registrations',
				type: 'hasMany',
				target: 'registrations',
			},
		]);
		expect(
			await orm
				.select('parent_with_owner')
				.include('owner_registrations_owners')
				.include('registrations_owner_id_fkey_registrations')
				.execute(),
		).toEqual([
			{
				id: 5,
				owner_registrations: 4,
				owner_registrations_owners: { id: 4 },
				registrations_owner_id_fkey_registrations: [
					{ owner_id: 5 },
					{ owner_id: 5 },
				],
			},
		]);
		const expectedForeignKeys = [
			{
				table: 'multi',
				name: 'multi_billed_to_fkey',
				column: 'billed_to',
				target: 'parents',
				action: 'NO ACTION',
				deferred: false,
			},
			{
				table: 'multi',
				name: 'multi_recipient_fkey',
				column: 'recipient',
				target: 'parents',
				action: 'NO ACTION',
				deferred: false,
			},
			{
				table: 'parent_with_owner',
				name: 'parent_with_owner_owner_registrations_fkey',
				column: 'owner_registrations',
				target: 'owners',
				action: 'NO ACTION',
				deferred: false,
			},
			{
				table: 'registrations',
				name: 'registrations_owner_id_fkey',
				column: 'owner_id',
				target: 'parent_with_owner',
				action: 'NO ACTION',
				deferred: false,
			},
		];
		const related = ['multi', 'parent_with_owner', 'registrations'];
		expect(
			related.flatMap((table) =>
				model.getTable(table)!.foreignKeys.map((fk) => ({
					table,
					name: fk.name,
					column: fk.columns[0],
					target: fk.references.table,
					action: fk.onDelete ?? 'NO ACTION',
					deferred: fk.deferred ?? false,
				})),
			),
		).toEqual(expectedForeignKeys);
		const { rows: catalog } = await pool.query(
			`SELECT source.relname AS "table", fk.conname AS name, attr.attname AS "column",
			        target.relname AS target,
			        CASE fk.confdeltype WHEN 'a' THEN 'NO ACTION' ELSE fk.confdeltype::text END AS action,
			        fk.condeferred AS deferred
			 FROM pg_constraint fk
			 JOIN pg_class source ON source.oid = fk.conrelid
			 JOIN pg_class target ON target.oid = fk.confrelid
			 JOIN pg_attribute attr ON attr.attrelid = fk.conrelid AND attr.attnum = fk.conkey[1]
			 WHERE fk.contype = 'f' AND fk.conrelid = ANY($1::regclass[])
			 ORDER BY source.relname, fk.conname`,
			[related.map((table) => `${source}.${table}`)],
		);
		expect(catalog).toEqual(expectedForeignKeys);
	});

	describe('names that dbCasing does not give back (#1520)', () => {
		it.each([
			{
				title: 'two columns that take one name',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, account_i_d integer, account_id integer)`,
				options: [],
				names:
					'column "account_i_d" of table "plain" becomes "account_id", the name of another column',
			},
			{
				title: 'two columns that take a name the table does not have',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, "accountId" integer, account_i_d integer)`,
				options: [],
				names:
					'column "account_i_d" of table "plain" becomes "account_id", like column "accountId"',
			},
			{
				title: 'two columns written with one model name',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, "userName" text, user_name text)`,
				options: [],
				names:
					'column "userName" of table "plain" becomes "user_name", the name of another column',
			},
			{
				title: 'two exported tables',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE TABLE "${schema}".accounts (id integer PRIMARY KEY)`,
				options: [],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a table left out of the export',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE TABLE "${schema}".accounts (id integer PRIMARY KEY)`,
				options: ['--include', 'Accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a view left out of the export',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE VIEW "${schema}".accounts AS SELECT 1 AS id`,
				options: ['--exclude', 'accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a materialized view',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE MATERIALIZED VIEW "${schema}".accounts AS SELECT 1 AS id`,
				options: ['--exclude', 'accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a column that takes the name of one that changes too',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, _score integer, __score integer)`,
				options: [],
				names:
					'column "__score" of table "plain" becomes "_score", the name of another column',
			},
			{
				title: 'a column whose new name is cut to 63 bytes',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaBC" integer, aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_b integer)`,
				options: [],
				names:
					'column "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaBC" of table "plain" becomes "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_b", the name of another column',
			},
			{
				title: 'two tables that take a name the schema does not have',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."accountId" (id integer PRIMARY KEY); CREATE TABLE "${schema}".account_i_d (id integer PRIMARY KEY)`,
				options: [],
				names:
					'table "account_i_d" becomes "account_id", like table "accountId"',
			},
			{
				title: 'a partitioned table',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE TABLE "${schema}".accounts (id integer) PARTITION BY RANGE (id)`,
				options: ['--exclude', 'accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a sequence',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE SEQUENCE "${schema}".accounts`,
				options: ['--exclude', 'accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a foreign table',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE EXTENSION IF NOT EXISTS file_fdw; CREATE SERVER "${schema}" FOREIGN DATA WRAPPER file_fdw; CREATE FOREIGN TABLE "${schema}".accounts (id integer) SERVER "${schema}" OPTIONS (filename '/dev/null')`,
				options: ['--exclude', 'accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a table that takes the name of one that changes too',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"._accounts (id integer PRIMARY KEY); CREATE TABLE "${schema}".__accounts (id integer PRIMARY KEY)`,
				options: [],
				names:
					'table "__accounts" becomes "_accounts", the name of another relation of the schema',
			},
			{
				title: 'a table whose new name is cut inside a character',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}"."éééééééééééééééééééééééééééééaaBé" (id integer PRIMARY KEY); CREATE TABLE "${schema}"."éééééééééééééééééééééééééééééaa_b" (id integer PRIMARY KEY)`,
				options: [],
				names:
					'table "éééééééééééééééééééééééééééééaaBé" becomes "éééééééééééééééééééééééééééééaa_b", the name of another relation of the schema',
			},
			{
				title: 'a column that takes the name of a system column',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, "Ctid" text, "Xmin" text)`,
				options: [],
				names:
					'column "Ctid" of table "plain" becomes "ctid", the name of another column; column "Xmin" of table "plain" becomes "xmin", the name of another column',
			},
			{
				title: 'several names at once',
				ddl: (schema: string) =>
					`CREATE TABLE "${schema}".plain (id integer PRIMARY KEY, "userName" text, user_name text); CREATE TABLE "${schema}"."Accounts" (id integer PRIMARY KEY); CREATE VIEW "${schema}".accounts AS SELECT 1 AS id`,
				options: ['--exclude', 'accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema; column "userName" of table "plain" becomes "user_name", the name of another column',
			},
		])(
			'refuses $title before it writes the file',
			async ({ ddl, options, names }) => {
				const source = await emptySchema();
				const pool = await getTestPool();
				onTestFinished(async () => {
					await pool.query(`DROP SERVER IF EXISTS "${source}" CASCADE`);
				});
				await pool.query(ddl(source));
				const { result, written } = await introspectInto(source, options);
				expect(result.status).toBe(1);
				expect(written).toBe('previous export');
				expect(result.stderr.trim()).toBe(
					`❌ dbCasing "snake_case" gives two names of the database one name: ${names}. Export with --db-casing preserve, or rename one of them in the database.`,
				);
				const kept = await introspectInto(source, [
					...options,
					'--db-casing',
					'preserve',
				]);
				expect(kept.result.status).toBe(0);
				expect(kept.written).toContain('export const dbSchema');
				expect(kept.result.stdout).not.toContain('does not give back');
			},
		);

		it.each(['preserve', 'camelCase'])(
			'keeps both columns and the foreign key of one with %s',
			async (casing) => {
				const source = await emptySchema();
				await (await getTestPool()).query(`
				CREATE TABLE "${source}".parent (id integer PRIMARY KEY);
				CREATE TABLE "${source}".child (
					id integer PRIMARY KEY, "parentId" integer UNIQUE,
					parent_id integer NOT NULL REFERENCES "${source}".parent
				);
			`);
				const { result, output } = await introspectInto(source, [
					'--db-casing',
					casing,
				]);
				expect(result.status).toBe(0);
				expect(result.stdout).not.toContain('does not give back');
				const { model } = await loadSchema(output);
				const child = model.getTable('child');
				expect(
					child?.columns.map(({ name, nullable, unique }) => [
						name,
						nullable,
						unique ?? false,
					]),
				).toEqual([
					['id', false, false],
					['parentId', true, true],
					['parent_id', false, false],
				]);
				expect(child?.foreignKeys.map(({ columns }) => columns)).toEqual([
					['parent_id'],
				]);
			},
		);

		it('refuses the name of a column that the user cannot read, and creates no file', async () => {
			const source = await emptySchema();
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${source}".plain (id integer PRIMARY KEY, "userName" text, user_name text)`,
			);
			const url = await readerOf(source, ['(id, "userName") ON plain']);
			const absent = join('absent', 'dbsp.schema.ts');
			const { result, output } = await introspectInto(
				source,
				['--out', absent],
				url,
			);
			expect(result.status).toBe(1);
			expect(result.stderr.trim()).toBe(
				'❌ dbCasing "snake_case" gives two names of the database one name: column "userName" of table "plain" becomes "user_name", the name of another column. Export with --db-casing preserve, or rename one of them in the database.',
			);
			await expect(readFile(join(dirname(output), absent))).rejects.toThrow(
				'ENOENT',
			);
		});

		it('warns about names that become names the database does not have', async () => {
			const source = await emptySchema();
			const other = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE "${source}".lone (id integer PRIMARY KEY, "userName" text, line_1 text);
				CREATE TABLE "${source}".other (id integer PRIMARY KEY, user_name text);
				CREATE TABLE "${source}".third (id integer PRIMARY KEY, "userName" text);
				CREATE TABLE "${source}"."Accounts" (id integer PRIMARY KEY);
				CREATE TABLE "${source}".hidden (line integer, "userName" text, user_name text);
				CREATE INDEX accounts ON "${source}".hidden (line);
				CREATE TABLE "${other}".accounts (id integer PRIMARY KEY);
				CREATE TABLE "${other}".lone (user_name text);
				INSERT INTO "${source}".lone VALUES (1, 'u', 'l');
			`);
			const { result, output } = await introspectInto(source, [
				'--exclude',
				'hidden',
			]);
			expect(result.status).toBe(0);
			expect(
				result.stdout.split('\n').filter((line) => line.includes('dbCasing')),
			).toEqual([
				'   ⚠️  dbCasing "snake_case" does not give back these names, so a query cannot read them: table "Accounts" becomes "accounts"; column "userName" of table "lone" becomes "user_name"; column "userName" of table "third" becomes "user_name". Export with --db-casing preserve to use them, or leave a table out with --exclude.',
			]);
			const { model } = await loadSchema(output);
			const orm = createOrm({
				model,
				adapter: createPgAdapter(pool, { dbCasing: 'snake_case' }),
			}).withSchema(source);
			expect(await orm.select('lone').columns(['id', 'line_1']).all()).toEqual([
				{ id: 1, line_1: 'l' },
			]);
			await expect(
				orm.select('lone').columns(['userName']).all(),
			).rejects.toThrow('column lone.user_name does not exist');
		});
	});

	it('keeps the table that a foreign key references in another schema (#1522)', async () => {
		const external = await emptySchema();
		const source = await emptySchema();
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${external}"."Accounts" ("AccountID" integer PRIMARY KEY);
			CREATE TABLE "${external}".accounts (account_id integer PRIMARY KEY);
			CREATE TABLE "${external}"."Account_records" ("Account_id" integer PRIMARY KEY);
			CREATE TABLE "${external}".user_accounts ("TenantID" integer, account_id integer, PRIMARY KEY ("TenantID", account_id));
			CREATE TABLE "${source}".accounts (id integer PRIMARY KEY);
			CREATE TABLE "${source}".external_child (
				id integer PRIMARY KEY, tenant_id integer, account_id integer,
				CONSTRAINT quoted_fk FOREIGN KEY (account_id) REFERENCES "${external}"."Accounts" ("AccountID"),
				CONSTRAINT mixed_fk FOREIGN KEY (account_id) REFERENCES "${external}"."Account_records" ("Account_id"),
				CONSTRAINT composite_fk FOREIGN KEY (tenant_id, account_id) REFERENCES "${external}".user_accounts ("TenantID", account_id),
				CONSTRAINT local_fk FOREIGN KEY (account_id) REFERENCES "${source}".accounts (id)
			);
		`);
		const targets = async (schema: string) =>
			(
				await pool.query(
					`SELECT conname, confrelid::regclass::text AS referenced, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype = 'f' AND conrelid = $1::regclass ORDER BY conname`,
					[`"${schema}".external_child`],
				)
			).rows;
		const { model } = await exportCatalog(source, 'snake_case');
		expect(
			model
				.getTable('externalChild')
				?.foreignKeys.map(({ references }) => references),
		).toEqual(
			expect.arrayContaining([
				{ schema: external, table: 'Accounts', columns: ['AccountID'] },
				{
					schema: external,
					table: 'user_accounts',
					columns: ['TenantID', 'account_id'],
				},
				{ table: 'accounts', columns: ['id'] },
			]),
		);
		for (const statement of generateDDL(
			createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: target,
				dbCasing: 'snake_case',
				fkAutoIndex: false,
			}),
		))
			await pool.query(statement);
		const expected = (schema: string) => [
			{
				conname: 'composite_fk',
				referenced: `${external}.user_accounts`,
				definition: `FOREIGN KEY (tenant_id, account_id) REFERENCES ${external}.user_accounts("TenantID", account_id)`,
			},
			{
				conname: 'local_fk',
				referenced: `${schema}.accounts`,
				definition: `FOREIGN KEY (account_id) REFERENCES ${schema}.accounts(id)`,
			},
			{
				conname: 'mixed_fk',
				referenced: `${external}."Account_records"`,
				definition: `FOREIGN KEY (account_id) REFERENCES ${external}."Account_records"("Account_id")`,
			},
			{
				conname: 'quoted_fk',
				referenced: `${external}."Accounts"`,
				definition: `FOREIGN KEY (account_id) REFERENCES ${external}."Accounts"("AccountID")`,
			},
		];
		expect(await targets(source)).toEqual(expected(source));
		expect(await targets(target)).toEqual(expected(target));
	});

	it('keeps a hierarchy column ref alongside qualified and composite FKs', async () => {
		const source = await emptySchema();
		const external = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${external}".remote_owner (id integer PRIMARY KEY);
			CREATE TABLE "${source}".regional_parent (
				id integer, area integer, PRIMARY KEY (id, area)
			);
			CREATE TABLE "${source}".nodes (
				id integer PRIMARY KEY, area integer NOT NULL,
				parent_id integer CONSTRAINT y_self REFERENCES "${source}".nodes,
				CONSTRAINT a_external FOREIGN KEY (parent_id) REFERENCES "${external}".remote_owner,
				CONSTRAINT z_composite FOREIGN KEY (parent_id, area) REFERENCES "${source}".regional_parent(id, area)
			);
		`);
		const loaded = await exportCatalog(source);
		expect(loaded.definition.nodes).toMatchObject({
			parent_id: {
				target: 'nodes',
				options: { roles: { parent: 'parent_nodes', children: 'children' } },
			},
		});
		expect(loaded.model.getTable('nodes')?.foreignKeys).toEqual([
			{
				name: 'y_self',
				columns: ['parent_id'],
				references: { table: 'nodes', columns: ['id'] },
			},
			{
				name: 'a_external',
				columns: ['parent_id'],
				references: {
					schema: external,
					table: 'remote_owner',
					columns: ['id'],
				},
			},
			{
				name: 'z_composite',
				columns: ['parent_id', 'area'],
				references: { table: 'regional_parent', columns: ['id', 'area'] },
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
		const down = generateDownSQL(diff);
		expect(down).toContain(
			`ALTER TABLE "${migrationTarget}"."child" DROP CONSTRAINT IF EXISTS "billing 'link""x";`,
		);
		for (const statement of down) await pool.query(statement);
		expect(
			(
				await pool.query('SELECT to_regclass($1) AS table_name', [
					`${migrationTarget}.child`,
				])
			).rows,
		).toEqual([{ table_name: null }]);
	});

	it('exports a table-level foreign key named like a primary key that is not inferred', async () => {
		const source = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${source}".parent (area integer, code integer, PRIMARY KEY (area, code));
			CREATE TABLE "${source}".child (
				area integer, code integer,
				CONSTRAINT pk_child FOREIGN KEY (area, code) REFERENCES "${source}".parent (area, code)
			);
		`);
		const child = (await exportCatalog(source)).model.getTable('child');
		expect(child?.primaryKey).toBeUndefined();
		expect(child?.foreignKeys.map(({ name }) => name)).toEqual(['pk_child']);
	});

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
		for (const invalid of ['', 'bill\0ing', 'é'.repeat(32)]) {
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
		expect(loaded.model.getTable('both')?.foreignKeys).toEqual([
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
		expect(
			model.inventory.entries.filter(
				({ logical }) =>
					logical.kind === 'constraint' && logical.table === 'both',
			),
		).toEqual([
			{
				logical: {
					kind: 'constraint',
					schema: target,
					table: 'both',
					name: 'both_id_fkey',
				},
				physical: 'both_id_fkey',
			},
			{
				logical: {
					kind: 'constraint',
					schema: target,
					table: 'both',
					name: 'both_id_fkey1',
				},
				physical: 'both_id_fkey1',
			},
			{
				logical: {
					kind: 'constraint',
					schema: target,
					table: 'both',
					name: 'both_pkey',
				},
				physical: 'both_pkey',
			},
		]);
		for (const statement of generateDDL(model)) await pool.query(statement);
		const facts = await pool.query(
			`SELECT conname, confrelid = $2::regclass AS parent,
			        confrelid = $3::regclass AS guardian,
			        confdeltype, condeferrable, condeferred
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
				condeferrable: true,
				condeferred: true,
			},
			{
				conname: 'both_id_fkey1',
				parent: false,
				guardian: true,
				confdeltype: 'a',
				condeferrable: false,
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

	describe('names of getSchemaFromDb (#1904)', () => {
		type Casing = 'preserve' | 'snake_case';

		async function database(sql: string, dbCasing: Casing = 'snake_case') {
			const source = await emptySchema();
			const pool = await getTestPool();
			await pool.query(sql.replaceAll('$S', `"${source}"`));
			const adapter = createPgAdapter(pool, { schemaName: source, dbCasing });
			const read = (options: { tables?: string[]; exclude?: string[] } = {}) =>
				getSchemaFromDb(adapter, { schema: source, ...options });
			const connect = (model: ModelIR) =>
				createOrm({ model, adapter }).withSchema(source);
			/** The schema read by the program, then the exported file. */
			const both = async () => [
				await read(),
				await exportCatalog(source, dbCasing),
			];
			return { source, pool, adapter, read, connect, both };
		}

		const relations = (model: ModelIR) => [...model.relations.keys()].sort();

		const EMPLOYEES = `
			CREATE TABLE $S.departments (id integer PRIMARY KEY, name text);
			CREATE TABLE $S.employees (id integer PRIMARY KEY, first_name text, department_id integer REFERENCES $S.departments);
			INSERT INTO $S.departments VALUES (1, 'Sales'), (2, 'Legal');
			INSERT INTO $S.employees VALUES (10, 'Ada', 1);`;

		it.each([
			{ casing: 'snake_case', first: 'firstName', department: 'departmentId' },
			{ casing: 'preserve', first: 'first_name', department: 'department_id' },
		] as const)(
			'reads and writes the names of the file with $casing',
			async ({ casing, first, department }) => {
				const { pool, source, both, connect } = await database(
					EMPLOYEES,
					casing,
				);
				const bob = { [first]: 'Bob', [department]: 1 };
				const transfer: Record<string, unknown> = { [department]: 2 };
				for (const { model } of await both()) {
					await pool.query(`DELETE FROM "${source}".employees WHERE id > 10`);
					const orm = connect(model);
					await orm
						.insert('employees')
						.values({ id: 11, ...bob } as Record<string, unknown>)
						.execute();
					expect(
						await orm.select('employees').where(eq('id', 11)).all(),
					).toEqual([{ id: 11, ...bob }]);
					await orm
						.update('employees')
						.set(transfer)
						.where(eq(first, 'Bob'))
						.execute();
					expect(
						await orm
							.select('departments')
							.include('department_employees')
							.orderBy('id')
							.all(),
					).toEqual([
						{
							id: 1,
							name: 'Sales',
							department_employees: [
								{ id: 10, [first]: 'Ada', [department]: 1 },
							],
						},
						{
							id: 2,
							name: 'Legal',
							department_employees: [
								{ id: 11, [first]: 'Bob', [department]: 2 },
							],
						},
					]);
					expect(
						await orm.select('employees').where(eq(department, 2)).all(),
					).toEqual([{ id: 11, [first]: 'Bob', [department]: 2 }]);
				}
			},
		);

		it('names two foreign keys to one table like the file', async () => {
			const { both, connect } = await database(`
				CREATE TABLE $S.departments (id integer PRIMARY KEY);
				CREATE TABLE $S.employees (id integer PRIMARY KEY,
					department_id integer REFERENCES $S.departments, former_department_id integer REFERENCES $S.departments);
				INSERT INTO $S.departments VALUES (1), (2);
				INSERT INTO $S.employees VALUES (10, 1, 2);`);
			const ada = { id: 10, departmentId: 1, formerDepartmentId: 2 };
			for (const { model } of await both()) {
				expect(relations(model)).toEqual([
					'departments.department_employees',
					'departments.formerDepartment_employees',
					'employees.department',
					'employees.formerDepartment',
				]);
				const orm = connect(model);
				expect(
					await orm
						.select('departments')
						.include('department_employees')
						.include('formerDepartment_employees')
						.orderBy('id')
						.all(),
				).toEqual([
					{
						id: 1,
						department_employees: [ada],
						formerDepartment_employees: [],
					},
					{
						id: 2,
						department_employees: [],
						formerDepartment_employees: [ada],
					},
				]);
			}
		});

		it('gives each hierarchy of a table its own ancestors and descendants', async () => {
			const { both, connect } = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY,
					manager_id integer REFERENCES $S.employees, mentor_id integer REFERENCES $S.employees);
				INSERT INTO $S.employees VALUES (1, NULL, NULL), (2, 1, NULL), (3, 2, 1), (4, 2, 3);`);
			const ids = (value: unknown, name: string): unknown[] =>
				[value ?? []]
					.flat()
					.flatMap((node) => [
						(node as Record<string, unknown>).id,
						...ids((node as Record<string, unknown>)[name], name),
					]);
			for (const { model } of await both()) {
				expect(relations(model)).toEqual([
					'employees.manager',
					'employees.manager_ancestors',
					'employees.manager_descendants',
					'employees.managers',
					'employees.mentor',
					'employees.mentor_ancestors',
					'employees.mentor_descendants',
					'employees.mentors',
				]);
				const orm = connect(model);
				const walk = async (id: number, name: string) => {
					const [row] = await orm
						.select('employees')
						.where(eq('id', id))
						.include(name)
						.all();
					return ids((row as Record<string, unknown>)[name], name);
				};
				expect(await walk(4, 'manager_ancestors')).toEqual([4, 2, 1]);
				expect(await walk(4, 'mentor_ancestors')).toEqual([4, 3, 1]);
				expect(await walk(1, 'manager_descendants')).toEqual([1, 2, 3, 4]);
				expect(await walk(1, 'mentor_descendants')).toEqual([1, 3, 4]);
			}
		});

		it.each([
			['ancestors', 'manager_ancestors', 'manager_descendants'],
			['descendants', 'manager_ancestors', 'manager_descendants'],
			// The first longer name is not free either.
			[
				'ancestors, manager_ancestors',
				'manager_ancestors_ref',
				'manager_descendants',
			],
		])(
			'keeps the columns %s beside a hierarchy',
			async (columns, ancestors, descendants) => {
				const { both, connect } = await database(
					`CREATE TABLE $S.employees (id integer PRIMARY KEY, ${columns.replace(/\w+/g, '$& text')}, manager_id integer REFERENCES $S.employees);
					INSERT INTO $S.employees (id, ${columns}) VALUES (1, ${columns.replace(/\w+/g, "'none'")});`,
					'preserve',
				);
				for (const { model } of await both()) {
					expect(relations(model)).toEqual(
						['manager', ancestors, descendants, 'managers']
							.map((name) => `employees.${name}`)
							.sort(),
					);
					expect(await connect(model).select('employees').all()).toEqual([
						{
							id: 1,
							manager_id: null,
							...Object.fromEntries(
								columns.split(', ').map((name) => [name, 'none']),
							),
						},
					]);
				}
			},
		);

		it('gives the name of a whole hierarchy to no key added later', async () => {
			const { pool, source, both } = await database(`
				CREATE TABLE $S.ancestors (id integer PRIMARY KEY);
				CREATE TABLE $S.employees (id integer PRIMARY KEY,
					manager_id integer REFERENCES $S.employees, mentor_id integer REFERENCES $S.employees);`);
			for (const { model } of await both())
				expect(relations(model)).toContain('employees.manager_ancestors');
			await pool.query(
				`ALTER TABLE "${source}".employees ADD CONSTRAINT to_ancestor FOREIGN KEY (manager_id) REFERENCES "${source}".ancestors`,
			);
			for (const { model } of await both())
				expect(relations(model)).toEqual([
					'ancestors.manager_employees',
					'employees.ancestors',
					'employees.descendants',
					'employees.manager_employees',
					'employees.managers',
					'employees.mentor',
					'employees.mentors',
					'employees.to_ancestor',
				]);
		});

		it('gives the longer name of a hierarchy to no key added later', async () => {
			const { pool, source, both } = await database(
				`
				CREATE TABLE $S.owners (id integer PRIMARY KEY);
				CREATE TABLE $S.employees (id integer PRIMARY KEY, manager text, manager_ref text, manager_owners text,
					manager_id integer CONSTRAINT boss REFERENCES $S.employees, mentor_id integer REFERENCES $S.employees);`,
				'preserve',
			);
			for (const { model } of await both())
				expect(model.getRelation('employees.mentor_ancestors')).toMatchObject({
					foreignKey: 'mentor_id',
					target: 'employees',
				});
			await pool.query(
				`ALTER TABLE "${source}".employees ADD CONSTRAINT mentor_ancestors FOREIGN KEY (manager_id) REFERENCES "${source}".owners`,
			);
			for (const { model } of await both()) {
				expect(model.getRelation('employees.mentor_ancestors')).toBeUndefined();
				expect(
					model
						.getRelationsFrom('employees')
						.filter(({ target }) => target === 'owners'),
				).toHaveLength(1);
			}
		});

		it('walks a column whose key to its own table is repeated', async () => {
			const { both, connect } = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY,
					manager_id integer CONSTRAINT a REFERENCES $S.employees CONSTRAINT b REFERENCES $S.employees);
				INSERT INTO $S.employees VALUES (1, NULL), (2, 1);`);
			for (const { model } of await both())
				expect(
					await connect(model).listAncestors('employees', 2, {
						parentId: 'managerId',
					}),
				).toMatchObject([{ id: 1 }]);
		});

		it('names a key to its own table whose column has another key', async () => {
			const { both, connect } = await database(`
				CREATE TABLE $S.persons (id integer PRIMARY KEY);
				CREATE TABLE $S.employees (id integer PRIMARY KEY,
					manager_id integer CONSTRAINT to_person REFERENCES $S.persons CONSTRAINT to_employee REFERENCES $S.employees);
				INSERT INTO $S.persons VALUES (1);
				INSERT INTO $S.employees VALUES (1, NULL), (2, 1);`);
			const boss = { id: 1, managerId: null };
			const ada = { id: 2, managerId: 1 };
			for (const { model } of await both()) {
				expect(relations(model)).toEqual([
					'employees.manager_employees',
					'employees.manager_persons',
					'employees.managers',
					'persons.manager_employees',
				]);
				const orm = connect(model);
				expect(
					await orm
						.select('employees')
						.include('manager_employees')
						.include('manager_persons')
						.include('managers')
						.orderBy('id')
						.all(),
				).toEqual([
					{
						...boss,
						manager_employees: null,
						manager_persons: null,
						managers: [ada],
					},
					{
						...ada,
						manager_employees: boss,
						manager_persons: { id: 1 },
						managers: [],
					},
				]);
				expect(
					await orm.select('persons').include('manager_employees').all(),
				).toEqual([{ id: 1, manager_employees: [ada] }]);
			}
		});

		it('refuses to walk a column that has two keys to its own table', async () => {
			const { read, connect } = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY, badge integer UNIQUE,
					manager_id integer CONSTRAINT by_id REFERENCES $S.employees (id) CONSTRAINT by_badge REFERENCES $S.employees (badge));
				INSERT INTO $S.employees VALUES (1, 3, NULL), (2, 1, NULL), (3, 2, 1);`);
			const orm = connect((await read()).model);
			await expect(
				orm.listAncestors('employees', 3, { parentId: 'managerId' }),
			).rejects.toThrow(
				"column 'managerId' of table 'employees' has several foreign keys to the table; include one of these relations by its name: 'by_badge_parent', 'by_id_parent'",
			);
			await expect(
				orm.listDescendants('employees', 1, { parentId: 'managerId' }),
			).rejects.toThrow(
				"column 'managerId' of table 'employees' has several foreign keys to the table; include one of these relations by its name: 'by_badge_children', 'by_id_children'",
			);
			expect(
				await orm
					.select('employees')
					.where(eq('id', 3))
					.include('by_id_parent')
					.include('by_badge_parent')
					.all(),
			).toEqual([
				{
					id: 3,
					badge: 2,
					managerId: 1,
					by_id_parent: { id: 1, badge: 3, managerId: null },
					by_badge_parent: { id: 2, badge: 1, managerId: null },
				},
			]);
			const three = { id: 3, badge: 2, managerId: 1 };
			expect(
				await orm
					.select('employees')
					.where(lt('id', 3))
					.include('by_id_children')
					.include('by_badge_children')
					.orderBy('id')
					.all(),
			).toEqual([
				{
					id: 1,
					badge: 3,
					managerId: null,
					by_id_children: [three],
					by_badge_children: [],
				},
				{
					id: 2,
					badge: 1,
					managerId: null,
					by_id_children: [],
					by_badge_children: [three],
				},
			]);
		});

		it('walks a UNIQUE column that has one key to its own table', async () => {
			const { both, connect } = await database(`
				CREATE TABLE $S.persons (id integer PRIMARY KEY);
				CREATE TABLE $S.employees (id integer PRIMARY KEY, badge integer UNIQUE,
					manager_badge integer UNIQUE CONSTRAINT to_employee REFERENCES $S.employees (badge) CONSTRAINT to_person REFERENCES $S.persons);
				INSERT INTO $S.persons VALUES (10), (20);
				INSERT INTO $S.employees VALUES (1, 10, NULL), (2, 20, 10), (3, 30, 20);`);
			const parentId = 'managerBadge';
			const ids = (rows: readonly unknown[]) =>
				rows.map((row) => (row as { id: number }).id);
			for (const { model } of await both()) {
				const orm = connect(model);
				expect(
					ids(await orm.listAncestors('employees', 3, { parentId })),
				).toEqual([2, 1]);
				expect(
					ids(await orm.listDescendants('employees', 1, { parentId })),
				).toEqual([2, 3]);
			}
		});

		it('names both relations of a UNIQUE column that has two keys to its own table', async () => {
			const { read, connect } = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY, badge integer UNIQUE,
					manager_id integer UNIQUE CONSTRAINT by_id REFERENCES $S.employees (id) CONSTRAINT by_badge REFERENCES $S.employees (badge));`);
			const orm = connect((await read()).model);
			const parentId = 'managerId';
			await expect(
				orm.listAncestors('employees', 1, { parentId }),
			).rejects.toThrow(
				"include one of these relations by its name: 'by_badge_parent', 'by_id_parent'",
			);
			await expect(
				orm.listDescendants('employees', 1, { parentId }),
			).rejects.toThrow(
				"include one of these relations by its name: 'by_badge_children', 'by_id_children'",
			);
		});

		it('projects a hierarchy relation in NQL', async () => {
			const { both, adapter, source } = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY, first_name text, manager_id integer REFERENCES $S.employees);
				INSERT INTO $S.employees VALUES (1, 'Ada', NULL), (2, 'Bob', 1);`);
			for (const { model } of await both()) {
				expect(model.getTable('employees')?.pseudoColumns).toEqual([
					{
						table: 'employees',
						foreignKeyColumn: 'managerId',
						targetColumn: 'id',
						parentRole: 'manager',
						childRole: 'managers',
						ascendantKeyword: 'ascendant',
						descendantKeyword: 'descendant',
					},
				]);
				const orm = createOrm({ model, adapter }).withSchema(source);
				expect(
					await orm.nql`employees | where id = 1 | select descendants.id`.all(),
				).toEqual([{ descendants: [{ id: 2, depth: 1 }] }]);
			}
		});

		const EVERY_NAME = `
			CREATE TABLE $S.user_accounts (
				account_no integer, tenant_no integer, first_name varchar(20) CONSTRAINT first_name_set CHECK (first_name <> ''),
				alt_no integer,
				PRIMARY KEY (tenant_no, account_no), CONSTRAINT alt_pair UNIQUE (tenant_no, alt_no));
			CREATE TABLE $S.user_orders (
				order_no integer PRIMARY KEY, tenant_no integer, alt_no integer,
				CONSTRAINT order_account FOREIGN KEY (tenant_no, alt_no) REFERENCES $S.user_accounts (tenant_no, alt_no) ON DELETE SET NULL (alt_no));
			CREATE TABLE $S.event_log (event_no integer, happened_on date) PARTITION BY RANGE (happened_on);
			CREATE SEQUENCE $S.invoice_seq;
			CREATE INDEX by_first_name ON $S.user_accounts (first_name varchar_pattern_ops) INCLUDE (alt_no) WHERE first_name IS NOT NULL;
			COMMENT ON COLUMN $S.user_accounts.first_name IS 'The first_name';`;

		it('renames every list of names in the model and keeps its texts', async () => {
			const { read } = await database(EVERY_NAME);
			const { model, tables, tableNames } = await read();
			const accounts = model.getTable('userAccounts');
			const orders = model.getTable('userOrders');

			expect(tableNames).toEqual(['eventLog', 'userAccounts', 'userOrders']);
			expect(tables.userAccounts?.firstName).toBeDefined();
			expect([...model.tables.keys()]).toEqual(tableNames);
			expect(model.getTable('user_accounts')).toBeUndefined();
			expect(accounts?.columns.map(({ name }) => name)).toEqual([
				'accountNo',
				'tenantNo',
				'firstName',
				'altNo',
			]);
			expect(accounts?.columns[2]).toMatchObject({
				originalDbType: 'character varying(20)',
				comment: 'The first_name',
			});
			expect(accounts?.primaryKey).toEqual(['tenantNo', 'accountNo']);
			expect(accounts?.uniqueConstraints).toEqual([
				{ name: 'alt_pair', columns: ['tenantNo', 'altNo'] },
			]);
			expect(accounts?.indexes).toMatchObject([
				{
					name: 'by_first_name',
					columns: ['firstName'],
					include: ['altNo'],
					opclass: { firstName: 'varchar_pattern_ops' },
					where: '(first_name IS NOT NULL)',
				},
			]);
			expect(accounts?.checkConstraints).toMatchObject([
				{
					name: 'first_name_set',
					expression: "CHECK (((first_name)::text <> ''::text))",
				},
			]);
			expect(orders?.foreignKeys).toMatchObject([
				{
					columns: ['tenantNo', 'altNo'],
					references: { table: 'userAccounts', columns: ['tenantNo', 'altNo'] },
					onDeleteColumns: ['altNo'],
				},
			]);
			expect(model.getTable('eventLog')?.partition?.columns).toEqual([
				'happenedOn',
			]);
			expect(model.getTable('eventLog')?.primaryKey).toBeUndefined();
			expect(
				[...(model.sequences ?? [])].map(([key, { name }]) => [key, name]),
			).toEqual([['invoiceSeq', 'invoiceSeq']]);
		});

		it('keeps the other facts of the introspected model, and that model', async () => {
			const { adapter, read } = await database(`
				CREATE TABLE $S.user_accounts (
					account_no integer GENERATED ALWAYS AS IDENTITY CONSTRAINT account_key PRIMARY KEY,
					first_name text COLLATE "C" DEFAULT 'first_name', last_name text,
					manager_no integer REFERENCES $S.user_accounts,
					CONSTRAINT full_name UNIQUE (first_name, last_name) INCLUDE (manager_no));
				CREATE INDEX by_lower_name ON $S.user_accounts (lower(first_name), last_name);
				CREATE POLICY own_rows ON $S.user_accounts USING (first_name = 'x') WITH CHECK (last_name = 'y');
				CREATE SEQUENCE $S.invoice_seq INCREMENT 5 MINVALUE 10 MAXVALUE 100 START 20;`);
			let received: ModelIR | undefined;
			let before = '';
			const text = (model: ModelIR) =>
				JSON.stringify([
					[...model.tables],
					[...model.relations],
					[...(model.sequences ?? [])],
				]);
			const introspect = adapter.introspect.bind(adapter);
			const spy = vi
				.spyOn(adapter, 'introspect')
				.mockImplementation(async (options) => {
					const result = await introspect(options);
					received = result;
					before = text(result);
					return result;
				});
			onTestFinished(() => spy.mockRestore());
			const { model } = await read();

			expect(text(received as ModelIR)).toBe(before);
			const accounts = model.getTable('userAccounts');
			const [accountNo, firstName] = accounts?.columns ?? [];
			expect(accounts?.primaryKeyName).toBe('account_key');
			expect(accountNo).toMatchObject({
				name: 'accountNo',
				identity: 'always',
			});
			expect(firstName).toMatchObject({
				name: 'firstName',
				default: { sql: "'first_name'::text" },
			});
			expect(firstName?.collation).toEqual(
				received?.getTable('user_accounts')?.columns[1]?.collation,
			);
			expect(firstName?.collation).toBeDefined();
			expect(accounts?.uniqueConstraints).toEqual([
				{
					name: 'full_name',
					columns: ['firstName', 'lastName'],
					include: ['managerNo'],
				},
			]);
			expect(accounts?.indexes).toMatchObject([
				{
					name: 'by_lower_name',
					columns: ['lastName'],
					expressions: ['lower(first_name)'],
				},
			]);
			expect(rowSecurityOf(accounts)?.policies).toMatchObject([
				{
					name: 'own_rows',
					using: "(first_name = 'x'::text)",
					withCheck: "(last_name = 'y'::text)",
				},
			]);
			expect(model.sequences?.get('invoiceSeq')).toMatchObject({
				name: 'invoiceSeq',
				incrementBy: '5',
				minValue: '10',
				maxValue: '100',
				startWith: '20',
			});
			expect(
				(model as IntrospectionResult).hierarchies?.map(
					({ nodeTable, parentColumn, nodeIdColumn }) => [
						nodeTable,
						parentColumn,
						nodeIdColumn,
					],
				),
			).toEqual([['userAccounts', 'managerNo', 'accountNo']]);
		});

		/** A schema file that exports the result of getSchemaFromDb(). */
		async function generateFrom(
			source: string,
			options: string,
			target: string,
		) {
			const directory = await mkdtemp(
				join(repositoryRoot, '.dbsp-introspect-command-'),
			);
			directories.push(directory);
			const file = join(directory, 'dbsp.schema.ts');
			await writeFile(
				file,
				`import { createPgAdapter } from '@dbsp/adapter-pgsql';
				import { getSchemaFromDb } from '@dbsp/core';
				import { Client, Pool } from 'pg';
				const pool = new Pool({ connectionString: process.env.DATABASE_URL });
				export default await getSchemaFromDb(createPgAdapter(pool, ${options}), { schema: '${source}' });
				await pool.end();`,
			);
			return executeCli(directory, [
				'generate',
				'ddl',
				'--schema',
				file,
				'--schema-name',
				target,
			]);
		}

		it.each(["{ dbCasing: 'snake_case' }", "{ dbCasing: 'preserve' }"])(
			'is a declaration that generate ddl writes, with %s',
			async (options) => {
				const { pool, source } = await database(EVERY_NAME);
				const target = await emptySchema();
				const { status, stdout } = await generateFrom(source, options, target);
				expect(status).toBe(0);
				await pool.query(stdout);
				const definitions = async (name: string) =>
					(
						await pool.query<{ text: string }>(
							`SELECT pg_get_constraintdef(oid) AS text FROM pg_constraint
						WHERE connamespace = $1::regnamespace AND contype <> 'n' ORDER BY text`,
							[name],
						)
					).rows.map(({ text }) => text.replaceAll(`${name}.`, ''));
				expect(await definitions(target)).toEqual(await definitions(source));
			},
		);

		it('keeps a temporal key, which generate ddl refuses', async () => {
			const { source } = await database(`
				CREATE TABLE $S.rooms (id int4range, held daterange, PRIMARY KEY (id, held WITHOUT OVERLAPS));
				CREATE TABLE $S.bookings (id integer PRIMARY KEY, room int4range, held daterange,
					CONSTRAINT stay FOREIGN KEY (room, PERIOD held) REFERENCES $S.rooms (id, PERIOD held));`);
			const { status, stderr } = await generateFrom(
				source,
				'{}',
				await emptySchema(),
			);
			expect(status).not.toBe(0);
			expect(stderr).toContain('stay');
		});

		it('keeps the names of a table in another PostgreSQL schema', async () => {
			const other = await emptySchema();
			const { source, pool } = await database(`
				CREATE TABLE "${other}"."Accounts" ("AccountID" integer PRIMARY KEY);
				CREATE TABLE "${other}".accounts (id integer PRIMARY KEY);
				CREATE TABLE "${other}"."userAccounts" (id integer PRIMARY KEY);
				CREATE TABLE $S."Teams" (id integer PRIMARY KEY);
				CREATE TABLE $S.user_accounts (id integer PRIMARY KEY,
					account_id integer CONSTRAINT to_account REFERENCES "${other}"."Accounts",
					user_id integer CONSTRAINT to_user REFERENCES "${other}"."userAccounts");`);
			for (const [options, local] of [
				["{ dbCasing: 'snake_case' }", 'teams'],
				['{}', 'Teams'],
			] as const) {
				const target = await emptySchema();
				const { status, stdout } = await generateFrom(source, options, target);
				expect(status).toBe(0);
				await pool.query(stdout);
				const { rows } = await pool.query(
					`SELECT pg_get_constraintdef(oid) AS text FROM pg_constraint
					WHERE connamespace = $1::regnamespace AND contype = 'f' ORDER BY conname`,
					[target],
				);
				expect(rows.map(({ text }) => text)).toEqual([
					`FOREIGN KEY (account_id) REFERENCES ${other}."Accounts"("AccountID")`,
					`FOREIGN KEY (user_id) REFERENCES ${other}."userAccounts"(id)`,
				]);
				expect(
					(
						await pool.query(
							'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
							[target],
						)
					).rows,
				).toEqual([{ tablename: local }, { tablename: 'user_accounts' }]);
				// As with the exported file, a foreign key gets its index.
				expect(
					(
						await pool.query(
							`SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'user_accounts' ORDER BY 1`,
							[target],
						)
					).rows.map(({ indexname }) => indexname),
				).toEqual([
					'idx_user_accounts_account_id',
					'idx_user_accounts_user_id',
					'user_accounts_pkey',
				]);
			}
		});

		it('keeps the facts of the type of a renamed column', async () => {
			const { pool, source, read, connect } = await database(`
				CREATE TYPE $S.dbsp_1904_state AS ENUM ('open', 'closed');
				CREATE TYPE $S.dbsp_1904_place AS (area integer, note text);
				CREATE TABLE $S.user_orders (id integer PRIMARY KEY, order_state $S.dbsp_1904_state, order_place $S.dbsp_1904_place);
				INSERT INTO $S.user_orders VALUES (1, 'open', ROW(2, 'x')), (2, 'closed', ROW(3, 'y'));`);
			await pool.query(`CREATE TYPE public.dbsp_1904_state AS ENUM ('open')`);
			onTestFinished(async () => {
				await pool.query('DROP TYPE public.dbsp_1904_state');
			});
			const orm = connect((await read()).model);
			for (const [column, value] of [
				['orderState', 'closed'],
				['orderPlace', '(3,y)'],
			] as const)
				expect(
					await orm
						.select('userOrders')
						.columns(['id'])
						.where(eq(column, value))
						.all(),
				).toEqual([{ id: 2 }]);
			expect(
				orm
					.select('userOrders')
					.columns(['id'])
					.where(eq('orderPlace', '(3,y)'))
					.dump().sql,
			).toBe(
				`SELECT user_orders.id FROM ${source}.user_orders WHERE user_orders.order_place = CAST($1 AS "${source}".dbsp_1904_place)`,
			);
		});

		it('gives a definition that schema() reads with the keys of the database', async () => {
			const { read } = await database(`
				CREATE TABLE $S.departments (code text PRIMARY KEY, id integer);
				CREATE TABLE $S.offices (area_no integer, office_no integer, PRIMARY KEY (area_no, office_no));
				CREATE TABLE $S.employees (id integer PRIMARY KEY, area_no integer NOT NULL, office_no integer, first_name text DEFAULT 'x' UNIQUE,
					manager_id integer CONSTRAINT to_manager REFERENCES $S.employees,
					department_code text REFERENCES $S.departments,
					CONSTRAINT to_office FOREIGN KEY (area_no, office_no) REFERENCES $S.offices,
					CONSTRAINT office_name UNIQUE (area_no, first_name));
				CREATE INDEX by_office ON $S.employees (office_no);`);
			const { definition, constraints, model } = await read();
			const rebuilt = schema(definition, constraints).model;

			expect(rebuilt.getTable('departments')?.primaryKey).toBe('code');
			expect(rebuilt.getTable('offices')?.primaryKey).toEqual([
				'areaNo',
				'officeNo',
			]);
			const employees = rebuilt.getTable('employees');
			expect(
				employees?.foreignKeys.map((fk) => [
					readForeignKeyName(fk)?.name,
					fk.columns,
					fk.references,
				]),
			).toEqual([
				['to_manager', ['managerId'], { table: 'employees', columns: ['id'] }],
				[
					'employees_department_code_fkey',
					['departmentCode'],
					{ table: 'departments', columns: ['code'] },
				],
				[
					'to_office',
					['areaNo', 'officeNo'],
					{ table: 'offices', columns: ['areaNo', 'officeNo'] },
				],
			]);
			expect(definition.employees).toMatchObject({
				areaNo: 'integer',
				officeNo: { type: 'integer', nullable: true },
				firstName: {
					type: 'text',
					nullable: true,
					default: { sql: "'x'::text" },
					unique: true,
				},
			});
			expect(employees?.uniqueConstraints).toEqual([
				{ name: 'office_name', columns: ['areaNo', 'firstName'] },
			]);
			expect(employees?.indexes).toMatchObject([
				{ name: 'by_office', columns: ['officeNo'] },
			]);
			expect(relations(rebuilt)).toEqual(relations(model));
			expect(relations(model)).toEqual([
				'departments.departmentCode_employees',
				'employees.ancestors',
				'employees.areaNo_ref',
				'employees.departmentCode_ref',
				'employees.descendants',
				'employees.manager',
				'employees.managers',
				'offices.areaNo_employees',
			]);
		});

		it('keeps the former names through the introspected model', async () => {
			const { adapter, source, connect } = await database(EMPLOYEES);
			const orm = connect(await adapter.introspect({ schema: source }));
			await orm
				.insert('employees')
				.values({ id: 11, first_name: 'Bob', department_id: 1 })
				.execute();
			expect(await orm.select('employees').where(eq('id', 11)).all()).toEqual([
				{ id: 11, first_name: 'Bob', department_id: 1 },
			]);
			await orm
				.update('employees')
				.set({ department_id: 2 })
				.where(eq('id', 11))
				.execute();
			expect(
				await orm
					.select('departments')
					.include('employees')
					.orderBy('id')
					.all(),
			).toEqual([
				{
					id: 1,
					name: 'Sales',
					employees: [{ id: 10, first_name: 'Ada', department_id: 1 }],
				},
				{
					id: 2,
					name: 'Legal',
					employees: [{ id: 11, first_name: 'Bob', department_id: 2 }],
				},
			]);
			expect(
				await orm
					.select('employees')
					.where(eq('id', 11))
					.include('department')
					.all(),
			).toEqual([
				{
					id: 11,
					first_name: 'Bob',
					department_id: 2,
					department: { id: 2, name: 'Legal' },
				},
			]);
		});

		it('returns its warnings and prints nothing', async () => {
			const spies = (['log', 'warn', 'error', 'info'] as const).map((method) =>
				vi.spyOn(console, method).mockImplementation(() => undefined),
			);
			onTestFinished(() => {
				for (const spy of spies) spy.mockRestore();
			});
			const clean = await database(EMPLOYEES);
			expect('warnings' in (await clean.read())).toBe(false);

			// adapter.introspect() has no name left for the relations of "to teams".
			const { adapter, source, read } = await database(`
				CREATE TABLE $S.teams (id integer PRIMARY KEY, owner_assets text, owner_id_assets_id text, keeper_assets text);
				CREATE TABLE $S.vendors (id integer PRIMARY KEY);
				CREATE TABLE $S.assets (id integer PRIMARY KEY, owner_teams text, owner_id_teams_id text, "userName" text, area integer, code integer,
					area_code integer CONSTRAINT area_code_1 UNIQUE,
					owner_id integer CONSTRAINT "to teams" REFERENCES $S.teams REFERENCES $S.vendors,
					keeper_id integer REFERENCES $S.teams,
					CONSTRAINT assets_area_code_key UNIQUE (area, code));
				CREATE TABLE $S.notes (body text);`);
			expect(
				(await adapter.introspect({ schema: source })).warnings.filter((text) =>
					text.includes('left out of the model'),
				),
			).toHaveLength(2);
			expect((await read()).warnings).toEqual([
				'Table "notes" has no primary key',
				'dbCasing "snake_case" does not give back these names, so a query or a statement of generateDDL() uses another name: column "userName" of table "assets" becomes "user_name". Read the schema with an adapter whose dbCasing is "preserve" to use them, or leave a table out with exclude.',
			]);
			for (const spy of spies) expect(spy).not.toHaveBeenCalled();
		});

		describe('names that dbsp computes for its own objects (#1881)', () => {
			const COLUMNS = 'area integer, code integer, area_code integer';
			const compare = async (
				{ adapter, source }: Awaited<ReturnType<typeof database>>,
				model: ModelIR,
				dbCasing: Casing,
			) => {
				const diff = await comparePgDatabaseSchema(
					adapter,
					createPgPhysicalModel({
						mode: 'logical',
						model,
						schema: source,
						dbCasing,
					}),
					{ ignoreUnmanagedExtensions: true },
				);
				const sql = generateMigrationSQL(diff);
				// A diagnostic renders no SQL.
				expect(diff.changes).toHaveLength(sql.length);
				return sql;
			};
			const LOOKUP = [
				'CREATE INDEX "idx_employees_department_id" ON "$S"."employees" ("department_id");',
			];

			it.each(
				[
					{
						holder: 'a UNIQUE constraint, as PostgreSQL names both',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, ${COLUMNS}, UNIQUE (area, code), UNIQUE (area_code));`,
						unique: ['employees_area_code_key'],
					},
					{
						holder: 'a UNIQUE constraint with the name of the primary key',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, ${COLUMNS}, CONSTRAINT pk_employees UNIQUE (area, code));`,
						unique: ['pk_employees'],
					},
					{
						holder: 'a foreign key with the name of the primary key',
						sql: `CREATE TABLE $S.departments (id integer PRIMARY KEY);
							CREATE TABLE $S.employees (id integer PRIMARY KEY, department_id integer CONSTRAINT pk_employees REFERENCES $S.departments);`,
						foreignKey: 'pk_employees',
						changes: LOOKUP,
					},
					{
						holder: 'a foreign key with the name of a column constraint',
						sql: `CREATE TABLE $S.departments (id integer PRIMARY KEY);
							CREATE TABLE $S.employees (id integer PRIMARY KEY, code integer CONSTRAINT c_uq UNIQUE, department_id integer CONSTRAINT employees_code_key REFERENCES $S.departments);`,
						foreignKey: 'employees_code_key',
						changes: LOOKUP,
					},
					{
						holder: 'a primary key with the name of a column constraint',
						sql: `CREATE TABLE $S.employees (id integer CONSTRAINT employees_code_key PRIMARY KEY, code integer CONSTRAINT c_uq UNIQUE);`,
						key: 'employees_code_key',
					},
					{
						holder: 'a CHECK with the name of a column constraint',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, area integer, code integer CONSTRAINT c_uq UNIQUE, CONSTRAINT employees_code_key CHECK (area > 0));`,
						check: ['employees_code_key'],
					},
					{
						holder: 'an index of the table',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, area integer, code integer CONSTRAINT c_uq UNIQUE);
							CREATE INDEX employees_code_key ON $S.employees (area);`,
					},
					{
						holder: 'an index of another table',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, code integer CONSTRAINT c_uq UNIQUE);
							CREATE TABLE $S.badges (id integer PRIMARY KEY, area integer);
							CREATE INDEX employees_code_key ON $S.badges (area);`,
					},
					{
						holder: 'an index with the name of the primary key',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, area integer);
							CREATE INDEX pk_employees ON $S.employees (area);`,
					},
					{
						holder: 'a table with the name of the primary key',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY);
							CREATE TABLE $S.pk_employees (id integer PRIMARY KEY);`,
					},
					{
						holder: 'the constraint of a column of another table',
						sql: `CREATE TABLE $S.employees (id integer PRIMARY KEY, area_code integer UNIQUE);
							CREATE TABLE $S.employees_area (id integer PRIMARY KEY, code integer UNIQUE);`,
					},
				].flatMap((row) =>
					(['snake_case', 'preserve'] as const).map((casing) => ({
						changes: [] as string[],
						unique: undefined as string[] | undefined,
						foreignKey: undefined as string | undefined,
						key: 'employees_pkey',
						check: undefined as string[] | undefined,
						...row,
						casing,
					})),
				),
			)(
				'reads and compares $holder with $casing',
				async ({ sql, unique, foreignKey, key, check, changes, casing }) => {
					const db = await database(sql, casing);
					const print = vi
						.spyOn(console, 'log')
						.mockImplementation(() => undefined);
					onTestFinished(() => print.mockRestore());
					expect((await db.read()).warnings).toBeUndefined();
					for (const { model } of await db.both()) {
						expect(
							model
								.getTable('employees')
								?.uniqueConstraints?.map(({ name }) => name),
						).toEqual(unique);
						expect(model.getTable('employees')?.primaryKeyName).toBe(key);
						expect(
							model
								.getTable('employees')
								?.checkConstraints?.map(({ name }) => name),
						).toEqual(check);
						expect(
							model
								.getTable('employees')
								?.foreignKeys.map(
									(fk) => readForeignKeyName(fk)?.name ?? fk.name,
								),
						).toEqual(foreignKey === undefined ? [] : [foreignKey]);
						expect(await compare(db, model, casing)).toEqual(
							changes.map((sql) => sql.replaceAll('$S', db.source)),
						);
					}
					const printed = print.mock.calls.flat().join('\n');
					expect(printed).toContain('Introspecting database');
					expect(printed).not.toMatch(/left out|collision|claimed/);
				},
			);

			it('accepts a CHECK that has the name computed for a unique column', async () => {
				const db = await database(
					`CREATE TABLE $S.employees (id integer PRIMARY KEY, area integer, area_code integer CONSTRAINT area_uq UNIQUE,
						CONSTRAINT employees_area_code_key CHECK (area > 0));`,
				);
				const { model } = schema(
					{
						employees: {
							id: { type: 'integer', primaryKey: true },
							area: { type: 'integer', nullable: true },
							areaCode: { type: 'integer', nullable: true, unique: true },
						},
					},
					{
						employees: {
							checkConstraints: [
								{ name: 'employees_area_code_key', expression: 'area > 0' },
							],
						},
					},
				);
				expect(await compare(db, model, 'snake_case')).toEqual([]);
			});

			it('refuses to create two objects with one name, with the names of the database', async () => {
				const create = (sql: string, options: object, extra = {}) => ({
					sql,
					model: schema(
						{
							userAccounts: {
								id: { type: 'integer', primaryKey: true },
								areaCode: { type: 'integer', nullable: true, unique: true },
								area: { type: 'integer', nullable: true },
								...extra,
							},
						},
						{ userAccounts: options },
					).model,
				});
				const key = {
					uniqueConstraints: [
						{ name: 'pk_user_accounts', columns: ['area', 'id'] },
					],
				};
				const column = 'user_accounts_area_code_key';
				const named = {
					uniqueConstraints: [{ name: column, columns: ['area', 'id'] }],
				};
				const check = {
					checkConstraints: [{ name: column, expression: 'area > 0' }],
				};
				const index = { indexes: [{ name: column, columns: ['area'] }] };
				const without = `CREATE TABLE $S.user_accounts (id integer PRIMARY KEY, area integer)`;
				for (const { sql, model, claimed } of [
					{ ...create('SELECT 1', key), claimed: 'primary key userAccounts' },
					{
						...create('SELECT 1', named),
						claimed: 'column-UNIQUE userAccounts.areaCode',
					},
					{
						...create(
							'CREATE TABLE $S.user_accounts (id integer NOT NULL, area_code integer CONSTRAINT c_uq UNIQUE, area integer, CONSTRAINT pk_user_accounts UNIQUE (area, id))',
							key,
						),
						claimed: 'primary key userAccounts',
					},
					{
						...create(
							`CREATE TABLE $S.user_accounts (id integer PRIMARY KEY, area_code integer, area integer, CONSTRAINT ${column} UNIQUE (area, id))`,
							named,
						),
						claimed: 'column-UNIQUE userAccounts.areaCode',
					},
				]) {
					const db = await database(sql);
					await expect(compare(db, model, 'snake_case')).rejects.toThrow(
						`is claimed by ${claimed}`,
					);
				}
				// A new column takes the name before the declared object is created: PostgreSQL refuses that one.
				for (const options of [named, check, index]) {
					const db = await database(without);
					const { model } = create('', options);
					const [add, second, ...rest] = await compare(db, model, 'snake_case');
					expect(rest).toEqual([]);
					expect(add).toContain('ADD COLUMN "area_code" INTEGER UNIQUE');
					expect(second).toContain(`"${column}"`);
					await db.pool.query(add!);
					await expect(db.pool.query(second!)).rejects.toThrow(`"${column}"`);
				}
				for (const existing of [
					`, CONSTRAINT ${column} CHECK (area > 0)`,
					`); CREATE INDEX ${column} ON $S.user_accounts (area`,
				]) {
					const db = await database(without.replace(/\)$/, `${existing})`));
					const { model } = create(
						'',
						existing.includes('CHECK') ? check : index,
					);
					const statements = await compare(db, model, 'snake_case');
					expect(statements).toEqual([
						`ALTER TABLE "${db.source}"."user_accounts" ADD COLUMN "area_code" INTEGER UNIQUE;`,
					]);
					await db.pool.query(statements[0]!);
					expect(await compare(db, model, 'snake_case')).toEqual([]);
				}
				// The statement of a CHECK can run again.
				const db = await database(
					'CREATE TABLE $S.user_accounts (id integer PRIMARY KEY, area_code integer CONSTRAINT c_uq UNIQUE, area integer)',
				);
				const statements = await compare(
					db,
					create('', check).model,
					'snake_case',
				);
				expect(statements).toHaveLength(1);
				await db.pool.query(statements[0]!);
				await db.pool.query(statements[0]!);
				expect(
					await compare(db, create('', check).model, 'snake_case'),
				).toEqual([]);
			});

			it('says when a child table has a CHECK of the name with another rule', async () => {
				const elsewhere = await emptySchema();
				const db = await database(
					`CREATE TABLE $S."Employees" (area integer);
					CREATE TABLE "${elsewhere}".child (CONSTRAINT "Positive" CHECK (area > 5)) INHERITS ($S."Employees");
					CREATE TABLE $S.employees (area integer CONSTRAINT "Positive" CHECK (area > 0));`,
					'preserve',
				);
				const { pool, source } = db;
				const { model } = schema(
					{
						Employees: { area: { type: 'integer', nullable: true } },
						employees: { area: { type: 'integer', nullable: true } },
					},
					{
						employees: {
							checkConstraints: [{ name: 'Positive', expression: 'area > 0' }],
						},
						Employees: {
							checkConstraints: [{ name: 'Positive', expression: 'area > 0' }],
						},
					},
				);
				const statements = await compare(db, model, 'preserve');
				expect(statements).toHaveLength(1);
				const [statement] = statements;
				await expect(pool.query(statement!)).rejects.toMatchObject({
					code: '42710',
				});
				await pool.query(
					`ALTER TABLE "${elsewhere}".child DROP CONSTRAINT "Positive"`,
				);
				await pool.query(statement!);
				await pool.query(statement!);
				expect(await compare(db, model, 'preserve')).toEqual([]);
			});

			it('takes no computed name in ON CONFLICT that two constraints of the table can have', async () => {
				const long = 'c'.repeat(50);
				const { pool, source, read, connect } = await database(
					`CREATE TABLE $S.employees (id integer CONSTRAINT pk_employees PRIMARY KEY, ${long}_aaaaaaa1 integer UNIQUE, ${long}_aaaaaaa2 integer UNIQUE, note text);
					CREATE TABLE $S.badges (id integer PRIMARY KEY, area_code integer UNIQUE, note text);
					CREATE TABLE $S.badges_area (id integer PRIMARY KEY, code integer UNIQUE);
					CREATE TABLE $S.tags (id integer PRIMARY KEY, area_code integer UNIQUE, note text);
					CREATE TABLE $S.tags_area (id integer PRIMARY KEY, code integer CONSTRAINT c_uq UNIQUE, CONSTRAINT tags_area_code_key CHECK (code > 0));
					INSERT INTO $S.employees VALUES (1, 10, 20, 'a'), (2, 11, 21, 'b');`,
					'preserve',
				);
				const orm = connect((await read()).model);
				const row = {
					id: 3,
					[`${long}_aaaaaaa1`]: 10,
					[`${long}_aaaaaaa2`]: 21,
					note: 'c',
				};
				for (const column of [1, 2])
					await expect(
						orm
							.upsert('employees')
							.values([row] as never)
							.onConflictConstraint(`employees_${long}_aaaaaaa${column}_key`)
							.doUpdate({ note: 'wrong' })
							.execute(),
					).rejects.toThrow('is absent from the physical model');
				expect(
					(
						await pool.query(
							`SELECT id, note FROM "${source}".employees ORDER BY id`,
						)
					).rows,
				).toEqual([
					{ id: 1, note: 'a' },
					{ id: 2, note: 'b' },
				]);
				// A computed name that no other constraint has still works.
				await orm
					.upsert('employees')
					.values([{ ...row, id: 2 }] as never)
					.onConflictConstraint('pk_employees')
					.doUpdate({ note: 'key' })
					.execute();
				expect(
					(
						await pool.query(
							`SELECT id, note FROM "${source}".employees ORDER BY id`,
						)
					).rows,
				).toEqual([
					{ id: 1, note: 'a' },
					{ id: 2, note: 'key' },
				]);
				// The same name on two tables leads each time to the table of the statement.
				await pool.query(`INSERT INTO "${source}".badges VALUES (1, 10, 'a');`);
				await orm
					.upsert('badges')
					.values([{ id: 2, area_code: 10, note: 'b' }] as never)
					.onConflictConstraint('badges_area_code_key')
					.doUpdate({ note: 'b' })
					.execute();
				expect(
					(await pool.query(`SELECT * FROM "${source}".badges`)).rows,
				).toEqual([{ id: 1, area_code: 10, note: 'b' }]);
				await expect(
					orm
						.upsert('badges_area')
						.values([{ id: 1, code: 1 }] as never)
						.onConflictConstraint('badges_area_code_key')
						.doNothing()
						.execute(),
				).rejects.toThrow('does not exist');
				// The CHECK of another table changes nothing. On its own table the name is the one of the CHECK.
				await pool.query(`INSERT INTO "${source}".tags VALUES (1, 10, 'a');`);
				await orm
					.upsert('tags')
					.values([{ id: 2, area_code: 10, note: 'b' }] as never)
					.onConflictConstraint('tags_area_code_key')
					.doUpdate({ note: 'b' })
					.execute();
				expect(
					(await pool.query(`SELECT * FROM "${source}".tags`)).rows,
				).toEqual([{ id: 1, area_code: 10, note: 'b' }]);
				await expect(
					orm
						.upsert('tags_area')
						.values([{ id: 1, code: 1 }] as never)
						.onConflictConstraint('tags_area_code_key')
						.doNothing()
						.execute(),
				).rejects.toThrow('has no associated index');
			});

			it('migrates a database that has both names, and creates no table that needs both', async () => {
				const { pool, source, read } = await database(
					`CREATE TABLE $S.employees (id integer CONSTRAINT pk_employees PRIMARY KEY, ${COLUMNS}, UNIQUE (area, code), UNIQUE (area_code));`,
				);
				const { model } = await read();
				const migrate = (target: string) =>
					migratePg(
						pool,
						{
							physical: createPgPhysicalModel({
								mode: 'logical',
								model,
								schema: target,
								dbCasing: 'snake_case',
							}),
						},
						{
							mode: 'apply',
							initialize: target === source ? 'adopt-existing' : 'pristine',
						},
					);
				expect(await migrate(source)).toMatchObject({
					applied: ['adopt_table'],
				});
				expect(await migrate(source)).toMatchObject({ kind: 'no-drift' });
				const empty = await emptySchema();
				await expect(migrate(empty)).rejects.toThrow(
					'"employees_area_code_key" is claimed by column-UNIQUE employees.areaCode and UNIQUE constraint employees.employees_area_code_key',
				);
				expect(
					(
						await pool.query('SELECT to_regclass($1) AS name', [
							`${empty}.employees`,
						])
					).rows,
				).toEqual([{ name: null }]);
			});

			it('still gives its derived name to a foreign key that has the computed name of a column constraint', async () => {
				const { read, source } = await database(`
					CREATE TABLE $S.departments (id integer PRIMARY KEY);
					CREATE TABLE $S.employees (id integer PRIMARY KEY, code integer CONSTRAINT c_uq UNIQUE, department_id integer CONSTRAINT employees_code_key REFERENCES $S.departments);`);
				const ddl = generateDDL(
					createPgPhysicalModel({
						mode: 'logical',
						model: (await read()).model,
						schema: source,
						dbCasing: 'snake_case',
					}),
				).join('\n');
				expect(ddl).toContain('"code" INT4 UNIQUE');
				expect(ddl).toContain(
					'CONSTRAINT "fk_employees_department_id" FOREIGN KEY',
				);
			});

			it('refuses a foreign key whose computed and derived names are both taken', async () => {
				const { read, source } = await database(`
					CREATE TABLE $S.departments (id integer PRIMARY KEY);
					CREATE TABLE $S.employees (id integer PRIMARY KEY, code integer CONSTRAINT c_uq UNIQUE, department_id integer CONSTRAINT employees_code_key REFERENCES $S.departments,
						CONSTRAINT fk_employees_department_id CHECK (code > 0));`);
				const { model } = await read();
				expect(() =>
					generateDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model,
							schema: source,
							dbCasing: 'snake_case',
						}),
					),
				).toThrow('is claimed by');
			});

			it.each([
				{ of: 'the key', written: 'pk_userAccounts', live: 'pk_user_accounts' },
				{
					of: 'a column',
					written: 'userAccounts_areaCode_key',
					live: 'user_accounts_area_code_key',
				},
			])(
				'finds a declared constraint by the name computed for $of, before and after dbCasing',
				async ({ written, live }) => {
					for (const name of [written, live]) {
						const { read, connect } = await database(`
							CREATE TABLE $S.user_accounts (id serial PRIMARY KEY, area integer, code integer, area_code integer CONSTRAINT area_uq UNIQUE,
								CONSTRAINT "${name}" UNIQUE (area, code));
							INSERT INTO $S.user_accounts (area, code) VALUES (1, 2);`);
						const orm = connect((await read()).model);
						const upsert = (constraint: string) =>
							orm
								.upsert('userAccounts')
								.values([{ area: 1, code: 2 }] as never)
								.onConflictConstraint(constraint)
								.doNothing();
						for (const statement of [
							upsert(name),
							upsert(name).returning(['id'], { matchInput: true }),
						])
							expect(statement.dump().sql).toContain(
								`ON CONFLICT ON CONSTRAINT ${name === live ? name : `"${name}"`} DO NOTHING`,
							);
						expect(
							await upsert(name)
								.returning(['id'], { matchInput: true })
								.execute(),
						).toEqual([null]);
						expect(() => upsert(name === live ? written : live).dump()).toThrow(
							'is absent from the physical model',
						);
					}
				},
			);

			it('uses the declared constraint, never the key, in ON CONFLICT', async () => {
				const { pool, source, read, connect } = await database(`
					CREATE TABLE $S.employees (id serial PRIMARY KEY, area integer, code integer, note text,
						CONSTRAINT pk_employees UNIQUE (area, code));
					CREATE TABLE $S.user_accounts (id serial PRIMARY KEY, area integer, code integer, note text,
						CONSTRAINT pk_user_accounts UNIQUE (area, code));
					INSERT INTO $S.employees (area, code, note) VALUES (1, 2, 'old');
					INSERT INTO $S.user_accounts (area, code, note) VALUES (1, 2, 'old');`);
				const rows = async (table: string) =>
					(
						await pool.query(
							`SELECT * FROM "${source}"."${table}" ORDER BY area, id`,
						)
					).rows;
				const orm = connect((await read()).model);
				const upsert = (table: string, row: object, constraint: string) =>
					orm
						.upsert(table)
						.values([row] as never)
						.onConflictConstraint(constraint);

				await upsert(
					'employees',
					{ area: 1, code: 2, note: 'new' },
					'pk_employees',
				)
					.doUpdate({ note: 'new' })
					.execute();
				expect(await rows('employees')).toEqual([
					{ id: 1, area: 1, code: 2, note: 'new' },
				]);
				expect(
					await upsert(
						'employees',
						{ area: 1, code: 2, note: 'skipped' },
						'pk_employees',
					)
						.doNothing()
						.returning(['id'], { matchInput: true })
						.execute(),
				).toEqual([null]);

				await upsert(
					'userAccounts',
					{ area: 1, code: 2, note: 'new' },
					'pk_user_accounts',
				)
					.doUpdate({ note: 'new' })
					.execute();
				// The name computed for the key becomes pk_user_accounts, which is not the key here.
				await expect(
					upsert(
						'userAccounts',
						{ area: 1, code: 2, note: 'wrong' },
						'pk_userAccounts',
					)
						.doUpdate({ note: 'wrong' })
						.execute(),
				).rejects.toThrow(
					"Declared constraint 'userAccounts.pk_userAccounts' is absent from the physical model.",
				);
				await expect(
					upsert(
						'userAccounts',
						{ area: 1, code: 2, note: 'wrong' },
						'pk_userAccounts',
					)
						.doNothing()
						.returning(['id'], { matchInput: true })
						.execute(),
				).rejects.toThrow(
					"Declared constraint 'userAccounts.pk_userAccounts' is absent from the physical model.",
				);
				expect(await rows('user_accounts')).toEqual([
					{ id: 1, area: 1, code: 2, note: 'new' },
				]);
			});
		});

		it('keeps a UNIQUE constraint with the name dbsp computes for a primary key', async () => {
			const { adapter, read, connect, source } = await database(`
				CREATE TABLE $S.employees (id integer CONSTRAINT employees_pkey PRIMARY KEY, area integer, code integer,
					CONSTRAINT pk_employees UNIQUE (area, code));
				INSERT INTO $S.employees VALUES (1, 2, 3);`);
			const result = await read();
			expect(result.warnings).toBeUndefined();
			const exported = await loadSchema(
				(await introspectInto(source, [])).output,
			);
			for (const { model } of [result, exported]) {
				expect(await connect(model).select('employees').all()).toEqual([
					{ id: 1, area: 2, code: 3 },
				]);
				const diff = await comparePgDatabaseSchema(
					adapter,
					createPgPhysicalModel({ mode: 'logical', model, schema: source }),
					{ ignoreUnmanagedExtensions: true },
				);
				expect(generateMigrationSQL(diff)).toEqual([]);
			}
		});

		it('keeps in the file a foreign key with a column that the role cannot select, and leaves it out of getSchemaFromDb', async () => {
			const { source } = await database(`
				CREATE TABLE $S.areas (region integer, area integer, name text, PRIMARY KEY (region, area));
				CREATE TABLE $S.sites (id integer PRIMARY KEY, region integer, area integer, name text,
					CONSTRAINT site_area FOREIGN KEY (region, area) REFERENCES $S.areas);
				CREATE TABLE $S.visits (id integer PRIMARY KEY, region integer, area integer,
					CONSTRAINT pk_visits FOREIGN KEY (region, area) REFERENCES $S.areas);
				INSERT INTO $S.sites VALUES (1, NULL, NULL, 'North');`);
			const url = await readerOf(source, [
				'(region, name) ON areas',
				'(id, region, name) ON sites',
				'(id, region, area) ON visits',
			]);
			const unselectable = [
				'Table "areas" has columns this role cannot select: "area"',
				'Table "sites" has columns this role cannot select: "area"',
			];
			const reader = new Pool({ connectionString: url });
			try {
				const adapter = createPgAdapter(reader, { schemaName: source });
				const { model, warnings } = await getSchemaFromDb(adapter, {
					schema: source,
				});
				// A model that runs queries names only the columns information_schema
				// shows the role, and no key it does not show whole.
				expect(warnings).toEqual([
					'Table "areas" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "sites" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "visits" has a primary key that this role cannot read whole, so the schema gives it none',
					'Foreign key "site_area" on table "sites" is left out of the schema: column "area" of table "sites" was not read. The role of the connection needs a privilege on it.',
					'Foreign key "pk_visits" on table "visits" is left out of the schema: column "area" of table "areas" was not read. The role of the connection needs a privilege on it.',
					'Table "sites" has the primary key ("id") in this schema. The export read no primary key.',
					'Table "visits" has the primary key ("id") in this schema. The export read no primary key.',
				]);
				expect(relations(model)).toEqual([]);
				for (const table of ['sites', 'visits'])
					expect(model.getTable(table)?.foreignKeys).toEqual([]);
				expect(
					await createOrm({ model, adapter })
						.withSchema(source)
						.select('sites')
						.columns(['id', 'name'])
						.all(),
				).toEqual([{ id: 1, name: 'North' }]);
			} finally {
				await reader.end();
			}
			const exported = await introspectInto(source, [], url);
			// The key of visits is visits_pkey: a foreign key can have the other name.
			expect(exported.result.status).toBe(0);
			expect(exported.written).toContain("name: 'pk_visits'");
			for (const text of unselectable)
				expect(exported.result.stdout).toContain(text);
			expect(relations((await loadSchema(exported.output)).model)).toEqual([
				'areas.region_sites',
				'areas.region_visits',
				'sites.region_ref',
				'visits.region_ref',
			]);
		});

		it('keeps in the file a foreign key on its own column when the role cannot select it', async () => {
			const { source } = await database(
				`
				CREATE TABLE $S.areas (id integer PRIMARY KEY);
				CREATE TABLE $S.sites (id integer PRIMARY KEY, "areaId" integer,
					area_id integer CONSTRAINT site_area REFERENCES $S.areas);`,
				'preserve',
			);
			const url = await readerOf(source, [
				'(id) ON areas',
				'(id, "areaId") ON sites',
			]);
			const unselectable =
				'Table "sites" has columns this role cannot select: "area_id"';
			const reader = new Pool({ connectionString: url });
			try {
				const { model, warnings } = await getSchemaFromDb(
					createPgAdapter(reader, { schemaName: source }),
					{ schema: source },
				);
				expect(warnings).toEqual([
					'Table "areas" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "sites" has a primary key that this role cannot read whole, so the schema gives it none',
					'Foreign key "site_area" on table "sites" is left out of the schema: column "area_id" of table "sites" was not read. The role of the connection needs a privilege on it.',
					'Table "areas" has the primary key ("id") in this schema. The export read no primary key.',
					'Table "sites" has the primary key ("id") in this schema. The export read no primary key.',
				]);
				expect(relations(model)).toEqual([]);
			} finally {
				await reader.end();
			}
			const exported = await introspectInto(
				source,
				['--db-casing', 'preserve'],
				url,
			);
			expect(exported.result.stdout).toContain(unselectable);
			expect(relations((await loadSchema(exported.output)).model)).toEqual([
				'areas.area_sites',
				'sites.area',
			]);
		});

		it('includes a relation without the columns of its table that the role cannot select (#1740)', async () => {
			const { source } = await database(`
				CREATE TABLE $S.authors (id integer PRIMARY KEY, name text, note text);
				CREATE TABLE $S.posts (id integer PRIMARY KEY, author_id integer REFERENCES $S.authors, title text);
				INSERT INTO $S.authors VALUES (1, 'Ada', 'private');
				INSERT INTO $S.posts VALUES (10, 1, 'First');`);
			const url = await readerOf(source, [
				'(id, name) ON authors',
				'(id, author_id, title) ON posts',
			]);
			const reader = new Pool({ connectionString: url });
			try {
				const adapter = createPgAdapter(reader, { schemaName: source });
				const { model } = await getSchemaFromDb(adapter, { schema: source });
				expect(
					await createOrm({ model, adapter })
						.withSchema(source)
						.select('posts')
						.columns(['id'])
						.include('author')
						.all(),
				).toEqual([{ id: 10, author: { id: 1, name: 'Ada' } }]);
			} finally {
				await reader.end();
			}
		});

		it('gives every row of an include when the role sees part of a composite key (#2162)', async () => {
			const { source } = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY, name text);
				CREATE TABLE $S.assignments (employee_id integer REFERENCES $S.employees,
					project_id integer, note text, PRIMARY KEY (employee_id, project_id));
				INSERT INTO $S.employees VALUES (1, 'Ada');
				INSERT INTO $S.assignments VALUES (1, 10, 'a'), (1, 20, 'b'), (1, 30, 'c');`);
			const url = await readerOf(source, [
				' ON employees',
				'(employee_id, note) ON assignments',
			]);
			const pool = await getTestPool();
			await pool.query(
				`GRANT INSERT (employee_id) ON "${source}".assignments TO "${source}_reader"`,
			);
			const reader = new Pool({ connectionString: url });
			try {
				const adapter = createPgAdapter(reader, { schemaName: source });
				const { model, warnings, definition, constraints, extras } =
					await getSchemaFromDb(adapter, { schema: source });
				// No option says that the tables have no key, or gives a part of it.
				expect(constraints).toBeUndefined();
				const rebuilt = schema(definition, constraints, undefined, extras);
				for (const read of [model, rebuilt.model])
					expect(
						await createOrm({ model: read, adapter })
							.withSchema(source)
							.select('employees')
							.include('employee_assignments')
							.all(),
					).toEqual([
						{
							id: 1,
							name: 'Ada',
							employee_assignments: [
								{ employee_id: 1, note: 'a' },
								{ employee_id: 1, note: 'b' },
								{ employee_id: 1, note: 'c' },
							],
						},
					]);
				expect(warnings).toEqual([
					'Table "assignments" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "employees" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "assignments" has the primary key ("employee_id") in this schema. The export read no primary key.',
					'Table "employees" has the primary key ("id") in this schema. The export read no primary key.',
				]);
			} finally {
				await reader.end();
			}
		});

		it('leaves out a foreign key whose target key the role does not see (#2167)', async () => {
			const { source } = await database(`
				CREATE TABLE $S.dept (code text PRIMARY KEY, name text);
				CREATE TABLE $S.badge (dept_code text REFERENCES $S.dept (code), label text);
				INSERT INTO $S.dept VALUES ('ops', 'Operations');
				INSERT INTO $S.badge VALUES ('ops', 'b1');`);
			const url = await readerOf(source, [' ON dept', ' ON badge']);
			const reader = new Pool({ connectionString: url });
			try {
				const adapter = createPgAdapter(reader, { schemaName: source });
				const { model, warnings } = await getSchemaFromDb(adapter, {
					schema: source,
				});
				expect(model.getTable('badge')?.foreignKeys).toEqual([]);
				expect(
					await createOrm({ model, adapter })
						.withSchema(source)
						.select('badge')
						.all(),
				).toEqual([{ dept_code: 'ops', label: 'b1' }]);
				expect(warnings).toEqual([
					'Table "badge" has no primary key',
					'Table "dept" has a primary key that this role cannot read whole, so the schema gives it none',
					'Foreign key "badge_dept_code_fkey" on table "badge" is left out of the schema: table "dept" has no primary key or unique constraint on ("code") that this role can read.',
				]);
			} finally {
				await reader.end();
			}
		});

		it.each([
			{
				title: 'three tables',
				sql: `
				CREATE TABLE $S.dept (code text PRIMARY KEY);
				CREATE TABLE $S.badge (dept_code text PRIMARY KEY REFERENCES $S.dept (code));
				CREATE TABLE $S.tag (badge_code text REFERENCES $S.badge (dept_code));`,
				grants: [' ON dept', ' ON badge', ' ON tag'],
				warnings: [
					'Table "badge" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "dept" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "tag" has no primary key',
					'Foreign key "badge_dept_code_fkey" on table "badge" is left out of the schema: table "dept" has no primary key or unique constraint on ("code") that this role can read.',
					'Foreign key "tag_badge_code_fkey" on table "tag" is left out of the schema: table "badge" has no primary key or unique constraint on ("dept_code") that this role can read.',
				],
			},
			{
				title: 'four tables',
				sql: `
				CREATE TABLE $S.dept (code text PRIMARY KEY);
				CREATE TABLE $S.badge (dept_code text PRIMARY KEY REFERENCES $S.dept (code));
				CREATE TABLE $S.tag (badge_code text PRIMARY KEY REFERENCES $S.badge (dept_code));
				CREATE TABLE $S.pin (tag_code text REFERENCES $S.tag (badge_code));`,
				grants: [' ON dept', ' ON badge', ' ON tag', ' ON pin'],
				warnings: [
					'Table "badge" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "dept" has a primary key that this role cannot read whole, so the schema gives it none',
					'Table "pin" has no primary key',
					'Table "tag" has a primary key that this role cannot read whole, so the schema gives it none',
					'Foreign key "badge_dept_code_fkey" on table "badge" is left out of the schema: table "dept" has no primary key or unique constraint on ("code") that this role can read.',
					'Foreign key "pin_tag_code_fkey" on table "pin" is left out of the schema: table "tag" has no primary key or unique constraint on ("badge_code") that this role can read.',
					'Foreign key "tag_badge_code_fkey" on table "tag" is left out of the schema: table "badge" has no primary key or unique constraint on ("dept_code") that this role can read.',
				],
			},
		])(
			'leaves out each foreign key of a chain of $title whose key rests on the one before (#2167)',
			async ({ sql, grants, warnings }) => {
				const { source } = await database(sql);
				const reader = new Pool({
					connectionString: await readerOf(source, grants),
				});
				try {
					const adapter = createPgAdapter(reader, { schemaName: source });
					const read = await getSchemaFromDb(adapter, { schema: source });
					expect(
						[...read.model.tables.values()].flatMap(
							(table) => table.foreignKeys,
						),
					).toEqual([]);
					expect(read.warnings).toEqual(warnings);
				} finally {
					await reader.end();
				}
			},
		);

		it.each([
			{
				title:
					'keeps a foreign key whose target has a unique index of its column',
				index: 'CREATE UNIQUE INDEX dept_code_key ON $S.dept (code)',
				foreignKeys: 1,
			},
			{
				title:
					'leaves out a foreign key whose target index also holds an expression',
				index:
					'CREATE UNIQUE INDEX dept_code_key ON $S.dept (code, lower(name))',
				foreignKeys: 0,
			},
		])('$title (#2167)', async ({ index, foreignKeys }) => {
			const { source } = await database(`
				CREATE TABLE $S.dept (code text PRIMARY KEY, name text);
				${index};
				CREATE TABLE $S.badge (dept_code text REFERENCES $S.dept (code), label text);`);
			const reader = new Pool({
				connectionString: await readerOf(source, [' ON dept', ' ON badge']),
			});
			try {
				const adapter = createPgAdapter(reader, { schemaName: source });
				const { model } = await getSchemaFromDb(adapter, { schema: source });
				expect(model.getTable('badge')?.foreignKeys).toHaveLength(foreignKeys);
			} finally {
				await reader.end();
			}
		});

		it('keeps in the file of dbsp introspect each foreign key that the role does not see a target key for (#2167)', async () => {
			const { source } = await database(`
				CREATE TABLE $S.dept (code text PRIMARY KEY);
				CREATE TABLE $S.badge (dept_code text PRIMARY KEY REFERENCES $S.dept (code));
				CREATE TABLE $S.tag (badge_code text REFERENCES $S.badge (dept_code));`);
			const url = await readerOf(source, [' ON dept', ' ON badge', ' ON tag']);
			const { result, output } = await introspectInto(source, [], url);
			expect(result.status).toBe(0);
			const { dbSchema } = await import(pathToFileURL(output).href);
			expect(
				[...dbSchema.model.tables.values()].map(
					({ name, foreignKeys }: TableIR) => [
						name,
						foreignKeys.map(({ references }) => references),
					],
				),
			).toEqual([
				['badge', [{ table: 'dept', columns: ['code'] }]],
				['dept', []],
				['tag', [{ table: 'badge', columns: ['deptCode'] }]],
			]);
		});

		it('names a table and a sequence that the casing does not give back', async () => {
			const { read } = await database(
				'CREATE TABLE $S."userNotes" (id integer PRIMARY KEY); CREATE SEQUENCE $S."InvoiceSeq"',
			);
			expect((await read()).warnings).toEqual([
				'Sequence "InvoiceSeq" is left out of the schema: dbCasing "snake_case" does not give back its name. A comparison with this schema proposes to remove it.',
				'dbCasing "snake_case" does not give back these names, so a query or a statement of generateDDL() uses another name: table "userNotes" becomes "user_notes"; sequence "InvoiceSeq" becomes "invoice_seq". Read the schema with an adapter whose dbCasing is "preserve" to use them, or leave a table out with exclude.',
			]);
		});

		it('checks the names of the model alone for an adapter that gives no other', async () => {
			const { adapter, source } = await database(
				'CREATE TABLE $S.orders (account_i_d integer, account_id integer); CREATE VIEW $S.order AS SELECT 1 AS id',
			);
			const asked: unknown[] = [];
			const other = {
				introspect: async (options?: IntrospectionOptions) => {
					asked.push(options);
					const { catalogNames: _, ...model } =
						await adapter.introspect(options);
					return {
						...model,
						getTable: (name: string) => model.tables.get(name),
					};
				},
			};
			expect((await getSchemaFromDb(other, { schema: source })).dbCasing).toBe(
				'preserve',
			);
			await expect(
				getSchemaFromDb(
					{ ...other, dbCasing: 'snake_case' },
					{ schema: source },
				),
			).rejects.toThrow('column "account_i_d" of table "orders" becomes');
			expect(asked).toEqual([
				{ schema: source, unsaid: true },
				{ schema: source, catalogNames: true, unsaid: true },
			]);
		});

		it.each([
			{
				title: 'a column',
				sql: 'CREATE TABLE $S.orders (account_i_d integer, account_id integer)',
				names:
					'column "account_i_d" of table "orders" becomes "account_id", the name of another column',
			},
			{
				title: 'two columns that become a name the database does not have',
				sql: 'CREATE TABLE $S.orders ("accountId" integer, account_i_d integer)',
				names:
					'column "account_i_d" of table "orders" becomes "account_id", like column "accountId"',
			},
			{
				title: 'a system column',
				sql: 'CREATE TABLE $S.orders (id integer, "Ctid" integer)',
				names:
					'column "Ctid" of table "orders" becomes "ctid", the name of another column',
			},
			{
				title: 'a table left out with exclude',
				sql: 'CREATE TABLE $S."Accounts" (id integer PRIMARY KEY); CREATE TABLE $S.accounts (id integer PRIMARY KEY)',
				exclude: ['accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'a view',
				sql: 'CREATE TABLE $S."Accounts" (id integer PRIMARY KEY); CREATE VIEW $S.accounts AS SELECT 1 AS id',
				exclude: ['accounts'],
				names:
					'table "Accounts" becomes "accounts", the name of another relation of the schema',
			},
			{
				title: 'two tables that become a name the database does not have',
				sql: 'CREATE TABLE $S."userNotes" (id integer PRIMARY KEY); CREATE TABLE $S."UserNotes" (id integer PRIMARY KEY)',
				names: 'table "userNotes" becomes "user_notes", like table "UserNotes"',
			},
			{
				title: 'two tables of which one has a separator that casing loses',
				sql: 'CREATE TABLE $S."accountId" (id integer PRIMARY KEY); CREATE TABLE $S.account_i_d (id integer PRIMARY KEY)',
				names:
					'table "account_i_d" becomes "account_id", like table "accountId"',
			},
			{
				title: 'two sequences that become a name the database does not have',
				sql: 'CREATE SEQUENCE $S."invoiceSeq"; CREATE SEQUENCE $S."InvoiceSeq"',
				names:
					'sequence "invoiceSeq" becomes "invoice_seq", like sequence "InvoiceSeq"',
			},
			{
				title: 'a sequence',
				sql: 'CREATE SEQUENCE $S."InvoiceSeq"; CREATE SEQUENCE $S.invoice_seq',
				names:
					'sequence "InvoiceSeq" becomes "invoice_seq", the name of another relation of the schema',
			},
		])(
			'refuses a name that the casing turns into the name of $title',
			async ({ sql, exclude, names }) => {
				const { read } = await database(sql);
				const result = read(exclude === undefined ? {} : { exclude });
				await expect(result).rejects.toThrow(
					`dbCasing "snake_case" gives two names of the database one name: ${names}. Read the schema with an adapter whose dbCasing is "preserve", or rename one of them in the database.`,
				);
			},
		);

		it('checks the names of the PostgreSQL schema of the adapter', async () => {
			const { adapter } = await database(
				'CREATE TABLE $S."Accounts" (id integer PRIMARY KEY); CREATE TABLE $S.accounts (id integer PRIMARY KEY)',
			);
			await expect(
				getSchemaFromDb(adapter, { exclude: ['accounts'] }),
			).rejects.toThrow('table "Accounts" becomes "accounts"');
		});
	});

	describe('foreign key attributes', () => {
		async function copyInto(
			target: string,
			model: Parameters<typeof createPgPhysicalModel>[0]['model'],
			dbCasing?: 'snake_case',
		) {
			const pool = await getTestPool();
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: target,
				...(dbCasing ? { dbCasing } : {}),
			});
			for (const statement of generateDDL(physical))
				await pool.query(statement);
		}

		it.each([
			...COMPOSITE_FOREIGN_KEY_CASES,
			...SINGLE_COLUMN_FOREIGN_KEY_CASES,
		])('copies $title through the exported file (#319)', async (key) => {
			const source = await emptySchema();
			const target = await emptySchema();
			const pool = await getTestPool();
			await createForeignKeySource(pool, source, key);
			const expected = {
				table: 'child',
				name: 'k',
				definition: key.definition,
			};
			expect(await readForeignKeys(pool, source)).toEqual([
				{ ...expected, references: source },
			]);

			const { model, output } = await exportCatalog(source);
			// A key on one column is written on it, the others on the table.
			expect(/\bforeignKeys:/.test(await readFile(output, 'utf8'))).toBe(
				COMPOSITE_FOREIGN_KEY_CASES.includes(key),
			);
			await copyInto(target, model);

			expect(await readForeignKeys(pool, target)).toEqual([
				{ ...expected, references: target },
			]);
		});

		it.each([
			...COMPOSITE_FOREIGN_KEY_CASES,
			...SINGLE_COLUMN_FOREIGN_KEY_CASES,
		])(
			'finds no change between the exported file and its source: $title (#319)',
			async (key) => {
				const source = await emptySchema();
				await createForeignKeySource(await getTestPool(), source, key);
				const { model } = await exportCatalog(source);
				const diff = await comparePgDatabaseSchema(
					await createPgsqlAdapterForSchema(source),
					createPgPhysicalModel({
						mode: 'logical',
						model,
						schema: source,
						fkAutoIndex: false,
					}),
					{ ignoreUnmanagedExtensions: true },
				);
				expect(diff.changes).toEqual([]);
			},
		);

		it.each(SINGLE_COLUMN_FOREIGN_KEY_CASES)(
			'copies $title through the definition of getSchemaFromDb (#319)',
			async (key) => {
				const source = await emptySchema();
				const target = await emptySchema();
				const pool = await getTestPool();
				await createForeignKeySource(pool, source, key);
				const introspected = await getSchemaFromDb(
					await createPgsqlAdapterForSchema(source),
					{ schema: source },
				);
				await copyInto(
					target,
					schema(introspected.definition, introspected.constraints).model,
					'snake_case',
				);
				expect(await readForeignKeys(pool, target)).toEqual([
					{
						table: 'child',
						name: 'k',
						definition: key.definition,
						references: target,
					},
				]);
			},
		);

		it('maps a listed column by dbCasing (#319)', async () => {
			const source = await emptySchema();
			const target = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE "${source}".areas (
					region_code integer, area_code integer,
					PRIMARY KEY (region_code, area_code)
				);
				CREATE TABLE "${source}".sites (
					id integer PRIMARY KEY, region_code integer, area_code integer,
					CONSTRAINT site_area FOREIGN KEY (region_code, area_code)
						REFERENCES "${source}".areas ON DELETE SET NULL (area_code)
				);
			`);
			const { model, output } = await exportCatalog(source, 'snake_case');
			expect(await readFile(output, 'utf8')).toContain(
				"onDeleteColumns: ['areaCode']",
			);
			await copyInto(target, model, 'snake_case');
			expect(await readForeignKeys(pool, target)).toEqual([
				{
					table: 'sites',
					name: 'site_area',
					definition:
						'FOREIGN KEY (region_code, area_code) REFERENCES areas(region_code, area_code) ON DELETE SET NULL (area_code)',
					references: target,
				},
			]);
		});

		async function copyWithParent(clauses: string) {
			const key = COMPOSITE_FOREIGN_KEY_CASES.find(
				(candidate) => candidate.clauses === clauses,
			);
			if (!key) throw new Error(`no case for ${clauses}`);
			const source = await emptySchema();
			const target = await emptySchema();
			const pool = await getTestPool();
			await createForeignKeySource(pool, source, key);
			await copyInto(target, (await exportCatalog(source)).model);
			await pool.query(`INSERT INTO "${target}".p VALUES (1, 2)`);
			return { pool, target };
		}

		it('refuses a partly null key in the copy of MATCH FULL (#319)', async () => {
			const { pool, target } = await copyWithParent('MATCH FULL');
			await expect(
				pool.query(
					`INSERT INTO "${target}".child (id, a, b) VALUES (1, 1, NULL)`,
				),
			).rejects.toMatchObject({ code: '23503', constraint: 'k' });
		});

		it('clears only the listed column in the copy of a SET NULL list (#319)', async () => {
			const { pool, target } = await copyWithParent('ON DELETE SET NULL (b)');
			await pool.query(
				`INSERT INTO "${target}".child (id, a, b) VALUES (1, 1, 2)`,
			);
			await pool.query(`DELETE FROM "${target}".p`);
			const { rows } = await pool.query(`SELECT a, b FROM "${target}".child`);
			expect(rows).toEqual([{ a: 1, b: null }]);
		});

		it('leaves a temporal key out of the exported file and of its definition (#319)', async () => {
			const source = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE "${source}".rooms (id int4range, held daterange, PRIMARY KEY (id, held WITHOUT OVERLAPS));
				CREATE TABLE "${source}".bookings (
					id integer PRIMARY KEY, room int4range, held daterange,
					CONSTRAINT "stay\nfk" FOREIGN KEY (room, PERIOD held) REFERENCES "${source}".rooms (id, PERIOD held)
				);`);
			const { model, output } = await exportCatalog(source);
			expect(afterHeader(await readFile(output, 'utf8'))).not.toContain('stay');
			expect(model.getTable('bookings')?.foreignKeys).toEqual([]);

			const adapter = await createPgsqlAdapterForSchema(source);
			const introspected = await getSchemaFromDb(adapter, { schema: source });
			expect(
				JSON.stringify([introspected.definition, introspected.constraints]),
			).not.toContain('stay');
			expect(
				schema(
					introspected.definition,
					introspected.constraints,
				).model.getTable('bookings')?.foreignKeys,
			).toEqual([]);

			const diff = await comparePgDatabaseSchema(
				adapter,
				createPgPhysicalModel({
					mode: 'logical',
					model,
					schema: source,
					fkAutoIndex: false,
				}),
				{ ignoreUnmanagedExtensions: true },
			);
			expect(diff.changes).toMatchObject([
				{
					kind: 'undeclared_temporal_foreign_key',
					table: 'bookings',
					details: expect.stringContaining('stay\nfk'),
				},
				{
					kind: 'key_option_mismatch',
					table: 'rooms',
					details:
						'The database has WITHOUT OVERLAPS on the primary key "rooms_pkey" of "rooms", which the schema does not declare',
				},
			]);
			expect(generateMigrationSQL(diff, { includeDestructive: true })).toEqual(
				[],
			);
		});

		it('replaces only the changed one of two keys on one column (#319)', async () => {
			const source = await emptySchema();
			const target = await emptySchema();
			const pool = await getTestPool();
			const create = (name: string, action: string) =>
				pool.query(`
					CREATE TABLE "${name}".q (id integer PRIMARY KEY);
					CREATE TABLE "${name}".r (id integer PRIMARY KEY);
					CREATE TABLE "${name}".child (
						id integer PRIMARY KEY, q_id integer,
						CONSTRAINT to_q FOREIGN KEY (q_id) REFERENCES "${name}".q ${action},
						CONSTRAINT to_r FOREIGN KEY (q_id) REFERENCES "${name}".r
					);`);
			await create(source, 'ON DELETE CASCADE');
			await create(target, '');
			const oids = async () =>
				Object.fromEntries(
					(
						await pool.query<{ name: string; oid: string }>(
							`SELECT conname AS name, oid::text FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
							[`${target}.child`],
						)
					).rows.map(({ name, oid }) => [name, oid]),
				);
			const before = await oids();
			expect(before).toEqual({
				to_q: expect.any(String),
				to_r: expect.any(String),
			});
			const diff = await comparePgDatabaseSchema(
				await createPgsqlAdapterForSchema(target),
				createPgPhysicalModel({
					mode: 'logical',
					model: (await exportCatalog(source)).model,
					schema: target,
					fkAutoIndex: false,
				}),
				{ ignoreUnmanagedExtensions: true },
			);
			expect(diff.changes.map(({ kind }) => kind)).toEqual([
				'alter_foreign_key',
			]);
			const statements = generateMigrationSQL(diff);
			expect(statements).toEqual([
				`ALTER TABLE "${target}"."child" DROP CONSTRAINT "to_q", ADD CONSTRAINT "to_q" FOREIGN KEY ("q_id") REFERENCES "${target}"."q" ("id") ON DELETE CASCADE;`,
			]);
			for (const statement of statements) await pool.query(statement);
			const after = await oids();
			expect(after.to_r).toBe(before.to_r);
			expect(after.to_q).not.toBe(before.to_q);
		});
	});

	it('replaces a foreign key under its live name and keeps the CHECK that has the exported one', async () => {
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
		const diff = compareSchemata(desired, observed, {
			ignoreUnmanagedExtensions: true,
		});
		const replacement = (action: string) =>
			`ALTER TABLE "${target}"."child" DROP CONSTRAINT "actual_fk", ADD CONSTRAINT "actual_fk" FOREIGN KEY ("parent_id") REFERENCES "${target}"."parent" ("id") ON DELETE ${action};`;
		const up = generateMigrationSQL(diff, { includeDestructive: false });
		expect(up).toEqual([replacement('CASCADE')]);
		for (const statement of up) await pool.query(statement);
		expect((await constraints()).rows).toEqual([
			{
				...before.rows[0],
				oid: expect.any(String),
				definition: `FOREIGN KEY (parent_id) REFERENCES ${target}.parent(id) ON DELETE CASCADE`,
			},
			before.rows[1],
		]);
		const down = generateDownSQL(diff, { includeDestructive: false });
		expect(down).toEqual([replacement('RESTRICT')]);
		for (const statement of down) await pool.query(statement);
		expect((await constraints()).rows).toEqual([
			{ ...before.rows[0], oid: expect.any(String) },
			before.rows[1],
		]);
	});

	it('refuses a named logical removal before rendering SQL for the retained CHECK', async () => {
		const target = await emptySchema();
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${target}".parent (id integer PRIMARY KEY);
			CREATE TABLE "${target}".other (id integer, group_id integer, PRIMARY KEY (id, group_id));
			CREATE TABLE "${target}".links (
				id integer PRIMARY KEY, a_b integer, a integer, b integer,
				CONSTRAINT actual_fk FOREIGN KEY (a_b) REFERENCES "${target}".parent,
				CONSTRAINT fk_links_a_b CHECK (id > 0)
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
				other: {
					id: { type: 'integer', primaryKey: true },
					group_id: { type: 'integer', primaryKey: true },
				},
				links: {
					id: 'integer',
					a_b: { type: 'integer', nullable: true },
					a: { type: 'integer', nullable: true },
					b: { type: 'integer', nullable: true },
				},
			},
			{
				links: {
					foreignKeys: [
						ref('other', {
							name: 'new_fk',
							columns: ['a', 'b'],
							references: ['id', 'group_id'],
						}),
					],
					checkConstraints: [{ name: 'fk_links_a_b', expression: '(id > 0)' }],
				},
			},
		);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: declaration.model,
			schema: target,
			fkAutoIndex: false,
		});
		const constraints = () =>
			pool.query(
				`SELECT oid::text, conname, pg_get_constraintdef(oid) AS definition
			 FROM pg_constraint WHERE conrelid = $1::regclass AND contype IN ('c', 'f')
			 ORDER BY conname`,
				[`${target}.links`],
			);
		const before = (await constraints()).rows;
		expect(before).toEqual([
			{
				oid: expect.any(String),
				conname: 'actual_fk',
				definition: `FOREIGN KEY (a_b) REFERENCES ${target}.parent(id)`,
			},
			{
				oid: expect.any(String),
				conname: 'fk_links_a_b',
				definition: 'CHECK ((id > 0))',
			},
		]);
		for (const render of [generateMigrationSQL, generateDownSQL]) {
			const renderer = vi.fn(render);
			expect(() =>
				renderer(
					compareSchemata(desired, observed, {
						ignoreUnmanagedExtensions: true,
					}),
				),
			).toThrow(/removal.*links.*actual_fk/i);
			expect(renderer).not.toHaveBeenCalled();
		}
		expect((await constraints()).rows).toEqual(before);
	});

	it.each([
		['table', false],
		['column', false],
		['table', true],
		['column', true],
		['no', true],
	] as const)(
		'plans a named foreign key with %s removal (partition change: %s)',
		async (kind, partitionChange) => {
			const target = await emptySchema();
			const external = await emptySchema();
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE "${target}".stable (id integer PRIMARY KEY);
				CREATE TABLE "${target}".child (
					id integer PRIMARY KEY, stable_id integer NOT NULL,
					CONSTRAINT stable_fk FOREIGN KEY (stable_id) REFERENCES "${target}".stable
				)${partitionChange ? ' PARTITION BY RANGE (id)' : ''};
				CREATE TABLE "${target}".retired (id integer PRIMARY KEY, code integer UNIQUE NOT NULL);
				CREATE TABLE "${external}".audit (
					id integer PRIMARY KEY, retired_code integer REFERENCES "${target}".retired(code)
				);
			`);
			const adapter = await createPgsqlAdapterForSchema(target);
			const observed = createPgPhysicalModel({
				mode: 'physical',
				model: await adapter.introspect({ schema: target }),
				schema: target,
				fkAutoIndex: false,
			});
			const declaration = schema({
				stable: { id: 'integer' },
				child: {
					id: 'integer',
					stable_id: ref('stable', { name: 'stable_fk' }),
				},
				...(kind === 'table'
					? {}
					: {
							retired: {
								id: 'integer',
								...(kind === 'no'
									? { code: { type: 'integer', unique: true } as const }
									: {}),
							},
						}),
			});
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model: declaration.model,
				schema: target,
				fkAutoIndex: false,
			});
			const compare = () =>
				compareSchemata(desired, observed, {
					ignoreUnmanagedExtensions: true,
				});
			if (kind === 'no') {
				expect(compare().changes.map((change) => change.kind)).toEqual([
					'partition_change',
				]);
				return;
			}
			const render = vi.fn(generateMigrationSQL);
			let refusal: unknown;
			try {
				render(compare());
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toMatchObject({
				name: 'PgNamedForeignKeyPlanRefusal',
				message: expect.stringMatching(/^Named foreign key plan cannot remove/),
				changes: expect.arrayContaining([
					expect.objectContaining({ kind: `drop_${kind}`, table: 'retired' }),
				]),
			});
			expect(render).not.toHaveBeenCalled();
		},
	);

	it.each([
		['the same address', 'other_id', 'other', 'old_fk', 'old_fk'],
		['the same local vector', 'parent_id', 'other', 'new_fk', 'old_fk'],
		[
			'the existing-table migration address',
			'other_id',
			'other',
			'new_fk',
			'fk_child_other_id',
		],
	] as const)(
		'refuses a new logical FK replacement identified by %s before filtering SQL',
		async (_label, column, table, name, oldName) => {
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
						foreignKeys: [ref(table, { columns: [column], name })],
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
			).toThrow('Named foreign key removal is not supported on child:');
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
			shared_notes: {
				parent_id: { type: 'integer', primaryKey: true },
			},
		} as const;
		const declaration = schema(columns, {
			notes: {
				foreignKeys: [
					ref('parent', {
						columns: ['parent_id'],
						unique: true,
						name: 'notes_fk',
						as: 'parent',
						inverse: 'notes',
					}),
				],
			},
			unique_notes: {
				foreignKeys: [
					ref('parent', {
						columns: ['parent_id'],
						unique: false,
						name: 'unique_notes_fk',
						as: 'parent',
						inverse: 'unique_notes',
					}),
				],
			},
			shared_notes: {
				foreignKeys: [
					ref('parent', {
						columns: ['parent_id'],
						unique: false,
						name: 'shared_notes_fk',
						as: 'parent',
						inverse: 'shared_notes',
					}),
				],
			},
		});
		expect(declaration.model.getRelationsFrom('parent')).toMatchObject([
			{ name: 'notes', type: 'hasMany', optionality: 'optional' },
			{ name: 'unique_notes', type: 'hasOne', optionality: 'optional' },
			{ name: 'shared_notes', type: 'hasOne', optionality: 'optional' },
		]);
		expect(declaration.model.getRelationsFrom('notes')).toMatchObject([
			{ name: 'parent', type: 'belongsTo', optionality: 'optional' },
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
		const uniqueness = await pool.query(
			`SELECT conrelid::regclass::text AS relation, contype
			 FROM pg_constraint WHERE conrelid IN ($1::regclass, $2::regclass, $3::regclass)
			 AND contype IN ('p', 'u') ORDER BY relation, contype`,
			[`${target}.notes`, `${target}.shared_notes`, `${target}.unique_notes`],
		);
		expect(uniqueness.rows).toEqual([
			{ relation: `${target}.notes`, contype: 'p' },
			{ relation: `${target}.shared_notes`, contype: 'p' },
			{ relation: `${target}.unique_notes`, contype: 'p' },
			{ relation: `${target}.unique_notes`, contype: 'u' },
		]);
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
						foreignKeys: [
							ref('parent', {
								columns: ['parent_id'],
								nullable,
								name: 'named_fk',
								as: 'parent',
								inverse: table,
							}),
						],
					},
				}),
			).toThrow(
				`Foreign key nullability contradicts source column '${table}.parent_id'.`,
			);
		}
	});

	it.each([
		['physical', 'manual_fk', 'raw IR'],
		['physical', 'manual_fk', 'DSL'],
		['logical', 'fk_child_parent_id', 'raw IR'],
	] as const)(
		'still executes a named FK replacement UP in %s mode for %s with %s',
		async (mode, liveName, input) => {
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
				model:
					input === 'DSL'
						? schema({
								parent: { id: 'integer' },
								child: {
									id: 'integer',
									parent_id: ref('parent', {
										name: 'manual_fk',
										nullable: true,
										onDelete: 'CASCADE',
									}),
								},
							}).model
						: new ModelIRImpl(tables, new Map(), new Map()),
				schema: target,
				fkAutoIndex: false,
			});
			const up = generateMigrationSQL(
				compareSchemata(desired, physical(live), {
					ignoreUnmanagedExtensions: true,
				}),
			);
			expect(up).toEqual([
				`ALTER TABLE "${target}"."child" DROP CONSTRAINT "${liveName}", ADD CONSTRAINT "${liveName}" FOREIGN KEY ("parent_id") REFERENCES "${target}"."parent" ("id") ON DELETE CASCADE;`,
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

	it('writes no index and no unique column for a multi-column UNIQUE constraint (#1531)', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const schema = testSchema();
		const directory = await mkdtemp(
			join(repositoryRoot, '.dbsp-introspect-command-'),
		);
		const outputPath = join(directory, 'dbsp.schema.ts');
		schemas.push(schema);
		directories.push(directory);
		await createSchema(schema);
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${schema}".parent (id integer PRIMARY KEY, area integer, code integer, CONSTRAINT parent_pair UNIQUE (area, code));
			 CREATE TABLE "${schema}".child (a integer, c integer, FOREIGN KEY (a, c) REFERENCES "${schema}".parent (area, code))`,
		);
		await introspectCommand.parseAsync(
			['--db', databaseUrl, '--schema-name', schema, '--out', outputPath],
			{ from: 'user' },
		);
		const parent = (await loadSchema(outputPath)).model.getTable('parent');
		expect(parent?.indexes).toEqual([]);
		expect(
			parent?.columns.map(({ name, unique }) => ({ name, unique })),
		).toEqual([
			{ name: 'id', unique: undefined },
			{ name: 'area', unique: undefined },
			{ name: 'code', unique: undefined },
		]);
		expect(parent?.uniqueConstraints).toEqual([
			{ name: 'parent_pair', columns: ['area', 'code'] },
		]);
	});

	describe('declared multi-column UNIQUE constraints (#1763)', () => {
		const fixtures = new CliFixtures('unique_constraints');
		const RENAMED = `Pair "a" 'b' \\c`;
		const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

		afterEach(async () => fixtures.cleanup());

		async function definitions(target: string) {
			const pool = await getTestPool();
			return (
				await pool.query<{ name: string; definition: string }>(
					`SELECT conname AS name, replace(pg_get_constraintdef(oid), $1 || '.', '') AS definition
					   FROM pg_constraint
					  WHERE connamespace = $1::regnamespace AND contype IN ('u', 'f') AND conrelid::regclass::text NOT LIKE '%dbsp\\_%'
					  ORDER BY contype DESC, conname`,
					[target],
				)
			).rows.map(({ name, definition }) => `${name} | ${definition}`);
		}

		async function sourceWithEveryOption(area: string, badge: string) {
			const source = await emptySchema();
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${source}".employees (
					id integer PRIMARY KEY, ${area} integer, ${badge} integer, note text DEFAULT 'none',
					CONSTRAINT employees_plain UNIQUE (${badge}, ${area}),
					CONSTRAINT employees_include UNIQUE (${area}, id) INCLUDE (note, ${badge}),
					CONSTRAINT employees_nulls UNIQUE NULLS NOT DISTINCT (${badge}, id),
					CONSTRAINT employees_deferrable UNIQUE (id, ${area}) DEFERRABLE,
					CONSTRAINT ${quoted(RENAMED)} UNIQUE (id, ${badge}) DEFERRABLE INITIALLY DEFERRED);
				 CREATE TABLE "${source}".badges (
					id integer PRIMARY KEY, area integer, badge integer,
					CONSTRAINT badges_employee FOREIGN KEY (badge, area) REFERENCES "${source}".employees (${badge}, ${area}))`,
			);
			return source;
		}

		function expectedDefinitions(area: string, badge: string) {
			return [
				`${RENAMED} | UNIQUE (id, ${badge}) DEFERRABLE INITIALLY DEFERRED`,
				`employees_deferrable | UNIQUE (id, ${area}) DEFERRABLE`,
				`employees_include | UNIQUE (${area}, id) INCLUDE (note, ${badge})`,
				`employees_nulls | UNIQUE NULLS NOT DISTINCT (${badge}, id)`,
				`employees_plain | UNIQUE (${badge}, ${area})`,
				`badges_employee | FOREIGN KEY (badge, area) REFERENCES employees(${badge}, ${area})`,
			].sort(
				(a, b) =>
					Number(a.includes('FOREIGN KEY')) -
						Number(b.includes('FOREIGN KEY')) || (a < b ? -1 : 1),
			);
		}

		it.each([
			{ casing: 'preserve', area: '"areaCode"', badge: 'badge_no' },
			{ casing: 'snake_case', area: 'area_code', badge: 'badge_no' },
		])(
			'exports every option under $casing, compares equal and creates them again',
			async ({ casing, area, badge }) => {
				const source = await sourceWithEveryOption(area, badge);
				const { model, output, dbCasing } = await exportCatalog(source, casing);
				const employees = model.getTable('employees')!;
				const [a, b] =
					casing === 'preserve'
						? ['areaCode', 'badge_no']
						: ['areaCode', 'badgeNo'];
				expect(employees.indexes).toEqual([]);
				expect(employees.columns.map(({ unique }) => unique)).toEqual([
					undefined,
					undefined,
					undefined,
					undefined,
				]);
				expect(
					[...(employees.uniqueConstraints ?? [])].sort((x, y) =>
						x.name < y.name ? -1 : 1,
					),
				).toEqual([
					{
						name: RENAMED,
						columns: ['id', b],
						deferrable: true,
						initiallyDeferred: true,
					},
					{
						name: 'employees_deferrable',
						columns: ['id', a],
						deferrable: true,
					},
					{
						name: 'employees_include',
						columns: [a, 'id'],
						include: ['note', b],
					},
					{
						name: 'employees_nulls',
						columns: [b, 'id'],
						nullsNotDistinct: true,
					},
					{ name: 'employees_plain', columns: [b, a] },
				]);
				const physicalFor = (target: string) =>
					createPgPhysicalModel({
						mode: 'logical',
						model,
						schema: target,
						...(dbCasing === undefined ? {} : { dbCasing }),
					});
				expect(
					(
						await comparePgDatabaseSchema(
							await createPgsqlAdapterForSchema(source),
							physicalFor(source),
							{
								ignoreUnmanagedExtensions: true,
								requireExpressionCanonicalization: true,
							},
						)
					).changes,
				).toEqual([]);

				const target = await emptySchema();
				const pool = await getTestPool();
				if (casing === 'preserve') {
					const cli = executeCli(join(output, '..'), [
						'generate',
						'ddl',
						'--schema',
						output,
						'--schema-name',
						target,
					]);
					expect(cli.status).toBe(0);
					await pool.query(cli.stdout);
				} else
					for (const statement of schemaStatements(
						generateDDL(physicalFor(target)),
					))
						await pool.query(statement);
				const expected = expectedDefinitions(area, badge);
				const sorted = async (name: string) =>
					(await definitions(name)).sort(
						(x, y) =>
							Number(x.includes('FOREIGN KEY')) -
								Number(y.includes('FOREIGN KEY')) || (x < y ? -1 : 1),
					);
				expect(await sorted(source)).toEqual(expected);
				expect(await sorted(target)).toEqual(expected);
			},
		);

		const employees = (options: string, more = '', moreOptions = '') => `
			import { ref, schema } from '@dbsp/core';
			void ref;
			export default schema({
				employees: {
					id: { type: 'integer', primaryKey: true },
					area: { type: 'integer', nullable: true },
					code: { type: 'integer', nullable: true },
					note: { type: 'text', nullable: true },
				}${more},
			}, { employees: { ${options} }${moreOptions} });
		`;
		const constraint = (extra = '') =>
			`uniqueConstraints: [{ name: 'employees_pair', columns: ['area', 'code']${extra} }]`;

		type Fixture = Awaited<ReturnType<CliFixtures['prepared']>>;
		async function run(
			fixture: Fixture,
			command: 'plan' | 'apply' | 'verify',
			source: string,
			...args: string[]
		) {
			await writeFile(fixture.schemaFile, source);
			const cli = executeCli(
				fixture.directory,
				command === 'verify'
					? [
							'verify',
							'--db',
							fixture.databaseUrl,
							'--schema',
							fixture.schemaFile,
							'--schema-name',
							fixture.schema,
							...args,
						]
					: command === 'plan'
						? [
								'plan',
								fixture.schemaFile,
								'--db',
								fixture.databaseUrl,
								'--schema',
								fixture.schema,
								...args,
							]
						: [
								'apply',
								'--db',
								fixture.databaseUrl,
								'--schema',
								fixture.schema,
								'--schema-file',
								fixture.schemaFile,
								'--yes',
								...args,
							],
			);
			return {
				status: cli.status,
				output: `${cli.stdout}${cli.stderr}`,
				stdout: cli.stdout,
			};
		}
		async function managed(source = employees('')) {
			const fixture = await fixtures.prepared('');
			const created = await run(fixture, 'apply', source);
			expect(created.output).toContain('completed');
			return fixture;
		}

		it('compares every column in verify when the role can select only some of them (#1740)', async () => {
			const fixture = await managed();
			const role = `${fixture.schema}_partial`;
			await fixture.pool.query(`
				CREATE ROLE "${role}" LOGIN PASSWORD 'reader';
				GRANT USAGE ON SCHEMA "${fixture.schema}" TO "${role}";
				GRANT SELECT (id) ON "${fixture.schema}".employees TO "${role}";
				GRANT USAGE ON SCHEMA dbsp_meta TO "${role}";
				GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO "${role}";
			`);
			onTestFinished(async () => {
				await fixture.pool.query(
					`DROP OWNED BY "${role}"; DROP ROLE "${role}"`,
				);
			});
			const url = new URL(fixture.databaseUrl);
			url.username = role;
			url.password = 'reader';
			// The declaration the owner applied: the role cannot select area, code or note.
			const { status, stdout } = await run(
				{ ...fixture, databaseUrl: url.toString() },
				'verify',
				employees(''),
				'--json',
			);
			expect({ status, issues: JSON.parse(stdout).issues }).toEqual({
				status: 0,
				issues: [],
			});
		});

		it('warns in verify about the options of a key, which plan and apply ignore (#2165)', async () => {
			const fixture = await managed();
			const planned = await run(fixture, 'plan', employees(''));
			const key = async () =>
				(
					await fixture.pool.query(
						`SELECT oid, condeferrable FROM pg_constraint WHERE conrelid = '"${fixture.schema}".employees'::regclass AND contype = 'p'`,
					)
				).rows;
			await fixture.pool.query(
				`ALTER TABLE "${fixture.schema}".employees DROP CONSTRAINT pk_employees, ADD CONSTRAINT pk_employees PRIMARY KEY (id) DEFERRABLE`,
			);
			const before = await key();
			expect(before).toMatchObject([{ condeferrable: true }]);
			const verified = await run(fixture, 'verify', employees(''), '--json');
			expect([verified.status, JSON.parse(verified.stdout).issues]).toEqual([
				0,
				[
					{
						severity: 'warning',
						type: 'key_option_mismatch',
						table: 'employees',
						message:
							'The database has DEFERRABLE on the primary key "pk_employees" of "employees", which the schema does not declare',
					},
				],
			]);
			expect(await run(fixture, 'plan', employees(''))).toEqual(planned);
			const applied = await run(fixture, 'apply', employees(''));
			expect([applied.status, applied.output]).toEqual([
				0,
				expect.not.stringContaining('pk_employees'),
			]);
			// Another change is applied, and the key stays the same object.
			const more = await run(fixture, 'apply', employees(constraint()));
			expect([more.status, more.output]).toEqual([
				0,
				expect.stringContaining('completed'),
			]);
			const { rows } = await fixture.pool.query(
				`SELECT 1 FROM pg_constraint WHERE conrelid = '"${fixture.schema}".employees'::regclass AND conname = 'employees_pair'`,
			);
			expect(rows).toHaveLength(1);
			expect(await key()).toEqual(before);
		}, 120_000);

		it('reports a missing and a different constraint as errors of verify', async () => {
			const fixture = await managed();
			const issues = async (source: string) => {
				const { status, stdout } = await run(
					fixture,
					'verify',
					source,
					'--json',
				);
				return {
					status,
					issues: (
						JSON.parse(stdout) as {
							issues: { type: string; severity: string; message: string }[];
						}
					).issues.map(({ type, severity, message }) => ({
						type,
						severity,
						message,
					})),
				};
			};
			expect(await issues(employees(constraint()))).toEqual({
				status: 1,
				issues: [
					{
						type: 'missing_unique_constraint',
						severity: 'error',
						message:
							'Add UNIQUE constraint "employees_pair": UNIQUE ("area", "code")',
					},
				],
			});
			const name = 'line\nfeed';
			const printed = async (source: string) => {
				const { status, stdout } = await run(fixture, 'verify', source);
				return {
					status,
					lines: stdout.split('\n').map((line) => line.trim()),
				};
			};
			const missing = await printed(
				employees(
					`uniqueConstraints: [{ name: ${JSON.stringify(name)}, columns: ['area', 'code'] }]`,
				),
			);
			expect(missing.status).toBe(1);
			expect(missing.lines).toContain(
				'Add UNIQUE constraint "line\\nfeed": UNIQUE ("area", "code")',
			);
			await fixture.pool.query(
				`ALTER TABLE "${fixture.schema}".employees ADD CONSTRAINT "${name}" UNIQUE (code, area)`,
			);
			const declared = employees(
				`uniqueConstraints: [{ name: ${JSON.stringify(name)}, columns: ['area', 'code'] }]`,
			);
			expect(await issues(declared)).toEqual({
				status: 1,
				issues: [
					{
						type: 'unique_constraint_mismatch',
						severity: 'error',
						message: `UNIQUE constraint "${name}" on "employees" is declared as UNIQUE ("area", "code"); the database has that name on UNIQUE ("code", "area")`,
					},
				],
			});
			const undeclared = await printed(employees(''));
			expect(undeclared.status).toBe(0);
			expect(undeclared.lines).toContain(
				'Drop UNIQUE constraint "line\\nfeed": UNIQUE ("code", "area")',
			);
			const text = await printed(declared);
			expect(text.status).toBe(1);
			expect(text.lines).toContain(
				'UNIQUE constraint "line\\nfeed" on "employees" is declared as UNIQUE ("area", "code"); the database has that name on UNIQUE ("code", "area")',
			);
		}, 120_000);

		async function ledgerState(
			fixture: Fixture,
			kind: 'table' | 'constraint',
			name: string,
		) {
			const database = (
				await fixture.pool.query<{ name: string }>(
					'SELECT current_database() AS name',
				)
			).rows[0]!.name;
			const base = {
				scope: 'schema' as const,
				engine: 'postgresql',
				database,
				schema: fixture.schema,
			};
			const projection = projectLedgerChain(
				await readPgLedgerAddressChain(
					fixture.pool,
					{ scope: 'schema', schema: fixture.schema },
					{
						...base,
						kind,
						name,
						...(kind === 'constraint'
							? {
									parent: {
										...base,
										kind: 'table' as const,
										name: 'employees',
									},
								}
							: {}),
					},
				),
			);
			return projection.kind === 'projected-ledger-chain'
				? projection.stableState
				: projection.kind;
		}
		const isManaged = async (...address: Parameters<typeof ledgerState>) =>
			(await ledgerState(...address)) === 'managed';

		it('adds a missing constraint and the foreign key that needs it with apply', async () => {
			const fixture = await managed();
			const source = employees(
				constraint(", include: ['note'], nullsNotDistinct: true"),
				", badges: { id: { type: 'integer', primaryKey: true }, area: 'integer', code: 'integer' }",
				", badges: { foreignKeys: [ref('employees', { columns: ['area', 'code'], references: ['area', 'code'] })] }",
			);
			const applied = await run(fixture, 'apply', source, '--format', 'json');
			expect(JSON.parse(applied.stdout)).toMatchObject({
				outcome: 'completed',
			});
			expect(applied.status).toBe(0);
			expect(await definitions(fixture.schema)).toEqual([
				'employees_pair | UNIQUE NULLS NOT DISTINCT (area, code) INCLUDE (note)',
				'fk_badges_area_code | FOREIGN KEY (area, code) REFERENCES employees(area, code)',
			]);
			expect(await isManaged(fixture, 'constraint', 'employees_pair')).toBe(
				true,
			);
			const again = await run(fixture, 'apply', source, '--format', 'json');
			expect(JSON.parse(again.stdout)).toMatchObject({
				outcome: 'not-executable',
				plan: { proveKind: 'no-drift' },
			});

			// The run also asks for a column, which it must not add.
			const refused = await run(
				fixture,
				'apply',
				source
					.replace(", include: ['note'], nullsNotDistinct: true", '')
					.replace(
						"note: { type: 'text', nullable: true },",
						"note: { type: 'text', nullable: true }, extra: { type: 'text', nullable: true },",
					),
			);
			expect(refused.status).not.toBe(0);
			expect(refused.output).toContain(
				'generator planning refuses UNIQUE constraint "employees_pair" on "employees" is declared as UNIQUE ("area", "code"); the database has that name on UNIQUE NULLS NOT DISTINCT ("area", "code") INCLUDE ("note")',
			);
			expect((await definitions(fixture.schema))[0]).toBe(
				'employees_pair | UNIQUE NULLS NOT DISTINCT (area, code) INCLUDE (note)',
			);
			const columns = await fixture.pool.query<{ name: string }>(
				`SELECT column_name AS name FROM information_schema.columns
				  WHERE table_schema = $1 AND table_name = 'employees' ORDER BY ordinal_position`,
				[fixture.schema],
			);
			expect(columns.rows.map(({ name }) => name)).toEqual([
				'id',
				'area',
				'code',
				'note',
			]);
		}, 120_000);

		it('removes a constraint the schema does not declare with apply (#1784)', async () => {
			const fixture = await managed(
				employees(constraint(', deferrable: true, initiallyDeferred: true')),
			);
			const live = [
				'employees_pair | UNIQUE (area, code) DEFERRABLE INITIALLY DEFERRED',
			];
			expect(await definitions(fixture.schema)).toEqual(live);
			const undeclared = employees('');
			const verified = await run(fixture, 'verify', undeclared, '--json');
			expect(verified.status).toBe(0);
			expect(JSON.parse(verified.stdout).issues).toEqual([
				expect.objectContaining({
					type: 'missing_unique_in_schema',
					severity: 'info',
					table: 'employees',
					message:
						'Drop UNIQUE constraint "employees_pair": UNIQUE ("area", "code") DEFERRABLE INITIALLY DEFERRED',
				}),
			]);
			const refused = await run(
				fixture,
				'apply',
				undeclared,
				'--format',
				'json',
			);
			const refusal = JSON.parse(refused.stdout);
			expect(refusal).toMatchObject({
				outcome: 'destructive-authority-refused',
			});
			expect(await definitions(fixture.schema)).toEqual(live);
			const applied = await run(
				fixture,
				'apply',
				undeclared,
				'--accept',
				`destructive-plan-accepted:${refusal.planDigest}`,
				'--format',
				'json',
			);
			expect(JSON.parse(applied.stdout)).toMatchObject({
				outcome: 'completed',
			});
			expect(applied.status).toBe(0);
			expect(await definitions(fixture.schema)).toEqual([]);
			expect(await ledgerState(fixture, 'constraint', 'employees_pair')).toBe(
				'absent',
			);
			const again = await run(fixture, 'apply', undeclared, '--format', 'json');
			expect(JSON.parse(again.stdout)).toMatchObject({
				outcome: 'not-executable',
				plan: { proveKind: 'no-drift' },
			});

			// A constraint that is not deferrable has no trigger. It stays while it
			// is the replica identity of the table.
			await run(fixture, 'apply', employees(constraint()));
			const accept = async () => {
				const presented = await run(
					fixture,
					'apply',
					undeclared,
					'--format',
					'json',
				);
				const result = await run(
					fixture,
					'apply',
					undeclared,
					'--accept',
					`destructive-plan-accepted:${JSON.parse(presented.stdout).planDigest}`,
					'--format',
					'json',
				);
				return result.stdout;
			};
			await fixture.pool.query(
				`ALTER TABLE "${fixture.schema}".employees ALTER area SET NOT NULL, ALTER code SET NOT NULL;
				 ALTER TABLE "${fixture.schema}".employees REPLICA IDENTITY USING INDEX employees_pair`,
			);
			const identity = await accept();
			expect(identity).toContain('is the replica identity of');
			expect(await ledgerState(fixture, 'constraint', 'employees_pair')).toBe(
				'managed',
			);
			expect(await definitions(fixture.schema)).toEqual([
				'employees_pair | UNIQUE (area, code)',
			]);
			await fixture.pool.query(
				`ALTER TABLE "${fixture.schema}".employees REPLICA IDENTITY DEFAULT;
				 ALTER TABLE "${fixture.schema}".employees ALTER area DROP NOT NULL, ALTER code DROP NOT NULL`,
			);
			expect(JSON.parse(await accept())).toMatchObject({
				outcome: 'completed',
			});
			expect(await definitions(fixture.schema)).toEqual([]);

			// Added by hand, the constraint is not one that dbsp manages.
			await fixture.pool.query(
				`ALTER TABLE "${fixture.schema}".employees ADD CONSTRAINT employees_hand UNIQUE (code, area)`,
			);
			const planned = await run(
				fixture,
				'apply',
				undeclared,
				'--format',
				'json',
			);
			const unmanaged = await run(
				fixture,
				'apply',
				undeclared,
				'--accept',
				`destructive-plan-accepted:${JSON.parse(planned.stdout).planDigest}`,
				'--format',
				'json',
			);
			expect(JSON.parse(unmanaged.stdout)).toMatchObject({
				outcome: 'destructive-authority-refused',
				apply: {
					result: {
						refusal: { withheldAuthority: 'destructive ownership authority' },
					},
					refusal: {
						address: { kind: 'constraint', name: 'employees_hand' },
						refusal: {
							state: 'unknown',
							withheldAuthority: 'destructive ownership authority',
						},
					},
				},
			});
			expect(await definitions(fixture.schema)).toEqual([
				'employees_hand | UNIQUE (code, area)',
			]);
		}, 120_000);

		it('adds a missing constraint that is the only change with apply', async () => {
			const fixture = await managed();
			const source = employees(
				constraint(", include: ['note'], nullsNotDistinct: true"),
			);
			const applied = await run(fixture, 'apply', source, '--format', 'json');
			expect(JSON.parse(applied.stdout)).toMatchObject({
				outcome: 'completed',
			});
			expect(await definitions(fixture.schema)).toEqual([
				'employees_pair | UNIQUE NULLS NOT DISTINCT (area, code) INCLUDE (note)',
			]);
			expect(await isManaged(fixture, 'constraint', 'employees_pair')).toBe(
				true,
			);
			const again = await run(fixture, 'apply', source, '--format', 'json');
			expect(JSON.parse(again.stdout)).toMatchObject({
				outcome: 'not-executable',
				plan: { proveKind: 'no-drift' },
			});
		}, 120_000);

		it('refuses with apply a name that a managed CHECK has in the database', async () => {
			const snakeCase = "\nexport const dbCasing = 'snake_case';";
			const check =
				"checkConstraints: [{ name: 'PairKey', expression: 'area > 0' }]";
			const fixture = await managed(`${employees(check)}${snakeCase}`);
			const refused = await run(
				fixture,
				'apply',
				`${employees(`${check}, uniqueConstraints: [{ name: 'pair_key', columns: ['area', 'code'] }]`)}${snakeCase}`,
			);
			expect(refused.status).not.toBe(0);
			expect(refused.output).toContain(
				'"pair_key" is claimed by CHECK employees.PairKey and UNIQUE constraint employees.pair_key',
			);
			expect(await definitions(fixture.schema)).toEqual([]);
		}, 120_000);

		it.each([
			{
				named: 'the UNIQUE constraint of a column',
				table: 'UNIQUE (area, code), UNIQUE (area_code)',
			},
			{
				named: 'the primary key',
				table: 'CONSTRAINT pk_employees UNIQUE (area, code)',
			},
		])(
			'exports, verifies and applies a constraint that has the name computed for $named (#1881)',
			async ({ table }) => {
				const fixture = await fixtures.prepared('');
				await fixture.pool.query(
					`CREATE TABLE "${fixture.schema}".employees (id integer PRIMARY KEY, area integer, code integer, area_code integer, ${table})`,
				);
				const before = await definitions(fixture.schema);
				const exported = executeCli(fixture.directory, [
					'introspect',
					'--db',
					fixture.databaseUrl,
					'--schema-name',
					fixture.schema,
					'--out',
					fixture.schemaFile,
				]);
				expect(exported.status).toBe(0);
				expect(exported.stdout).not.toContain('left out');
				const source = await readFile(fixture.schemaFile, 'utf8');
				const verified = await run(fixture, 'verify', source);
				expect(verified.output).toContain('Schema matches database');
				expect(verified.status).toBe(0);
				const applied = await run(fixture, 'apply', source, '--format', 'json');
				expect(JSON.parse(applied.stdout)).toMatchObject({
					outcome: 'not-executable',
					plan: { proveKind: 'no-drift' },
				});
				expect((await run(fixture, 'apply', source)).output).toContain(
					'Database already matches the target',
				);
				// Written by hand, the schema does not name the primary key.
				const names = before.map((line) => line.split(' | ')[0]);
				const byHand = await run(
					fixture,
					'verify',
					employees(
						`uniqueConstraints: [{ name: '${names[0]}', columns: ['area', 'code'] }]`,
					).replace(
						"note: { type: 'text', nullable: true }",
						`area_code: { type: 'integer', nullable: true${names.length > 1 ? ', unique: true' : ''} }`,
					),
				);
				expect(byHand.output).toContain('Schema matches database');
				expect(byHand.status).toBe(0);
				expect(await definitions(fixture.schema)).toEqual(before);
			},
			120_000,
		);

		const named = `uniqueConstraints: [{ name: 'employees_area_code_key', columns: ['area', 'code'] }]`;
		const uniqueColumn = (options: string) =>
			employees(options).replace(
				'note: {',
				"area_code: { type: 'integer', nullable: true, unique: true }, note: {",
			);

		it('refuses a constraint whose name the constraint of a column has, at every run (#1881)', async () => {
			const fixture = await managed(uniqueColumn(''));
			const before = ['employees_area_code_key | UNIQUE (area_code)'];
			expect(await definitions(fixture.schema)).toEqual(before);
			for (let attempt = 0; attempt < 2; attempt++) {
				const refused = await run(
					fixture,
					'apply',
					uniqueColumn(named),
					'--format',
					'json',
				);
				expect(refused.status).not.toBe(0);
				expect(refused.output).toContain('execution-failed');
				expect(refused.output).toContain(
					'refuses occupied live address employees_area_code_key',
				);
				expect(await definitions(fixture.schema)).toEqual(before);
			}
		}, 120_000);

		it('adds a unique column beside a constraint that has its computed name (#1881)', async () => {
			const fixture = await managed(employees(named));
			const applied = await run(
				fixture,
				'apply',
				uniqueColumn(named),
				'--format',
				'json',
			);
			expect(JSON.parse(applied.stdout)).toMatchObject({
				outcome: 'completed',
			});
			expect(await definitions(fixture.schema)).toEqual([
				'employees_area_code_key | UNIQUE (area, code)',
				'employees_area_code_key1 | UNIQUE (area_code)',
			]);
			const again = await run(
				fixture,
				'apply',
				uniqueColumn(named),
				'--format',
				'json',
			);
			expect(JSON.parse(again.stdout)).toMatchObject({
				outcome: 'not-executable',
				plan: { proveKind: 'no-drift' },
			});
			const migrate = async (source: string) => {
				await writeFile(fixture.schemaFile, source);
				return executeCli(fixture.directory, [
					'migrate',
					fixture.schemaFile,
					'--db',
					fixture.databaseUrl,
					'--schema',
					fixture.schema,
				]);
			};
			const same = await migrate(uniqueColumn(named));
			expect(`${same.stdout}${same.stderr}`).toContain('no-drift');
			expect(same.status).toBe(0);
			const badges = await migrate(
				uniqueColumn(
					`${named}, indexes: [{ name: 'pk_badges', columns: ['area'] }]`,
				).replace(
					'}, { employees:',
					"badges: { id: { type: 'integer', primaryKey: true } } }, { employees:",
				),
			);
			expect(badges.status).not.toBe(0);
			expect(`${badges.stdout}${badges.stderr}`).toContain(
				'"pk_badges" is claimed by',
			);
			expect(
				(
					await fixture.pool.query('SELECT to_regclass($1) AS name', [
						`"${fixture.schema}".badges`,
					])
				).rows,
			).toEqual([{ name: null }]);
			await fixture.pool.query(
				`CREATE TABLE "${fixture.schema}".staff (id integer PRIMARY KEY, area integer, code integer, area_code integer, UNIQUE (area, code), UNIQUE (area_code))`,
			);
			const adopted = await migrate(
				uniqueColumn(
					`${named} }, staff: { adopt: true, uniqueConstraints: [{ name: 'staff_area_code_key', columns: ['area', 'code'] }]`,
				).replace(
					'}, { employees:',
					"staff: { id: { type: 'integer', primaryKey: true }, area: { type: 'integer', nullable: true }, code: { type: 'integer', nullable: true }, area_code: { type: 'integer', nullable: true, unique: true } } }, { employees:",
				),
			);
			expect(`${adopted.stdout}${adopted.stderr}`).toContain('adopt_table');
			expect(adopted.status).toBe(0);
			expect(await isManaged(fixture, 'table', 'staff')).toBe(true);
		}, 120_000);

		it('does not refuse a replacement for the names of another table (#1881)', async () => {
			const legacy = ", legacy: { id: { type: 'integer', primaryKey: true } }";
			const fixture = await managed(employees('', legacy));
			await fixture.pool.query(
				`ALTER TABLE "${fixture.schema}".employees RENAME CONSTRAINT pk_employees TO employees_pkey`,
			);
			const indexed = "indexes: [{ name: 'pk_employees', columns: ['area'] }]";
			await run(fixture, 'apply', employees(indexed, legacy));
			expect(
				(
					await fixture.pool.query(
						'SELECT tablename FROM pg_indexes WHERE schemaname = $1 AND indexname = $2',
						[fixture.schema, 'pk_employees'],
					)
				).rows,
			).toEqual([{ tablename: 'employees' }]);
			const oid = async (table: string) =>
				(
					await fixture.pool.query<{ oid: string }>(
						`SELECT '"${fixture.schema}".${table}'::regclass::oid AS oid`,
					)
				).rows[0]!.oid;
			const legacyBefore = await oid('legacy');
			const replace = (...accepted: string[]) =>
				run(
					fixture,
					'apply',
					employees(indexed, legacy, ', legacy: { replace: true }'),
					'--replace',
					'table:legacy',
					'--format',
					'json',
					...accepted,
				);
			const { planDigest } = JSON.parse((await replace()).stdout);
			expect(await oid('legacy')).toBe(legacyBefore);
			const replaced = await replace(
				'--accept',
				`destructive-plan-accepted:${planDigest}`,
			);
			expect({
				status: replaced.status,
				outcome: JSON.parse(replaced.stdout).outcome,
			}).toEqual({ status: 0, outcome: 'completed' });
			expect(await oid('legacy')).not.toBe(legacyBefore);
			await fixture.pool.query(
				`INSERT INTO "${fixture.schema}".employees (id) VALUES (1)`,
			);
			const employeesBefore = await oid('employees');
			// The replaced table is created again, so its own key needs a free name.
			const refused = await run(
				fixture,
				'apply',
				employees(
					'replace: true',
					legacy,
					", legacy: { indexes: [{ name: 'pk_employees', columns: ['id'] }] }",
				),
				'--replace',
				'table:employees',
			);
			expect(refused.status).not.toBe(0);
			expect(refused.output).toContain('"pk_employees" is claimed by');
			expect(await oid('employees')).toBe(employeesBefore);
			expect(
				(
					await fixture.pool.query(
						`SELECT id FROM "${fixture.schema}".employees`,
					)
				).rows,
			).toEqual([{ id: 1 }]);
		}, 120_000);

		it('leaves the constraint absent and unmanaged when duplicate rows refuse it, then adds it once repaired', async () => {
			const fixture = await managed();
			const source = employees(
				constraint(),
				", badges: { id: { type: 'integer', primaryKey: true }, area: 'integer', code: 'integer' }",
				", badges: { foreignKeys: [ref('employees', { columns: ['area', 'code'], references: ['area', 'code'] })] }",
			);
			await fixture.pool.query(
				`INSERT INTO "${fixture.schema}".employees VALUES (1, 1, 1), (2, 1, 1)`,
			);
			const refused = await run(fixture, 'apply', source, '--format', 'json');
			expect(refused.status).not.toBe(0);
			expect(JSON.parse(refused.stdout).outcome).not.toBe('completed');
			expect(await definitions(fixture.schema)).toEqual([]);
			expect(await isManaged(fixture, 'constraint', 'employees_pair')).toBe(
				false,
			);
			await fixture.pool.query(
				`DELETE FROM "${fixture.schema}".employees WHERE id = 2`,
			);
			const retried = await run(fixture, 'apply', source, '--format', 'json');
			expect(retried.status).toBe(0);
			expect(await definitions(fixture.schema)).toEqual([
				'employees_pair | UNIQUE (area, code)',
				'fk_badges_area_code | FOREIGN KEY (area, code) REFERENCES employees(area, code)',
			]);
			expect(await isManaged(fixture, 'constraint', 'employees_pair')).toBe(
				true,
			);
		}, 120_000);

		it('refuses the lifecycle directives that would lose or miss the constraint', async () => {
			const fixture = await managed();
			await fixture.pool.query(
				`CREATE TABLE "${fixture.schema}".legacy (id integer NOT NULL, CONSTRAINT pk_legacy PRIMARY KEY (id))`,
			);
			const legacy = [
				", legacy: { id: { type: 'integer', primaryKey: true } }",
				', legacy: { adopt: true }',
			] as const;
			const refusals = [
				{
					source: employees(constraint(), ...legacy),
					message:
						'Cannot combine pending explicit adoption with Add UNIQUE constraint',
				},
				{
					source: employees(`replace: true, ${constraint()}`, legacy[0]),
					message:
						'it would lose add_unique_constraint employees_pair; remove replace: true',
				},
				{
					source: employees(`adopt: true, ${constraint()}`, legacy[0]),
					message: 'adoption-refused',
				},
			];
			for (const { source, message } of refusals) {
				const refused = await run(fixture, 'apply', source);
				expect(refused.status).not.toBe(0);
				expect(refused.output).toContain(message);
				if (message === 'adoption-refused')
					expect(refused.output).not.toContain('employees_pair');
				expect(await definitions(fixture.schema)).toEqual([]);
			}
			expect(await isManaged(fixture, 'table', 'legacy')).toBe(false);
		}, 120_000);

		it('refuses to adopt a table that lacks its declared constraint', async () => {
			const fixture = await fixtures.prepared('');
			await fixture.pool.query(
				`CREATE TABLE "${fixture.schema}".employees (id integer NOT NULL, area integer, code integer, note text, CONSTRAINT pk_employees PRIMARY KEY (id))`,
			);
			const refused = await run(
				fixture,
				'apply',
				employees(`adopt: true, ${constraint()}`),
			);
			expect(refused.status).not.toBe(0);
			expect(await definitions(fixture.schema)).toEqual([]);
			expect(await isManaged(fixture, 'table', 'employees')).toBe(false);
			// The same declaration without the constraint is adopted.
			const adopted = await run(fixture, 'apply', employees('adopt: true'));
			expect(adopted.output).toContain('completed');
			expect(await isManaged(fixture, 'table', 'employees')).toBe(true);
		}, 120_000);

		describe('dbsp plan', () => {
			type PlanDocument = {
				steps: { operation: { operationKind: string; payload: unknown } }[];
				declarations: {
					declarations: {
						address: { kind: string; name: string; parent?: unknown };
						fragment: unknown;
					}[];
				};
			};
			/** What a plan does and what it declares, whatever schema it is for. */
			const contentsOf = (plan: PlanDocument | undefined, schemaName: string) =>
				JSON.parse(
					JSON.stringify({
						operations: plan?.steps.map(
							({ operation: { operationKind, payload } }) => ({
								operationKind,
								payload,
							}),
						),
						declarations: plan?.declarations.declarations.map(
							({ address, fragment }) => ({ address, fragment }),
						),
					}).replaceAll(schemaName, 'S'),
				) as {
					operations: unknown[];
					declarations: {
						address: { kind: string; name: string };
						fragment: unknown;
					}[];
				};
			/** The declared constraints that a blocked answer names. */
			const NAMED = [
				{
					engine: 'postgresql',
					database: 'model',
					kind: 'unique-constraint',
					name: 'employees_pair',
					qualifiedBy: ['employees'],
				},
			];
			const namedIn = (reasons: { changes: { kind: string }[] }[]) =>
				reasons.flatMap(({ changes }) =>
					changes.filter(({ kind }) => kind === 'unique-constraint'),
				);

			const storedIn = new Set<string>();
			afterEach(async () => {
				const pool = await getTestPool();
				for (const name of storedIn) {
					const { rows } = await pool.query<{ run_id: string }>(
						`DELETE FROM dbsp_meta.dbsp_transition_run_plan WHERE plan::text LIKE '%' || $1 || '%' RETURNING run_id`,
						[name],
					);
					await pool.query(
						'DELETE FROM dbsp_meta.dbsp_transition_run WHERE run_id = ANY ($1)',
						[rows.map((row) => row.run_id)],
					);
				}
				storedIn.clear();
			});

			/** The live table as the declaration, with one enum value to add: a plan that can be stored. */
			async function planFixture(...constraints: string[]) {
				const fixture = await fixtures.prepared('');
				storedIn.add(fixture.schema);
				await fixture.pool.query(
					`CREATE TYPE "${fixture.schema}".mood AS ENUM ('happy');
					 CREATE TABLE "${fixture.schema}".employees (id integer PRIMARY KEY, area integer, code integer${constraints.map((clause) => `, ${clause.replaceAll('$S', `"${fixture.schema}"`)}`).join('')})`,
				);
				const adapter = await createPgsqlAdapterForSchema(fixture.schema);
				const live = await adapter.introspect({ schema: fixture.schema });
				const table = live.getTable('employees')!;
				const plan = async (
					uniqueConstraints?: readonly object[],
					tables: readonly object[] = [table],
				) => {
					const declared = tables.map((item) => [
						'employees',
						{ ...item, ...(uniqueConstraints ? { uniqueConstraints } : {}) },
					]);
					const { status, stdout } = await run(
						fixture,
						'plan',
						`import { schema } from '@dbsp/core';
						 const desired = schema({});
						 const enums = new Map([['mood', { name: 'mood', schema: ${JSON.stringify(fixture.schema)}, values: ['happy', 'calm'] }]]);
						 const tables = new Map(${JSON.stringify(declared)});
						 export default { ...desired, model: Object.assign(Object.create(desired.model), { enums, tables, relations: new Map(${JSON.stringify([...live.relations])}), getTable: (name) => tables.get(name) }) };`,
						'--format',
						'json',
					);
					const document = JSON.parse(stdout);
					return {
						status,
						text: stdout,
						compareKind: document.compareKind,
						persisted: document.persisted,
						runId: document.runId,
						decision: document.assessment.decision,
						reasons: document.assessment.reasons,
						sql: document.sql?.replaceAll(fixture.schema, 'S'),
						...contentsOf(document.plan, fixture.schema),
					};
				};
				/** The stored plan of a run, as the answer of the command gives it. */
				const stored = async (runId: string) =>
					contentsOf(
						(
							await fixture.pool.query<{ plan: PlanDocument }>(
								'SELECT plan FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1',
								[runId],
							)
						).rows[0]?.plan,
						fixture.schema,
					);
				const storedRuns = async () =>
					Number(
						(
							await fixture.pool.query<{ count: string }>(
								`SELECT count(*) FROM dbsp_meta.dbsp_transition_run_plan WHERE plan::text LIKE '%' || $1 || '%'`,
								[fixture.schema],
							)
						).rows[0]!.count,
					);
				return { fixture, table, plan, stored, storedRuns };
			}
			const pair = { name: 'employees_pair', columns: ['area', 'code'] };
			const PAIR = 'CONSTRAINT employees_pair UNIQUE (area, code)';
			const comparable = ({
				status,
				persisted,
				decision,
				operations,
				sql,
			}: Awaited<
				ReturnType<Awaited<ReturnType<typeof planFixture>>['plan']>
			>) => ({ status, persisted, decision, operations, sql });

			it.each([
				{ title: 'missing', live: [] },
				{
					title: 'different',
					live: ['CONSTRAINT employees_pair UNIQUE (code, area)'],
				},
				{
					title: 'there under another name',
					live: ['CONSTRAINT employees_other UNIQUE (area, code)'],
					named: ['employees_pair', 'employees_other'],
				},
				{
					title: 'different by its INCLUDE members',
					live: ['CONSTRAINT employees_pair UNIQUE (area, code) INCLUDE (id)'],
				},
				{
					title: 'different by its INCLUDE order',
					live: [
						'more integer, CONSTRAINT employees_pair UNIQUE (area, code) INCLUDE (id, more)',
					],
					declared: { include: ['more', 'id'] },
				},
				{
					title: 'different by NULLS NOT DISTINCT',
					live: [
						'CONSTRAINT employees_pair UNIQUE NULLS NOT DISTINCT (area, code)',
					],
				},
				{
					title: 'different by DEFERRABLE',
					live: ['CONSTRAINT employees_pair UNIQUE (area, code) DEFERRABLE'],
				},
				{
					title: 'different by INITIALLY DEFERRED',
					live: [
						'CONSTRAINT employees_pair UNIQUE (area, code) DEFERRABLE INITIALLY DEFERRED',
					],
					declared: { deferrable: true },
				},
			] as {
				title: string;
				live: string[];
				declared?: object;
				named?: string[];
			}[])(
				'stores no plan and names the constraint when the only difference is that it is $title',
				async ({ live, declared, named = ['employees_pair'] }) => {
					const { fixture, plan, storedRuns } = await planFixture(...live);
					await fixture.pool.query(
						`ALTER TYPE "${fixture.schema}".mood ADD VALUE 'calm'`,
					);
					if (live.length === 0)
						expect(await plan()).toMatchObject({
							compareKind: 'no-drift',
							persisted: false,
						});
					const answer = await plan([{ ...pair, ...declared }]);
					expect(answer).toMatchObject({
						status: 1,
						persisted: false,
						decision: 'blocked',
					});
					expect(namedIn(answer.reasons)).toEqual(
						named.map((name) => ({ ...NAMED[0], name })),
					);
					expect(await storedRuns()).toBe(0);
				},
				120_000,
			);

			it('plans the same with a satisfied constraint', async () => {
				const bare = await planFixture();
				const reference = await bare.plan();
				expect(reference).toMatchObject({
					status: 0,
					persisted: true,
					decision: 'applicable',
				});
				expect(reference.operations).toHaveLength(1);
				expect(await bare.storedRuns()).toBe(1);

				const live = await planFixture(PAIR);
				const satisfied = await live.plan([pair]);
				expect(comparable(satisfied)).toEqual(comparable(reference));
				const isPair = ({ address }: { address: { name: string } }) =>
					address.name === 'employees_pair';
				const primaryKey = reference.declarations.find(
					({ address }) => address.name === 'employees_pkey',
				);
				expect(satisfied.declarations.filter(isPair)).toEqual([
					{
						address: { ...primaryKey?.address, name: 'employees_pair' },
						fragment: { kind: 'unique', ...pair },
					},
				]);
				expect(satisfied.declarations.filter((item) => !isPair(item))).toEqual(
					reference.declarations,
				);
				expect(await live.stored(satisfied.runId)).toEqual({
					operations: reference.operations,
					declarations: satisfied.declarations,
				});
			}, 120_000);

			it('plans with a satisfied constraint and a satisfied foreign key on its columns', async () => {
				const key = (name: string) =>
					`CONSTRAINT ${name} FOREIGN KEY (area, code) REFERENCES $S.employees (area, code)`;
				const { table, plan } = await planFixture(
					PAIR,
					key('fk_employees_area_code'),
				);
				expect(table.foreignKeys).toHaveLength(1);
				const answer = await plan([pair]);
				expect(answer).toMatchObject({
					status: 0,
					persisted: true,
					decision: 'applicable',
				});
				expect(answer.operations).toHaveLength(1);
				expect(answer.declarations.map(({ address }) => address.name)).toEqual(
					expect.arrayContaining(['employees_pair', 'fk_employees_area_code']),
				);
				// The foreign key is compared too: another action blocks the plan, another name does not.
				const renamed = await planFixture(PAIR, key('employees_lead'));
				expect(await renamed.plan([pair])).toMatchObject({
					decision: 'applicable',
				});
				const changed = await planFixture(
					PAIR,
					`${key('fk_employees_area_code')} ON DELETE CASCADE`,
				);
				expect(await changed.plan([pair], [table])).toMatchObject({
					decision: 'blocked',
				});
			}, 120_000);

			it.each([
				{ title: 'missing', live: [], tableExists: true, declared: [pair] },
				{
					title: 'different',
					live: ['CONSTRAINT employees_pair UNIQUE (code, area)'],
					tableExists: true,
					declared: [pair],
				},
				{
					title: 'declared on an absent table',
					live: [],
					tableExists: false,
					declared: [pair],
				},
				{
					title: 'not declared',
					live: [PAIR],
					tableExists: true,
					declared: undefined,
				},
			])(
				'stores no plan and names a constraint that is $title',
				async ({ live, tableExists, declared }) => {
					const { fixture, plan, storedRuns } = await planFixture(...live);
					if (!tableExists)
						await fixture.pool.query(
							`DROP TABLE "${fixture.schema}".employees`,
						);
					const answer = await plan(declared);
					expect(answer).toMatchObject({
						status: 1,
						persisted: false,
						runId: null,
						decision: 'blocked',
					});
					expect(namedIn(answer.reasons)).toEqual(NAMED);
					expect(await storedRuns()).toBe(0);
				},
				120_000,
			);
		});
	});

	describe('types, enums, CHECK constraints and sequences of the source (#1932)', () => {
		type Casing = 'preserve' | 'snake_case';

		async function database(sql: string) {
			const source = await emptySchema();
			await (await getTestPool()).query(sql.replaceAll('$S', `"${source}"`));
			return source;
		}

		async function declared(source: string, casing: Casing = 'preserve') {
			const url = process.env.DATABASE_URL;
			if (!url) throw new Error('DATABASE_URL is required');
			const pool = new Pool({ connectionString: url });
			onTestFinished(() => pool.end());
			const adapter = createPgAdapter(pool, {
				schemaName: source,
				dbCasing: casing,
			});
			const read = await getSchemaFromDb(adapter, { schema: source });
			const print = vi.spyOn(console, 'log').mockImplementation(() => {});
			onTestFinished(() => print.mockRestore());
			const { model, output } = await exportCatalog(source, casing);
			const printed = print.mock.calls
				.flat()
				.map(String)
				.filter((line) => line.startsWith('   ⚠️  '))
				.map((line) => line.slice('   ⚠️  '.length));
			print.mockRestore();
			// The command prints these warnings too; the one on casing names its option.
			const others = (texts: readonly string[] = []) =>
				texts.filter((text) => !text.startsWith('dbCasing ')).sort();
			expect(others(printed)).toEqual(
				others(read.warnings).map(escapeDiagnosticText),
			);
			return {
				adapter,
				read,
				file: model,
				output,
				declaration: schema(
					read.definition,
					read.constraints,
					undefined,
					read.extras,
				).model,
			};
		}

		const physical = (model: ModelIR, source: string, casing: Casing) =>
			createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: source,
				dbCasing: casing,
				fkAutoIndex: false,
			});

		async function changes(
			model: ModelIR,
			source: string,
			casing: Casing = 'preserve',
		) {
			const diff = await comparePgDatabaseSchema(
				createPgAdapter(await getTestPool(), {
					schemaName: source,
					dbCasing: casing,
				}),
				physical(model, source, casing),
				{ ignoreUnmanagedExtensions: true },
			);
			return diff.changes.map(({ details }) => details);
		}

		/** Replace the source with its copy, so that nothing can use the source. */
		async function copy(
			model: ModelIR,
			source: string,
			casing: Casing = 'preserve',
			before = '',
		) {
			const statements = schemaStatements(
				generateDDL(physical(model, source, casing)),
			);
			const pool = await getTestPool();
			await pool.query(
				`DROP SCHEMA "${source}" CASCADE; CREATE SCHEMA "${source}"; ${before.replaceAll('$S', `"${source}"`)}`,
			);
			for (const statement of statements) await pool.query(statement);
			return pool;
		}

		async function columnsOf(source: string) {
			const { rows } = await (await getTestPool()).query(
				`SELECT c.relname || '.' || a.attname AS name,
				        format_type(a.atttypid, a.atttypmod) AS type,
				        t.typname::text AS typname, n.nspname::text AS type_schema,
				        a.atttypmod AS modifier,
				        pg_get_expr(d.adbin, d.adrelid) AS value
				   FROM pg_attribute a
				   JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
				   JOIN pg_type t ON t.oid = a.atttypid
				   JOIN pg_namespace n ON n.oid = t.typnamespace
				   LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
				  WHERE c.relnamespace = $1::regnamespace AND a.attnum > 0
				  ORDER BY c.relname, a.attnum`,
				[`"${source}"`],
			);
			return rows;
		}

		const BUILT_IN_TYPES = [
			'smallint',
			'integer',
			'bigint',
			'numeric',
			'numeric(10,2)',
			'real',
			'double precision',
			'boolean',
			'text',
			'varchar',
			'varchar(10)',
			'char(3)',
			'"char"',
			'name',
			'date',
			'time',
			'time(3)',
			'timetz',
			'timestamp',
			'timestamp(3)',
			'timestamptz',
			'timestamptz(3)',
			'interval',
			'interval(3)',
			'interval day to second',
			'uuid',
			'json',
			'jsonb',
			'xml',
			'bytea',
			'inet',
			'cidr',
			'macaddr',
			'money',
			'bit(3)',
			'varbit(8)',
			'point',
			'polygon',
			'tsvector',
			'tsquery',
			'oid',
			'regclass',
			'int4range',
			'int8range',
			'numrange',
			'daterange',
			'tsrange',
			'tstzrange',
			'int4multirange',
			'integer[]',
			'text[]',
			'numeric(6,2)[]',
			'varchar(5)[]',
			'jsonb[]',
			'timestamptz[]',
		];

		it.each(['file', 'declaration'] as const)(
			'gives every column of the copy the type of the source: %s',
			async (route) => {
				const others = `CREATE DOMAIN $S.posint AS integer CHECK (VALUE > 0);
					CREATE TYPE $S.pair AS (a integer, b text);`;
				const types = [
					...BUILT_IN_TYPES,
					'$S.mood',
					'$S.mood[]',
					'$S."Kind"',
					'$S.text',
					'$S.posint',
					'$S.posint[]',
					'$S.pair',
				];
				const source = await database(`
					CREATE TYPE $S.mood AS ENUM ('sad', 'ok', 'happy');
					CREATE TYPE $S."Kind" AS ENUM ('b', 'a');
					CREATE TYPE $S.text AS ENUM ('x');
					${others}
					CREATE TABLE $S.kinds (${types.map((type, index) => `c${index} ${type}`).join(', ')})`);
				const before = await columnsOf(source);
				expect(before).toHaveLength(62);
				const result = await declared(source);
				expect(
					result.read.warnings?.filter((text) => text.startsWith('Type ')),
				).toEqual([
					`Type "${source}.posint" is not created by the DDL of this schema: it must exist before the tables that use it.`,
					`Type "${source}.pair" is not created by the DDL of this schema: it must exist before the tables that use it.`,
				]);
				expect(
					(await changes(result[route], source)).filter(
						(change) => !change.startsWith('Change collation of '),
					),
				).toEqual([]);
				await copy(result[route], source, 'preserve', others);
				expect(await columnsOf(source)).toEqual(before);
			},
		);

		it('reports the options of a key that a schema cannot declare, and leaves the key (#2165)', async () => {
			const source = await database(`
				CREATE TABLE $S.plain (id integer PRIMARY KEY, code text UNIQUE);
				CREATE TABLE $S.keyed (id integer CONSTRAINT k_id PRIMARY KEY DEFERRABLE INITIALLY DEFERRED);
				CREATE TABLE $S.covered (id integer, extra integer, CONSTRAINT c_id PRIMARY KEY (id) INCLUDE (extra));
				CREATE TABLE $S.badges (id integer PRIMARY KEY, code integer CONSTRAINT b_code UNIQUE DEFERRABLE);
				CREATE TABLE $S.twice (id integer PRIMARY KEY, code integer CONSTRAINT t_plain UNIQUE);
				ALTER TABLE $S.twice ADD CONSTRAINT t_later UNIQUE (code) DEFERRABLE;
				CREATE TABLE $S.nulls (id integer PRIMARY KEY, code integer, note text, CONSTRAINT n_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (note, id));`);
			const { adapter, declaration } = await declared(source);
			const said = [
				'The database has DEFERRABLE on the UNIQUE constraint "b_code" of "badges", which the schema does not declare',
				'The database has INCLUDE ("extra") on the primary key "c_id" of "covered", which the schema does not declare',
				'The database has INCLUDE ("note", "id"), NULLS NOT DISTINCT on the UNIQUE constraint "n_code" of "nulls", which the schema does not declare',
				'The database has DEFERRABLE on the UNIQUE constraint "t_later" of "twice", which the schema does not declare',
				'The database has DEFERRABLE INITIALLY DEFERRED on the primary key "k_id" of "keyed", which the schema does not declare',
			];
			const target = physical(declaration, source, 'preserve');
			const diff = await comparePgDatabaseSchema(adapter, target, {
				ignoreUnmanagedExtensions: true,
			});
			expect(
				diff.changes
					.map(({ kind, details }) => ({ kind, details }))
					.sort((left, right) => (left.details < right.details ? -1 : 1)),
			).toEqual(
				[...said]
					.sort()
					.map((details) => ({ kind: 'key_option_mismatch', details })),
			);
			expect(generateMigrationSQL(diff)).toEqual([]);
			expect(generateDownSQL(diff)).toEqual([]);
			expect(managedSchemaDiff(diff).changes).toEqual([]);
			// The model of introspect() has these options.
			const observed = await adapter.introspect({ schema: source });
			expect(await changes(observed, source)).toEqual([]);
			const pool = await getTestPool();
			await pool.query(`
				ALTER TABLE "${source}".badges DROP CONSTRAINT b_code, ADD CONSTRAINT b_code UNIQUE (code);
				ALTER TABLE "${source}".keyed RENAME CONSTRAINT k_id TO renamed;
				ALTER TABLE "${source}".nulls DROP CONSTRAINT n_code, ADD CONSTRAINT n_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (id);
				ALTER TABLE "${source}".covered DROP CONSTRAINT c_id`);
			const nullsOptions = [
				'The database has INCLUDE ("id"), NULLS NOT DISTINCT on the UNIQUE constraint "n_code" of "nulls", which the schema does not declare',
				'The schema has INCLUDE ("note", "id"), NULLS NOT DISTINCT on the UNIQUE constraint "n_code" of "nulls", which the database does not have',
			];
			const later = [
				'The schema has DEFERRABLE on the UNIQUE constraint "b_code" of "badges", which the database does not have',
				'Add primary key (id)',
				...nullsOptions,
			];
			expect((await changes(observed, source)).sort()).toEqual(
				[...later].sort(),
			);
			const offline = compareSchemata(
				physical(observed, source, 'preserve'),
				physical(
					await adapter.introspect({ schema: source }),
					source,
					'preserve',
				),
			);
			expect(offline.changes.map(({ details }) => details).sort()).toEqual(
				[...later].sort(),
			);
			const result = verifyFromDiff(diff, [], []);
			expect(result.valid).toBe(true);
			expect(
				result.issues.map(({ severity, type }) => [severity, type]),
			).toEqual(said.map(() => ['warning', 'key_option_mismatch']));
		});

		it('restores a removed key with its options (#2171)', async () => {
			const source = await database(`
				CREATE TABLE $S.nulls (ref integer, code integer, note text, CONSTRAINT n_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (note, ref) DEFERRABLE);
				CREATE TABLE $S.keyed (ref integer, area integer, extra integer, CONSTRAINT k_id PRIMARY KEY (ref, area) INCLUDE (extra) DEFERRABLE INITIALLY DEFERRED);
				CREATE TABLE $S.replaced (ref integer CONSTRAINT r_id PRIMARY KEY DEFERRABLE, code integer NOT NULL);
				CREATE TABLE $S.ordinary (ref integer CONSTRAINT o_id PRIMARY KEY, code integer CONSTRAINT o_code UNIQUE);
				CREATE TABLE $S.lost (ref integer CONSTRAINT l_id PRIMARY KEY, code integer, gone integer, CONSTRAINT l_code UNIQUE (code) INCLUDE (gone));
				CREATE TABLE $S.keyless (ref integer, gone integer, CONSTRAINT kl_id PRIMARY KEY (ref) INCLUDE (gone));
				CREATE TABLE $S.rooms (room int4range, held daterange, CONSTRAINT t_id PRIMARY KEY (room, held WITHOUT OVERLAPS));
				CREATE TABLE $S.two (ref integer CONSTRAINT w_id PRIMARY KEY, code integer, "select" integer, gone integer, more integer, CONSTRAINT w_code UNIQUE (code) INCLUDE ("select") DEFERRABLE INITIALLY DEFERRED);
				CREATE TABLE $S.several (ref integer, kept integer, gone integer, more integer, CONSTRAINT s_id PRIMARY KEY (ref) INCLUDE (gone, kept, more))`);
			const pool = await getTestPool();
			const adapter = createPgAdapter(pool, { schemaName: source });
			const nullable = { type: 'integer', nullable: true } as const;
			const model = schema({
				nulls: {
					ref: nullable,
					code: nullable,
					note: { type: 'text', nullable: true },
				},
				keyed: { ref: 'integer', area: 'integer', extra: nullable },
				replaced: {
					ref: 'integer',
					code: { type: 'integer', primaryKey: true },
				},
				ordinary: { ref: 'integer', code: nullable },
				lost: { ref: { type: 'integer', primaryKey: true }, code: nullable },
				keyless: { ref: 'integer' },
				rooms: {
					room: { type: 'string', dbType: 'int4range' },
					held: { type: 'string', dbType: 'daterange' },
				},
				two: { ref: 'integer', code: nullable, select: nullable },
				several: { ref: 'integer', kept: nullable },
			}).model;
			const keys = async () =>
				(
					await pool.query<{ key: string }>(
						`SELECT conname || ' ' || pg_get_constraintdef(oid) AS key FROM pg_constraint
						 WHERE connamespace = $1::regnamespace AND contype IN ('p', 'u') ORDER BY conname`,
						[`"${source}"`],
					)
				).rows.map(({ key }) => key);
			const before = await keys();
			const diff = await comparePgDatabaseSchema(
				adapter,
				createPgPhysicalModel({ mode: 'logical', model, schema: source }),
				{ ignoreUnmanagedExtensions: true },
			);
			const options = { includeDestructive: true };
			const down = generateDownSQL(diff, options);
			expect(down.filter((line) => line.startsWith('--')).sort()).toEqual([
				'-- WARNING: Cannot reverse alter_column_unique "lost"."l_code" -- this migration also removes "gone"',
				'-- WARNING: Cannot reverse drop_column "keyless"."gone" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "lost"."gone" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "several"."gone" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "several"."more" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "two"."gone" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "two"."more" -- column data was lost',
				'-- WARNING: Cannot reverse drop_primary_key "keyless"."kl_id" -- this migration also removes "gone"',
				'-- WARNING: Cannot reverse drop_primary_key "several"."s_id" -- this migration also removes "gone", "more"',
			]);
			for (const statement of generateMigrationSQL(diff, options))
				await pool.query(statement);
			expect(await keys()).toEqual([
				'l_id PRIMARY KEY (ref)',
				'pk_replaced PRIMARY KEY (code)',
			]);
			for (const statement of down) await pool.query(statement);
			expect(await keys()).toEqual(
				before.filter((key) => !/^(l_code|kl_id|s_id) /.test(key)),
			);
			expect(before).toEqual([
				'k_id PRIMARY KEY (ref, area) INCLUDE (extra) DEFERRABLE INITIALLY DEFERRED',
				'kl_id PRIMARY KEY (ref) INCLUDE (gone)',
				'l_code UNIQUE (code) INCLUDE (gone)',
				'l_id PRIMARY KEY (ref)',
				'n_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (note, ref) DEFERRABLE',
				'o_code UNIQUE (code)',
				'o_id PRIMARY KEY (ref)',
				'r_id PRIMARY KEY (ref) DEFERRABLE',
				's_id PRIMARY KEY (ref) INCLUDE (gone, kept, more)',
				't_id PRIMARY KEY (room, held WITHOUT OVERLAPS)',
				'w_code UNIQUE (code) INCLUDE ("select") DEFERRABLE INITIALLY DEFERRED',
				'w_id PRIMARY KEY (ref)',
			]);
		});

		it('does not give a partition back a key on a column that its parent lost (#2171)', async () => {
			const source = await database(`
				CREATE TABLE $S.parent (ref integer, code integer, gone integer, CONSTRAINT p_id PRIMARY KEY (ref) INCLUDE (gone)) PARTITION BY RANGE (ref);
				CREATE TABLE $S.part PARTITION OF $S.parent FOR VALUES FROM (0) TO (10);
				ALTER TABLE $S.part ADD CONSTRAINT part_one UNIQUE (code) INCLUDE (gone), ADD CONSTRAINT part_two UNIQUE (code, ref) INCLUDE (gone);
				CREATE TABLE $S.other (code integer, gone integer, note text, CONSTRAINT other_one UNIQUE (code) INCLUDE (note, gone), CONSTRAINT other_two UNIQUE (code, note) INCLUDE (gone))`);
			const adapter = createPgAdapter(await getTestPool(), {
				schemaName: source,
			});
			const live = await adapter.introspect({ schema: source });
			const tables = new Map(
				[...live.tables].map(([name, { primaryKey: _key, ...table }]) => [
					name,
					{
						...table,
						columns: table.columns.flatMap(({ unique: _unique, ...column }) =>
							column.name === 'gone' && name !== 'other' ? [] : [column],
						),
					},
				]),
			);
			const diff = await comparePgDatabaseSchema(
				adapter,
				createPgPhysicalModel({
					mode: 'logical',
					model: new ModelIRImpl(tables, new Map()),
					schema: source,
				}),
				{ ignoreUnmanagedExtensions: true },
			);
			const down = generateDownSQL(diff, { includeDestructive: true });
			expect([...down].sort()).toEqual([
				'-- WARNING: Cannot reverse alter_column_unique "part"."part_one" -- this migration also removes "gone"',
				'-- WARNING: Cannot reverse drop_column "parent"."gone" -- column data was lost',
				'-- WARNING: Cannot reverse drop_primary_key "parent"."p_id" -- this migration also removes "gone"',
				'-- WARNING: Cannot reverse drop_primary_key "part"."part_pkey" -- this migration also removes "gone"',
				'-- WARNING: Cannot reverse drop_unique_constraint "part"."part_two" -- this migration also removes "gone"',
				`ALTER TABLE "${source}"."other" ADD CONSTRAINT "other_one" UNIQUE ("code") INCLUDE ("note", "gone");`,
				`ALTER TABLE "${source}"."other" ADD CONSTRAINT "other_two" UNIQUE ("code", "note") INCLUDE ("gone");`,
			]);
		});

		/** UP then DOWN of a comparison, with the keys, indexes and CHECKs of the schema at each step. */
		async function upAndDown(
			source: string,
			desired: (live: ModelIR) => ModelIR,
			options = { includeDestructive: true },
		) {
			const pool = await getTestPool();
			const adapter = createPgAdapter(pool, { schemaName: source });
			const objects = async () =>
				(
					await pool.query<{ object: string }>(
						`SELECT conname || ' ' || pg_get_constraintdef(oid) AS object FROM pg_constraint
						  WHERE connamespace = $1::regnamespace AND contype IN ('p', 'u', 'f', 'c')
						 UNION ALL
						 SELECT indexrelid::regclass::text FROM pg_index i
						  WHERE indrelid IN (SELECT oid FROM pg_class WHERE relnamespace = $1::regnamespace)
						    AND NOT EXISTS (SELECT FROM pg_constraint k WHERE k.conindid = i.indexrelid)`,
						[`"${source}"`],
					)
				).rows
					.map(({ object }) => object.replaceAll(`${source}.`, ''))
					.sort();
			const physicalModel = createPgPhysicalModel({
				mode: 'logical',
				model: desired(await adapter.introspect({ schema: source })),
				schema: source,
			});
			const compare = () =>
				comparePgDatabaseSchema(adapter, physicalModel, {
					ignoreUnmanagedExtensions: true,
				});
			const text = (statements: readonly string[]) =>
				statements.map((sql) => sql.replaceAll(`"${source}".`, ''));
			const before = await objects();
			const diff = await compare();
			const up = generateMigrationSQL(diff, options);
			const down = generateDownSQL(diff, options);
			for (const statement of up) await pool.query(statement);
			const after = await objects();
			const left = (await compare()).changes.map(({ details }) => details);
			for (const statement of down) await pool.query(statement);
			return {
				diff,
				up: text(up),
				down: text(down),
				before,
				after,
				left,
				undone: await objects(),
			};
		}

		it('keeps a declared key when its INCLUDE loses a column (#2190)', async () => {
			const source = await database(`
				CREATE TABLE $S.employees (id integer, area integer, code integer, note text, badge integer, more integer,
					CONSTRAINT e_id PRIMARY KEY (id) INCLUDE (badge, more),
					CONSTRAINT e_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (badge, note) DEFERRABLE,
					CONSTRAINT e_pair UNIQUE (area, code) INCLUDE (badge));
				CREATE TABLE $S.exact (id integer CONSTRAINT x_id PRIMARY KEY, code integer, badge integer,
					CONSTRAINT x_code UNIQUE (code) INCLUDE (badge));
				CREATE TABLE $S.twice (id integer CONSTRAINT t_id PRIMARY KEY, code integer, badge integer,
					CONSTRAINT t_kept UNIQUE (code) INCLUDE (id),
					CONSTRAINT t_nulls UNIQUE NULLS NOT DISTINCT (code) INCLUDE (badge),
					CONSTRAINT t_wide UNIQUE (code) INCLUDE (badge))`);
			const nullable = { type: 'integer', nullable: true } as const;
			const result = await upAndDown(
				source,
				() =>
					schema(
						{
							employees: {
								id: 'integer',
								area: nullable,
								code: { ...nullable, unique: true },
								note: { type: 'text', nullable: true },
							},
							exact: { id: 'integer', code: { ...nullable, unique: true } },
							twice: { id: 'integer', code: { ...nullable, unique: true } },
						},
						{
							employees: {
								uniqueConstraints: [
									{
										name: 'e_pair',
										columns: ['area', 'code'],
										nullsNotDistinct: true,
									},
								],
							},
						},
					).model,
			);
			expect(result.up).toEqual([
				'ALTER TABLE "employees" DROP COLUMN "badge";',
				'ALTER TABLE "employees" DROP COLUMN "more";',
				'ALTER TABLE "exact" DROP COLUMN "badge";',
				'ALTER TABLE "twice" DROP COLUMN "badge";',
				'ALTER TABLE "employees" ADD CONSTRAINT "e_code" UNIQUE NULLS NOT DISTINCT ("code") INCLUDE ("note") DEFERRABLE;',
				'ALTER TABLE "employees" ADD CONSTRAINT "e_pair" UNIQUE NULLS NOT DISTINCT ("area", "code");',
				'ALTER TABLE "employees" ADD CONSTRAINT "e_id" PRIMARY KEY ("id");',
				'ALTER TABLE "exact" ADD CONSTRAINT "x_code" UNIQUE ("code");',
				'ALTER TABLE "twice" ADD CONSTRAINT "t_nulls" UNIQUE NULLS NOT DISTINCT ("code");',
			]);
			expect(result.down).toEqual([
				'-- WARNING: Cannot restore the former definition of key "employees"."e_code" -- this migration also removes "badge"',
				'-- WARNING: Cannot restore the former definition of key "employees"."e_pair" -- this migration also removes "badge"',
				'-- WARNING: Cannot restore the former definition of key "employees"."e_id" -- this migration also removes "badge", "more"',
				'-- WARNING: Cannot restore the former definition of key "exact"."x_code" -- this migration also removes "badge"',
				'-- WARNING: Cannot restore the former definition of key "twice"."t_nulls" -- this migration also removes "badge"',
				'-- WARNING: Cannot reverse drop_column "employees"."badge" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "employees"."more" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "exact"."badge" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "twice"."badge" -- column data was lost',
			]);
			expect(result.before).toEqual([
				'e_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (badge, note) DEFERRABLE',
				'e_id PRIMARY KEY (id) INCLUDE (badge, more)',
				'e_pair UNIQUE (area, code) INCLUDE (badge)',
				't_id PRIMARY KEY (id)',
				't_kept UNIQUE (code) INCLUDE (id)',
				't_nulls UNIQUE NULLS NOT DISTINCT (code) INCLUDE (badge)',
				't_wide UNIQUE (code) INCLUDE (badge)',
				'x_code UNIQUE (code) INCLUDE (badge)',
				'x_id PRIMARY KEY (id)',
			]);
			const kept = [
				'e_code UNIQUE NULLS NOT DISTINCT (code) INCLUDE (note) DEFERRABLE',
				'e_id PRIMARY KEY (id)',
				'e_pair UNIQUE NULLS NOT DISTINCT (area, code)',
				't_id PRIMARY KEY (id)',
				't_kept UNIQUE (code) INCLUDE (id)',
				't_nulls UNIQUE NULLS NOT DISTINCT (code)',
				'x_code UNIQUE (code)',
				'x_id PRIMARY KEY (id)',
			];
			expect(result.after).toEqual(kept);
			expect(result.undone).toEqual(kept);
			// What is left is what a schema cannot declare: nothing for the other keys.
			expect(result.left).toEqual([
				'The database has INCLUDE ("note"), NULLS NOT DISTINCT, DEFERRABLE on the UNIQUE constraint "e_code" of "employees", which the schema does not declare',
				'The database has INCLUDE ("id") on the UNIQUE constraint "t_kept" of "twice", which the schema does not declare',
				'The database has NULLS NOT DISTINCT on the UNIQUE constraint "t_nulls" of "twice", which the schema does not declare',
			]);
		});

		it('adds the declared constraint when the unique index that stands for it loses a column', async () => {
			const source = await database(`
				CREATE TABLE $S.employees (id integer CONSTRAINT e_id PRIMARY KEY, area integer, code integer, badge integer);
				CREATE UNIQUE INDEX by_pair ON $S.employees (area, code) INCLUDE (badge)`);
			const nullable = { type: 'integer', nullable: true } as const;
			const result = await upAndDown(
				source,
				() =>
					schema(
						{ employees: { id: 'integer', area: nullable, code: nullable } },
						{
							employees: {
								uniqueConstraints: [
									{ name: 'e_pair', columns: ['area', 'code'] },
								],
							},
						},
					).model,
			);
			expect(result.diff.changes.map(({ kind }) => kind)).toEqual([
				'drop_column',
				'unique_constraint_mismatch',
			]);
			expect(result.up).toEqual([
				'ALTER TABLE "employees" DROP COLUMN "badge";',
				'ALTER TABLE "employees" ADD CONSTRAINT "e_pair" UNIQUE ("area", "code");',
			]);
			expect(result.down).toEqual([
				'-- WARNING: Cannot create again the index "employees"."by_pair" -- this migration also removes "badge"',
				'-- WARNING: Cannot reverse drop_column "employees"."badge" -- column data was lost',
			]);
			const kept = ['e_id PRIMARY KEY (id)', 'e_pair UNIQUE (area, code)'];
			expect(result.after).toEqual(kept);
			expect(result.undone).toEqual(kept);
			expect(result.left).toEqual([]);
		});

		it('leaves a key that a foreign key uses, and its column, when PostgreSQL refuses the removal', async () => {
			const source = await database(`
				CREATE TABLE $S.teams (id integer, badge integer, CONSTRAINT t_id PRIMARY KEY (id) INCLUDE (badge));
				CREATE TABLE $S.employees (id integer CONSTRAINT e_id PRIMARY KEY, team integer CONSTRAINT e_team REFERENCES $S.teams)`);
			await expect(
				upAndDown(
					source,
					() =>
						schema({
							teams: { id: 'integer' },
							employees: {
								id: 'integer',
								team: ref('teams', { nullable: true }),
							},
						}).model,
				),
			).rejects.toMatchObject({ code: '2BP01' });
			const pool = await getTestPool();
			const { rows } = await pool.query(
				`SELECT pg_get_constraintdef(oid) AS key FROM pg_constraint WHERE conrelid = '"${source}".teams'::regclass AND contype = 'p'`,
			);
			expect(rows).toEqual([{ key: 'PRIMARY KEY (id) INCLUDE (badge)' }]);
		});

		const withoutBadge =
			(constraints: Record<string, { name: string; columns: string[] }[]>) =>
			(live: ModelIR) =>
				new ModelIRImpl(
					new Map(
						Object.entries(constraints).map(([name, uniqueConstraints]) => {
							const table = live.tables.get(name)!;
							const columns = table.columns.filter(
								({ name }) => name !== 'badge',
							);
							return [name, { ...table, columns, uniqueConstraints }];
						}),
					),
					new Map(),
				);

		it('adds the key of a partitioned table again and leaves the one of a partition to the user (#2190)', async () => {
			const source = await database(`
				CREATE TABLE $S.parent (id integer, code integer, badge integer, CONSTRAINT p_id PRIMARY KEY (id) INCLUDE (badge)) PARTITION BY RANGE (id);
				CREATE TABLE $S.part PARTITION OF $S.parent FOR VALUES FROM (0) TO (10);
				ALTER TABLE $S.part ADD CONSTRAINT own_code UNIQUE (code) INCLUDE (badge)`);
			const result = await upAndDown(
				source,
				withoutBadge({ part: [], parent: [] }),
			);
			const statement =
				'ALTER TABLE "part" ADD CONSTRAINT "own_code" UNIQUE ("code");';
			expect(result.up).toEqual([
				'ALTER TABLE "parent" DROP COLUMN "badge";',
				`-- WARNING: Key "part"."own_code" goes with a removed column and is not added again. Run after this migration: ${statement}`,
				'ALTER TABLE "parent" ADD CONSTRAINT "p_id" PRIMARY KEY ("id");',
			]);
			expect(result.down).toEqual([
				'-- WARNING: Cannot restore the former definition of key "part"."own_code" -- this migration also removes "badge"',
				'-- WARNING: Cannot restore the former definition of key "parent"."p_id" -- this migration also removes "badge"',
				'-- WARNING: Cannot reverse drop_column "parent"."badge" -- column data was lost',
			]);
			expect(result.after).toEqual([
				'p_id PRIMARY KEY (id)',
				'part_pkey PRIMARY KEY (id)',
			]);
			expect(result.undone).toEqual(result.after);
			expect(result.left).toEqual([
				'Change unique of "code" from false to true',
			]);
			const pool = await getTestPool();
			await pool.query(statement.replace('"part"', `"${source}"."part"`));
		});

		it('adds the key of the parent again before a new key of its partition', async () => {
			const source = await database(`
				CREATE TABLE $S.parent (id integer NOT NULL, area integer, badge integer, CONSTRAINT p_pair UNIQUE (id, area) INCLUDE (badge)) PARTITION BY RANGE (id);
				CREATE TABLE $S.part PARTITION OF $S.parent FOR VALUES FROM (0) TO (10)`);
			const pair = (name: string) => [{ name, columns: ['id', 'area'] }];
			const result = await upAndDown(
				source,
				withoutBadge({ part: pair('new_pair'), parent: pair('p_pair') }),
			);
			expect(result.up).toEqual([
				'ALTER TABLE "parent" DROP COLUMN "badge";',
				'ALTER TABLE "parent" ADD CONSTRAINT "p_pair" UNIQUE ("id", "area");',
				'ALTER TABLE "part" ADD CONSTRAINT "new_pair" UNIQUE ("id", "area");',
			]);
			expect(result.left).toEqual([]);
			expect(result.undone).toEqual([
				'p_pair UNIQUE (id, area)',
				'part_id_area_key UNIQUE (id, area)',
			]);
		});

		it('runs the DOWN of a migration that removes a primary key and its column (#2191)', async () => {
			const source = await database(
				'CREATE TABLE $S.employees (ref integer CONSTRAINT e_ref PRIMARY KEY, code integer, note text)',
			);
			const result = await upAndDown(
				source,
				() =>
					schema({
						employees: { code: { type: 'integer', primaryKey: true } },
					}).model,
			);
			expect(result.up).toEqual([
				'ALTER TABLE "employees" DROP COLUMN "ref";',
				'ALTER TABLE "employees" DROP COLUMN "note";',
				'ALTER TABLE "employees" DROP CONSTRAINT IF EXISTS "e_ref";',
				'ALTER TABLE "employees" ALTER COLUMN "code" SET NOT NULL;',
				'ALTER TABLE "employees" ADD CONSTRAINT "pk_employees" PRIMARY KEY ("code");',
			]);
			expect(result.down).toEqual([
				'ALTER TABLE "employees" DROP CONSTRAINT IF EXISTS "pk_employees";',
				'ALTER TABLE "employees" ALTER COLUMN "code" DROP NOT NULL;',
				'-- WARNING: Cannot reverse drop_primary_key "employees"."e_ref" -- this migration also removes "ref"',
				'-- WARNING: Cannot reverse drop_column "employees"."ref" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "employees"."note" -- column data was lost',
			]);
			expect(result.undone).toEqual([]);
		});

		it('runs the DOWN of a migration that removes a foreign key and what it needs (#1883)', async () => {
			const source = await database(`
				CREATE TABLE $S.gone (id integer PRIMARY KEY);
				CREATE TABLE $S.teams (id integer CONSTRAINT teams_id PRIMARY KEY, code integer CONSTRAINT teams_code UNIQUE);
				CREATE TABLE $S.employees (id integer CONSTRAINT employees_id PRIMARY KEY, kept_team integer, team integer, old integer,
					CONSTRAINT own_column FOREIGN KEY (team) REFERENCES $S.teams (id),
					CONSTRAINT other_column FOREIGN KEY (kept_team) REFERENCES $S.teams (code),
					CONSTRAINT other_table FOREIGN KEY (old) REFERENCES $S.gone (id),
					CONSTRAINT restored FOREIGN KEY (old) REFERENCES $S.teams (id));
				CREATE INDEX by_team ON $S.employees (team)`);
			const nullable = { type: 'integer', nullable: true } as const;
			const result = await upAndDown(
				source,
				() =>
					schema({
						teams: { id: 'integer' },
						employees: { id: 'integer', kept_team: nullable, old: nullable },
					}).model,
			);
			expect(result.after).toEqual([
				'employees_id PRIMARY KEY (id)',
				'teams_id PRIMARY KEY (id)',
			]);
			expect(result.down).toEqual([
				'-- WARNING: Cannot reverse drop_column "teams"."code" -- column data was lost',
				'-- WARNING: Cannot reverse drop_column "employees"."team" -- column data was lost',
				'-- WARNING: Cannot reverse drop_table "gone" -- table data was lost',
				'-- WARNING: Cannot reverse drop_index "employees"."by_team" -- this migration also removes "team"',
				'-- WARNING: Cannot reverse drop_foreign_key "employees"."other_column" -- this migration also removes "teams"."code"',
				'-- WARNING: Cannot reverse drop_foreign_key "employees"."other_table" -- this migration also removes table "gone"',
				'-- WARNING: Cannot reverse drop_foreign_key "employees"."own_column" -- this migration also removes "team"',
				'ALTER TABLE "employees" ADD CONSTRAINT "restored" FOREIGN KEY ("old") REFERENCES "teams" ("id");',
			]);
			expect(result.undone).toEqual([
				'employees_id PRIMARY KEY (id)',
				'restored FOREIGN KEY (old) REFERENCES teams(id)',
				'teams_id PRIMARY KEY (id)',
			]);
		});

		it('runs the DOWN of a migration that removes indexes and CHECKs and a column that some of them read', async () => {
			const source = await database(`
				CREATE TABLE $S.employees (id integer CONSTRAINT employees_id PRIMARY KEY, code integer, badge integer,
					CONSTRAINT badge_range CHECK (badge > code),
					CONSTRAINT code_range CHECK (code > 0),
					CONSTRAINT row_and_badge CHECK (employees.* IS DISTINCT FROM NULL AND badge > 0),
					CONSTRAINT some_row CHECK (employees.* IS DISTINCT FROM NULL));
				CREATE INDEX by_badge ON $S.employees (code) WHERE badge > 0;
				CREATE INDEX by_covered ON $S.employees (code) INCLUDE (badge);
				CREATE INDEX by_sum ON $S.employees ((code + badge));
				CREATE INDEX by_code ON $S.employees (code)`);
			const result = await upAndDown(
				source,
				() =>
					schema({
						employees: {
							id: 'integer',
							code: { type: 'integer', nullable: true },
						},
					}).model,
			);
			const check = (name: string, sql: string) =>
				`DO $$ BEGIN ALTER TABLE "employees" ADD CONSTRAINT "${name}" ${sql}; EXCEPTION WHEN duplicate_object THEN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = '"employees"'::pg_catalog.regclass AND conname = '${name}' AND contype = 'c') THEN RAISE; END IF; END $$;`;
			expect(result.down).toEqual([
				'-- WARNING: Cannot reverse drop_column "employees"."badge" -- column data was lost',
				'-- WARNING: Cannot reverse drop_index "employees"."by_badge" -- this migration also removes "badge"',
				'CREATE INDEX "by_code" ON "employees" ("code");',
				'-- WARNING: Cannot reverse drop_index "employees"."by_covered" -- this migration also removes "badge"',
				'-- WARNING: Cannot reverse drop_index "employees"."by_sum" -- this migration also removes "badge"',
				'-- WARNING: Cannot reverse drop_check_constraint "employees"."badge_range" -- this migration also removes "badge"',
				check('code_range', 'CHECK ((code > 0))'),
				'-- WARNING: Cannot reverse drop_check_constraint "employees"."row_and_badge" -- this migration also removes "badge"',
				check('some_row', 'CHECK ((employees.* IS DISTINCT FROM NULL))'),
			]);
			expect(result.after).toEqual(['employees_id PRIMARY KEY (id)']);
			expect(result.undone).toEqual([
				'by_code',
				'code_range CHECK ((code > 0))',
				'employees_id PRIMARY KEY (id)',
				'some_row CHECK ((employees.* IS DISTINCT FROM NULL))',
			]);
		});

		it('undoes without the destructive changes only what they did', async () => {
			const source = await database(`
				CREATE TABLE $S.employees (id integer CONSTRAINT e_id PRIMARY KEY, code integer, badge integer);
				CREATE INDEX by_badge ON $S.employees (code, badge)`);
			const result = await upAndDown(
				source,
				() =>
					schema({
						employees: {
							id: 'integer',
							code: { type: 'integer', nullable: true },
						},
					}).model,
				{ includeDestructive: false },
			);
			expect(result.up).toEqual(['DROP INDEX IF EXISTS "by_badge";']);
			expect(result.after).toEqual(['e_id PRIMARY KEY (id)']);
			expect(result.left).toEqual(['Drop column "badge"']);
			expect(result.undone).toEqual(['by_badge', 'e_id PRIMARY KEY (id)']);
		});

		it('runs the DOWN of a migration that gives the lookup of a foreign key another index', async () => {
			const source = await database(`
				CREATE TABLE $S.teams (id integer CONSTRAINT t_id PRIMARY KEY);
				CREATE TABLE $S.employees (id integer CONSTRAINT e_id PRIMARY KEY, team integer CONSTRAINT e_team REFERENCES $S.teams, badge integer);
				CREATE INDEX by_team ON $S.employees (team, badge)`);
			const result = await upAndDown(
				source,
				() =>
					schema({
						teams: { id: 'integer' },
						employees: {
							id: 'integer',
							team: ref('teams', { nullable: true }),
						},
					}).model,
			);
			expect(result.up).toEqual([
				'DROP INDEX IF EXISTS "by_team";',
				'ALTER TABLE "employees" DROP COLUMN "badge";',
				'CREATE INDEX "idx_employees_team" ON "employees" ("team");',
			]);
			expect(result.down).toEqual([
				'DROP INDEX IF EXISTS "idx_employees_team";',
				'-- WARNING: Cannot reverse drop_column "employees"."badge" -- column data was lost',
				'-- WARNING: Cannot reverse drop_index "employees"."by_team" -- this migration also removes "badge"',
			]);
		});

		it.each([
			{ where: 'its table', using: 'badge > 0', table: 'employees' },
			{
				where: 'another table',
				using: 'EXISTS (SELECT FROM $S.teams WHERE teams.badge = employees.id)',
				table: 'teams',
			},
		])(
			'leaves the policy of UP when DOWN cannot write the former one, on a column of $where',
			async ({ using, table }) => {
				const source = await database(`
					CREATE TABLE $S.teams (id integer PRIMARY KEY, badge integer);
					CREATE TABLE $S.employees (id integer PRIMARY KEY, badge integer);
					ALTER TABLE $S.employees ENABLE ROW LEVEL SECURITY;
					CREATE POLICY own_rows ON $S.employees AS RESTRICTIVE USING (${using})`);
				const pool = await getTestPool();
				const adapter = createPgAdapter(pool, { schemaName: source });
				const columns = (name: string) =>
					name === table
						? { id: 'integer' as const }
						: {
								id: 'integer' as const,
								badge: { type: 'integer' as const, nullable: true },
							};
				const model = withRowSecurity(
					schema({ teams: columns('teams'), employees: columns('employees') }),
					{
						employees: {
							policies: [
								{ name: 'own_rows', permissive: false, using: 'id > 0' },
							],
						},
					},
				).model;
				const diff = await comparePgDatabaseSchema(
					adapter,
					createPgPhysicalModel({ mode: 'logical', model, schema: source }),
					{ ignoreUnmanagedExtensions: true },
				);
				for (const statement of generateMigrationSQL(diff))
					await pool.query(statement);
				const client = await pool.connect();
				let running = '';
				try {
					await client.query('BEGIN');
					await expect(
						(async () => {
							for (running of generateDownSQL(diff))
								await client.query(running);
						})(),
					).rejects.toMatchObject({ code: '42703' });
				} finally {
					await client.query('ROLLBACK').then(
						() => client.release(),
						(error) => client.release(error),
					);
				}
				expect(running).toMatch(/^CREATE POLICY "own_rows" /);
				expect(
					(
						await pool.query(
							'SELECT policyname, permissive, qual FROM pg_policies WHERE schemaname = $1',
							[source],
						)
					).rows,
				).toEqual([
					{
						policyname: 'own_rows',
						permissive: 'RESTRICTIVE',
						qual: '(id > 0)',
					},
				]);
			},
		);

		it.each(
			(['on', 'off'] as const).flatMap((read) =>
				(['on', 'off'] as const).map((write) => ({ read, write })),
			),
		)(
			'keeps a default whose text holds SQL tokens, standard_conforming_strings $read then $write (#2092)',
			async ({ read, write }) => {
				const source = await database(`
					CREATE TABLE $S.notes (
						id integer PRIMARY KEY,
						slash text DEFAULT 'C:\\temp',
						quoted text DEFAULT 'it''s \\ here',
						semi text DEFAULT 'a; b',
						dash text DEFAULT 'a -- b',
						comment text DEFAULT 'a /* b */',
						dollar text DEFAULT '$$',
						called text DEFAULT concat('a;', 'b'),
						two text DEFAULT concat('C:\\in', 'D:\\out'),
						CONSTRAINT notes_slash CHECK (slash <> 'x\\y')
					)`);
				const connect = (setting: string) => {
					const pool = new Pool({
						connectionString: process.env.DATABASE_URL,
						max: 1,
						options: `-c standard_conforming_strings=${setting}`,
					});
					onTestFinished(() => pool.end());
					return pool;
				};
				const exported = await getSchemaFromDb(
					createPgAdapter(connect(read), { schemaName: source }),
					{ schema: source },
				);
				expect(exported.warnings ?? []).toEqual([]);
				const { model } = schema(
					exported.definition,
					exported.constraints,
					undefined,
					exported.extras,
				);
				expect(await changes(model, source)).toEqual([]);
				const statements = schemaStatements(
					generateDDL(physical(model, source, 'preserve')),
				);
				const target = connect(write);
				await target.query(
					`DROP SCHEMA "${source}" CASCADE; CREATE SCHEMA "${source}"`,
				);
				for (const statement of statements) await target.query(statement);
				expect(
					(await target.query('SHOW standard_conforming_strings')).rows,
				).toEqual([{ standard_conforming_strings: write }]);
				const pool = await getTestPool();
				await pool.query(`INSERT INTO "${source}".notes (id) VALUES (1)`);
				expect(
					(await pool.query(`SELECT * FROM "${source}".notes`)).rows,
				).toEqual([
					{
						id: 1,
						slash: 'C:\\temp',
						quoted: "it's \\ here",
						semi: 'a; b',
						dash: 'a -- b',
						comment: 'a /* b */',
						dollar: '$$',
						called: 'a;b',
						two: 'C:\\inD:\\out',
					},
				]);
				await expect(
					pool.query(
						`INSERT INTO "${source}".notes (id, slash) VALUES (2, 'x\\y')`,
					),
				).rejects.toMatchObject({ constraint: 'notes_slash' });
			},
		);

		it('writes no dbType for a type that the DDL gives without it', async () => {
			const source = await database(
				'CREATE TABLE $S.notes (id integer PRIMARY KEY, body text NOT NULL, ref uuid NOT NULL, data jsonb NOT NULL)',
			);
			const { read, output } = await declared(source);
			expect(read.definition).toEqual({
				notes: {
					id: { type: 'integer', primaryKey: true },
					body: 'text',
					ref: 'uuid',
					data: 'jsonb',
				},
			});
			expect(read.extras).toBeUndefined();
			const lines = (await readFile(output, 'utf8')).split('\n');
			expect(
				lines
					.slice(0, 10)
					.map((line) => line.replace(/^( \* (Source|Generated): ).+$/, '$1…')),
			).toEqual([
				'/**',
				' * Auto-generated by: dbsp introspect',
				' * Source: …',
				' * Generated: …',
				' *',
				' * This file is a starting point to complete. `dbsp verify` can report what it',
				' * does not declare, and `dbsp apply` can change or remove it: run `dbsp verify`',
				' * before `dbsp apply`.',
				' */',
				'',
			]);
			expect(lines.slice(10)).toEqual([
				"import { schema } from '@dbsp/core';",
				'',
				'export const dbSchema = schema({',
				'\tnotes: {',
				"\t\tid: { type: 'integer', primaryKey: true } /* from: int4 */,",
				"\t\tbody: 'text' /* from: text */,",
				"\t\tref: 'uuid' /* from: uuid */,",
				"\t\tdata: 'jsonb' /* from: jsonb */,",
				'\t}',
				'}, {',
				'\tnotes: {',
				"\t\tprimaryKey: { name: 'notes_pkey' }",
				'\t}',
				'});',
				'',
				'export default dbSchema;',
				'',
				"export const dbCasing = 'preserve';",
				'',
			]);
		});

		it('declares no type and no CHECK for an adapter that answers nothing', async () => {
			const source = await database(
				'CREATE TABLE $S.notes (id integer PRIMARY KEY, body varchar(10) NOT NULL CHECK (length(body) > 1))',
			);
			const { adapter } = await declared(source);
			const read = await getSchemaFromDb(
				{
					introspect: (options?: IntrospectionOptions) =>
						adapter.introspect(options),
				},
				{ schema: source },
			);
			expect(read.definition).toEqual({
				notes: { id: { type: 'integer', primaryKey: true }, body: 'string' },
			});
			expect(read.constraints).toEqual({
				notes: { primaryKey: { name: 'notes_pkey' } },
			});
		});

		it.each(['file', 'declaration'] as const)(
			'keeps the type and the default of a foreign key column: %s',
			async (route) => {
				const source = await database(`
					CREATE TABLE $S.areas (code varchar(10) PRIMARY KEY);
					CREATE TABLE $S.nodes (
						id smallint PRIMARY KEY,
						up_id smallint DEFAULT 0 REFERENCES $S.nodes ON DELETE SET DEFAULT,
						area_code varchar(10) REFERENCES $S.areas,
						other_code varchar(10) DEFAULT 'a\\b' REFERENCES $S.areas
					);
					CREATE TABLE $S.words (id text PRIMARY KEY);
					CREATE TABLE $S.uses (id integer PRIMARY KEY, word_id text DEFAULT 'a\\b' REFERENCES $S.words)`);
				const before = await columnsOf(source);
				const result = await declared(source);
				expect(result.read.warnings ?? []).toEqual([]);
				expect(await changes(result[route], source)).toEqual([]);
				expect(
					result.read.model
						.getTable('uses')
						?.columns.find(({ name }) => name === 'word_id')?.default,
				).toEqual({ sql: "E'a\\\\b'::text" });
				const pool = await copy(result[route], source);
				expect(await columnsOf(source)).toEqual(before);
				await pool.query(`INSERT INTO "${source}".areas VALUES ('a\\b')`);
				await pool.query(
					`INSERT INTO "${source}".nodes (id, up_id) VALUES (0, NULL), (1, NULL), (2, 1)`,
				);
				await pool.query(`DELETE FROM "${source}".nodes WHERE id = 1`);
				expect(
					(
						await pool.query(
							`SELECT id, up_id FROM "${source}".nodes ORDER BY id`,
						)
					).rows,
				).toEqual([
					{ id: 0, up_id: null },
					{ id: 2, up_id: 0 },
				]);
			},
		);

		it.each(
			(['preserve', 'snake_case'] as const).flatMap((casing) =>
				(['file', 'declaration'] as const).map((route) => ({ casing, route })),
			),
		)(
			'declares the enums, which the copy reads and writes: $casing, $route',
			async ({ casing, route }) => {
				const source = await database(`
					CREATE TYPE $S.user_mood AS ENUM ('sad', 'ok', 'happy');
					CREATE TYPE $S.empty_kind AS ENUM ();
					CREATE TABLE $S.notes (
						id integer PRIMARY KEY, first $S.user_mood NOT NULL,
						second $S.user_mood NOT NULL, list $S.user_mood[] NOT NULL
					)`);
				const result = await declared(source, casing);
				expect(result.read.extras).toEqual({
					enums: { user_mood: ['sad', 'ok', 'happy'] },
				});
				expect(await changes(result[route], source, casing)).toEqual([]);
				await copy(result[route], source, casing);
				const orm = createOrm({
					schema: { ...result.read, model: result[route] },
					adapter: result.adapter,
				});
				await orm
					.insert('notes')
					.values([
						{ id: 1, first: 'ok', second: 'sad', list: ['happy', 'sad'] },
						{ id: 2, first: 'happy', second: 'sad', list: ['ok'] },
					])
					.execute();
				expect(
					await orm.select('notes').where(eq('first', 'ok')).all(),
				).toEqual([{ id: 1, first: 'ok', second: 'sad', list: '{happy,sad}' }]);
				expect(
					await orm
						.select('notes')
						.columns(['id'])
						.where(eq('list', ['ok']))
						.all(),
				).toEqual([{ id: 2 }]);
				// The order of the labels is the one of the source, not of the alphabet.
				expect(
					await orm
						.select('notes')
						.columns(['id'])
						.orderBy('first', 'desc')
						.all(),
				).toEqual([{ id: 2 }, { id: 1 }]);
			},
		);

		it('names an enum that cannot be declared', async () => {
			const source = await database(`
				CREATE TYPE $S.empty_kind AS ENUM ();
				CREATE TYPE $S.tabbed AS ENUM (E'a\\tb');
				CREATE TABLE $S.notes (id integer PRIMARY KEY, kind $S.empty_kind, tab $S.tabbed)`);
			const { read, file } = await declared(source);
			const boundTo = {
				schema: source,
				uses: [
					{
						table: 'notes',
						type: 'kind',
						objects: [`type ${source}.empty_kind`],
					},
					{ table: 'notes', type: 'tab', objects: [`type ${source}.tabbed`] },
				],
			};
			expect(read.extras).toEqual({ boundTo });
			expect(file.boundTo).toEqual(boundTo);
			expect(file.enums).toBeUndefined();
			expect([...(read.model.enums?.keys() ?? [])]).toEqual(['tabbed']);
			expect(read.warnings).toEqual([
				'Enum "tabbed" is left out of the schema: the DDL emitter rejected it: Invalid enum value: contains control characters (only printable characters allowed). A comparison with this schema proposes to remove it.',
				`Type "${source}.empty_kind" is not created by the DDL of this schema: it must exist before the tables that use it.`,
				`Type "${source}.tabbed" is not created by the DDL of this schema: it must exist before the tables that use it.`,
			]);
		});

		const CHECKS = `
			CREATE TABLE $S.items (
				id integer PRIMARY KEY, code text, "userName" text, state text, line text, n integer,
				CONSTRAINT c_digits CHECK (code ~ '^\\d+$'),
				CONSTRAINT c_name CHECK ("userName" <> 'O''B'),
				CONSTRAINT c_state CHECK (state IN ('a', 'b')),
				CONSTRAINT c_line CHECK (line <> E'a\\nb'),
				CONSTRAINT "AmountCheck" CHECK (n > 0)
			)`;

		it.each(['file', 'declaration'] as const)(
			'declares the CHECK constraints, which the copy enforces: %s',
			async (route) => {
				const source = await database(CHECKS);
				const result = await declared(source);
				expect(result.read.warnings).toBeUndefined();
				expect(await changes(result[route], source)).toEqual([]);
				const pool = await copy(result[route], source);
				const insert = (column: string, value: unknown) =>
					pool.query(
						`INSERT INTO "${source}".items (id, "${column}") VALUES ((SELECT count(*) FROM "${source}".items), $1)`,
						[value],
					);
				for (const [column, good, bad, constraint] of [
					['code', '12', '1d', 'c_digits'],
					['userName', 'OB', "O'B", 'c_name'],
					['state', 'a', 'c', 'c_state'],
					['line', 'ab', 'a\nb', 'c_line'],
					['n', 1, 0, 'AmountCheck'],
				] as const) {
					await insert(column, good);
					await expect(insert(column, bad)).rejects.toMatchObject({
						code: '23514',
						constraint,
					});
				}
			},
		);

		it('leaves out a CHECK with a name that the casing does not give back', async () => {
			const source = await database(CHECKS);
			const { read, file, declaration } = await declared(source, 'snake_case');
			expect(read.warnings?.filter((text) => text.startsWith('CHECK'))).toEqual(
				[
					'CHECK constraint "AmountCheck" on table "items" is left out of the schema: dbCasing "snake_case" does not give back its name. A comparison with this schema proposes to remove it.',
					'CHECK constraint "c_name" on table "items" is left out of the schema: dbCasing "snake_case" does not give back the name of column "userName". A comparison with this schema proposes to remove it.',
				],
			);
			for (const model of [file, declaration])
				expect(
					model.getTable('items')?.checkConstraints?.map(({ name }) => name),
				).toEqual(['c_digits', 'c_line', 'c_state']);
		});

		it.each(['file', 'declaration'] as const)(
			'names the attributes of a CHECK that a schema cannot declare: %s',
			async (route) => {
				const source = await database(`
					CREATE TABLE $S.items (id integer PRIMARY KEY, n integer,
						CONSTRAINT c_alone CHECK (n < 100) NO INHERIT,
						CONSTRAINT c_idle CHECK (n < 50) NOT ENFORCED);
					ALTER TABLE $S.items ADD CONSTRAINT c_later CHECK (n <> 7) NOT VALID,
						ADD CONSTRAINT c_both CHECK (n <> 8) NO INHERIT NOT VALID`);
				const result = await declared(source);
				expect(result.read.warnings).toEqual([
					'CHECK constraint "c_alone" on table "items" is left out of the schema: it is NO INHERIT, which a schema cannot declare. A comparison with this schema proposes to remove it.',
					'CHECK constraint "c_both" on table "items" is left out of the schema: it is NO INHERIT, which a schema cannot declare. A comparison with this schema proposes to remove it.',
					'CHECK constraint "c_idle" on table "items" is left out of the schema: it is NOT ENFORCED, which a schema cannot declare. A comparison with this schema proposes to remove it.',
					'CHECK constraint "c_later" on table "items" is NOT VALID in the database, which a schema cannot declare. A comparison with this schema proposes to validate it.',
				]);
				expect(result[route].getTable('items')?.checkConstraints).toEqual([
					{ name: 'c_later', expression: 'CHECK ((n <> 7))' },
				]);
				expect((await changes(result[route], source)).sort()).toEqual([
					'Drop CHECK constraint "c_alone"',
					'Drop CHECK constraint "c_both"',
					'Drop CHECK constraint "c_idle"',
					'Validate CHECK constraint "c_later"',
				]);
			},
		);

		it('names a CHECK constraint and an enum with a name that the DDL refuses', async () => {
			const source = await database(`
				CREATE TYPE $S."my mood" AS ENUM ('a');
				CREATE TABLE $S.items (id integer PRIMARY KEY, mood $S."my mood",
					CONSTRAINT "is positive" CHECK (id > 0), CONSTRAINT c_text CHECK (id <> length('a;b--c')))`);
			const { read, file } = await declared(source);
			expect(file.getTable('items')?.checkConstraints).toEqual([
				{
					name: 'c_text',
					expression: "CHECK ((id <> length('a;b--c'::text)))",
				},
			]);
			expect(file.enums).toBeUndefined();
			expect(read.extras).toEqual({
				boundTo: {
					schema: source,
					uses: [
						{
							table: 'items',
							type: 'mood',
							objects: [`type ${source}."my mood"`],
						},
					],
				},
			});
			const refused = (name: string) =>
				`is left out of the schema: the DDL emitter rejected it: Invalid alias identifier "${name}": contains invalid characters (only letters, digits, underscore, and $ allowed). A comparison with this schema proposes to remove it.`;
			expect(read.warnings).toEqual([
				`Enum "my mood" ${refused('my mood')}`,
				`Type "${source}.\\"my mood\\"" is not created by the DDL of this schema: it must exist before the tables that use it.`,
				`CHECK constraint "is positive" on table "items" ${refused('is positive')}`,
			]);
		});

		it('names a type that an adapter refuses to write', async () => {
			const source = await database(
				'CREATE TABLE $S.notes (id integer PRIMARY KEY, body varchar(10) NOT NULL)',
			);
			const { adapter } = await declared(source);
			const read = await getSchemaFromDb(
				{
					introspect: (options?: IntrospectionOptions) =>
						adapter.introspect(options),
					schemaTranslation: {
						columnType: ({ name }: { name: string }) =>
							name === 'body' ? { refusal: 'no such type here' } : {},
					},
				},
				{ schema: source },
			);
			expect(read.definition).toEqual({
				notes: { id: { type: 'integer', primaryKey: true }, body: 'string' },
			});
			expect(read.warnings).toEqual([
				'Column "body" of table "notes" has type "character varying(10)", which the schema does not declare because the DDL emitter rejected it: no such type here. The DDL of this schema gives it another type.',
			]);
		});

		it('keeps in the file a CHECK on a column that the role cannot select, and leaves it out of the constraints of getSchemaFromDb', async () => {
			const source = await database(`
				CREATE TABLE $S.items (id integer PRIMARY KEY, n integer, secret integer,
					CONSTRAINT c_n CHECK (n > 0), CONSTRAINT c_secret CHECK (secret > n),
					CONSTRAINT c_row CHECK (to_jsonb(items) ->> 'secret' <> '7'))`);
			const url = await readerOf(source, ['(id, n) ON items']);
			const reader = new Pool({ connectionString: url });
			try {
				const command = await introspectInto(source, [], url);
				expect(command.result.status).toBe(0);
				expect(command.result.stdout).toContain(
					'Table "items" has columns this role cannot select: "secret"',
				);
				expect(command.result.stdout).not.toContain(
					'is left out of the schema',
				);
				for (const name of ['c_n', 'c_secret', 'c_row'])
					expect(command.written).toContain(`name: '${name}'`);
				expect(
					(await loadSchema(command.output)).model.getTable('items')
						?.checkConstraints,
				).toEqual([
					{ name: 'c_n', expression: 'CHECK ((n > 0))' },
					{
						name: 'c_row',
						expression:
							"CHECK (((to_jsonb(items.*) ->> 'secret'::text) <> '7'::text))",
					},
					{ name: 'c_secret', expression: 'CHECK ((secret > n))' },
				]);
				const read = await getSchemaFromDb(
					createPgAdapter(reader, { schemaName: source }),
					{ schema: source },
				);
				expect(read.constraints).toEqual({
					items: { checkConstraints: [{ name: 'c_n', expression: '(n > 0)' }] },
				});
				expect(
					read.warnings?.filter((text) => text.startsWith('CHECK')),
				).toEqual([
					'CHECK constraint "c_row" on table "items" is left out of the schema: column "secret" was not read, and the role of the connection needs a privilege on it. A comparison with this schema proposes to remove it.',
					'CHECK constraint "c_secret" on table "items" is left out of the schema: column "secret" was not read, and the role of the connection needs a privilege on it. A comparison with this schema proposes to remove it.',
				]);
			} finally {
				await reader.end();
			}
		});

		it.each(
			(['preserve', 'snake_case'] as const).flatMap((casing) =>
				(['file', 'declaration'] as const).map((route) => ({ casing, route })),
			),
		)(
			'declares the options of a standalone sequence: $casing, $route',
			async ({ casing, route }) => {
				const source = await database(`
					CREATE TABLE $S.notes (id integer PRIMARY KEY);
					CREATE SEQUENCE $S.invoice_seq START 5 INCREMENT 3 MINVALUE 2 MAXVALUE 9007199254740993 CYCLE;
					CREATE SEQUENCE $S.plain`);
				const result = await declared(source, casing);
				expect(result.read.extras?.sequences?.plain).toEqual({
					startWith: '1',
					incrementBy: '1',
					minValue: '1',
					maxValue: '9223372036854775807',
					cycle: false,
				});
				expect(await changes(result[route], source, casing)).toEqual([]);
				const pool = await copy(result[route], source, casing);
				expect(
					(
						await pool.query(
							`SELECT sequencename::text AS name, start_value::text AS start,
							        increment_by::text AS increment, min_value::text AS min,
							        max_value::text AS max, cycle
							   FROM pg_sequences WHERE schemaname = $1 ORDER BY 1`,
							[source],
						)
					).rows,
				).toEqual([
					{
						name: 'invoice_seq',
						start: '5',
						increment: '3',
						min: '2',
						max: '9007199254740993',
						cycle: true,
					},
					{
						name: 'plain',
						start: '1',
						increment: '1',
						min: '1',
						max: '9223372036854775807',
						cycle: false,
					},
				]);
			},
		);

		it.each(['file', 'declaration'] as const)(
			'leaves out a sequence with a name that the DDL refuses: %s',
			async (route) => {
				const source = await database(
					'CREATE TABLE $S.notes (id integer PRIMARY KEY); CREATE SEQUENCE $S."Invoice Seq"',
				);
				const result = await declared(source);
				expect(result.read.warnings).toEqual([
					'Sequence "Invoice Seq" is left out of the schema: the DDL emitter rejected it: Invalid table identifier "Invoice Seq": contains invalid characters (only letters, digits, underscore, and $ allowed). A comparison with this schema proposes to remove it.',
				]);
				expect(await changes(result[route], source)).toEqual([
					'Drop sequence "Invoice Seq"',
				]);
				await copy(result[route], source);
				expect((await columnsOf(source)).map(({ name }) => name)).toEqual([
					'notes.id',
				]);
			},
		);

		it('declares a CHECK on the whole row or on tableoid', async () => {
			const source = await database(`
				CREATE TABLE $S.items (id integer PRIMARY KEY, n integer,
					CONSTRAINT c_oid CHECK (tableoid <> 0::oid),
					CONSTRAINT c_row CHECK (to_jsonb(items) ->> 'n' <> '7'))`);
			const { read, file } = await declared(source);
			expect(read.warnings).toBeUndefined();
			expect(await changes(file, source)).toEqual([]);
			const pool = await copy(file, source);
			await expect(
				pool.query(`INSERT INTO "${source}".items VALUES (1, 7)`),
			).rejects.toMatchObject({ code: '23514', constraint: 'c_row' });
			expect(
				(
					await pool.query(
						`SELECT conname::text AS name FROM pg_constraint
						  WHERE connamespace = $1::regnamespace AND contype = 'c' ORDER BY 1`,
						[`"${source}"`],
					)
				).rows,
			).toEqual([{ name: 'c_oid' }, { name: 'c_row' }]);
		});

		it('leaves out a CHECK on the whole row of a table that the casing renames', async () => {
			const source = await database(`
				CREATE TABLE $S."Invoice" (id integer PRIMARY KEY, state text,
					CONSTRAINT c_row CHECK (to_jsonb("Invoice") ->> 'state' <> 'x'),
					CONSTRAINT c_state CHECK (state <> 'y'));
				ALTER TABLE $S."Invoice" ADD CONSTRAINT c_later CHECK (state <> 'z') NOT VALID`);
			const { read, file, declaration } = await declared(source, 'snake_case');
			for (const model of [file, declaration])
				expect(
					model.getTable('Invoice')?.checkConstraints?.map(({ name }) => name),
				).toEqual(['c_later', 'c_state']);
			expect(read.warnings?.filter((text) => text.startsWith('CHECK'))).toEqual(
				[
					'CHECK constraint "c_later" on table "Invoice" is NOT VALID in the database, which a schema cannot declare.',
					'CHECK constraint "c_row" on table "Invoice" is left out of the schema: it uses the whole row, and dbCasing "snake_case" does not give back the name of the table.',
				],
			);
			await copy(file, source, 'snake_case');
			expect((await columnsOf(source)).map(({ name }) => name)).toEqual([
				'invoice.id',
				'invoice.state',
			]);
		});

		it('tells an enum of another schema from the one of the same name', async () => {
			const other = await database("CREATE TYPE $S.mood AS ENUM ('far')");
			const source = await database(`
				CREATE TYPE $S.mood AS ENUM ('near');
				CREATE TABLE $S.notes (id integer PRIMARY KEY, near $S.mood, far "${other}".mood)`);
			const before = await columnsOf(source);
			const { read, file } = await declared(source);
			expect(read.extras).toEqual({ enums: { mood: ['near'] } });
			expect(read.warnings).toEqual([
				`Type "${other}.mood" is not created by the DDL of this schema: it must exist before the tables that use it.`,
			]);
			await copy(file, source);
			expect(await columnsOf(source)).toEqual(before);
		});

		it('names a type and a CHECK expression that the DDL refuses', async () => {
			const source = await database(`
				CREATE DOMAIN $S."rate--old" AS integer;
				CREATE FUNCTION $S.differs(integer, integer) RETURNS boolean IMMUTABLE LANGUAGE sql RETURN $1 <> $2;
				CREATE OPERATOR $S.*/ (LEFTARG = integer, RIGHTARG = integer, FUNCTION = $S.differs);
				CREATE TABLE $S.notes (id integer PRIMARY KEY, rate $S."rate--old",
					CONSTRAINT c_id CHECK (id OPERATOR($S.*/) 0))`);
			const { read, file } = await declared(source);
			expect(
				read.warnings?.map((text) =>
					text.slice(0, text.indexOf('rejected it')),
				),
			).toEqual([
				'Column "rate" of table "notes" has type "\\"rate--old\\"", which the schema does not declare because the DDL emitter ',
				'CHECK constraint "c_id" on table "notes" is left out of the schema: the DDL emitter ',
			]);
			expect(read.constraints).toEqual({
				notes: { primaryKey: { name: 'notes_pkey' } },
			});
			await copy(file, source);
			expect((await columnsOf(source)).map(({ type }) => type)).toEqual([
				'integer',
				'integer',
			]);
		});

		it('gives verify a file without a difference', async () => {
			const source = await database(`
				CREATE TYPE $S.mood AS ENUM ('sad', 'ok');
				CREATE SEQUENCE $S.invoice_seq START 5 INCREMENT 3 MAXVALUE 9007199254740993 CYCLE;
				CREATE SEQUENCE $S.plain;
				CREATE TABLE $S.notes (id integer PRIMARY KEY, mood $S.mood, moods $S.mood[], user_code varchar(3), line text,
					CONSTRAINT c_code CHECK (user_code ~ '^\\d+$'), CONSTRAINT c_name CHECK (line <> 'O''B'),
					CONSTRAINT c_line CHECK (line <> E'a\\nb'), CONSTRAINT c_mood CHECK (mood IN ('sad', 'ok')))`);
			const { output } = await declared(source, 'snake_case');
			const answer = executeCli(dirname(output), [
				'verify',
				'--db',
				process.env.DATABASE_URL as string,
				'--schema',
				output,
				'--schema-name',
				source,
				'--json',
			]);
			expect(JSON.parse(answer.stdout).issues).toEqual([]);
			expect(answer.status).toBe(0);
		});

		it('names once a missing type that the columns use with several modifiers', async () => {
			const type = `
				CREATE TYPE $S.amount;
				CREATE FUNCTION $S.amount_in(cstring, oid, integer) RETURNS $S.amount AS 'numeric_in' LANGUAGE internal IMMUTABLE STRICT;
				CREATE FUNCTION $S.amount_out($S.amount) RETURNS cstring AS 'numeric_out' LANGUAGE internal IMMUTABLE STRICT;
				CREATE TYPE $S.amount (INPUT = $S.amount_in, OUTPUT = $S.amount_out, LIKE = numeric,
					TYPMOD_IN = numerictypmodin, TYPMOD_OUT = numerictypmodout);`;
			const source = await database(
				`${type} CREATE TABLE $S.notes (id integer PRIMARY KEY, a $S.amount(5,2), b $S.amount(8,3), c $S.amount(8,3)[])`,
			);
			const before = await columnsOf(source);
			const { read, file } = await declared(source);
			expect(read.warnings).toEqual([
				`Type "${source}.amount" is not created by the DDL of this schema: it must exist before the tables that use it.`,
			]);
			await copy(file, source, 'preserve', type);
			expect(await columnsOf(source)).toEqual(before);
		});

		it('declares objects of every kind together, and keeps in the model those left out', async () => {
			const source = await database(`
				CREATE TYPE $S."Kind" AS ENUM ('b', 'a');
				CREATE SEQUENCE $S.numbers;
				CREATE SEQUENCE $S."LeftOut";
				CREATE TABLE $S.notes (id integer PRIMARY KEY, kind $S."Kind", code varchar(3),
					CONSTRAINT c_code CHECK (code <> 'x'), CONSTRAINT "LeftOut" CHECK (id > 0))`);
			const { read, file, declaration } = await declared(source, 'snake_case');
			expect(Object.keys(read.extras ?? {})).toEqual(['enums', 'sequences']);
			expect(read.extras?.enums).toEqual({ Kind: ['b', 'a'] });
			for (const model of [file, declaration]) {
				expect(model.enums).toEqual(declaration.enums);
				expect(model.sequences).toEqual(declaration.sequences);
				expect(model.getTable('notes')).toEqual(declaration.getTable('notes'));
				expect((await changes(model, source, 'snake_case')).sort()).toEqual([
					'Drop CHECK constraint "LeftOut"',
					'Drop sequence "LeftOut"',
				]);
			}
			expect([...(read.model.sequences?.keys() ?? [])]).toContain('LeftOut');
			expect(
				read.model.getTable('notes')?.checkConstraints?.map(({ name }) => name),
			).toEqual(['LeftOut', 'c_code']);
		});

		it('gives the commands the names of an export with --db-casing preserve (#1790)', async () => {
			const source = await database(
				`CREATE TABLE $S."Employees" (id integer PRIMARY KEY, "areaCode" integer NOT NULL, area_code integer)`,
			);
			const { output } = await introspectInto(source, [
				'--db-casing',
				'preserve',
			]);
			const run = (file: string, ...casing: string[]) =>
				executeCli(dirname(output), [
					'generate',
					'ddl',
					'--schema',
					file,
					'--schema-name',
					'copy',
					...casing,
				]);
			const generate = (...casing: string[]) => {
				const answer = run(output, ...casing);
				expect(answer.status).toBe(0);
				return answer.stdout.trim();
			};
			const table = (name: string, area: string) =>
				`CREATE TABLE "copy"."${name}" (\n  "id" INTEGER NOT NULL,\n  "${area}" INTEGER NOT NULL,\n  "area_code" INTEGER,\n  CONSTRAINT "Employees_pkey" PRIMARY KEY ("id")\n);`;
			expect(generate()).toBe(table('Employees', 'areaCode'));
			expect(generate('--casing', 'none')).toBe(generate());
			// The option wins over the file: both columns become area_code.
			expect(run(output, '--casing', 'snake').status).not.toBe(0);
			const script = output.replace(/\.ts$/, '.js');
			await writeFile(script, await readFile(output));
			// Node.js alone, without a loader for TypeScript.
			const dbCasing = JSON.parse(
				execFileSync(
					process.execPath,
					[
						'--input-type=module',
						'--eval',
						`console.log(JSON.stringify((await import(${JSON.stringify(pathToFileURL(script).href)})).dbCasing))`,
					],
					{ encoding: 'utf8', cwd: dirname(output) },
				),
			);
			expect(dbCasing).toBe('preserve');
		});

		it('gives the DDL of the command the types, enums, CHECK constraints and sequences', async () => {
			const source = await database(`
				CREATE TYPE $S.mood AS ENUM ('sad', 'ok');
				CREATE SEQUENCE $S.numbers START 5;
				CREATE TABLE $S.notes (id integer PRIMARY KEY, mood $S.mood, code varchar(3) CONSTRAINT c_code CHECK (code <> 'x'))`);
			const { output } = await declared(source);
			const ddl = join(dirname(output), 'copy.sql');
			await generateCommand.parseAsync(
				['ddl', '--schema', output, '--schema-name', source, '--out', ddl],
				{ from: 'user' },
			);
			const sql = await readFile(ddl, 'utf8');
			const before = await columnsOf(source);
			const pool = await getTestPool();
			await pool.query(
				`DROP SCHEMA "${source}" CASCADE; CREATE SCHEMA "${source}"`,
			);
			await pool.query(sql);
			expect(await columnsOf(source)).toEqual(before);
			expect(
				(
					await pool.query(
						`SELECT conname::text AS name FROM pg_constraint
						  WHERE connamespace = $1::regnamespace AND contype = 'c'`,
						[`"${source}"`],
					)
				).rows,
			).toEqual([{ name: 'c_code' }]);
			expect(
				(await pool.query(`SELECT nextval('"${source}".numbers') AS value`))
					.rows,
			).toEqual([{ value: '5' }]);
		});

		it('leaves out of the file a sequence that the casing renames', async () => {
			const source = await database(
				'CREATE TABLE $S.notes (id integer PRIMARY KEY); CREATE SEQUENCE $S."InvoiceSeq" START 7; CREATE SEQUENCE $S.invoice_seq START 3',
			);
			const print = vi.spyOn(console, 'log').mockImplementation(() => {});
			onTestFinished(() => print.mockRestore());
			const { model } = await exportCatalog(source, 'snake_case');
			const printed = print.mock.calls.flat().join('\n');
			print.mockRestore();
			expect([...(model.sequences?.keys() ?? [])]).toEqual(['invoiceSeq']);
			expect(model.sequences?.get('invoiceSeq')?.startWith).toBe('3');
			expect(printed).toContain(
				'Sequence "InvoiceSeq" is left out of the schema: dbCasing "snake_case" does not give back its name. A comparison with this schema proposes to remove it.',
			);
		});

		it.each([
			{ kind: 'enums', sql: "CREATE TYPE $S.__proto__ AS ENUM ('a')" },
			{ kind: 'sequences', sql: 'CREATE SEQUENCE $S.__proto__' },
		] as const)(
			'writes one of the $kind named __proto__',
			async ({ kind, sql }) => {
				const { file } = await declared(
					await database(
						`CREATE TABLE $S.notes (id integer PRIMARY KEY); ${sql}`,
					),
				);
				expect([...(file[kind]?.keys() ?? [])]).toEqual(['__proto__']);
			},
		);

		it('writes a table named __proto__ with its CHECK constraint', async () => {
			const { file } = await declared(
				await database(
					'CREATE TABLE $S.__proto__ (id integer PRIMARY KEY, CONSTRAINT c_id CHECK (id > 0))',
				),
			);
			expect(
				file.getTable('__proto__')?.checkConstraints?.map(({ name }) => name),
			).toEqual(['c_id']);
		});
	});

	describe('a copy that uses nothing of its source (#2104)', () => {
		type Casing = 'preserve' | 'snake_case';
		const url = () => process.env.DATABASE_URL as string;

		async function database(sql: string) {
			const source = await emptySchema();
			await (await getTestPool()).query(sql.replaceAll('$S', `"${source}"`));
			return source;
		}

		async function run(sql: string) {
			return (await (await getTestPool()).query(sql)).rows;
		}

		async function exported(source: string, casing: Casing = 'preserve') {
			const pool = new Pool({ connectionString: url() });
			onTestFinished(() => pool.end());
			const read = await getSchemaFromDb(
				createPgAdapter(pool, { schemaName: source, dbCasing: casing }),
				{ schema: source },
			);
			const print = vi.spyOn(console, 'log').mockImplementation(() => {});
			onTestFinished(() => print.mockRestore());
			const { model, output } = await exportCatalog(source, casing);
			print.mockRestore();
			const declaration = schema(
				read.definition,
				read.constraints,
				undefined,
				read.extras,
			).model;
			return { pool, read, output, file: model, declaration };
		}

		const physical = (model: ModelIR, target: string, casing: Casing) =>
			createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: target,
				dbCasing: casing,
				fkAutoIndex: false,
			});

		async function changes(
			model: ModelIR,
			target: string,
			casing: Casing = 'preserve',
			pool?: Pool,
		) {
			const diff = await comparePgDatabaseSchema(
				createPgAdapter(pool ?? (await getTestPool()), {
					schemaName: target,
					dbCasing: casing,
				}),
				physical(model, target, casing),
				{ ignoreUnmanagedExtensions: true },
			);
			return diff.changes.map(({ details }) => details);
		}

		async function create(model: ModelIR, target: string, casing: Casing) {
			for (const statement of schemaStatements(
				generateDDL(physical(model, target, casing)),
			))
				await run(statement);
		}

		const people = (badge: string) => `
			CREATE TYPE $S.mood AS ENUM ('sad', 'O''B', 'a\\b', 'ok');
			CREATE TYPE $S.text AS ENUM ('x', 'y');
			CREATE SEQUENCE $S."${badge}" START 41;
			CREATE TABLE $S.moods (mood $S.mood PRIMARY KEY);
			CREATE TABLE $S.badges (id bigint PRIMARY KEY);
			CREATE TABLE $S.people (
				id integer PRIMARY KEY,
				"${badge}" bigint NOT NULL DEFAULT nextval('$S."${badge}"'),
				badge_ref bigint DEFAULT nextval('$S."${badge}"') REFERENCES $S.badges,
				first $S.mood NOT NULL DEFAULT 'sad',
				quoted $S.mood NOT NULL DEFAULT 'O''B',
				past $S.mood[],
				tags text[],
				words $S.text[],
				mood_ref $S.mood DEFAULT 'a\\b' REFERENCES $S.moods,
				CONSTRAINT c_id CHECK (id > 0)
			);`;

		it.each(
			(['preserve', 'snake_case'] as const).flatMap((casing) =>
				(['file', 'declaration'] as const).map((route) => ({ casing, route })),
			),
		)(
			'keeps its columns and its numbers after the source is dropped: $casing, $route',
			async ({ casing, route }) => {
				const badge = casing === 'preserve' ? 'badgeNo' : 'badge_no';
				const source = await database(people(badge));
				const target = await emptySchema();
				const result = await exported(source, casing);
				const model = result[route];
				expect(result.read.extras?.boundTo).toBeUndefined();
				expect(result.read.warnings).toBeUndefined();
				await create(model, target, casing);
				expect(await changes(model, target, casing)).toEqual([]);
				expect(await changes(model, source, casing)).toEqual([]);
				const ref = casing === 'preserve' ? 'badge_ref' : 'badgeRef';
				const moodRef = casing === 'preserve' ? 'mood_ref' : 'moodRef';
				const row = (id: number, badgeNo: bigint, reference: bigint) => ({
					id,
					badgeNo,
					[ref]: reference,
					first: 'sad',
					quoted: "O'B",
					past: '{ok,sad}',
					tags: ['t'],
					words: '{y}',
					[moodRef]: 'a\\b',
				});
				const orm = createOrm({
					schema: { ...result.read, model },
					adapter: createPgAdapter(result.pool, {
						schemaName: target,
						dbCasing: casing,
					}),
				});
				const insert = (id: number) =>
					orm
						.insert('people')
						.values([{ id, past: ['ok', 'sad'], tags: ['t'], words: ['y'] }])
						.execute();
				await run(`INSERT INTO "${target}".moods VALUES (E'a\\\\b')`);
				await run(
					`INSERT INTO "${target}".badges SELECT generate_series(41, 46)`,
				);
				await insert(1);
				await run(`DROP SCHEMA "${source}" CASCADE`);
				await insert(2);
				expect(await orm.select('people').orderBy('id').all()).toEqual([
					row(1, 41n, 42n),
					row(2, 43n, 44n),
				]);
				expect(
					await orm
						.select('people')
						.columns(['id'])
						.where(eq('words', ['y']))
						.orderBy('id')
						.all(),
				).toEqual([{ id: 1 }, { id: 2 }]);
				expect(await changes(model, target, casing)).toEqual([]);
			},
		);

		it('reads a declared enum through a binding, and holds none in a cursor', async () => {
			const target = await emptySchema();
			const { model } = schema(
				{
					votes: {
						id: { type: 'integer', primaryKey: true },
						moods: { type: 'string', dbType: { enum: 'mood', array: true } },
						rank: { type: 'string', dbType: { enum: 'int4' } },
					},
				},
				undefined,
				undefined,
				{ enums: { mood: ['sad', 'ok'], int4: ['01', '1', '2'] } },
			);
			await create(model, target, 'preserve');
			await run(
				`INSERT INTO "${target}".votes VALUES (1, '{ok,sad}', '01'), (2, '{}', '1'), (3, '{sad}', '2')`,
			);
			const pool = new Pool({ connectionString: url() });
			onTestFinished(() => pool.end());
			const orm = createOrm({
				schema: { model } as never,
				adapter: createPgAdapter(pool, { schemaName: target }),
			});
			expect(
				await orm.nql`votes | where id = 1 | select moods | bind saved
saved | select moods`.all(),
			).toEqual(await orm.nql`votes | where id = 1 | select moods`.all());
			// No cursor holds an enum: a label is not the value of the type that has its name.
			await expect(
				orm.select('votes').orderBy('rank').cursorPaginate({ limit: 1 }),
			).rejects.toThrow("No exact cursor transport for 'rank'");
		});

		it('does not use what the database said of a default that was changed', async () => {
			const source = await database(people('badgeNo'));
			const { file } = await exported(source);
			const adapter = await createPgsqlAdapterForSchema(source);
			const model = await adapter.introspect({ schema: source });
			const changed = (name: string, value: object | undefined) => {
				const tables = new Map(model.tables);
				const table = model.getTable('people')!;
				tables.set('people', {
					...table,
					columns: table.columns.map((column) =>
						column.name === name ? { ...column, default: value } : column,
					),
				});
				return Object.assign(
					Object.create(Object.getPrototypeOf(model)),
					model,
					{ tables },
				);
			};
			const kinds = (declared: ModelIR, live: ModelIR) =>
				compareSchemata(
					physical(declared, source, 'preserve'),
					physical(live, source, 'preserve'),
				).changes.map(({ kind, column }) => ({ kind, column }));
			expect(kinds(file, model)).toEqual([]);
			expect(kinds(model, model)).toEqual([]);
			for (const column of ['badgeNo', 'first'])
				for (const value of [undefined, { sql: '7' }])
					for (const declared of [file, model])
						expect(kinds(declared, changed(column, value))).toEqual([
							{ kind: 'alter_column_default', column },
						]);
		});

		it('sees that a kept link and the sequence of the copy are two sequences', async () => {
			const sql = `CREATE SEQUENCE $S.badge;
				CREATE TABLE $S.people (id integer PRIMARY KEY, badge bigint DEFAULT nextval('$S.badge'));`;
			const [source, target] = [await database(sql), await database(sql)];
			const read = async (name: string) => {
				const { boundTo: _handled, ...model } = await (
					await createPgsqlAdapterForSchema(name)
				).introspect({ schema: name });
				return physical(model as never, target, 'preserve');
			};
			expect(
				compareSchemata(await read(source), await read(target)).changes.map(
					({ kind, column }) => ({ kind, column }),
				),
			).toEqual([{ kind: 'alter_column_default', column: 'badge' }]);
		});

		it('tells apart two sequences that PostgreSQL prints with one name', async () => {
			const source = await database(
				'CREATE TABLE $S.people (id integer PRIMARY KEY, badge bigint)',
			);
			const seen: ModelIR[] = [];
			for (let index = 0; index < 2; index++) {
				const library = await database('CREATE SEQUENCE $S.badge');
				await run(
					`ALTER TABLE "${source}".people ALTER badge SET DEFAULT nextval('"${library}".badge')`,
				);
				const pool = new Pool({
					connectionString: url(),
					options: `-c search_path=${library}`,
				});
				onTestFinished(() => pool.end());
				const { boundTo: _handled, ...model } = await createPgAdapter(pool, {
					schemaName: source,
				}).introspect({ schema: source });
				seen.push(model as never);
			}
			expect(
				seen.map((model) => model.tables.get('people')?.columns[1]?.default),
			).toEqual([
				{ sql: "nextval('badge'::regclass)" },
				{ sql: "nextval('badge'::regclass)" },
			]);
			expect(
				compareSchemata(
					physical(seen[0]!, source, 'preserve'),
					physical(seen[1]!, source, 'preserve'),
				).changes.map(({ kind, column }) => ({ kind, column })),
			).toEqual([{ kind: 'alter_column_default', column: 'badge' }]);
		});

		it('keeps a default in SQL that has a property more', () => {
			const { model } = schema({
				notes: {
					id: { type: 'integer', primaryKey: true },
					n: {
						type: 'integer',
						default: { sql: '7', sequence: 'note' } as never,
					},
				},
			});
			expect(
				generateDDL(physical(model as never, 'hr2', 'preserve')).join('\n'),
			).toContain('"n" INTEGER NOT NULL DEFAULT 7');
		});

		it('lists a default that names its own table, and no domain that the SQL does not name', async () => {
			const source = await database(
				`CREATE DOMAIN $S.rating AS text;
				CREATE DOMAIN $S.kind AS regtype;
				CREATE TABLE $S.notes (id integer PRIMARY KEY, r $S.rating DEFAULT 'rating', own regclass,
					k $S.kind DEFAULT '$S.kind'::regtype, c $S.rating DEFAULT lower('a'::$S.rating),
					CONSTRAINT c_row CHECK (notes IS DISTINCT FROM NULL));
				ALTER TABLE $S.notes ALTER own SET DEFAULT '$S.notes'::regclass`,
			);
			const { read } = await exported(source);
			expect(read.extras?.boundTo?.uses).toEqual([
				{ table: 'notes', default: 'c', objects: [`type ${source}.rating`] },
				{ table: 'notes', default: 'k', objects: [`type ${source}.kind`] },
				{ table: 'notes', default: 'own', objects: [`table ${source}.notes`] },
				{ table: 'notes', type: 'c', objects: [`type ${source}.rating`] },
				{ table: 'notes', type: 'k', objects: [`type ${source}.kind`] },
				{ table: 'notes', type: 'r', objects: [`type ${source}.rating`] },
			]);
		});

		it('takes no number from the sequence of its source', async () => {
			const source = await database(people('badgeNo'));
			const target = await emptySchema();
			const { file } = await exported(source);
			await create(file, target, 'preserve');
			await run(
				`INSERT INTO "${target}".badges SELECT generate_series(41, 46)`,
			);
			await run(`INSERT INTO "${target}".moods VALUES (E'a\\\\b')`);
			await run(`INSERT INTO "${target}".people (id) VALUES (1)`);
			expect(
				await run(`SELECT last_value, is_called FROM "${source}"."badgeNo"`),
			).toEqual([{ last_value: '41', is_called: false }]);
			expect(
				await run(`SELECT last_value, is_called FROM "${target}"."badgeNo"`),
			).toEqual([{ last_value: '42', is_called: true }]);
		});

		it('writes the names of the file, without its schema', async () => {
			const source = await database(people('badgeNo'));
			const { read, output } = await exported(source);
			expect(read.definition.people).toMatchObject({
				badgeNo: { type: 'bigint', default: { sequence: 'badgeNo' } },
				first: { type: 'string', dbType: { enum: 'mood' }, default: 'sad' },
				quoted: { type: 'string', dbType: { enum: 'mood' }, default: "O'B" },
				past: { type: 'string', dbType: { enum: 'mood', array: true } },
				words: { type: 'string', dbType: { enum: 'text', array: true } },
			});
			expect(read.definition.people?.badge_ref).toMatchObject({
				options: { default: { sequence: 'badgeNo' } },
			});
			expect(read.definition.people?.mood_ref).toMatchObject({
				options: { dbType: { enum: 'mood' }, default: 'a\\b' },
			});
			const text = await readFile(output, 'utf8');
			expect(
				text
					.split('\n')
					.filter((line) => line.includes(source) && !line.startsWith(' * ')),
			).toEqual([]);
			await typecheckExport(output, 'export const used = dbSchema;');
		});

		it('compares a label and a sequence without a temporary table', async () => {
			const source = await database(people('badgeNo'));
			const { file, read } = await exported(source);
			const reader = await readerOf(source, [
				' ON people',
				' ON moods',
				' ON badges',
			]);
			await run(
				`GRANT SELECT ON SEQUENCE "${source}"."badgeNo" TO "${source}_reader";
				 GRANT REFERENCES ON ALL TABLES IN SCHEMA "${source}" TO "${source}_reader"`,
			);
			const [{ name }] = (await run(
				'SELECT quote_ident(current_database()) AS name',
			)) as [{ name: string }];
			await run(`REVOKE TEMPORARY ON DATABASE ${name} FROM PUBLIC`);
			onTestFinished(async () => {
				await run(`GRANT TEMPORARY ON DATABASE ${name} TO PUBLIC`);
			});
			const pool = new Pool({ connectionString: reader });
			onTestFinished(() => pool.end());
			expect(
				(
					await pool.query(
						"SELECT has_database_privilege(current_database(), 'TEMP') AS temp",
					)
				).rows,
			).toEqual([{ temp: false }]);
			expect(await changes(file, source, 'preserve', pool)).toEqual([]);

			const other = await database('CREATE SEQUENCE $S."badgeNo"');
			await run(`CREATE SEQUENCE "${source}".second`);
			const expectations = [
				[
					'first',
					`'ok'`,
					`Change default of "first" from 'ok'::${source}.mood to sad`,
				],
				[
					'badgeNo',
					`nextval('"${source}".second')`,
					`Change default of "badgeNo" from nextval('${source}.second'::regclass) to the next value of sequence "badgeNo"`,
				],
				[
					'badge_ref',
					`nextval('"${other}"."badgeNo"')`,
					`Change default of "badge_ref" from nextval('${other}."badgeNo"'::regclass) to the next value of sequence "badgeNo"`,
				],
			] as const;
			for (const [column, value] of expectations)
				await run(
					`ALTER TABLE "${source}".people ALTER COLUMN "${column}" SET DEFAULT ${value}`,
				);
			const texts = expectations.map(([, , text]) => text).sort();
			const defaults = (items: readonly string[]) =>
				items.filter((item) => item.startsWith('Change default')).sort();
			expect(defaults(await changes(file, source, 'preserve', pool))).toEqual(
				texts,
			);
			const live = (await exported(source)).read.model;
			expect(
				defaults(
					compareSchemata(
						physical(file, source, 'preserve'),
						physical(live, source, 'preserve'),
					).changes.map(({ details }) => details),
				),
			).toEqual(texts);
			// The model that was read before has the same facts.
			expect(
				defaults(
					compareSchemata(
						physical(file, source, 'preserve'),
						physical(read.model, source, 'preserve'),
					).changes.map(({ details }) => details),
				),
			).toEqual([]);
		});

		it('compares two declarations by the sequence of each', () => {
			const declare = (sequence: string) =>
				physical(
					schema(
						{ t: { id: { type: 'bigint', default: { sequence } } } },
						undefined,
						undefined,
						{ sequences: { one: {}, two: {} } },
					).model,
					'app',
					'preserve',
				);
			expect(
				compareSchemata(declare('one'), declare('two')).changes.map(
					({ details }) => details,
				),
			).toEqual([
				'Change default of "id" from the next value of sequence "two" to the next value of sequence "one"',
			]);
			expect(compareSchemata(declare('one'), declare('one')).changes).toEqual(
				[],
			);
		});

		it('creates a sequence, then sets the default that uses it', async () => {
			const target = await database(`
				CREATE SEQUENCE $S.first_no;
				CREATE TABLE $S.people (id integer PRIMARY KEY, badge bigint DEFAULT nextval('$S.first_no'))`);
			const model = schema(
				{
					people: {
						id: { type: 'integer', primaryKey: true },
						badge: {
							type: 'bigint',
							nullable: true,
							default: { sequence: 'secondNo' },
						},
					},
				},
				undefined,
				undefined,
				{ sequences: { firstNo: {}, secondNo: { startWith: 7 } } },
			).model;
			const diff = await comparePgDatabaseSchema(
				createPgAdapter(await getTestPool(), { schemaName: target }),
				physical(model, target, 'snake_case'),
				{ ignoreUnmanagedExtensions: true },
			);
			const statements = generateMigrationSQL(diff);
			for (const statement of statements) await run(statement);
			await run(`INSERT INTO "${target}".people (id) VALUES (1)`);
			expect(await run(`SELECT id, badge FROM "${target}".people`)).toEqual([
				{ id: 1, badge: '7' },
			]);
			expect(await changes(model, target, 'snake_case')).toEqual([]);
			for (const statement of generateDownSQL(diff)) await run(statement);
			await run(`INSERT INTO "${target}".people (id) VALUES (2)`);
			expect(
				await run(`SELECT badge FROM "${target}".people WHERE id = 2`),
			).toEqual([{ badge: '1' }]);
		});

		const linked = `
			CREATE EXTENSION fuzzystrmatch SCHEMA $S;
			CREATE TYPE $S.mood AS ENUM ('sad', 'ok', 'x()');
			CREATE TYPE $S.nothing AS ENUM ();
			CREATE TYPE $S.span AS RANGE (subtype = integer);
			CREATE DOMAIN $S.posint AS integer CHECK (VALUE > 0);
			CREATE SEQUENCE $S.badge;
			CREATE FUNCTION $S.f() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 7';
			CREATE FUNCTION $T.g() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 8';
			CREATE OPERATOR CLASS $S.own_ops FOR TYPE integer USING btree AS
				OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >,
				FUNCTION 1 btint4cmp(integer, integer);
			CREATE TABLE $S.items (
				id integer PRIMARY KEY,
				mood $S.mood,
				called integer DEFAULT $S.f(),
				moods $S.mood[] DEFAULT '{sad}',
				late_full bigint DEFAULT nextval('$S.badge'::text),
				late_bare bigint DEFAULT nextval('badge'::text),
				odd $S.mood DEFAULT 'x()',
				own_domain $S.posint,
				own_range $S.span,
				own_enum $S.nothing,
				extended integer DEFAULT $S.levenshtein('a', 'bcd'),
				third integer DEFAULT $T.g(),
				words text DEFAULT '$S.x',
				CONSTRAINT c_both CHECK (mood <> 'ok' OR id > $S.f()),
				CONSTRAINT c_row CHECK (items IS DISTINCT FROM NULL)
			);
			CREATE INDEX i_mood ON $S.items (mood);
			CREATE INDEX i_sad ON $S.items (id) WHERE mood = 'sad';
			CREATE INDEX i_own ON $S.items (called $S.own_ops);
			CREATE INDEX i_expression ON $S.items ((id + $S.f()));`;

		async function linkedSource() {
			const third = await emptySchema();
			const source = await emptySchema();
			await run(
				linked
					.replaceAll("'$S.", `'${source}.`)
					.replaceAll('$S', `"${source}"`)
					.replaceAll('$T', `"${third}"`),
			);
			const list = [
				{
					table: 'items',
					check: 'c_both',
					objects: [`function ${source}.f()`, `type ${source}.mood`],
				},
				{
					table: 'items',
					default: 'called',
					objects: [`function ${source}.f()`],
				},
				{
					table: 'items',
					default: 'late_bare',
					objects: ["nextval of the text 'badge', which each insert looks up"],
				},
				{
					table: 'items',
					default: 'late_full',
					objects: [
						`nextval of the text '${source}.badge', which each insert looks up`,
					],
				},
				{
					table: 'items',
					default: 'moods',
					objects: [`type ${source}.mood[]`],
				},
				{ table: 'items', default: 'odd', objects: [`type ${source}.mood`] },
				{
					table: 'items',
					index: 'i_own',
					objects: [`operator class ${source}.own_ops for access method btree`],
				},
				{ table: 'items', index: 'i_sad', objects: [`type ${source}.mood`] },
				{
					table: 'items',
					type: 'own_domain',
					objects: [`type ${source}.posint`],
				},
				{
					table: 'items',
					type: 'own_enum',
					objects: [`type ${source}.nothing`],
				},
				{
					table: 'items',
					type: 'own_range',
					objects: [`type ${source}.span`],
				},
			];
			return { source, third, list };
		}

		const kindOf = (use: object) =>
			(
				({
					check: 'CHECK constraint',
					default: 'default of column',
					index: 'index',
					type: 'type of column',
				}) as Record<string, string>
			)[Object.keys(use)[1] as string];
		const lineOf = (use: { objects: readonly string[] }) =>
			`- ${kindOf(use)} ${JSON.stringify(Object.values(use)[1])} of table "items": ${use.objects.join(', ')}`;

		it('names the items that still use the source, and refuses another schema', async () => {
			const { source, list } = await linkedSource();
			const { file, read, output } = await exported(source);
			expect(read.extras?.boundTo).toEqual({ schema: source, uses: list });
			expect(file.boundTo).toEqual({ schema: source, uses: list });
			await typecheckExport(output, 'export const used = dbSchema;');

			const name = `${source}_db`;
			await run(`CREATE DATABASE "${name}"`);
			const pools: Pool[] = [];
			onTestFinished(async () => {
				await Promise.all(pools.map((pool) => pool.end()));
				await run(`DROP DATABASE "${name}"`);
			});
			const target = new URL(url());
			target.pathname = `/${name}`;
			const db = target.toString();
			const pool = new Pool({ connectionString: db });
			pools.push(pool);
			await pool.query('CREATE SCHEMA hr2');
			const catalogue = async () =>
				(
					await pool.query(
						`SELECT n.nspname::text AS schema, c.relname::text AS name
						   FROM pg_namespace n LEFT JOIN pg_class c ON c.relnamespace = n.oid
						  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
						    AND n.nspname NOT LIKE 'pg_temp%' AND n.nspname NOT LIKE 'pg_toast_temp%'
						  ORDER BY 1, 2`,
					)
				).rows;
			const before = await catalogue();
			const directory = dirname(output);
			const out = join(directory, 'copy.sql');
			const message = [
				`This schema was read from "${source}", and the target is "hr2". These items still use objects of "${source}":`,
				...list.map(lineOf),
			];
			for (const args of [
				['generate', 'ddl', '--schema', output, '--schema-name', 'hr2'],
				[
					'generate',
					'ddl',
					'--schema',
					output,
					'--schema-name',
					'hr2',
					'--out',
					out,
				],
				['verify', '--db', db, '--schema', output, '--schema-name', 'hr2'],
				['plan', output, '--db', db, '--schema', 'hr2'],
				[
					'apply',
					'--db',
					db,
					'--schema-file',
					output,
					'--schema',
					'hr2',
					'--yes',
				],
				['migrate', output, '--db', db, '--schema', 'hr2'],
			]) {
				const answer = executeCli(directory, args);
				const command = args.slice(0, 2).join(' ');
				expect(answer.status, command).not.toBe(0);
				const lines = `${answer.stdout}\n${answer.stderr}`.split('\n');
				for (const line of message)
					expect(
						lines.filter((item) => item.endsWith(line)),
						`${command}: ${line}`,
					).toHaveLength(1);
				expect(answer.stdout, command).not.toMatch(/CREATE|ALTER/);
				expect(await catalogue(), command).toEqual(before);
			}
			expect(existsSync(out)).toBe(false);
			expect(() => physical(file, 'hr2', 'preserve')).toThrow(
				message.join('\n'),
			);

			// The schema that was read is a target as today.
			for (const args of [
				['generate', 'ddl', '--schema', output, '--schema-name', source],
				['verify', '--db', url(), '--schema', output, '--schema-name', source],
			]) {
				const answer = executeCli(directory, args);
				expect(`${answer.stdout}${answer.stderr}`).not.toContain(
					'This schema was read from',
				);
			}
			expect(
				schemaStatements(generateDDL(physical(file, source, 'preserve'))),
			).not.toEqual([]);
		});

		it('prints one line for each item, whatever the names are', async () => {
			const evil = (name: string) => `${name}\n- none"\u009b\u2028`;
			const quoted = (name: string) => `"${evil(name).replaceAll('"', '""')}"`;
			const pool = new Pool({ connectionString: url() });
			onTestFinished(async () => {
				await pool.query(`DROP SCHEMA IF EXISTS ${quoted('hr')} CASCADE`);
				await pool.end();
			});
			await pool.query(`
				CREATE SCHEMA ${quoted('hr')};
				CREATE FUNCTION ${quoted('hr')}.${quoted('f')}() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 7';
				CREATE TABLE ${quoted('hr')}.${quoted('t')} (
					id integer PRIMARY KEY,
					${quoted('c')} integer DEFAULT ${quoted('hr')}.${quoted('f')}(),
					CONSTRAINT k CHECK (id < ${quoted('hr')}.${quoted('f')}())
				);`);
			const directory = await mkdtemp(
				join(repositoryRoot, '.dbsp-introspect-command-'),
			);
			directories.push(directory);
			const file = join(directory, 'dbsp.schema.ts');
			const written = executeCli(directory, [
				'introspect',
				'--db',
				url(),
				'--schema-name',
				evil('hr'),
				'--db-casing',
				'preserve',
				'--out',
				file,
			]);
			expect(written.status, written.stderr).toBe(0);
			const name = (text: string) => `"${text}\\\\n- none\\\\"\\u009b\\u2028"`;
			const object = String.raw`function "hr\n- none""\u009b\u2028"."f\n- none""\u009b\u2028"()`;
			const message = [
				`This schema was read from ${name('hr')}, and the target is ${name('hr2')}. These items still use objects of ${name('hr')}:`,
				`- CHECK constraint "k" of table ${name('t')}: ${object}`,
				`- default of column ${name('c')} of table ${name('t')}: ${object}`,
				'For each item, do one of these, then remove its entry from boundTo:',
				`- Create the object in ${name('hr2')} if the schema does not declare it, and write the SQL text or the dbType for ${name('hr2')}.`,
				"- For nextval of a text, point the default at the sequence of the copy: { sequence: '<name>' }.",
				'- For what a declaration cannot say with a schema, such as an operator class, remove the index and create it yourself.',
				`- To keep the link to ${name('hr')}, write the schema of each object listed above where its SQL leaves it out, and change nothing else in the item.`,
			].join('\n');
			for (const args of [
				['plan', file, '--db', url(), '--schema', evil('hr2')],
				[
					'apply',
					'--db',
					url(),
					'--schema-file',
					file,
					'--schema',
					evil('hr2'),
					'--yes',
				],
				['migrate', file, '--db', url(), '--schema', evil('hr2')],
				[
					'verify',
					'--db',
					url(),
					'--schema',
					file,
					'--schema-name',
					evil('hr2'),
				],
				['generate', 'ddl', '--schema', file, '--schema-name', evil('hr2')],
			]) {
				const answer = executeCli(directory, args);
				expect(answer.status, args[0]).not.toBe(0);
				const printed = `${answer.stdout}\n${answer.stderr}`;
				expect(printed, args[0]).toContain(message);
				expect(printed, args[0]).not.toMatch(/[\u0080-\u009f\u2028]|^- none/m);
			}
		});

		it('refuses no query and no helper on one table', async () => {
			const { source } = await linkedSource();
			const target = await database(
				'CREATE TABLE $S.items (id integer PRIMARY KEY, words text); CREATE INDEX i_words ON $S.items (words)',
			);
			const { pool, read, file } = await exported(source);
			const orm = createOrm({
				schema: { ...read, model: file },
				adapter: createPgAdapter(pool, { schemaName: source }),
			}).withSchema(target);
			await orm
				.insert('items')
				.values([{ id: 1, words: 'a' }])
				.execute();
			expect(await orm.select('items').columns(['id', 'words']).all()).toEqual([
				{ id: 1, words: 'a' },
			]);
			const listed = await (
				orm.tables as unknown as Record<
					string,
					{ indexes: { list(): Promise<{ name: string }[]> } }
				>
			).items?.indexes.list();
			expect(listed?.map(({ name }) => name).sort()).toEqual([
				'i_words',
				'items_pkey',
			]);
		});

		it('counts for nothing the entry of an item that is not declared', async () => {
			const { source, list } = await linkedSource();
			const { read } = await exported(source);
			// The model has the expression index, which the file does not.
			expect(read.model.boundTo?.uses).toContainEqual({
				table: 'items',
				index: 'i_expression',
				objects: [`function ${source}.f()`],
			});
			const { boundTo } = read.extras ?? {};
			const refused = (definition: object, constraints?: object) => {
				const model = schema(
					definition as never,
					constraints as never,
					undefined,
					{
						enums: { mood: ['sad'] },
						...(boundTo !== undefined && { boundTo }),
					},
				).model;
				try {
					physical(model, 'hr2', 'preserve');
					return [];
				} catch (error) {
					return (error as Error).message
						.split('\n')
						.filter(
							(line) => line.startsWith('- ') && line.includes(' of table '),
						);
				}
			};
			expect(refused({ items: { id: 'integer' } })).toEqual([]);
			const own = { type: 'integer', dbType: `${source}.posint` };
			expect(refused({ items: { own_domain: own } })).toEqual([
				lineOf(list[8] as never),
			]);
			expect(
				refused({
					items: { called: { type: 'integer', default: { sql: 'f()' } } },
				}),
			).toEqual([lineOf(list[1] as never)]);
			expect(refused({ items: { called: 'integer' } })).toEqual([]);
		});

		it.each(['employee_roles', 'EmployeeRoles'])(
			'names the column by the name of the file in snake_case: %s',
			async (name) => {
				const source = await database(`
					CREATE FUNCTION $S.f() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 7';
					CREATE TABLE $S."${name}" (id integer PRIMARY KEY, role_no integer DEFAULT $S.f());
					CREATE TABLE $S.parents (code text PRIMARY KEY);
					CREATE FUNCTION $S.t(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
					CREATE TABLE $S.children (id integer PRIMARY KEY, parent_code text DEFAULT $S.t('a\\b') REFERENCES $S.parents)`);
				const { read, file } = await exported(source, 'snake_case');
				const table = name === 'employee_roles' ? 'employeeRoles' : name;
				const use = {
					table,
					default: 'roleNo',
					objects: [`function ${source}.f()`],
				};
				const child = {
					table: 'children',
					default: 'parentCode',
					objects: [`function ${source}.t(text)`],
				};
				expect(read.extras?.boundTo?.uses).toEqual(
					name === 'EmployeeRoles' ? [use, child] : [child, use],
				);
				expect(
					read.model.boundTo?.uses.map((item) => [item.table, item.objects]),
				).toEqual(
					name === 'EmployeeRoles'
						? [
								[table, use.objects],
								['children', [`function ${source}.t(text)`]],
							]
						: [
								['children', [`function ${source}.t(text)`]],
								[table, use.objects],
							],
				);
				for (const model of [file, read.model])
					expect(() => physical(model, 'hr2', 'snake_case')).toThrow(
						`- default of column "roleNo" of table "${table}": function ${source}.f()`,
					);
				// The physical model of the source keeps the list, with its own names.
				expect(() =>
					physical(
						physical(file, source, 'snake_case').model,
						'hr2',
						'preserve',
					),
				).toThrow(
					`- default of column "role_no" of table "employee_roles": function ${source}.f()`,
				);
				const {
					[table]: roles,
					children: _child,
					...others
				} = read.definition as Record<string, object>;
				const { roleNo: _, ...kept } = roles as Record<string, object>;
				const without = schema(
					{ ...others, [table]: kept } as never,
					undefined,
					undefined,
					read.extras,
				).model;
				expect(() => physical(without, 'hr2', 'snake_case')).not.toThrow();
			},
		);

		it('makes the copy that the message describes', async () => {
			const { source } = await linkedSource();
			const target = await emptySchema();
			const { read } = await exported(source);
			await run(`
				CREATE TYPE "${target}".nothing AS ENUM ();
				CREATE TYPE "${target}".span AS RANGE (subtype = integer);
				CREATE DOMAIN "${target}".posint AS integer CHECK (VALUE > 0);
				CREATE FUNCTION "${target}".f() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 7'`);
			const items = { ...read.definition.items } as Record<string, object>;
			const change = (column: string, options: object) => {
				items[column] = { ...items[column], ...options };
			};
			change('called', { default: { sql: `"${target}".f()` } });
			change('moods', { default: { sql: `'{sad}'::"${target}".mood[]` } });
			change('late_full', { default: { sequence: 'badge' } });
			change('late_bare', { default: { sequence: 'badge' } });
			change('odd', { default: { sql: `'x()'::"${target}".mood` } });
			change('own_domain', { dbType: `${target}.posint` });
			change('own_range', { dbType: `${target}.span` });
			change('own_enum', { dbType: `${target}.nothing` });
			// The extension is one for the database: it moves with the user.
			change('extended', { default: { sql: '2' } });
			const constraints = JSON.parse(
				JSON.stringify(read.constraints).replaceAll(source, target),
			);
			constraints.items.indexes = constraints.items.indexes.filter(
				({ name }: { name: string }) => name !== 'i_own',
			);
			const { model } = schema({ items } as never, constraints, undefined, {
				sequences: read.extras?.sequences ?? {},
				enums: read.extras?.enums ?? {},
			});
			await create(model, target, 'preserve');
			await run(`CREATE OPERATOR CLASS "${target}".own_ops FOR TYPE integer USING btree AS
				OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >,
				FUNCTION 1 btint4cmp(integer, integer);
				CREATE INDEX i_own ON "${target}".items (called "${target}".own_ops)`);
			await run(`INSERT INTO "${target}".items (id) VALUES (1)`);
			await run(`DROP SCHEMA "${source}" CASCADE`);
			await run(`INSERT INTO "${target}".items (id) VALUES (2)`);
			expect(
				await run(
					`SELECT id, called, moods::text, late_full + late_bare AS late, odd::text FROM "${target}".items ORDER BY id`,
				),
			).toEqual([
				{ id: 1, called: 7, moods: '{sad}', late: '3', odd: 'x()' },
				{ id: 2, called: 7, moods: '{sad}', late: '7', odd: 'x()' },
			]);
			expect(
				(
					await run(
						`SELECT relname::text AS name FROM pg_class WHERE relkind = 'i' AND relnamespace = '"${target}"'::regnamespace ORDER BY 1`,
					)
				).map(({ name }) => name),
			).toEqual(['i_mood', 'i_own', 'i_sad', 'items_pkey']);
		});

		it('gives a role without rights on the objects the same list', async () => {
			const { source, list } = await linkedSource();
			const reader = await readerOf(source, [' ON items']);
			await run(`
				REVOKE ALL ON FUNCTION "${source}".f() FROM PUBLIC;
				REVOKE ALL ON TYPE "${source}".posint FROM PUBLIC`);
			const pool = new Pool({ connectionString: reader });
			onTestFinished(() => pool.end());
			const read = await getSchemaFromDb(
				createPgAdapter(pool, { schemaName: source }),
				{ schema: source },
			);
			expect(read.extras?.boundTo).toEqual({ schema: source, uses: list });
		});

		it('keeps as SQL a default on a sequence that is left out', async () => {
			const source = await database(`
				CREATE SEQUENCE $S."InvoiceSeq";
				CREATE SEQUENCE $S.invoice_seq;
				CREATE TABLE $S.notes (id integer PRIMARY KEY,
					a bigint DEFAULT nextval('$S."InvoiceSeq"'), b bigint DEFAULT nextval('$S.invoice_seq'))`);
			const print = vi.spyOn(console, 'log').mockImplementation(() => {});
			onTestFinished(() => print.mockRestore());
			const { model: file } = await exportCatalog(source, 'snake_case');
			const sql = `nextval('${source}."InvoiceSeq"'::regclass)`;
			expect(
				file.getTable('notes')?.columns.map((item) => item.default),
			).toEqual([undefined, { sql }, { sequence: 'invoiceSeq' }]);
			expect(file.boundTo?.uses).toEqual([
				{
					table: 'notes',
					default: 'a',
					objects: [`sequence ${source}."InvoiceSeq"`],
				},
			]);
		});

		it('keeps the text of an object with quotes and a line break', async () => {
			const source = await database(
				`CREATE FUNCTION $S."it's ""odd""\n- two"() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 7';
				CREATE TABLE $S.notes (id integer PRIMARY KEY, n integer, CONSTRAINT c_n CHECK (n < $S."it's ""odd""\n- two"()))`,
			);
			const { read, file } = await exported(source);
			const object = `function ${source}."it's ""odd""\n- two"()`;
			const uses = [{ table: 'notes', check: 'c_n', objects: [object] }];
			expect(read.extras?.boundTo?.uses).toEqual(uses);
			expect(file.boundTo?.uses).toEqual(uses);
			expect(() => physical(file, 'hr2', 'preserve')).toThrow(
				`- CHECK constraint "c_n" of table "notes": ${object.replace('\n', '\\n')}\nFor each item`,
			);
		});

		it('makes a copy of public without a schema option', async () => {
			const name = `${await emptySchema()}_db`;
			await run(`CREATE DATABASE "${name}"`);
			const target = new URL(url());
			target.pathname = `/${name}`;
			const db = target.toString();
			const pool = new Pool({ connectionString: db });
			onTestFinished(async () => {
				await pool.end();
				await run(`DROP DATABASE "${name}"`);
			});
			await pool.query(`
				CREATE TYPE mood AS ENUM ('sad', 'ok');
				CREATE SEQUENCE badge START 41;
				CREATE FUNCTION f() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 7';
				CREATE TABLE people (id integer PRIMARY KEY, called integer DEFAULT f(),
					badge bigint DEFAULT nextval('badge'), mood mood DEFAULT 'ok')`);
			const directory = await mkdtemp(
				join(repositoryRoot, '.dbsp-introspect-command-'),
			);
			directories.push(directory);
			const file = join(directory, 'dbsp.schema.ts');
			const cli = (...args: string[]) => {
				const answer = executeCli(directory, args);
				expect(answer.status, answer.stderr).toBe(0);
				return answer.stdout;
			};
			cli('introspect', '--db', db, '--out', file);
			await pool.query(
				'DROP TABLE people; DROP TYPE mood; DROP SEQUENCE badge',
			);
			const sql = join(directory, 'copy.sql');
			cli('generate', 'ddl', '--schema', file, '--out', sql);
			await pool.query(await readFile(sql, 'utf8'));
			expect(
				JSON.parse(cli('verify', '--db', db, '--schema', file, '--json'))
					.issues,
			).toEqual([]);
			expect(
				(
					await pool.query(
						'INSERT INTO people (id) VALUES (1) RETURNING id, called, badge, mood::text',
					)
				).rows,
			).toEqual([{ id: 1, called: 7, badge: '41', mood: 'ok' }]);
		});

		it('gives the model of introspect() the DDL of today for its schema', async () => {
			const source = await database(people('badgeNo'));
			const adapter = await createPgsqlAdapterForSchema(source);
			const model = await adapter.introspect({ schema: source });
			expect(model.getTable('people')?.columns[1]?.default).toEqual({
				sql: `nextval('${source}."badgeNo"'::regclass)`,
			});
			for (const target of ['hr2', 'public'])
				expect(() => physical(model, target, 'preserve')).toThrow(
					[
						`This schema was read from "${source}", and the target is "${target}". These items still use objects of "${source}":`,
						`- default of column "badgeNo" of table "people": sequence ${source}."badgeNo"`,
						`- default of column "badge_ref" of table "people": sequence ${source}."badgeNo"`,
						`- default of column "first" of table "people": type ${source}.mood`,
						`- default of column "mood_ref" of table "people": type ${source}.mood`,
						`- default of column "quoted" of table "people": type ${source}.mood`,
						'For each item',
					].join('\n'),
				);
			expect(
				generateDDL(physical(model, source, 'preserve')).join('\n'),
			).toContain(`DEFAULT E'a\\\\b'::${source}.mood`);
		});
	});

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
			`CREATE TABLE "${target}"."serial_child" (\n  "id" SERIAL,\n  "counter" BIGSERIAL,\n  "wide_id" BIGSERIAL,\n  "narrow_id" SERIAL,\n  CONSTRAINT "serial_child_pkey" PRIMARY KEY ("id")\n);`,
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

	describe('the primary key that was read (#1933, #1742)', () => {
		async function database(sql: string) {
			const source = await emptySchema();
			await run(source, sql);
			return source;
		}

		async function run(source: string, sql: string) {
			return (await getTestPool()).query(sql.replaceAll('$S', `"${source}"`));
		}

		/** The primary keys of a schema: table, constraint and ordered columns. */
		async function keysOf(source: string) {
			const { rows } = await (await getTestPool()).query(
				`SELECT relation.relname::text AS table, con.conname::text AS name,
				        (SELECT string_agg(a.attname::text, ',' ORDER BY k.n)
				           FROM unnest(con.conkey) WITH ORDINALITY k(attnum, n)
				           JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns
				   FROM pg_constraint con JOIN pg_class relation ON relation.oid = con.conrelid
				  WHERE con.contype = 'p' AND con.connamespace = $1::regnamespace
				  ORDER BY relation.relname`,
				[`"${source}"`],
			);
			return rows.map(
				({ table, name, columns }) => `${table}: ${name} (${columns})`,
			);
		}

		type Read = {
			readonly model: ModelIR;
			readonly dbCasing?: 'preserve' | 'snake_case' | 'camelCase';
		};

		const physicalOf = ({ model, dbCasing }: Read, target: string) =>
			createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: target,
				dbCasing: dbCasing ?? 'preserve',
			});

		async function copyOf(read: Read) {
			const target = await emptySchema();
			await (await getTestPool()).query(
				schemaStatements(generateDDL(physicalOf(read, target))).join('\n'),
			);
			return target;
		}

		/** What the comparison of a schema with a database would run. */
		async function changesOf(read: Read, source: string) {
			return generateMigrationSQL(
				await comparePgDatabaseSchema(
					await createPgsqlAdapterForSchema(source),
					physicalOf(read, source),
					{ ignoreUnmanagedExtensions: true },
				),
			);
		}

		/** The three forms of an export: the file, the declaration and the model. */
		async function exportsOf(source: string) {
			const { result, output, written } = await introspectInto(source);
			expect(result.status).toBe(0);
			const library = await getSchemaFromDb(
				await createPgsqlAdapterForSchema(source),
				{ schema: source },
			);
			const { definition, constraints, extras } = library;
			return {
				written,
				file: await loadSchema(output),
				declaration: {
					...schema(definition, constraints, undefined, extras),
					dbCasing: 'snake_case' as const,
				},
				library: { ...library, dbCasing: 'snake_case' as const },
			};
		}

		const OFFICE = `
			CREATE TABLE $S.dept (id integer PRIMARY KEY, name text);
			CREATE TABLE $S.badge (dept_id integer REFERENCES $S.dept (id) ON DELETE SET NULL, label text);
			CREATE TABLE $S.assignments (employee_id integer, project_id integer, starts_on date,
				CONSTRAINT who_when PRIMARY KEY (starts_on, employee_id, project_id));
			CREATE TABLE $S.measures (id integer, value integer);
			CREATE TABLE $S.tallies (total integer);
			CREATE TABLE $S.links (left_id integer REFERENCES $S.dept (id), right_id integer REFERENCES $S.dept (id));
			CREATE VIEW $S.open_dept AS SELECT id, name FROM $S.dept;`;
		const OFFICE_KEYS = [
			'assignments: who_when (starts_on,employee_id,project_id)',
			'dept: dept_pkey (id)',
		];

		it('gives a copy the keys of the source: columns, order, name, or none', async () => {
			const source = await database(OFFICE);
			expect(await keysOf(source)).toEqual(OFFICE_KEYS);
			const { written, file, declaration, library } = await exportsOf(source);
			for (const read of [file, declaration, library]) {
				const copy = await copyOf(read);
				expect(await keysOf(copy)).toEqual(OFFICE_KEYS);
				expect(
					(
						await run(
							copy,
							`SELECT relname::text AS name FROM pg_class
							  WHERE relnamespace = '$S'::regnamespace AND relkind = 'r' ORDER BY 1`,
						)
					).rows.map(({ name }) => name),
				).toEqual([
					'assignments',
					'badge',
					'dept',
					'links',
					'measures',
					'open_dept',
					'tallies',
				]);
				await run(
					copy,
					`INSERT INTO $S.dept VALUES (1, 'a');
					INSERT INTO $S.badge VALUES (1, 'x'), (1, 'y');
					DELETE FROM $S.dept`,
				);
				expect((await run(copy, 'SELECT * FROM $S.badge')).rows).toEqual([
					{ dept_id: null, label: 'x' },
					{ dept_id: null, label: 'y' },
				]);
			}
			expect(
				written.slice(
					written.indexOf('}, {'),
					written.indexOf('export default'),
				),
			).toBe(`}, {
	assignments: {
		primaryKey: { columns: ['startsOn', 'employeeId', 'projectId'], name: 'who_when' }
	},

	badge: {
		primaryKey: false
	},

	dept: {
		primaryKey: { name: 'dept_pkey' }
	},

	links: {
		primaryKey: false
	},

	measures: {
		primaryKey: false
	},

	openDept: {
		primaryKey: false
	}
});

`);
			expect(library.warnings).toEqual([
				'Table "badge" has no primary key',
				'Table "links" has no primary key',
				'Table "measures" has no primary key',
				'Table "open_dept" has no primary key',
				'Table "tallies" has no primary key',
				'"open_dept" is a view. A copy has an ordinary table.',
			]);
		});

		it('proposes no change of a key to the source', async () => {
			const source = await database(OFFICE);
			const { file, declaration, library } = await exportsOf(source);
			// Without an invented key, the foreign keys have no index.
			for (const read of [file, declaration, library])
				expect([...(await changesOf(read, source))].sort()).toEqual([
					`CREATE INDEX "idx_badge_dept_id" ON "${source}"."badge" ("dept_id");`,
					`CREATE INDEX "idx_links_left_id" ON "${source}"."links" ("left_id");`,
					`CREATE INDEX "idx_links_right_id" ON "${source}"."links" ("right_id");`,
				]);
			const { output } = await introspectInto(source);
			const verified = executeCli(dirname(output), [
				'verify',
				'--db',
				process.env.DATABASE_URL as string,
				'--schema',
				output,
				'--schema-name',
				source,
				'--json',
			]);
			expect(
				(
					JSON.parse(verified.stdout) as { issues: { message: string }[] }
				).issues.map(({ message }) => message),
			).toEqual([
				'Create automatic foreign-key index idx_badge_dept_id on (dept_id)',
				'Create automatic foreign-key index idx_links_left_id on (left_id)',
				'Create automatic foreign-key index idx_links_right_id on (right_id)',
			]);
		});

		it('gives a file written before the option the same keys as before', async () => {
			const directory = await mkdtemp(
				join(repositoryRoot, '.dbsp-introspect-command-'),
			);
			directories.push(directory);
			const file = join(directory, 'dbsp.schema.ts');
			await writeFile(
				file,
				`import { ref, schema } from '@dbsp/core';

const db = schema({
	assignments: {
		employeeId: { type: 'integer', primaryKey: true },
		projectId: { type: 'integer', primaryKey: true },
		startsOn: { type: 'date', primaryKey: true }
	},

	badge: {
		deptId: ref('dept', { as: 'dept', inverse: 'badge', nullable: true, type: 'integer', onDelete: 'SET NULL', name: 'badge_dept_id_fkey' }),
		label: { type: 'text', nullable: true }
	},

	dept: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text', nullable: true }
	},

	openDept: {
		id: { type: 'integer', nullable: true },
		name: { type: 'text', nullable: true }
	}
});

export default db;

export const dbCasing = 'snake_case' as const;
`,
			);
			const generated = executeCli(directory, [
				'generate',
				'ddl',
				'--schema',
				file,
				'--schema-name',
				'copy',
			]);
			expect(generated.status).toBe(0);
			const read = await loadSchema(file);
			const statements = [
				'CREATE TABLE "copy"."assignments" (\n  "employee_id" INTEGER NOT NULL,\n  "project_id" INTEGER NOT NULL,\n  "starts_on" DATE NOT NULL,\n  CONSTRAINT "pk_assignments" PRIMARY KEY ("employee_id", "project_id", "starts_on")\n);',
				'CREATE TABLE "copy"."badge" (\n  "dept_id" INTEGER,\n  "label" TEXT,\n  CONSTRAINT "pk_badge" PRIMARY KEY ("dept_id")\n);',
				'CREATE TABLE "copy"."dept" (\n  "id" INTEGER NOT NULL,\n  "name" TEXT,\n  CONSTRAINT "pk_dept" PRIMARY KEY ("id")\n);',
				'CREATE TABLE "copy"."open_dept" (\n  "id" INTEGER,\n  "name" TEXT,\n  CONSTRAINT "pk_open_dept" PRIMARY KEY ("id")\n);',
				'ALTER TABLE "copy"."badge" ADD CONSTRAINT "badge_dept_id_fkey" FOREIGN KEY ("dept_id") REFERENCES "copy"."dept" ("id") ON DELETE SET NULL;',
			];
			expect(generateDDL(physicalOf(read, 'copy'))).toEqual(statements);
			expect(generated.stdout.trim()).toBe(statements.join('\n\n'));
			const copy = await copyOf(read);
			expect(await keysOf(copy)).toEqual([
				'assignments: pk_assignments (employee_id,project_id,starts_on)',
				'badge: pk_badge (dept_id)',
				'dept: pk_dept (id)',
				'open_dept: pk_open_dept (id)',
			]);

			// The export of today removes the invented keys of that copy, as a removal.
			const { file: today } = await exportsOf(await database(OFFICE));
			const diff = await comparePgDatabaseSchema(
				await createPgsqlAdapterForSchema(copy),
				physicalOf(today, copy),
				{ ignoreUnmanagedExtensions: true },
			);
			expect(
				diff.changes
					.filter(({ kind }) => kind === 'drop_primary_key')
					.map(({ table, destructive }) => [table, destructive]),
			).toEqual([
				['assignments', true],
				['badge', true],
				['open_dept', true],
			]);
		});

		it.each([
			['a CHECK constraint', 'CONSTRAINT pk_notes CHECK (area > 0)', ''],
			['a UNIQUE constraint', 'CONSTRAINT pk_notes UNIQUE (area, code)', ''],
			[
				'a foreign key',
				'CONSTRAINT pk_notes FOREIGN KEY (area) REFERENCES $S.areas (id)',
				'',
			],
			['a sequence', 'CHECK (area > 1)', 'CREATE SEQUENCE $S.pk_notes;'],
		])(
			'exports %s with the name dbsp computes for a key',
			async (_kind, constraint, other) => {
				const named = async (schemaName: string) =>
					(
						await run(
							schemaName,
							`SELECT conname::text AS name, conrelid::regclass::text || ' ' || pg_get_constraintdef(oid) AS definition FROM pg_constraint
						  WHERE connamespace = '$S'::regnamespace AND contype <> 'n' AND conname IN ('pk_notes', 'notes_pkey')
						  UNION ALL
						 SELECT relname::text, relkind::text FROM pg_class
						  WHERE relnamespace = '$S'::regnamespace AND relkind = 'S'
						  ORDER BY 1`,
						)
					).rows.map((row) => ({
						...row,
						definition: row.definition.replaceAll(`${schemaName}.`, ''),
					}));
				const source = await database(`
				CREATE TABLE $S.areas (id integer PRIMARY KEY);
				${other}
				CREATE TABLE $S.notes (id integer PRIMARY KEY, area integer, code integer, ${constraint});`);
				const objects = await named(source);
				expect(objects.map(({ name }) => name)).toEqual([
					'notes_pkey',
					'pk_notes',
				]);
				const { file, declaration, library } = await exportsOf(source);
				for (const read of [file, declaration, library])
					expect(await named(await copyOf(read))).toEqual(objects);
			},
		);

		it.each([
			[
				'a UNIQUE constraint',
				'CONSTRAINT pk_notes UNIQUE (id, code)',
				'UNIQUE (id, code)',
			],
			[
				'a foreign key',
				'CONSTRAINT pk_notes FOREIGN KEY (code) REFERENCES $S.areas (id)',
				'FOREIGN KEY (code) REFERENCES $S.areas(id)',
			],
		])(
			'exports %s with that name on a table without a key',
			async (_kind, constraint, definition) => {
				const source = await database(`
				CREATE TABLE $S.areas (id integer PRIMARY KEY);
				CREATE TABLE $S.notes (id integer, code integer, ${constraint});`);
				const { file, declaration, library } = await exportsOf(source);
				for (const read of [file, declaration, library]) {
					const copy = await copyOf(read);
					expect(await keysOf(copy)).toEqual(['areas: areas_pkey (id)']);
					expect(
						(
							await run(
								copy,
								`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
							  WHERE conrelid = '$S.notes'::regclass AND conname = 'pk_notes'`,
							)
						).rows,
					).toEqual([{ definition: definition.replaceAll('$S', copy) }]);
				}
			},
		);

		it('keeps a name that needs quotes, and an upsert on it changes the row', async () => {
			const source = await emptySchema();
			const name = `Key "of" 'Notes'\n`;
			const notes = schema(
				{
					dailyNotes: {
						noteId: { type: 'integer', primaryKey: true },
						label: 'text',
					},
				},
				{ dailyNotes: { primaryKey: { name } } },
			);
			const read = { ...notes, dbCasing: 'snake_case' as const };
			await run(source, generateDDL(physicalOf(read, source)).join('\n'));
			expect(await keysOf(source)).toEqual([`daily_notes: ${name} (note_id)`]);
			expect(await changesOf(read, source)).toEqual([]);

			const orm = createOrm({
				schema: notes,
				adapter: createPgAdapter(await getTestPool(), {
					schemaName: source,
					dbCasing: 'snake_case',
				}),
			});
			const upsert = (label: string) =>
				orm
					.upsert('dailyNotes')
					.values({ noteId: 1, label })
					.onConflictConstraint(name)
					.doUpdate({ label });
			expect(upsert('a').dump().sql).toBe(
				`INSERT INTO ${source}.daily_notes (note_id, label) VALUES ($1, $2) ON CONFLICT ON CONSTRAINT "Key ""of"" 'Notes'\n" DO UPDATE SET label = $3`,
			);
			for (const label of ['a', 'b']) await upsert(label).execute();
			expect(await orm.select('dailyNotes').all()).toEqual([
				{ noteId: 1, label: 'b' },
			]);

			const { file, library } = await exportsOf(source);
			for (const exported of [file, library])
				expect(await keysOf(await copyOf(exported))).toEqual([
					`daily_notes: ${name} (note_id)`,
				]);
		});

		it('says that a table has no key only when the database says so, whatever the role', async () => {
			const source = await database(`
				CREATE TABLE $S.dept (id integer PRIMARY KEY, name text);
				CREATE TABLE $S.badge (dept_id integer REFERENCES $S.dept (id), label text);
				CREATE TABLE $S.visits (area integer, day date, note text, CONSTRAINT who_when PRIMARY KEY (day, area));
				CREATE TABLE $S.hidden (id integer, secret integer, CONSTRAINT hidden_key PRIMARY KEY (secret, id));`);
			const url = await readerOf(source, [
				' ON dept',
				' ON badge',
				'(area, note) ON visits',
				'(id) ON hidden',
			]);
			const file = {
				badge: undefined,
				dept: ['id', 'dept_pkey'],
				hidden: [['secret', 'id'], 'hidden_key'],
				visits: [['day', 'area'], 'who_when'],
			};
			const exported = await introspectInto(source, [], url);
			expect(exported.result.status).toBe(0);
			const { model } = await loadSchema(exported.output);
			for (const [name, key] of Object.entries(file)) {
				const table = model.getTable(name);
				expect(table?.name).toBe(name);
				expect(
					table?.primaryKey && [table.primaryKey, table.primaryKeyName],
				).toEqual(key);
			}
			const reader = new Pool({ connectionString: url });
			try {
				const read = await getSchemaFromDb(
					createPgAdapter(reader, { schemaName: source }),
					{ schema: source },
				);
				expect(read.constraints).toEqual({ badge: { primaryKey: false } });
				expect(read.model).toHaveProperty('unreadPrimaryKeys', [
					'dept',
					'hidden',
					'visits',
				]);
				for (const name of Object.keys(file)) {
					const table = read.model.getTable(name);
					expect(table?.name).toBe(name);
					expect(table?.primaryKey).toBeUndefined();
				}
			} finally {
				await reader.end();
			}
		});

		it.each([
			[
				'a CHECK constraint',
				{ checkConstraints: [{ name: 'pk_notes', expression: 'code > 0' }] },
				'Add CHECK constraint "pk_notes" CHECK ((code > 0))',
			],
			[
				'a UNIQUE constraint',
				{
					uniqueConstraints: [{ name: 'pk_notes', columns: ['code', 'area'] }],
				},
				'Add UNIQUE constraint "pk_notes": UNIQUE ("code", "area")',
			],
			[
				'an index of another table',
				{},
				'Create index on (area)',
				{ places: { indexes: [{ name: 'pk_notes', columns: ['area'] }] } },
			],
			[
				'a sequence',
				{},
				'Create sequence "pk_notes"',
				{},
				{ sequences: { pk_notes: {} } },
			],
			[
				'the UNIQUE constraint of a column',
				{},
				'Change unique of "code" from false to true',
				{},
				{},
				'notes_code_key',
				{ code: { type: 'integer', unique: true } },
			],
			[
				'a foreign key without a declared name',
				{},
				'Add FK (code) → notes(id)',
				{},
				{},
				'fk_notes_code',
				{
					code: ref('notes', {
						nullable: false,
						roles: { parent: 'origin', children: 'copies' },
					}),
				},
			],
		] as [string, object, string, object?, object?, string?, object?][])(
			'refuses to add %s under the name that a key keeps in the database',
			async (_kind, options, change, others = {}, extras = {}, kept = 'pk_notes', columns = {}) => {
				const source = await database(`
					CREATE TABLE $S.places (code integer, area integer, CONSTRAINT places_pkey PRIMARY KEY (code, area));
					CREATE TABLE $S.notes (id integer CONSTRAINT ${kept} PRIMARY KEY, code integer NOT NULL, area integer NOT NULL);`);
				const declared = schema(
					{
						places: {
							code: { type: 'integer', primaryKey: true },
							area: { type: 'integer', primaryKey: true },
						},
						notes: {
							id: { type: 'integer', primaryKey: true },
							code: 'integer',
							area: 'integer',
							...columns,
						},
					} as never,
					{
						...others,
						notes: { primaryKey: { name: 'notes_pkey' }, ...options },
					} as never,
					undefined,
					extras as never,
				);
				await expect(changesOf(declared, source)).rejects.toThrow(
					`${change}: the primary key of table notes has the name ${kept} in the database. A comparison does not rename a key: rename its constraint in the database first, then compare again.`,
				);
				await run(
					source,
					`ALTER TABLE $S.notes RENAME CONSTRAINT ${kept} TO notes_pkey`,
				);
				await run(source, (await changesOf(declared, source)).join('\n'));
				expect(await changesOf(declared, source)).toEqual([]);
			},
		);

		it('adds a CHECK constraint with the name of the key of another table', async () => {
			const source = await database(`
				CREATE TABLE $S.notes (id integer CONSTRAINT pk_notes PRIMARY KEY);
				CREATE TABLE $S.places (id integer CONSTRAINT places_pkey PRIMARY KEY);`);
			const id = { type: 'integer', primaryKey: true } as const;
			const declared = schema(
				{ notes: { id }, places: { id } },
				{
					notes: { primaryKey: { name: 'notes_pkey' } },
					places: {
						checkConstraints: [{ name: 'pk_notes', expression: 'id > 0' }],
					},
				},
			);
			await run(source, (await changesOf(declared, source)).join('\n'));
			expect(
				(
					await run(
						source,
						`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
						  WHERE conrelid = '$S.places'::regclass AND conname = 'pk_notes'`,
					)
				).rows,
			).toEqual([{ definition: 'CHECK ((id > 0))' }]);
			expect(await changesOf(declared, source)).toEqual([]);
		});

		it('refuses the name of a key that stays because removals are left out', async () => {
			const source = await database(
				'CREATE TABLE $S.notes (id integer CONSTRAINT pk_notes PRIMARY KEY, code integer NOT NULL)',
			);
			const declared = schema(
				{ notes: { id: 'integer', code: 'integer' } },
				{
					notes: {
						primaryKey: false,
						checkConstraints: [{ name: 'pk_notes', expression: 'code > 0' }],
					},
				},
			);
			const diff = await comparePgDatabaseSchema(
				await createPgsqlAdapterForSchema(source),
				physicalOf(declared, source),
				{ ignoreUnmanagedExtensions: true },
			);
			expect(() =>
				generateMigrationSQL(diff, { includeDestructive: false }),
			).toThrow(
				'the primary key of table notes has the name pk_notes in the database. Its removal is destructive and is left out of this SQL: include the destructive changes, or give one of the two another name.',
			);
			await run(source, generateMigrationSQL(diff).join('\n'));
			expect(await changesOf(declared, source)).toEqual([]);
		});

		it('refuses a key or a table under the name of a key that stays', async () => {
			const source = await database(`
				CREATE TABLE $S.notes (id integer CONSTRAINT taken PRIMARY KEY);
				CREATE TABLE $S.places (id integer NOT NULL);
				CREATE TABLE $S.old (id integer CONSTRAINT leaving PRIMARY KEY);`);
			const id = { type: 'integer', primaryKey: true } as const;
			for (const declared of [
				schema(
					{ notes: { id }, places: { id } },
					{ places: { primaryKey: { name: 'taken' } } },
				),
				schema(
					{ notes: { id }, places: { id: 'integer' }, fresh: { id } },
					{
						places: { primaryKey: false },
						fresh: { primaryKey: { name: 'taken' } },
					},
				),
				// The name of the table is free after the change, the one of its key is not.
				schema(
					{
						notes: { id },
						places: { id: 'integer' },
						old: { id: 'integer' },
						leaving: { id },
					},
					{
						places: { primaryKey: false },
						old: { primaryKey: false },
						leaving: { primaryKey: { name: 'taken' } },
					},
				),
				schema(
					{ notes: { id }, places: { id: 'integer' }, taken: { id } },
					{ places: { primaryKey: false } },
				),
			])
				await expect(changesOf(declared, source)).rejects.toThrow(
					'the primary key of table notes has the name taken in the database',
				);
		});

		it('compares the order of a key and not its name', async () => {
			const source = await database(
				'CREATE TABLE $S.visits (a integer, b integer, CONSTRAINT live PRIMARY KEY (b, a))',
			);
			const visits = (columns: string[]) =>
				schema(
					{
						visits: {
							a: { type: 'integer', primaryKey: true },
							b: { type: 'integer', primaryKey: true },
						},
					},
					{ visits: { primaryKey: { columns, name: 'declared' } } },
				);
			expect(await changesOf(visits(['b', 'a']), source)).toEqual([]);
			const changes = await changesOf(visits(['a', 'b']), source);
			expect(changes).toEqual([
				`ALTER TABLE "${source}"."visits" DROP CONSTRAINT IF EXISTS "live";`,
				`ALTER TABLE "${source}"."visits" ADD CONSTRAINT "declared" PRIMARY KEY ("a", "b");`,
			]);
			await run(source, changes.join('\n'));
			expect(await keysOf(source)).toEqual(['visits: declared (a,b)']);

			// A foreign key that uses the key stops the change before any write.
			await run(
				source,
				'CREATE TABLE $S.photos (a integer, b integer, FOREIGN KEY (a, b) REFERENCES $S.visits (a, b))',
			);
			await expect(changesOf(visits(['b', 'a']), source)).rejects.toThrow(
				'Refusing to remove or replace primary key on "visits" ("a", "b"): foreign key "photos"("a", "b") may depend on it.',
			);
			expect(await keysOf(source)).toEqual(['visits: declared (a,b)']);
		});

		it('keeps one row for each parent when the key is a foreign key', async () => {
			const source = await database(`
				CREATE TABLE $S.parent (id integer PRIMARY KEY);
				CREATE TABLE $S.shared (parent_id integer CONSTRAINT one_each PRIMARY KEY REFERENCES $S.parent (id));`);
			const { file, declaration, library } = await exportsOf(source);
			for (const read of [file, declaration, library]) {
				expect(
					read.model.getRelationsFrom('parent').map(({ type }) => type),
				).toEqual(['hasOne']);
				expect(await keysOf(await copyOf(read))).toEqual([
					'parent: parent_pkey (id)',
					'shared: one_each (parent_id)',
				]);
			}
		});

		it('exports the order of a key with a column that JavaScript puts first', async () => {
			const source = await database(
				'CREATE TABLE $S.odd (b integer, "0" integer, PRIMARY KEY (b, "0"))',
			);
			const { file, declaration, library } = await exportsOf(source);
			for (const { model } of [file, declaration, library])
				expect(model.getTable('odd')?.primaryKey).toEqual(['b', '0']);
		});

		it('resolves an upsert on the name an introspected key has (#1969)', async () => {
			const source = await database(`
				CREATE TABLE $S.employees (id integer PRIMARY KEY, label text);
				INSERT INTO $S.employees VALUES (1, 'a');`);
			const adapter = await createPgsqlAdapterForSchema(source);
			const model = await adapter.introspect({ schema: source });
			const upsert = async (on: string, constraint: string) =>
				createOrm({ model, adapter: await createPgsqlAdapterForSchema(on) })
					.upsert('employees')
					.values({ id: 1, label: 'b' })
					.onConflictConstraint(constraint)
					.doUpdate({ label: 'b' })
					.execute();
			await upsert(source, 'employees_pkey');
			expect((await run(source, 'SELECT * FROM $S.employees')).rows).toEqual([
				{ id: 1, label: 'b' },
			]);
			await expect(upsert(source, 'pk_employees')).rejects.toMatchObject({
				message: expect.stringContaining(
					'constraint "pk_employees" for table "employees" does not exist',
				),
				code: '42704',
			});
			await expect(upsert(source, 'other')).rejects.toThrow(
				"constraint 'employees.other' is absent from the physical model",
			);

			const older = await database(`
				CREATE TABLE $S.employees (id integer CONSTRAINT pk_employees PRIMARY KEY, label text);
				INSERT INTO $S.employees VALUES (1, 'a');`);
			await upsert(older, 'pk_employees');
			expect((await run(older, 'SELECT * FROM $S.employees')).rows).toEqual([
				{ id: 1, label: 'b' },
			]);
		});

		it('reads an upsert on pk_<table> as one on the UNIQUE constraint of that name', async () => {
			const source = await database(`
				CREATE TABLE $S.staff_badges (id integer PRIMARY KEY, area integer, code integer, label text,
					CONSTRAINT "pk_staffBadges" UNIQUE (area, code));
				INSERT INTO $S.staff_badges VALUES (1, 2, 3, 'a');`);
			const { library } = await exportsOf(source);
			await createOrm({
				schema: library,
				adapter: await createPgsqlAdapterForSchema(source),
			})
				.upsert('staffBadges')
				.values({ id: 9, area: 2, code: 3, label: 'b' })
				.onConflictConstraint('pk_staffBadges')
				.doUpdate({ label: 'b' })
				.execute();
			expect((await run(source, 'SELECT * FROM $S.staff_badges')).rows).toEqual(
				[{ id: 1, area: 2, code: 3, label: 'b' }],
			);
		});

		it('follows the referenced column in a tree, whatever the order of the key', async () => {
			const source = await database(`
				CREATE TABLE $S.nodes (tenant_id integer, code integer UNIQUE, parent_code integer REFERENCES $S.nodes (code),
					PRIMARY KEY (tenant_id, code));
				INSERT INTO $S.nodes VALUES (7, 1, NULL), (7, 2, 1), (7, 3, 2);`);
			const nodes = (columns?: string[]) =>
				schema(
					{
						nodes: {
							tenant_id: { type: 'integer', primaryKey: true },
							code: { type: 'integer', primaryKey: true, unique: true },
							parent_code: ref('nodes', {
								references: ['code'],
								type: 'integer',
								nullable: true,
								roles: { parent: 'up', children: 'down' },
							}),
						},
					},
					columns && { nodes: { primaryKey: { columns } } },
				);
			for (const declared of [
				nodes(),
				nodes(['tenant_id', 'code']),
				nodes(['code', 'tenant_id']),
			]) {
				expect(
					declared.model
						.getTable('nodes')
						?.pseudoColumns?.map(({ targetColumn }) => targetColumn),
				).toEqual(['code']);
				const orm = createOrm({
					schema: declared,
					adapter: await createPgsqlAdapterForSchema(source),
				});
				expect(
					await orm.nql`nodes | where code = 3 | select code, parent_code | bind n
n | select code, ascendant.code as above`.all(),
				).toEqual([{ code: 3, above: [2, 1] }]);
			}
		});
	});

	describe('what a declaration cannot say (#1786)', () => {
		const PRINTED = '   ⚠️  ';

		async function database(sql: string) {
			const source = await emptySchema();
			if (sql.includes('$W'))
				onTestFinished(async () => {
					await (await getTestPool()).query(
						`DROP FOREIGN DATA WRAPPER IF EXISTS "${source}_w" CASCADE`,
					);
				});
			await run(source, sql);
			return source;
		}

		async function run(source: string, sql: string) {
			await (await getTestPool()).query(
				sql.replaceAll('$S', `"${source}"`).replaceAll('$W', `"${source}_w"`),
			);
		}

		const read = async (
			source: string,
			options: { tables?: string[]; exclude?: string[] } = {},
			url = process.env.DATABASE_URL as string,
		) => {
			const pool = new Pool({ connectionString: url });
			try {
				return await getSchemaFromDb(
					createPgAdapter(pool, { schemaName: source }),
					{ schema: source, ...options },
				);
			} finally {
				await pool.end();
			}
		};

		const list = (names?: readonly string[]) => names?.join(',') ?? '';

		/**
		 * The warnings of the library, after a check that the command gives the same,
		 * without those about row-level security: its file declares it.
		 */
		async function warnings(
			source: string,
			options: { tables?: string[]; exclude?: string[] } = {},
			url?: string,
		) {
			const library = (await read(source, options, url)).warnings ?? [];
			const { result, written } = await introspectInto(
				source,
				[
					...(options.tables ? ['--include', list(options.tables)] : []),
					...(options.exclude ? ['--exclude', list(options.exclude)] : []),
				],
				url,
			);
			expect(result.status).toBe(0);
			const lines = library
				.filter((line) => !line.includes('row-level security'))
				.map(escapeDiagnosticText);
			expect(printedIn(result.stdout)).toEqual(lines);
			expect(listedIn(written)).toEqual(
				lines.map((line) => line.replaceAll('*/', '*\\/')),
			);
			return library;
		}

		/**
		 * The warnings of each view for a role that cannot read every column: the
		 * library gives the columns the role may use, the command every column.
		 */
		async function views(
			source: string,
			options: { tables?: string[] } = {},
			url: string,
		) {
			const library = (await read(source, options, url)).warnings ?? [];
			const { result, written } = await introspectInto(
				source,
				options.tables ? ['--include', list(options.tables)] : [],
				url,
			);
			expect(result.status).toBe(0);
			const command = printedIn(result.stdout);
			expect(listedIn(written)).toEqual(
				command.map((line) => line.replaceAll('*/', '*\\/')),
			);
			return { library, command };
		}

		const printedIn = (stdout: string) =>
			stdout
				.split('\n')
				.filter((line) => line.startsWith(PRINTED))
				.map((line) => line.slice(PRINTED.length));

		const listedIn = (file: string) =>
			file
				.split('\n')
				.filter((line) => line.startsWith(' * - '))
				.map((line) => line.slice(' * - '.length));

		const noKey = (table: string) => `Table "${table}" has no primary key`;
		const cutKey = (table: string) =>
			`Table "${table}" has a primary key that this role cannot read whole, so the schema gives it none`;
		const hidden = (table: string, columns: string) =>
			`Table "${table}" has columns this role cannot select: ${columns}`;

		it('names each fact once, in one order, and keeps the declarations', async () => {
			const source = await database(UNSAID_FACTS_SQL);
			expect(await warnings(source)).toEqual(UNSAID_FACTS_WARNINGS);

			const { written, output } = await introspectInto(source);
			expect(
				afterHeader(written)
					.split('\n')
					.filter((line) => !line.startsWith('\t// This is a '))
					.join('\n'),
			).toBe(UNSAID_FACTS_DECLARATIONS.replaceAll('$S', source));

			const { model } = await loadSchema(output);
			expect(model.getTable('keyRefs')?.primaryKey).toBeUndefined();
			expect(model.getTable('keyOrder')?.primaryKey).toEqual(['b', 'a']);
			expect(model.getTable('keyId')?.primaryKey).toBeUndefined();
		});

		it('says nothing when the adapter does not read these facts', async () => {
			const source = await database(`
				CREATE TABLE $S.notes (id integer PRIMARY KEY);
				ALTER TABLE $S.notes ENABLE ROW LEVEL SECURITY;`);
			const pool = new Pool({ connectionString: process.env.DATABASE_URL });
			try {
				const adapter = createPgAdapter(pool, { schemaName: source });
				const introspect = adapter.introspect.bind(adapter);
				adapter.introspect = async (options) => {
					const { unsaid: _unread, ...result } = await introspect(options);
					return result as never;
				};
				expect(
					(await getSchemaFromDb(adapter, { schema: source })).warnings,
				).toBeUndefined();
			} finally {
				await pool.end();
			}
			expect((await read(source)).warnings).toHaveLength(1);
		});

		it('keeps row-level security in the model, not in the declaration', async () => {
			const source = await database(`
				CREATE TABLE $S.notes (id integer PRIMARY KEY);
				ALTER TABLE $S.notes ENABLE ROW LEVEL SECURITY;`);
			const { model, definition } = await read(source);
			const ddl = (of: ModelIR) =>
				schemaStatements(
					generateDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: of,
							schema: source,
						}),
					),
				);
			const table = (id: string, key: string) =>
				`CREATE TABLE "${source}"."notes" (\n  "id" ${id},\n  CONSTRAINT "${key}" PRIMARY KEY ("id")\n);`;
			expect(ddl(model)).toEqual([
				table('INT4 NOT NULL', 'notes_pkey'),
				`ALTER TABLE "${source}"."notes" ENABLE ROW LEVEL SECURITY;`,
			]);
			expect(ddl(schema(definition).model)).toEqual([
				table('INTEGER NOT NULL', 'pk_notes'),
			]);
		});

		describe('the row-level security of the source, in its file (#2122)', () => {
			/** A role of this test, which the policies of its schema name. */
			async function role(name: string) {
				const pool = await getTestPool();
				const quoted = `"${name.replaceAll('"', '""')}"`;
				await pool.query(`CREATE ROLE ${quoted}`);
				onTestFinished(async () => {
					await pool.query(`DROP OWNED BY ${quoted}; DROP ROLE ${quoted}`);
				});
				return quoted;
			}

			/** What PostgreSQL holds of the row-level security of a schema. */
			async function rowSecurityIn(
				source: string,
				connection?: { query: Pool['query'] },
			) {
				const pool = connection ?? (await getTestPool());
				const tables = await pool.query(
					`SELECT relname, relrowsecurity FROM pg_class
					 WHERE relnamespace = $1::regnamespace AND relkind IN ('r', 'p') ORDER BY relname`,
					[`"${source}"`],
				);
				const policies = await pool.query(
					`SELECT tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
					 FROM pg_policies WHERE schemaname = $1 ORDER BY tablename, policyname`,
					[source],
				);
				return { tables: tables.rows, policies: policies.rows };
			}

			const cli = (file: string, ...args: string[]) =>
				executeCli(join(file, '..'), args);

			const ddlOf = (file: string, target: string) =>
				cli(file, 'generate', 'ddl', '--schema', file, '--schema-name', target);

			/** What another database of the server has after these statements, in a session that has this setting. */
			async function elsewhere(source: string, sql: string, setting: string) {
				const pool = await getTestPool();
				const url = new URL(process.env.DATABASE_URL as string);
				url.pathname = `/${source}_copy`;
				await pool.query(`CREATE DATABASE "${source}_copy" TEMPLATE template0`);
				const client = new Client({
					connectionString: url.href,
					options: `-c standard_conforming_strings=${setting}`,
				});
				try {
					await client.connect();
					await client.query(`CREATE SCHEMA "${source}"`);
					await client.query(schemaStatements(sql.split('\n')).join('\n'));
					// PostgreSQL writes a literal as the setting of the reading session wants it.
					await client.query('SET standard_conforming_strings = on');
					return await rowSecurityIn(source, client);
				} finally {
					await client.end();
					await pool.query(`DROP DATABASE "${source}_copy"`);
				}
			}

			it.each(['preserve', 'snake_case'] as const)(
				'declares what verify then finds, and what its DDL creates again, with %s',
				async (casing) => {
					const source = await emptySchema();
					const app = await role(`${source}_app`);
					await run(
						source,
						String.raw`
						CREATE TABLE $S.user_accounts (id integer PRIMARY KEY, tenant_id text NOT NULL, note text NOT NULL);
						ALTER TABLE $S.user_accounts ENABLE ROW LEVEL SECURITY;
						CREATE POLICY own_rows ON $S.user_accounts TO ${app}
							USING (tenant_id = current_setting('app.tenant', true)) WITH CHECK (tenant_id <> '');
						CREATE POLICY "Tenant rows" ON $S.user_accounts AS RESTRICTIVE FOR SELECT USING (note <> 'a\b');
						CREATE TABLE $S.closed_rows (id integer PRIMARY KEY);
						ALTER TABLE $S.closed_rows ENABLE ROW LEVEL SECURITY;
						CREATE TABLE $S.later_rows (id integer PRIMARY KEY);
						CREATE POLICY own_rows ON $S.later_rows FOR UPDATE USING (id > 0);`,
					);
					const live = await rowSecurityIn(source);
					expect(live.tables).toEqual([
						{ relname: 'closed_rows', relrowsecurity: true },
						{ relname: 'later_rows', relrowsecurity: false },
						{ relname: 'user_accounts', relrowsecurity: true },
					]);
					expect(live.policies).toHaveLength(3);

					const { result, output } = await introspectInto(source, [
						'--db-casing',
						casing,
					]);
					expect(result.status, result.stderr).toBe(0);
					expect(printedIn(result.stdout)).toEqual([]);
					const verified = cli(
						output,
						'verify',
						'--db',
						process.env.DATABASE_URL as string,
						'--schema',
						output,
						'--schema-name',
						source,
						'--json',
					);
					expect(verified.status, verified.stderr).toBe(0);
					expect(
						JSON.parse(verified.stdout).issues.filter(
							({ type }: { type: string }) => /policy|rls/.test(type),
						),
					).toEqual([]);

					const pool = new Pool({ connectionString: process.env.DATABASE_URL });
					const model = await createPgAdapter(pool)
						.introspect({ schema: source })
						.finally(() => pool.end());
					const generated = ddlOf(output, source);
					expect(generated.status, generated.stderr).toBe(0);
					expect(await elsewhere(source, generated.stdout, 'off')).toEqual(
						live,
					);
					expect(
						await elsewhere(
							source,
							generateDDL(
								createPgPhysicalModel({
									mode: 'logical',
									model,
									schema: source,
								}),
							).join('\n'),
							'off',
						),
					).toEqual(live);
				},
			);

			it('says that its file imports the adapter, only when it does', async () => {
				const line =
					'Row-level security: the file imports withRowSecurity() from @dbsp/adapter-pgsql, which its project must have.';
				const forced =
					'Table "notes" has the option FORCE ROW LEVEL SECURITY. A copy does not have it.';
				const source = await database(`
					CREATE TABLE $S.notes (id integer PRIMARY KEY);
					ALTER TABLE $S.notes FORCE ROW LEVEL SECURITY;`);
				const without = await introspectInto(source, [
					'--db-casing',
					'preserve',
				]);
				expect(without.result.status, without.result.stderr).toBe(0);
				expect(without.written).toContain('notes');
				expect(without.result.stdout).not.toContain('Row-level security');
				expect(without.written).not.toContain('@dbsp/adapter-pgsql');
				expect(printedIn(without.result.stdout)).toEqual([forced]);
				expect(listedIn(without.written)).toEqual([forced]);
				const cased = await introspectInto(source, [
					'--db-casing',
					'snake_case',
				]);
				expect(cased.result.status, cased.result.stderr).toBe(0);
				expect(cased.written).toContain(
					"import { createPgAdapter } from '@dbsp/adapter-pgsql';\n",
				);
				expect(cased.result.stdout).not.toContain('Row-level security');
				await run(source, 'ALTER TABLE $S.notes ENABLE ROW LEVEL SECURITY');
				const { result, written } = await introspectInto(source, [
					'--db-casing',
					'preserve',
				]);
				expect(
					result.stdout.split('\n').filter((printed) => printed.includes(line)),
				).toHaveLength(1);
				expect(written).toContain(
					"import { withRowSecurity } from '@dbsp/adapter-pgsql';\n",
				);
				// The file declares the rest, so no warning says that a copy does not have it.
				expect(printedIn(result.stdout)).toEqual([forced]);
				expect((await read(source)).warnings).toEqual([
					'Table "notes" has row-level security. A copy does not have it, so a role that may read the table reads every row.',
					forced,
				]);
			});

			it.each([
				['a quote', '"', 'must not contain double-quote characters'],
				['a backslash', '\\', 'Unsafe SQL expression in role name'],
			])(
				'names a policy whose role the DDL refuses, with %s in its name',
				async (_case, character, reason) => {
					const source = await database(
						'CREATE TABLE $S.notes (id integer PRIMARY KEY);',
					);
					const name = `${source}${character}r`;
					await run(
						source,
						`CREATE POLICY readers ON $S.notes TO ${await role(name)} USING (true)`,
					);
					const { result, output } = await introspectInto(source);
					const [warning, ...others] = printedIn(result.stdout);
					expect(others).toEqual([]);
					expect(warning).toContain(
						'dbsp generate ddl refuses the policy "readers" of table "notes": ',
					);
					expect(warning).toContain(reason);
					const { model } = await loadSchema(output);
					expect(rowSecurityOf(model.getTable('notes'))).toEqual({
						enabled: false,
						policies: [
							{ name: 'readers', command: 'ALL', roles: [name], using: 'true' },
						],
					});
					const generated = ddlOf(output, source);
					expect(generated.status).not.toBe(0);
					expect(generated.stderr).toContain(reason);
				},
			);

			it('names a table with a policy that snake_case does not give back', async () => {
				const source = await database(`
					CREATE TABLE $S."Accounts" (id integer PRIMARY KEY);
					CREATE POLICY own ON $S."Accounts" USING (true);`);
				const { result } = await introspectInto(source, [
					'--db-casing',
					'snake_case',
				]);
				expect(printedIn(result.stdout)).toEqual([
					'dbCasing "snake_case" does not give back these names, so a query cannot read them: table "Accounts" becomes "accounts". Export with --db-casing preserve to use them, or leave a table out with --exclude.',
				]);
			});

			it('refuses another schema for a policy that uses its source, until the link is removed', async () => {
				const source = await database(`
					CREATE FUNCTION $S.known(name text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
					CREATE TABLE $S.notes (id integer PRIMARY KEY, name text NOT NULL);
					CREATE POLICY known ON $S.notes USING ($S.known(name));`);
				const target = await emptySchema();
				const { output, written } = await introspectInto(source);
				const link = `, boundTo: { schema: '${source}', objects: ['function ${source}.known(text)'] }`;
				expect(written).toContain(
					`{ name: 'known', command: 'ALL', using: '${source}.known(name)'${link} }`,
				);
				const own = ddlOf(output, source);
				expect(own.status, own.stderr).toBe(0);
				expect(own.stdout).toContain(
					`CREATE POLICY "known" ON "${source}"."notes" AS PERMISSIVE FOR ALL USING (${source}.known(name));`,
				);
				const refused = ddlOf(output, target);
				expect(refused.status).not.toBe(0);
				expect(refused.stderr).toContain(
					`- policy "known" of table "notes": function ${source}.known(text)`,
				);
				await writeFile(output, written.replace(link, ''));
				const generated = ddlOf(output, target);
				expect(generated.status, generated.stderr).toBe(0);
				await run(target, generated.stdout);
				expect((await rowSecurityIn(target)).policies).toEqual([
					{
						tablename: 'notes',
						policyname: 'known',
						permissive: 'PERMISSIVE',
						roles: ['public'],
						cmd: 'ALL',
						qual: `${source}.known(name)`,
						with_check: null,
					},
				]);
			});

			it('writes the names and the SQL of a policy as values only', async () => {
				const source = await database('');
				const sql = `name <> E'\`\${process.exit(9)}\`\\n\\'); throw 1; //'`;
				await run(
					source,
					`CREATE TABLE $S."__proto__" (name text NOT NULL);
					CREATE POLICY "it's \`\${x}\`\n*/" ON $S."__proto__" USING (${sql});`,
				);
				const { result, output } = await introspectInto(source, [
					'--db-casing',
					'preserve',
				]);
				expect(result.status, result.stderr).toBe(0);
				const { model } = await loadSchema(output);
				expect(rowSecurityOf(model.getTable('__proto__'))).toEqual({
					enabled: false,
					policies: [
						{
							name: `it's \`\${x}\`\n*/`,
							command: 'ALL',
							using: `(name <> '\`\${process.exit(9)}\`\n''); throw 1; //'::text)`,
						},
					],
				});
			});

			it('leaves the previous file when the policies cannot be read', async () => {
				const source = await database(
					'CREATE TABLE $S.notes (id integer PRIMARY KEY);',
				);
				const url = await readerOf(source, ['(id) ON notes']);
				await run(
					source,
					`ALTER ROLE "${source}_reader" SET lock_timeout = '100ms'`,
				);
				const locking = await (await getTestPool()).connect();
				onTestFinished(async () => {
					await locking.query('ROLLBACK');
					locking.release();
				});
				await locking.query(
					'BEGIN; LOCK TABLE pg_catalog.pg_policy IN ACCESS EXCLUSIVE MODE',
				);
				const { result, written } = await introspectInto(source, [], url);
				expect(result.status).not.toBe(0);
				expect(result.stderr).toContain(
					'canceling statement due to lock timeout',
				);
				expect(written).toBe('previous export');
			});
		});

		it('says nothing of what a copy has', async () => {
			const source = await database(`
				CREATE DOMAIN $S.code AS text COLLATE "C";
				CREATE TABLE $S.target (id integer PRIMARY KEY, a integer, b integer,
					CONSTRAINT u_pair UNIQUE NULLS NOT DISTINCT (a, b) DEFERRABLE,
					CONSTRAINT u_cover UNIQUE (b, a) INCLUDE (id),
					CONSTRAINT u_plain UNIQUE (a, b));
				CREATE TABLE $S.linked (id integer PRIMARY KEY, a integer, b integer,
					c integer CONSTRAINT f_loose REFERENCES $S.target NOT ENFORCED,
					CONSTRAINT f_full FOREIGN KEY (a, b) REFERENCES $S.target (a, b) MATCH FULL);
				ALTER TABLE $S.linked ADD CONSTRAINT f_late FOREIGN KEY (id) REFERENCES $S.target NOT VALID;
				CREATE UNIQUE INDEX i_nulls ON $S.linked (a, b) NULLS NOT DISTINCT;
				CREATE INDEX i_filled ON $S.linked (b) WITH (fillfactor = 70);
				CREATE TABLE $S.items (
					id serial PRIMARY KEY,
					code $S.code NOT NULL,
					n integer NOT NULL GENERATED ALWAYS AS IDENTITY,
					target_id integer REFERENCES $S.target DEFERRABLE INITIALLY DEFERRED
				);
				CREATE INDEX i_code ON $S.items (code);
				CREATE INDEX i_hash ON $S.items USING hash (n);
				CREATE VIEW $S.listing AS SELECT n FROM $S.items;`);
			expect(await warnings(source)).toEqual([
				noKey('listing'),
				`Type "${source}.code" is not created by the DDL of this schema: it must exist before the tables that use it.`,
				'Table "items" has the identity column "n". A copy has an ordinary column.',
				'"listing" is a view. A copy has an ordinary table.',
			]);
		});

		it('names the triggers and rules of the user only', async () => {
			const source = await database(`
				CREATE FUNCTION $S.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
				CREATE TABLE $S.target (id integer PRIMARY KEY);
				CREATE TABLE $S.items (id integer PRIMARY KEY REFERENCES $S.target);
				CREATE CONSTRAINT TRIGGER t_checked AFTER INSERT ON $S.items FOR EACH ROW EXECUTE FUNCTION $S.noop();
				CREATE TABLE $S.parts (id integer PRIMARY KEY) PARTITION BY LIST (id);
				CREATE TABLE $S.part PARTITION OF $S.parts DEFAULT;
				CREATE TRIGGER t_parts AFTER INSERT ON $S.parts FOR EACH ROW EXECUTE FUNCTION $S.noop();
				CREATE VIEW $S.listing AS SELECT id FROM $S.items;
				CREATE RULE r_listing AS ON DELETE TO $S.listing DO INSTEAD NOTHING;
				CREATE VIEW $S.nothing AS SELECT;
				CREATE TRIGGER t_nothing INSTEAD OF INSERT ON $S.nothing FOR EACH ROW EXECUTE FUNCTION $S.noop();`);
			expect(await warnings(source)).toEqual([
				noKey('listing'),
				'Table "items" has the trigger "t_checked". A copy does not have it.',
				'View "listing" has the rule "r_listing". A copy does not have it.',
				'"listing" is a view. A copy has an ordinary table.',
				'View "nothing" has the trigger "t_nothing". A copy does not have it.',
				'"nothing" is a view. A copy does not have it.',
				'Table "part" is a partition of another table. A copy has an ordinary table.',
				'Table "parts" has the trigger "t_parts". A copy does not have it.',
				'Table "parts" is partitioned. A copy has an ordinary table.',
			]);
		});

		it('follows the table filters, by the name of the relation', async () => {
			const source = await database(`
				CREATE TYPE $S.no_label AS ENUM ();
				CREATE FUNCTION $S.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
				CREATE TABLE $S.active (n integer NOT NULL, kind $S.no_label);
				CREATE TRIGGER t_active AFTER INSERT ON $S.active FOR EACH ROW EXECUTE FUNCTION $S.noop();
				CREATE MATERIALIZED VIEW $S.mat AS SELECT n FROM $S.active;
				CREATE VIEW $S.nothing AS SELECT;
				CREATE TABLE $S.words (id integer PRIMARY KEY, kinds $S.no_label[]);
				CREATE TABLE $S.parent (n integer NOT NULL);
				CREATE TABLE $S.child () INHERITS ($S.parent);`);
			const mat = '"mat" is a materialized view. A copy does not have it.';
			const nothing = '"nothing" is a view. A copy does not have it.';
			const trigger =
				'Table "active" has the trigger "t_active". A copy does not have it.';
			const noLabel = 'Enum "no_label" has no labels. A copy does not have it.';
			const type = (name: string) =>
				`Type "${source}.${name}" is not created by the DDL of this schema: it must exist before the tables that use it.`;
			const parent =
				'Table "parent" has tables that inherit from it, and a read of it includes their rows. A copy reads its own rows only.';
			expect(await warnings(source, { tables: ['mat'] })).toEqual([
				mat,
				noLabel,
			]);
			expect(await warnings(source, { tables: ['noth*'] })).toEqual([
				nothing,
				noLabel,
			]);
			expect(await warnings(source, { tables: ['nothing'] })).toEqual([
				nothing,
				noLabel,
			]);
			const all = await warnings(source);
			for (const [name, absent] of [
				['mat', [mat]],
				['nothing', [nothing]],
				['active', [noKey('active'), trigger]],
			] as const) {
				expect(all).toEqual(expect.arrayContaining([...absent]));
				expect(await warnings(source, { exclude: [name] })).toEqual(
					all.filter((text) => !(absent as readonly string[]).includes(text)),
				);
			}
			expect(await warnings(source, { tables: ['active'] })).toEqual([
				noKey('active'),
				type('no_label'),
				trigger,
			]);
			expect(await warnings(source, { tables: ['words'] })).toEqual([
				type('no_label'),
			]);
			expect(await warnings(source, { tables: ['parent'] })).toEqual([
				noKey('parent'),
				parent,
				noLabel,
			]);
			expect(
				await warnings(source, {
					exclude: ['mat', 'nothing', 'active', 'words', 'child'],
				}),
			).toEqual([noKey('parent'), parent, noLabel]);
			// The only table that uses the type is excluded.
			await run(source, 'ALTER TABLE $S.active DROP COLUMN kind');
			expect(
				await warnings(source, {
					tables: ['words', 'mat'],
					exclude: ['words'],
				}),
			).toEqual([mat, noLabel]);
		});

		it('names an enum without labels when the role cannot read its column', async () => {
			const source = await database(`
				CREATE TYPE $S.no_label AS ENUM ();
				CREATE TABLE $S.items (n integer NOT NULL, hidden $S.no_label[]);`);
			const url = await readerOf(source, ['(n) ON items']);
			// The command reads the column, so its type is one the file needs.
			expect(await views(source, {}, url)).toEqual({
				library: [
					noKey('items'),
					'Enum "no_label" has no labels. A copy does not have it.',
				],
				command: [
					noKey('items'),
					hidden('items', '"hidden"'),
					`Type "${source}.no_label" is not created by the DDL of this schema: it must exist before the tables that use it.`,
				],
			});
		});

		it('names a generated column that the role cannot select (#1740)', async () => {
			const source = await database(`
				CREATE TABLE $S.computed (n integer NOT NULL,
					g integer GENERATED ALWAYS AS (n * 2) STORED);`);
			const url = await readerOf(source, ['(n) ON computed']);
			const generated =
				'Table "computed" has the generated column "g". A copy has an ordinary column.';
			expect(await views(source, {}, url)).toEqual({
				library: [noKey('computed'), generated],
				command: [noKey('computed'), hidden('computed', '"g"'), generated],
			});
		});

		it('names a sequence by the tables that the role can see', async () => {
			const source = await database(`
				CREATE TABLE $S.owner (n integer PRIMARY KEY);
				CREATE SEQUENCE $S.numbers OWNED BY $S.owner.n;
				CREATE TABLE $S.items (n bigint PRIMARY KEY DEFAULT nextval('$S.numbers'));
				CREATE TABLE $S.other (n integer PRIMARY KEY);`);
			const url = await readerOf(source, [' ON items', ' ON other']);
			const used = [
				'A copy does not have the sequence "numbers", which belongs to a column of a table that was not read. A default that takes its numbers from it needs it.',
			];
			// A role with SELECT alone does not see the keys, which the command reads.
			expect(await views(source, {}, url)).toEqual({
				library: [cutKey('items'), cutKey('other'), ...used],
				command: used,
			});
			expect(await views(source, { tables: ['other'] }, url)).toEqual({
				library: [cutKey('other')],
				command: [],
			});
			// The owner is read, and the table that uses the sequence is not.
			const reader = `"${source}_reader"`;
			await run(
				source,
				`REVOKE SELECT ON $S.items FROM ${reader}; GRANT SELECT ON $S.owner TO ${reader}`,
			);
			expect(await views(source, { tables: ['items'] }, url)).toEqual({
				library: [],
				command: [],
			});
		});

		it('names the sequence of a default when the export has no copy of it', async () => {
			const source = await database(`
				CREATE TABLE $S.target (n integer PRIMARY KEY);
				CREATE TABLE $S.owner (n integer PRIMARY KEY);
				CREATE SEQUENCE $S.numbers OWNED BY $S.owner.n;
				CREATE TABLE $S.items (n integer PRIMARY KEY, target_n integer NOT NULL
					DEFAULT (nextval('$S.numbers') + length('a\\b')) REFERENCES $S.target);`);
			expect(await warnings(source, { tables: ['items', 'target'] })).toEqual([
				'A copy does not have the sequence "numbers", which belongs to column "n" of table "owner". A default that takes its numbers from it needs it.',
			]);
		});

		it('names the order of the index of an EXCLUDE constraint', async () => {
			const source = await database(`
				CREATE TABLE $S.items (n integer PRIMARY KEY, m integer NOT NULL,
					CONSTRAINT x_m EXCLUDE USING btree (m DESC NULLS LAST WITH =));`);
			expect(await warnings(source)).toEqual([
				'Table "items" has the EXCLUDE constraint "x_m". A copy does not have it.',
				'Table "items" has the index "x_m" with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.',
			]);
		});

		it('names the storage parameters of the TOAST table', async () => {
			const source = await database(`
				CREATE TABLE $S.items (n integer PRIMARY KEY, body text NOT NULL)
					WITH (fillfactor = 70, toast.autovacuum_enabled = false);`);
			expect(await warnings(source)).toEqual([
				'Table "items" has the storage parameters "fillfactor", "toast.autovacuum_enabled". A copy does not have them.',
			]);
		});

		it('names an index for the order or the collation of any of its columns', async () => {
			const source = await database(`
				CREATE TABLE $S.items (n integer PRIMARY KEY, a text NOT NULL, b text NOT NULL);
				CREATE INDEX i_collation ON $S.items (a, b COLLATE "C");
				CREATE INDEX i_first ON $S.items (a NULLS FIRST);
				CREATE INDEX i_plain ON $S.items (a, b);
				CREATE INDEX i_second ON $S.items (a, b DESC);
				CREATE TABLE $S.parts (n integer PRIMARY KEY) PARTITION BY LIST (n);
				CREATE INDEX i_parts ON $S.parts (n DESC);`);
			expect(
				(await warnings(source)).filter((text) => text.includes('index')),
			).toEqual([
				'Table "items" has the indexes "i_collation", "i_first", "i_second", each with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.',
				'Table "parts" has the index "i_parts" with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.',
			]);
		});

		it('names a sequence for a default, not for a generated column', async () => {
			const source = await database(`
				CREATE TABLE $S.owner (n integer PRIMARY KEY);
				CREATE SEQUENCE $S.numbers OWNED BY $S.owner.n;
				CREATE TABLE $S.computed (n integer PRIMARY KEY,
					r regclass GENERATED ALWAYS AS ('$S.numbers'::regclass) STORED);
				CREATE TABLE $S.first (n bigint PRIMARY KEY DEFAULT nextval('$S.numbers'));
				CREATE TABLE $S.second (n bigint PRIMARY KEY DEFAULT nextval('$S.numbers'));`);
			const sequence =
				'A copy does not have the sequence "numbers", which belongs to column "n" of table "owner". A default that takes its numbers from it needs it.';
			expect(await warnings(source, { tables: ['second'] })).toEqual([
				sequence,
			]);
			expect(await warnings(source, { tables: ['computed'] })).toEqual([
				'Table "computed" has the generated column "r". A copy has an ordinary column.',
			]);
		});

		it('says nothing of the order of an invalid index', async () => {
			const source = await database(`
				CREATE TABLE $S.parts (n integer PRIMARY KEY, m integer NOT NULL) PARTITION BY LIST (n);
				CREATE TABLE $S.part PARTITION OF $S.parts DEFAULT;
				CREATE INDEX i_invalid ON ONLY $S.parts (m DESC);
				CREATE INDEX i_valid ON $S.part (m DESC);`);
			expect(
				(await warnings(source)).filter((text) => text.includes('index')),
			).toEqual([
				'Table "part" has the index "i_valid" with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.',
			]);
		});

		it('says nothing of the tables of dbsp', async () => {
			const source = await database(`
				CREATE FUNCTION $S.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
				CREATE TABLE $S.dbsp_ledger_event (id integer PRIMARY KEY);
				CREATE TRIGGER t_ledger AFTER INSERT ON $S.dbsp_ledger_event FOR EACH ROW EXECUTE FUNCTION $S.noop();
				CREATE TABLE $S.notes (id integer PRIMARY KEY);
				CREATE TRIGGER t_notes AFTER INSERT ON $S.notes FOR EACH ROW EXECUTE FUNCTION $S.noop();`);
			expect(await warnings(source)).toEqual([
				'Table "notes" has the trigger "t_notes". A copy does not have it.',
			]);
		});

		it.each([
			{
				title: 'by the table that uses the sequence, its owner excluded',
				options: { exclude: ['owner'] },
			},
			{
				title: 'by the table that uses the sequence alone',
				options: { tables: ['users'] },
			},
			{
				title: 'by the table that owns the sequence alone',
				options: { tables: ['owner'] },
			},
			{ title: 'by both, once', options: {} },
		])(
			'names a sequence that belongs to a column: $title',
			async ({ options }) => {
				const source = await database(`
				CREATE TABLE $S.owner (a integer PRIMARY KEY);
				CREATE SEQUENCE $S.numbers OWNED BY $S.owner.a;
				CREATE TABLE $S.users (a bigint PRIMARY KEY DEFAULT nextval('$S.numbers'));`);
				expect(await warnings(source, options)).toEqual([
					'A copy does not have the sequence "numbers", which belongs to column "a" of table "owner". A default that takes its numbers from it needs it.',
				]);
			},
		);

		it.each([
			{
				title: 'a SERIAL with another increment',
				sql: `CREATE TABLE $S.items (n serial PRIMARY KEY);
					ALTER SEQUENCE $S.items_n_seq INCREMENT BY 5;`,
				sequence: 'items_n_seq',
			},
			{
				title: 'a second sequence of a SERIAL column',
				sql: `CREATE TABLE $S.items (n serial PRIMARY KEY);
					CREATE SEQUENCE $S.second OWNED BY $S.items.n;`,
				sequence: 'second',
			},
			{
				title: 'a column whose default uses it, as another table does',
				sql: `CREATE TABLE $S.items (n bigint PRIMARY KEY);
					CREATE SEQUENCE $S.shared INCREMENT BY 2 OWNED BY $S.items.n;
					ALTER TABLE $S.items ALTER n SET DEFAULT nextval('$S.shared');
					CREATE TABLE $S.users (n bigint PRIMARY KEY DEFAULT nextval('$S.shared'));`,
				sequence: 'shared',
			},
			{
				title: 'a default by a text without a schema',
				sql: `CREATE TABLE $S.items (n integer PRIMARY KEY);
					CREATE SEQUENCE $S.late OWNED BY $S.items.n;
					ALTER TABLE $S.items ALTER n SET DEFAULT nextval('late'::text);`,
				sequence: 'late',
			},
		])('names the sequence of $title', async ({ sql, sequence }) => {
			const source = await database(sql);
			expect(await warnings(source)).toEqual([
				`A copy does not have the sequence "${sequence}", which belongs to column "n" of table "items". A default that takes its numbers from it needs it.`,
			]);
		});

		it('says nothing of the sequence of a SERIAL, nor of an index with the collation of its column', async () => {
			const source = await database(`
				CREATE TABLE $S.items (n serial PRIMARY KEY, word text COLLATE "C" NOT NULL);
				CREATE INDEX i_word ON $S.items (word);`);
			expect(await warnings(source)).toEqual([
				'Table "items" has a column with a collation of its own: "word" ("C"). A copy has the one of its type.',
			]);
		});

		it('writes each warning on one line, so that two names stay two names', async () => {
			const names = ['a\nb', 'a\u2028b', 'a*/b', 'a* /b', 'a\\b'];
			const source = await database(
				names
					.map(
						(name) => `
							CREATE TABLE $S."t${name}" (n integer PRIMARY KEY);
							COMMENT ON TABLE $S."t${name}" IS 'secret text';
							CREATE VIEW $S."v${name}" AS SELECT n FROM $S."t${name}";`,
					)
					.join('\n'),
			);
			const { result, written, output } = await introspectInto(source, [
				'--db-casing',
				'preserve',
			]);
			expect(result.status).toBe(0);
			const expected = (end: string) => {
				// This warning writes the name as it is, before the encoding of the line.
				const plain = ['\\nb', '* /b', `${end}b`, '\\\\b', '\\u2028b'];
				const quoted = ['\\\\nb', '* /b', `${end}b`, '\\\\\\\\b', '\\u2028b'];
				return [
					...plain.map((rest) => `Table "va${rest}" has no primary key`),
					...quoted.map(
						(rest) => `"va${rest}" is a view. A copy has an ordinary table.`,
					),
					...quoted.map(
						(rest) =>
							`Table "ta${rest}" has a comment on itself. A copy does not have it.`,
					),
				];
			};
			expect(printedIn(result.stdout)).toEqual(expected('*/'));
			expect(listedIn(written)).toEqual(expected('*\\/'));
			expect(written).not.toContain('secret text');
			const { model } = await loadSchema(output);
			expect([...model.tables.keys()].sort()).toEqual(
				[
					...names.map((name) => `t${name}`),
					...names.map((name) => `v${name}`),
				].sort(),
			);
			for (const table of model.tables.values())
				expect(table.columns).toEqual([
					expect.objectContaining({ name: 'n', type: 'integer' }),
				]);
			const lines = afterHeader(written).split('\n');
			expect(
				lines.filter((line, at) =>
					lines[at - 1]?.startsWith('\t// This is a '),
				),
			).toEqual(lines.filter((line) => /^\t['"]v/.test(line)));
			expect(lines.filter((line) => /^\t['"]v/.test(line))).toHaveLength(5);
			// The header has the guidance, one line for each warning, and nothing else.
			const head = written.slice(0, written.indexOf(' */\n')).split('\n');
			expect(head.slice(head.indexOf(' * Warnings of the export:'))).toEqual([
				' * Warnings of the export:',
				...expected('*\\/').map((line) => ` * - ${line}`),
				'',
			]);
			expect((await read(source)).warnings).toContain(
				'"va\u2028b" is a view. A copy has an ordinary table.',
			);
		});

		it('always says that the file is to complete, and lists nothing without a warning', async () => {
			const bare = await database(
				'CREATE TABLE $S.notes (id integer PRIMARY KEY, body text NOT NULL)',
			);
			const header = (file: string) =>
				file.slice(0, file.indexOf(' */\n')).split('\n').slice(4);
			const guidance = [
				' *',
				' * This file is a starting point to complete. `dbsp verify` can report what it',
				' * does not declare, and `dbsp apply` can change or remove it: run `dbsp verify`',
				' * before `dbsp apply`.',
			];
			expect(await warnings(bare)).toEqual([]);
			expect((await read(bare)).warnings).toBeUndefined();
			expect(header((await introspectInto(bare)).written)).toEqual([
				...guidance,
				'',
			]);
			const old = await database('CREATE TABLE $S.notes (body text NOT NULL)');
			expect(await warnings(old)).toEqual([noKey('notes')]);
			expect(header((await introspectInto(old)).written)).toEqual([
				...guidance,
				' *',
				' * Warnings of the export:',
				' * - Table "notes" has no primary key',
				'',
			]);
			await run(old, 'CREATE INDEX i_body ON $S.notes (lower(body))');
			await run(old, 'ALTER TABLE $S.notes ADD PRIMARY KEY (body)');
			expect(await warnings(old)).toEqual([
				'Expression index "i_body" on table "notes" cannot be represented in the schema. It may be reported as destructive drift; list it in externalIndexes to keep it.',
			]);
		});

		it('says above a view and a foreign table what they are', async () => {
			const source = await database(`
				CREATE VIEW $S.user_listing AS SELECT 1 AS n;
				CREATE FOREIGN DATA WRAPPER $W;
				CREATE SERVER $W FOREIGN DATA WRAPPER $W;
				CREATE FOREIGN TABLE $S.web_items (n integer NOT NULL) SERVER $W;`);
			const { written, output } = await introspectInto(source);
			expect(afterHeader(written).split('\n').slice(3, 14)).toEqual([
				'',
				'export const dbSchema = schema({',
				'\t// This is a view in the database. `dbsp generate ddl` creates an ordinary table.',
				'\tuserListing: {',
				"\t\tn: { type: 'integer', nullable: true } /* from: int4 */,",
				'\t},',
				'',
				'\t// This is a foreign table in the database. `dbsp generate ddl` creates an ordinary table.',
				'\twebItems: {',
				"\t\tn: 'integer' /* from: int4 */,",
				'\t}',
			]);
			expect(listedIn(written)).toEqual([
				noKey('user_listing'),
				noKey('web_items'),
				'"user_listing" is a view. A copy has an ordinary table.',
				'"web_items" is a foreign table. A copy has an ordinary table.',
			]);
			const ddl = executeCli(join(output, '..'), [
				'generate',
				'ddl',
				'--schema',
				output,
				'--schema-name',
				source,
			]);
			expect(ddl.status, ddl.stderr).toBe(0);
			expect(ddl.stdout.match(/CREATE TABLE [^;]*;/g)).toEqual([
				`CREATE TABLE "${source}"."user_listing" (\n  "n" INTEGER\n);`,
				`CREATE TABLE "${source}"."web_items" (\n  "n" INTEGER NOT NULL\n);`,
			]);
		});

		/** The new read is the only one that asks for this attribute. */
		const isNewRead = (query: unknown) =>
			(typeof query === 'string'
				? query
				: ((query as { text?: string })?.text ?? '')
			).includes('relforcerowsecurity');

		it('reads these facts for an export only', async () => {
			const source = await database(`
				CREATE TABLE $S.notes (id integer NOT NULL);
				ALTER TABLE $S.notes FORCE ROW LEVEL SECURITY;`);
			const pool = new Pool({ connectionString: process.env.DATABASE_URL });
			onTestFinished(() => pool.end());
			const adapter = createPgAdapter(pool, { schemaName: source });
			const query = vi.spyOn(Client.prototype, 'query');
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			onTestFinished(() => {
				query.mockRestore();
				log.mockRestore();
			});
			const reads = async (work: () => Promise<unknown>) => {
				query.mockClear();
				await work();
				expect(query.mock.calls.length).toBeGreaterThan(0);
				return query.mock.calls.filter(([text]) => isNewRead(text)).length;
			};
			let output = '';
			expect(
				await reads(async () => {
					({ output } = await exportCatalog(source));
				}),
			).toBe(1);
			expect(
				await reads(() => getSchemaFromDb(adapter, { schema: source })),
			).toBe(1);
			const { model } = await loadSchema(output);
			expect(
				await reads(() =>
					comparePgDatabaseSchema(
						adapter,
						createPgPhysicalModel({ mode: 'logical', model, schema: source }),
						{ ignoreUnmanagedExtensions: true },
					),
				),
			).toBe(0);
			expect(await reads(() => adapter.introspect({ schema: source }))).toBe(0);
			const exitCode = process.exitCode;
			try {
				expect(
					await reads(() =>
						verifyCommand.parseAsync(
							[
								'--db',
								process.env.DATABASE_URL as string,
								'--schema',
								output,
								'--schema-name',
								source,
							],
							{ from: 'user' },
						),
					),
				).toBe(0);
			} finally {
				process.exitCode = exitCode;
			}

			const asked = await adapter.introspect({ schema: source, unsaid: true });
			const plain = await adapter.introspect({ schema: source });
			expect(asked.unsaid).toEqual([
				{
					kind: 'accessControl',
					relation: 'notes',
					text: 'Table "notes" has the option FORCE ROW LEVEL SECURITY. A copy does not have it.',
				},
			]);
			expect(plain).not.toHaveProperty('unsaid');
			expect(plain.warnings).toEqual([noKey('notes')]);
			expect(asked.warnings).toEqual(plain.warnings);
			const queries = async (unsaid: boolean) => {
				query.mockClear();
				await adapter.introspect({ schema: source, unsaid });
				return query.mock.calls.length;
			};
			expect((await queries(true)) - (await queries(false))).toBe(1);
			const silent = await getSchemaFromDb(
				{
					introspect: async (options?: IntrospectionOptions) => {
						const { unsaid: _, ...rest } = await adapter.introspect(options);
						return {
							...rest,
							getTable: (name: string) => rest.tables.get(name),
						};
					},
				},
				{ schema: source },
			);
			expect(silent.warnings).toEqual([noKey('notes')]);
		});

		it('fails, and leaves the file as it was, when the read of these facts fails', async () => {
			const source = await database(
				'CREATE TABLE $S.notes (id integer PRIMARY KEY)',
			);
			const { output } = await exportCatalog(source);
			await writeFile(output, 'previous export');
			const query = Client.prototype.query;
			const broken = vi
				.spyOn(Client.prototype, 'query')
				.mockImplementation(function (this: Client, ...args: unknown[]) {
					if (isNewRead(args[0])) {
						if (typeof args[0] === 'string') args[0] = 'SELECT 1 / 0, $1::text';
						else
							args[0] = {
								...(args[0] as object),
								text: 'SELECT 1 / 0, $1::text',
							};
					}
					return Reflect.apply(query, this, args);
				} as never);
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const exit = vi.spyOn(process, 'exit').mockImplementation(((
				code?: number,
			) => {
				throw new Error(`exit ${code}`);
			}) as never);
			onTestFinished(() => {
				for (const spy of [broken, log, error, exit]) spy.mockRestore();
			});
			await expect(
				introspectCommand.parseAsync(
					[
						'--db',
						process.env.DATABASE_URL as string,
						'--schema-name',
						source,
						'--out',
						output,
					],
					{ from: 'user' },
				),
			).rejects.toThrow('exit 1');
			expect(error.mock.calls).toEqual([['❌ division by zero']]);
			expect(log.mock.calls.flat().join('\n')).not.toContain(
				'Generated schema',
			);
			expect(await readFile(output, 'utf8')).toBe('previous export');
			await expect(read(source)).rejects.toThrow('division by zero');

			// The transaction of the caller goes on.
			const client = await (await getTestPool()).connect();
			try {
				await client.query('BEGIN');
				await expect(
					getSchemaFromDb(
						createPgAdapter(client, {
							borrowedClient: true,
							schemaName: source,
						}),
						{ schema: source },
					),
				).rejects.toThrow('division by zero');
				expect((await client.query('SELECT 1 AS one')).rows).toEqual([
					{ one: 1 },
				]);
			} finally {
				await client.query('ROLLBACK');
				client.release();
			}
		});

		it('names the relations that the role may use, and no other', async () => {
			const source = await database(`
				CREATE FUNCTION $S.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
				CREATE TABLE $S.active (n integer NOT NULL, secret integer NOT NULL);
				CREATE TRIGGER t_active AFTER INSERT ON $S.active FOR EACH ROW EXECUTE FUNCTION $S.noop();
				CREATE MATERIALIZED VIEW $S.mat AS SELECT n FROM $S.active;
				CREATE VIEW $S.nothing AS SELECT;
				CREATE TABLE $S.open (n integer NOT NULL);`);
			const url = await readerOf(source, ['(n) ON open']);
			const trigger = [
				noKey('active'),
				noKey('open'),
				'Table "active" has the trigger "t_active". A copy does not have it.',
			];
			expect(await views(source, {}, url)).toEqual({
				library: [noKey('open')],
				command: [noKey('open')],
			});
			const grant = (right: string) =>
				run(source, `GRANT ${right} TO "${source}_reader"`);
			for (const right of ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) {
				await grant(`${right} (n) ON $S.active`);
				const [active, ...rest] = trigger;
				expect(await views(source, {}, url)).toEqual({
					library: trigger,
					command: [
						active,
						hidden('active', right === 'SELECT' ? '"secret"' : '"n", "secret"'),
						...rest,
					],
				});
				await run(
					source,
					`REVOKE ${right} (n) ON $S.active FROM "${source}_reader"`,
				);
				expect((await read(source, {}, url)).warnings).toEqual([noKey('open')]);
			}
			await grant('SELECT ON $S.active, $S.mat, $S.nothing');
			const both = [
				...trigger,
				'"mat" is a materialized view. A copy does not have it.',
				'"nothing" is a view. A copy does not have it.',
			];
			expect(await views(source, {}, url)).toEqual({
				library: both,
				command: both,
			});
			// The owner of a table that has no other right on it.
			await run(
				source,
				`REVOKE ALL ON $S.active, $S.mat, $S.nothing FROM "${source}_reader";
				ALTER TABLE $S.active OWNER TO "${source}_reader";
				REVOKE ALL ON $S.active FROM "${source}_reader"`,
			);
			// The owner sees every column, and selects none of them.
			const [active, ...rest] = trigger;
			expect(await views(source, {}, url)).toEqual({
				library: trigger,
				command: [active, hidden('active', '"n", "secret"'), ...rest],
			});
		});

		it('gives a comment to its own column', async () => {
			const source = await database(`
				CREATE TABLE $S.a ("b.c" integer PRIMARY KEY);
				CREATE TABLE $S."a.b" (c integer PRIMARY KEY);
				COMMENT ON COLUMN $S.a."b.c" IS 'secret text';`);
			const { model } = await read(source);
			expect(await warnings(source)).toEqual([
				'Table "a" has a comment on the column "b.c". A copy does not have it.',
			]);
			expect(model.getTable('a.b')?.columns[0]).not.toHaveProperty('comment');
		});

		it('takes the schema of the connection, by its exact name, and no other', async () => {
			const source = await database(`
				CREATE TABLE $S.notes (id integer PRIMARY KEY);
				COMMENT ON TABLE $S.notes IS 'x';`);
			const quoted = `${source}"q`;
			const pool = await getTestPool();
			await pool.query(`
				CREATE SCHEMA "${source}""q";
				CREATE TABLE "${source}""q".notes (id integer PRIMARY KEY);
				ALTER TABLE "${source}""q".notes FORCE ROW LEVEL SECURITY;`);
			onTestFinished(async () => {
				await pool.query(`DROP SCHEMA "${source}""q" CASCADE`);
			});
			const own = new Pool({ connectionString: process.env.DATABASE_URL });
			onTestFinished(() => own.end());
			const facts = async (name: string) =>
				(
					await createPgAdapter(own).introspect({ schema: name, unsaid: true })
				).unsaid?.map(({ kind }) => kind);
			expect(await facts(source)).toEqual([]);
			expect(await facts(quoted)).toEqual(['accessControl']);
		});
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
				schema: source,
			});
			expect(schemaStatements(generateDDL(desired))).toEqual([
				'CREATE TABLE "dbsp_serial_collision"."widgets" (\n  "id" INT4 NOT NULL DEFAULT nextval(\'dbsp_serial_collision.widgets_id_seq1\'::regclass)\n);',
			]);
			// In another schema, the default would take its numbers from this one.
			expect(() =>
				createPgPhysicalModel({ mode: 'logical', model, schema: target }),
			).toThrow(
				'- default of column "id" of table "widgets": sequence dbsp_serial_collision.widgets_id_seq1\n',
			);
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

	it.each([
		[
			'smallserial',
			'int2',
			'items_n_seq',
			'ALTER SEQUENCE items_n_seq INCREMENT 5',
		],
		[
			'smallserial',
			'int2',
			'items_n_seq',
			'ALTER SEQUENCE items_n_seq MAXVALUE 100',
		],
		[
			'smallserial',
			'int2',
			'numbers',
			'ALTER SEQUENCE items_n_seq RENAME TO numbers',
		],
		['smallserial', 'int2', 'items_n_seq', ''],
		['serial2', 'int2', 'items_n_seq', ''],
		['serial4', 'int4', 'items_n_seq', ''],
		['bigserial', 'int8', 'items_n_seq', ''],
	])(
		'compares a %s with a declared %s and the nextval of %s (#2087), after "%s"',
		async (serial, dbType, sequence, change) => {
			const live = 'dbsp_serial_live';
			const other = 'dbsp_serial_other';
			await createSchema(live);
			await createSchema(other);
			try {
				const pool = await getTestPool();
				await pool.query(
					`CREATE SEQUENCE ${other}.unrelated; SET search_path = ${live}; CREATE TABLE items (n ${serial} CONSTRAINT pk_items PRIMARY KEY, m ${serial}); ${change}; RESET search_path`,
				);
				type Adapter = Awaited<ReturnType<typeof createPgsqlAdapterForSchema>>;
				const changesOf = async (
					adapter: Adapter,
					model: ModelIR,
					canonicalizeExpressions = true,
				) =>
					(
						await comparePgDatabaseSchema(
							adapter,
							createPgPhysicalModel({ mode: 'logical', model, schema: live }),
							{ ignoreUnmanagedExtensions: true, canonicalizeExpressions },
						)
					).changes.map(({ kind, column }) => `${kind} ${column}`);
				const nextval = (name: string) => ({
					sql: `nextval('${name}'::regclass)`,
				});
				const m = { dbType, default: nextval(`${live}.items_m_seq`) };
				const changesFor = (
					adapter: Adapter,
					n: object,
					ofM: object = m,
					canonicalize = true,
				) =>
					changesOf(
						adapter,
						schema({
							items: {
								n: { type: 'integer', primaryKey: true, ...n },
								m: { type: 'integer', ...ofM },
							},
						}).model,
						canonicalize,
					);
				const outside = await createPgsqlAdapterForSchema(live);
				expect(
					await changesFor(outside, { dbType: serial }, { dbType: serial }),
				).toEqual([]);
				// The file of an export says the same as the database.
				expect(
					await changesOf(outside, (await exportCatalog(live)).model),
				).toEqual([]);
				// Only a sequence that SERIAL makes again can be left out of the model.
				const { model } = await getSchemaFromDb(outside, { schema: live });
				const column = model.getTable('items')?.columns[0];
				expect(column?.autoIncrement).toBe(true);
				expect(column?.default).toEqual(
					change === '' ? undefined : nextval(`${live}.${sequence}`),
				);
				const same = { dbType, default: nextval(`${live}.${sequence}`) };
				expect(await changesFor(outside, same, m, false)).toEqual([]);
				// PostgreSQL leaves out the schema of a sequence that the session sees.
				const inside = new Pool({
					connectionString: process.env.DATABASE_URL,
					options: `-c search_path=${live}`,
				});
				try {
					for (const adapter of [
						outside,
						createPgAdapter(inside, { schemaName: live }),
					]) {
						expect(await changesFor(adapter, same)).toEqual([]);
						for (const sql of [
							`nextval('${other}.unrelated'::regclass)`,
							`${same.default.sql} + 1`,
						])
							expect(
								await changesFor(adapter, { dbType, default: { sql } }),
							).toEqual(['alter_column_auto_increment n']);
					}
				} finally {
					await inside.end();
				}
			} finally {
				await dropSchema(live);
				await dropSchema(other);
			}
		},
	);

	it('compares the width of a generated column with the type that the DDL writes (#2087)', async () => {
		const live = 'dbsp_serial_width';
		await createSchema(live);
		try {
			await (await getTestPool()).query(
				`CREATE TABLE ${live}.items (id int4 CONSTRAINT pk_items PRIMARY KEY, small smallserial, regular serial)`,
			);
			const adapter = await createPgsqlAdapterForSchema(live);
			const changesFor = async (columns: object) =>
				(
					await comparePgDatabaseSchema(
						adapter,
						createPgPhysicalModel({
							mode: 'logical',
							model: schema({
								items: {
									id: { type: 'integer', primaryKey: true },
									small: {
										type: 'integer',
										dbType: 'int2',
										autoIncrement: true,
									},
									regular: { type: 'integer', autoIncrement: true },
									...columns,
								},
							}).model,
							schema: live,
						}),
						{ ignoreUnmanagedExtensions: true },
					)
				).changes.map(({ details }) => details);
			const kept = (name: string) => ({
				default: { sql: `nextval('${live}.items_${name}_seq'::regclass)` },
			});
			for (const dbType of ['int2', 'pg_catalog.int2', '"int2"'])
				for (const generated of [{ autoIncrement: true }, kept('small')])
					expect(
						await changesFor({
							small: { type: 'integer', dbType, ...generated },
						}),
					).toEqual([]);
			expect(
				await changesFor({ small: { type: 'integer', autoIncrement: true } }),
			).toEqual([
				'Retype generated auto-increment for "small"',
				'Change type of "small" from smallint to integer',
			]);
			expect(
				await changesFor({
					regular: {
						type: 'integer',
						dbType: 'int2',
						...kept('regular'),
					},
				}),
			).toEqual([
				'Retype generated auto-increment for "regular"',
				'Change type of "regular" from int4 to int2',
			]);
			// SERIAL makes the column NOT NULL: the two parts disagree.
			await expect(
				changesFor({
					regular: { type: 'integer', dbType: 'serial', nullable: true },
				}),
			).rejects.toMatchObject({ name: 'AutoIncrementNullableColumnError' });
		} finally {
			await dropSchema(live);
		}
	});

	it('re-emits introspected SERIAL, BIGSERIAL and SMALLSERIAL (#2087) with independent owned sequences', async () => {
		const source = 'dbsp_serial_source';
		const target = 'dbsp_serial_target';
		await createSchema(source);
		await createSchema(target);
		try {
			const pool = await getTestPool();
			await pool.query(
				'CREATE TABLE dbsp_serial_source.widgets (id SERIAL PRIMARY KEY, counter BIGSERIAL, small SMALLSERIAL)',
			);
			await pool.query('INSERT INTO dbsp_serial_source.widgets DEFAULT VALUES');
			const adapter = await createPgsqlAdapterForSchema(target);
			const introspected = await getSchemaFromDb(adapter, { schema: source });
			expect(introspected.model.getTable('widgets')?.columns).toEqual([
				expect.objectContaining({ name: 'id', autoIncrement: true }),
				expect.objectContaining({ name: 'counter', autoIncrement: true }),
				expect.objectContaining({ name: 'small', autoIncrement: true }),
			]);
			expect(introspected.warnings).toBeUndefined();
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model: introspected.model,
				schema: target,
			});
			const statements = generateDDL(desired);
			expect(schemaStatements(statements)).toEqual([
				'CREATE TABLE "dbsp_serial_target"."widgets" (\n  "id" SERIAL,\n  "counter" BIGSERIAL,\n  "small" SMALLSERIAL,\n  CONSTRAINT "widgets_pkey" PRIMARY KEY ("id")\n);',
			]);
			for (const statement of statements) await pool.query(statement);
			const owned = await pool.query(
				"SELECT pg_get_serial_sequence('dbsp_serial_target.widgets', 'id') AS id, pg_get_serial_sequence('dbsp_serial_target.widgets', 'counter') AS counter, pg_get_serial_sequence('dbsp_serial_target.widgets', 'small') AS small",
			);
			expect(owned.rows).toEqual([
				{
					id: 'dbsp_serial_target.widgets_id_seq',
					counter: 'dbsp_serial_target.widgets_counter_seq',
					small: 'dbsp_serial_target.widgets_small_seq',
				},
			]);
			expect(
				(
					await pool.query(
						'INSERT INTO dbsp_serial_target.widgets DEFAULT VALUES RETURNING id, counter, small',
					)
				).rows,
			).toEqual([{ id: 1, counter: '1', small: 1 }]);
			expect(
				(
					await pool.query(
						'INSERT INTO dbsp_serial_target.widgets DEFAULT VALUES RETURNING id, counter, small',
					)
				).rows,
			).toEqual([{ id: 2, counter: '2', small: 2 }]);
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
