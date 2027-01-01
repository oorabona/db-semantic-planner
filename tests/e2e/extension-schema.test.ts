/**
 * Extensions are database-wide: each case owns a database, so that it neither
 * finds nor leaves an extension in the database the other files share.
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	comparePgDatabaseSchema,
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
	migratePg,
} from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';
import type { DbCasing, ExtensionIR } from '@dbsp/types';
import pg from 'pg';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { CliFixtures, executeCli } from './testkit/cli.js';
import { getTestPool } from './testkit/index.js';

const cliFixtures = new CliFixtures('extension_schema');
afterEach(() => cliFixtures.cleanup());

const RENDERED_MISMATCH =
	'extension "hstore": it is installed in schema "tenant", not "Shared-Ext"; move it with ALTER EXTENSION "hstore" SET SCHEMA "Shared-Ext", or declare it in schema "tenant" (some extensions cannot be moved)';

async function ownDatabase(
	setup: string,
	searchPath?: string,
): Promise<{ readonly pool: pg.Pool; readonly url: string }> {
	const administrator = await getTestPool();
	const database = `ext_${randomUUID().replaceAll('-', '')}`;
	const url = new URL(process.env.DATABASE_URL!);
	if (url.protocol === 'socket:') {
		url.searchParams.set('db', database);
	} else {
		url.pathname = `/${database}`;
		url.searchParams.delete('database');
	}
	await administrator.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
	const pool = new pg.Pool({
		connectionString: url.toString(),
		...(searchPath === undefined
			? {}
			: { options: `-c search_path=${searchPath}` }),
	});
	onTestFinished(async () => {
		await pool.end();
		// Not FORCE: it would cut the connections the pool is still closing.
		await administrator.query(`DROP DATABASE "${database}"`);
	});
	await pool.query(setup);
	return { pool, url: url.toString() };
}

function declare(
	extensions: readonly ExtensionIR[],
	target = 'app',
	dbCasing?: DbCasing,
) {
	return createPgPhysicalModel({
		mode: 'logical',
		model: schema({}, undefined, undefined, { extensions }).model,
		schema: target,
		...(dbCasing === undefined ? {} : { dbCasing }),
	});
}

async function run(pool: pg.Pool, statements: readonly string[]) {
	for (const statement of statements) await pool.query(statement);
}

async function installed(pool: pg.Pool) {
	const { rows } = await pool.query(
		`SELECT e.extname AS name, n.nspname AS schema
		 FROM pg_catalog.pg_extension e
		 JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
		 WHERE e.extname <> 'plpgsql' ORDER BY e.extname`,
	);
	return rows;
}

describe('installation schema of an extension (#1681)', () => {
	it('installs each extension in its declared schema, whatever the search_path', async () => {
		const { pool } = await ownDatabase(
			'CREATE SCHEMA tenant; CREATE SCHEMA managed; CREATE SCHEMA app',
			'tenant,public',
		);
		const statements = generateDDL(
			declare([
				{ name: 'hstore', schema: 'managed' },
				{ name: 'citext', schema: 'public' },
			]),
		);
		expect(statements).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "managed";',
			'CREATE EXTENSION IF NOT EXISTS "citext" WITH SCHEMA "public";',
		]);
		await run(pool, statements);
		expect(await installed(pool)).toEqual([
			{ name: 'citext', schema: 'public' },
			{ name: 'hstore', schema: 'managed' },
		]);
	});

	it('migrates to the declared schema, not mapped by dbCasing, and converges', async () => {
		const { pool } = await ownDatabase(
			'CREATE SCHEMA tenant; CREATE SCHEMA "extHome"; CREATE SCHEMA app',
			'tenant,public',
		);
		const adapter = createPgAdapter(pool);
		const desired = declare(
			[
				{ name: 'hstore', schema: 'extHome' },
				{ name: 'citext', schema: 'extHome' },
			],
			'app',
			'snake_case',
		);
		const statements = generateMigrationSQL(
			await comparePgDatabaseSchema(adapter, desired),
		);
		expect(statements).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "extHome";',
			'CREATE EXTENSION IF NOT EXISTS "citext" WITH SCHEMA "extHome";',
		]);
		await run(pool, statements);
		expect(await installed(pool)).toEqual([
			{ name: 'citext', schema: 'extHome' },
			{ name: 'hstore', schema: 'extHome' },
		]);
		expect((await comparePgDatabaseSchema(adapter, desired)).changes).toEqual(
			[],
		);
	});

	it('keeps the declaration of a model whose expressions PostgreSQL rewrites', async () => {
		const { pool } = await ownDatabase(
			'CREATE SCHEMA managed; CREATE SCHEMA app',
		);
		const adapter = createPgAdapter(pool);
		const model = (extensions: readonly ExtensionIR[]) =>
			createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: schema(
					{
						tasks: {
							id: 'integer',
							state: { type: 'string', default: { sql: "lower('NEW')" } },
						},
					},
					{
						tasks: {
							checkConstraints: [
								{ name: 'tasks_state', expression: "state IN ('new', 'done')" },
							],
							indexes: [
								{
									name: 'tasks_new',
									columns: ['id'],
									where: "state IN ('new', 'late')",
								},
							],
						},
					},
					undefined,
					{ extensions },
				).model,
			});
		const created = generateDDL(model([]));
		expect(created).toEqual([
			`CREATE TABLE "app"."tasks" (
  "id" INTEGER NOT NULL,
  "state" VARCHAR(255) NOT NULL DEFAULT lower('NEW'),
  CONSTRAINT "pk_tasks" PRIMARY KEY ("id")
);`,
			`ALTER TABLE "app"."tasks" ADD CONSTRAINT "tasks_state" CHECK (state IN ('new', 'done'));`,
			`CREATE INDEX "tasks_new" ON "app"."tasks" ("id") WHERE state IN ('new', 'late');`,
		]);
		await run(pool, created);
		const diff = await comparePgDatabaseSchema(
			adapter,
			model([{ name: 'hstore', schema: 'managed' }]),
		);
		expect(generateMigrationSQL(diff)).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "managed";',
		]);
	});

	it('lets a column use the type of an extension declared in public', async () => {
		const { pool } = await ownDatabase('CREATE SCHEMA app', '"$user",public');
		expect(await installed(pool)).toEqual([]);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			model: schema(
				{
					documents: {
						id: 'integer',
						embedding: { type: 'text', dbType: 'vector(3)' },
					},
				},
				undefined,
				undefined,
				{ extensions: [{ name: 'vector', schema: 'public' }] },
			).model,
		});
		await run(pool, generateDDL(desired));
		expect(
			(
				await pool.query(
					`SELECT n.nspname AS schema, format_type(a.atttypid, a.atttypmod) AS type
					 FROM pg_attribute a
					 JOIN pg_type t ON t.oid = a.atttypid
					 JOIN pg_namespace n ON n.oid = t.typnamespace
					 WHERE a.attrelid = 'app.documents'::regclass AND a.attname = 'embedding'`,
				)
			).rows,
		).toEqual([{ schema: 'public', type: 'vector(3)' }]);
	});

	it('reports an extension installed elsewhere, and its repair converges', async () => {
		const { pool } = await ownDatabase(
			'CREATE SCHEMA tenant; CREATE SCHEMA "Shared-Ext"; CREATE SCHEMA app; CREATE EXTENSION hstore WITH SCHEMA tenant',
		);
		const adapter = createPgAdapter(pool);
		const desired = declare([{ name: 'hstore', schema: 'Shared-Ext' }]);
		const diff = await comparePgDatabaseSchema(adapter, desired);
		expect(diff.changes).toEqual([
			{
				kind: 'extension_schema_mismatch',
				table: '',
				destructive: false,
				details: RENDERED_MISMATCH,
				meta: {
					extension: 'hstore',
					schema: 'Shared-Ext',
					installedSchema: 'tenant',
				},
			},
		]);
		expect(generateMigrationSQL(diff)).toEqual([]);
		expect(generateDownSQL(diff)).toEqual([]);

		await pool.query(
			/ALTER EXTENSION .*"Shared-Ext"/.exec(diff.changes[0]!.details)![0],
		);
		expect((await comparePgDatabaseSchema(adapter, desired)).changes).toEqual(
			[],
		);
	});

	it('recreates a removed extension in the schema it was installed in', async () => {
		const { pool } = await ownDatabase(
			'CREATE SCHEMA "Shared-Ext"; CREATE SCHEMA app; CREATE EXTENSION hstore WITH SCHEMA "Shared-Ext"',
		);
		const diff = await comparePgDatabaseSchema(
			createPgAdapter(pool),
			declare([]),
			{ ignoreUnmanagedExtensions: false },
		);
		expect(diff.changes.map(({ kind, meta }) => ({ kind, meta }))).toEqual([
			{
				kind: 'drop_extension',
				meta: { extension: 'hstore', schema: 'Shared-Ext' },
			},
		]);
		await run(pool, generateMigrationSQL(diff));
		expect(await installed(pool)).toEqual([]);
		const down = generateDownSQL(diff);
		expect(down).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "Shared-Ext";',
		]);
		await run(pool, down);
		expect(await installed(pool)).toEqual([
			{ name: 'hstore', schema: 'Shared-Ext' },
		]);
	});

	it.each([
		[
			'pg_extension',
			`CREATE VIEW fake.pg_extension AS
			 SELECT oid, 'fake'::name AS extname, extowner, extnamespace, extrelocatable, extversion, extconfig, extcondition
			 FROM pg_catalog.pg_extension WHERE extname = 'hstore'`,
			'SELECT extname AS seen FROM pg_extension',
			'fake',
		],
		[
			'pg_namespace',
			`CREATE VIEW fake.pg_namespace AS
			 SELECT oid, CASE nspname WHEN 'ext' THEN 'fake' ELSE nspname END::name AS nspname, nspowner, nspacl
			 FROM pg_catalog.pg_namespace`,
			`SELECT n.nspname AS seen FROM pg_catalog.pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'hstore'`,
			'fake',
		],
	])(
		'reads the installed schema behind a homonym of %s',
		async (_, view, probe, seen) => {
			const { pool } = await ownDatabase(
				`CREATE SCHEMA ext; CREATE SCHEMA app; CREATE SCHEMA fake; CREATE EXTENSION hstore WITH SCHEMA ext; ${view}`,
				'fake,pg_catalog',
			);
			expect((await pool.query(probe)).rows).toEqual([{ seen }]);
			expect(
				(await createPgAdapter(pool).introspect({ schema: 'app' })).extensions,
			).toEqual([{ name: 'hstore', schema: 'ext' }]);
		},
	);

	it.each([
		[
			'index predicate',
			"managed.digest(note, 'sha256') IS NOT NULL",
			undefined,
			'IndexPredicateCanonicalizationError',
			'PostgreSQL rejected 1 partial-index predicate(s); no migration was emitted.',
			'create_index',
		],
		[
			'column default',
			undefined,
			"encode(managed.digest('x', 'sha256'), 'hex')",
			'ColumnDefaultCanonicalizationError',
			'Could not canonicalize the default of column ',
			'alter_column_default',
		],
	])(
		'lists the misplaced extensions when the %s fails',
		async (_, where, sql, name, original, kind) => {
			const { pool } = await ownDatabase(
				'CREATE SCHEMA app; CREATE SCHEMA managed; CREATE SCHEMA "ten\nant"; CREATE EXTENSION pgcrypto WITH SCHEMA "ten\nant"; CREATE EXTENSION hstore WITH SCHEMA "ten\nant"; CREATE EXTENSION cube WITH SCHEMA managed; CREATE TABLE app.notes (id integer PRIMARY KEY, note text NOT NULL)',
			);
			const desired = createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: schema(
					{
						notes: {
							id: { type: 'integer', primaryKey: true },
							note: {
								type: 'text',
								dbType: 'text',
								...(sql === undefined ? {} : { default: { sql } }),
							},
						},
					},
					where === undefined
						? undefined
						: {
								notes: {
									indexes: [{ name: 'notes_hashed', columns: ['id'], where }],
								},
							},
					undefined,
					{
						extensions: ['pgcrypto', 'citext', 'cube', 'hstore'].map(
							(name) => ({
								name,
								schema: 'managed',
							}),
						),
					},
				).model,
			});
			const error = await comparePgDatabaseSchema(
				createPgAdapter(pool),
				desired,
			).catch((reason: unknown) => reason);
			expect(error).toMatchObject({ name });
			const [first, ...added] = (error as Error).message.split(
				'\nThis comparison ',
			);
			expect(first).toContain(original);
			expect(added).toEqual([
				`also found extensions outside their declared schema. SQL that names the schema of an extension must name the one it is installed in.
extension "pgcrypto": it is installed in schema "ten\\nant", not "managed"; move it with ALTER EXTENSION "pgcrypto" SET SCHEMA "managed", or declare it in schema "ten\\nant" (some extensions cannot be moved)
extension "hstore": it is installed in schema "ten\\nant", not "managed"; move it with ALTER EXTENSION "hstore" SET SCHEMA "managed", or declare it in schema "ten\\nant" (some extensions cannot be moved)`,
			]);
			await pool.query(
				'ALTER EXTENSION pgcrypto SET SCHEMA managed; ALTER EXTENSION hstore SET SCHEMA managed',
			);
			expect(
				(await comparePgDatabaseSchema(createPgAdapter(pool), desired)).changes
					.map((change) => change.kind)
					.sort(),
			).toEqual(['create_extension', kind].sort());
		},
	);

	it('leaves a hostile schema name inside its identifier', async () => {
		const { pool } = await ownDatabase('CREATE SCHEMA app; CREATE SCHEMA x');
		const hostile = 'bad"; DROP SCHEMA x';
		const adapter = createPgAdapter(pool);
		const desired = declare([{ name: 'hstore', schema: hostile }]);
		const statement =
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "bad""; DROP SCHEMA x";';
		const missing = await comparePgDatabaseSchema(adapter, desired);
		const removed = {
			...missing,
			changes: missing.changes.map((change) => ({
				...change,
				kind: 'drop_extension' as const,
				destructive: true,
			})),
		};
		for (const statements of [
			generateDDL(desired),
			generateMigrationSQL(missing),
			generateDownSQL(removed),
		]) {
			expect(statements).toEqual([statement]);
			await expect(pool.query(statements[0]!)).rejects.toMatchObject({
				code: '3F000',
				message: 'schema "bad"; DROP SCHEMA x" does not exist',
			});
		}
		expect(
			(await pool.query(`SELECT to_regnamespace('x') IS NOT NULL AS kept`))
				.rows,
		).toEqual([{ kept: true }]);
	});
});

describe('commands on an extension installed in another schema (#1681)', () => {
	const schemaSource = (extensions: string, tables = '{}') =>
		`import { schema } from '@dbsp/core';
export default schema(${tables}, undefined, undefined, { extensions: ${extensions} });
`;
	const USERS = "{ users: { id: { type: 'integer', primaryKey: true } } }";

	async function project(setup: string) {
		const { pool, url } = await ownDatabase(setup);
		const directory = await cliFixtures.directory();
		return {
			pool,
			url,
			write: async (name: string, extensions: string, tables?: string) => {
				const file = join(directory, name);
				await writeFile(file, schemaSource(extensions, tables), 'utf8');
				return file;
			},
			cli: (...args: string[]) => {
				const result = executeCli(directory, args);
				return {
					status: result.status,
					output: `${result.stdout}\n${result.stderr}`,
					json: () => JSON.parse(result.stdout),
				};
			},
		};
	}

	it('refuses to verify, apply, plan or migrate over the difference', async () => {
		const { pool, url, write, cli } = await project(
			'CREATE SCHEMA app; CREATE SCHEMA tenant; CREATE SCHEMA "Shared-Ext"; CREATE EXTENSION hstore WITH SCHEMA tenant',
		);
		await migratePg(
			pool,
			{ physical: declare([]) },
			{ initialize: 'pristine' },
		);
		const declared = "[{ name: 'hstore', schema: 'Shared-Ext' }]";
		const withTable = await write('dbsp.schema.ts', declared, USERS);
		const alone = await write('alone.ts', declared);
		const oid = async () =>
			(
				await pool.query(
					`SELECT oid FROM pg_extension WHERE extname = 'hstore'`,
				)
			).rows;
		const before = await oid();
		const unchanged = async () => {
			expect(await oid()).toEqual(before);
			expect(
				(await pool.query(`SELECT to_regclass('app.users') AS users`)).rows,
			).toEqual([{ users: null }]);
			expect(await installed(pool)).toEqual([
				{ name: 'hstore', schema: 'tenant' },
			]);
		};

		const verified = cli(
			'verify',
			'--db',
			url,
			'--schema-name',
			'app',
			'--json',
		);
		expect(verified.status, verified.output).toBe(1);
		expect(
			verified
				.json()
				.issues.filter(
					(issue: { type: string }) =>
						issue.type === 'extension_schema_mismatch',
				),
		).toEqual([
			{
				severity: 'error',
				type: 'extension_schema_mismatch',
				table: '',
				message: RENDERED_MISMATCH,
			},
		]);

		const applied = cli(
			'apply',
			'--schema-file',
			withTable,
			'--db',
			url,
			'--schema',
			'app',
			'--yes',
			'--format',
			'json',
		);
		expect(applied.status, applied.output).not.toBe(0);
		expect(applied.json()).toMatchObject({ outcome: 'apply-failed' });
		expect(JSON.stringify(applied.json())).toContain(
			JSON.stringify(RENDERED_MISMATCH).slice(1, -1),
		);
		await unchanged();

		const users = schema(
			{ users: { id: { type: 'integer', primaryKey: true } } },
			undefined,
			undefined,
			{ extensions: [{ name: 'hstore', schema: 'Shared-Ext' }] },
		);
		await expect(
			migratePg(
				pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						model: users.model,
						schema: 'app',
					}),
				},
				{ initialize: 'pristine' },
			),
		).rejects.toMatchObject({
			message: expect.stringContaining(`converge refuses ${RENDERED_MISMATCH}`),
		});
		await unchanged();

		const planned = cli(
			'plan',
			alone,
			'--db',
			url,
			'--schema',
			'app',
			'--dry-run',
			'--format',
			'json',
		);
		expect(planned.status, planned.output).toBe(1);
		expect(planned.json()).toMatchObject({
			compareKind: 'unsupported',
			proveKind: 'blocked',
		});
		await unchanged();

		await pool.query(
			'CREATE SCHEMA "ten\nant"; ALTER EXTENSION hstore SET SCHEMA "ten\nant"',
		);
		const terminal = cli('verify', '--db', url, '--schema-name', 'app');
		expect(terminal.status, terminal.output).toBe(1);
		expect(terminal.output).toContain(
			'it is installed in schema "ten\\nant", not "Shared-Ext"',
		);
		expect(terminal.output).not.toContain('"ten\nant"');
	});

	it('saves plans that name their own schema, and the next comparison reports the loser', async () => {
		const { pool, url, write, cli } = await project(
			'CREATE SCHEMA app; CREATE SCHEMA managed; CREATE SCHEMA tenant',
		);
		await migratePg(
			pool,
			{ physical: declare([]) },
			{ initialize: 'pristine' },
		);
		const save = async (target: string) => {
			const file = await write(
				`${target}.ts`,
				`[{ name: 'hstore', schema: '${target}' }, { name: 'citext', schema: '${target}' }]`,
			);
			const saved = cli(
				'apply',
				'--schema-file',
				file,
				'--db',
				url,
				'--schema',
				'app',
				'--format',
				'json',
			).json() as { runId: string; planDigest: string };
			const { rows } = await pool.query(
				`SELECT statement ->> 'sql' AS sql
				 FROM dbsp_meta.dbsp_transition_run_plan p,
				      jsonb_array_elements(p.plan -> 'steps') WITH ORDINALITY AS step(value, position),
				      jsonb_array_elements(step.value -> 'statementBundle' -> 'statements') AS statement
				 WHERE p.run_id = $1 ORDER BY step.position`,
				[saved.runId],
			);
			expect(rows.map((row) => row.sql)).toEqual([
				`CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "${target}";`,
				`CREATE EXTENSION IF NOT EXISTS "citext" WITH SCHEMA "${target}";`,
			]);
			return saved;
		};
		const plans = [await save('managed'), await save('tenant')];
		expect(await installed(pool)).toEqual([]);
		const replay = ({ runId, planDigest }: (typeof plans)[number]) =>
			cli(
				'apply',
				runId,
				'--plan-digest',
				planDigest,
				'--db',
				url,
				'--format',
				'json',
			);
		const first = replay(plans[0]!);
		expect(first.status, first.output).toBe(0);
		expect(first.json()).toMatchObject({ outcome: 'completed' });
		// The second plan creates the same extensions elsewhere: the first created them.
		const second = replay(plans[1]!);
		expect(second.status, second.output).toBe(56);
		expect(second.json()).toMatchObject({
			outcome: 'execution-failed',
			result: {
				outcome: 'execution-failed',
				detail: expect.stringContaining(
					"refuses occupied live address hstore: another declaration created it; this stored plan's declaration differs.",
				),
			},
		});
		expect(await installed(pool)).toEqual([
			{ name: 'citext', schema: 'managed' },
			{ name: 'hstore', schema: 'managed' },
		]);
		const next = await comparePgDatabaseSchema(
			createPgAdapter(pool),
			declare([{ name: 'hstore', schema: 'tenant' }], 'tenant'),
		);
		expect(next.changes.map(({ kind, meta }) => ({ kind, meta }))).toEqual([
			{
				kind: 'extension_schema_mismatch',
				meta: {
					extension: 'hstore',
					schema: 'tenant',
					installedSchema: 'managed',
				},
			},
		]);
	});
});
