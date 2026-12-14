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
			`CREATE TABLE "${schema}".serial_child (id SERIAL PRIMARY KEY REFERENCES "${schema}".authors(id), counter BIGSERIAL)`,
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
			`CREATE TABLE "${target}"."serial_child" (\n  "id" SERIAL,\n  "counter" BIGSERIAL,\n  CONSTRAINT "pk_serial_child" PRIMARY KEY ("id")\n);`,
		]);
		expect(ddl).toContain(
			`ALTER TABLE "${target}"."serial_child" ADD CONSTRAINT "fk_serial_child_id" FOREIGN KEY ("id") REFERENCES "${target}"."authors" ("id");`,
		);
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
			expect(statements).toEqual([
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
