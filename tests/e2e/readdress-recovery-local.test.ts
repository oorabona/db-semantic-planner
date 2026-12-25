/** Unit 12: one shared PostgreSQL container, isolated schemas and pair recovery. */

import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import type { SchemaChange } from '@dbsp/adapter-pgsql';
import {
	acquirePgLedgerLocks,
	createPgGeneratedManagedStep,
	createPgPhysicalModel,
	createPgTransitionRunPersister,
	generatedPostconditionForChange,
	migratePg,
	readPgCatalogueIdentity,
	readPgLedgerAddressChain,
	readPgLedgerReservationsForExecution,
	recoverPgReaddressPair,
	renderPgTableReaddressStatements,
	runPgReinitializePreflight,
} from '@dbsp/adapter-pgsql';
import {
	appendPgLedgerResolution,
	migratePgInternal,
	recoverPgAdmittedReaddressPair,
} from '@dbsp/adapter-pgsql/internal';
import { schema as declareSchema } from '@dbsp/core';
import { projectLedgerChain, transitionPlanDigest } from '@dbsp/core/internal';
import type {
	LedgerAddress,
	LedgerClaimKind,
	ModelIR,
	TableIR,
	TableReaddressDeclaration,
} from '@dbsp/types';
import type { LedgerReservationRow } from '@dbsp/types/internal';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
	applyCommand,
	runApply,
	runNoArgumentApply,
} from '../../packages/cli/src/commands/apply.js';
import type { GeneratorDurablePlan } from '../../packages/cli/src/commands/generator-plan.js';
import { runInspect } from '../../packages/cli/src/commands/inspect.js';
import { loadSchema } from '../../packages/cli/src/utils/schema-loader.js';
import { openFixtureOutcomeClaim } from './outcome-claim-fixture.js';
import { dropSchema, getTestPool } from './testkit/index.js';

const schemas: string[] = [];

