/**
 * Introspection E2E Tests
 *
 * Tests the ARCH-006 introspection workflow:
 * 1. getSchemaFromDb() introspects database and returns Schema<T>
 * 2. createOrm({ schema, adapter }) creates ORM instance
 *
 * The old async path (createOrm({ adapter })) was removed in ARCH-006.
 */

import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	createOrm,
	schema as declareSchema,
	getSchemaFromDb,
	isRef,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createBlogSchema,
	createPgsqlAdapterForSchema,
	createSchema,
	dropBlogSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'introspection_test';

function member(value: object, name: string): unknown {
	return Reflect.get(value, name);
}

describe('Auto-Introspection (ARCH-006)', () => {
	beforeAll(async () => {
		await dropBlogSchema(SCHEMA);
		await createBlogSchema(SCHEMA);
	});

	afterAll(async () => {
		await dropBlogSchema(SCHEMA);
		await closeTestDb();
	});

	it('includes visible zero-column tables and keeps the existing column descriptor visibility', async () => {
		const pool = await getTestPool();
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(`
				CREATE SCHEMA zero_column_visibility;
				CREATE ROLE zero_column_reader;
				CREATE TABLE zero_column_visibility.visible_empty ();
				CREATE TABLE zero_column_visibility.hidden_empty ();
				CREATE TABLE zero_column_visibility.visible_dropped (scratch integer);
				ALTER TABLE zero_column_visibility.visible_dropped DROP COLUMN scratch;
				CREATE TABLE zero_column_visibility.visible_column (permitted integer, hidden integer);
				CREATE TABLE zero_column_visibility.delete_only (hidden integer);
				CREATE TABLE zero_column_visibility.delete_only_empty ();
				CREATE VIEW zero_column_visibility.visible_view AS SELECT FROM zero_column_visibility.visible_empty;
				CREATE VIEW zero_column_visibility.view_with_column AS SELECT permitted FROM zero_column_visibility.visible_column;
				GRANT USAGE ON SCHEMA zero_column_visibility TO zero_column_reader;
				GRANT SELECT ON zero_column_visibility.visible_empty, zero_column_visibility.visible_dropped,
					zero_column_visibility.visible_view, zero_column_visibility.view_with_column TO zero_column_reader;
				GRANT SELECT (permitted) ON zero_column_visibility.visible_column TO zero_column_reader;
				GRANT DELETE ON zero_column_visibility.delete_only, zero_column_visibility.delete_only_empty TO zero_column_reader;
				DO $$
				BEGIN
					IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
						GRANT USAGE ON SCHEMA dbsp_meta TO zero_column_reader;
						GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO zero_column_reader;
					END IF;
				END $$;
				SET LOCAL ROLE zero_column_reader;
			`);
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const catalog = await adapter.introspect({
				schema: 'zero_column_visibility',
			});
			expect(
				[...catalog.tables].map(([name, table]) => [
					name,
					table.columns.map((column) => column.name),
				]),
			).toEqual([
				['view_with_column', ['permitted']],
				['visible_column', ['permitted']],
				['visible_dropped', []],
				['visible_empty', []],
			]);
			const filtered = await adapter.introspect({
				schema: 'zero_column_visibility',
				include: ['visible_empty', 'visible_dropped', 'hidden_empty'],
				exclude: ['visible_dropped'],
			});
			expect([...filtered.tables.keys()]).toEqual(['visible_empty']);
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	});

	describe('getSchemaFromDb + createOrm (ARCH-006)', () => {
		it('preserves both same-column foreign keys when rebuilding its public declaration (#1521)', async () => {
			const scope = 'introspection_declaration_fk';
			await createSchema(scope);
			try {
				const pool = await getTestPool();
				await pool.query(`
					CREATE TABLE "${scope}".parents (id integer PRIMARY KEY);
					CREATE TABLE "${scope}".guardians (id integer PRIMARY KEY);
					CREATE TABLE "${scope}".both (
						id integer PRIMARY KEY REFERENCES "${scope}".parents REFERENCES "${scope}".guardians
					);
				`);
				const result = await getSchemaFromDb(createPgAdapter(pool), {
					schema: scope,
					tables: ['both', 'parents', 'guardians'],
				});
				const catalog = await pool.query(
					`SELECT conname, confrelid::regclass::text AS target FROM pg_constraint
					 WHERE conrelid = $1::regclass AND contype = 'f' ORDER BY conname`,
					[`${scope}.both`],
				);
				expect(catalog.rows).toEqual([
					{ conname: 'both_id_fkey', target: `${scope}.parents` },
					{ conname: 'both_id_fkey1', target: `${scope}.guardians` },
				]);
				const rebuilt = declareSchema(result.definition, result.constraints);
				expect(rebuilt.model.getTable('both')?.foreignKeys).toMatchObject([
					{
						name: 'both_id_fkey',
						columns: ['id'],
						references: { table: 'parents', columns: ['id'] },
					},
					{
						name: 'both_id_fkey1',
						columns: ['id'],
						references: { table: 'guardians', columns: ['id'] },
					},
				]);
			} finally {
				await dropSchema(scope);
			}
		});

		it('creates ORM instance from introspected schema', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });
			const orm = createOrm({ schema, adapter });

			expect(orm).toBeDefined();
			expect(orm.select).toBeDefined();
			expect(typeof member(orm, 'insert')).toBe('function');
			expect(typeof member(orm, 'update')).toBe('function');
			expect(typeof member(orm, 'delete')).toBe('function');
			expect(orm.withSchema).toBeDefined();
			expect(typeof orm.strictMode).toBe('boolean');
		});

		it('introspects tables from database', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });
			const orm = createOrm({ schema, adapter });

			// Should be able to query introspected tables
			// Blog schema has: authors, posts, comments
			const dump = orm.select('authors').dump();

			expect(dump.sql).toContain('authors');
			expect(dump.sql.toLowerCase()).toContain('select');
		});

		it('introspects columns from database', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });
			const orm = createOrm({ schema, adapter });

			// Should be able to select specific columns
			const dump = orm.select('authors').columns(['id', 'name']).dump();

			expect(dump.sql).toContain('id');
			expect(dump.sql).toContain('name');
		});

		it('produces valid queries for introspected schema', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });
			const orm = createOrm({ schema, adapter });

			// The SQL should be valid and query the authors table
			const dump = orm.select('authors').dump();
			expect(dump.sql.toLowerCase()).toContain('select');
			expect(dump.sql).toContain('authors');
		});
	});

	describe('getSchemaFromDb (ARCH-006)', () => {
		it('returns a Schema with definition from database', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });

			expect(schema).toBeDefined();
			expect(schema.definition).toBeDefined();
			// Blog schema has: authors, posts, comments
			expect(schema.definition.authors).toBeDefined();
			expect(schema.definition.posts).toBeDefined();
			expect(schema.definition.comments).toBeDefined();
		});

		it('introspects column types correctly', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });

			// authors table has: id (serial → number), name (varchar → string), bio (text), email (varchar)
			// Note: Introspection maps to JS runtime types, so 'serial/integer' → 'number'
			const authors = schema.definition.authors;
			expect(authors).toBeDefined();
			expect(authors!.id).toBe('number');
			expect(authors!.name).toBe('string');
		});

		it('converts foreign keys to ref definitions', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });

			// posts table has author_id FK to authors
			const posts = schema.definition.posts;
			expect(posts).toBeDefined();

			// author_id should be a ref definition (using actual DB column name)
			const authorIdDef = posts!.author_id;
			expect(authorIdDef !== undefined && isRef(authorIdDef)).toBe(true);
			expect(authorIdDef).toMatchObject({
				target: 'authors',
				options: { name: 'posts_author_id_fkey' },
			});
		});

		it('can be used to create an ORM instance', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });

			// Create ORM with introspected schema
			const orm = createOrm({ schema, adapter });

			// Should be able to query
			const dump = orm.select('authors').dump();
			expect(dump.sql.toLowerCase()).toContain('select');
			expect(dump.sql).toContain('authors');
		});

		it('respects tables whitelist option', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, {
				schema: SCHEMA,
				tables: ['authors'],
			});

			expect(schema.definition.authors).toBeDefined();
			expect(schema.definition.posts).toBeUndefined();
			expect(schema.definition.comments).toBeUndefined();
		});

		it('respects exclude patterns option', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, {
				schema: SCHEMA,
				exclude: ['comments'],
			});

			expect(schema.definition.authors).toBeDefined();
			expect(schema.definition.posts).toBeDefined();
			expect(schema.definition.comments).toBeUndefined();
		});

		it('includes dbCasing from adapter (F-003)', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });

			// Schema should have dbCasing from adapter
			expect(schema.dbCasing).toBeDefined();
			expect(schema.dbCasing).toBe(adapter.dbCasing);
		});

		it('includes introspectedAt timestamp (F-004)', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const before = new Date();
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });
			const after = new Date();

			// Schema should have introspectedAt
			expect(schema.introspectedAt).toBeDefined();
			expect(schema.introspectedAt).toBeInstanceOf(Date);
			// Timestamp should be within test execution window
			expect(schema.introspectedAt!.getTime()).toBeGreaterThanOrEqual(
				before.getTime(),
			);
			expect(schema.introspectedAt!.getTime()).toBeLessThanOrEqual(
				after.getTime(),
			);
		});
	});
	describe('primary keys', () => {
		const PK_SCHEMA = 'introspection_pk_test';
		const OTHER_SCHEMA = 'introspection_pk_other';

		beforeAll(async () => {
			await dropSchema(PK_SCHEMA);
			await dropSchema(OTHER_SCHEMA);
			await createSchema(PK_SCHEMA);
			await createSchema(OTHER_SCHEMA);
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE ${PK_SCHEMA}.departments (
					id integer, code integer, CONSTRAINT shared_pk PRIMARY KEY (id)
				);
				CREATE TABLE ${PK_SCHEMA}.employees (
					id integer PRIMARY KEY, code integer,
					CONSTRAINT shared_pk FOREIGN KEY (code)
						REFERENCES ${PK_SCHEMA}.departments (id)
				);
				CREATE TABLE ${PK_SCHEMA}.assignments (
					employee_id integer, project_id integer, starts_on date,
					CONSTRAINT assignments_key PRIMARY KEY (starts_on, employee_id, project_id)
				);
				CREATE TABLE ${PK_SCHEMA}.notes (
					body text, CONSTRAINT assignments_key CHECK (body <> '')
				);
				CREATE TABLE ${OTHER_SCHEMA}.departments (
					id integer, code integer, CONSTRAINT shared_pk PRIMARY KEY (code)
				);
			`);
		});

		afterAll(async () => {
			await dropSchema(PK_SCHEMA);
			await dropSchema(OTHER_SCHEMA);
		});

		it('reads each key from its own table, in key order, when another table or schema reuses the constraint name (#1524)', async () => {
			const model = await createPgAdapter(await getTestPool()).introspect({
				schema: PK_SCHEMA,
			});
			expect(
				[...model.tables.values()].map(({ name, primaryKey }) => [
					name,
					primaryKey,
				]),
			).toEqual([
				['assignments', ['starts_on', 'employee_id', 'project_id']],
				['departments', 'id'],
				['employees', 'id'],
				['notes', undefined],
			]);
		});
	});

	describe('relation names', () => {
		const NAMES_SCHEMA = 'introspection_relation_names';

		beforeAll(async () => {
			await dropSchema(NAMES_SCHEMA);
			await createSchema(NAMES_SCHEMA);
			await (await getTestPool()).query(`
				SET search_path TO ${NAMES_SCHEMA};
				CREATE TABLE parents (id integer PRIMARY KEY);
				CREATE TABLE guardians (id integer PRIMARY KEY);
				CREATE TABLE both_sides (
					id integer PRIMARY KEY
						CONSTRAINT both_1 REFERENCES parents
						CONSTRAINT both_2 REFERENCES guardians
				);
				CREATE TABLE employees (
					id integer PRIMARY KEY,
					employees_id integer CONSTRAINT employees_1 REFERENCES employees
				);
				CREATE TABLE users (id integer PRIMARY KEY, code integer UNIQUE, name text);
				CREATE TABLE posts (
					id integer PRIMARY KEY,
					editor_code integer CONSTRAINT posts_2 REFERENCES users (code),
					author_id integer CONSTRAINT posts_1 REFERENCES users
				);
				CREATE TABLE customers (tenant_id integer, id integer, PRIMARY KEY (tenant_id, id));
				CREATE TABLE regions (
					tenant_id integer, id integer, code integer,
					PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, code)
				);
				CREATE TABLE tenant_regions (id integer PRIMARY KEY);
				CREATE TABLE orders (
					id integer PRIMARY KEY, tenant_id integer, customer_id integer, region_code integer,
					CONSTRAINT orders_1 FOREIGN KEY (tenant_id, customer_id) REFERENCES customers,
					CONSTRAINT orders_2 FOREIGN KEY (tenant_id, region_code) REFERENCES regions (tenant_id, code)
				);
				CREATE TABLE teams (id integer PRIMARY KEY);
				CREATE TABLE "org.units" (id integer PRIMARY KEY);
				CREATE TABLE crews (id integer PRIMARY KEY);
				CREATE TABLE vendors (id integer PRIMARY KEY, owner_vendors_3_assets text);
				CREATE TABLE people (
					id integer PRIMARY KEY,
					assets_id integer CONSTRAINT assets_1 REFERENCES vendors
				);
				CREATE TABLE owner_vendors (id integer PRIMARY KEY);
				CREATE TABLE assets (
					id integer PRIMARY KEY, owner_teams text,
					owner_id integer
						CONSTRAINT assets_1 REFERENCES people
						CONSTRAINT assets_2 REFERENCES teams
						CONSTRAINT assets_3 REFERENCES vendors
						CONSTRAINT assets_4 REFERENCES vendors
						CONSTRAINT assets_5 REFERENCES "org.units",
					supplier_id integer CONSTRAINT assets_6 REFERENCES owner_vendors,
					owner_teams_2_id integer CONSTRAINT assets_7 REFERENCES crews
				);
				INSERT INTO customers VALUES (7, 3);
				INSERT INTO regions VALUES (7, 3, 4), (7, 4, 3), (8, 3, 4);
				INSERT INTO orders VALUES (1, 7, 3, 4), (2, 7, 3, NULL);
				INSERT INTO users VALUES (1, 2, 'Ada'), (2, 1, 'Grace');
				INSERT INTO posts (id, author_id, editor_code) VALUES (10, 1, 1), (11, 1, 2);
				RESET search_path;
			`);
		});

		afterAll(async () => {
			await dropSchema(NAMES_SCHEMA);
		});

		it('gives both directions of every foreign key a relation of its own (#1523)', async () => {
			const model = await createPgAdapter(await getTestPool()).introspect({
				schema: NAMES_SCHEMA,
			});
			const inventory = [...model.relations.entries()].map(
				([key, { type, source, name, target, foreignKey }]) => {
					expect(key).toBe(`${source}.${name}`);
					return `${key} ${type} ${target} (${foreignKey})`;
				},
			);
			expect(inventory).toEqual([
				'assets.owner belongsTo people (owner_id)',
				'people.assets hasMany assets (owner_id)',
				'vendors.people hasMany people (assets_id)',
				'teams.assets hasMany assets (owner_id)',
				'vendors.assets hasMany assets (owner_id)',
				'org.units.assets hasMany assets (owner_id)',
				'assets.supplier belongsTo owner_vendors (supplier_id)',
				'owner_vendors.assets hasMany assets (supplier_id)',
				'assets.owner_teams_2 belongsTo crews (owner_teams_2_id)',
				'crews.assets hasMany assets (owner_teams_2_id)',
				'both_sides.id belongsTo parents (id)',
				'parents.both_sides hasMany both_sides (id)',
				'guardians.both_sides hasMany both_sides (id)',
				'employees.employees belongsTo employees (employees_id)',
				'orders.tenant belongsTo customers (tenant_id,customer_id)',
				'customers.orders hasMany orders (tenant_id,customer_id)',
				'regions.orders hasMany orders (tenant_id,region_code)',
				'posts.author belongsTo users (author_id)',
				'users.posts hasMany posts (author_id)',
				'posts.editor_code belongsTo users (editor_code)',
				// Both constraints named assets_1 derive people.assets: the one on assets comes first.
				'people.assets_vendors belongsTo vendors (assets_id)',
				// owner_teams is a column and owner_teams_2 the name of a later relation.
				'assets.owner_teams_3 belongsTo teams (owner_id)',
				// owner_vendors is a table assets references.
				'assets.owner_vendors_2 belongsTo vendors (owner_id)',
				'assets.owner_vendors_3 belongsTo vendors (owner_id)',
				// owner_vendors_3_assets is a column of vendors.
				'vendors.owner_vendors_3_assets_2 hasMany assets (owner_id)',
				'assets.owner_org_units belongsTo org.units (owner_id)',
				'both_sides.id_guardians belongsTo guardians (id)',
				'employees.employees_employees hasMany employees (employees_id)',
				'orders.tenant_regions belongsTo regions (tenant_id,region_code)',
				'users.editor_code_posts hasMany posts (editor_code)',
			]);
		});

		it('reserves only the names of the tables it reads', async () => {
			const model = await createPgAdapter(await getTestPool()).introspect({
				schema: NAMES_SCHEMA,
				include: ['assets', 'vendors'],
			});
			expect([...model.relations.keys()]).toEqual([
				'assets.owner',
				'vendors.assets',
				'assets.owner_vendors',
				'vendors.owner_vendors_assets',
			]);
		});

		it('navigates the relations whose derived name was taken', async () => {
			const adapter = await createPgsqlAdapterForSchema(NAMES_SCHEMA);
			const schema = await getSchemaFromDb(adapter, {
				schema: NAMES_SCHEMA,
				tables: ['users', 'posts', 'customers', 'regions', 'orders'],
			});
			const orm = createOrm({ schema, adapter });

			expect(
				await orm
					.select('orders')
					.include('tenant_regions')
					.orderBy('id')
					.all(),
			).toEqual([
				{
					id: 1,
					tenant_id: 7,
					customer_id: 3,
					region_code: 4,
					tenant_regions: { tenant_id: 7, id: 3, code: 4 },
				},
				{
					id: 2,
					tenant_id: 7,
					customer_id: 3,
					region_code: null,
					tenant_regions: null,
				},
			]);
			expect(
				await orm
					.select('users')
					.include('editor_code_posts')
					.orderBy('id')
					.all(),
			).toEqual([
				{
					id: 1,
					code: 2,
					name: 'Ada',
					editor_code_posts: [{ id: 11, author_id: 1, editor_code: 2 }],
				},
				{
					id: 2,
					code: 1,
					name: 'Grace',
					editor_code_posts: [{ id: 10, author_id: 1, editor_code: 1 }],
				},
			]);
		});
	});

	describe('live foreign-key facts', () => {
		const FACTS_SCHEMA = 'introspection_fk_facts';

		beforeAll(async () => {
			await dropSchema(FACTS_SCHEMA);
			await createSchema(FACTS_SCHEMA);
			await (await getTestPool()).query(
				`CREATE TABLE ${FACTS_SCHEMA}.parent (id integer PRIMARY KEY);
				 CREATE TABLE ${FACTS_SCHEMA}.child (id integer PRIMARY KEY, a integer, b integer, c integer);
				 ALTER TABLE ${FACTS_SCHEMA}.child ADD CONSTRAINT fk_valid FOREIGN KEY (a) REFERENCES ${FACTS_SCHEMA}.parent (id);
				 ALTER TABLE ${FACTS_SCHEMA}.child ADD CONSTRAINT fk_not_valid FOREIGN KEY (b) REFERENCES ${FACTS_SCHEMA}.parent (id) NOT VALID;
				 ALTER TABLE ${FACTS_SCHEMA}.child ADD CONSTRAINT fk_not_enforced FOREIGN KEY (c) REFERENCES ${FACTS_SCHEMA}.parent (id) NOT ENFORCED;`,
			);
		});

		afterAll(async () => {
			await dropSchema(FACTS_SCHEMA);
		});

		it('keeps each foreign key in its IR shape and reads validity and enforcement beside it', async () => {
			const model = await createPgAdapter(await getTestPool()).introspect({
				schema: FACTS_SCHEMA,
			});
			const toParent = (column: string) => ({
				columns: [column],
				references: { table: 'parent', columns: ['id'] },
			});
			// Catalogue order: by constraint name.
			expect(model.getTable('child')?.foreignKeys).toEqual([
				toParent('c'),
				toParent('b'),
				toParent('a'),
			]);
			expect(
				model.foreignKeyFacts?.map(({ name, notValid, notEnforced }) => ({
					name,
					notValid,
					notEnforced,
				})),
			).toEqual([
				{ name: 'fk_not_enforced', notValid: true, notEnforced: true },
				{ name: 'fk_not_valid', notValid: true, notEnforced: false },
				{ name: 'fk_valid', notValid: false, notEnforced: false },
			]);
		});
	});
});
