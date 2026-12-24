import { writeFile } from 'node:fs/promises';
import type { ModelIR } from '@dbsp/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runPlan } from '../../packages/cli/src/commands/plan.js';
import { CliFixtures, executeCli } from './testkit/cli.js';
import { createSchema, dropSchema, getTestPool } from './testkit/index.js';

const schemaName = 'plan_command_enum_add_value';
const cliFixtures = new CliFixtures('plan_implicit_extension');

function quoteIdent(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function enumModel(values: readonly string[]): ModelIR {
	return {
		tables: new Map(),
		relations: new Map(),
		extensions: [{ name: 'plpgsql', schema: 'public' }],
		enums: new Map([
			['moodType', { name: 'moodType', schema: schemaName, values }],
		]),
		getTable: () => undefined,
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

describe('dbsp plan: enum-add-value', () => {
	let plannedRunId: string | undefined;

	beforeAll(async () => createSchema(schemaName));

	afterEach(async () => {
		await cliFixtures.cleanup();
		const pool = await getTestPool();
		if (plannedRunId) {
			await pool.query(
				'DELETE FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1',
				[plannedRunId],
			);
			await pool.query(
				'DELETE FROM dbsp_meta.dbsp_transition_run WHERE run_id = $1',
				[plannedRunId],
			);
			plannedRunId = undefined;
		}
		await pool.query(
			`DROP TYPE IF EXISTS ${quoteIdent(schemaName)}.${quoteIdent('moodType')} CASCADE`,
		);
	});

	afterAll(async () => dropSchema(schemaName));

	it('plans a physical mixed-case enum under snake_case without changing it', async () => {
		const planningPool = await getTestPool();
		await planningPool.query(
			`CREATE TYPE ${quoteIdent(schemaName)}.${quoteIdent('moodType')} AS ENUM ('happy', 'sad')`,
		);
		const result = await runPlan(
			{
				db: 'postgres://testcontainer/not-used',
				schemaFile: 'unused-by-e2e-fixture.ts',
				schema: schemaName,
			},
			{
				createDbConnection: async () => ({
					pool: planningPool,
					release: () => Promise.resolve(),
				}),
				loadSchema: async () => ({
					model: enumModel(['happy', 'sad', 'calm']),
					definition: {},
					tableNames: [],
					dbCasing: 'snake_case',
				}),
			},
		);
		plannedRunId = result.runId ?? undefined;

		expect(result.proveKind).toBe('proven');
		expect(result.persisted).toBe(true);
		expect(result.runId).toBeTruthy();
		expect(result.plan?.declarations?.declarations).toContainEqual(
			expect.objectContaining({
				address: expect.objectContaining({ kind: 'enum', name: 'moodType' }),
			}),
		);
		expect(
			result.plan?.declarations?.declarations.filter(
				({ address }) => address.kind === 'extension',
			),
		).toEqual([]);
		const runId = result.runId!;
		const verificationPool = await getTestPool();
		const runs = await verificationPool.query(
			'SELECT run_id FROM dbsp_meta.dbsp_transition_run WHERE run_id = $1',
			[runId],
		);
		const plans = await verificationPool.query(
			'SELECT run_id FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1',
			[runId],
		);
		expect(runs.rows).toHaveLength(1);
		expect(plans.rows).toHaveLength(1);

		const labels = await verificationPool.query(
			'SELECT e.enumlabel AS label FROM pg_catalog.pg_type t ' +
				'JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace ' +
				'JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid ' +
				'WHERE n.nspname = $1 AND t.typname = $2 ORDER BY e.enumsortorder',
			[schemaName, 'moodType'],
		);
		expect(labels.rows.map((row) => row.label)).toEqual(['happy', 'sad']);
	});

	it('keeps ordinary extensions in CLI comparison and in the proven declarations', async () => {
		const fixture = await cliFixtures.prepared('');
		const target = quoteIdent(fixture.schema);
		await fixture.pool.query(
			`CREATE TYPE ${target}.mood AS ENUM ('happy', 'sad')`,
		);
		await fixture.pool.query(
			`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA ${target}`,
		);
		// Another test of the shared database can have installed it elsewhere.
		const installed = await fixture.pool.query<{ schema: string }>(
			"SELECT extnamespace::regnamespace::text AS schema FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm'",
		);
		const extensionSchema = installed.rows[0]?.schema;
		const planWithExtensions = async (extensions: string[]) => {
			await writeFile(
				fixture.schemaFile,
				`
				import { schema } from '@dbsp/core';
				const desired = schema({}, undefined, undefined, { extensions: ${JSON.stringify(extensions.map((name) => ({ name, schema: extensionSchema })))} });
				const enums = new Map([['mood', {
					name: 'mood', schema: ${JSON.stringify(fixture.schema)}, values: ['happy', 'sad', 'calm'],
				}]]);
				export default { ...desired, model: Object.assign(Object.create(desired.model), { enums }) };
			`,
			);
			const cli = executeCli(fixture.directory, [
				'plan',
				fixture.schemaFile,
				'--db',
				fixture.databaseUrl,
				'--schema',
				fixture.schema,
				'--dry-run',
				'--format',
				'json',
			]);
			return { status: cli.status, document: JSON.parse(cli.stdout) };
		};
		const missing = await planWithExtensions([
			'plpgsql',
			'pg_trgm',
			'dbsp_missing_extension',
		]);
		expect(missing.status).toBe(1);
		expect(missing.document).toMatchObject({
			compareKind: 'unsupported',
			proveKind: 'blocked',
		});
		const proved = await planWithExtensions(['plpgsql', 'pg_trgm']);
		expect(proved.status).toBe(0);
		expect(proved.document).toMatchObject({ proveKind: 'proven' });
		const declarations: NonNullable<
			Awaited<ReturnType<typeof runPlan>>['plan']
		>['declarations'] = proved.document.plan.declarations;
		expect(
			declarations?.declarations
				.filter(({ address }) => address.kind === 'extension')
				.map(({ address }) => address.name),
		).toEqual(['pg_trgm']);
		await fixture.pool.query(`ALTER TYPE ${target}.mood ADD VALUE 'calm'`);
		const second = await planWithExtensions(['plpgsql', 'pg_trgm']);
		expect(second.status).toBe(0);
		expect(second.document).toMatchObject({
			proveKind: 'no-drift',
			runId: null,
		});
		expect(second.document).not.toHaveProperty('plan');
		const catalogue = await fixture.pool.query(
			"SELECT extname FROM pg_catalog.pg_extension WHERE extname IN ('plpgsql', 'pg_trgm') ORDER BY extname",
		);
		expect(catalogue.rows).toEqual([
			{ extname: 'pg_trgm' },
			{ extname: 'plpgsql' },
		]);
	});
});