function quote(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function unique(subject: string): string {
	return `${subject}_${randomUUID().replaceAll('-', '')}`;
}

async function database(): Promise<string> {
	const pool = await getTestPool();
	const result = await pool.query('SELECT current_database() AS database');
	return String(result.rows[0]?.database);
}

function address(
	schema: string,
	databaseId: string,
	name: string,
	kind: LedgerAddress['kind'] = 'table',
	parent?: LedgerAddress,
): LedgerAddress {
	return {
		scope: 'schema',
		engine: 'postgresql',
		database: databaseId,
		schema,
		kind,
		name,
		...(parent === undefined ? {} : { parent }),
	};
}

function reservation(
	value: LedgerAddress,
	executionId: string,
	pairId: string,
	rootClaimId: string,
): LedgerReservationRow {
	return {
		address: value,
		claimKind: 'readdress-intent',
		executionId,
		pairId,
		rootClaimId,
		homeLedger: { scope: 'schema', schema: value.schema! },
	};
}

/** The persisted re-address test producer mirrors the declared ModelIR shape. */
function readdressTable(name: string): TableIR {
	return {
		name,
		columns: [
			{ name: 'id', type: 'bigint', nullable: false, identity: 'byDefault' },
			{
				name: 'payload',
				type: 'text',
				originalDbType: 'bytea',
				nullable: false,
			},
		],
		primaryKey: ['id'],
		foreignKeys: [],
		indexes: [],
	};
}

async function admitFixtureOutcomeClaim(input: {
	readonly claimId: string;
	readonly address: LedgerAddress;
	readonly claimKind: LedgerClaimKind;
	readonly statements: readonly string[];
	readonly executionId?: string;
	readonly pairId?: string;
	readonly rootClaimId?: string;
}): Promise<void> {
	const pool = await getTestPool();
	const rootClaimId = input.rootClaimId ?? input.claimId;
	const admission = await openFixtureOutcomeClaim(pool, {
		claimId: input.claimId,
		address: input.address,
		claimKind: input.claimKind,
		statements: input.statements,
		...(input.pairId === undefined ? {} : { pairId: input.pairId }),
		reservations: [
			{
				address: input.address,
				claimKind: input.claimKind,
				executionId: input.executionId ?? input.claimId,
				rootClaimId,
				...(input.pairId === undefined ? {} : { pairId: input.pairId }),
				homeLedger: { scope: 'schema', schema: input.address.schema! },
			},
		],
	});
	if (admission.kind !== 'admitted-outcome-claim')
		throw new Error(admission.reason);
}

function requireCompleted<T extends { readonly outcome: string }>(
	result: T,
): asserts result is T & {
	readonly outcome: 'completed';
	readonly pairId: string;
} {
	if (result.outcome !== 'completed')
		throw new Error(
			`expected re-address to complete; received ${JSON.stringify(result)}`,
		);
}

async function fixture(): Promise<{ schema: string; database: string }> {
	const schema = unique('readdress');
	const pool = await getTestPool();
	// dbsp_meta is shared by the container; every scenario starts with no run journal.
	await pool.query('DROP SCHEMA IF EXISTS dbsp_meta CASCADE');
	await pool.query(`CREATE SCHEMA ${quote(schema)}`);
	const databaseId = await database();
	const preflight = await runPgReinitializePreflight({
		pool,
		schemas: [schema],
		declarations: {
			version: 1,
			digest: `readdress-${schema}`,
			declarations: [],
		},
		writeAdoptionFile: async () => {},
	});
	if (preflight.scopes.some((scope) => scope.outcome === 'failed'))
		throw new Error('fixture could not initialize the schema ledger');
	schemas.push(schema);
	return { schema, database: databaseId };
}

async function adopt(value: LedgerAddress): Promise<void> {
	const pool = await getTestPool();
	const claimId = `adopt:${value.kind}:${value.name}:${randomUUID()}`;
	await admitFixtureOutcomeClaim({
		claimId,
		address: value,
		claimKind: 'adopt-intent',
		statements: ['SELECT 1'],
	});
	const live = await readPgCatalogueIdentity(pool, value);
	if (!live?.catalogueIdentity) throw new Error(`cannot adopt ${value.name}`);
	await appendPgLedgerResolution(
		pool,
		{ scope: 'schema', schema: value.schema! },
		{
			eventId: `${claimId}:adopted`,
			address: value,
			eventKind: 'adopt',
			predecessor: claimId,
			catalogueIdentity: live.catalogueIdentity,
			observed: {
				value: { subject: value.name },
				digest: `adopt:${value.name}`,
			},
		},
		claimId,
		[{ address: value }],
	);
}

async function createManagedTable(
	schema: string,
	databaseId: string,
	name: string,
): Promise<readonly LedgerAddress[]> {
	const pool = await getTestPool();
	await pool.query(
		`CREATE TABLE ${quote(schema)}.${quote(name)} (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, payload bytea NOT NULL)`,
	);
	const table = address(schema, databaseId, name);
	const members = [
		table,
		address(schema, databaseId, 'id', 'column', table),
		address(schema, databaseId, 'payload', 'column', table),
		address(schema, databaseId, `${name}_pkey`, 'index', table),
		address(schema, databaseId, `${name}_pkey`, 'constraint', table),
		address(schema, databaseId, `${name}_id_seq`, 'sequence', table),
	];
	for (const member of members) await adopt(member);
	return members;
}

/**
 * Persist the exact paired lifecycle step, then execute it through apply.
 * No E2E driver mints a lifecycle witness or calls the readdress executor.
 */
async function applyPersistedReaddress(input: {
	readonly database: string;
	readonly targetSchema: string;
	readonly declaration: TableReaddressDeclaration;
	readonly corruptPersistedMaterial?: 'substitute-step' | 'remove-steps';
	/** The declared target table; the bytea fixture table by default. */
	readonly table?: TableIR;
}) {
	const pool = await getTestPool();
	const sourceName = input.declaration.from.name;
	const change: SchemaChange = {
		kind: 'readdress_table',
		table: sourceName,
		destructive: false,
		details: `readdress ${sourceName}`,
		meta: {
			readdress: input.declaration,
			table: input.table ?? readdressTable(input.declaration.to.name),
		},
	};
	const step = createPgGeneratedManagedStep({
		change,
		database: input.database,
		schema: input.targetSchema,
		stepKey: 'generator:0',
		order: 0,
		statements: renderPgTableReaddressStatements(
			address(
				input.declaration.from.schema ?? input.targetSchema,
				input.declaration.from.database ?? input.database,
				input.declaration.from.name,
			),
			address(
				input.declaration.to.schema ?? input.targetSchema,
				input.declaration.to.database ?? input.database,
				input.declaration.to.name,
			),
		),
	});
	const expectedDeclaration = generatedPostconditionForChange({
		change,
		schema: input.targetSchema,
	});
	if (expectedDeclaration === undefined)
		throw new Error('fixture expected a readdress table postcondition');
	expect(step.expectedDeclaration).toEqual(expectedDeclaration);
	Object.assign(step, {
		classification: 'paired-readdress',
		claimKind: 'readdress-intent',
		selection: { kind: 'readdress', selector: `table:${sourceName}` },
		lifecycle: { kind: 'readdress', declaration: input.declaration },
	});
	const plan = {
		observations: [],
		claims: [],
		assumptions: [],
		preconditions: [],
		segments: [],
		steps: [step],
		postconditions: [],
		generator: {
			kind: 'schema-differ-generator',
			planningSchema: input.targetSchema,
			changes: [
				{
					kind: 'readdress_table',
					table: sourceName,
					classification: 'paired-readdress',
					details: `readdress ${sourceName}`,
					statements: [],
					readdress: input.declaration,
				},
			],
		},
	} as unknown as GeneratorDurablePlan;
	const runId = unique('persisted-readdress');
	const planDigest = transitionPlanDigest(plan);
	await createPgTransitionRunPersister(pool).persist(
		{
			runId,
			planDigest,
			targetContextDigest: `fixture:${input.database}:${input.targetSchema}`,
			databaseId: input.database,
			coreVersion: 'readdress-e2e',
			startedAt: new Date().toISOString(),
			replayability: 'replayable',
		},
		plan as never,
	);
	if (input.corruptPersistedMaterial === 'substitute-step')
		await pool.query(
			`UPDATE dbsp_meta.dbsp_transition_run_plan SET plan = jsonb_set(plan, '{steps,0,statementBundle}', '{"statements":["SELECT 0"]}'::jsonb) WHERE run_id = $1`,
			[runId],
		);
	if (input.corruptPersistedMaterial === 'remove-steps')
		await pool.query(
			`UPDATE dbsp_meta.dbsp_transition_run_plan SET plan = plan - 'steps' WHERE run_id = $1`,
			[runId],
		);
	const applied = await runApply(
		runId,
		{ db: process.env.DATABASE_URL!, planDigest },
		pool,
	);
	if (!('result' in applied))
		throw new Error(
			`apply did not execute persisted readdress: ${applied.outcome}`,
		);
	if (input.corruptPersistedMaterial !== undefined) return applied;
	return applied.result as unknown as {
		readonly outcome: string;
		readonly detail?: string;
		readonly pairId?: string;
	};
}

async function appendInterruptedPair(input: {
	readonly source: LedgerAddress;
	readonly target: LedgerAddress;
	readonly executionId: string;
	readonly pairId: string;
	/** A real table closure may place children before the declared table root. */
	readonly members?: readonly {
		readonly source: LedgerAddress;
		readonly target: LedgerAddress;
	}[];
}): Promise<readonly LedgerReservationRow[]> {
	const rows: LedgerReservationRow[] = [];
	for (const member of input.members ?? [input]) {
		for (const [side, value] of [
			['source', member.source],
			['target', member.target],
		] as const) {
			const rootClaimId = `dbsp.readdress.${input.pairId}.${side}.${value.kind}.${randomUUID().replaceAll('-', '')}`;
			const row = reservation(
				value,
				input.executionId,
				input.pairId,
				rootClaimId,
			);
			await admitFixtureOutcomeClaim({
				claimId: rootClaimId,
				address: value,
				claimKind: 'readdress-intent',
				pairId: input.pairId,
				executionId: input.executionId,
				statements: renderPgTableReaddressStatements(
					input.source,
					input.target,
				),
			});
			rows.push(row);
		}
	}
	return rows;
}

afterEach(async () => {
	const pool = await getTestPool();
	await pool.query('DROP SCHEMA IF EXISTS dbsp_meta CASCADE');
	while (schemas.length) await dropSchema(schemas.pop()!);
});
afterAll(async () => {
	while (schemas.length) await dropSchema(schemas.pop()!);
});

describe('unit 12 re-address recovery (SC-53…58)', {
	concurrent: false,
}, () => {
	it('OBL-LOCK3: severing a paired recovery append acknowledgement reports ambiguity and leaves the durable refusals inspectable', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'ambiguous_pair_source');
		const rows = await appendInterruptedPair({
			source: address(schema, databaseId, 'ambiguous_pair_source'),
			target: address(schema, databaseId, 'ambiguous_pair_target'),
			executionId: unique('run'),
			pairId: unique('pair'),
		});
		const pairId = rows[0]?.pairId;
		const executionId = rows[0]?.executionId;
		if (!pairId || !executionId) throw new Error('fixture pair is incomplete');
		await expect(
			recoverPgAdmittedReaddressPair(pool, {
				pairId,
				executionId,
				reservations: rows,
				assess: async () => ({
					kind: 'refused',
					reason: 'verified untouched pair',
				}),
				observer: (point) => {
					if (point === 'commit-acknowledged')
						throw new Error('simulated lost COMMIT acknowledgement');
				},
			}),
		).resolves.toMatchObject({ kind: 'outcome-transport-ambiguous' });
		for (const row of rows) {
			const chain = await readPgLedgerAddressChain(
				pool,
				row.homeLedger,
				row.address,
			);
			expect(chain.terminalMember).toMatchObject({ eventKind: 'refused' });
		}
	});

	it('resolves every paired recovery terminal under one held advisory-lock transaction', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'atomic_pair_source');
		const rows = await appendInterruptedPair({
			source: address(schema, databaseId, 'atomic_pair_source'),
			target: address(schema, databaseId, 'atomic_pair_target'),
			executionId: unique('run'),
			pairId: unique('pair'),
		});
		const pairId = rows[0]?.pairId;
		const executionId = rows[0]?.executionId;
		if (!pairId || !executionId) throw new Error('fixture pair is incomplete');
		const probe = await pool.connect();
		try {
			await expect(
				recoverPgAdmittedReaddressPair(pool, {
					pairId,
					executionId,
					reservations: rows,
					assess: async () => {
						await probe.query('BEGIN');
						try {
							const lock = await acquirePgLedgerLocks(
								probe,
								rows.map((row) => row.homeLedger),
							);
							expect(lock.kind).toBe('busy');
						} finally {
							await probe.query('ROLLBACK');
						}
						return { kind: 'refused', reason: 'verified untouched pair' };
					},
				}),
			).resolves.toMatchObject({ kind: 'refused' });
			for (const row of rows) {
				const chain = await readPgLedgerAddressChain(
					pool,
					row.homeLedger,
					row.address,
				);
				expect(chain.terminalMember).toMatchObject({ eventKind: 'refused' });
			}
		} finally {
			probe.release();
		}
	});

	it('SC-53: rename retains rows, closes the source chain, roots the target, and preserves existing bytes', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'source');
		await pool.query(
			`INSERT INTO ${quote(schema)}.source (payload) VALUES (decode('00ff', 'hex'))`,
		);
		const before = await pool.query(
			`SELECT id, encode(payload, 'hex') AS payload FROM ${quote(schema)}.source`,
		);
		const result = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: { from: { name: 'source' }, to: { name: 'renamed' } },
		});
		requireCompleted(result);
		const after = await pool.query(
			`SELECT id, encode(payload, 'hex') AS payload FROM ${quote(schema)}.renamed`,
		);
		expect(after.rows).toEqual(before.rows);
		const source = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(schema, databaseId, 'source'),
		);
		const target = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(schema, databaseId, 'renamed'),
		);
		expect(source.terminalMember?.eventKind).toBe('readdressed-to');
		expect(target.terminalMember?.eventKind).toBe('readdressed-from');
		expect(projectLedgerChain(target).kind).toBe('projected-ledger-chain');
	});

	it('re-records a reindexed index in the form a table re-address reads', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const index = { name: 'idx_source_payload', columns: ['payload'] };
		const table = { ...readdressTable('source'), indexes: [index] };
		const tables = new Map([[table.name, table]]);
		const desired: ModelIR = {
			tables,
			sequences: new Map(),
			relations: new Map(),
			getTable: (name) => tables.get(name),
			getRelation: () => undefined,
			getRelationsFrom: () => [],
			getRelationsTo: () => [],
			isAmbiguous: () => ({ ambiguous: false, options: [] }),
		};
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await pool.query(
			`REINDEX INDEX CONCURRENTLY ${quote(schema)}.${quote(index.name)}`,
		);
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'no-drift',
				applied: [],
				ledgerMaintenance: {
					rerecordedIndexes: [{ table: 'source', index: index.name }],
					unprovedIndexes: [],
				},
			},
		);
		const chain = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(
				schema,
				databaseId,
				index.name,
				'index',
				address(schema, databaseId, 'source'),
			),
		);
		const intent = chain.events.filter(
			(event) => event.eventKind === 'adopt-intent',
		);
		expect(intent.at(-1)?.declared?.value).toMatchObject({
			postconditionVersion: 3,
		});
		const result = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: { from: { name: 'source' }, to: { name: 'renamed' } },
		});
		requireCompleted(result);
		// The adopted index is tracked, so it moves with the table, its version 3
		// declaration recorded unchanged; migratePg then reads the renamed table
		// and its index without drift.
		const moved = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(
				schema,
				databaseId,
				index.name,
				'index',
				address(schema, databaseId, 'renamed'),
			),
		);
		expect(moved.terminalMember?.eventKind).toBe('readdressed-from');
		expect(moved.terminalMember?.declared).toEqual(intent.at(-1)?.declared);
		const left = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(
				schema,
				databaseId,
				index.name,
				'index',
				address(schema, databaseId, 'source'),
			),
		);
		expect(left.terminalMember?.eventKind).toBe('readdressed-to');
		const renamed = { ...readdressTable('renamed'), indexes: [index] };
		const renamedTables = new Map([[renamed.name, renamed]]);
		await expect(
			migratePgInternal(
				pool,
				{
					...desired,
					tables: renamedTables,
					getTable: (name) => renamedTables.get(name),
				},
				{ schema },
			),
		).resolves.toMatchObject({ kind: 'no-drift', applied: [] });
	});

	describe('a table a generator plan created with a creation record (#1998)', () => {
		const schemaFiles: string[] = [];
		afterEach(async () => {
			while (schemaFiles.length)
				await unlink(schemaFiles.pop()!).catch(() => {});
		});

		const columns = `{ id: { type: 'integer', primaryKey: true }, b: 'text' }`;
		const options = (name: string, indexed: boolean) =>
			indexed
				? `{ ${name}: { indexes: [{ name: '${name}_b', columns: ['b'] }] } }`
				: '{}';

		/** Plans or applies one table `name` through `dbsp apply`. */
		async function applyTable(
			schema: string,
			name: string,
			indexed: boolean,
			yes: boolean,
		) {
			const path = `${process.cwd()}/.readdress1998-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`import { schema } from '@dbsp/core';\nexport default schema({ ${name}: ${columns} }, ${options(name, indexed)});\n`,
			);
			const pool = await getTestPool();
			return runNoArgumentApply(
				{ db: process.env.DATABASE_URL!, schemaFile: path, schema, yes },
				async () => yes,
				(runId, runOptions) => runApply(runId, runOptions, pool),
			);
		}

		/** The declared table IR of `name`, as the schema module declares it. */
		function declaredTable(name: string, indexed: boolean): TableIR {
			const declared = declareSchema(
				{ [name]: { id: { type: 'integer', primaryKey: true }, b: 'text' } },
				indexed
					? { [name]: { indexes: [{ name: `${name}_b`, columns: ['b'] }] } }
					: {},
			).model.tables.get(name);
			if (declared === undefined) throw new Error(`no declared table ${name}`);
			return declared;
		}

		it.each([
			['AC5/readdress', false],
			['AC5/readdress-child', true],
		] as const)('%s: re-addresses it', async (_name, indexed) => {
			const { schema, database: databaseId } = await fixture();
			const pool = await getTestPool();
			expect((await applyTable(schema, 'source', indexed, true)).outcome).toBe(
				'completed',
			);
			const created = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address(schema, databaseId, 'source'),
			);
			expect(
				Object.keys(
					(created.events.find((event) => event.eventKind === 'intent')
						?.declared?.value ?? {}) as object,
				),
			).toEqual(['creationDigest', 'creationDigestFormat']);
			if (indexed) {
				// The index was created with its own digest.
				const child = await readPgLedgerAddressChain(
					pool,
					{ scope: 'schema', schema },
					address(
						schema,
						databaseId,
						'source_b',
						'index',
						address(schema, databaseId, 'source'),
					),
				);
				expect(
					Object.keys(
						(child.events.find((event) => event.eventKind === 'intent')
							?.declared?.value ?? {}) as object,
					),
				).toEqual(['creationDigest', 'creationDigestFormat']);
			}

			const request = {
				database: databaseId,
				targetSchema: schema,
				declaration: { from: { name: 'source' }, to: { name: 'renamed' } },
				table: declaredTable('renamed', indexed),
			} as const;
			requireCompleted(await applyPersistedReaddress(request));
			const target = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address(schema, databaseId, 'renamed'),
			);
			expect(
				target.events
					.filter((event) => event.eventKind === 'readdressed-from')
					.map((event) => event.declared?.value),
			).toEqual([{ kind: 'table', name: 'renamed' }]);
			if (indexed) {
				// The index moves with its table and records the plain declaration of an index.
				const child = await readPgLedgerAddressChain(
					pool,
					{ scope: 'schema', schema },
					address(
						schema,
						databaseId,
						'source_b',
						'index',
						address(schema, databaseId, 'renamed'),
					),
				);
				expect(
					child.events
						.filter((event) => event.eventKind === 'readdressed-from')
						.map((event) => event.declared?.value),
				).toEqual([{ kind: 'index', name: 'source_b' }]);
			}
			// Running it again finds the re-address done and appends nothing.
			expect(await applyPersistedReaddress(request)).toEqual({
				outcome: 'completed',
			});
			const repeated = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address(schema, databaseId, 'renamed'),
			);
			expect(repeated.events).toHaveLength(target.events.length);
		});

		it('AC3/renamed: keeps the catalogue answer over a table re-addressed onto the address', async () => {
			const { schema, database: databaseId } = await fixture();
			const planA = await applyTable(schema, 'renamed', false, false);
			expect(planA.outcome).toBe('confirmation-required');
			expect((await applyTable(schema, 'source', false, true)).outcome).toBe(
				'completed',
			);
			requireCompleted(
				await applyPersistedReaddress({
					database: databaseId,
					targetSchema: schema,
					declaration: { from: { name: 'source' }, to: { name: 'renamed' } },
					table: declaredTable('renamed', false),
				}),
			);

			expect(
				await runApply(
					planA.runId!,
					{ db: process.env.DATABASE_URL!, planDigest: planA.planDigest! },
					await getTestPool(),
				),
			).toEqual({
				outcome: 'completed',
				runId: planA.runId,
				result: {
					outcome: 'completed',
					unverified: [
						{ stepKey: 'generator:0', reason: 'record-without-digest' },
					],
				},
			});
		});
	});

	it('SC-54: cross-schema move carries the table, index, owned sequence, and one pair id', async () => {
		const { schema, database: databaseId } = await fixture();
		const targetSchema = unique('readdress_target');
		const pool = await getTestPool();
		await pool.query(`CREATE SCHEMA ${quote(targetSchema)}`);
		schemas.push(targetSchema);
		await runPgReinitializePreflight({
			pool,
			schemas: [targetSchema],
			declarations: { version: 1, digest: targetSchema, declarations: [] },
			writeAdoptionFile: async () => {},
		});
		await createManagedTable(schema, databaseId, 'moved');
		const result = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: {
				from: { schema, name: 'moved' },
				to: { schema: targetSchema, name: 'moved' },
			},
		});
		requireCompleted(result);
		await expect(
			pool.query('SELECT to_regclass($1) AS object', [`${targetSchema}.moved`]),
		).resolves.toMatchObject({ rows: [{ object: `${targetSchema}.moved` }] });
		await expect(
			pool.query('SELECT to_regclass($1) AS object', [
				`${targetSchema}.moved_pkey`,
			]),
		).resolves.toMatchObject({
			rows: [{ object: `${targetSchema}.moved_pkey` }],
		});
		await expect(
			pool.query('SELECT to_regclass($1) AS object', [
				`${targetSchema}.moved_id_seq`,
			]),
		).resolves.toMatchObject({
			rows: [{ object: `${targetSchema}.moved_id_seq` }],
		});
		const pairs = await pool.query(
			`SELECT DISTINCT pair_id FROM ${quote(targetSchema)}.dbsp_ledger_event WHERE pair_id IS NOT NULL`,
		);
		expect(pairs.rows).toHaveLength(1);
	});

	it('SC-55: identity mismatch and an occupied target refuse before DDL', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'identity_source');
		await pool.query(
			`DROP TABLE ${quote(schema)}.identity_source; CREATE TABLE ${quote(schema)}.identity_source (id bigint PRIMARY KEY, payload bytea NOT NULL)`,
		);
		const mismatch = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: {
				from: { name: 'identity_source' },
				to: { name: 'identity_target' },
			},
		});
		expect(mismatch).toMatchObject({
			outcome: 'readdress-refused',
			detail: expect.stringContaining('source identity mismatch'),
		});
		await expect(
			pool.query('SELECT to_regclass($1) AS object', [
				`${schema}.identity_source`,
			]),
		).resolves.toMatchObject({
			rows: [{ object: `${schema}.identity_source` }],
		});
		await createManagedTable(schema, databaseId, 'occupied_source');
		await pool.query(
			`CREATE TABLE ${quote(schema)}.occupied_target (id integer)`,
		);
		const occupied = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: {
				from: { name: 'occupied_source' },
				to: { name: 'occupied_target' },
			},
		});
		expect(occupied).toEqual({
			outcome: 'readdress-refused',
			detail: 'target occupied_target is occupied',
		});
	});

	it('OBL-LIFE1: apply refuses substituted and absent persisted readdress material before DDL', async () => {
		for (const [name, corruptPersistedMaterial, error] of [
			[
				'substituted_step',
				'substitute-step',
				'persisted generator manifest is invalid',
			],
			[
				'absent_step',
				'remove-steps',
				'dbsp transition run plan row is invalid and non-resumable',
			],
		] as const) {
			const { schema, database: databaseId } = await fixture();
			const pool = await getTestPool();
			const target = `${name}_target`;
			await createManagedTable(schema, databaseId, name);
			await expect(
				applyPersistedReaddress({
					database: databaseId,
					targetSchema: schema,
					declaration: { from: { name }, to: { name: target } },
					corruptPersistedMaterial,
				}),
			).resolves.toMatchObject({
				outcome: 'plan-digest-mismatch',
				result: {
					assessment: {
						reasons: [{ detail: expect.stringContaining(error) }],
					},
				},
			});
			await expect(
				pool.query(
					'SELECT to_regclass($1) AS source, to_regclass($2) AS target',
					[`${schema}.${name}`, `${schema}.${target}`],
				),
			).resolves.toMatchObject({
				rows: [{ source: `${schema}.${name}`, target: null }],
			});
		}
	});

	it('OBL-LIFE4: apply refuses cross-database, non-table, and escaping-dependent readdresses', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'bounded_source');
		await expect(
			applyPersistedReaddress({
				database: databaseId,
				targetSchema: schema,
				declaration: {
					from: { database: databaseId, name: 'bounded_source' },
					to: { database: 'other_database', name: 'bounded_target' },
				},
			}),
		).resolves.toMatchObject({
			outcome: 'readdress-unsupported',
			detail: 'cross-database',
		});
		await expect(
			applyPersistedReaddress({
				database: databaseId,
				targetSchema: schema,
				declaration: {
					from: { kind: 'index', name: 'bounded_source' },
					to: { kind: 'index', name: 'bounded_target' },
				},
			}),
		).resolves.toMatchObject({
			outcome: 'readdress-unsupported',
			detail: 'unsupported-kind index',
		});
		await pool.query(
			`CREATE TABLE ${quote(schema)}.bounded_escape (source_id bigint REFERENCES ${quote(schema)}.bounded_source(id))`,
		);
		await expect(
			applyPersistedReaddress({
				database: databaseId,
				targetSchema: schema,
				declaration: {
					from: { name: 'bounded_source' },
					to: { name: 'bounded_target' },
				},
			}),
		).resolves.toMatchObject({
			outcome: 'readdress-refused',
			detail: expect.stringContaining('escaping dependent'),
		});
	});

	it('SC-56: re-run is idempotent, a chainless source refuses, and an absent target chain remains appended', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'repeat_source');
		const request = {
			database: databaseId,
			targetSchema: schema,
			declaration: {
				from: { name: 'repeat_source' },
				to: { name: 'repeat_target' },
			},
		} as const;
		const initial = await applyPersistedReaddress(request);
		requireCompleted(initial);
		const beforeRepeat = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(schema, databaseId, 'repeat_target'),
		);
		// The generator reports its aggregate outcome as completed; the paired
		// lifecycle itself is a no-op, so it must append no second target claim.
		expect(await applyPersistedReaddress(request)).toEqual({
			outcome: 'completed',
		});
		const afterRepeat = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(schema, databaseId, 'repeat_target'),
		);
		expect(afterRepeat.events).toHaveLength(beforeRepeat.events.length);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.chainless_target (id integer)`,
		);
		expect(
			await applyPersistedReaddress({
				...request,
				declaration: {
					from: { name: 'chainless_source' },
					to: { name: 'chainless_target' },
				},
			}),
		).toEqual({
			outcome: 'readdress-refused',
			detail: 'source chainless_source has no complete re-address chain',
		});
		const retiredMembers = await createManagedTable(
			schema,
			databaseId,
			'retired_target',
		);
		const retired = address(schema, databaseId, 'retired_target');
		const retirements: { member: LedgerAddress; claimId: string }[] = [];
		const retirementStatements = [`DROP TABLE ${quote(schema)}.retired_target`];
		for (const member of retiredMembers) {
			const claimId = `retire:${member.kind}:${member.name}:${randomUUID()}`;
			await admitFixtureOutcomeClaim({
				claimId,
				address: member,
				claimKind: 'retire-intent',
				statements: retirementStatements,
			});
			retirements.push({ member, claimId });
		}
		await pool.query(`DROP TABLE ${quote(schema)}.retired_target`);
		for (const { member, claimId } of retirements) {
			await appendPgLedgerResolution(
				pool,
				{ scope: 'schema', schema },
				{
					eventId: `${claimId}:absent`,
					address: member,
					eventKind: 'absent',
					predecessor: claimId,
				},
				claimId,
				[{ address: member }],
			);
		}
		const prior = (
			await readPgLedgerAddressChain(pool, { scope: 'schema', schema }, retired)
		).terminalMember?.eventId;
		await createManagedTable(schema, databaseId, 'retired_source');
		const readdressed = await applyPersistedReaddress({
			...request,
			declaration: {
				from: { name: 'retired_source' },
				to: { name: 'retired_target' },
			},
		});
		requireCompleted(readdressed);
		const target = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			retired,
		);
		expect(target.events.some((event) => event.predecessor === prior)).toBe(
			true,
		);
	});

	it('SC-57: fabricated interrupted pairs classify whole closures as refused, pending, or indeterminate', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'recovery_source');
		const recoverySource = address(schema, databaseId, 'recovery_source');
		const recoveryTarget = address(schema, databaseId, 'recovery_target');
		const refusedRows = await appendInterruptedPair({
			source: recoverySource,
			target: recoveryTarget,
			executionId: unique('run'),
			pairId: unique('pair'),
		});
		expect(
			await recoverPgReaddressPair(pool, {
				pairId: refusedRows[0]!.pairId!,
				executionId: refusedRows[0]!.executionId,
				reservations: refusedRows,
			}),
		).toMatchObject({ kind: 'readdress-recovery-refused-pair' });
		const recoveredRoot = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			recoverySource,
		);
		expect(recoveredRoot.terminalMember).toMatchObject({
			address: recoverySource,
			eventKind: 'refused',
			pairId: refusedRows[0]!.pairId,
		});
		await createManagedTable(schema, databaseId, 'indeterminate_source');
		await pool.query(
			`CREATE TABLE ${quote(schema)}.indeterminate_target (id integer)`,
		);
		const indeterminateRows = await appendInterruptedPair({
			source: address(schema, databaseId, 'indeterminate_source'),
			target: address(schema, databaseId, 'indeterminate_target'),
			executionId: unique('run'),
			pairId: unique('pair'),
		});
		expect(
			await recoverPgReaddressPair(pool, {
				pairId: indeterminateRows[0]!.pairId!,
				executionId: indeterminateRows[0]!.executionId,
				reservations: indeterminateRows,
			}),
		).toMatchObject({ kind: 'readdress-recovery-indeterminate-pair' });
		for (const row of indeterminateRows) {
			const chain = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				row.address,
			);
			expect(chain.terminalMember).toMatchObject({
				eventKind: 'indeterminate',
				predecessor: row.rootClaimId,
			});
		}
		expect(
			await readPgLedgerReservationsForExecution(
				pool,
				{ scope: 'schema', schema },
				indeterminateRows[0]!.executionId,
			),
		).toHaveLength(indeterminateRows.length);
		await createManagedTable(schema, databaseId, 'pending_source');
		const pendingTarget = address(schema, databaseId, 'pending_target', 'view');
		const pendingRows = await appendInterruptedPair({
			source: address(schema, databaseId, 'pending_source'),
			target: pendingTarget,
			executionId: unique('run'),
			pairId: unique('pair'),
		});
		expect(
			await recoverPgReaddressPair(pool, {
				pairId: pendingRows[0]!.pairId!,
				executionId: pendingRows[0]!.executionId,
				reservations: pendingRows,
			}),
		).toMatchObject({ kind: 'readdress-recovery-pending-pair' });
		const inspected = await runInspect('table:pending_source', {
			db: process.env.DATABASE_URL!,
			schema,
			format: 'json',
		});
		expect(JSON.stringify(inspected)).toContain('readdressPair');
	});

	it('OBL-REC2: paired recovery over a half-applied rename reissues no DDL', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'half_applied_source');
		const rows = await appendInterruptedPair({
			source: address(schema, databaseId, 'half_applied_source'),
			target: address(schema, databaseId, 'half_applied_target'),
			executionId: unique('run'),
			pairId: unique('pair'),
		});

		// Simulate the sole physical rename having landed before the process died.
		// Recovery must classify this from the durable pair and live catalogue; it
		// must never attempt to send the rename bundle a second time.
		await pool.query(
			`ALTER TABLE ${quote(schema)}.half_applied_source RENAME TO half_applied_target`,
		);
		const statements: string[] = [];
		const captured = {
			query<Row extends Record<string, unknown> = Record<string, unknown>>(
				text: string,
				values?: readonly unknown[],
			) {
				statements.push(text);
				return values === undefined
					? pool.query<Row>(text)
					: pool.query<Row>(text, [...values]);
			},
		};

		await expect(
			recoverPgReaddressPair(captured, {
				pairId: rows[0]!.pairId!,
				executionId: rows[0]!.executionId,
				reservations: rows,
			}),
		).resolves.toMatchObject({ kind: 'readdress-recovery-indeterminate-pair' });
		expect(statements.join('\n')).not.toMatch(/\b(?:ALTER|CREATE|DROP)\b/iu);
		for (const row of rows) {
			const chain = await readPgLedgerAddressChain(
				pool,
				row.homeLedger,
				row.address,
			);
			expect(chain.terminalMember).toMatchObject({
				eventKind: 'indeterminate',
				predecessor: row.rootClaimId,
			});
		}
	});

	it('SC-58: both refusal details are retained in JSON-shaped output and inspect stays readable', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await createManagedTable(schema, databaseId, 'json_source');
		const crossDatabase = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: {
				from: { database: databaseId, name: 'json_source' },
				to: { database: 'other_database', name: 'json_target' },
			},
		});
		await pool.query(`CREATE TABLE ${quote(schema)}.json_target (id integer)`);
		const occupied = await applyPersistedReaddress({
			database: databaseId,
			targetSchema: schema,
			declaration: {
				from: { name: 'json_source' },
				to: { name: 'json_target' },
			},
		});
		expect(JSON.stringify(crossDatabase)).toContain('cross-database');
		expect(JSON.stringify(occupied)).toContain(
			'target json_target is occupied',
		);
		const inspected = await runInspect('table:json_source', {
			db: process.env.DATABASE_URL!,
			schema,
			format: 'json',
		});
		expect(JSON.stringify(inspected)).toContain('json_source');
	});
});

