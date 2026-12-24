/**
 * Introspection E2E Tests
 *
 * Tests the ARCH-006 introspection workflow:
 * 1. getSchemaFromDb() introspects database and returns Schema<T>
 * 2. createOrm({ schema, adapter }) creates ORM instance
 *
 * The old async path (createOrm({ adapter })) was removed in ARCH-006.
 */

import {
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL,
} from '@dbsp/adapter-pgsql';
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

		it('queries an introspected schema with two foreign keys on one column (#1749)', async () => {
			const scope = 'introspection_shared_fk_column';
			await createSchema(scope);
			try {
				const pool = await getTestPool();
				await pool.query(`
					CREATE TABLE "${scope}".parents (id integer PRIMARY KEY);
					CREATE TABLE "${scope}".guardians (id integer PRIMARY KEY);
					CREATE TABLE "${scope}".both_sides (
						id integer PRIMARY KEY REFERENCES "${scope}".parents,
						CONSTRAINT "guardian 'link""x" FOREIGN KEY (id) REFERENCES "${scope}".guardians
					);
				`);
				const adapter = createPgAdapter(pool);
				const schema = await getSchemaFromDb(adapter, { schema: scope });
				const orm = createOrm({ schema, adapter }).withSchema(scope);
				expect(orm.select('parents').dump().sql).toBe(
					`SELECT parents.* FROM ${scope}.parents`,
				);
				expect(orm.select('both_sides').dump().sql).toBe(
					`SELECT both_sides.* FROM ${scope}.both_sides`,
				);
				await expect(orm.select('both_sides').all()).resolves.toEqual([]);
				expect(
					generateDDL(
						createPgPhysicalModel({
							mode: 'logical',
							schema: scope,
							model: schema.model,
						}),
					).filter((statement) => statement.includes('FOREIGN KEY')),
				).toEqual([
					`ALTER TABLE "${scope}"."both_sides" ADD CONSTRAINT "both_sides_id_fkey" FOREIGN KEY ("id") REFERENCES "${scope}"."parents" ("id");`,
					`ALTER TABLE "${scope}"."both_sides" ADD CONSTRAINT "guardian 'link""x" FOREIGN KEY ("id") REFERENCES "${scope}"."guardians" ("id");`,
				]);
			} finally {
				await dropSchema(scope);
			}
		});

		it('queries an introspected schema whose foreign key holds the derived primary-key name (#1749)', async () => {
			const scope = 'introspection_pk_named_fk';
			await createSchema(scope);
			try {
				const pool = await getTestPool();
				await pool.query(`
					CREATE TABLE "${scope}".parent (id integer PRIMARY KEY);
					CREATE TABLE "${scope}".child (
						id integer PRIMARY KEY,
						parent_id integer CONSTRAINT pk_child REFERENCES "${scope}".parent
					);
				`);
				const adapter = createPgAdapter(pool);
				const schema = await getSchemaFromDb(adapter, { schema: scope });
				const orm = createOrm({ schema, adapter }).withSchema(scope);
				expect(orm.select('child').dump().sql).toBe(
					`SELECT child.* FROM ${scope}.child`,
				);
				expect(
					generateDDL(
						createPgPhysicalModel({
							mode: 'logical',
							schema: scope,
							model: schema.model,
						}),
					).filter(
						(statement) =>
							statement.includes('FOREIGN KEY') ||
							statement.includes('"pk_child"'),
					),
				).toEqual([
					`CREATE TABLE "${scope}"."child" (\n  "id" INT4 NOT NULL,\n  "parent_id" INT4,\n  CONSTRAINT "pk_child" PRIMARY KEY ("id")\n);`,
					`ALTER TABLE "${scope}"."child" ADD CONSTRAINT "fk_child_parent_id" FOREIGN KEY ("parent_id") REFERENCES "${scope}"."parent" ("id");`,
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

	describe('table patterns', () => {
		const GLOB_SCHEMA = 'introspection_table_patterns';
		const LITERAL = String.raw`a.b+c^d$e{1}f(g)|h[i]j\k`;
		const TABLES = [
			LITERAL,
			`${LITERAL}_old`,
			'log?',
			'log1',
			'log_a',
			'log1_a',
			'log\n_a',
			'log\u{1F4C1}_a',
			'log12_a',
			'log12_archive',
			'tenant.v1_data',
			'tenant.v1_eu_data',
			'tenant.v1_eu_data_archive',
			'tenant-v1_data',
			'tenantXv1_data',
			'Tenant.v1_data',
			'old_tenant.v1_data',
			String.raw`tenant\archive`,
		];

		beforeAll(async () => {
			await dropSchema(GLOB_SCHEMA);
			await createSchema(GLOB_SCHEMA);
			await (await getTestPool()).query(
				TABLES.map(
					(table) => `CREATE TABLE ${GLOB_SCHEMA}."${table}" (id integer);`,
				).join('\n'),
			);
		});

		afterAll(async () => {
			await dropSchema(GLOB_SCHEMA);
		});

		it.each([
			[
				'tenant.v1*',
				['tenant.v1_data', 'tenant.v1_eu_data', 'tenant.v1_eu_data_archive'],
			],
			['tenant.v1*_data', ['tenant.v1_data', 'tenant.v1_eu_data']],
			['tenant*.v1_data', ['tenant.v1_data']],
			['tenant-v1*', ['tenant-v1_data']],
			['tenant.v1*_data_*', ['tenant.v1_eu_data_archive']],
			[String.raw`tenant\*`, [String.raw`tenant\archive`]],
			[`${LITERAL}*`, [LITERAL, `${LITERAL}_old`]],
			['log?_*', ['log1_a']],
			['log*_?', ['log_a', 'log1_a', 'log\u{1F4C1}_a', 'log12_a']],
			['log??_*', ['log\u{1F4C1}_a', 'log12_a', 'log12_archive']],
			['log?', ['log?']],
			['*_a', ['log_a', 'log1_a', 'log\u{1F4C1}_a', 'log12_a']],
			['tenant.v1_data', ['tenant.v1_data']],
		])(
			'selects and excludes tables with %s (#1548)',
			async (pattern, matches) => {
				const adapter = createPgAdapter(await getTestPool());
				const read = async (filter: {
					include?: string[];
					exclude?: string[];
				}) =>
					[
						...(
							await adapter.introspect({ schema: GLOB_SCHEMA, ...filter })
						).tables.keys(),
					].sort();

				expect(await read({ include: [pattern] })).toEqual([...matches].sort());
				expect(await read({ exclude: [pattern] })).toEqual(
					TABLES.filter((table) => !matches.includes(table)).sort(),
				);
			},
		);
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

		it('gives each foreign key its state and reads validity and enforcement beside it', async () => {
			const model = await createPgAdapter(await getTestPool()).introspect({
				schema: FACTS_SCHEMA,
			});
			const toParent = (column: string) => ({
				columns: [column],
				references: { table: 'parent', columns: ['id'] },
			});
			// Catalogue order: by constraint name.
			expect(model.getTable('child')?.foreignKeys).toEqual([
				{ ...toParent('c'), notEnforced: true },
				{ ...toParent('b'), notValid: true },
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
