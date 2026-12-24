import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPgReinitializePreflight } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createSchema, dropSchema, getTestPool } from './testkit/index.js';

const schemas: string[] = [];
const directories: string[] = [];
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

function testSchema(): string {
	return `cli_usage_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function quoteIdent(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function execute(directory: string, args: readonly string[]) {
	const cliPath = fileURLToPath(
		new URL('../../packages/cli/src/index.ts', import.meta.url),
	);
	return spawnSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
		cwd: directory,
		encoding: 'utf8',
		env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: undefined },
	});
}

afterEach(async () => {
	const pool = await getTestPool();
	for (const schema of schemas.splice(0)) await dropSchema(schema);
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
	await pool.query('RESET search_path');
});

describe('OBL-CLI5 executable CLI usage guide', { concurrent: false }, () => {
	it('keeps the existing CLI target when the session defaults to a different schema', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const database = testSchema();
		const administrator = await getTestPool();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		await administrator.query(
			`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0`,
		);
		const url = new URL(databaseUrl);
		url.pathname = `/${database}`;
		const fixture = new Pool({ connectionString: url.toString() });
		try {
			await fixture.query(`
				CREATE SCHEMA tenant;
				CREATE TABLE public.items (id integer PRIMARY KEY);
				CREATE TABLE tenant.other (id integer PRIMARY KEY);
			`);
			const file = join(directory, 'dbsp.schema.ts');
			await writeFile(
				file,
				"import { schema } from '@dbsp/core';\nexport default schema({ items: { id: { type: 'integer', primaryKey: true } } });\n",
			);
			url.searchParams.set('options', '-c search_path=tenant,public');
			const command = ['verify', '--db', url.toString(), '--json'];
			const ordinary = execute(directory, command);
			expect(ordinary.status, ordinary.stderr).toBe(0);
			expect(JSON.parse(ordinary.stdout)).toMatchObject({
				valid: true,
				dbTables: ['items'],
			});
			const tenantCommand = new URL(url);
			tenantCommand.searchParams.set('options', '-c search_path=public,tenant');
			const tenant = execute(directory, [
				'verify',
				'--db',
				tenantCommand.toString(),
				'--json',
				'--schema-name',
				'tenant',
			]);
			expect(tenant.status, tenant.stderr).toBe(1);
			expect(JSON.parse(tenant.stdout)).toMatchObject({
				valid: false,
				dbTables: ['other'],
			});

			await fixture.query('DROP TABLE public.items');
			await writeFile(
				file,
				"import { schema } from '@dbsp/core';\nexport default schema({});\n",
			);
			const plan = execute(directory, [
				'plan',
				'./dbsp.schema.ts',
				'--db',
				url.toString(),
				'--dry-run',
				'--format',
				'json',
			]);
			expect(plan.status, plan.stderr).toBe(0);
			expect(JSON.parse(plan.stdout)).toMatchObject({
				compareKind: 'no-drift',
				proveKind: 'no-drift',
				persisted: false,
			});
		} finally {
			await fixture.end();
			await administrator.query(`DROP DATABASE ${quoteIdent(database)}`);
		}
	});

	it('uses the named schema, or public, whatever the search_path', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const database = testSchema();
		const administrator = await getTestPool();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		await administrator.query(
			`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0`,
		);
		const url = new URL(databaseUrl);
		url.pathname = `/${database}`;
		const fixture = new Pool({ connectionString: url.toString() });
		// PostgreSQL finds the tables of tenant_a first: no command may use them.
		url.searchParams.set('options', '-c search_path=tenant_a,public');
		const db = ['--db', url.toString()];
		const run = (...args: string[]) => {
			const { status, stdout, stderr } = execute(directory, args);
			return { status, stdout, output: `${stdout}\n${stderr}` };
		};
		const relations = async (schema: string) =>
			(
				await fixture.query<{ name: string }>(
					`SELECT c.relname AS name FROM pg_class c
					 WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'i')
					   AND c.relname NOT LIKE 'dbsp\\_ledger\\_%'
					 ORDER BY c.relname COLLATE "C"`,
					[schema],
				)
			).rows.map((row) => row.name);
		try {
			await fixture.query(`
				CREATE SCHEMA tenant_a;
				CREATE SCHEMA tenant_b;
				CREATE TABLE tenant_a.departments (id integer PRIMARY KEY);
				CREATE TABLE tenant_a.employees (id integer PRIMARY KEY, note text);
			`);
			await writeFile(
				join(directory, 'dbsp.schema.ts'),
				`import { ref, schema } from '@dbsp/core';