describe('dbsp apply with a declared re-address (#1793)', {
	concurrent: false,
}, () => {
	const files: string[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
		while (files.length) await unlink(files.pop()!);
	});

	/** `dbsp apply --yes --format json` on a schema file holding `body`: the document it prints and its exit code. */
	async function apply(schema: string, body: string) {
		const { lines, exitCode } = await run(schema, body, 'json');
		expect(lines).toHaveLength(1);
		return { document: JSON.parse(lines[0]!), exitCode };
	}

	/** `dbsp apply --yes --format <format>` on a schema file holding `body`: the lines it prints and its exit code. */
	async function run(schema: string, body: string, format: 'json' | 'text') {
		const path = `${process.cwd()}/.readdress1793-${randomUUID()}.mjs`;
		files.push(path);
		await writeFile(
			path,
			`import { ref, schema } from '@dbsp/core';\nexport default ${body};\n`,
		);
		const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
		process.exitCode = undefined;
		await applyCommand.parseAsync(
			[
				'--db',
				process.env.DATABASE_URL!,
				'--schema-file',
				path,
				'--schema',
				schema,
				'--yes',
				'--format',
				format,
			],
			{ from: 'user' },
		);
		const lines = output.mock.calls.map((call) => String(call[0]));
		output.mockRestore();
		return { lines, exitCode: process.exitCode };
	}

	/** The schema's tables with their OIDs, columns, constraints and rows, and its ledger event count. */
	async function state(schema: string) {
		const pool = await getTestPool();
		const tables = await pool.query(
			`SELECT c.relname AS name, c.oid::int AS oid FROM pg_class c
			   WHERE c.relnamespace = $1::text::regnamespace AND c.relkind = 'r' AND c.relname NOT LIKE 'dbsp_%' ORDER BY 1`,
			[schema],
		);
		const columns = await pool.query(
			`SELECT table_name || '.' || column_name || ' ' || data_type || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END AS fact
			   FROM information_schema.columns WHERE table_schema = $1 AND table_name NOT LIKE 'dbsp_%' ORDER BY table_name, ordinal_position`,
			[schema],
		);
		const constraints = await pool.query(
			`SELECT pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
			   WHERE k.connamespace = $1::text::regnamespace AND k.contype IN ('p', 'c') AND c.relname NOT LIKE 'dbsp_%' ORDER BY 1`,
			[schema],
		);
		const events = await pool.query(
			`SELECT count(*)::int AS n FROM ${quote(schema)}.dbsp_ledger_event`,
		);
		const rows =
			tables.rows.length === 1
				? (
						await pool.query(
							`SELECT * FROM ${quote(schema)}.${quote(tables.rows[0].name)} ORDER BY id`,
						)
					).rows
				: [];
		return {
			tables: tables.rows,
			columns: columns.rows.map((row) => row.fact),
			constraints: constraints.rows.map((row) => row.definition),
			events: events.rows[0].n as number,
			rows,
		};
	}

	/** The stable state the schema's ledger projects for table `name`. */
	async function stableState(schema: string, databaseId: string, name: string) {
		const chain = await readPgLedgerAddressChain(
			await getTestPool(),
			{ scope: 'schema', schema },
			address(schema, databaseId, name),
		);
		const projection = projectLedgerChain(chain);
		return projection.kind === 'projected-ledger-chain'
			? projection.stableState
			: projection.kind;
	}

	const columns = (extra = '') =>
		`{ id: { type: 'integer', primaryKey: true }, area: { type: 'integer', nullable: false }${extra} }`;
	const directive = (to = 'staff') =>
		`{ staff: { readdress: { from: { name: 'employees' }, to: { name: '${to}' } } } }`;
	/** The renamed table with its columns declared by their PostgreSQL type, and `constraints`. */
	const native = (constraints = '') =>
		`schema({ staff: { id: { type: 'integer', dbType: 'int4', primaryKey: true }, area: { type: 'integer', dbType: 'int4', nullable: false } } }, { staff: { readdress: { from: { name: 'employees' }, to: { name: 'staff' } }${constraints} } })`;
	const renamed = (extra = '', to = 'staff') =>
		`schema({ staff: ${columns(extra)} }, ${directive(to)})`;

	/** `employees` created and managed by `dbsp apply`, holding one row. */
	async function managedEmployees() {
		const { schema, database: databaseId } = await fixture();
		expect(
			await apply(schema, `schema({ employees: ${columns()} })`),
		).toMatchObject({ document: { outcome: 'completed' }, exitCode: 0 });
		await (await getTestPool()).query(
			`INSERT INTO ${quote(schema)}.employees (id, area) VALUES (1, 7)`,
		);
		return { schema, databaseId, before: await state(schema) };
	}

	it('renames the table, keeps its rows and records it at its new name; the directive left in the file changes nothing', async () => {
		const { schema, databaseId, before } = await managedEmployees();
		expect(before.tables).toEqual([
			{ name: 'employees', oid: expect.any(Number) },
		]);

		expect(await apply(schema, renamed())).toMatchObject({
			document: {
				outcome: 'completed',
				exitCode: 0,
				apply: { outcome: 'completed' },
			},
			exitCode: 0,
		});
		const moved = await state(schema);
		expect(moved).toEqual({
			tables: [{ name: 'staff', oid: before.tables[0].oid }],
			columns: ['staff.id integer not null', 'staff.area integer not null'],
			constraints: ['PRIMARY KEY (id)'],
			events: expect.any(Number),
			rows: [{ id: 1, area: 7 }],
		});
		expect(await stableState(schema, databaseId, 'staff')).toBe('managed');

		// The directive left in the file: nothing else differs, nothing changes,
		// whether the columns are declared by type or by their PostgreSQL type.
		for (const body of [renamed(), native()]) {
			expect(await apply(schema, body)).toMatchObject({
				document: {
					outcome: 'completed',
					exitCode: 0,
					apply: { outcome: 'completed' },
				},
				exitCode: 0,
			});
			expect(await state(schema)).toEqual(moved);
		}
	});

	/** Each ledger event of the schema as `kind parent.name event`, in recording order (ties unordered). */
	async function ledger(schema: string) {
		return (
			await (
				await getTestPool()
			).query(
				`SELECT address_kind || ' ' || coalesce(address_parent->>'name' || '.', '') || address_name || ' ' || event_kind AS event
				   FROM ${quote(schema)}.dbsp_ledger_event ORDER BY recorded_at, event_id`,
			)
		).rows.map((row) => row.event as string);
	}

	it('records only the table on the move, so migratePg drops columns before and after it', async () => {
		const { schema } = await fixture();
		const pool = await getTestPool();
		// Event triggers some server images install; a drop refuses unless they are named.
		const allowEventTriggers = (
			await pool.query('SELECT evtname FROM pg_catalog.pg_event_trigger')
		).rows.map((row) => row.evtname as string);
		const drop = async (table: string, column: string, kept: string) => {
			const path = `${process.cwd()}/.readdress2097-${randomUUID()}.mjs`;
			files.push(path);
			await writeFile(
				path,
				`import { schema } from '@dbsp/core';\nexport default schema({ ${table}: ${kept} });\n`,
			);
			const loaded = await loadSchema(path);
			return migratePg(
				pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						schema,
						model: loaded.model,
					}),
				},
				{ allowDropColumns: [{ table, column }], allowEventTriggers },
			);
		};
		const withNote = columns(", note: { type: 'text', nullable: true }");
		expect(
			(
				await apply(
					schema,
					`schema({ employees: ${columns(", memo: { type: 'text', nullable: true }, note: { type: 'text', nullable: true }")} })`,
				)
			).document.outcome,
		).toBe('completed');
		// Dropping memo leaves a gap: note keeps its attribute number 4.
		await expect(drop('employees', 'memo', withNote)).resolves.toStrictEqual({
			kind: 'applied',
			applied: ['drop_column'],
		});
		const before = await ledger(schema);
		expect([...before].sort()).toEqual([
			'column employees.memo absent',
			'column employees.memo adopt',
			'column employees.memo adopt-intent',
			'column employees.memo retire-intent',
			'table employees intent',
			'table employees observed',
		]);
		expect(
			(await apply(schema, `schema({ staff: ${withNote} }, ${directive()})`))
				.document.outcome,
		).toBe('completed');
		// Only the managed table gets pair events; its columns, key and index,
		// which the ledger never recorded, keep no chain at either name, and the
		// dropped column's chain stays at the old name.
		expect((await ledger(schema)).slice(before.length).sort()).toEqual([
			'table employees readdress-intent',
			'table employees readdressed-to',
			'table staff readdress-intent',
			'table staff readdressed-from',
		]);
		expect(
			(await apply(schema, `schema({ staff: ${withNote} })`)).document.outcome,
		).toBe('not-executable');
		await expect(drop('staff', 'note', columns())).resolves.toStrictEqual({
			kind: 'applied',
			applied: ['drop_column'],
		});
		expect((await state(schema)).columns).toEqual([
			'staff.id integer not null',
			'staff.area integer not null',
		]);
	});

	it.each([
		{
			name: 'a column renamed after the move, at its proved position',
			sql: (s: string) => [
				`ALTER TABLE ${s}.staff RENAME COLUMN note TO remark`,
			],
			column: 'remark',
		},
		{
			name: 'a column that takes the proved name at another position',
			sql: (s: string) => [
				`ALTER TABLE ${s}.staff RENAME COLUMN note TO remark`,
				`ALTER TABLE ${s}.staff ADD COLUMN note text`,
			],
			column: 'note',
		},
	])('keeps $name, which migratePg cannot drop', async ({ sql, column }) => {
		const { schema } = await fixture();
		const pool = await getTestPool();
		const allowEventTriggers = (
			await pool.query('SELECT evtname FROM pg_catalog.pg_event_trigger')
		).rows.map((row) => row.evtname as string);
		const withNote = columns(", note: { type: 'text', nullable: true }");
		expect(
			(await apply(schema, `schema({ employees: ${withNote} })`)).document
				.outcome,
		).toBe('completed');
		expect(
			(await apply(schema, `schema({ staff: ${withNote} }, ${directive()})`))
				.document.outcome,
		).toBe('completed');
		for (const statement of sql(quote(schema))) await pool.query(statement);
		await pool.query(
			`INSERT INTO ${quote(schema)}.staff (id, area, ${quote(column)}) VALUES (1, 1, 'kept')`,
		);
		const path = `${process.cwd()}/.readdress2097-${randomUUID()}.mjs`;
		files.push(path);
		const kept =
			column === 'note' ? ", remark: { type: 'text', nullable: true }" : '';
		await writeFile(
			path,
			`import { schema } from '@dbsp/core';\nexport default schema({ staff: ${columns(kept)} });\n`,
		);
		const loaded = await loadSchema(path);
		const outcome = await migratePg(
			pool,
			{
				physical: createPgPhysicalModel({
					mode: 'logical',
					schema,
					model: loaded.model,
				}),
			},
			{ allowDropColumns: [{ table: 'staff', column }], allowEventTriggers },
		).then(
			(value) => ({ value }),
			(error: unknown) => ({ error: (error as Error).message }),
		);
		expect(outcome).toEqual({
			error: `converge refuses drop_column staff.${column}: the live column does not match a recorded slot`,
		});
		expect(
			(
				await pool.query(
					`SELECT ${quote(column)} AS value FROM ${quote(schema)}.staff`,
				)
			).rows,
		).toEqual([{ value: 'kept' }]);
	});

	const NOTICE =
		'Only the address of table "staff" was handled; its other differences were not compared: remove the readdress directive and run dbsp apply again.';
	const other = "other: { id: { type: 'integer', primaryKey: true } }";
	const refusal = (detail: string) => ({
		document: { outcome: 'apply-failed', error: detail },
		exitCode: 29,
	});
	const refuses = (change: string, why: string) =>
		`generator planning refuses ${change}: ${why}; no re-address manifest was created`;
	const MOVE = 'Re-address table "employees" to "staff"';
	const DONE = 'Validate completed re-address table "employees" to "staff"';

	it('says on the move and on each replay, as text, that only the address was handled', async () => {
		const { schema } = await managedEmployees();
		for (let replay = 0; replay < 2; replay += 1) {
			const { lines, exitCode } = await run(schema, renamed(), 'text');
			expect(exitCode).toBe(0);
			expect(lines.at(-1)).toBe(NOTICE);
		}
	});

	it.each([
		{
			label: 'a CHECK constraint added',
			body: native(
				", checkConstraints: [{ name: 'staff_area_check', expression: 'area >= 0' }]",
			),
		},
		{
			label: 'the primary key moved',
			body: `schema({ staff: { id: { type: 'integer', nullable: false }, area: { type: 'integer', primaryKey: true } } }, ${directive()})`,
		},
	])(
		'answers a directive left over $label with the notice, and changes nothing',
		async (c) => {
			const { schema } = await managedEmployees();
			expect((await apply(schema, renamed())).document.outcome).toBe(
				'completed',
			);
			const moved = await state(schema);
			expect(await apply(schema, c.body)).toMatchObject({
				document: { outcome: 'completed', notice: NOTICE },
				exitCode: 0,
			});
			expect(await state(schema)).toEqual(moved);
		},
	);

	it.each([
		{
			label: 'before the move',
			first: false,
			detail: () =>
				`source employees structural proof failed: generated table employees structural postcondition differs at columns.count: count mismatch (values redacted)`,
		},
		{
			label: 'after the move',
			first: true,
			detail: () =>
				`target staff structural proof failed: generated table staff structural postcondition differs at columns.count: count mismatch (values redacted)`,
		},
	])(
		'refuses a directive over an added column $label, and changes nothing',
		async (c) => {
			const { schema } = await managedEmployees();
			if (c.first)
				expect((await apply(schema, renamed())).document.outcome).toBe(
					'completed',
				);
			const before = await state(schema);
			expect(
				await apply(
					schema,
					renamed(", code: { type: 'integer', nullable: true }"),
				),
			).toMatchObject({
				document: {
					outcome: 'readdress-refused',
					apply: {
						outcome: 'readdress-refused',
						result: { detail: c.detail() },
					},
				},
				exitCode: 61,
			});
			expect(await state(schema)).toEqual(before);
		},
	);

	it.each([
		{
			label: 'a change to another table',
			body: () => `schema({ staff: ${columns()}, ${other} }, ${directive()})`,
			detail: () =>
				refuses(
					MOVE,
					`a run that re-addresses a table holds nothing else (Create table "other" with 1 columns); apply the re-address alone, then remove the directive and run the other changes after`,
				),
		},
		{
			label: 'a directive whose target is another table',
			body: () => renamed('', 'people'),
			detail: (schema: string) =>
				refuses(
					MOVE,
					`its target is "${schema}"."people", not the table "staff" it is declared on`,
				),
		},
		{
			label: 'a source still declared',
			body: () =>
				`schema({ employees: ${columns()}, staff: ${columns()} }, ${directive()})`,
			detail: (schema: string) =>
				refuses(
					MOVE,
					`its source "${schema}.employees" is also declared, and the move would take it away`,
				),
		},
		{
			label: 'two re-addresses of one source',
			body: () =>
				`schema({ staff: ${columns()}, people: ${columns()} }, { staff: { readdress: { from: { name: 'employees' }, to: { name: 'staff' } } }, people: { readdress: { from: { name: 'employees' }, to: { name: 'people' } } } })`,
			detail: () =>
				refuses(
					'Re-address table "employees" to "people"',
					`a run renames one table (${MOVE} is in the same run); rename each table with its own apply`,
				),
		},
		{
			label: 'a target in another database',
			body: () =>
				`schema({ staff: ${columns()} }, { staff: { readdress: { from: { name: 'employees' }, to: { name: 'staff', database: 'elsewhere' } } } })`,
			detail: (_schema: string, database: string) =>
				refuses(MOVE, `a re-address stays in database "${database}"`),
		},
	])('refuses $label before renaming anything', async (c) => {
		const { schema, databaseId, before } = await managedEmployees();
		expect(await apply(schema, c.body())).toMatchObject(
			refusal(c.detail(schema, databaseId)),
		);
		expect(await state(schema)).toEqual(before);
	});

	it('refuses a replacement beside a re-address, and renames nothing', async () => {
		const { schema } = await fixture();
		const departments =
			"departments: { id: { type: 'integer', primaryKey: true } }";
		expect(
			(
				await apply(
					schema,
					`schema({ employees: ${columns()}, ${departments} })`,
				)
			).document.outcome,
		).toBe('completed');
		const before = await state(schema);
		expect(
			await apply(
				schema,
				`schema({ staff: ${columns()}, ${departments} }, { staff: { readdress: { from: { name: 'employees' }, to: { name: 'staff' } } }, departments: { replace: true } })`,
			),
		).toMatchObject(
			refusal(
				'generator planning refuses the re-address of table "employees": a run that re-addresses a table holds nothing else (removal table "departments"; non-destructive table "departments"); apply the re-address alone, then remove the directive and run the other changes after; no re-address manifest was created',
			),
		);
		expect(await state(schema)).toEqual(before);
	});

	it('refuses two tables re-addressed in one run, and renames neither', async () => {
		const { schema } = await fixture();
		const departments = (name: string) =>
			`${name}: { id: { type: 'integer', primaryKey: true } }`;
		expect(
			(
				await apply(
					schema,
					`schema({ employees: ${columns()}, ${departments('departments')} })`,
				)
			).document.outcome,
		).toBe('completed');
		const before = await state(schema);
		expect(
			await apply(
				schema,
				`schema({ staff: ${columns()}, ${departments('divisions')} }, { staff: { readdress: { from: { name: 'employees' }, to: { name: 'staff' } } }, divisions: { readdress: { from: { name: 'departments' }, to: { name: 'divisions' } } } })`,
			),
		).toMatchObject(
			refusal(
				refuses(
					'Re-address table "departments" to "divisions"',
					`a run renames one table (${MOVE} is in the same run); rename each table with its own apply`,
				),
			),
		);
		expect(await state(schema)).toEqual(before);
	});

	it('refuses a second move beside a directive left over a completed one, until that directive is removed', async () => {
		const { schema } = await fixture();
		const departments = (name: string) =>
			`${name}: { id: { type: 'integer', primaryKey: true } }`;
		const divisions = `divisions: { readdress: { from: { name: 'departments' }, to: { name: 'divisions' } } }`;
		expect(
			(
				await apply(
					schema,
					`schema({ employees: ${columns()}, ${departments('departments')} })`,
				)
			).document.outcome,
		).toBe('completed');
		expect(
			(
				await apply(
					schema,
					`schema({ staff: ${columns()}, ${departments('departments')} }, ${directive()})`,
				)
			).document.outcome,
		).toBe('completed');
		const moved = await state(schema);
		expect(
			await apply(
				schema,
				`schema({ staff: ${columns()}, ${departments('divisions')} }, { staff: { readdress: { from: { name: 'employees' }, to: { name: 'staff' } } }, ${divisions} })`,
			),
		).toMatchObject(
			refusal(
				refuses(
					'Validate completed re-address table "employees" to "staff"',
					'its target is present and its source absent, as after a completed move; remove its directive, or apply it alone to check it, then apply again',
				),
			),
		);
		expect(await state(schema)).toEqual(moved);
		expect(
			await apply(
				schema,
				`schema({ staff: ${columns()}, ${departments('divisions')} }, { ${divisions} })`,
			),
		).toMatchObject({ document: { outcome: 'completed' }, exitCode: 0 });
	});

	it('refuses a change to another table beside a directive left over a completed move', async () => {
		const { schema } = await managedEmployees();
		expect((await apply(schema, renamed())).document.outcome).toBe('completed');
		const moved = await state(schema);
		expect(
			await apply(
				schema,
				`schema({ staff: ${columns()}, ${other} }, ${directive()})`,
			),
		).toMatchObject(
			refusal(
				refuses(
					DONE,
					`a run that re-addresses a table holds nothing else (Create table "other" with 1 columns); apply the re-address alone, then remove the directive and run the other changes after`,
				),
			),
		);
		expect(await state(schema)).toEqual(moved);
	});

	it('moves a table with an outgoing foreign key; without the directive, the next apply adds an index and keeps the old one', async () => {
		const { schema } = await fixture();
		const pool = await getTestPool();
		const departments =
			"departments: { id: { type: 'integer', primaryKey: true } }";
		const body = (table: string, readdress = '') =>
			`schema({ ${departments}, ${table}: { id: { type: 'integer', primaryKey: true }, area: ref('departments') } }${readdress})`;
		const indexes = async () =>
			(
				await pool.query(
					`SELECT c.relname || '.' || i.relname AS name FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid
					   WHERE c.relnamespace = $1::text::regnamespace AND c.relname NOT LIKE 'dbsp_%' ORDER BY 1`,
					[schema],
				)
			).rows.map((row) => row.name);
		expect((await apply(schema, body('employees'))).document.outcome).toBe(
			'completed',
		);
		const created = (await state(schema)).tables;
		for (let replay = 0; replay < 2; replay += 1)
			expect(
				await apply(schema, body('staff', `, ${directive()}`)),
			).toMatchObject({
				document: { outcome: 'completed', notice: NOTICE },
				exitCode: 0,
			});
		expect((await state(schema)).tables).toEqual([
			created[0],
			{ name: 'staff', oid: created[1]!.oid },
		]);
		expect(await indexes()).toEqual([
			'departments.pk_departments',
			'staff.idx_employees_area',
			'staff.pk_employees',
		]);
		// The plain comparison wants the index under the new name; the old one,
		// which the ledger never recorded, is not removed.
		expect(await apply(schema, body('staff'))).toMatchObject({
			document: {
				outcome: 'partially-applied',
				apply: {
					result: {
						detail:
							'ownership is unknown; catalogue identity is differs; operator acceptance is absent',
						completedStepKeys: ['generator:0'],
						notStartedStepKeys: ['generator:1'],
					},
				},
			},
			exitCode: 11,
		});
		expect(await indexes()).toEqual([
			'departments.pk_departments',
			'staff.idx_employees_area',
			'staff.idx_staff_area',
			'staff.pk_employees',
		]);
	});

	/** migratePg in apply mode on the model of a schema file holding `body`. */
	async function migrate(schema: string, body: string) {
		const path = `${process.cwd()}/.readdress1215-${randomUUID()}.mjs`;
		files.push(path);
		await writeFile(
			path,
			`import { schema } from '@dbsp/core';\nexport default ${body};\n`,
		);
		const loaded = await loadSchema(path);
		return migratePg(await getTestPool(), {
			physical: createPgPhysicalModel({
				mode: 'logical',
				schema,
				model: loaded.model,
			}),
		});
	}

	/** `name`'s chain (a `kind` member of table `parent` when it is given): its last event's kind, and the declaration and observation it projects. */
	async function terminal(
		schema: string,
		databaseId: string,
		name: string,
		parent?: string,
		kind: 'index' | 'column' = 'index',
	) {
		const chain = await readPgLedgerAddressChain(
			await getTestPool(),
			{ scope: 'schema', schema },
			parent === undefined
				? address(schema, databaseId, name)
				: address(
						schema,
						databaseId,
						name,
						kind,
						address(schema, databaseId, parent),
					),
		);
		const projection = projectLedgerChain(chain);
		return {
			eventKind: chain.terminalMember?.eventKind,
			declared:
				projection.kind === 'projected-ledger-chain'
					? projection.declaration
					: undefined,
			observation:
				projection.kind === 'projected-ledger-chain'
					? projection.observation
					: undefined,
		};
	}

	const move = (from: string, to: string, body = columns()) =>
		`schema({ ${to}: ${body} }, { ${to}: { readdress: { from: { name: '${from}' }, to: { name: '${to}' } } } })`;
	const COMPLETED = {
		document: { outcome: 'completed', apply: { outcome: 'completed' } },
		exitCode: 0,
	};

	it.each([
		['directly', false],
		['with a plain apply between', true],
	] as const)(
		'renames a table it created twice %s, and back to its first name',
		async (_label, between) => {
			const { schema, databaseId, before } = await managedEmployees();
			const oid = before.tables[0].oid;
			const pool = await getTestPool();
			const keys = async () =>
				(
					await pool.query(
						`SELECT indexname, (quote_ident(schemaname) || '.' || quote_ident(indexname))::regclass::oid::int AS oid
					   FROM pg_indexes WHERE schemaname = $1 AND tablename NOT LIKE 'dbsp_%' ORDER BY 1`,
						[schema],
					)
				).rows;
			const [key] = await keys();
			/** The table's state and its index names: a move keeps the key's name. */
			const at = async (name: string) => {
				expect(await state(schema)).toEqual({
					tables: [{ name, oid }],
					columns: [
						`${name}.id integer not null`,
						`${name}.area integer not null`,
					],
					constraints: ['PRIMARY KEY (id)'],
					events: expect.any(Number),
					rows: [{ id: 1, area: 7 }],
				});
				// The key keeps its name and its index.
				expect(await keys()).toEqual([
					{ indexname: 'pk_employees', oid: key.oid },
				]);
				expect(await stableState(schema, databaseId, name)).toBe('managed');
			};
			const plain = async (name: string) => {
				const events = (await state(schema)).events;
				expect(
					await apply(schema, `schema({ ${name}: ${columns()} })`),
				).toMatchObject({
					document: {
						outcome: 'not-executable',
						plan: { proveKind: 'no-drift' },
					},
					exitCode: 0,
				});
				expect((await state(schema)).events).toBe(events);
			};
			expect(await apply(schema, move('employees', 'staff'))).toMatchObject(
				COMPLETED,
			);
			await at('staff');
			if (between) await plain('staff');
			expect(await apply(schema, move('staff', 'people'))).toMatchObject(
				COMPLETED,
			);
			await at('people');
			expect(await apply(schema, move('people', 'employees'))).toMatchObject(
				COMPLETED,
			);
			await at('employees');
			await plain('employees');
			// The last directive applied again changes nothing.
			const events = (await state(schema)).events;
			expect(await apply(schema, move('people', 'employees'))).toMatchObject(
				COMPLETED,
			);
			await at('employees');
			expect((await state(schema)).events).toBe(events);
		},
	);

	it('renames twice a table migratePg adopted with an index, which keeps its adoption record', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quote(schema)}.employees (id integer PRIMARY KEY, area integer NOT NULL);
			 CREATE INDEX idx_area ON ${quote(schema)}.employees (area);
			 INSERT INTO ${quote(schema)}.employees VALUES (1, 7)`,
		);
		const indexed = (name: string, directives = '') =>
			`schema({ ${name}: ${columns()} }, { ${name}: { indexes: [{ name: 'idx_area', columns: ['area'] }]${directives} } })`;
		await expect(
			migrate(schema, indexed('employees', ', adopt: true')),
		).resolves.toMatchObject({ kind: 'applied' });
		const adopted = await terminal(schema, databaseId, 'employees');
		const adoptedIndex = await terminal(
			schema,
			databaseId,
			'idx_area',
			'employees',
		);
		// Both adoption records carry their shape.
		expect(adopted.declared?.value).toMatchObject({
			kind: 'table',
			name: 'employees',
			shape: { name: 'employees' },
		});
		expect(adoptedIndex.declared?.value).toMatchObject({
			kind: 'index',
			name: 'idx_area',
			shape: { name: 'idx_area' },
		});
		const indexOid = async () =>
			(
				await pool.query(
					`SELECT c.oid::int AS oid FROM pg_class c WHERE c.relnamespace = $1::text::regnamespace AND c.relname = 'idx_area'`,
					[schema],
				)
			).rows;
		const [{ oid }] = await indexOid();
		let from = 'employees';
		for (const to of ['staff', 'people']) {
			const body = `schema({ ${to}: ${columns()} }, { ${to}: { indexes: [{ name: 'idx_area', columns: ['area'] }], readdress: { from: { name: '${from}' }, to: { name: '${to}' } } } })`;
			expect(await apply(schema, body)).toMatchObject(COMPLETED);
			expect(await indexOid()).toEqual([{ oid }]);
			const table = await terminal(schema, databaseId, to);
			expect(table.eventKind).toBe('readdressed-from');
			expect(table.declared?.value).toEqual({
				...(adopted.declared?.value as object),
				name: to,
			});
			// The structural read-back, not the identity observation `{ kind, name }`.
			expect(table.observation?.value).toEqual({
				kind: 'table',
				columns: [
					{
						name: 'id',
						type: 'integer',
						nullable: false,
						collation: null,
						identity: null,
						generatedSequenceDefault: false,
					},
					{
						name: 'area',
						type: 'integer',
						nullable: false,
						collation: null,
						identity: null,
						generatedSequenceDefault: false,
					},
				],
				verifiedColumnPositions: [
					{ name: 'id', position: 1 },
					{ name: 'area', position: 2 },
				],
			});
			const index = await terminal(schema, databaseId, 'idx_area', to);
			expect(index.eventKind).toBe('readdressed-from');
			expect(index.declared?.value).toEqual(adoptedIndex.declared?.value);
			const events = (await state(schema)).events;
			expect(await apply(schema, body)).toMatchObject(COMPLETED);
			expect((await state(schema)).events).toBe(events);
			from = to;
		}
		expect((await state(schema)).rows).toEqual([{ id: 1, area: 7 }]);
		// Its record at the new name observes only its kind and name: after a
		// concurrent reindex, migratePg does not re-record it.
		await pool.query(
			`REINDEX INDEX CONCURRENTLY ${quote(schema)}.${quote('idx_area')}`,
		);
		await expect(migrate(schema, indexed('people'))).resolves.toMatchObject({
			ledgerMaintenance: {
				rerecordedIndexes: [],
				unprovedIndexes: [
					{
						table: 'people',
						index: 'idx_area',
						reason: 'its recorded projection is incomplete',
					},
				],
			},
		});
	});

	it('renames a table whose column migratePg dropped and dbsp apply added again', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const allowEventTriggers = (
			await pool.query('SELECT evtname FROM pg_catalog.pg_event_trigger')
		).rows.map((row) => row.evtname as string);
		const note = ", note: { type: 'text', nullable: true }";
		expect(
			(
				await apply(
					schema,
					`schema({ employees: ${columns(`, memo: { type: 'text', nullable: true }${note}`)} })`,
				)
			).document.outcome,
		).toBe('completed');
		// memo, third, is dropped; added again it comes fifth by attribute number
		// and fourth by visible rank, while its record keeps position 3.
		const withMemo = columns(`${note}, memo: { type: 'text', nullable: true }`);
		const path = `${process.cwd()}/.readdress1215-${randomUUID()}.mjs`;
		files.push(path);
		await writeFile(
			path,
			`import { schema } from '@dbsp/core';\nexport default schema({ employees: ${columns(note)} });\n`,
		);
		await expect(
			migratePg(
				pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						schema,
						model: (await loadSchema(path)).model,
					}),
				},
				{
					allowDropColumns: [{ table: 'employees', column: 'memo' }],
					allowEventTriggers,
				},
			),
		).resolves.toMatchObject({ kind: 'applied', applied: ['drop_column'] });
		// Added again, memo comes last and its chain records the digest of that creation.
		expect(
			(await apply(schema, `schema({ employees: ${withMemo} })`)).document
				.outcome,
		).toBe('completed');
		expect(
			Object.keys(
				((await terminal(schema, databaseId, 'memo', 'employees', 'column'))
					.declared?.value ?? {}) as object,
			),
		).toEqual(['creationDigest', 'creationDigestFormat']);
		expect(
			await apply(schema, move('employees', 'staff', withMemo)),
		).toMatchObject(COMPLETED);
		// A creation record is not carried: the new address records the plain declaration.
		const moved = await terminal(schema, databaseId, 'memo', 'staff', 'column');
		expect({
			eventKind: moved.eventKind,
			declared: moved.declared?.value,
		}).toEqual({
			eventKind: 'readdressed-from',
			declared: { kind: 'column', name: 'memo' },
		});
		expect((await state(schema)).columns).toEqual([
			'staff.id integer not null',
			'staff.area integer not null',
			'staff.note text',
			'staff.memo text',
		]);
	});
});
