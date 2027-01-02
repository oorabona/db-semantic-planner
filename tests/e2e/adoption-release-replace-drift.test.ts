/** Unit 13: declared adoption, release, reviewed replacement, and schema-move drift. */

import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import {
	createPgAdapter,
	DBSP_LEDGER_MARKER_TABLE,
	PG_LEDGER_SHAPE_VERSION,
	type PgOutcomeCheckpoint,
	readPgCatalogueIdentity,
	readPgLedgerAddressChain,
	runPgReinitializePreflight,
} from '@dbsp/adapter-pgsql';
import {
	appendPgLedgerResolution,
	comparePgDatabaseSchema,
	executeGeneratorPlan,
	lockPgJournalRun,
	migratePgInternal,
} from '@dbsp/adapter-pgsql/internal';
import { ref, schema } from '@dbsp/core';
import { mintDurablyLoadedRun, projectLedgerChain } from '@dbsp/core/internal';
import type { LedgerAddress, LedgerPayload } from '@dbsp/types';
import { REFUSAL_VOCABULARY } from '@dbsp/types/internal';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
	formatApplyHuman,
	runApply,
	runNoArgumentApply,
} from '../../packages/cli/src/commands/apply.js';
import {
	type GeneratorDurablePlan,
	runGeneratorPlan,
} from '../../packages/cli/src/commands/generator-plan.js';
import { runInspect } from '../../packages/cli/src/commands/inspect.js';
import type { PlanResult } from '../../packages/cli/src/commands/plan.js';
import { runRelease } from '../../packages/cli/src/commands/release.js';
import { openFixtureOutcomeClaim } from './outcome-claim-fixture.js';
import { dropSchema, getTestPool } from './testkit/index.js';

/**
 * The reviewed run's checkpoint observer. `dbsp apply` passes none; a test sets
 * one to act between the claim's locks and its admission checks.
 */
let reviewedRunObserver:
	| ((point: PgOutcomeCheckpoint) => Promise<void>)
	| undefined;
vi.mock('@dbsp/adapter-pgsql/internal', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@dbsp/adapter-pgsql/internal')>();
	return {
		...actual,
		executeGeneratorPlan: (
			input: Parameters<typeof actual.executeGeneratorPlan>[0],
		) =>
			actual.executeGeneratorPlan(
				reviewedRunObserver === undefined || input.observer !== undefined
					? input
					: { ...input, observer: reviewedRunObserver },
			),
	};
});

const schemas: string[] = [];
const schemaFiles: string[] = [];
const generatorSchemaFiles = new WeakMap<object, string>();

