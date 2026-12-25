import type { TableIR } from '@dbsp/types';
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
	eq,
	getSchemaFromDb,
	isRef,
} from '@dbsp/core';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { informationSchemaModelOf } from '../../packages/adapter-pgsql/src/introspection.js';
import { createPgAdapter as createSourcePgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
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

	it('includes visible zero-column tables, and every column of a table the role may use', async () => {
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
			const columnsOf = (model: { tables: ReadonlyMap<string, TableIR> }) =>
				[...model.tables].map(([name, table]) => [
					name,
					table.columns.map((column) => column.name),
				]);
			expect(
				columnsOf(
					await adapter.introspect({ schema: 'zero_column_visibility' }),
				),
			).toEqual([
				['view_with_column', ['permitted']],
				['visible_column', ['permitted']],
				['visible_dropped', []],
				['visible_empty', []],
			]);
			const catalog = await adapter.introspect({
				schema: 'zero_column_visibility',
				allColumns: true,
			});
			expect(columnsOf(catalog)).toEqual([
				['view_with_column', ['permitted']],
				['visible_column', ['permitted', 'hidden']],
				['visible_dropped', []],
				['visible_empty', []],
			]);
			expect(
				catalog.warnings.filter((warning) => warning.includes('cannot select')),
			).toEqual([
				'Table "visible_column" has columns this role cannot select: "hidden"',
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

	it('reads keys and columns a role with partial privileges cannot select (#1740)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				BEGIN;
				CREATE SCHEMA partial_privileges;
				CREATE ROLE partial_reader;
				CREATE TABLE partial_privileges.departments (id integer PRIMARY KEY, code integer);
				CREATE TABLE partial_privileges.assignments (
					employee_id integer, project_id integer, starts_on date,
					PRIMARY KEY (starts_on, employee_id, project_id));
				CREATE TABLE partial_privileges.parent (id integer PRIMARY KEY);
				CREATE TABLE partial_privileges.child (id integer PRIMARY KEY, "parentId" integer,
					parent_id integer REFERENCES partial_privileges.parent);
				CREATE TABLE partial_privileges.writers (id integer PRIMARY KEY,
					note text DEFAULT 'unsigned', region integer);
				CREATE TABLE partial_privileges."WorkItems" (a integer, b integer, PRIMARY KEY (a, b));
				CREATE TABLE partial_privileges.kept (id integer PRIMARY KEY, secret text);
				GRANT USAGE ON SCHEMA partial_privileges TO partial_reader;
				GRANT SELECT ON partial_privileges.departments, partial_privileges.parent TO partial_reader;
				GRANT SELECT (employee_id), INSERT (employee_id) ON partial_privileges.assignments TO partial_reader;
				GRANT SELECT (id, "parentId") ON partial_privileges.child TO partial_reader;
				GRANT INSERT (note) ON partial_privileges.writers TO partial_reader;
				GRANT SELECT (a), INSERT (a) ON partial_privileges."WorkItems" TO partial_reader;
				GRANT SELECT (id), INSERT (id) ON partial_privileges.kept TO partial_reader;
				DO $$
				BEGIN
					IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
						GRANT USAGE ON SCHEMA dbsp_meta TO partial_reader;
						GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO partial_reader;
					END IF;
				END $$;
				SET LOCAL ROLE partial_reader;
			`);
			// The source adapter, so that its model carries the view this module reads.
			const model = await createSourcePgAdapter(client, {
				borrowedClient: true,
			}).introspect({ schema: 'partial_privileges', allColumns: true });
			expect(
				[...model.tables].map(([name, table]) => ({
					name,
					columns: table.columns.map((column) => column.name),
					primaryKey: table.primaryKey,
					primaryKeyName: table.primaryKeyName,
					foreignKeys: table.foreignKeys.map(({ columns, references }) => ({
						columns,
						references: references.columns,
					})),
				})),
			).toEqual([
				{
					name: 'WorkItems',
					columns: ['a', 'b'],
					primaryKey: ['a', 'b'],
					primaryKeyName: 'WorkItems_pkey',
					foreignKeys: [],
				},
				{
					name: 'assignments',
					columns: ['employee_id', 'project_id', 'starts_on'],
					primaryKey: ['starts_on', 'employee_id', 'project_id'],
					primaryKeyName: 'assignments_pkey',
					foreignKeys: [],
				},
				{
					name: 'child',
					columns: ['id', 'parentId', 'parent_id'],
					primaryKey: 'id',
					primaryKeyName: 'child_pkey',
					foreignKeys: [{ columns: ['parent_id'], references: ['id'] }],
				},
				{
					name: 'departments',
					columns: ['id', 'code'],
					primaryKey: 'id',
					primaryKeyName: 'departments_pkey',
					foreignKeys: [],
				},
				{
					name: 'kept',
					columns: ['id', 'secret'],
					primaryKey: 'id',
					primaryKeyName: 'kept_pkey',
					foreignKeys: [],
				},
				{
					name: 'parent',
					columns: ['id'],
					primaryKey: 'id',
					primaryKeyName: 'parent_pkey',
					foreignKeys: [],
				},
				{
					name: 'writers',
					columns: ['id', 'note', 'region'],
					primaryKey: 'id',
					primaryKeyName: 'writers_pkey',
					foreignKeys: [],
				},
			]);
			expect(
				model.tables
					.get('writers')
					?.columns.find((column) => column.name === 'note')?.default,
			).toEqual({ sql: "'unsigned'::text" });
			expect(model.warnings).toEqual([
				'Table "WorkItems" has columns this role cannot select: "b"',
				'Table "assignments" has columns this role cannot select: "project_id", "starts_on"',
				'Table "child" has columns this role cannot select: "parent_id"',
				'Table "kept" has columns this role cannot select: "secret"',
				'Table "writers" has columns this role cannot select: "id", "note", "region"',
			]);
			// Convergence reads the tables as information_schema shows them to the role.
			const view = (table: string) => {
				const read = informationSchemaModelOf(model).tables.get(table);
				const key = read?.primaryKey;
				return {
					columns: read?.columns.map((column) => column.name),
					primaryKey: key === undefined ? [] : [key].flat(),
				};
			};
			const shown = await client.query<{
				table_name: string;
				column_name: string;
			}>(`SELECT table_name, column_name FROM information_schema.columns
				WHERE table_schema = 'partial_privileges' ORDER BY table_name, ordinal_position`);
			const keys = await client.query<{
				table_name: string;
				column_name: string;
			}>(`SELECT constraints.table_name, usage.column_name
				FROM information_schema.table_constraints constraints
				JOIN information_schema.key_column_usage usage
					USING (constraint_schema, constraint_name, table_name)
				WHERE constraints.table_schema = 'partial_privileges'
					AND constraints.constraint_type = 'PRIMARY KEY'
				ORDER BY constraints.table_name, usage.ordinal_position`);
			const information = Object.fromEntries(
				[...model.tables.keys()].map((table) => [
					table,
					{
						columns: shown.rows
							.filter((row) => row.table_name === table)
							.map((row) => row.column_name),
						primaryKey: keys.rows
							.filter((row) => row.table_name === table)
							.map((row) => row.column_name),
					},
				]),
			);
			expect(
				Object.fromEntries(
					[...model.tables.keys()].map((table) => [table, view(table)]),
				),
			).toEqual(information);
			expect(information).toEqual({
				WorkItems: { columns: ['a'], primaryKey: ['a'] },
				assignments: { columns: ['employee_id'], primaryKey: ['employee_id'] },
				child: { columns: ['id', 'parentId'], primaryKey: [] },
				departments: { columns: ['id', 'code'], primaryKey: [] },
				kept: { columns: ['id'], primaryKey: ['id'] },
				parent: { columns: ['id'], primaryKey: [] },
				writers: { columns: ['note'], primaryKey: [] },
			});
			// A model that runs queries gives no key that it cannot read whole (#2162),
			// and keeps a key it reads whole beside a column it cannot.
			const runtime = await createSourcePgAdapter(client, {
				borrowedClient: true,
			}).introspect({ schema: 'partial_privileges' });
			const declined = await createSourcePgAdapter(client, {
				borrowedClient: true,
			}).introspect({ schema: 'partial_privileges', allColumns: false });
			const shape = (read: typeof runtime) =>
				Object.fromEntries(
					[...read.tables].map(([name, table]) => [
						name,
						{
							columns: table.columns.map((column) => column.name),
							primaryKey: table.primaryKey,
						},
					]),
				);
			expect(shape(declined)).toEqual(shape(runtime));
			expect(declined.warnings).toEqual(runtime.warnings);
			expect(shape(runtime)).toEqual({
				WorkItems: { columns: ['a'], primaryKey: undefined },
				assignments: { columns: ['employee_id'], primaryKey: undefined },
				child: { columns: ['id', 'parentId'], primaryKey: undefined },
				departments: { columns: ['id', 'code'], primaryKey: undefined },
				kept: { columns: ['id'], primaryKey: 'id' },
				parent: { columns: ['id'], primaryKey: undefined },
				writers: { columns: ['note'], primaryKey: undefined },
			});
			expect(runtime.warnings).toEqual([
				'Table "WorkItems" has a primary key that this role cannot read whole, so the schema gives it none',
				'Table "assignments" has a primary key that this role cannot read whole, so the schema gives it none',
				'Table "child" has a primary key that this role cannot read whole, so the schema gives it none',
				'Table "departments" has a primary key that this role cannot read whole, so the schema gives it none',
				'Table "parent" has a primary key that this role cannot read whole, so the schema gives it none',
				'Table "writers" has a primary key that this role cannot read whole, so the schema gives it none',
			]);
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	});

	it('lists sequences, enums, checks and policies by name (#2064)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				BEGIN;
				CREATE SCHEMA introspection_order;
				SET LOCAL search_path = introspection_order;
				CREATE SEQUENCE ticket_seq; CREATE SEQUENCE badge_seq; CREATE SEQUENCE "Badge_seq";
				CREATE TYPE status AS ENUM ('open'); CREATE TYPE grade AS ENUM ('a');
				CREATE TABLE employees (id integer,
					CONSTRAINT upper_bound CHECK (id < 9), CONSTRAINT lower_bound CHECK (id > 0));
				CREATE POLICY writers ON employees; CREATE POLICY readers ON employees;
			`);
			const model = await createPgAdapter(client, {
				borrowedClient: true,
			}).introspect({ schema: 'introspection_order' });
			const employees = model.getTable('employees');
			expect({
				sequences: [...(model.sequences?.keys() ?? [])],
				enums: [...(model.enums?.keys() ?? [])],
				checks: employees?.checkConstraints?.map(({ name }) => name),
				policies: employees?.policies?.map(({ name }) => name),
			}).toEqual({
				sequences: ['Badge_seq', 'badge_seq', 'ticket_seq'],
				enums: ['grade', 'status'],
				checks: ['lower_bound', 'upper_bound'],
				policies: ['readers', 'writers'],
			});
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	});

	it('reads the roles of a policy, and none for a policy of every role', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				BEGIN;
				CREATE ROLE z_introspected; CREATE ROLE a_introspected;
				CREATE SCHEMA introspection_roles;
				CREATE TABLE introspection_roles.employees (id integer);
				CREATE POLICY open_to_all ON introspection_roles.employees;
				CREATE POLICY restricted ON introspection_roles.employees
					TO z_introspected, a_introspected;
			`);
			const { model } = await getSchemaFromDb(
				createPgAdapter(client, { borrowedClient: true }),
				{ schema: 'introspection_roles' },
			);
			expect(model.getTable('employees')?.policies).toEqual([
				{ name: 'open_to_all', command: 'ALL' },
				{
					name: 'restricted',
					command: 'ALL',
					roles: ['a_introspected', 'z_introspected'],
				},
			]);
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	});

	it('refuses the roles of a policy that the client does not read as an array', async () => {
		const client = await (await getTestPool()).connect();
		const send = client.query.bind(client) as (
			...args: unknown[]
		) => Promise<{ rows: Record<string, unknown>[] }>;
		const query = vi.spyOn(client, 'query').mockImplementation((async (
			...args: unknown[]
		) => {
			const result = await send(...args);
			for (const row of result.rows ?? [])
				if ('policy_name' in row) row.roles = '{app_user}';
			return result;
		}) as never);
		try {
			await client.query(`
				BEGIN;
				CREATE SCHEMA introspection_roles;
				CREATE TABLE introspection_roles.employees (id integer);
				CREATE POLICY readers ON introspection_roles.employees;
			`);
			await expect(
				createPgAdapter(client, { borrowedClient: true }).introspect({
					schema: 'introspection_roles',
				}),
			).rejects.toThrow(
				'Cannot read the roles of policy "readers" on table "employees": the pool does not parse text[] as an array.',
			);
		} finally {
			query.mockRestore();
			await client.query('ROLLBACK');
			client.release();
		}
	});

	it('describes the indexes of a schema once, not once per relation (#1952)', async () => {
		const pool = await getTestPool();
		const client = await pool.connect();
		const sent: { text: string; values: unknown[] }[] = [];
		const query = vi.spyOn(client, 'query');
		try {
			await client.query('BEGIN');
			await client.query('CREATE SCHEMA index_description_cost');
			for (let i = 0; i < 20; i++) {
				await client.query(
					`CREATE TABLE index_description_cost.employees_${i} (id integer PRIMARY KEY, name text, status text);
					 CREATE INDEX employees_${i}_name ON index_description_cost.employees_${i} (name);
					 CREATE INDEX employees_${i}_open ON index_description_cost.employees_${i} (name) WHERE status = 'open'`,
				);
			}
			// A temporary table hides the catalogue of the same name from a bare name.
			await client.query(
				'CREATE TEMP TABLE pg_index (LIKE pg_catalog.pg_index) ON COMMIT DROP',
			);
			query.mockClear();
			const model = await createPgAdapter(client, {
				borrowedClient: true,
			}).introspect({ schema: 'index_description_cost' });
			expect(
				model.getTable('employees_19')?.indexes?.map((index) => index.name),
			).toEqual(['employees_19_name', 'employees_19_open']);
			for (const [text, values] of query.mock.calls as unknown as [
				unknown,
				unknown,
			][]) {
				if (typeof text === 'string' && text.includes('ix.indexprs'))
					sent.push({ text, values: values as unknown[] });
			}
			expect(sent).toHaveLength(1);

			// Plan the query as a stock PostgreSQL does on a schema with many
			// indexes: Citus filters pg_class with a volatile function, which
			// already prevents inlining, and the nested loop is an estimate.
			await client.query(
				`SET LOCAL citus.override_table_visibility TO off;
				 SET LOCAL enable_hashjoin TO off;
				 SET LOCAL enable_mergejoin TO off;
				 SET LOCAL enable_material TO off`,
			);
			const { rows } = await client.query(
				`EXPLAIN (ANALYZE, FORMAT JSON) ${sent[0]!.text}`,
				sent[0]!.values,
			);
			const loops: number[] = [];
			const visit = (node: Record<string, unknown>) => {
				const groupKey = node['Group Key'] as string[] | undefined;
				if (
					groupKey?.some((key) => /^i(_\d+)?\.oid$/.test(key)) ||
					node['CTE Name'] === 'described'
				)
					loops.push(node['Actual Loops'] as number);
				for (const child of (node.Plans ?? []) as Record<string, unknown>[])
					visit(child);
			};
			visit(rows[0]['QUERY PLAN'][0].Plan);
			expect(loops).toEqual([1]);
		} finally {
			query.mockRestore();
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

			const authors = schema.definition.authors;
			expect(authors!.id).toEqual({
				type: 'integer',
				primaryKey: true,
				autoIncrement: true,
			});
			expect(authors!.name).toBe('text');
		});

		it('converts foreign keys to ref definitions', async () => {
			const adapter = await createPgsqlAdapterForSchema(SCHEMA);
			const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });

			// posts table has author_id FK to authors
			const posts = schema.definition.posts;
			expect(posts).toBeDefined();

			const authorIdDef = posts!.authorId;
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

		beforeEach(async () => {
			await dropSchema(NAMES_SCHEMA);
			await createSchema(NAMES_SCHEMA);
		});

		afterAll(async () => {
			await dropSchema(NAMES_SCHEMA);
		});

		async function run(sql: string) {
			const pool = await getTestPool();
			await pool.query(
				`SET search_path TO ${NAMES_SCHEMA}; ${sql}; RESET search_path;`,
			);
		}

		async function read(include?: string[]) {
			const model = await createPgAdapter(await getTestPool()).introspect({
				schema: NAMES_SCHEMA,
				...(include ? { include } : {}),
			});
			const relations = [...model.relations.entries()]
				.map(([key, { type, source, name, target, foreignKey }]) => {
					expect(key).toBe(`${source}.${name}`);
					return `${key} ${type} ${target} (${foreignKey})`;
				})
				.sort();
			return { relations, warnings: model.warnings };
		}

		it('names both directions of every foreign key (#1523)', async () => {
			await run(`
				CREATE TABLE parents (id integer PRIMARY KEY);
				CREATE TABLE guardians (id integer PRIMARY KEY);
				CREATE TABLE both_sides (
					id integer PRIMARY KEY REFERENCES parents REFERENCES guardians
				);
				CREATE TABLE employees (
					id integer PRIMARY KEY, employees_id integer REFERENCES employees
				);
				CREATE TABLE staff (
					id integer PRIMARY KEY,
					manager_id integer REFERENCES staff,
					mentor_id integer REFERENCES staff
				);
				CREATE TABLE customers (tenant_id integer, id integer, PRIMARY KEY (tenant_id, id));
				CREATE TABLE regions (tenant_id integer, code integer, PRIMARY KEY (tenant_id, code));
				CREATE TABLE orders (
					id integer PRIMARY KEY, tenant_id integer, customer_id integer, region_code integer,
					FOREIGN KEY (tenant_id, customer_id) REFERENCES customers,
					FOREIGN KEY (tenant_id, region_code) REFERENCES regions
				);
				CREATE TABLE teams (id integer PRIMARY KEY);
				CREATE TABLE "org.units" (id integer PRIMARY KEY);
				CREATE TABLE vendors (id integer PRIMARY KEY);
				CREATE TABLE assets (
					id integer PRIMARY KEY, owner_teams text,
					owner_id integer REFERENCES teams REFERENCES "org.units"
						CONSTRAINT vendor_1 REFERENCES vendors
						CONSTRAINT vendor_2 REFERENCES vendors
				);
				CREATE TABLE rooms (id integer PRIMARY KEY, door_id integer REFERENCES vendors);
				CREATE TABLE door (id integer PRIMARY KEY, room_id integer REFERENCES rooms);
				CREATE TABLE "net.hosts" (id integer PRIMARY KEY, "rack.unit_id" integer REFERENCES teams);
			`);
			expect(await read()).toEqual({
				relations: [
					// assets.owner_teams is a column.
					'assets.owner_id_teams_id belongsTo teams (owner_id)',
					'assets.owner_org_units belongsTo org.units (owner_id)',
					// The two constraints to vendors are one relation.
					'assets.owner_vendors belongsTo vendors (owner_id)',
					'both_sides.id_guardians belongsTo guardians (id)',
					'both_sides.id_parents belongsTo parents (id)',
					'customers.orders hasMany orders (tenant_id,customer_id)',
					'door.room belongsTo rooms (room_id)',
					'employees.employees_employees hasMany employees (employees_id)',
					'employees.employees_parent belongsTo employees (employees_id)',
					'guardians.both_sides hasMany both_sides (id)',
					'net.hosts.rack_unit belongsTo teams (rack.unit_id)',
					'orders.tenant_customer_customers belongsTo customers (tenant_id,customer_id)',
					'orders.tenant_region_code_regions belongsTo regions (tenant_id,region_code)',
					'org.units.assets hasMany assets (owner_id)',
					'parents.both_sides hasMany both_sides (id)',
					'regions.orders hasMany orders (tenant_id,region_code)',
					// door is the column door_id and the referencing table door.
					'rooms.door_vendors belongsTo vendors (door_id)',
					'rooms.room_door hasMany door (room_id)',
					'staff.manager belongsTo staff (manager_id)',
					'staff.manager_staff hasMany staff (manager_id)',
					'staff.mentor belongsTo staff (mentor_id)',
					'staff.mentor_staff hasMany staff (mentor_id)',
					'teams.assets hasMany assets (owner_id)',
					'teams.net_hosts hasMany net.hosts (rack.unit_id)',
					'vendors.assets hasMany assets (owner_id)',
					'vendors.rooms hasMany rooms (door_id)',
				],
				warnings: [],
			});
		});

		it('derives the names from the foreign keys between the tables it reads', async () => {
			await run(`
				CREATE TABLE teams (id integer PRIMARY KEY);
				CREATE TABLE vendors (id integer PRIMARY KEY);
				CREATE TABLE assets (
					id integer PRIMARY KEY, owner_id integer REFERENCES teams REFERENCES vendors
				);
			`);
			expect((await read(['assets', 'vendors'])).relations).toEqual([
				'assets.owner belongsTo vendors (owner_id)',
				'vendors.assets hasMany assets (owner_id)',
			]);
		});

		it('leaves out, with a warning, a relation whose every name is taken', async () => {
			await run(`
				CREATE TABLE teams (
					id integer PRIMARY KEY, owner_assets text, owner_id_assets_id text, keeper_assets text
				);
				CREATE TABLE vendors (id integer PRIMARY KEY);
				CREATE TABLE assets (
					id integer PRIMARY KEY, owner_teams text, owner_id_teams_id text,
					owner_id integer CONSTRAINT "to teams" REFERENCES teams REFERENCES vendors,
					keeper_id integer REFERENCES teams
				);
			`);
			expect(await read()).toEqual({
				relations: [
					'assets.keeper belongsTo teams (keeper_id)',
					'assets.owner_vendors belongsTo vendors (owner_id)',
					'teams.keeper_id_assets_id hasMany assets (keeper_id)',
					'vendors.assets hasMany assets (owner_id)',
				],
				warnings: [
					'The belongsTo relation of foreign key "to teams" from table "assets" to table "teams" is left out of the model: other relations of "assets" could also take the names "owner", "owner_teams" and "owner_id_teams_id", or its columns have them',
					'The hasMany relation of foreign key "to teams" from table "assets" to table "teams" is left out of the model: other relations of "teams" could also take the names "assets", "owner_assets" and "owner_id_assets_id", or its columns have them',
				],
			});

			// The one relation left reads another foreign key than teams.assets did.
			const adapter = await createPgsqlAdapterForSchema(NAMES_SCHEMA);
			const model = await adapter.introspect({ schema: NAMES_SCHEMA });
			await expect(
				createOrm({ model, adapter }).select('teams').include('assets').all(),
			).rejects.toThrow(
				"'assets' is not a relation of table 'teams'. Its only relation is 'keeper_id_assets_id' (assets.keeper_id).",
			);
		});

		it('leaves out both relations that share their three names', async () => {
			await run(`
				CREATE TABLE users (id integer PRIMARY KEY);
				CREATE TABLE posts (
					id integer PRIMARY KEY,
					"main.writer_id" integer REFERENCES users,
					main_writer_id integer REFERENCES users
				);
			`);
			const { relations, warnings } = await read();
			expect(relations).toEqual([]);
			expect(warnings).toHaveLength(4);
		});

		it('names the relations of tables and columns with a dot, and of a column _id (#1814)', async () => {
			await run(`
				CREATE TABLE users (id integer PRIMARY KEY, main_writer_blog_posts text);
				CREATE TABLE teams (id integer PRIMARY KEY);
				CREATE TABLE "blog.posts" (
					id integer PRIMARY KEY,
					"main.writer_id" integer REFERENCES users,
					editor_id integer REFERENCES users,
					main_writer_id integer REFERENCES teams,
					"rack.floor.unit_id" integer REFERENCES teams,
					_id integer REFERENCES teams,
					"Id" integer REFERENCES teams
				);
			`);
			expect(await read()).toEqual({
				relations: [
					'blog.posts.Id belongsTo teams (Id)',
					'blog.posts._id belongsTo teams (_id)',
					'blog.posts.editor belongsTo users (editor_id)',
					'blog.posts.main_writer_teams belongsTo teams (main_writer_id)',
					'blog.posts.main_writer_users belongsTo users (main.writer_id)',
					'blog.posts.rack_floor_unit belongsTo teams (rack.floor.unit_id)',
					'teams.Id_blog_posts hasMany blog.posts (Id)',
					'teams._id_blog_posts hasMany blog.posts (_id)',
					'teams.main_writer_blog_posts hasMany blog.posts (main_writer_id)',
					'teams.rack_floor_unit_blog_posts hasMany blog.posts (rack.floor.unit_id)',
					'users.editor_blog_posts hasMany blog.posts (editor_id)',
					// users.main_writer_blog_posts is a column.
					'users.main_writer_id_blog_posts_id hasMany blog.posts (main.writer_id)',
				],
				warnings: [],
			});
		});

		it('joins the column pairs of each composite foreign key (#1814)', async () => {
			await run(`
				CREATE TABLE members (
					tenant_id integer, id integer, alt integer,
					PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, alt), UNIQUE (id, tenant_id)
				);
				CREATE TABLE posts (
					id integer PRIMARY KEY, tenant_id integer, writer_id integer,
					FOREIGN KEY (tenant_id, writer_id) REFERENCES members (tenant_id, id),
					FOREIGN KEY (tenant_id, writer_id) REFERENCES members (tenant_id, id),
					FOREIGN KEY (tenant_id, writer_id) REFERENCES members (tenant_id, alt),
					FOREIGN KEY (tenant_id, writer_id) REFERENCES members (id, tenant_id),
					FOREIGN KEY (writer_id, tenant_id) REFERENCES members (tenant_id, id)
				);
				INSERT INTO members (tenant_id, id, alt) VALUES (1, 2, 5), (1, 3, 2), (2, 1, 7);
				INSERT INTO posts VALUES (10, 1, 2);
			`);
			expect(await read()).toEqual({
				relations: [
					'members.tenant_id__writer_id_posts_id__tenant_id hasMany posts (tenant_id,writer_id)',
					'members.tenant_id__writer_id_posts_tenant_id__alt hasMany posts (tenant_id,writer_id)',
					'members.tenant_id__writer_id_posts_tenant_id__id hasMany posts (tenant_id,writer_id)',
					'members.writer_tenant_posts hasMany posts (writer_id,tenant_id)',
					'posts.tenant_id__writer_id_members_id__tenant_id belongsTo members (tenant_id,writer_id)',
					'posts.tenant_id__writer_id_members_tenant_id__alt belongsTo members (tenant_id,writer_id)',
					'posts.tenant_id__writer_id_members_tenant_id__id belongsTo members (tenant_id,writer_id)',
					'posts.writer belongsTo members (writer_id,tenant_id)',
				],
				warnings: [],
			});

			const adapter = await createPgsqlAdapterForSchema(NAMES_SCHEMA);
			const orm = createOrm({
				model: await adapter.introspect({ schema: NAMES_SCHEMA }),
				adapter,
			});
			const byId = { tenant_id: 1, id: 2, alt: 5 };
			const byAlt = { tenant_id: 1, id: 3, alt: 2 };
			const swapped = { tenant_id: 2, id: 1, alt: 7 };
			const post = { id: 10, tenant_id: 1, writer_id: 2 };

			expect(
				await orm
					.select('posts')
					.include('tenant_id__writer_id_members_tenant_id__id')
					.include('tenant_id__writer_id_members_tenant_id__alt')
					.include('tenant_id__writer_id_members_id__tenant_id')
					.include('writer')
					.all(),
			).toEqual([
				{
					...post,
					tenant_id__writer_id_members_tenant_id__id: byId,
					tenant_id__writer_id_members_tenant_id__alt: byAlt,
					tenant_id__writer_id_members_id__tenant_id: swapped,
					writer: swapped,
				},
			]);
			expect(
				await orm
					.select('members')
					.include('tenant_id__writer_id_posts_tenant_id__id')
					.include('tenant_id__writer_id_posts_tenant_id__alt')
					.include('tenant_id__writer_id_posts_id__tenant_id')
					.include('writer_tenant_posts')
					.orderBy('alt')
					.all(),
			).toEqual([
				{
					...byAlt,
					tenant_id__writer_id_posts_tenant_id__id: [],
					tenant_id__writer_id_posts_tenant_id__alt: [post],
					tenant_id__writer_id_posts_id__tenant_id: [],
					writer_tenant_posts: [],
				},
				{
					...byId,
					tenant_id__writer_id_posts_tenant_id__id: [post],
					tenant_id__writer_id_posts_tenant_id__alt: [],
					tenant_id__writer_id_posts_id__tenant_id: [],
					writer_tenant_posts: [],
				},
				{
					...swapped,
					tenant_id__writer_id_posts_tenant_id__id: [],
					tenant_id__writer_id_posts_tenant_id__alt: [],
					tenant_id__writer_id_posts_id__tenant_id: [post],
					writer_tenant_posts: [post],
				},
			]);
		});

		// Each addition has a constraint name that sorts before the existing one.
		it.each([
			{
				change: 'a second foreign key between two tables',
				addition:
					'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY (editor_id) REFERENCES users',
				before: [
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
				refused: {
					'users.posts': `include('posts'): 'posts' is not a relation of table 'users'. One of its relations may be meant: 'editor_posts' (posts.editor_id), 'writer_posts' (posts.writer_id).`,
				},
				after: [
					'posts.editor belongsTo users (editor_id)',
					'posts.writer belongsTo users (writer_id)',
					'users.editor_posts hasMany posts (editor_id)',
					'users.writer_posts hasMany posts (writer_id)',
				],
			},
			{
				change: 'a second target for one column',
				addition:
					'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY (writer_id) REFERENCES teams',
				before: [
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
				refused: {
					'posts.writer': `include('writer'): 'writer' is not a relation of table 'posts'. One of its relations may be meant: 'writer_teams' (writer_id -> teams), 'writer_users' (writer_id -> users).`,
				},
				after: [
					'posts.writer_teams belongsTo teams (writer_id)',
					'posts.writer_users belongsTo users (writer_id)',
					'teams.posts hasMany posts (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
			},
			{
				change: 'the same columns referencing another key',
				addition:
					'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY (writer_id) REFERENCES users (code)',
				before: [
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
				refused: {
					'posts.writer': `include('writer'): 'writer' is not a relation of table 'posts'. One of its relations may be meant: 'writer_id_users_code' (writer_id -> users), 'writer_id_users_id' (writer_id -> users).`,
					'users.posts': `include('posts'): 'posts' is not a relation of table 'users'. One of its relations may be meant: 'writer_id_posts_code' (posts.writer_id), 'writer_id_posts_id' (posts.writer_id).`,
				},
				after: [
					'posts.writer_id_users_code belongsTo users (writer_id)',
					'posts.writer_id_users_id belongsTo users (writer_id)',
					'users.writer_id_posts_code hasMany posts (writer_id)',
					'users.writer_id_posts_id hasMany posts (writer_id)',
				],
			},
			{
				change: 'a constraint that repeats a foreign key',
				addition:
					'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY (writer_id) REFERENCES users',
				before: [
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
				refused: {},
				after: [
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
			},
			{
				change: 'a composite key with the same first column',
				start:
					'ALTER TABLE posts ADD CONSTRAINT y FOREIGN KEY (tenant_id, team_id) REFERENCES members',
				addition:
					'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY (tenant_id, lead_id) REFERENCES members',
				before: [
					'members.posts hasMany posts (tenant_id,team_id)',
					'posts.tenant belongsTo members (tenant_id,team_id)',
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
				refused: {
					'posts.tenant': `include('tenant'): 'tenant' is not a relation of table 'posts'. One of its relations may be meant: 'tenant_lead_members' (tenant_id+lead_id -> members), 'tenant_team_members' (tenant_id+team_id -> members), 'writer' (writer_id -> users).`,
					'members.posts': `include('posts'): 'posts' is not a relation of table 'members'. One of its relations may be meant: 'tenant_lead_posts' (posts.tenant_id+lead_id), 'tenant_team_posts' (posts.tenant_id+team_id).`,
				},
				after: [
					'members.tenant_lead_posts hasMany posts (tenant_id,lead_id)',
					'members.tenant_team_posts hasMany posts (tenant_id,team_id)',
					'posts.tenant_lead_members belongsTo members (tenant_id,lead_id)',
					'posts.tenant_team_members belongsTo members (tenant_id,team_id)',
					'posts.writer belongsTo users (writer_id)',
					'users.posts hasMany posts (writer_id)',
				],
			},
			{
				change: 'a table named like the longer name of a relation',
				start:
					'ALTER TABLE posts ADD CONSTRAINT y FOREIGN KEY (editor_id) REFERENCES users',
				addition:
					'CREATE TABLE writer_posts (id integer PRIMARY KEY, user_id integer CONSTRAINT a REFERENCES users)',
				before: [
					'posts.editor belongsTo users (editor_id)',
					'posts.writer belongsTo users (writer_id)',
					'users.editor_posts hasMany posts (editor_id)',
					'users.writer_posts hasMany posts (writer_id)',
				],
				refused: {
					'users.writer_posts': `include('writer_posts'): 'writer_posts' is not a relation of table 'users'. One of its relations may be meant: 'user_writer_posts' (writer_posts.user_id), 'editor_posts' (posts.editor_id), 'writer_id_posts_id' (posts.writer_id).`,
				},
				after: [
					'posts.editor belongsTo users (editor_id)',
					'posts.writer belongsTo users (writer_id)',
					'users.editor_posts hasMany posts (editor_id)',
					'users.user_writer_posts hasMany writer_posts (user_id)',
					'users.writer_id_posts_id hasMany posts (writer_id)',
					'writer_posts.user belongsTo users (user_id)',
				],
			},
			{
				change: 'a second target for a column that another one resembles',
				start:
					'ALTER TABLE posts ADD COLUMN "ownerTeamId" integer CONSTRAINT x REFERENCES teams, ADD COLUMN owner_team_id integer CONSTRAINT y REFERENCES users',
				addition:
					'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY ("ownerTeamId") REFERENCES posts',
				before: [
					'posts.ownerTeam belongsTo teams (ownerTeamId)',
					'posts.owner_team belongsTo users (owner_team_id)',
					'posts.writer belongsTo users (writer_id)',
					'teams.posts hasMany posts (ownerTeamId)',
					'users.owner_team_posts hasMany posts (owner_team_id)',
					'users.writer_posts hasMany posts (writer_id)',
				],
				refused: {
					'posts.ownerTeam': `include('ownerTeam'): 'ownerTeam' is not a relation of table 'posts'. One of its relations may be meant: 'owner_team' (owner_team_id -> users), 'ownerTeam_parent' (ownerTeamId -> posts), 'posts' (posts.ownerTeamId), 'ownerTeam_teams' (ownerTeamId -> teams), 'writer' (writer_id -> users).`,
				},
				after: [
					'posts.ownerTeam_parent belongsTo posts (ownerTeamId)',
					'posts.ownerTeam_teams belongsTo teams (ownerTeamId)',
					'posts.owner_team belongsTo users (owner_team_id)',
					'posts.posts hasMany posts (ownerTeamId)',
					'posts.writer belongsTo users (writer_id)',
					'teams.posts hasMany posts (ownerTeamId)',
					'users.owner_team_posts hasMany posts (owner_team_id)',
					'users.writer_posts hasMany posts (writer_id)',
				],
			},
		])(
			'never gives a name to another foreign key after $change (#1814)',
			async ({ start, addition, before, refused, after }) => {
				await run(`
				CREATE TABLE users (id integer PRIMARY KEY, code integer UNIQUE);
				CREATE TABLE teams (id integer PRIMARY KEY);
				CREATE TABLE members (tenant_id integer, id integer, PRIMARY KEY (tenant_id, id));
				CREATE TABLE posts (
					id integer PRIMARY KEY, editor_id integer,
					tenant_id integer, team_id integer, lead_id integer,
					writer_id integer CONSTRAINT z REFERENCES users
				);
				${start ?? ''}
			`);
				expect((await read()).relations).toEqual(before);
				await run(addition);
				expect(await read()).toEqual({ relations: after, warnings: [] });

				const adapter = await createPgsqlAdapterForSchema(NAMES_SCHEMA);
				const orm = createOrm({
					model: await adapter.introspect({ schema: NAMES_SCHEMA }),
					adapter,
				});
				for (const [address, message] of Object.entries(refused)) {
					const [table = '', name = ''] = address.split('.');
					await expect(
						orm.select(table).include(name).all(),
					).rejects.toMatchObject({ name: 'RelationNotFoundError', message });
				}
			},
		);

		it('joins the key that each foreign key references (#1750)', async () => {
			await run(`
				CREATE TABLE users (code integer PRIMARY KEY, id integer UNIQUE);
				CREATE TABLE posts (
					id integer PRIMARY KEY,
					writer_id integer REFERENCES users (id) REFERENCES users (code)
				);
				CREATE TABLE notes (id integer PRIMARY KEY, reader_id integer REFERENCES users (id));
				INSERT INTO users (code, id) VALUES (1, 2), (2, 1);
				INSERT INTO posts VALUES (10, 1);
				INSERT INTO notes VALUES (20, 1);
			`);
			const adapter = await createPgsqlAdapterForSchema(NAMES_SCHEMA);
			const orm = createOrm({
				model: await adapter.introspect({ schema: NAMES_SCHEMA }),
				adapter,
			});
			const byId = { code: 2, id: 1 };
			const byCode = { code: 1, id: 2 };
			const post = { id: 10, writer_id: 1 };
			const note = { id: 20, reader_id: 1 };

			expect(
				await orm
					.select('posts')
					.include('writer_id_users_id')
					.include('writer_id_users_code')
					.all(),
			).toEqual([
				{ ...post, writer_id_users_id: byId, writer_id_users_code: byCode },
			]);
			expect(await orm.select('notes').include('reader').all()).toEqual([
				{ ...note, reader: byId },
			]);
			expect(
				await orm
					.select('users')
					.include('writer_id_posts_id')
					.include('writer_id_posts_code')
					.include('notes')
					.orderBy('code')
					.all(),
			).toEqual([
				{
					...byCode,
					writer_id_posts_id: [],
					writer_id_posts_code: [post],
					notes: [],
				},
				{
					...byId,
					writer_id_posts_id: [post],
					writer_id_posts_code: [],
					notes: [note],
				},
			]);
		});

		it('proposes names that read the table and column given with them (#1814)', async () => {
			await run(`
				CREATE TABLE teams (id integer PRIMARY KEY);
				CREATE TABLE users (id integer PRIMARY KEY);
				CREATE TABLE posts (
					id integer PRIMARY KEY,
					writer_id integer REFERENCES users,
					editor_id integer REFERENCES users,
					"ownerTeamId" integer REFERENCES teams REFERENCES posts,
					owner_team_id integer REFERENCES users
				);
				CREATE TABLE writer_posts (id integer PRIMARY KEY, user_id integer REFERENCES users);
				INSERT INTO teams VALUES (10);
				INSERT INTO users VALUES (1), (2), (3);
				INSERT INTO posts VALUES (10, 1, 2, 10, 3);
				INSERT INTO writer_posts VALUES (20, 1);
			`);
			const adapter = createPgAdapter(await getTestPool(), {
				schemaName: NAMES_SCHEMA,
			});
			const orm = createOrm({
				model: await adapter.introspect({ schema: NAMES_SCHEMA }),
				adapter,
			});
			/** What each proposed name reads for one row of the table. */
			async function proposed(table: string, name: string, id: number) {
				const query = orm.select(table).where(eq('id', id));
				const { message } = await query
					.include(name)
					.all()
					.then(
						() => expect.unreachable('the former name is refused'),
						(error: Error) => error,
					);
				const read: Record<string, unknown> = {};
				for (const [text, relation = ''] of message
					.split('may be meant: ')[1]
					?.matchAll(/'([^']+)' \([^)]+\)/g) ?? []) {
					const [row] = await query.include(relation).all();
					read[text] = (row as Record<string, unknown>)[relation];
				}
				return read;
			}
			const post = {
				id: 10,
				writer_id: 1,
				editor_id: 2,
				ownerTeamId: 10,
				owner_team_id: 3,
			};

			expect(await proposed('users', 'writer_posts', 1)).toEqual({
				"'user_writer_posts' (writer_posts.user_id)": [{ id: 20, user_id: 1 }],
				"'editor_posts' (posts.editor_id)": [],
				"'owner_team_posts' (posts.owner_team_id)": [],
				"'writer_id_posts_id' (posts.writer_id)": [post],
			});
			expect(await proposed('users', 'writer_posts', 2)).toMatchObject({
				"'editor_posts' (posts.editor_id)": [post],
				"'owner_team_posts' (posts.owner_team_id)": [],
			});
			expect(await proposed('users', 'writer_posts', 3)).toMatchObject({
				"'editor_posts' (posts.editor_id)": [],
				"'owner_team_posts' (posts.owner_team_id)": [post],
			});
			expect(await proposed('posts', 'ownerTeam', 10)).toEqual({
				"'owner_team' (owner_team_id -> users)": { id: 3 },
				"'editor' (editor_id -> users)": { id: 2 },
				"'ownerTeam_parent' (ownerTeamId -> posts)": post,
				"'ownerTeam_teams' (ownerTeamId -> teams)": { id: 10 },
				"'posts' (posts.ownerTeamId)": [post],
				"'writer' (writer_id -> users)": { id: 1 },
			});
		});

		it('refuses the former name and reads the rows of the new ones (#1814)', async () => {
			await run(`
				CREATE TABLE users (id integer PRIMARY KEY, name text);
				CREATE TABLE posts (
					id integer PRIMARY KEY, editor_id integer,
					writer_id integer CONSTRAINT z REFERENCES users
				);
				INSERT INTO users VALUES (1, 'Ada'), (2, 'Grace');
				INSERT INTO posts (id, writer_id, editor_id) VALUES (10, 1, 2), (11, 1, NULL);
			`);
			const adapter = await createPgsqlAdapterForSchema(NAMES_SCHEMA);
			const connect = async () =>
				createOrm({
					model: await adapter.introspect({ schema: NAMES_SCHEMA }),
					adapter,
				});
			const written = [
				{ id: 10, editor_id: 2, writer_id: 1 },
				{ id: 11, editor_id: null, writer_id: 1 },
			];
			const posts = (orm: Awaited<ReturnType<typeof connect>>, name: string) =>
				orm.select('users').include(name).orderBy('id').all();

			expect(await posts(await connect(), 'posts')).toEqual([
				{ id: 1, name: 'Ada', posts: written },
				{ id: 2, name: 'Grace', posts: [] },
			]);
			await run(
				'ALTER TABLE posts ADD CONSTRAINT a FOREIGN KEY (editor_id) REFERENCES users',
			);
			const orm = await connect();
			await expect(posts(orm, 'posts')).rejects.toThrow(
				"include('posts'): 'posts' is not a relation of table 'users'.",
			);
			expect(await posts(orm, 'writer_posts')).toEqual([
				{ id: 1, name: 'Ada', writer_posts: written },
				{ id: 2, name: 'Grace', writer_posts: [] },
			]);
			expect(await posts(orm, 'editor_posts')).toEqual([
				{ id: 1, name: 'Ada', editor_posts: [] },
				{ id: 2, name: 'Grace', editor_posts: [written[0]] },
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