export default schema({
	departments: { id: { type: 'integer', primaryKey: true } },
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'string', index: true },
		department_id: ref('departments'),
	},
});
`,
			);

			for (const [target, option] of [
				['public', []],
				['tenant_b', ['tenant_b']],
			] as const) {
				const named = option.flatMap((name) => ['--schema', name]);
				const schemaName = option.flatMap((name) => ['--schema-name', name]);

				const generated = run('generate', 'ddl', ...schemaName);
				expect(generated.status, generated.output).toBe(0);
				expect(generated.stdout.trimEnd()).toBe(
					`CREATE TABLE "${target}"."departments" (
  "id" INTEGER NOT NULL,
  CONSTRAINT "pk_departments" PRIMARY KEY ("id")
);

CREATE TABLE "${target}"."employees" (
  "id" INTEGER NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "department_id" INTEGER NOT NULL,
  CONSTRAINT "pk_employees" PRIMARY KEY ("id")
);

ALTER TABLE "${target}"."employees" ADD CONSTRAINT "fk_employees_department_id" FOREIGN KEY ("department_id") REFERENCES "${target}"."departments" ("id");

CREATE INDEX "idx_employees_name" ON "${target}"."employees" ("name");

CREATE INDEX "idx_employees_department_id" ON "${target}"."employees" ("department_id");`,
				);

				await runPgReinitializePreflight({
					pool: fixture,
					schemas: [target],
					declarations: {
						version: 1,
						digest: `cli-schema-${target}`,
						declarations: [],
					},
					writeAdoptionFile: async () => {},
				});
				// Nothing is there yet, although the other schemas have the tables.
				const missing = run('verify', ...db, '--json', ...schemaName);
				expect(missing.status, missing.output).toBe(1);
				expect(JSON.parse(missing.stdout)).toMatchObject({
					valid: false,
					dbTables: [],
				});

				const migrate = [
					'migrate',
					'./dbsp.schema.ts',
					...db,
					'--format',
					'json',
				];
				const applied = run(...migrate, ...named);
				expect(applied.status, applied.output).toBe(0);
				expect(JSON.parse(applied.stdout)).toMatchObject({
					outcome: 'applied',
					schema: target,
				});
				expect(await relations(target)).toEqual([
					'departments',
					'employees',
					'idx_employees_department_id',
					'idx_employees_name',
					'pk_departments',
					'pk_employees',
				]);
				expect(
					(
						await fixture.query(
							`SELECT c.relnamespace::regnamespace::text AS schema, c.relname AS name
							 FROM pg_constraint k JOIN pg_class c ON c.oid = k.confrelid
							 WHERE k.contype = 'f' AND k.conrelid = $1::regclass`,
							[`${target}.employees`],
						)
					).rows,
				).toEqual([{ schema: target, name: 'departments' }]);
				const again = run(...migrate, ...named);
				expect(again.status, again.output).toBe(0);
				expect(JSON.parse(again.stdout)).toMatchObject({ outcome: 'no-drift' });

				const verified = run('verify', ...db, '--json', ...schemaName);
				expect(verified.status, verified.output).toBe(0);
				expect(JSON.parse(verified.stdout)).toMatchObject({
					valid: true,
					dbTables: ['departments', 'employees'],
				});

				const inspected = run(
					'inspect',
					'table:employees',
					...db,
					...named,
					'--format',
					'json',
				);
				expect(inspected.status, inspected.output).toBe(0);
				const { rows } = await fixture.query<{ oid: string }>(
					'SELECT $1::regclass::oid::text AS oid',
					[`${target}.employees`],
				);
				expect(JSON.parse(inspected.stdout)).toMatchObject({
					address: { schema: target, kind: 'table', name: 'employees' },
					ledger: { scope: 'schema', schema: target },
					projection: { ledger: { scope: 'schema', schema: target } },
					live: {
						kind: 'present',
						catalogueIdentity: { value: { oid: rows[0]?.oid } },
					},
				});
			}

			// Each release ends the management of its own table only.
			const release = ['release', 'table:employees', ...db, '--format', 'json'];
			for (const [option, outcome] of [
				[['--schema', 'tenant_b'], 'released'],
				[['--schema', 'tenant_b'], 'release-refused'],
				[[], 'released'],
				[[], 'release-refused'],
			] as const) {
				const released = run(...release, ...option);
				expect(JSON.parse(released.stdout), released.output).toMatchObject({
					outcome,
				});
			}

			expect(await relations('tenant_a')).toEqual([
				'departments',
				'departments_pkey',
				'employees',
				'employees_pkey',
			]);
			expect(
				(
					await fixture.query(
						"SELECT to_regclass('tenant_a.dbsp_ledger_event') AS ledger",
					)
				).rows,
			).toEqual([{ ledger: null }]);
		} finally {
			await fixture.end();
			await administrator.query(`DROP DATABASE ${quoteIdent(database)}`);
		}
	}, 240_000);

	it('executes every managed-workflow example as written', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const schema = testSchema();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		const pool = await getTestPool();
		schemas.push(schema);
		directories.push(directory);
		await createSchema(schema);
		await pool.query(
			`CREATE TYPE ${quoteIdent(schema)}.${quoteIdent('status')} AS ENUM ('active')`,
		);
		await runPgReinitializePreflight({
			pool,
			schemas: [schema],
			declarations: {
				version: 1,
				digest: `docs-${schema}`,
				declarations: [],
			},
			writeAdoptionFile: async () => {},
		});
		await writeFile(
			join(directory, 'schema.ts'),
			`import { ModelIRImpl, schema } from '@dbsp/core';\nconst base = schema({});\nexport default { ...base, model: new ModelIRImpl(new Map(), new Map(), new Map([['status', { name: 'status', schema: '${schema}', values: ['active', 'pending'] }]])) };\n`,
			'utf8',
		);

		// The shell expands the guide variables; pass their concrete values to the
		// executable rather than relying on a shell parser in the E2E suite.
		const planned = execute(directory, [
			'plan',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
		]);
		expect(planned.status, `${planned.stdout}\n${planned.stderr}`).toBe(0);
		const runId = /Run id: ([^\n]+)/.exec(planned.stdout)?.[1];
		const planDigest = /Plan digest: ([^\n]+)/.exec(planned.stdout)?.[1];
		if (!runId || !planDigest)
			throw new Error(
				`guide plan did not print a run id and digest: ${planned.stdout}`,
			);
		const applied = execute(directory, [
			'apply',
			runId,
			'--db',
			databaseUrl,
			'--plan-digest',
			planDigest,
			'--accept',
			'operation-pack-semantics',
			'--accept',
			'external-ddl-exclusion',
		]);
		expect(applied.status, `${applied.stdout}\n${applied.stderr}`).toBe(0);
		expect(applied.stdout).toContain('completed');
		const inspected = execute(directory, [
			'inspect',
			'table:users',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--format',
			'json',
		]);
		expect(inspected.status, `${inspected.stdout}\n${inspected.stderr}`).toBe(
			0,
		);
		expect(JSON.parse(inspected.stdout)).toMatchObject({
			address: { schema, kind: 'table', name: 'users' },
		});
	});
});