function quote(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function unique(subject: string): string {
	return `${subject}_${randomUUID().replaceAll('-', '')}`;
}

/** Runs `action` and counts the index inventories it reads, one per whole-schema read. */
async function countCatalogReads<T>(
	action: () => Promise<T>,
): Promise<{ readonly result: T; readonly reads: number }> {
	const original = pg.Client.prototype.query;
	let reads = 0;
	const query = vi
		.spyOn(pg.Client.prototype, 'query')
		.mockImplementation(function (this: pg.Client, ...args: unknown[]) {
			const text =
				typeof args[0] === 'string'
					? args[0]
					: (args[0] as { text?: string } | undefined)?.text;
			if (text?.includes('partition_lookup_columns') === true) reads += 1;
			return Reflect.apply(original, this, args);
		} as typeof original);
	try {
		return { result: await action(), reads };
	} finally {
		query.mockRestore();
	}
}

async function database(): Promise<string> {
	const result = await (await getTestPool()).query(
		'SELECT current_database() AS database',
	);
	return String(result.rows[0]?.database);
}

function address(
	schema: string,
	databaseId: string,
	name: string,
): LedgerAddress {
	return {
		scope: 'schema',
		engine: 'postgresql',
		database: databaseId,
		schema,
		kind: 'table',
		name,
	};
}

async function ledgerIsManaged(
	schema: string,
	databaseId: string,
	name: string,
): Promise<boolean> {
	const chain = await readPgLedgerAddressChain(
		await getTestPool(),
		{ scope: 'schema', schema },
		address(schema, databaseId, name),
	);
	const state = projectLedgerChain(chain);
	return (
		state.kind === 'projected-ledger-chain' && state.stableState === 'managed'
	);
}

function declaration(name: string): LedgerPayload {
	return {
		value: {
			kind: 'table',
			name,
			shape: {
				name,
				columns: [{ name: 'id', type: 'integer', nullable: true }],
			},
		},
		digest: `declared:${name}`,
	};
}

async function fixture(...requested: string[]) {
	const pool = await getTestPool();
	// dbsp_meta is container-scoped. Each sequential scenario starts with no journal.
	await pool.query('DROP SCHEMA IF EXISTS dbsp_meta CASCADE');
	const names = requested.length === 0 ? [unique('unit13')] : requested;
	for (const schema of names) {
		await pool.query(`CREATE SCHEMA ${quote(schema)}`);
		schemas.push(schema);
	}
	const preflight = await runPgReinitializePreflight({
		pool,
		schemas: names,
		declarations: { version: 1, digest: unique('unit13'), declarations: [] },
		writeAdoptionFile: async () => {},
	});
	if (preflight.scopes.some((scope) => scope.outcome === 'failed'))
		throw new Error('fixture could not initialize a current ledger lineage');
	return { pool, database: await database(), schemas: names };
}

/** Setup adopts through an admitted fixture claim; lifecycle assertions use apply below. */
async function adopt(value: LedgerAddress): Promise<void> {
	const pool = await getTestPool();
	const claimId = unique('fixture-adopt');
	const live = await readPgCatalogueIdentity(pool, value);
	if (!live?.catalogueIdentity) throw new Error(`cannot adopt ${value.name}`);
	const reservation = {
		address: value,
		claimKind: 'adopt-intent' as const,
		executionId: claimId,
		rootClaimId: claimId,
		homeLedger: { scope: 'schema' as const, schema: value.schema! },
	};
	const opened = await openFixtureOutcomeClaim(pool, {
		claimId,
		address: value,
		claimKind: 'adopt-intent',
		statements: ['SELECT 1'],
		reservations: [reservation],
	});
	if (opened.kind !== 'admitted-outcome-claim') throw new Error(opened.reason);
	await appendPgLedgerResolution(
		pool,
		{ scope: 'schema', schema: value.schema! },
		{
			eventId: `${claimId}:adopted`,
			address: value,
			eventKind: 'adopt',
			predecessor: claimId,
			catalogueIdentity: live.catalogueIdentity,
			observed: declaration(value.name),
		},
		claimId,
		[reservation],
	);
}

async function schemaFile(
	table: string,
	state: 'adopt' | 'replace',
): Promise<string> {
	const path = `${process.cwd()}/.unit13-${unique(table)}.mjs`;
	await writeFile(
		path,
		`import { schema } from '@dbsp/core';\nexport default schema({ ${table}: { id: 'integer' } }, { ${table}: { ${state}: true } });\n`,
	);
	schemaFiles.push(path);
	return path;
}

async function adoptionDefaultSchemaFile(input: {
	readonly table: string;
	readonly column: string;
	readonly dbCasing?: 'snake_case';
}): Promise<string> {
	const path = `${process.cwd()}/.unit13-${unique(input.table)}.mjs`;
	await writeFile(
		path,
		[
			"import { schema } from '@dbsp/core';",
			`export default schema({ ${input.table}: { ${input.column}: { type: 'text', default: { sql: "'active'" } } } }, { ${input.table}: { adopt: true } });`,
			...(input.dbCasing === undefined
				? []
				: [`export const dbCasing = '${input.dbCasing}';`]),
			'',
		].join('\n'),
		'utf8',
	);
	schemaFiles.push(path);
	return path;
}

async function adoptionForeignKeySchemaFile(input: {
	readonly childHasForeignKey: boolean;
	readonly name?: string;
}): Promise<string> {
	const path = `${process.cwd()}/.unit13-${unique('adoption-foreign-key')}.mjs`;
	await writeFile(
		path,
		[
			"import { ref, schema } from '@dbsp/core';",
			'export default schema(',
			'  {',
			"    customers: { id: { type: 'integer', primaryKey: true } },",
			`    orders: { id: { type: 'integer', primaryKey: true }, customer_id: ${input.childHasForeignKey ? `ref('customers', ${JSON.stringify({ nullable: true, name: input.name })})` : "{ type: 'integer', nullable: true }"} },`,
			'  },',
			'  { customers: { adopt: true }, orders: { adopt: true } },',
			');',
			'',
		].join('\n'),
		'utf8',
	);
	schemaFiles.push(path);
	return path;
}

async function adoptionFkTargetSchemaFile(): Promise<string> {
	const path = `${process.cwd()}/.unit13-${unique('adoption-fk-target')}.mjs`;
	await writeFile(
		path,
		[
			"import { ref, schema } from '@dbsp/core';",
			'export default schema(',
			'  {',
			"    projects: { id: { type: 'integer', primaryKey: true } },",
			"    project_state: { project_id: ref('projects', { primaryKey: true }) },",
			'  },',
			'  { projects: { adopt: true }, project_state: { adopt: true } },',
			');',
			'',
		].join('\n'),
		'utf8',
	);
	schemaFiles.push(path);
	return path;
}

async function bootstrapSchemaFile(): Promise<string> {
	const path = `${process.cwd()}/.unit13-${unique('initial-bootstrap')}.mjs`;
	await writeFile(
		path,
		[
			"import { schema } from '@dbsp/core';",
			'export default schema(',
			'  {',
			"    authors: { id: { type: 'integer', primaryKey: true }, email: { type: 'text', unique: true } },",
			"    posts: { id: { type: 'integer', primaryKey: true }, authorId: 'integer', title: 'text' },",
			'  },',
			');',
			'',
		].join('\n'),
		'utf8',
	);
	schemaFiles.push(path);
	return path;
}

async function planFor(input: {
	readonly schema: string;
	readonly table: string;
	readonly state: 'adopt' | 'replace';
}) {
	const file = await schemaFile(input.table, input.state);
	const plan = await runGeneratorPlan({
		db: process.env.DATABASE_URL!,
		schema: input.schema,
		schemaFile: file,
	});
	generatorSchemaFiles.set(plan, file);
	return plan;
}

function generatorPlan(plan: PlanResult): {
	readonly plan: GeneratorDurablePlan;
	readonly planDigest: string;
	readonly runId: string;
	readonly schemaFile: string;
} {
	if (!plan.plan || !plan.planDigest || !plan.runId)
		throw new Error('generator plan was not persisted');
	const file = generatorSchemaFiles.get(plan);
	if (!file) throw new Error('generator plan has no persisted schema fixture');
	return {
		plan: plan.plan as GeneratorDurablePlan,
		planDigest: plan.planDigest,
		runId: plan.runId,
		schemaFile: file,
	};
}

/** Execute only the reviewed, persisted generator run through the public apply path. */
async function applyReviewedGenerator(
	reviewed: ReturnType<typeof generatorPlan>,
	input: {
		readonly accepts?: readonly string[];
		readonly replaces?: readonly string[];
	} = {},
) {
	const applied = await runApply(
		reviewed.runId,
		{
			db: process.env.DATABASE_URL!,
			planDigest: reviewed.planDigest,
			...(input.accepts === undefined ? {} : { accept: input.accepts }),
			...(input.replaces === undefined ? {} : { replace: input.replaces }),
		},
		await getTestPool(),
	);
	if (!('result' in applied))
		throw new Error(
			`apply did not execute reviewed generator run: ${applied.outcome}`,
		);
	return applied.result;
}

/**
 * Generator removals are only executable by no-argument apply's just-persisted
 * review flow.  The callback receives the actual digest before it supplies the
 * explicit acceptance; the fixture never supplies the private removal bridge.
 */
async function applyReviewedReplacement(
	reviewed: ReturnType<typeof generatorPlan>,
	schema: string,
	input: {
		readonly accepts?: boolean;
		readonly replaces?: readonly string[];
	} = {},
) {
	const pool = await getTestPool();
	const applied = await runNoArgumentApply(
		{
			db: process.env.DATABASE_URL!,
			schemaFile: reviewed.schemaFile,
			schema,
			yes: true,
			...(input.replaces === undefined ? {} : { replace: input.replaces }),
		},
		async () => true,
		(runId, options) =>
			runApply(
				runId,
				{
					...options,
					...(input.accepts
						? {
								accept: [
									...(options.accept ?? []),
									`destructive-plan-accepted:${options.planDigest}`,
								],
							}
						: {}),
				},
				pool,
			),
	);
	if (!('result' in applied))
		throw new Error(
			`no-argument apply did not execute replacement: ${applied.outcome}`,
		);
	return applied.result &&
		typeof applied.result === 'object' &&
		'result' in applied.result
		? applied.result.result
		: applied.result;
}

async function leaveOpenClaim(
	value: LedgerAddress,
	blocked = false,
): Promise<void> {
	const pool = await getTestPool();
	const claimId = unique(blocked ? 'blocked' : 'pending');
	const reservation = {
		address: value,
		claimKind: 'intent' as const,
		executionId: claimId,
		rootClaimId: claimId,
		homeLedger: { scope: 'schema' as const, schema: value.schema! },
	};
	const opened = await openFixtureOutcomeClaim(pool, {
		claimId,
		address: value,
		claimKind: 'intent',
		statements: ['SELECT 1'],
		reservations: [reservation],
	});
	if (opened.kind !== 'admitted-outcome-claim') throw new Error(opened.reason);
	if (!blocked) return;
	await appendPgLedgerResolution(
		pool,
		{ scope: 'schema', schema: value.schema! },
		{
			eventId: `${claimId}:indeterminate`,
			address: value,
			eventKind: 'indeterminate',
			predecessor: claimId,
		},
		claimId,
		[reservation],
	);
}

afterEach(async () => {
	const pool = await getTestPool();
	await pool.query('DROP SCHEMA IF EXISTS dbsp_meta CASCADE');
	while (schemas.length) await dropSchema(schemas.pop()!);
	while (schemaFiles.length) await unlink(schemaFiles.pop()!).catch(() => {});
});
afterAll(async () => {
	while (schemas.length) await dropSchema(schemas.pop()!);
	while (schemaFiles.length) await unlink(schemaFiles.pop()!).catch(() => {});
});

describe('unit 13 adoption, release, replacement, and drift (SC-59…62)', {
	concurrent: false,
}, () => {
	it.each([
		[
			'older',
			async (schema: string) => {
				const pool = await getTestPool();
				await pool.query(
					`ALTER TABLE ${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)} DROP CONSTRAINT dbsp_ledger_marker_version_check`,
				);
				await pool.query(
					`UPDATE ${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)} SET version = $1`,
					[PG_LEDGER_SHAPE_VERSION - 1],
				);
			},
		],
		[
			'future',
			async (schema: string) => {
				const pool = await getTestPool();
				await pool.query(
					`UPDATE ${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)} SET version = $1`,
					[PG_LEDGER_SHAPE_VERSION + 1],
				);
			},
		],
		[
			'mixed',
			async (schema: string) => {
				const pool = await getTestPool();
				const marker = `${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)}`;
				await pool.query(
					`ALTER TABLE ${marker} DROP CONSTRAINT dbsp_ledger_marker_version_check`,
				);
				await pool.query(
					`ALTER TABLE ${marker} DROP CONSTRAINT dbsp_ledger_marker_pkey, DROP CONSTRAINT dbsp_ledger_marker_id_check`,
				);
				await pool.query(
					`INSERT INTO ${marker} (id, version) VALUES (false, $1)`,
					[PG_LEDGER_SHAPE_VERSION + 1],
				);
			},
		],
		[
			'unreadable',
			async (schema: string) => {
				const pool = await getTestPool();
				const marker = `${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)}`;
				await pool.query(
					`ALTER TABLE ${marker} DROP CONSTRAINT dbsp_ledger_marker_version_check`,
				);
				await pool.query(
					`ALTER TABLE ${marker} ALTER COLUMN version TYPE text USING 'not-a-version'`,
				);
			},
		],
	] as const)(
		'OBL-CLI10: release refuses a %s marker without touching the managed object',
		async (_kind, corruptMarker) => {
			const { pool, database: databaseId, schemas: names } = await fixture();
			const schema = names[0]!;
			const name = unique('release_marker');
			await pool.query(
				`CREATE TABLE ${quote(schema)}.${quote(name)} (id integer PRIMARY KEY)`,
			);
			await adopt(address(schema, databaseId, name));
			await corruptMarker(schema);
			await expect(
				runRelease(name, { db: process.env.DATABASE_URL!, schema }),
			).resolves.toMatchObject({
				outcome: 'release-refused',
				address: address(schema, databaseId, name),
				refusal: { code: 'ERR-06' },
			});
			await expect(
				pool.query('SELECT to_regclass($1) AS object', [`${schema}.${name}`]),
			).resolves.toMatchObject({ rows: [{ object: `${schema}.${name}` }] });
		},
	);

	it('OBL-LIFE2: apply refuses substituted and absent persisted adoption material', async () => {
		for (const [table, mutation] of [
			[
				'adoption_substituted',
				"jsonb_set(plan, '{steps,0,expectedDeclaration}', 'null'::jsonb)",
			],
			['adoption_absent', "plan #- '{steps,0,expectedDeclaration}'"],
		] as const) {
			const { pool, schemas: names } = await fixture();
			const schema = names[0]!;
			await pool.query(
				`CREATE TABLE ${quote(schema)}.${quote(table)} (id integer PRIMARY KEY)`,
			);
			const reviewed = generatorPlan(
				await planFor({ schema, table, state: 'adopt' }),
			);
			await pool.query(
				`UPDATE dbsp_meta.dbsp_transition_run_plan SET plan = ${mutation} WHERE run_id = $1`,
				[reviewed.runId],
			);
			await expect(
				runApply(
					reviewed.runId,
					{ db: process.env.DATABASE_URL!, planDigest: reviewed.planDigest },
					pool,
				),
			).resolves.toMatchObject({ outcome: 'plan-digest-mismatch' });
			await expect(
				pool.query('SELECT to_regclass($1) AS object', [`${schema}.${table}`]),
			).resolves.toMatchObject({ rows: [{ object: `${schema}.${table}` }] });
		}
	});

	it('SC-59: a DSL-declared matching table records declaration, shape and identity; it is idempotent and mismatches refuse', async () => {
		const { pool, database: databaseId, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(
			`CREATE TABLE ${quote(schema)}.accounts (id integer PRIMARY KEY)`,
		);
		const plan = await planFor({ schema, table: 'accounts', state: 'adopt' });
		const reviewed = generatorPlan(plan);
		expect(reviewed.plan.generator.changes).toContainEqual(
			expect.objectContaining({ kind: 'adopt_table', table: 'accounts' }),
		);
		await expect(applyReviewedGenerator(reviewed)).resolves.toEqual({
			outcome: 'completed',
		});
		const replay = generatorPlan(
			await planFor({ schema, table: 'accounts', state: 'adopt' }),
		);
		await expect(applyReviewedGenerator(replay)).resolves.toEqual({
			outcome: 'completed',
		});
		await expect(
			pool.query(
				`SELECT event_kind, declared, catalogue_identity FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'accounts' ORDER BY recorded_at`,
			),
		).resolves.toMatchObject({
			rows: expect.arrayContaining([
				expect.objectContaining({
					event_kind: 'adopt-intent',
					declared: expect.anything(),
				}),
				expect.objectContaining({
					event_kind: 'adopt',
					catalogue_identity: expect.anything(),
				}),
			]),
		});

		// Each persisted generator fixture declares one table. Remove the prior
		// adopted fixture so this mismatch run cannot also plan its retirement.
		await pool.query(`DROP TABLE ${quote(schema)}.accounts`);
		await pool.query(`CREATE TABLE ${quote(schema)}.shape_mismatch (id text)`);
		const shape = await planFor({
			schema,
			table: 'shape_mismatch',
			state: 'adopt',
		});
		const reviewedShape = generatorPlan(shape);
		expect(reviewedShape.plan.generator.changes).toContainEqual(
			expect.objectContaining({
				kind: 'adoption_refused',
				table: 'shape_mismatch',
			}),
		);
		await expect(applyReviewedGenerator(reviewedShape)).resolves.toEqual({
			outcome: 'adoption-refused',
			detail:
				'declared adoption for shape_mismatch refuses live shape mismatch',
			refusal: {
				address: expect.objectContaining({
					kind: 'table',
					name: 'shape_mismatch',
				}),
			},
		});
		await pool.query(`DROP TABLE ${quote(schema)}.shape_mismatch`);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.identity_mismatch (id integer PRIMARY KEY)`,
		);
		const identity = await planFor({
			schema,
			table: 'identity_mismatch',
			state: 'adopt',
		});
		const reviewedIdentity = generatorPlan(identity);
		await pool.query(
			`DROP TABLE ${quote(schema)}.identity_mismatch; CREATE TABLE ${quote(schema)}.identity_mismatch (id integer PRIMARY KEY)`,
		);
		await expect(applyReviewedGenerator(reviewedIdentity)).resolves.toEqual({
			outcome: 'adoption-refused',
			detail:
				'declared adoption for identity_mismatch refuses live identity mismatch',
			refusal: {
				address: expect.objectContaining({
					kind: 'table',
					name: 'identity_mismatch',
				}),
			},
		});
		await expect(
			pool.query(
				`SELECT count(*)::int AS count FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'identity_mismatch'`,
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
		void databaseId;
	});

	it('replays canonicalized and snake_case declared adoptions through public apply', async () => {
		const { pool, schemas: names } = await fixture(
			unique('canonical_default'),
			unique('snake_default'),
			unique('snake_physical_table'),
		);
		for (const scenario of [
			{
				schema: names[0]!,
				table: 'canonical_default',
				liveTable: 'canonical_default',
				declaredColumn: 'value',
				liveColumn: 'value',
			},
			{
				schema: names[1]!,
				table: 'snake_default',
				liveTable: 'snake_default',
				declaredColumn: 'camelValue',
				liveColumn: 'camel_value',
				dbCasing: 'snake_case' as const,
			},
			{
				schema: names[2]!,
				table: 'legacyOrders',
				liveTable: 'legacy_orders',
				declaredColumn: 'orderCode',
				liveColumn: 'order_code',
				dbCasing: 'snake_case' as const,
			},
		]) {
			await pool.query(
				`CREATE TABLE ${quote(scenario.schema)}.${quote(scenario.liveTable)} (${quote(scenario.liveColumn)} text NOT NULL DEFAULT 'active')`,
			);
			const schemaFile = await adoptionDefaultSchemaFile({
				table: scenario.table,
				column: scenario.declaredColumn,
				...(scenario.dbCasing === undefined
					? {}
					: { dbCasing: scenario.dbCasing }),
			});
			const planned = await runGeneratorPlan({
				db: process.env.DATABASE_URL!,
				schema: scenario.schema,
				schemaFile,
			});
			generatorSchemaFiles.set(planned, schemaFile);
			const reviewed = generatorPlan(planned);
			expect(reviewed.plan.generator.changes).toContainEqual(
				expect.objectContaining({
					kind: 'adopt_table',
					table: scenario.liveTable,
				}),
			);
			await expect(applyReviewedGenerator(reviewed)).resolves.toEqual({
				outcome: 'completed',
			});
			await expect(
				pool.query(
					`SELECT event_kind FROM ${quote(scenario.schema)}.dbsp_ledger_event WHERE address_name = $1 AND event_kind = 'adopt'`,
					[scenario.liveTable],
				),
			).resolves.toMatchObject({ rows: [{ event_kind: 'adopt' }] });
		}
	});

	it('adopts declared parent and child tables with their matching foreign key', async () => {
		const { pool, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(
			`CREATE TABLE ${quote(schema)}.customers (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.orders (id integer PRIMARY KEY, customer_id integer REFERENCES ${quote(schema)}.customers(id))`,
		);
		const schemaFile = await adoptionForeignKeySchemaFile({
			childHasForeignKey: true,
		});
		const planned = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile,
		});
		generatorSchemaFiles.set(planned, schemaFile);
		const reviewed = generatorPlan(planned);
		expect(reviewed.plan.generator.changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: 'adopt_table', table: 'customers' }),
				expect.objectContaining({ kind: 'adopt_table', table: 'orders' }),
			]),
		);
		const applied = await countCatalogReads(() =>
			runApply(
				reviewed.runId,
				{ db: process.env.DATABASE_URL!, planDigest: reviewed.planDigest },
				pool,
			),
		);
		expect(applied.result).toMatchObject({ outcome: 'completed' });
		// One before the first claim, then two for each table.
		expect(applied.reads).toBe(5);
	});

	it('adopts and replays foreign-key-target adoption through the reviewed apply run', async () => {
		const { pool, database: databaseId, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(
			`CREATE TABLE ${quote(schema)}.projects (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.project_state (project_id integer PRIMARY KEY REFERENCES ${quote(schema)}.projects(id))`,
		);
		const schemaFile = await adoptionFkTargetSchemaFile();
		const planned = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile,
		});
		generatorSchemaFiles.set(planned, schemaFile);
		const reviewed = generatorPlan(planned);
		expect(reviewed.plan.generator.changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: 'adopt_table', table: 'projects' }),
				expect.objectContaining({
					kind: 'adopt_table',
					table: 'project_state',
				}),
			]),
		);

		await expect(applyReviewedGenerator(reviewed)).resolves.toEqual({
			outcome: 'completed',
		});
		for (const name of ['projects', 'project_state']) {
			const events = await pool.query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = $1 AND event_kind = 'adopt'`,
				[name],
			);
			expect(events.rows).toEqual([{ event_kind: 'adopt' }]);
			await expect(ledgerIsManaged(schema, databaseId, name)).resolves.toBe(
				true,
			);
		}
		const replayPlanned = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile,
		});
		generatorSchemaFiles.set(replayPlanned, schemaFile);
		const replay = generatorPlan(replayPlanned);
		await expect(applyReviewedGenerator(replay)).resolves.toEqual({
			outcome: 'completed',
		});
	});

	it('refuses child adoption when its live foreign key is undeclared', async () => {
		const { pool, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(
			`CREATE TABLE ${quote(schema)}.customers (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.orders (id integer PRIMARY KEY, customer_id integer REFERENCES ${quote(schema)}.customers(id))`,
		);
		const schemaFile = await adoptionForeignKeySchemaFile({
			childHasForeignKey: false,
		});
		const planned = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile,
		});
		generatorSchemaFiles.set(planned, schemaFile);
		const reviewed = generatorPlan(planned);
		expect(reviewed.plan.generator.changes).toContainEqual(
			expect.objectContaining({ kind: 'adoption_refused', table: 'orders' }),
		);
	});

	it('refuses child adoption when a foreign key appears after review', async () => {
		const { pool, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(
			`CREATE TABLE ${quote(schema)}.customers (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.orders (id integer PRIMARY KEY, customer_id integer)`,
		);
		const schemaFile = await adoptionForeignKeySchemaFile({
			childHasForeignKey: false,
		});
		const planned = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile,
		});
		generatorSchemaFiles.set(planned, schemaFile);
		const reviewed = generatorPlan(planned);
		// customers comes first: refusing orders must leave it unadopted too.
		expect(
			reviewed.plan.steps.map(
				(step) => (step as { address?: { name?: string } }).address?.name,
			),
		).toEqual(['customers', 'orders']);
		expect(reviewed.plan.generator.changes).toContainEqual(
			expect.objectContaining({ kind: 'adopt_table', table: 'orders' }),
		);
		await pool.query(
			`ALTER TABLE ${quote(schema)}.orders ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES ${quote(schema)}.customers(id)`,
		);
		const applied = await countCatalogReads(() =>
			runApply(
				reviewed.runId,
				{ db: process.env.DATABASE_URL!, planDigest: reviewed.planDigest },
				pool,
			),
		);
		const orders = expect.objectContaining({ kind: 'table', name: 'orders' });
		expect(applied.result).toMatchObject({
			outcome: 'adoption-refused',
			result: {
				detail: 'declared adoption for orders refuses live shape mismatch',
				refusal: { address: orders },
			},
			refusal: { address: orders },
		});
		const printed = formatApplyHuman(applied.result).split('\n');
		expect(printed[2]).toMatch(/^address: \{.*"name":"orders"/);
		expect(printed.at(-1)).toBe(
			'detail: declared adoption for orders refuses live shape mismatch',
		);
		expect(applied.reads).toBe(1);
		await expect(
			pool.query(
				`SELECT count(*)::int AS count FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name IN ('customers', 'orders') AND event_kind IN ('adopt-intent', 'adopt')`,
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
	});

	it.each([
		['nothing changes', '', 'completed'],
		[
			'its name changes after review',
			'RENAME CONSTRAINT manual_fk TO other_fk',
			'completed',
		],
		[
			'its match type changes after review',
			'DROP CONSTRAINT manual_fk, ADD CONSTRAINT manual_fk FOREIGN KEY (customer_id) REFERENCES $S.customers (id) MATCH FULL',
			'adoption-refused',
		],
	])(
		'adopts a table whose foreign key has another name than the declared one: %s',
		async (_label, change, outcome) => {
			const { pool, schemas: names } = await fixture();
			const schema = names[0]!;
			await pool.query(
				`CREATE TABLE ${quote(schema)}.customers (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.orders (id integer PRIMARY KEY, customer_id integer CONSTRAINT manual_fk REFERENCES ${quote(schema)}.customers(id))`,
			);
			const schemaFile = await adoptionForeignKeySchemaFile({
				childHasForeignKey: true,
				name: 'declared_fk',
			});
			const planned = await runGeneratorPlan({
				db: process.env.DATABASE_URL!,
				schema,
				schemaFile,
			});
			generatorSchemaFiles.set(planned, schemaFile);
			const reviewed = generatorPlan(planned);
			expect(reviewed.plan.generator.changes).toContainEqual(
				expect.objectContaining({ kind: 'adopt_table', table: 'orders' }),
			);
			if (change !== '')
				await pool.query(
					`ALTER TABLE ${quote(schema)}.orders ${change.replace('$S', quote(schema))}`,
				);
			await expect(applyReviewedGenerator(reviewed)).resolves.toMatchObject({
				outcome,
			});
		},
	);

	describe('P01 explicit adoption routing and ownership', () => {
		async function countAdoptions(pool: pg.Pool, namespace: string) {
			const read = await pool.query(
				`SELECT count(*)::int AS count FROM ${namespace}.dbsp_ledger_event WHERE address_kind = 'table' AND address_name = 'orders' AND event_kind = 'adopt'`,
			);
			return read.rows[0]!.count;
		}

		it.each([
			'canonical lookup',
			'canonical lookup only',
			'external lookup',
			'no lookup',
			'changed after preflight',
		] as const)(
			'A16 admits explicit adoption before an independent table creation (%s)',
			async (kind) => {
				const {
					pool,
					schemas: [target],
				} = await fixture();
				const namespace = quote(target!);
				const adoptionOnly =
					kind === 'canonical lookup only' || kind === 'no lookup';
				const lookup =
					kind === 'canonical lookup' || adoptionOnly
						? 'idx_orders_customer_id'
						: 'by_customer';
				await pool.query(`
					CREATE TABLE ${namespace}.customers (id integer CONSTRAINT pk_customers PRIMARY KEY);
					CREATE TABLE ${namespace}.orders (id integer CONSTRAINT pk_orders PRIMARY KEY,
						customer_id integer NOT NULL CONSTRAINT fk_orders_customer_id REFERENCES ${namespace}.customers (id));
					${kind === 'no lookup' ? '' : `CREATE INDEX ${lookup} ON ${namespace}.orders(customer_id);`}
				`);
				if (kind === 'external lookup') {
					await adopt(address(target!, await database(), 'customers'));
				}
				const file = `${process.cwd()}/.unit13-${unique('adoption_sequence')}.mjs`;
				schemaFiles.push(file);
				await writeFile(
					file,
					`
					import { ref, schema } from '@dbsp/core';
					const id = { type: 'integer', primaryKey: true };
					export default schema({
						customers: { id },
						orders: { id, customer_id: ref('customers', { nullable: false }) },
						${adoptionOnly ? '' : 'marker: { id },'}
					}, { orders: { adopt: true } });
				`,
				);
				const read = async () =>
					(
						await pool.query(
							'SELECT to_regclass($1)::oid::text AS lookup, to_regclass($2)::oid::text AS marker',
							[`${namespace}.${lookup}`, `${namespace}.marker`],
						)
					).rows[0]!;
				const starting = await read();
				if (kind === 'no lookup') expect(starting.lookup).toBeNull();
				else expect(starting.lookup).not.toBeNull();
				expect(starting.marker).toBeNull();
				let reached = false;
				reviewedRunObserver = async (point) => {
					if (reached) return;
					if (kind === 'changed after preflight') {
						if (point !== 'post-lock-integrity-before-append') return;
						reached = true;
						await pool.query(
							`ALTER TABLE ${namespace}.orders DROP CONSTRAINT fk_orders_customer_id`,
						);
						return;
					}
					if (point !== 'ddl-completed-before-read-back') return;
					reached = true;
					const contender = await pool.connect();
					try {
						await contender.query("BEGIN; SET LOCAL lock_timeout = '100ms'");
						await expect(
							contender.query(
								`ALTER TABLE ${namespace}.orders DROP CONSTRAINT fk_orders_customer_id`,
							),
						).rejects.toMatchObject({ code: '55P03' });
					} finally {
						await contender.query('ROLLBACK');
						contender.release();
					}
				};
				try {
					const applied = await runNoArgumentApply(
						{
							db: process.env.DATABASE_URL!,
							schemaFile: file,
							schema: target!,
							yes: true,
						},
						async () => true,
						(runId, options) => runApply(runId, options, pool),
					);
					expect(reached).toBe(true);
					if (kind === 'changed after preflight') {
						expect(applied.outcome).toBe('adoption-refused');
						expect(await read()).toEqual(starting);
						await expect(countAdoptions(pool, namespace)).resolves.toBe(0);
					} else {
						expect(applied.outcome).toBe('completed');
						expect(await read()).toEqual({
							lookup: starting.lookup,
							marker: adoptionOnly ? null : expect.any(String),
						});
						const persisted = applied.plan.plan as GeneratorDurablePlan;
						expect(persisted.generator.changes).toContainEqual(
							expect.objectContaining({
								kind: 'adopt_table',
								table: 'orders',
								statements: [],
							}),
						);
						expect(
							persisted.generator.changes.filter(
								({ kind }) => kind === 'create_table',
							),
						).toEqual(
							adoptionOnly
								? []
								: [
										expect.objectContaining({
											table: 'marker',
											statements: [
												`CREATE TABLE ${namespace}."marker" (\n  "id" INTEGER NOT NULL,\n  CONSTRAINT "pk_marker" PRIMARY KEY ("id")\n);`,
											],
										}),
									],
						);
						await expect(
							pool.query('SELECT run_id FROM dbsp_meta.dbsp_transition_run'),
						).resolves.toMatchObject({ rows: [{ run_id: applied.runId }] });
						await expect(countAdoptions(pool, namespace)).resolves.toBe(1);
						await expect(
							pool.query(
								`SELECT count(*)::int AS count FROM ${namespace}.dbsp_ledger_event WHERE address_kind = 'index'`,
							),
						).resolves.toMatchObject({ rows: [{ count: 0 }] });
						if (kind === 'external lookup') {
							const { default: declared } = await import(file);
							for (const fkAutoIndex of [true, false]) {
								await expect(
									migratePgInternal(pool, declared.model, {
										schema: target!,
										fkAutoIndex,
									}),
								).resolves.toMatchObject({ kind: 'no-drift' });
								expect((await read()).lookup).toBe(starting.lookup);
							}
						}
					}
				} finally {
					reviewedRunObserver = undefined;
				}
			},
		);

		it.each(['named', 'unnamed'] as const)(
			'A10 recognizes a withdrawn authored canonical address from a CLI adoption in snake case (%s)',
			async (kind) => {
				const {
					pool,
					schemas: [target],
				} = await fixture();
				const namespace = quote(target!);
				await pool.query(`
				CREATE TABLE ${namespace}.parents (id integer CONSTRAINT pk_parents PRIMARY KEY);
				CREATE TABLE ${namespace}.orders (id integer CONSTRAINT pk_orders PRIMARY KEY,
					parent_id integer NOT NULL CONSTRAINT fk_orders_parent_id REFERENCES ${namespace}.parents (id));
				CREATE INDEX idx_orders_parent_id ON ${namespace}.orders (parent_id);
			`);
				const file = `${process.cwd()}/.unit13-${unique('adoption_casing')}.mjs`;
				schemaFiles.push(file);
				await writeFile(
					file,
					`
				import { ModelIRImpl, ref, schema } from '@dbsp/core';
				export const dbCasing = 'snake_case';
				const id = { type: 'integer', primaryKey: true };
				const declared = schema({
					parents: { id },
					orders: { id, parentId: ref('parents', { nullable: false }) },
				}, {
					parents: { adopt: true },
					orders: { adopt: true, indexes: [{ ${kind === 'named' ? "name: 'idxOrdersParentId'," : ''} columns: ['parentId'] }] },
				});
				const tables = [...declared.model.tables].map(([name, table]) => [
					name,
					name === 'orders' ? { ...table, indexes: table.indexes.map(({ name, ...index }) => index) } : table,
				]);
				export default ${kind === 'named' ? 'declared' : '{ ...declared, model: new ModelIRImpl(new Map(tables), new Map()) }'};
			`,
				);
				await expect(
					runNoArgumentApply(
						{
							db: process.env.DATABASE_URL!,
							schemaFile: file,
							schema: target!,
							yes: true,
						},
						async () => true,
						(runId, options) => runApply(runId, options, pool),
					),
				).resolves.toMatchObject({ outcome: 'completed' });
				const id = { type: 'integer', primaryKey: true } as const;
				const withdrawn = schema({
					parents: { id },
					orders: { id, parentId: ref('parents', { nullable: false }) },
				});
				const withdrawnFile = `${process.cwd()}/.unit13-${unique('adoption_withdrawal')}.mjs`;
				schemaFiles.push(withdrawnFile);
				await writeFile(
					withdrawnFile,
					`
				import { ref, schema } from '@dbsp/core';
				export const dbCasing = 'snake_case';
				const id = { type: 'integer', primaryKey: true };
				export default schema({ parents: { id }, orders: { id, parentId: ref('parents', { nullable: false }) } });
			`,
				);
				const preview = await runNoArgumentApply({
					db: process.env.DATABASE_URL!,
					schemaFile: withdrawnFile,
					schema: target!,
					dryRun: true,
				});
				expect(
					(preview.plan.plan as GeneratorDurablePlan).generator.changes,
				).toContainEqual(
					expect.objectContaining({
						kind: 'drop_index',
						table: 'orders',
						statements: [
							`DROP INDEX IF EXISTS ${namespace}."idx_orders_parent_id";`,
						],
					}),
				);
				if (kind === 'unnamed') {
					await expect(
						migratePgInternal(pool, withdrawn.model, {
							schema: target!,
							dbCasing: 'snake_case',
						}),
					).rejects.toMatchObject({ refusal: 'unmanaged-object' });
					await expect(
						pool.query('SELECT to_regclass($1)::oid::text AS oid', [
							`${namespace}.idx_orders_parent_id`,
						]),
					).resolves.toMatchObject({ rows: [{ oid: expect.any(String) }] });
					return;
				}
				await expect(
					migratePgInternal(pool, withdrawn.model, {
						schema: target!,
						dbCasing: 'snake_case',
					}),
				).resolves.toMatchObject({
					kind: 'applied',
					applied: ['adopt_index', 'drop_index'],
				});
				await expect(
					pool.query('SELECT to_regclass($1)::oid::text AS oid', [
						`${namespace}.idx_orders_parent_id`,
					]),
				).resolves.toMatchObject({ rows: [{ oid: null }] });
			},
		);

		it.each(['fresh table', 'retained table'] as const)(
			'A12 and A4 preserve CLI creation bundles and lookup provenance (%s)',
			async (kind) => {
				const {
					pool,
					database: databaseId,
					schemas: [target],
				} = await fixture();
				const schemaName = target!;
				const namespace = quote(schemaName);
				const names = {
					parents: `${namespace}.parents`,
					orders: `${namespace}.orders`,
					index: `${namespace}.idx_orders_parent_id`,
				};
				const retained = kind === 'retained table';
				await pool.query(
					`CREATE TABLE ${names.parents} (id integer CONSTRAINT pk_parents PRIMARY KEY)`,
				);
				await adopt(address(schemaName, databaseId, 'parents'));
				if (retained) {
					await pool.query(
						`CREATE TABLE ${names.orders} (id integer CONSTRAINT pk_orders PRIMARY KEY, parent_id integer NOT NULL)`,
					);
					await adopt(address(schemaName, databaseId, 'orders'));
				}
				const file = `${process.cwd()}/.unit13-${unique('index_bundle')}.mjs`;
				schemaFiles.push(file);
				await writeFile(
					file,
					`
					import { ref, schema } from '@dbsp/core';
					const id = { type: 'integer', primaryKey: true };
					export default schema({ parents: { id }, orders: { id, parent_id: ref('parents', { nullable: false }) } });
				`,
				);
				const input = {
					db: process.env.DATABASE_URL!,
					schema: schemaName,
					schemaFile: file,
					yes: true,
				};
				const before = await pool.query(
					'SELECT to_regclass($1)::oid::text AS oid',
					[names.orders],
				);
				const applied = await runNoArgumentApply(
					input,
					async () => true,
					async (runId, options) => {
						if (!retained)
							await pool.query(`CREATE TABLE ${names.index} (marker integer)`);
						return runApply(runId, options, pool);
					},
				);
				const planned = applied.plan.plan as GeneratorDurablePlan;
				const parent = address(schemaName, databaseId, 'orders');
				const chain = () =>
					readPgLedgerAddressChain(
						pool,
						{ scope: 'schema', schema: schemaName },
						{ ...parent, kind: 'index', parent, name: 'idx_orders_parent_id' },
					);
				if (!retained) {
					expect(
						planned.generator.changes.find(
							({ kind }) => kind === 'create_table',
						)?.statements,
					).toContain(
						`CREATE INDEX "idx_orders_parent_id" ON ${namespace}."orders" ("parent_id");`,
					);
					expect(applied.outcome).toBe('execution-failed');
					await expect(
						pool.query('SELECT to_regclass($1)::oid::text AS oid', [
							names.orders,
						]),
					).resolves.toMatchObject({ rows: [{ oid: null }] });
					await expect(chain()).resolves.toMatchObject({ events: [] });
					return;
				}
				expect(applied.outcome).toBe('completed');
				const sibling = await chain();
				expect(sibling.events).toContainEqual(
					expect.objectContaining({
						eventKind: 'intent',
						declared: expect.objectContaining({
							value: expect.objectContaining({
								declaration: expect.objectContaining({
									automaticForeignKeyIndex: true,
								}),
							}),
						}),
					}),
				);
				const oid = sibling.terminalMember?.catalogueIdentity?.value.oid;
				expect(oid).toEqual(expect.any(String));
				await expect(runNoArgumentApply(input)).resolves.toMatchObject({
					plan: { proveKind: 'no-drift' },
				});
				await expect(
					pool.query(
						'SELECT to_regclass($1)::oid::text AS orders, to_regclass($2)::oid::text AS lookup',
						[names.orders, names.index],
					),
				).resolves.toMatchObject({
					rows: [{ orders: before.rows[0]!.oid, lookup: oid }],
				});
			},
		);

		it('keeps an automatic lookup that replaces a retired declaration at the same address', async () => {
			const pool = await getTestPool();
			const namespace = unique('unit13_retired_lookup');
			await pool.query(`CREATE SCHEMA ${quote(namespace)}`);
			schemas.push(namespace);
			const id = { type: 'integer', primaryKey: true } as const;
			const tables = {
				parents: { id },
				children: { id, parent_id: ref('parents', { nullable: false }) },
			};
			const indexName = 'idx_children_parent_id';
			const authored = schema(tables, {
				children: { indexes: [{ name: indexName, columns: ['parent_id'] }] },
			});
			await migratePgInternal(pool, authored.model, {
				schema: namespace,
				initialize: 'pristine',
			});
			const oid = async () =>
				(
					await pool.query('SELECT to_regclass($1)::oid::text AS oid', [
						`${quote(namespace)}.${quote(indexName)}`,
					])
				).rows[0]!.oid;
			const initial = await oid();
			expect(initial).not.toBeNull();
			await expect(
				migratePgInternal(pool, schema(tables).model, { schema: namespace }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['drop_index'],
			});
			expect(await oid()).toBeNull();

			const file = `${process.cwd()}/.unit13-${unique('retired_lookup')}.mjs`;
			schemaFiles.push(file);
			await writeFile(
				file,
				`
				import { ref, schema } from '@dbsp/core';
				const id = { type: 'integer', primaryKey: true };
				export default schema({ parents: { id }, children: { id, parent_id: ref('parents', { nullable: false }) } });
			`,
			);
			const options = {
				db: process.env.DATABASE_URL!,
				schemaFile: file,
				schema: namespace,
				yes: true,
			};
			await expect(runNoArgumentApply(options)).resolves.toMatchObject({
				outcome: 'completed',
			});
			const automatic = await oid();
			expect(automatic).not.toBeNull();
			expect(automatic).not.toBe(initial);
			await expect(
				runNoArgumentApply({ ...options, dryRun: true }),
			).resolves.toMatchObject({
				plan: { proveKind: 'no-drift' },
			});
			expect(await oid()).toBe(automatic);
		});

		it.each([
			'online',
			'online with a missing lookup',
			'transactional',
			'generator fallback',
			'generator fallback on an adopted table',
			'generator fallback with logical identity',
		] as const)(
			'R5 refuses the %s combination before changing the journal, ledger or catalogue',
			async (kind) => {
				const {
					pool,
					database: databaseId,
					schemas: [target],
				} = await fixture();
				const namespace = target!;
				const qualified = (name: string) =>
					`${quote(namespace)}.${quote(name)}`;
				const online =
					kind === 'online' || kind === 'online with a missing lookup';
				const generatorFallback = kind.startsWith('generator fallback');
				const logicalIdentity =
					kind === 'generator fallback with logical identity';
				await pool.query(`
					CREATE TABLE ${qualified('parents')} (id integer CONSTRAINT pk_parents PRIMARY KEY, code integer);
					CREATE TABLE ${qualified('external')} (id integer CONSTRAINT pk_external PRIMARY KEY
						${kind === 'online with a missing lookup' ? `, parent_id integer NOT NULL CONSTRAINT fk_external_parent_id REFERENCES ${qualified('parents')}(id)` : ''});
				`);
				await adopt(address(namespace, databaseId, 'parents'));
				// The setup claim boots a journal. Exercise a fresh transition
				// journal while retaining the current schema ledger and table claim.
				await pool.query(`
					DROP TABLE dbsp_meta.dbsp_transition_run, dbsp_meta.dbsp_transition_run_plan,
						dbsp_meta.dbsp_transition_journal, dbsp_meta.dbsp_transition_authorization
				`);
				const file = `${process.cwd()}/.unit13-${unique('adoption_conflict')}.mjs`;
				schemaFiles.push(file);
				const observed = await createPgAdapter(pool).introspect({
					schema: namespace,
				});
				const declarations = [...observed.tables.values()].map((table) =>
					table.name === 'external'
						? { ...table, adopt: true }
						: online
							? {
									...table,
									indexes: [
										{
											name: 'parents_code_idx',
											columns: ['code'],
											unique: true,
										},
									],
								}
							: {
									...table,
									...(kind === 'generator fallback on an adopted table'
										? { adopt: true }
										: {}),
									columns: table.columns.map((column) =>
										column.name !== 'code'
											? column
											: logicalIdentity
												? {
														...column,
														logicalIdentity: {
															id: 'logical.column.parents.code',
															carrier: {
																kind: 'postgresql-side-table',
																authenticated: false,
															},
														},
													}
												: { ...column, nullable: false },
									),
								},
				);
				if (generatorFallback)
					declarations.push({
						name: 'marker',
						primaryKey: 'id',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						indexes: [],
						foreignKeys: [],
					});
				const source = (tables: typeof declarations) => `
					import { ModelIRImpl, schema } from '@dbsp/core';
					export default {
						...schema({}),
						model: new ModelIRImpl(new Map(${JSON.stringify(tables.map((table) => [table.name, table]))}), new Map()),
					};
				`;
				await writeFile(file, source(declarations));
				const catalogue = () =>
					pool.query(
						`
					SELECT pg_catalog.to_regclass('dbsp_meta.dbsp_transition_run')::text AS journal,
					       pg_catalog.to_regclass('dbsp_meta.dbsp_transition_run_plan')::text AS plan,
					       pg_catalog.to_regclass('dbsp_meta.dbsp_transition_journal')::text AS events,
					       pg_catalog.to_regclass('dbsp_meta.dbsp_transition_authorization')::text AS authorization,
					       pg_catalog.to_regclass('dbsp_meta.dbsp_logical_identity')::text AS identities,
					       pg_catalog.to_regclass($1)::text AS lookup,
					       pg_catalog.to_regclass($2)::text AS marker,
					       a.attnotnull AS not_null,
					       (SELECT count(*)::int FROM ${quote(namespace)}.dbsp_ledger_event
					         WHERE address_kind = 'table' AND address_name = 'external') AS adoption_events
					FROM pg_catalog.pg_attribute a
					WHERE a.attrelid = $3::regclass AND a.attname = 'code'
				`,
						[
							qualified('parents_code_idx'),
							qualified('marker'),
							qualified('parents'),
						],
					);
				const untouched = [
					{
						journal: null,
						plan: null,
						events: null,
						authorization: null,
						identities: null,
						lookup: null,
						marker: null,
						not_null: false,
						adoption_events: 0,
					},
				];
				expect((await catalogue()).rows).toEqual(untouched);
				const result = await runNoArgumentApply({
					db: process.env.DATABASE_URL!,
					schemaFile: file,
					schema: namespace,
					yes: true,
					...(generatorFallback
						? { accept: ['operation-pack-semantics'] }
						: {
								accept: [
									'operation-pack-semantics',
									'external-ddl-exclusion',
									...(online ? ['non-transactional-segment'] : []),
								],
							}),
				});
				if (generatorFallback) {
					expect(result.plan.assessment.reasons[0]?.detail).toContain(
						logicalIdentity
							? 'logical identity'
							: 'requires external-ddl-exclusion',
					);
				}
				expect(result).toMatchObject({
					outcome: 'not-executable',
					runId: null,
					plan: {
						assessment: {
							reasons: [
								expect.objectContaining({
									detail: expect.stringContaining(
										'Cannot combine pending explicit adoption',
									),
								}),
							],
						},
					},
				});
				expect((await catalogue()).rows).toEqual(untouched);
				expect(await ledgerIsManaged(namespace, databaseId, 'external')).toBe(
					false,
				);
				if (kind === 'online') {
					const standalone = `${process.cwd()}/.unit13-${unique('online_only')}.mjs`;
					schemaFiles.push(standalone);
					await writeFile(
						standalone,
						source(
							declarations.map((table) =>
								table.name === 'external' ? { ...table, adopt: false } : table,
							),
						),
					);
					const options = {
						db: process.env.DATABASE_URL!,
						schemaFile: standalone,
						schema: namespace,
						yes: true,
					};
					const accepted = [
						'operation-pack-semantics',
						'external-ddl-exclusion',
						'non-transactional-segment',
					];
					const onlineOnly = await runNoArgumentApply({
						...options,
						accept: accepted,
					});
					expect(onlineOnly.outcome).toBe('completed');
					expect(onlineOnly.plan.sql).toBe(
						[
							'-- dbsp transition plan view; apply accepts a persisted run id, never this SQL.',
							`CREATE UNIQUE INDEX CONCURRENTLY "parents_code_idx" ON ${qualified('parents')} ("code");`,
						].join('\n'),
					);
					await expect(
						pool.query(
							'SELECT indisvalid, indisready FROM pg_catalog.pg_index WHERE indexrelid = $1::regclass',
							[qualified('parents_code_idx')],
						),
					).resolves.toMatchObject({
						rows: [{ indisvalid: true, indisready: true }],
					});
					expect(await ledgerIsManaged(namespace, databaseId, 'external')).toBe(
						false,
					);
				}
			},
		);
	});

	describe('row-level security of a declared adoption (#2122)', () => {
		/** An unmanaged table with one policy, and the schema file that adopts it with this predicate. */
		async function securedTable(using: string) {
			const { pool, schemas: names } = await fixture();
			const schema = names[0]!;
			await pool.query(`
				CREATE TABLE ${quote(schema)}.orders (id integer PRIMARY KEY);
				ALTER TABLE ${quote(schema)}.orders ENABLE ROW LEVEL SECURITY;
				CREATE POLICY own ON ${quote(schema)}.orders USING (id > 0)`);
			const schemaFile = `${process.cwd()}/.unit13-${unique('adoption-policy')}.mjs`;
			await writeFile(
				schemaFile,
				[
					"import { withRowSecurity } from '@dbsp/adapter-pgsql';",
					"import { schema } from '@dbsp/core';",
					'export default withRowSecurity(',
					"  schema({ orders: { id: { type: 'integer', primaryKey: true } } }, { orders: { adopt: true } }),",
					`  { orders: { policies: [{ name: 'own', using: ${JSON.stringify(using)} }] } },`,
					');',
					'',
				].join('\n'),
				'utf8',
			);
			schemaFiles.push(schemaFile);
			const apply = () =>
				runNoArgumentApply(
					{ db: process.env.DATABASE_URL!, schemaFile, schema, yes: true },
					async () => true,
					(runId, options) => runApply(runId, options, pool),
				);
			const events = async () =>
				(
					await pool.query(
						`SELECT event_kind, coalesce(declared, observed) #> '{shape,rowSecurity}' AS entry
						 FROM ${quote(schema)}.dbsp_ledger_event
						 WHERE address_name = 'orders' ORDER BY event_kind DESC`,
					)
				).rows;
			return { events, apply, pool, schema };
		}

		it('adopts a table with the same policy, and records its entry', async () => {
			const { events, apply } = await securedTable('(id > 0)');
			await expect(apply()).resolves.toMatchObject({ outcome: 'completed' });
			const entry = { policies: [{ name: 'own', using: '(id > 0)' }] };
			expect(await events()).toEqual([
				{ event_kind: 'adopt-intent', entry },
				{ event_kind: 'adopt', entry },
			]);
		});

		it('adopts a table whose policy is written in another way (#2365)', async () => {
			const { events, apply } = await securedTable('id>0');
			await expect(apply()).resolves.toMatchObject({ outcome: 'completed' });
			expect((await events()).map(({ event_kind }) => event_kind)).toEqual([
				'adopt-intent',
				'adopt',
			]);
			// The table is managed now, and the same schema is accepted again.
			await expect(apply()).resolves.toMatchObject({ outcome: 'completed' });
			expect(await events()).toHaveLength(2);
		});

		it('refuses to adopt a table with another predicate', async () => {
			const { events, apply } = await securedTable('(id > 1)');
			await expect(apply()).resolves.toMatchObject({
				outcome: 'adoption-refused',
			});
			expect(await events()).toEqual([]);
		});

		it.each([
			['', '(id > 0)'],
			[', from another writing (#2365)', 'id>0'],
		])(
			'refuses the adoption when the predicate changes after the locks%s',
			async (_, using) => {
				const { events, apply, pool, schema } = await securedTable(using);
				let reached = 0;
				reviewedRunObserver = async (point) => {
					if (point !== 'post-lock-integrity-before-append') return;
					reached += 1;
					await pool.query(
						`ALTER POLICY own ON ${quote(schema)}.orders USING (true)`,
					);
				};
				try {
					await expect(apply()).resolves.toMatchObject({
						outcome: 'adoption-refused',
					});
				} finally {
					reviewedRunObserver = undefined;
				}
				expect(reached).toBe(1);
				expect((await events()).map(({ event_kind }) => event_kind)).toEqual([
					'refused',
					'adopt-intent',
				]);
			},
		);
	});

	describe('live foreign-key state of a declared adoption', () => {
		const FOREIGN_KEY = 'fk_orders_customer_id';

		/** Unmanaged parent and child whose foreign key carries the declared name, in `state`. */
		async function foreignKeyTables(
			schema: string,
			state: 'valid' | 'NOT VALID' | 'NOT ENFORCED',
		) {
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE ${quote(schema)}.customers (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.orders (id integer PRIMARY KEY, customer_id integer); ALTER TABLE ${quote(schema)}.orders ADD CONSTRAINT ${FOREIGN_KEY} FOREIGN KEY (customer_id) REFERENCES ${quote(schema)}.customers(id)${state === 'NOT VALID' ? ' NOT VALID' : ''}`,
			);
			if (state === 'NOT ENFORCED')
				await pool.query(
					`ALTER TABLE ${quote(schema)}.orders ALTER CONSTRAINT ${FOREIGN_KEY} NOT ENFORCED`,
				);
		}

		async function declaredModel(schemaFile: string) {
			const loaded = (await import(schemaFile)).default;
			return loaded.model ?? loaded;
		}

		async function adoptEvents(schema: string, name: string) {
			const result = await (await getTestPool()).query(
				`SELECT count(*)::int AS count FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = $1 AND event_kind = 'adopt'`,
				[name],
			);
			return result.rows[0]?.count;
		}

		/** Every ledger event of one table, oldest first. */
		async function tableEvents(schema: string, name: string) {
			const result = await (await getTestPool()).query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE address_kind = 'table' AND address_name = $1 ORDER BY recorded_at, CASE WHEN event_kind = 'adopt-intent' THEN 0 ELSE 1 END`,
				[name],
			);
			return result.rows.map((row) => row.event_kind);
		}

		async function switchToNotEnforced(
			schema: string,
			table = 'orders',
			foreignKey = FOREIGN_KEY,
		) {
			const client = new pg.Client({
				connectionString: process.env.DATABASE_URL,
			});
			await client.connect();
			try {
				await client.query(
					`ALTER TABLE ${quote(schema)}.${quote(table)} ALTER CONSTRAINT ${quote(foreignKey)} NOT ENFORCED`,
				);
				const committed = await client.query(
					`SELECT (pg_catalog.to_jsonb(c) ->> 'conenforced')::boolean AS enforced FROM pg_catalog.pg_constraint c WHERE c.conrelid = $1::regclass AND c.conname = $2`,
					[`${schema}.${table}`, foreignKey],
				);
				expect(committed.rows).toEqual([{ enforced: false }]);
			} finally {
				await client.end();
			}
		}

		it.each([['NOT VALID'], ['NOT ENFORCED']] as const)(
			'refuses to adopt a table whose declared-valid foreign key is %s',
			async (state) => {
				const { pool, schemas: names } = await fixture();
				const schema = names[0]!;
				await foreignKeyTables(schema, state);
				const schemaFile = await adoptionForeignKeySchemaFile({
					childHasForeignKey: true,
				});
				await expect(
					runNoArgumentApply(
						{ db: process.env.DATABASE_URL!, schemaFile, schema, yes: true },
						async () => true,
						(runId, options) => runApply(runId, options, pool),
					),
				).resolves.toMatchObject({ outcome: 'adoption-refused' });
				await expect(
					migratePgInternal(pool, await declaredModel(schemaFile), { schema }),
				).rejects.toMatchObject({ refusal: 'adoption-refused' });
				await expect(adoptEvents(schema, 'orders')).resolves.toBe(0);
			},
		);

		it('refuses the reviewed adoption when its foreign key stops being enforced after the locks', async () => {
			const { pool, schemas: names } = await fixture();
			const schema = names[0]!;
			await foreignKeyTables(schema, 'valid');
			const schemaFile = await adoptionForeignKeySchemaFile({
				childHasForeignKey: true,
			});
			const planned = await runGeneratorPlan({
				db: process.env.DATABASE_URL!,
				schema,
				schemaFile,
			});
			generatorSchemaFiles.set(planned, schemaFile);
			const reviewed = generatorPlan(planned);
			// The orders step's claim is the n-th to reach the checkpoint.
			const ordersClaim =
				reviewed.plan.steps.findIndex(
					(step) =>
						(step as { address?: { name?: string } }).address?.name ===
						'orders',
				) + 1;
			expect(ordersClaim).toBeGreaterThan(0);
			let reached = 0;
			reviewedRunObserver = async (point) => {
				if (point !== 'post-lock-integrity-before-append') return;
				reached += 1;
				if (reached === ordersClaim) await switchToNotEnforced(schema);
			};
			try {
				await expect(
					runApply(
						reviewed.runId,
						{ db: process.env.DATABASE_URL!, planDigest: reviewed.planDigest },
						pool,
					),
				).resolves.toMatchObject({ outcome: 'adoption-refused' });
			} finally {
				reviewedRunObserver = undefined;
			}
			expect(reached).toBeGreaterThanOrEqual(ordersClaim);
			await expect(adoptEvents(schema, 'orders')).resolves.toBe(0);
		});

		it('refuses converge adoption when its foreign key stops being enforced before the claimed check', async () => {
			const { pool, schemas: names } = await fixture(unique('unit13'));
			const schema = names[0]!;
			const schemaFile = await adoptionForeignKeySchemaFile({
				childHasForeignKey: true,
			});
			const model = await declaredModel(schemaFile);
			/** Change the foreign key after planning and before the adoption locks the relation. */
			const converge = (target: string, before: () => Promise<void>) => {
				const intercept = <T extends object>(executor: T): T =>
					new Proxy(executor, {
						get(object, property) {
							if (property === 'query')
								return async (...args: unknown[]) => {
									const text =
										typeof args[0] === 'string'
											? args[0]
											: (args[0] as { text?: string } | undefined)?.text;
									if (
										text ===
										`LOCK TABLE ONLY "${target}"."orders" IN SHARE UPDATE EXCLUSIVE MODE`
									)
										await before();
									return (
										object as unknown as {
											query: (...a: unknown[]) => Promise<unknown>;
										}
									).query(...args);
								};
							if (property === 'connect')
								return async () =>
									intercept(await (object as unknown as pg.Pool).connect());
							const value = Reflect.get(object, property, object);
							return typeof value === 'function' ? value.bind(object) : value;
						},
					});
				return migratePgInternal(intercept(pool), model, { schema: target });
			};

			await foreignKeyTables(schema, 'valid');
			let seen = 0;
			const refused = await converge(schema, async () => {
				seen += 1;
				await switchToNotEnforced(schema);
			}).catch((error: unknown) => error);
			expect(seen).toBe(1);
			expect(refused).toMatchObject({ refusal: 'adoption-refused' });
			// Planning would refuse with the diagnostic among its changes; the claimed check refuses with the plan's.
			expect(
				(refused as { changes: readonly { kind: string }[] }).changes.map(
					(change) => change.kind,
				),
			).not.toContain('foreign_key_not_enforced');
			await expect(adoptEvents(schema, 'orders')).resolves.toBe(0);
		});

		it('adopts, then refuses after a switch, through the fallback adoption check on the claimed session of a one-connection pool', async () => {
			const control = unique('unit13');
			const beforeAny = unique('unit13');
			const afterFirst = unique('unit13');
			const { database: databaseId, schemas: names } = await fixture(
				unique('unit13'),
				control,
				beforeAny,
				afterFirst,
			);
			const schema = names[0]!;
			// camelCase tables and column under snake_case: the fallback names the recorded shape with the plan's casing.
			const schemaFile = `${process.cwd()}/.unit13-${unique('fallback-casing')}.mjs`;
			await writeFile(
				schemaFile,
				[
					"import { ref, schema } from '@dbsp/core';",
					"export const dbCasing = 'snake_case';",
					'export default schema(',
					'  {',
					"    customerAccounts: { id: { type: 'integer', primaryKey: true } },",
					"    customerOrders: { id: { type: 'integer', primaryKey: true }, customerId: ref('customerAccounts', { nullable: true }) },",
					'  },',
					'  { customerAccounts: { adopt: true }, customerOrders: { adopt: true } },',
					');',
					'',
				].join('\n'),
				'utf8',
			);
			schemaFiles.push(schemaFile);
			/** Runs the reviewed plan with no verifier on a one-connection pool; `switchAt` names when the foreign key changes. */
			const fallbackRun = async (
				target: string,
				switchAt:
					| 'never'
					| 'before any check'
					| 'after the first adoption'
					| 'in the claim',
			) => {
				const change = () =>
					switchToNotEnforced(
						target,
						'customer_orders',
						'fk_customer_orders_customer_id',
					);
				await (await getTestPool()).query(
					`CREATE TABLE ${quote(target)}.customer_accounts (id integer PRIMARY KEY); CREATE TABLE ${quote(target)}.customer_orders (id integer PRIMARY KEY, customer_id integer); ALTER TABLE ${quote(target)}.customer_orders ADD CONSTRAINT fk_customer_orders_customer_id FOREIGN KEY (customer_id) REFERENCES ${quote(target)}.customer_accounts(id)`,
				);
				const planned = await runGeneratorPlan({
					db: process.env.DATABASE_URL!,
					schema: target,
					schemaFile,
				});
				generatorSchemaFiles.set(planned, schemaFile);
				const reviewed = generatorPlan(planned);
				const ordersClaim =
					reviewed.plan.steps.findIndex(
						(step) =>
							(step as { address?: { name?: string } }).address?.name ===
							'customer_orders',
					) + 1;
				expect(ordersClaim).toBeGreaterThan(0);
				const runPool = new pg.Pool({
					connectionString: process.env.DATABASE_URL,
					max: 1,
				});
				let reached = 0;
				let committed = 0;
				try {
					const run = await countCatalogReads(() =>
						executeGeneratorPlan({
							pool: runPool,
							plan: reviewed.plan,
							planDigest: reviewed.planDigest,
							schema: target,
							dbCasing: 'snake_case',
							run: lockPgJournalRun(
								mintDurablyLoadedRun({
									runId: reviewed.runId,
									planDigest: reviewed.planDigest,
									targetContextDigest: `fallback:${target}`,
									databaseId,
									coreVersion: 'fallback-e2e',
									startedAt: '2026-11-30T00:00:00.000Z',
									replayability: 'replayable',
								}),
							),
							runId: reviewed.runId,
							recordAttempt: async () => {
								if (switchAt === 'before any check') await change();
							},
							observer: async (point) => {
								if (point === 'commit-acknowledged') {
									committed += 1;
									if (
										switchAt === 'after the first adoption' &&
										committed === 1
									)
										await change();
								}
								if (point !== 'post-lock-integrity-before-append') return;
								reached += 1;
								if (switchAt === 'in the claim' && reached === ordersClaim)
									await change();
							},
						}),
					);
					return { outcome: run.result.outcome, reads: run.reads, reached };
				} finally {
					await runPool.end();
				}
			};

			// Reads: one before the first claim, then two for each table.
			await expect(fallbackRun(control, 'never')).resolves.toEqual({
				outcome: 'completed',
				reads: 5,
				reached: 2,
			});
			await expect(tableEvents(control, 'customer_orders')).resolves.toEqual([
				'adopt-intent',
				'adopt',
			]);
			await expect(fallbackRun(schema, 'in the claim')).resolves.toEqual({
				outcome: 'adoption-refused',
				reads: 5,
				reached: 2,
			});
			await expect(tableEvents(schema, 'customer_orders')).resolves.toEqual([
				'adopt-intent',
				'refused',
			]);
			await expect(fallbackRun(beforeAny, 'before any check')).resolves.toEqual(
				{ outcome: 'adoption-refused', reads: 1, reached: 0 },
			);
			for (const name of ['customer_accounts', 'customer_orders'])
				await expect(tableEvents(beforeAny, name)).resolves.toEqual([]);
			// The second table is refused before its claim opens.
			await expect(
				fallbackRun(afterFirst, 'after the first adoption'),
			).resolves.toEqual({
				outcome: 'adoption-refused',
				reads: 4,
				reached: 1,
			});
			await expect(
				tableEvents(afterFirst, 'customer_accounts'),
			).resolves.toEqual(['adopt-intent', 'adopt']);
			await expect(tableEvents(afterFirst, 'customer_orders')).resolves.toEqual(
				[],
			);
		});
	});

	it('restores the complete initial-schema bootstrap through the persisted generator path', async () => {
		const { pool, schemas: names } = await fixture();
		const schemaName = names[0]!;
		const desired = schema({
			authors: {
				id: { type: 'integer', primaryKey: true },
				email: { type: 'text', unique: true },
			},
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: 'integer',
				title: 'text',
			},
		});
		const planned = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema: schemaName,
			schemaFile: await bootstrapSchemaFile(),
		});
		expect(planned).toMatchObject({
			compareKind: 'transitions',
			proveKind: 'proven',
			persisted: true,
		});
		if (!planned.plan || !planned.planDigest || !planned.runId)
			throw new Error('initial bootstrap generator plan was not persisted');
		const durablePlan = planned.plan as GeneratorDurablePlan;
		const generatedStatements = durablePlan.generator.changes.flatMap(
			(change) => change.statements,
		);
		const executableStatements = durablePlan.steps.flatMap((step) => {
			const candidate = step as {
				readonly statementBundle?: {
					readonly statements: readonly { readonly sql: string }[];
				};
			};
			return (
				candidate.statementBundle?.statements.map(
					(statement) => statement.sql,
				) ?? []
			);
		});
		expect(generatedStatements.length).toBeGreaterThan(0);
		expect(executableStatements).toEqual(generatedStatements);

		const applied = await runApply(
			planned.runId,
			{ db: process.env.DATABASE_URL!, planDigest: planned.planDigest },
			pool,
		);
		if (!('result' in applied))
			throw new Error(
				`initial bootstrap generator plan did not apply: ${applied.outcome}`,
			);
		expect(applied.result).toEqual({ outcome: 'completed' });

		const endState = await comparePgDatabaseSchema(
			createPgAdapter(pool),
			desired.model,
			{ schema: schemaName, ignoreUnmanagedExtensions: true },
		);
		expect(endState.changes).toEqual([]);
	});

	it('OBL-LIFE6: recorded adoption re-run adds neither a second claim nor a second adopt terminal', async () => {
		const { pool, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(
			`CREATE TABLE ${quote(schema)}.adoption_repeat (id integer PRIMARY KEY)`,
		);
		const initial = generatorPlan(
			await planFor({ schema, table: 'adoption_repeat', state: 'adopt' }),
		);
		await expect(applyReviewedGenerator(initial)).resolves.toEqual({
			outcome: 'completed',
		});
		const before = await pool.query<{ claims: number; terminals: number }>(
			`SELECT count(*) FILTER (WHERE event_kind = 'adopt-intent')::int AS claims, count(*) FILTER (WHERE event_kind = 'adopt')::int AS terminals FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'adoption_repeat'`,
		);
		const replay = generatorPlan(
			await planFor({ schema, table: 'adoption_repeat', state: 'adopt' }),
		);
		await expect(applyReviewedGenerator(replay)).resolves.toEqual({
			outcome: 'completed',
		});
		const after = await pool.query<{ claims: number; terminals: number }>(
			`SELECT count(*) FILTER (WHERE event_kind = 'adopt-intent')::int AS claims, count(*) FILTER (WHERE event_kind = 'adopt')::int AS terminals FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'adoption_repeat'`,
		);
		expect(before.rows).toEqual([{ claims: 1, terminals: 1 }]);
		expect(after.rows).toEqual(before.rows);
	});

	it('SC-60 / OBL-CLI9: release refusals preserve each object; success makes the address unknown', async () => {
		const { pool, database: databaseId, schemas: names } = await fixture();
		const schema = names[0]!;
		for (const name of [
			'pending',
			'blocked',
			'other_controller',
			'lineage',
			'released',
		])
			await pool.query(
				`CREATE TABLE ${quote(schema)}.${quote(name)} (id integer, payload text)`,
			);
		await adopt(address(schema, databaseId, 'pending'));
		await leaveOpenClaim(address(schema, databaseId, 'pending'));
		await pool.query(
			`INSERT INTO ${quote(schema)}.pending VALUES (1, 'pending')`,
		);
		const pendingBefore = await pool.query(
			`SELECT * FROM ${quote(schema)}.pending`,
		);
		await expect(
			runRelease('pending', { db: process.env.DATABASE_URL!, schema }),
		).resolves.toMatchObject({
			outcome: 'release-refused',
			address: address(schema, databaseId, 'pending'),
			detail: REFUSAL_VOCABULARY['ERR-08'].cause,
			refusal: {
				code: 'ERR-08',
				state: 'managed',
				...REFUSAL_VOCABULARY['ERR-08'],
			},
		});
		await expect(
			pool.query(`SELECT * FROM ${quote(schema)}.pending`),
		).resolves.toEqual(pendingBefore);
		await adopt(address(schema, databaseId, 'blocked'));
		await leaveOpenClaim(address(schema, databaseId, 'blocked'), true);
		await pool.query(
			`INSERT INTO ${quote(schema)}.blocked VALUES (2, 'blocked')`,
		);
		const blockedBefore = await pool.query(
			`SELECT * FROM ${quote(schema)}.blocked`,
		);
		await expect(
			runRelease('blocked', { db: process.env.DATABASE_URL!, schema }),
		).resolves.toMatchObject({
			outcome: 'release-refused',
			address: address(schema, databaseId, 'blocked'),
			detail: REFUSAL_VOCABULARY['ERR-08'].cause,
			refusal: {
				code: 'ERR-08',
				state: 'managed',
				...REFUSAL_VOCABULARY['ERR-08'],
			},
		});
		await expect(
			pool.query(`SELECT * FROM ${quote(schema)}.blocked`),
		).resolves.toEqual(blockedBefore);
		await adopt(address(schema, databaseId, 'other_controller'));
		await pool.query(
			`INSERT INTO ${quote(schema)}.other_controller VALUES (3, 'other')`,
		);
		const otherControllerBefore = await pool.query(
			`SELECT * FROM ${quote(schema)}.other_controller`,
		);
		await pool.query(
			`ALTER TABLE ${quote(schema)}.dbsp_ledger_event DISABLE TRIGGER ALL; UPDATE ${quote(schema)}.dbsp_ledger_event SET controller = 'dbsp_other_controller' WHERE address_name = 'other_controller'; ALTER TABLE ${quote(schema)}.dbsp_ledger_event ENABLE TRIGGER ALL`,
		);
		await expect(
			runRelease('other_controller', { db: process.env.DATABASE_URL!, schema }),
		).resolves.toMatchObject({
			outcome: 'release-refused',
			address: address(schema, databaseId, 'other_controller'),
			detail: REFUSAL_VOCABULARY['ERR-05'].cause,
			refusal: {
				code: 'ERR-05',
				state: 'managed',
				...REFUSAL_VOCABULARY['ERR-05'],
			},
		});
		await expect(
			pool.query(`SELECT * FROM ${quote(schema)}.other_controller`),
		).resolves.toEqual(otherControllerBefore);
		await adopt(address(schema, databaseId, 'lineage'));
		await pool.query(
			`INSERT INTO ${quote(schema)}.lineage VALUES (4, 'lineage')`,
		);
		const lineageBefore = await pool.query(
			`SELECT * FROM ${quote(schema)}.lineage`,
		);
		await pool.query(
			`UPDATE ${quote(schema)}.dbsp_ledger_identity SET database_oid = 'lineage-mismatch'`,
		);
		await expect(
			runRelease('lineage', { db: process.env.DATABASE_URL!, schema }),
		).resolves.toMatchObject({
			outcome: 'release-refused',
			address: address(schema, databaseId, 'lineage'),
			detail: REFUSAL_VOCABULARY['ERR-06'].cause,
			refusal: {
				code: 'ERR-06',
				state: 'unknown',
				...REFUSAL_VOCABULARY['ERR-06'],
			},
		});
		await expect(
			pool.query(`SELECT * FROM ${quote(schema)}.lineage`),
		).resolves.toEqual(lineageBefore);
		await pool.query(
			`UPDATE ${quote(schema)}.dbsp_ledger_identity SET database_oid = (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database())`,
		);
		await pool.query(
			`INSERT INTO ${quote(schema)}.released VALUES (7, 'keep')`,
		);
		await adopt(address(schema, databaseId, 'released'));
		const before = await pool.query(`SELECT * FROM ${quote(schema)}.released`);
		await expect(
			runRelease('released', { db: process.env.DATABASE_URL!, schema }),
		).resolves.toEqual({ outcome: 'released' });
		await expect(
			pool.query(`SELECT * FROM ${quote(schema)}.released`),
		).resolves.toEqual(before);
		const released = await runInspect('released', {
			db: process.env.DATABASE_URL!,
			schema,
		});
		const neverSeen = await runInspect('never_seen', {
			db: process.env.DATABASE_URL!,
			schema,
		});
		expect(released.projection).toMatchObject({
			stableState: 'unknown',
			events: expect.arrayContaining([
				expect.objectContaining({ eventKind: 'released' }),
			]),
		});
		expect(neverSeen.projection).toMatchObject({ stableState: 'unknown' });
	});

	it('SC-61 / OBL-AUTH8 declaration: replacement requires a reviewed name, then retires and creates under two claims and tokens', async () => {
		const { pool, database: databaseId, schemas: names } = await fixture();
		const schema = names[0]!;
		await pool.query(`CREATE TABLE ${quote(schema)}.replace_me (id integer)`);
		await adopt(address(schema, databaseId, 'replace_me'));
		const plan = await planFor({
			schema,
			table: 'replace_me',
			state: 'replace',
		});
		const reviewed = generatorPlan(plan);
		expect(reviewed.plan.generator.changes).toContainEqual(
			expect.objectContaining({
				kind: 'replace_table',
				table: 'replace_me',
				details:
					'Replace table "replace_me" by reviewed retirement then creation: DROP TABLE then CREATE TABLE from the declaration, keeping nothing the declaration does not hold (grants, undeclared objects)',
			}),
		);
		await expect(applyReviewedReplacement(reviewed, schema)).resolves.toEqual({
			outcome: 'destructive-authority-refused',
			detail:
				'replacement requires a named --replace selector from the reviewed plan',
			refusal: {
				withheldAuthority: 'destructive declaration authority',
				address: expect.objectContaining({ kind: 'table', name: 'replace_me' }),
				state: 'managed',
			},
		});
		await expect(
			applyReviewedReplacement(reviewed, schema, {
				replaces: ['other_table'],
				accepts: true,
			}),
		).resolves.toEqual({
			outcome: 'destructive-authority-refused',
			detail: 'replacement other_table was not requested by the reviewed plan',
			refusal: {
				withheldAuthority: 'destructive declaration authority',
			},
		});
		await expect(
			applyReviewedReplacement(reviewed, schema, {
				replaces: ['replace_me'],
			}),
		).resolves.toMatchObject({
			outcome: 'destructive-authority-refused',
			detail: 'operator acceptance is absent',
			refusal: {
				withheldAuthority: 'destructive operator acceptance authority',
			},
		});
		await expect(
			applyReviewedReplacement(reviewed, schema, {
				replaces: ['replace_me'],
				accepts: true,
			}),
		).resolves.toEqual({ outcome: 'completed' });
		await expect(
			pool.query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'replace_me' AND event_kind IN ('retire-intent', 'intent')`,
			),
		).resolves.toMatchObject({
			rows: [{ event_kind: 'retire-intent' }, { event_kind: 'intent' }],
		});
		await expect(
			pool.query(
				`SELECT count(DISTINCT event_id) FILTER (WHERE event_kind IN ('retire-intent', 'intent'))::int AS tokens FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'replace_me'`,
			),
		).resolves.toMatchObject({ rows: [{ tokens: 2 }] });
		const lifecycle = await pool.query<{
			event_id: string;
			event_kind: string;
			predecessor: string | null;
		}>(
			`SELECT event_id, event_kind, predecessor FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'replace_me'`,
		);
		const children = new Map<string, string[]>();
		for (const event of lifecycle.rows) {
			if (event.predecessor === null) continue;
			const members = children.get(event.predecessor) ?? [];
			members.push(event.event_id);
			children.set(event.predecessor, members);
		}
		expect(
			[...children.values()].every((members) => members.length === 1),
		).toBe(true);
		const roots = lifecycle.rows.filter((event) => event.predecessor === null);
		expect(roots).toHaveLength(1);
		const ordered = [] as typeof lifecycle.rows;
		let current = roots[0];
		while (current) {
			ordered.push(current);
			const [child] = children.get(current.event_id) ?? [];
			current = child
				? lifecycle.rows.find((event) => event.event_id === child)
				: undefined;
		}
		expect(ordered).toHaveLength(lifecycle.rows.length);
		expect(ordered.map((event) => event.event_kind)).toEqual([
			'adopt-intent',
			'adopt',
			'retire-intent',
			'executing',
			'absent',
			'intent',
			'observed',
		]);
	});

	it.each(['managed', 'unknown'] as const)(
		'names the first table to replace in a refusal, not the first object of the plan, with the state %s (#1782)',
		async (state) => {
			const { pool, database: databaseId, schemas: names } = await fixture();
			const schema = names[0]!;
			const file = `${process.cwd()}/.unit13-${unique('replace-second')}.mjs`;
			schemaFiles.push(file);
			const declare = (text: string) =>
				writeFile(
					file,
					`import { schema } from '@dbsp/core';\nexport default schema(${text});\n`,
				);
			const apply = () =>
				runNoArgumentApply(
					{
						db: process.env.DATABASE_URL!,
						schemaFile: file,
						schema,
						yes: true,
					},
					async () => true,
					(runId, options) => runApply(runId, options, pool),
				);
			const tables =
				"replace_me: { id: 'integer' }, replace_too: { id: 'integer' }";
			for (const name of ['replace_me', 'replace_too']) {
				await pool.query(`CREATE TABLE ${quote(schema)}.${name} (id integer)`);
				// Only one of the two is managed.
				if ((state === 'managed') === (name === 'replace_me'))
					await adopt(address(schema, databaseId, name));
			}
			await declare(
				`{ added: { id: 'integer' }, ${tables} }, { replace_me: { replace: true }, replace_too: { replace: true } }`,
			);
			const planned = await runGeneratorPlan({
				db: process.env.DATABASE_URL!,
				schema,
				schemaFile: file,
			});
			generatorSchemaFiles.set(planned, file);
			const reviewed = generatorPlan(planned);
			expect(
				(reviewed.plan.steps[0] as { address?: LedgerAddress }).address?.name,
			).toBe('added');
			const result = await apply();
			if (!('result' in result)) throw new Error(result.outcome);
			expect(result.result).toMatchObject({
				outcome: 'destructive-authority-refused',
				refusal: {
					address: { kind: 'table', schema, name: 'replace_me' },
					refusal: {
						state,
						withheldAuthority: 'destructive declaration authority',
					},
				},
			});
			const printed = formatApplyHuman(result.result).split('\n');
			expect(printed[2]).toMatch(/^address: \{.*"name":"replace_me"/);
			expect(printed).toContain(`state: ${state}`);
		},
	);

	describe('the replacement of a table with row-level security', () => {
		/** A managed table with one row, and an apply of its declared replacement. */
		const replaceable = async (entry?: string, secured = 'replace_me') => {
			const other = unique('unit13_other');
			const {
				pool,
				database: databaseId,
				schemas: names,
			} = await fixture(unique('unit13'), other);
			const schema = names[0]!;
			// A replaced table without row-level security comes first, and a table of
			// the same name in another schema has it.
			const first = `${quote(schema)}.${quote('first_one')}`;
			await pool.query(`CREATE TABLE ${first} (id integer)`);
			await pool.query(`INSERT INTO ${first} VALUES (1)`);
			await adopt(address(schema, databaseId, 'first_one'));
			await pool.query(`CREATE TABLE ${quote(other)}.replace_me (id integer)`);
			await pool.query(
				`ALTER TABLE ${quote(other)}.replace_me ENABLE ROW LEVEL SECURITY`,
			);
			const table = `${quote(schema)}.${quote('replace_me')}`;
			await pool.query(`CREATE TABLE ${table} (id integer)`);
			await pool.query(`INSERT INTO ${table} VALUES (1)`);
			await adopt(address(schema, databaseId, 'replace_me'));
			const file = `${process.cwd()}/.unit13-${unique('replace-secured')}.mjs`;
			schemaFiles.push(file);
			const declared =
				"schema({ added: { id: 'integer' }, first_one: { id: 'integer' }, replace_me: { id: 'integer' } }, { first_one: { replace: true }, replace_me: { replace: true } })";
			await writeFile(
				file,
				`import { schema } from '@dbsp/core';\nimport { withRowSecurity } from '@dbsp/adapter-pgsql';\nexport default ${entry === undefined ? declared : `withRowSecurity(${declared}, { ${secured}: ${entry} })`};\n`,
			);
			const input = { db: process.env.DATABASE_URL!, schemaFile: file, schema };
			const enable = () =>
				pool.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
			return {
				schema,
				enable,
				policy: () =>
					pool.query(`CREATE POLICY tenant_rows ON ${table} USING (id = 1)`),
				disable: () =>
					pool.query(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`),
				preview: () => runGeneratorPlan({ ...input, dryRun: true }),
				apply: (beforeExecution?: () => Promise<unknown>) =>
					runNoArgumentApply(
						{ ...input, yes: true, replace: ['first_one', 'replace_me'] },
						async () => true,
						async (runId, options) => {
							await beforeExecution?.();
							return runApply(
								runId,
								{
									...options,
									accept: [
										...(options.accept ?? []),
										`destructive-plan-accepted:${options.planDigest}`,
									],
								},
								pool,
							);
						},
					),
				state: async () =>
					(
						await pool.query(
							`SELECT relrowsecurity AS secured, (SELECT count(*)::int FROM ${table}) AS rows,
							        (SELECT count(*)::int FROM ${first}) AS "firstRows", to_regclass($1) IS NOT NULL AS added,
							        ARRAY(SELECT polname || ' ' || pg_get_expr(polqual, polrelid) FROM pg_policy WHERE polrelid = pg_class.oid) AS policies
							   FROM pg_class WHERE oid = $2::regclass`,
							[`${quote(schema)}.added`, table],
						)
					).rows[0],
				detail: `table ${table} cannot be replaced: its row-level security is on in the database and the schema does not declare it, and the replacement would create the table again with row-level security off. Remove replace: true to keep the table, or, if it has no policy and every row may be open, declare its row-level security with enabled: false`,
			};
		};
		const refused = (detail: string, outcome: string) => ({
			result: {
				result: {
					outcome,
					detail,
					refusal: {
						withheldAuthority: 'destructive containment authority',
						address: { kind: 'table', name: 'replace_me' },
					},
				},
			},
		});

		// A table declared off does not answer for another one.
		const undeclared = [
			{ other: 'not declared', entry: undefined },
			{ other: 'declared off', entry: '{ enabled: false, policies: [] }' },
		];

		it.each(undeclared)(
			'is refused by the plan when the schema does not declare it, the first table $other',
			async ({ entry }) => {
				const table = await replaceable(entry, 'first_one');
				await table.enable();
				const message = `generator planning refuses replacement replace_me: ${table.detail}`;
				await expect(table.preview()).rejects.toThrow(new Error(message));
				await expect(table.apply()).rejects.toThrow(new Error(message));
				expect(await table.state()).toEqual({
					secured: true,
					rows: 1,
					firstRows: 1,
					added: false,
					policies: [],
				});
			},
		);

		it('goes on when the schema declares it off', async () => {
			const table = await replaceable('{ enabled: false, policies: [] }');
			await table.enable();
			await expect(table.apply()).resolves.toMatchObject({
				result: { result: { outcome: 'completed' } },
			});
			expect(await table.state()).toEqual({
				secured: false,
				rows: 0,
				firstRows: 0,
				added: true,
				policies: [],
			});
		});

		it.each([true, false])(
			'is refused when the schema declares it off and the table has a policy, on in the database: %s',
			async (secured) => {
				const table = await replaceable('{ enabled: false, policies: [] }');
				if (secured) await table.enable();
				await table.policy();
				await expect(table.apply()).resolves.toMatchObject({
					result: {
						result: {
							outcome: 'partially-applied',
							detail: `containment closure is undecidable: undecidable: unhandled catalogue class pg_policy for policy tenant_rows on table ${table.schema}.replace_me`,
							refusal: {
								withheldAuthority: 'destructive containment authority',
							},
						},
					},
				});
				expect(await table.state()).toEqual({
					secured,
					rows: 1,
					firstRows: 0,
					added: true,
					policies: ['tenant_rows (id = 1)'],
				});
			},
		);

		it.each(undeclared)(
			'is refused before the first step when it was turned on after the plan, the first table $other',
			async ({ entry }) => {
				const table = await replaceable(entry, 'first_one');
				await expect(table.apply(table.enable)).resolves.toMatchObject(
					refused(table.detail, 'destructive-authority-refused'),
				);
				expect(await table.state()).toEqual({
					secured: true,
					rows: 1,
					firstRows: 1,
					added: false,
					policies: [],
				});
			},
		);

		it('is refused when it is turned on during the run', async () => {
			const table = await replaceable();
			let reached = 0;
			reviewedRunObserver = async (point) => {
				if (point !== 'post-lock-integrity-before-append') return;
				reached += 1;
				if (reached === 2) await table.enable();
			};
			try {
				await expect(table.apply()).resolves.toMatchObject(
					refused(table.detail, 'partially-applied'),
				);
			} finally {
				reviewedRunObserver = undefined;
			}
			expect(await table.state()).toEqual({
				secured: true,
				rows: 1,
				firstRows: 0,
				added: true,
				policies: [],
			});
		});

		it('goes on once row-level security is off', async () => {
			const table = await replaceable();
			await table.enable();
			await table.disable();
			await expect(table.apply()).resolves.toMatchObject({
				result: { result: { outcome: 'completed' } },
			});
			expect(await table.state()).toEqual({
				secured: false,
				rows: 0,
				firstRows: 0,
				added: true,
				policies: [],
			});
		});
	});

	it('creates a replaced table again with a default that takes its numbers from the declared sequence', async () => {
		const { pool, database: databaseId, schemas: names } = await fixture();
		const schema = names[0]!;
		const at = (sql: string) => sql.replaceAll('$S', quote(schema));
		for (const sql of [
			'CREATE SEQUENCE $S.badge_no START 41',
			`CREATE TABLE $S.replace_me (id integer NOT NULL, badge bigint NOT NULL DEFAULT nextval('$S.badge_no'::regclass))`,
			'INSERT INTO $S.replace_me (id) VALUES (1)',
		])
			await pool.query(at(sql));
		await adopt(address(schema, databaseId, 'replace_me'));
		const file = `${process.cwd()}/.unit13-${unique('replace-sequence')}.mjs`;
		await writeFile(
			file,
			`import { schema } from '@dbsp/core';
export const dbCasing = 'snake_case';
export default schema(
  { replace_me: { id: 'integer', badge: { type: 'bigint', default: { sequence: 'badgeNo' } } } },
  { replace_me: { replace: true } },
  undefined,
  { sequences: { badgeNo: { startWith: '41' } } },
);
`,
		);
		schemaFiles.push(file);
		const plan = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile: file,
		});
		generatorSchemaFiles.set(plan, file);
		const reviewed = generatorPlan(plan);
		expect(reviewed.plan.generator.changes.map(({ kind }) => kind)).toEqual([
			'replace_table',
		]);
		await expect(
			applyReviewedReplacement(reviewed, schema, {
				replaces: ['replace_me'],
				accepts: true,
			}),
		).resolves.toEqual({ outcome: 'completed' });
		// Neither the creation nor its check takes a number.
		await expect(
			pool.query(at('SELECT last_value::text, is_called FROM $S.badge_no')),
		).resolves.toMatchObject({ rows: [{ last_value: '41', is_called: true }] });
		await pool.query(at('INSERT INTO $S.replace_me (id) VALUES (2)'));
		await expect(
			pool.query(at('SELECT id, badge::text FROM $S.replace_me')),
		).resolves.toMatchObject({ rows: [{ id: 2, badge: '42' }] });
	});

	it('creates a declared sequence, then sets the default that takes its numbers from it', async () => {
		const { pool, database: databaseId, schemas: names } = await fixture();
		const schema = names[0]!;
		const at = (sql: string) => sql.replaceAll('$S', quote(schema));
		for (const sql of [
			'CREATE SEQUENCE $S.first_no',
			`CREATE TABLE $S.people (id integer CONSTRAINT pk_people PRIMARY KEY, badge bigint DEFAULT nextval('$S.first_no'::regclass))`,
		])
			await pool.query(at(sql));
		await adopt(address(schema, databaseId, 'people'));
		const file = `${process.cwd()}/.unit13-${unique('default-sequence')}.mjs`;
		await writeFile(
			file,
			`import { schema } from '@dbsp/core';
export const dbCasing = 'snake_case';
export default schema(
  { people: { id: 'integer', badge: { type: 'bigint', nullable: true, default: { sequence: 'secondNo' } } } },
  undefined,
  undefined,
  { sequences: { firstNo: {}, secondNo: { startWith: '7' } } },
);
`,
		);
		schemaFiles.push(file);
		const plan = await runGeneratorPlan({
			db: process.env.DATABASE_URL!,
			schema,
			schemaFile: file,
		});
		generatorSchemaFiles.set(plan, file);
		const reviewed = generatorPlan(plan);
		expect(reviewed.plan.generator.changes.map(({ kind }) => kind)).toEqual([
			'create_sequence',
			'alter_column_default',
		]);
		// The instruction and the check of the result name the same sequence.
		const expression = `nextval('${quote(schema)}."second_no"'::regclass)`;
		expect(reviewed.plan).toMatchObject({
			steps: [
				{},
				{
					statementBundle: {
						statements: [
							{
								sql: `ALTER TABLE ${quote(schema)}."people" ALTER COLUMN "badge" SET DEFAULT ${expression};`,
							},
						],
					},
					expectedDeclaration: {
						value: {
							declaration: {
								column: { default: { defaultExpression: { sql: expression } } },
							},
						},
					},
				},
			],
		});
		await expect(
			applyReviewedReplacement(reviewed, schema, { accepts: true }),
		).resolves.toEqual({ outcome: 'completed' });
		await expect(
			pool.query(at('SELECT last_value::text, is_called FROM $S.second_no')),
		).resolves.toMatchObject({ rows: [{ last_value: '7', is_called: false }] });
		await pool.query(at('INSERT INTO $S.people (id) VALUES (1)'));
		await expect(
			pool.query(at('SELECT id, badge::text FROM $S.people')),
		).resolves.toMatchObject({ rows: [{ id: 1, badge: '7' }] });
	});

	it('SC-62: an out-of-band SET SCHEMA is drift in both reviewed scopes and neither adoption proceeds while the source claim stands', async () => {
		const source = unique('source');
		const target = unique('target');
		const { pool, database: databaseId } = await fixture(source, target);
		await pool.query(
			`CREATE TABLE ${quote(source)}.moved (id integer PRIMARY KEY)`,
		);
		const sourcePlan = await planFor({
			schema: source,
			table: 'moved',
			state: 'adopt',
		});
		const targetPlan = await planFor({
			schema: target,
			table: 'moved',
			state: 'adopt',
		});
		await leaveOpenClaim(address(source, databaseId, 'moved'));
		await pool.query(
			`ALTER TABLE ${quote(source)}.moved SET SCHEMA ${quote(target)}`,
		);
		const reviewedSource = generatorPlan(sourcePlan);
		const reviewedTarget = generatorPlan(targetPlan);
		expect(reviewedSource.plan.generator.changes).toContainEqual(
			expect.objectContaining({ kind: 'adopt_table', table: 'moved' }),
		);
		expect(reviewedTarget.plan.generator.changes).toContainEqual(
			expect.objectContaining({ kind: 'adoption_refused', table: 'moved' }),
		);
		await expect(applyReviewedGenerator(reviewedSource)).resolves.toMatchObject(
			{
				outcome: 'adoption-refused',
				detail: expect.stringContaining('shape mismatch'),
			},
		);
		await expect(applyReviewedGenerator(reviewedTarget)).resolves.toMatchObject(
			{
				outcome: 'adoption-refused',
				detail: expect.stringContaining('shape mismatch'),
			},
		);
		// Both reviewed scopes retain their pre-move refusal; the source claim is
		// still open, and neither scope may append an adoption while the drift is
		// unresolved.
		await expect(
			pool.query(
				`SELECT count(*) FILTER (WHERE event_kind = 'adopt')::int AS adopted, count(*) FILTER (WHERE event_kind = 'intent')::int AS open_claims FROM ${quote(source)}.dbsp_ledger_event WHERE address_name = 'moved'`,
			),
		).resolves.toMatchObject({ rows: [{ adopted: 0, open_claims: 1 }] });
		await expect(
			pool.query(
				`SELECT count(*)::int AS adopted FROM ${quote(target)}.dbsp_ledger_event WHERE address_name = 'moved' AND event_kind = 'adopt'`,
			),
		).resolves.toMatchObject({ rows: [{ adopted: 0 }] });
	});
});
