import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	comparePgDatabaseSchema,
	createPgPhysicalModel,
	generateDDL,
} from '@dbsp/adapter-pgsql';
import { getSchemaFromDb, schema } from '@dbsp/core';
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
		expect(generated).toContain("authorId: ref('authors')");

		const loaded = await loadSchema(outputPath);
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
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "fk_serial_child_id" FOREIGN KEY ("id") REFERENCES "${target}"."authors" ("id") ON DELETE CASCADE ON UPDATE RESTRICT;`,
		);
		expect(ddl).toContain(
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "fk_serial_child_wide_id" FOREIGN KEY ("wide_id") REFERENCES "${target}"."companies" ("id");`,
		);
		expect(ddl).toContain(
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "fk_serial_child_narrow_id" FOREIGN KEY ("narrow_id") REFERENCES "${target}"."serial_parent" ("id");`,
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
