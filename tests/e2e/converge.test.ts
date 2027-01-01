/** Live proof for the non-persisted, additive startup convergence entry point. */
import { randomUUID } from 'node:crypto';
import {
	appendIntentJournal,
	comparePgDatabaseSchema as comparePhysicalDatabaseSchema,
	createPgAdapter,
	createPgGeneratedManagedStep,
	createPgObservationIssuer,
	createPgPhysicalModel,
	createPgTransitionLessor,
	createPgTransitionRunPersister,
	DBSP_LEDGER_MARKER_TABLE,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
	type MigratePgOptions,
	migratePg,
	openPgTransitionJournalRun,
	PG_LEDGER_SHAPE_VERSION,
	type PgApplicationStepTx,
	type PgMigrateAssertStep,
	readPgLedgerAddressChain,
	readPgObservationContextFromLessor,
	reconcilePgTransitionRun,
	releasePgManagedAddress,
	withPgTransitionRunLock,
} from '@dbsp/adapter-pgsql';
import {
	appendPgLedgerClaim,
	comparePgDatabaseSchema,
	comparePgDeclaredAdoptionSchema,
	executeGeneratorPlan,
	lockPgJournalRun,
	migratePgInternal,
	modelForDeclaredAdoption,
	PgMigrateRefusalError,
	planPgTransitionRun,
	provePgIndexDefinition,
	readStaleIndexCandidates,
} from '@dbsp/adapter-pgsql/internal';
import {
	createOrm,
	schema as defineSchema,
	ModelIRImpl,
	ref,
	resetLogger,
	setLogger,
} from '@dbsp/core';
import {
	canonicalJsonDigest,
	mintDurablyLoadedRun,
	projectLedgerChain,
	recordForeignKeyName,
	semanticArtifactId,
	transitionPlanDigest,
} from '@dbsp/core/internal';
import type {
	EnumIR,
	JsonValue,
	LedgerAddress,
	ModelIR,
	PhysicalOperation,
	ProvenPlanShape,
	SequenceIR,
	TableIR,
	TransitionRunMetadata,
} from '@dbsp/types';
import type { LedgerReservationRow } from '@dbsp/types/internal';
import pg from 'pg';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { renderOwnedTableChecksInScratchScope } from '../../packages/adapter-pgsql/src/expression-canonicalizer.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';
import {
	quoteIdent,
	runPreflight,
} from './transition-reinitialize-preflight-testkit.js';

class ApplicationCallbackError extends Error {
	readonly diagnostic = 'callback detail';
}

async function applicationCallbackCause(
	result: Promise<unknown>,
	expectedDetail: string,
): Promise<unknown> {
	await expect(result).rejects.toMatchObject({
		refusal: 'application-step-failed',
		detail: expectedDetail,
	});
	const refusal: unknown = await result.catch((error: unknown) => error);
	expect(refusal).toBeInstanceOf(PgMigrateRefusalError);
	const wrapper = (refusal as Error).cause as Error;
	expect(wrapper).toBeInstanceOf(Error);
	expect(wrapper.constructor.name).toBe('PgApplicationStepError');
	expect(Object.hasOwn(wrapper, 'cause')).toBe(true);
	return wrapper.cause;
}

type OwnedCheckInspection = {
	readonly checks: readonly {
		readonly table: string;
		readonly name: string;
		readonly physicalTable: string;
		readonly physicalName: string;
		readonly state:
			| 'healthy'
			| 'absent'
			| 'definition-mismatch'
			| 'unvalidated'
			| 'unrenderable';
	}[];
};

const emptyOwnedCheckInspection: OwnedCheckInspection = { checks: [] };

const schema = `converge_e2e_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const removalDatabase = `${schema}_removals`;
let removalPool: pg.Pool;
let removalUrl: string;
const typesSchema = `${schema}_types`;
const typesSearchPath = `${typesSchema},public`;
const domain = 'converge_step_type';

function model(
	tables: readonly TableIR[],
	sequences: readonly SequenceIR[] = [],
	enums: readonly EnumIR[] = [],
): ModelIR {
	const byName = new Map(tables.map((table) => [table.name, table]));
	return {
		tables: byName,
		sequences: new Map(sequences.map((sequence) => [sequence.name, sequence])),
		...(enums.length === 0
			? {}
			: { enums: new Map(enums.map((enumDef) => [enumDef.name, enumDef])) }),
		relations: new Map(),
		getTable: (name) => byName.get(name),
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

function table(name: string, includeNickname = true): TableIR {
	return {
		name,
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			...(includeNickname
				? ([
						{ name: 'nickname', type: 'string', nullable: true },
					] satisfies TableIR['columns'])
				: []),
		],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [],
	};
}

function fkCoverageModel(prefix: string): ModelIR {
	const projects = `${prefix}_projects`;
	return model([
		{
			...table(projects, false),
			columns: [{ name: 'id', type: 'integer', nullable: false }],
		},
		{
			...table(`${prefix}_project_state`, false),
			columns: [{ name: 'project_id', type: 'integer', nullable: false }],
			primaryKey: 'project_id',
			foreignKeys: [
				{
					columns: ['project_id'],
					references: { table: projects, columns: ['id'] },
				},
			],
		},
		{
			...table(`${prefix}_files`, false),
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'project_id', type: 'integer', nullable: false },
				{ name: 'path', type: 'string', nullable: false },
			],
			foreignKeys: [
				{
					columns: ['project_id'],
					references: { table: projects, columns: ['id'] },
				},
			],
			indexes: [
				{
					name: `${prefix}_files_project_id_path_index`,
					columns: ['project_id', 'path'],
				},
			],
		},
	]);
}

function legacyTable(name: string, adopt = true): TableIR {
	return {
		name,
		...(adopt ? { adopt: true as const } : {}),
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'code', type: 'integer', nullable: false },
		],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [{ name: `${name}_code_index`, columns: ['code'] }],
	};
}

async function ledgerRowCounts(
	pool: pg.Pool,
	ledgerSchema: string = schema,
): Promise<Map<string, number>> {
	const tables = await pool.query<{ readonly table_name: string }>(
		"SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'dbsp_ledger_%' ORDER BY table_name",
		[ledgerSchema],
	);
	const counts = await Promise.all(
		tables.rows.map(async ({ table_name: tableName }) => {
			const quotedTable = `"${tableName.replaceAll('"', '""')}"`;
			const result = await pool.query<{ readonly count: string }>(
				`SELECT count(*)::text AS count FROM "${ledgerSchema}".${quotedTable}`,
			);
			return [tableName, Number(result.rows[0]?.count)] as const;
		}),
	);
	return new Map(counts);
}

function adoptedProjectTables(): readonly TableIR[] {
	return [
		{
			name: 'projects',
			adopt: true,
			columns: [{ name: 'id', type: 'integer', nullable: false }],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
		},
		{
			name: 'project_state',
			adopt: true,
			columns: [{ name: 'project_id', type: 'integer', nullable: false }],
			primaryKey: 'project_id',
			foreignKeys: [
				{
					columns: ['project_id'],
					references: { table: 'projects', columns: ['id'] },
				},
			],
			indexes: [],
		},
	];
}

function enumColumnTable(
	name: string,
	typeSchema: string,
	nullable = false,
	typeName = 'mood_819',
): TableIR {
	return {
		name,
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{
				name: 'mood',
				type: 'string',
				nullable,
				originalDbType: typeName,
				originalDbTypeSchema: typeSchema,
				originalDbTypeSchemaScope: 'target',
			},
		],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [],
	};
}

async function database(): Promise<string> {
	const pool = await getTestPool();
	return String(
		(await pool.query('SELECT current_database() AS name')).rows[0]?.name,
	);
}

async function managed(address: LedgerAddress): Promise<boolean> {
	const pool = await getTestPool();
	const chain = await readPgLedgerAddressChain(
		pool,
		{ scope: 'schema', schema },
		address,
	);
	const state = projectLedgerChain(chain);
	return (
		state.kind === 'projected-ledger-chain' && state.stableState === 'managed'
	);
}

function address(
	databaseId: string,
	kind: LedgerAddress['kind'],
	name: string,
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

// --- Index records and removals (#1128) ---------------------------------

const indexSchemas: string[] = [];

/** The refusal detail of a declared standalone index converge reads not valid (#1133). */
function invalidIndexDetail(
	target: string,
	tableName: string,
	index: string,
): string {
	return `converge refuses invalid index "${index}" on "${tableName}": it is not valid (indisvalid, indisready or indislive is false); when no CREATE INDEX, REINDEX or DROP INDEX CONCURRENTLY of it is in progress (pg_stat_progress_create_index shows builds and reindexes; a concurrent drop shows as a session waiting in pg_stat_activity, visible in full only to a role allowed to see other sessions, otherwise ask the operator who runs maintenance), fix what made its build fail (duplicate keys for a unique index), run DROP INDEX "${target}"."${index}" (it takes ACCESS EXCLUSIVE on the table), then run migratePg with mode: 'apply' and program.existingTableIndexes set to 'build-in-transaction' when the declared index must be rebuilt`;
}

/** A fresh schema for one index scenario; dropped with the suite. */
async function indexSchema(): Promise<string> {
	const name = `cidx_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
	await createSchema(name);
	indexSchemas.push(name);
	return name;
}

const synthetic = {
	name: 'idx_symbols_synthetic_xfile',
	columns: ['file_id'],
	where: "body_hash LIKE 'synthetic-xfile-%'",
} satisfies TableIR['indexes'][number];
const bodyHash = {
	name: 'idx_symbols_body_hash',
	columns: ['body_hash'],
} satisfies TableIR['indexes'][number];

function symbolsTable(
	indexes: TableIR['indexes'],
	overrides: Partial<TableIR> = {},
): TableIR {
	return {
		name: 'symbols',
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'file_id', type: 'integer', nullable: false },
			{
				name: 'body_hash',
				type: 'string',
				nullable: true,
				originalDbType: 'text',
			},
			{ name: 'title', type: 'string', nullable: true, originalDbType: 'text' },
		],
		primaryKey: 'id',
		foreignKeys: [],
		indexes,
		...overrides,
	};
}

const createSymbolsSql = (target: string) =>
	`CREATE TABLE "${target}".symbols (id integer NOT NULL PRIMARY KEY, file_id integer NOT NULL, body_hash text, title text)`;
const createSyntheticSql = (target: string) =>
	`CREATE INDEX idx_symbols_synthetic_xfile ON "${target}".symbols (file_id) WHERE body_hash LIKE 'synthetic-xfile-%'`;
const createBodyHashSql = (target: string) =>
	`CREATE INDEX idx_symbols_body_hash ON "${target}".symbols (body_hash)`;

interface IndexEvent {
	readonly event_kind: string;
	readonly at: string;
	readonly catalogue_identity: {
		readonly value: { readonly oid: string };
	} | null;
	readonly declared: { readonly name?: string } | null;
	readonly observed: unknown;
}

async function indexEvents(
	target: string,
	name: string,
): Promise<readonly IndexEvent[]> {
	const pool = await getTestPool();
	return (
		await pool.query<IndexEvent>(
			`SELECT event_kind, recorded_at::text AS at, catalogue_identity, declared, observed FROM "${target}".dbsp_ledger_event WHERE address_kind = 'index' AND address_name = $1 ORDER BY recorded_at, CASE WHEN event_kind IN ('intent', 'adopt-intent', 'retire-intent') THEN 0 WHEN event_kind = 'executing' THEN 1 ELSE 2 END`,
			[name],
		)
	).rows;
}

async function eventCount(target: string): Promise<number> {
	const pool = await getTestPool();
	return Number(
		(
			await pool.query<{ readonly count: string }>(
				`SELECT count(*)::text AS count FROM "${target}".dbsp_ledger_event`,
			)
		).rows[0]?.count,
	);
}

async function reservationCount(target: string): Promise<number> {
	const pool = await getTestPool();
	return Number(
		(
			await pool.query<{ readonly count: string }>(
				`SELECT count(*)::text AS count FROM "${target}".dbsp_ledger_reservation`,
			)
		).rows[0]?.count,
	);
}

async function liveIndexOid(
	target: string,
	name: string,
): Promise<string | null> {
	const pool = await getTestPool();
	return (
		await pool.query<{ readonly oid: string | null }>(
			'SELECT pg_catalog.to_regclass(format($1, $2::text, $3::text))::oid::text AS oid',
			['%I.%I', target, name],
		)
	).rows[0]!.oid;
}

/** Remove an index address's chain, as at a ledger written before index records existed. */
async function deleteIndexChain(target: string, name: string): Promise<void> {
	const pool = await getTestPool();
	const event = `"${target}".dbsp_ledger_event`;
	await pool.query(
		`ALTER TABLE ${event} DISABLE TRIGGER dbsp_ledger_event_immutable`,
	);
	try {
		await pool.query(
			`DELETE FROM ${event} WHERE address_kind = 'index' AND address_name = $1`,
			[name],
		);
	} finally {
		await pool.query(
			`ALTER TABLE ${event} ENABLE TRIGGER dbsp_ledger_event_immutable`,
		);
	}
}

/** Rewrite one event's payload, as a ledger from another history would hold it. */
async function rewriteLedger(
	target: string,
	sql: string,
	params: unknown[] = [],
	executor?: pg.Pool,
) {
	const pool = executor ?? (await getTestPool());
	const event = `"${target}".dbsp_ledger_event`;
	await pool.query(
		`ALTER TABLE ${event} DISABLE TRIGGER dbsp_ledger_event_immutable`,
	);
	try {
		await pool.query(sql.replaceAll('$EVENT', event), params);
	} finally {
		await pool.query(
			`ALTER TABLE ${event} ENABLE TRIGGER dbsp_ledger_event_immutable`,
		);
	}
}

/**
 * A downstream consumer's pre-port install had `symbols` created by hand with the synthetic and
 * body-hash indexes, adopted, then the named index chains removed so the table
 * chain is the only record, as a ledger written at 77f3e393 holds it.
 */
async function prePortSymbols(
	unrecorded: readonly string[] = [synthetic.name],
): Promise<string> {
	const target = await indexSchema();
	const pool = await getTestPool();
	await pool.query(createSymbolsSql(target));
	await pool.query(createSyntheticSql(target));
	await pool.query(createBodyHashSql(target));
	await expect(
		migratePgInternal(pool, model([symbolsTable([synthetic, bodyHash])]), {
			schema: target,
			initialize: 'adopt-existing',
		}),
	).resolves.toEqual({
		kind: 'applied',
		applied: ['adopt_table', 'adopt_index', 'adopt_index'],
	});
	for (const name of unrecorded) await deleteIndexChain(target, name);
	return target;
}

/**
 * An adopted `symbols` whose listed indexes have no ledger record and were
 * recreated by `recreate` (`$SCHEMA` stands for the schema). `original` builds
 * the index the adoption sees when its declared form is not a plain column list.
 */
async function adoptedSymbolsWith(
	indexes: readonly { readonly name: string; readonly columns: string[] }[],
	recreate: readonly string[],
	original?: string,
): Promise<string> {
	const target = await indexSchema();
	const pool = await getTestPool();
	await pool.query(createSymbolsSql(target));
	if (original !== undefined)
		await pool.query(original.replaceAll('$SCHEMA', target));
	else
		for (const index of indexes)
			await pool.query(
				`CREATE INDEX ${index.name} ON "${target}".symbols (${index.columns.join(', ')})`,
			);
	await migratePgInternal(pool, model([symbolsTable([...indexes])]), {
		schema: target,
		initialize: 'adopt-existing',
	});
	for (const index of indexes) {
		await deleteIndexChain(target, index.name);
		await pool.query(`DROP INDEX "${target}".${index.name}`);
	}
	for (const statement of recreate)
		await pool.query(statement.replaceAll('$SCHEMA', target));
	return target;
}

/** A second `text_ops` operator class, in the target schema, and an index built on it. */
async function createOtherTextOps(
	target: string,
	name = 'idx_other_ops',
): Promise<void> {
	const pool = await getTestPool();
	await pool.query(
		`CREATE OPERATOR CLASS "${target}".text_ops FOR TYPE text USING btree AS OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 bttextcmp(text, text)`,
	);
	await pool.query(
		`CREATE INDEX ${name} ON "${target}".symbols (title "${target}".text_ops)`,
	);
}

/** A converge-created `symbols` with the synthetic and body-hash indexes. */
async function createdSymbols(
	indexes: TableIR['indexes'] = [synthetic, bodyHash],
): Promise<string> {
	const target = await indexSchema();
	const pool = await getTestPool();
	await expect(
		migratePgInternal(pool, model([symbolsTable(indexes)]), {
			schema: target,
			initialize: 'pristine',
		}),
	).resolves.toMatchObject({ kind: 'applied' });
	return target;
}

/** A reader holding ACCESS SHARE on `symbols` in an open transaction. */
async function holdSymbols(target: string): Promise<pg.Client> {
	const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
	await holder.connect();
	await holder.query('BEGIN');
	await holder.query(`SELECT 1 FROM "${target}".symbols LIMIT 1`);
	return holder;
}

/** A before-generated-ddl once step running each statement, for a change between planning and execution. */
function beforeDdl(id: string, ...statements: string[]) {
	return {
		kind: 'once' as const,
		id,
		digest: 'v1',
		phase: 'before-generated-ddl' as const,
		apply: async (tx: PgApplicationStepTx) => {
			for (const statement of statements) await tx.query(statement);
		},
	};
}

/**
 * A pool whose checked-out clients pass each statement through `intercept`,
 * which may run SQL of its own on the same session or throw.
 */
function interceptingPool(
	intercept: (
		sql: string,
		run: (text: string, params?: unknown[]) => Promise<pg.QueryResult>,
		params: unknown[] | undefined,
	) => Promise<pg.QueryResult | undefined>,
	log: string[] = [],
	released: unknown[] = [],
	connectionString = process.env.DATABASE_URL,
): pg.Pool {
	const base = new pg.Pool({
		connectionString,
		max: 4,
	});
	return new Proxy(base, {
		get(target, property, receiver) {
			if (property === 'connect')
				return async () => {
					const client = await target.connect();
					const run = (text: string, params?: unknown[]) =>
						client.query(text, params as never);
					return new Proxy(client, {
						get(inner, key, innerReceiver) {
							if (key === 'query')
								return async (text: unknown, params?: unknown[]) => {
									if (typeof text !== 'string')
										return (inner.query as (...args: unknown[]) => unknown)(
											text,
											params,
										);
									log.push(text);
									const replaced = await intercept(text, run, params);
									return replaced ?? run(text, params);
								};
							if (key === 'release')
								return (error?: unknown) => {
									released.push(error);
									return inner.release(error as never);
								};
							return Reflect.get(inner, key, innerReceiver);
						},
					});
				};
			return Reflect.get(target, property, receiver);
		},
	});
}

function watchRemovalPool(
	intercept: Parameters<typeof interceptingPool>[0],
	log?: string[],
	released?: unknown[],
) {
	return interceptingPool(intercept, log, released, removalUrl);
}

function rewriteRemovalLedger(target: string, sql: string, params: unknown[]) {
	return rewriteLedger(target, sql, params, removalPool);
}

describe('PostgreSQL schema migration', () => {
	it.each([false, true])(
		'keeps an existing zero-column table in migration comparison (last column removed: %s)',
		async (removeLastColumn) => {
			const target = `p22_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
			const pool = await getTestPool();
			await createSchema(target);
			try {
				const empty = createPgPhysicalModel({
					mode: 'logical',
					model: defineSchema({ initially_empty: {} }).model,
					schema: target,
				});
				const initial = removeLastColumn
					? createPgPhysicalModel({
							mode: 'logical',
							model: defineSchema({ initially_empty: { scratch: 'integer' } })
								.model,
							schema: target,
						})
					: empty;
				await migratePg(
					pool,
					{ physical: initial },
					{ initialize: 'pristine' },
				);
				if (removeLastColumn)
					await pool.query(
						`ALTER TABLE "${target}".initially_empty DROP COLUMN scratch`,
					);
				const oid = () =>
					pool.query('SELECT $1::regclass::oid::text AS oid', [
						`${target}.initially_empty`,
					]);
				const before = (await oid()).rows;
				const checked = await migratePg(
					pool,
					{ physical: empty },
					{ mode: 'check' },
				);
				const applied = await migratePg(pool, { physical: empty });
				expect([checked, applied]).toEqual([
					{ kind: 'no-drift' },
					{ kind: 'no-drift', applied: [] },
				]);
				expect((await oid()).rows).toEqual(before);
			} finally {
				await dropSchema(target);
			}
		},
	);

	describe('tables PostgreSQL holds together', () => {
		const target = `keeps_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		beforeEach(() => createSchema(target));
		afterEach(() => dropSchema(target));

		const program = (
			fields: Partial<TableIR>,
			column: Partial<TableIR['columns'][number]> = {},
			enums: { name: string; values: string[] }[] = [],
		) => ({
			physical: createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: new ModelIRImpl(
					new Map([
						[
							'orders',
							{
								name: 'orders',
								columns: [
									{ name: 'id', type: 'integer', nullable: true },
									...(enums.length === 0
										? []
										: [
												{
													name: 'shade',
													type: 'string',
													nullable: true,
													...column,
												} as const,
											]),
								],
								foreignKeys: [],
								indexes: [],
								...fields,
							},
						],
					]),
					new Map(),
					new Map(enums.map((item) => [item.name, item])),
				),
			}),
		});
		const byId = { partition: { strategy: 'RANGE', columns: ['id'] } } as const;

		it('keeps an undeclared partition of a declared parent (#1800)', async () => {
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE ${target}.orders (id integer) PARTITION BY RANGE (id);
				CREATE TABLE ${target}.leaf PARTITION OF ${target}.orders FOR VALUES FROM (0) TO (10);
				INSERT INTO ${target}.orders VALUES (1)
			`);
			await expect(
				migratePg(pool, program({ ...byId, adopt: true }), {
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_table'] });
			await expect(
				migratePg(pool, program({ ...byId, adopt: true })),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			const { rows } = await pool.query(
				`SELECT tableoid::regclass::text AS leaf, id FROM ${target}.orders`,
			);
			expect(rows).toEqual([{ leaf: `${target}.leaf`, id: 1 }]);
		});

		it.each([
			{
				name: 'a changed partition configuration',
				before: (pool: pg.Pool) =>
					migratePg(pool, program({}), { initialize: 'pristine' }),
				changed: () => program(byId),
				initialize: false as const,
				details:
					'converge refuses Cannot change the partitioning of "orders" from none to RANGE (id): PostgreSQL cannot do it in place, and the rows would have to be copied to a new table',
			},
			{
				name: 'a removed enum value',
				before: (pool: pg.Pool) =>
					pool.query(`CREATE TYPE ${target}.shade AS ENUM ('red', 'blue');
						CREATE TABLE ${target}.orders (id integer, shade ${target}.shade)`),
				initialize: 'adopt-existing' as const,
				changed: () =>
					program({ adopt: true }, { originalDbType: 'shade' }, [
						{ name: 'shade', values: ['red'] },
					]),
				details: `converge refuses Cannot remove 'blue' from enum "shade": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
			},
		])(
			'refuses $name with its reason',
			async ({ before, initialize, changed, details }) => {
				const pool = await getTestPool();
				await before(pool);
				await pool.query(`INSERT INTO ${target}.orders (id) VALUES (1)`);
				await expect(
					migratePg(pool, changed(), initialize ? { initialize } : {}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					message: details,
				});
				const { rows } = await pool.query(`SELECT id FROM ${target}.orders`);
				expect(rows).toEqual([{ id: 1 }]);
			},
		);
	});

	beforeAll(async () => {
		await createSchema(schema);
		await createSchema(typesSchema);
		const pool = await getTestPool();
		await pool.query(
			`CREATE DOMAIN "${typesSchema}"."${domain}" AS integer CHECK (VALUE > 0)`,
		);
		await runPreflight([schema], { writeAdoptionFile: async () => {} });
		// The shared E2E database installs extensions with database-wide event
		// triggers. Use a fresh database for the native column-removal contract.
		const url = new URL(process.env.DATABASE_URL!);
		url.pathname = `/${removalDatabase}`;
		await pool.query(
			`CREATE DATABASE ${quoteIdent(removalDatabase)} TEMPLATE template0`,
		);
		removalUrl = url.toString();
		removalPool = new pg.Pool({ connectionString: removalUrl });
		await removalPool.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
		await migratePg(
			removalPool,
			{
				physical: createPgPhysicalModel({
					mode: 'logical',
					model: model([]),
					schema,
				}),
			},
			{
				initialize: 'pristine',
			},
		);
	});

	afterAll(async () => {
		try {
			for (const indexed of indexSchemas) await dropSchema(indexed);
			await dropSchema(schema);
		} finally {
			try {
				await dropSchema(typesSchema);
			} finally {
				try {
					if (removalPool) {
						await removalPool.end();
						const admin = await getTestPool();
						await admin.query(`DROP DATABASE ${quoteIdent(removalDatabase)}`);
					}
				} finally {
					await closeTestDb();
				}
			}
		}
	});

	it('applies a migration program with a cased model, an external index, and a once step (#1432)', async () => {
		const publicPackage = await import('@dbsp/adapter-pgsql');
		const internalPackage = await import('@dbsp/adapter-pgsql/internal');
		expect(publicPackage).not.toHaveProperty('convergePg');
		expect(publicPackage).not.toHaveProperty('migratePgInternal');
		expect(internalPackage).not.toHaveProperty('convergePg');
		expect(publicPackage.PgMigrateRefusalError).toBe(
			internalPackage.PgMigrateRefusalError,
		);
		const pool = await getTestPool();
		const target = `${schema}_migrate_program`;
		await createSchema(target);
		try {
			const items: TableIR = {
				name: 'itemRecords',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'itemLabel', type: 'text', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'managed_label', columns: ['itemLabel'] }],
			};
			const desired = (tables: readonly TableIR[]) =>
				createPgPhysicalModel({
					mode: 'logical',
					model: model(tables),
					schema: target,
					dbCasing: 'snake_case',
				});
			const apply = vi.fn(async (tx: PgApplicationStepTx) => {
				const current = await tx.query('SELECT current_schema() AS schema');
				expect(current.rows).toEqual([{ schema: target }]);
				await tx.query('CREATE INDEX external_item ON item_records (id)');
			});
			const inheritedSchema = vi.fn(() => 'public');
			const program = {
				physical: desired([items]),
				externalIndexes: [{ table: 'itemRecords', name: 'external_item' }],
				steps: [
					{
						kind: 'once',
						id: 'create-external-index',
						digest: 'v1',
						phase: 'after-generated-ddl',
						apply,
					},
				] as const,
			};
			Object.setPrototypeOf(
				program,
				Object.defineProperty({}, 'schema', {
					get: inheritedSchema,
					enumerable: true,
				}),
			);
			for (const initialize of ['pristine', 'adopt-existing'] as const) {
				await expect(
					migratePg(pool, program, { mode: 'check', initialize }),
				).rejects.toMatchObject({
					refusal: 'ledger-absent',
				});
				expect(await ledgerRowCounts(pool, target)).toEqual(new Map());
			}
			await expect(
				migratePg(pool, program, { initialize: 'pristine' }),
			).resolves.toMatchObject({ kind: 'applied' });
			expect(apply).toHaveBeenCalledOnce();
			expect(inheritedSchema).not.toHaveBeenCalled();
			const catalogue = () =>
				pool.query(
					`SELECT c.relname, c.oid::text AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE n.nspname = $1 AND c.relname IN ('item_records', 'external_item', 'managed_label') ORDER BY c.relname`,
					[target],
				);
			const installed = (await catalogue()).rows;
			expect(installed.map(({ relname }) => relname)).toEqual([
				'external_item',
				'item_records',
				'managed_label',
			]);
			await expect(
				pool.query(
					`SELECT DISTINCT address_kind, address_name FROM "${target}".dbsp_ledger_event
				 WHERE address_name IN ('external_item', 'create-external-index')`,
				),
			).resolves.toMatchObject({
				rows: [
					{
						address_kind: 'application-step',
						address_name: 'create-external-index',
					},
				],
			});
			const recorded = await ledgerRowCounts(pool, target);
			await expect(
				migratePg(pool, program, { mode: 'check' }),
			).resolves.toMatchObject({ kind: 'no-drift' });
			expect((await catalogue()).rows).toEqual(installed);
			expect(await ledgerRowCounts(pool, target)).toEqual(recorded);
			expect(apply).toHaveBeenCalledOnce();

			const expanded = {
				...program,
				physical: desired([
					items,
					{ ...items, name: 'anotherItem', indexes: [] },
				]),
			};
			const relay = (options: Pick<MigratePgOptions, 'initialize'>) =>
				migratePg(pool, expanded, options);
			const check = { mode: 'check', initialize: 'never' } as const;
			const inheritedCheck = new (class {
				get mode() {
					return 'check' as const;
				}
			})();
			const hiddenCheck = Object.defineProperty(
				{ mode: 'check' as const },
				'mode',
				{
					enumerable: false,
				},
			);
			const addition = () =>
				pool.query('SELECT to_regclass($1)::text AS relation', [
					`${target}.another_item`,
				]);
			for (const result of [
				() => relay(check),
				() => migratePg(pool, expanded, inheritedCheck),
				() => migratePg(pool, expanded, hiddenCheck),
			]) {
				await expect(result()).resolves.toMatchObject({ kind: 'would-apply' });
				await expect(addition()).resolves.toMatchObject({
					rows: [{ relation: null }],
				});
			}
			await expect(migratePg(pool, expanded, undefined)).resolves.toMatchObject(
				{ kind: 'applied' },
			);
			await expect(addition()).resolves.toMatchObject({
				rows: [{ relation: `${target}.another_item` }],
			});
			expect(apply).toHaveBeenCalledOnce();
		} finally {
			await dropSchema(target);
		}
	});

	it('honors inherited external index names and step ownership in a live program (#1357)', async () => {
		const pool = await getTestPool();
		const target = `${schema}_migrate_owns`;
		await createSchema(target);
		try {
			const widget: TableIR = {
				name: 'widget',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'note', type: 'text', nullable: true },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			const desired = (declaration: TableIR) =>
				createPgPhysicalModel({
					mode: 'logical',
					model: model([declaration]),
					schema: target,
				});
			await migratePg(
				pool,
				{ physical: desired(widget) },
				{ initialize: 'pristine' },
			);
			await pool.query(
				`CREATE INDEX "ExternalItem" ON "${target}".widget (id)`,
			);
			const externalOid = () =>
				pool.query('SELECT to_regclass($1)::oid::text AS oid', [
					`${target}."ExternalItem"`,
				]);
			const before = (await externalOid()).rows;
			expect(before[0]?.oid).not.toBeNull();
			const tableName = vi
				.fn()
				.mockReturnValueOnce('widget')
				.mockReturnValue('differentWidget');
			const indexName = vi.fn(() => 'ExternalItem');
			const externalIndex = new (class {
				get table() {
					return tableName();
				}
				get name() {
					return indexName();
				}
			})();
			const apply = vi.fn(async () => {});
			const step = new (class {
				readonly kind = 'assert' as const;
				readonly id = 'own-note-index';
				readonly digest = 'v1';
				readonly phase = 'after-generated-ddl' as const;
				readonly inspect = () => 'unhealthy' as const;
				readonly apply = apply;
				get owns() {
					return { indexes: [{ table: 'widget', name: 'assert_owned_index' }] };
				}
			})();
			await expect(
				migratePg(
					pool,
					{
						physical: desired({
							...widget,
							indexes: [
								{ name: 'assert_owned_index', columns: ['note', 'id'] },
							],
						}),
						externalIndexes: [externalIndex],
						steps: [step],
					},
					{ mode: 'check' },
				),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					{ kind: 'application-step', id: 'own-note-index', step: 'assert' },
				],
			});
			expect((await externalOid()).rows).toEqual(before);
			expect(tableName).toHaveBeenCalledOnce();
			expect(indexName).toHaveBeenCalledOnce();
			expect(apply).not.toHaveBeenCalled();
		} finally {
			await dropSchema(target);
		}
	});

	it('keeps the admitted schema and declaration when the caller edits its copy (#1487)', async () => {
		const pool = await getTestPool();
		const target = `${schema}_migrate_first`;
		const other = `${schema}_migrate_second`;
		await createSchema(target);
		await createSchema(other);
		try {
			function desired(schema: string, withNote: boolean) {
				const columns = [
					{ name: 'id', type: 'integer', nullable: false } as const,
				];
				return createPgPhysicalModel({
					mode: 'logical',
					schema,
					model: model([
						{
							name: 'widget',
							columns: withNote
								? [...columns, { name: 'note', type: 'text', nullable: true }]
								: columns,
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
						},
					]),
				});
			}
			const before = desired(target, false);
			const after = desired(target, true);
			const otherModel = desired(other, true);
			await migratePg(pool, { physical: before }, { initialize: 'pristine' });
			await migratePg(
				pool,
				{ physical: otherModel },
				{ initialize: 'pristine' },
			);
			const expected = {
				kind: 'would-apply',
				steps: [
					expect.objectContaining({
						kind: 'add_column',
						table: 'widget',
						column: 'note',
					}),
				],
			};
			const mutable = { ...after };
			let connected!: () => void;
			let resume!: () => void;
			const reachedConnection = new Promise<void>((resolve) => {
				connected = resolve;
			});
			const continueConnection = new Promise<void>((resolve) => {
				resume = resolve;
			});
			const delayed = {
				connect: async () => {
					connected();
					await continueConnection;
					return pool.connect();
				},
			} as unknown as pg.Pool;
			const check = migratePg(
				delayed,
				{ physical: mutable },
				{ mode: 'check' },
			);
			let collectionWriteFailure: unknown;
			try {
				await Promise.race([
					reachedConnection,
					check.then(() => {
						throw new Error('check completed before acquiring its client');
					}),
				]);
				mutable.schema = other;
				mutable.model = before.model;
				try {
					const tables = after.model.tables.valueOf() as Map<string, TableIR>;
					tables.set('widget', before.model.getTable('widget')!);
				} catch (error) {
					collectionWriteFailure = error;
				}
			} finally {
				resume();
			}
			await expect(check).resolves.toMatchObject(expected);
			expect(collectionWriteFailure).toBeInstanceOf(TypeError);
			const changedByGetter = { ...after };
			await expect(
				migratePg(
					pool,
					{ physical: changedByGetter },
					{
						get mode() {
							changedByGetter.schema = other;
							changedByGetter.model = before.model;
							return 'check' as const;
						},
					},
				),
			).resolves.toMatchObject(expected);
			await expect(
				pool.query(
					"SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'widget' AND column_name = 'note'",
					[target],
				),
			).resolves.toMatchObject({ rows: [] });
		} finally {
			await dropSchema(other);
			await dropSchema(target);
		}
	});

	it.skipIf(
		['getOrInsert', 'getOrInsertComputed'].some(
			(name) => typeof Reflect.get(Map.prototype, name) !== 'function',
		),
	)(
		'keeps no-drift when Node 26 Map insertions target an admitted model (#1487)',
		async () => {
			const pool = await getTestPool();
			const target = `${schema}_migrate_native_map`;
			await createSchema(target);
			try {
				const widget: TableIR = {
					name: 'widget',
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				};
				const physical = () =>
					createPgPhysicalModel({
						mode: 'logical',
						schema: target,
						model: model([widget]),
					});
				await migratePg(
					pool,
					{ physical: physical() },
					{ initialize: 'pristine' },
				);
				for (const name of ['getOrInsert', 'getOrInsertComputed'] as const) {
					const admitted = physical();
					let connected!: () => void;
					let resume!: () => void;
					const reachedConnection = new Promise<void>((resolve) => {
						connected = resolve;
					});
					const continueConnection = new Promise<void>((resolve) => {
						resume = resolve;
					});
					const delayed = {
						connect: async () => {
							connected();
							await continueConnection;
							return pool.connect();
						},
					} as unknown as pg.Pool;
					const check = migratePg(
						delayed,
						{ physical: admitted },
						{ mode: 'check' },
					);
					let exposed: unknown;
					let prototypeError: unknown;
					try {
						await reachedConnection;
						const view = admitted.model.tables;
						const native = Reflect.get(Map.prototype, name) as (
							...args: unknown[]
						) => unknown;
						const args =
							name === 'getOrInsert'
								? ['intruder', { ...widget, name: 'intruder' }]
								: ['intruder', () => ({ ...widget, name: 'intruder' })];
						exposed = Reflect.get(view, name);
						try {
							if (typeof exposed === 'function')
								Reflect.apply(exposed, view, args);
						} catch {
							// The facade may refuse a method even if a future runtime supplies it.
						}
						try {
							Reflect.apply(native, view, args);
						} catch (error) {
							prototypeError = error;
						}
					} finally {
						resume();
					}
					await expect(check).resolves.toEqual({ kind: 'no-drift' });
					expect(exposed).toBeUndefined();
					expect(prototypeError).toBeInstanceOf(TypeError);
				}
			} finally {
				await dropSchema(target);
			}
		},
	);

	describe('opted-in column removal', () => {
		const physical = (tables: readonly TableIR[], target = schema) =>
			createPgPhysicalModel({
				mode: 'logical',
				model: model(tables),
				schema: target,
			});

		const grant = (table: string, column = 'nickname') => ({
			allowDropColumns: [{ table, column }],
		});
		const ledgerHome = { scope: 'schema' as const, schema };
		const tableAddress = async (pool: pg.Pool, name: string) => ({
			...ledgerHome,
			engine: 'postgresql',
			kind: 'table' as const,
			name,
			database: (await pool.query('SELECT current_database() AS database'))
				.rows[0].database as string,
		});

		it('refuses unproven table or column ownership', async () => {
			const pool = removalPool;
			const unmanaged = 'late_drop_unmanaged';
			const added = 'late_drop_unmanaged_column';
			const replaced = 'late_drop_replaced_column';
			const recreated = 'late_drop_recreated_table';
			await pool.query(
				`CREATE TABLE "${schema}"."${unmanaged}" (id integer primary key, nickname text)`,
			);
			await migratePg(pool, {
				physical: physical([
					table(added, false),
					table(replaced),
					table(recreated),
				]),
			});
			await pool.query(`
				ALTER TABLE "${schema}"."${added}" ADD COLUMN nickname text;
				ALTER TABLE "${schema}"."${replaced}" DROP COLUMN nickname, ADD COLUMN nickname text;
				DROP TABLE "${schema}"."${recreated}";
				CREATE TABLE "${schema}"."${recreated}" (id integer primary key, nickname text)
			`);
			for (const [name, code] of [
				[unmanaged, 'unmanaged-parent'],
				[added, 'unmanaged-object'],
				[replaced, 'unmanaged-object'],
				[recreated, 'unmanaged-parent'],
			] as const) {
				await pool.query(
					`INSERT INTO "${schema}"."${name}" VALUES (1, 'unchanged')`,
				);
				const desired = physical([table(name, false)]);
				await expect(
					migratePg(
						pool,
						{ physical: desired },
						{ ...grant(name), mode: 'check' },
					),
				).rejects.toMatchObject({
					refusal: code,
					detail: expect.stringContaining(name),
				});
				await expect(
					migratePg(pool, { physical: desired }, grant(name)),
				).rejects.toMatchObject({ refusal: code });
				expect(
					(await pool.query(`SELECT * FROM "${schema}"."${name}"`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'unchanged' }]);
			}
		});

		it.each([
			{ keepPositions: false, permute: false },
			{ keepPositions: true, permute: true },
			{ keepPositions: false, permute: true },
		])(
			'requires locked adoption proof and supports explicit repair (historical positions: $keepPositions, permuted: $permute)',
			async ({ keepPositions, permute }) => {
				const pool = removalPool;
				const name = permute
					? `late_drop_permuted_${keepPositions ? 'with' : 'without'}_positions`
					: 'late_drop_legacy';
				const relation = `"${schema}"."${name}"`;
				const extra = {
					name: 'other',
					type: 'string',
					nullable: true,
				} as const;
				const columns = permute
					? 'nickname varchar, other varchar, id integer'
					: 'nickname varchar, id integer, other varchar';
				await pool.query(
					`CREATE TABLE ${relation} (${columns}, CONSTRAINT "pk_${name}" PRIMARY KEY (id))`,
				);
				const old = physical([
					{
						...table(name),
						adopt: true,
						columns: [...table(name).columns, extra],
					},
				]);
				const index = `${name}_external`;
				await pool.query(`CREATE INDEX "${index}" ON ${relation}(other)`);
				const masks = { externalIndexes: [{ table: name, name: index }] };
				await migratePg(pool, {
					physical: old,
					externalIndexes: masks.externalIndexes,
				});
				await pool.query(
					`INSERT INTO ${relation}(id, nickname, other) VALUES (1, 'source', 'other')`,
				);
				const address = await tableAddress(pool, name);
				const chain = await readPgLedgerAddressChain(pool, ledgerHome, address);
				expect(chain.terminalMember?.eventKind).toBe('adopt');
				const legacy = {
					...(chain.terminalMember!.observed!.value as Record<string, unknown>),
				};
				delete legacy.verifiedColumnPositions;
				if (!keepPositions) delete legacy.columnPositions;
				await rewriteRemovalLedger(
					schema,
					"UPDATE $EVENT SET observed = $1, observed_digest = $2 WHERE address_kind = 'table' AND address_name = $3 AND event_kind = 'adopt'",
					[legacy, canonicalJsonDigest(legacy), name],
				);
				const target = physical([
					{
						...table(name, false),
						columns: [...table(name, false).columns, extra],
					},
				]);
				const reason = keepPositions
					? 'predates verified locked column positions'
					: 'predates recorded column positions';
				const expected = {
					refusal: 'unmanaged-object',
					detail: expect.stringContaining(
						`converge refuses drop_column ${name}.nickname: the table observation ${reason}. Verify the old declaration and values, release the table, mark only it adopt: true, then use migratePg(pool, { ...oldProgram, physical: oldPhysical, requireAdoptionController: true }, { ...oldOptions, initialize: 'never', mode: 'apply' })`,
					),
				};
				const legacyChain = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					address,
				);
				if (permute) {
					await expect(
						migratePg(
							pool,
							{ physical: target, externalIndexes: masks.externalIndexes },
							{ ...grant(name), mode: 'check' },
						),
					).rejects.toMatchObject(expected);
					await pool.query(`
						ALTER TABLE ${relation} RENAME COLUMN nickname TO intermediate;
						ALTER TABLE ${relation} RENAME COLUMN other TO nickname;
						ALTER TABLE ${relation} RENAME COLUMN intermediate TO other`);
				}
				await expect(
					migratePg(
						pool,
						{ physical: target, externalIndexes: masks.externalIndexes },
						{ ...grant(name), mode: 'check' },
					),
				).rejects.toMatchObject(expected);
				await expect(
					migratePg(
						pool,
						{ physical: target, externalIndexes: masks.externalIndexes },
						{ ...grant(name) },
					),
				).rejects.toMatchObject(expected);
				expect(
					(await pool.query(`SELECT id, nickname, other FROM ${relation}`))
						.rows,
				).toStrictEqual([
					{
						id: 1,
						nickname: permute ? 'other' : 'source',
						other: permute ? 'source' : 'other',
					},
				]);
				expect(
					await readPgLedgerAddressChain(pool, ledgerHome, address),
				).toStrictEqual(legacyChain);
				if (permute) return;
				await expect(
					releasePgManagedAddress({
						executor: pool,
						home: ledgerHome,
						address,
					}),
				).resolves.toStrictEqual({ outcome: 'released' });
				const recovery = { ...masks, requireAdoptionController: true } as const;
				const recoveryCheck = await migratePg(
					pool,
					{
						physical: old,
						requireAdoptionController: recovery.requireAdoptionController,
						externalIndexes: recovery.externalIndexes,
					},
					{ mode: 'check', initialize: 'never' },
				);
				expect(recoveryCheck).toMatchObject({
					kind: 'would-apply',
					steps: [{ kind: 'adopt_table', address: { name } }],
				});
				expect(recoveryCheck).not.toHaveProperty('ledgerMaintenance');
				await expect(
					migratePg(
						pool,
						{
							physical: old,
							requireAdoptionController: recovery.requireAdoptionController,
							externalIndexes: recovery.externalIndexes,
						},
						{ initialize: 'never' },
					),
				).resolves.toStrictEqual({
					kind: 'applied',
					applied: ['adopt_table'],
				});
				const repaired = (
					await readPgLedgerAddressChain(pool, ledgerHome, address)
				).terminalMember;
				expect(repaired?.catalogueIdentity).toStrictEqual(
					chain.terminalMember?.catalogueIdentity,
				);
				expect(repaired?.observed?.value).toMatchObject({
					verifiedColumnPositions: [
						{ name: 'nickname', position: 1 },
						{ name: 'id', position: 2 },
						{ name: 'other', position: 3 },
					],
				});
				expect(
					(await pool.query(`SELECT nickname FROM ${relation}`)).rows,
				).toStrictEqual([{ nickname: 'source' }]);
				await expect(
					migratePg(
						pool,
						{ physical: target, externalIndexes: masks.externalIndexes },
						{ ...grant(name) },
					),
				).resolves.toStrictEqual({
					kind: 'applied',
					applied: ['drop_column'],
				});
				expect(
					(
						await pool.query('SELECT to_regclass($1)::text AS name', [
							`${schema}.${index}`,
						])
					).rows,
				).toStrictEqual([{ name: `${schema}.${index}` }]);
			},
		);

		it('validates exact opt-in permissions before connecting', async () => {
			const name = 'late_drop_validation';
			const desired = physical([
				table(name, false),
				table('late_drop_other', false),
			]);
			const connect = vi.fn(async () => {
				throw new Error('test connection boundary');
			});
			const pool = { connect } as unknown as pg.Pool;
			for (const [allowDropColumns, detail] of [
				[null, 'converge allowDropColumns must be an array'],
				[
					[{ table: name }],
					'converge allowDropColumns[0] requires table and column strings',
				],
				[
					[{ table: name, column: 'broken\0name' }],
					`converge allowDropColumns has an invalid identifier for ${name}.broken\\u0000name`,
				],
				[
					[{ table: 'broken\0table', column: 'nickname' }],
					'converge allowDropColumns has an invalid identifier for broken\\u0000table.nickname',
				],
				[
					[{ table: name, column: 'n'.repeat(64) }],
					`converge allowDropColumns has an invalid identifier for ${name}.${'n'.repeat(64)}`,
				],
				[
					[{ table: 'not_in_model', column: 'nickname' }],
					'converge allowDropColumns names an undeclared table: not_in_model.nickname',
				],
				[
					[{ table: name, column: 'id' }],
					`converge allowDropColumns names a declared column: ${name}.id`,
				],
				[
					[...grant(name).allowDropColumns, ...grant(name).allowDropColumns],
					`converge allowDropColumns repeats ${name}.nickname`,
				],
			] as const) {
				await expect(
					migratePg(pool, { physical: desired }, { allowDropColumns } as never),
				).rejects.toMatchObject({
					refusal: 'invalid-options',
					detail,
				});
				expect(connect).not.toHaveBeenCalled();
			}
			await expect(
				migratePg(
					pool,
					{ physical: desired },
					{
						allowDropColumns: [
							...grant(name).allowDropColumns,
							...grant('late_drop_other').allowDropColumns,
						],
					},
				),
			).rejects.toThrow('test connection boundary');
			expect(connect).toHaveBeenCalledOnce();
		});

		it('rejects invalid controller guards before connecting', async () => {
			const name = 'late_drop_invalid_controller_guard';
			const desired = physical([table(name, false)]);
			const connect = vi.fn(async () => {
				throw new Error('test connection boundary');
			});
			const pool = { connect } as unknown as pg.Pool;
			for (const invalid of [
				{ requireAdoptionController: false },
				{ requireAdoptionController: 'true' },
				{ requireAdoptionController: true, initialize: 'pristine' },
				{ requireAdoptionController: true, initialize: 'adopt-existing' },
				Object.defineProperty(
					{ requireAdoptionController: true },
					'initialize',
					{ value: 'pristine' },
				),
				Object.defineProperty(
					{ requireAdoptionController: true },
					'initialize',
					{ value: 'adopt-existing' },
				),
			]) {
				for (const mode of ['check', 'apply'] as const) {
					await expect(
						migratePg(
							pool,
							{
								physical: desired,
								requireAdoptionController: invalid.requireAdoptionController,
							} as never,
							Object.defineProperty({ mode }, 'initialize', {
								value: invalid.initialize,
							}),
						),
					).rejects.toMatchObject({
						refusal: 'invalid-options',
						detail:
							"converge requireAdoptionController must be true and requires initialize: 'never'",
					});
				}
			}
			expect(connect).not.toHaveBeenCalled();
		});

		it('keeps unlisted drops refused without running callbacks', async () => {
			const pool = removalPool;
			const name = 'late_drop_unlisted';
			const old = table(name);
			const extra = { name: 'other', type: 'string', nullable: true } as const;
			await migratePg(pool, {
				physical: physical([{ ...old, columns: [...old.columns, extra] }]),
			});
			await pool.query(
				`INSERT INTO "${schema}"."${name}" VALUES (1, 'source', 'other')`,
			);
			const target = physical([table(name, false)]);
			const apply = vi.fn(async () => {});
			const steps = [
				{
					kind: 'once',
					phase: 'before-generated-ddl',
					id: 'late-drop-unlisted',
					digest: 'v1',
					apply,
				},
			] as const;
			for (const allowDropColumns of [
				undefined,
				[],
				grant(name).allowDropColumns,
			]) {
				const options =
					allowDropColumns === undefined ? {} : { allowDropColumns };
				const detail =
					allowDropColumns?.length === 1
						? 'converge refuses change drop_column'
						: 'converge refuses change drop_column, drop_column';
				for (const mode of ['check', 'apply'] as const) {
					await expect(
						migratePg(
							pool,
							{ physical: target, steps },
							{
								...options,
								mode,
							},
						),
					).rejects.toMatchObject({
						refusal: 'unsupported-change',
						detail,
						changes: (allowDropColumns?.length === 1
							? ['other']
							: ['nickname', 'other']
						).map((column) => ({ kind: 'drop_column', table: name, column })),
					});
				}
			}
			expect(apply).not.toHaveBeenCalled();
			expect(
				(await pool.query(`SELECT * FROM "${schema}"."${name}"`)).rows,
			).toStrictEqual([{ id: 1, nickname: 'source', other: 'other' }]);
		});

		it.each([
			[
				'view',
				'CREATE VIEW late_drop_dependency AS SELECT nickname FROM target',
			],
			[
				'sequence',
				'CREATE SEQUENCE late_drop_dependency OWNED BY target.nickname',
			],
			[
				'statistics',
				'CREATE STATISTICS late_drop_dependency ON nickname, id FROM target',
			],
		] as const)(
			'refuses a column dependency on a %s in check and apply',
			async (kind, ddl) => {
				const pool = removalPool;
				const name = `late_drop_dep_${kind}`;
				const relation = `"${schema}"."${name}"`;
				await migratePg(pool, { physical: physical([table(name)]) });
				await pool.query(`INSERT INTO ${relation} VALUES (1, 'original')`);
				await pool.query(
					ddl
						.replace(
							'late_drop_dependency',
							`"${schema}"."late_drop_${kind}_dependency"`,
						)
						.replace('target', relation),
				);
				const desired = physical([table(name, false)]);
				const apply = vi.fn(async () => {});
				const options = {
					...grant(name),
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: `check-dependency-${kind}`,
							digest: 'v1',
							apply,
						},
					] as const,
				};
				const refused = {
					refusal: 'unsupported-change',
					detail: expect.stringContaining(`late_drop_${kind}_dependency`),
				};
				await expect(
					migratePg(
						pool,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject(refused);
				await expect(
					migratePg(
						pool,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject(refused);
				expect(apply).not.toHaveBeenCalled();
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'original' }]);
				if (kind === 'statistics') {
					expect(
						(
							await pool.query(
								'SELECT stxname FROM pg_statistic_ext WHERE stxrelid = $1::regclass',
								[relation],
							)
						).rows,
					).toStrictEqual([{ stxname: 'late_drop_statistics_dependency' }]);
				} else {
					expect(
						(
							await pool.query('SELECT to_regclass($1)::text AS dependency', [
								`${schema}.late_drop_${kind}_dependency`,
							])
						).rows,
					).toStrictEqual([
						{ dependency: `${schema}.late_drop_${kind}_dependency` },
					]);
				}
			},
		);

		it.each(['target', 'dependent'] as const)(
			'rejects a generated %s column effect',
			async (kind) => {
				const pool = removalPool;
				const name = `late_drop_generated_${kind}`;
				const relation = `"${schema}"."${name}"`;
				const kept = table(name, false);
				const source = {
					name: 'nickname',
					type: 'integer',
					nullable: true,
				} as const;
				const dependent = {
					name: 'other',
					type: 'integer',
					nullable: true,
				} as const;
				const originals = kind === 'target' ? [source] : [source, dependent];
				const retained = kind === 'target' ? [] : [dependent];
				const ddl =
					kind === 'target'
						? 'nickname integer GENERATED ALWAYS AS (id + 1) STORED'
						: 'nickname integer, other integer GENERATED ALWAYS AS (nickname * 2) STORED';
				await pool.query(
					`CREATE TABLE ${relation} (id integer primary key, ${ddl})`,
				);
				await migratePg(pool, {
					physical: physical([
						{ ...kept, columns: [...kept.columns, ...originals], adopt: true },
					]),
				});
				await pool.query(
					kind === 'target'
						? `INSERT INTO ${relation}(id) VALUES (1)`
						: `INSERT INTO ${relation}(id, nickname) VALUES (1, 21)`,
				);
				const target = physical([
					{ ...kept, columns: [...kept.columns, ...retained] },
				]);
				const reason =
					kind === 'target'
						? 'the selected column is generated'
						: 'dependent object';
				const blocked = {
					refusal: 'unsupported-change',
					detail: expect.stringContaining(reason),
				};
				const apply = vi.fn(async () => {});
				const options = {
					...grant(name),
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: `late-drop-generated-${kind}`,
							digest: 'v1',
							apply,
						},
					] as const,
				};
				await expect(
					migratePg(
						pool,
						{ physical: target, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject(blocked);
				await expect(
					migratePg(
						pool,
						{ physical: target, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject(blocked);
				expect(apply).not.toHaveBeenCalled();
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual(
					kind === 'target'
						? [{ id: 1, nickname: 2 }]
						: [{ id: 1, nickname: 21, other: 42 }],
				);
			},
		);

		it.each(['constraint', 'unavailable', 'event'] as const)(
			'refuses late %s evidence before DROP COLUMN',
			async (fault) => {
				const pool = removalPool;
				const name = `late_drop_late_${fault}`;
				const relation = `"${schema}"."${name}"`;
				const event = `"${schema}_late_event"`;
				const desired = physical([table(name, false)]);
				await migratePg(pool, { physical: physical([table(name)]) });
				await pool.query(`INSERT INTO ${relation} VALUES (1, 'source')`);
				const log: string[] = [];
				let seamReached = false;
				if (fault === 'event')
					await pool.query(`
				CREATE FUNCTION "${schema}".late_drop_event() RETURNS event_trigger
				LANGUAGE plpgsql AS $$ BEGIN
					RAISE EXCEPTION 'late event should never run';
				END $$`);
				const watched = watchRemovalPool(async (sql) => {
					if (sql === `LOCK TABLE ONLY ${relation} IN ACCESS EXCLUSIVE MODE`) {
						seamReached = true;
						if (fault === 'constraint')
							await pool.query(
								`ALTER TABLE ${relation} ADD CONSTRAINT late_drop_protected CHECK (nickname <> '')`,
							);
						if (fault === 'event')
							await pool.query(`CREATE EVENT TRIGGER ${event} ON sql_drop
						WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION "${schema}".late_drop_event()`);
					}
					if (
						seamReached &&
						fault === 'unavailable' &&
						sql.includes('AS "otherColumn"')
					)
						throw new Error('injected unavailable dependency catalogue');
					return undefined;
				}, log);
				try {
					const detail =
						fault === 'constraint'
							? 'late_drop_protected'
							: fault === 'event'
								? `${schema}_late_event`
								: 'injected unavailable dependency catalogue';
					await expect(
						migratePg(watched, { physical: desired }, grant(name)),
					).rejects.toMatchObject({
						refusal: 'execution-refused',
						detail: expect.stringContaining(detail),
					});
					expect(seamReached).toBe(true);
					expect(log.some((sql) => sql.includes(' DROP COLUMN '))).toBe(false);
					expect(
						(await pool.query(`SELECT * FROM ${relation}`)).rows,
					).toStrictEqual([{ id: 1, nickname: 'source' }]);
					if (fault === 'constraint')
						expect(
							(
								await pool.query(
									"SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'",
									[relation],
								)
							).rows,
						).toStrictEqual([{ conname: 'late_drop_protected' }]);
				} finally {
					await watched.end();
					if (fault === 'event')
						await pool.query(`DROP EVENT TRIGGER IF EXISTS ${event}`);
				}
			},
		);

		it('allows local column metadata', async () => {
			const pool = removalPool;
			const name = 'late_drop_local_metadata';
			const relation = `"${schema}"."${name}"`;
			const old = table(name, false);
			await migratePg(pool, {
				physical: physical([
					{
						...old,
						columns: [
							...old.columns,
							{
								name: 'nickname',
								type: 'integer',
								nullable: false,
								default: 21,
							},
						],
					},
				]),
			});
			await pool.query(`
				INSERT INTO ${relation} (id) VALUES (1);
				COMMENT ON COLUMN ${relation}.nickname IS 'local attribute';
				GRANT SELECT (nickname) ON ${relation} TO PUBLIC;
				ANALYZE ${relation}`);
			const desired = physical([old]);
			await expect(
				migratePg(
					pool,
					{ physical: desired },
					{ ...grant(name), mode: 'check' },
				),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'drop_column', column: 'nickname' }],
			});
			await expect(
				migratePg(pool, { physical: desired }, grant(name)),
			).resolves.toStrictEqual({ kind: 'applied', applied: ['drop_column'] });
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1 }]);
		});

		it.each(['external', 'managed'] as const)(
			'preserves a %s dependent index',
			async (kind) => {
				const pool = removalPool;
				const name = `late_drop_${kind}_index`;
				const index = `${name}_dep`;
				const relation = `"${schema}"."${name}"`;
				const indexDefinition = { name: index, columns: ['nickname'] };
				const old =
					kind === 'managed'
						? { ...table(name), indexes: [indexDefinition] }
						: table(name);
				await migratePg(pool, { physical: physical([old]) });
				if (kind === 'external')
					await pool.query(`CREATE INDEX "${index}" ON ${relation} (nickname)`);
				const options =
					kind === 'external'
						? {
								...grant(name),
								externalIndexes: [{ table: name, name: index }],
							}
						: grant(name);
				const desired = physical([table(name, false)]);
				await expect(
					migratePg(
						pool,
						{
							physical: desired,
							...('externalIndexes' in options
								? { externalIndexes: options.externalIndexes }
								: {}),
						},
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: expect.stringContaining(index),
				});
				await expect(
					migratePg(
						pool,
						{
							physical: desired,
							...('externalIndexes' in options
								? { externalIndexes: options.externalIndexes }
								: {}),
						},
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: expect.stringContaining(index),
				});
				expect(
					(
						await pool.query('SELECT to_regclass($1)::text AS dependency', [
							`${schema}.${index}`,
						])
					).rows,
				).toStrictEqual([{ dependency: `${schema}.${index}` }]);
			},
		);

		it('refuses leaving a zero-column table', async () => {
			const pool = removalPool;
			const name = 'late_drop_cannot_leave_empty';
			const relation = `"${schema}"."${name}"`;
			const current: TableIR = {
				name,
				columns: [{ name: 'source', type: 'integer', nullable: true }],
				indexes: [],
				foreignKeys: [],
			};
			await migratePg(pool, { physical: physical([current]) });
			await pool.query(`INSERT INTO ${relation} VALUES (47)`);
			const target = physical([{ ...current, columns: [] }]);
			const options = grant(name, 'source');
			const refuses = {
				refusal: 'unsupported-change',
				detail: `converge refuses drop_column ${name}.source: the target model would leave a zero-column table`,
			};
			await expect(
				migratePg(pool, { physical: target }, { ...options, mode: 'check' }),
			).rejects.toMatchObject(refuses);
			await expect(
				migratePg(pool, { physical: target }, options),
			).rejects.toMatchObject(refuses);
			const withReplacement = physical([
				{
					...current,
					columns: [{ ...current.columns[0]!, name: 'replacement' }],
				},
			]);
			const lateOptions = {
				...options,
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'remove-replacement-before-late-drop',
						digest: 'v1',
						apply: (tx: PgApplicationStepTx) =>
							tx
								.query(`ALTER TABLE ${relation} DROP COLUMN replacement`)
								.then(() => undefined),
					},
				] as const,
			};
			await expect(
				migratePg(
					pool,
					{ physical: withReplacement, steps: lateOptions.steps },
					{ allowDropColumns: lateOptions.allowDropColumns },
				),
			).resolves.toStrictEqual({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0'],
				notStartedStepKeys: ['converge:1'],
				detail: expect.stringContaining('no other user column would remain'),
			});
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ source: 47 }]);
		});

		it('requires positive catalogue absence for an inert grant', async () => {
			const pool = removalPool;
			const name = 'late_drop_unknown_absence';
			const desired = physical([table(name, false)]);
			const log: string[] = [];
			const watched = watchRemovalPool(async (sql) => {
				if (sql.includes('AS "otherColumn"'))
					throw new Error('injected unavailable catalogue evidence');
				return undefined;
			}, log);
			try {
				await expect(
					migratePg(watched, { physical: desired }, grant(name)),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: `converge refuses drop_column ${name}.nickname: injected unavailable catalogue evidence`,
				});
				expect(
					log.some(
						(sql) =>
							sql.includes('DROP COLUMN') ||
							sql.startsWith(`CREATE TABLE "${schema}"."${name}"`),
					),
				).toBe(false);
				const withoutGrant = await migratePg(
					pool,
					{ physical: desired },
					{
						mode: 'check',
					},
				);
				await expect(
					migratePg(
						pool,
						{ physical: desired },
						{ ...grant(name), mode: 'check' },
					),
				).resolves.toStrictEqual(withoutGrant);
				await expect(
					migratePg(pool, { physical: desired }, grant(name)),
				).resolves.toStrictEqual({
					kind: 'applied',
					applied: ['create_table'],
				});
			} finally {
				await watched.end();
			}
		});

		it('keeps an absent permission inert for a quoted deployment role', async () => {
			const pool = removalPool;
			const name = 'late_drop_inert_case';
			const live = 'late_drop_live_case';
			const role = `"${schema}_Quoted"`;
			const lowercase = `"${schema}_quoted"`;
			const desired = physical([table(name, false), table(live)]);
			await pool.query(
				`CREATE ROLE ${lowercase}; CREATE ROLE ${role} SUPERUSER`,
			);
			const deploymentPool = new pg.Pool({
				connectionString: removalUrl,
				options: `-c role=${schema}_Quoted`,
			});
			try {
				await expect(
					migratePg(deploymentPool, { physical: desired }, grant(name)),
				).resolves.toStrictEqual({
					kind: 'applied',
					applied: ['create_table', 'create_table'],
				});
				const address = await tableAddress(pool, name);
				const chain = await readPgLedgerAddressChain(pool, ledgerHome, address);
				expect(chain.terminalMember).toMatchObject({
					eventKind: 'observed',
					controller: `${schema}_Quoted`,
				});
				await expect(
					migratePg(
						deploymentPool,
						{ physical: desired, requireAdoptionController: true },
						{ mode: 'check' },
					),
				).resolves.toStrictEqual({ kind: 'no-drift' });
				await pool.query(
					`INSERT INTO "${schema}"."${live}" VALUES (1, 'source')`,
				);
				await expect(
					migratePg(
						deploymentPool,
						{ physical: physical([table(live, false)]) },
						grant(live),
					),
				).rejects.toMatchObject({
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining('ledger role spelling'),
				});
				expect(
					(await pool.query(`SELECT * FROM "${schema}"."${live}"`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'source' }]);
			} finally {
				await deploymentPool.end();
				await pool.query(
					`DROP TABLE IF EXISTS "${schema}"."${name}", "${schema}"."${live}"; DROP ROLE ${role}; DROP ROLE ${lowercase}`,
				);
			}
		});

		it('refuses unavailable controller evidence before backfill', async () => {
			const pool = removalPool;
			const name = 'late_drop_controller_unavailable';
			await migratePg(pool, { physical: physical([table(name)]) });
			const desired = physical([table(name, false)]);
			const log: string[] = [];
			const watched = watchRemovalPool(async (sql) => {
				if (
					sql.includes(
						'FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) current_user',
					)
				)
					throw new Error('injected unavailable controller evidence');
				return undefined;
			}, log);
			try {
				const refused = {
					refusal: 'execution-refused',
					detail: `converge refuses drop_column ${name}.nickname: injected unavailable controller evidence`,
				};
				const apply = vi.fn(async () => {});
				const options = {
					...grant(name),
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: 'controller-evidence-backfill',
							digest: 'v1',
							apply,
						},
					] as const,
				};
				await expect(
					migratePg(
						watched,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject(refused);
				await expect(
					migratePg(
						watched,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject(refused);
				expect(apply).not.toHaveBeenCalled();
				expect(log.some((sql) => sql.includes(' DROP COLUMN '))).toBe(false);
			} finally {
				await watched.end();
			}
		});

		it('discards a generated-DDL client changed by an event trigger (#1420)', async () => {
			const name = 'event_trigger_session_client';
			const event = `${schema}_session_event`;
			const audit = `${schema}_session_audit`;
			const sessionPool = new pg.Pool({
				connectionString: removalUrl,
				max: 1,
				options: '-c TimeZone=UTC',
			});
			const notifications: string[] = [];
			sessionPool.on('connect', (client) => {
				client.on('notice', ({ message }) => {
					if (message === 'migration time zone changed')
						notifications.push(message);
				});
			});
			const state = async () =>
				(
					await sessionPool.query(
						"SELECT pg_backend_pid() AS pid, current_setting('TimeZone') AS timezone, (TIMESTAMPTZ '2026-03-01 02:00:00+00'::date)::text AS day",
					)
				).rows[0];
			try {
				const initial = physical([table(name, false)]);
				const desired = physical([table(name)]);
				await expect(
					migratePg(sessionPool, { physical: initial }),
				).resolves.toStrictEqual({
					kind: 'applied',
					applied: ['create_table'],
				});
				await sessionPool.query(
					`CREATE TABLE public."${audit}" (tag text, pid integer, timezone text)`,
				);
				await sessionPool.query(`
					CREATE FUNCTION "${schema}".change_migration_timezone() RETURNS event_trigger
					LANGUAGE plpgsql AS $$ BEGIN
						PERFORM set_config('TimeZone', 'Pacific/Honolulu', false);
						RAISE NOTICE 'migration time zone changed';
						INSERT INTO public."${audit}" VALUES (TG_TAG, pg_backend_pid(), current_setting('TimeZone'));
					END $$`);
				await sessionPool.query(`
					CREATE EVENT TRIGGER "${event}" ON ddl_command_end
					WHEN TAG IN ('ALTER TABLE')
					EXECUTE FUNCTION "${schema}".change_migration_timezone()`);
				const utc = { timezone: 'UTC', day: '2026-03-01' };
				const beforeCheck = await state();
				await expect(
					migratePg(sessionPool, { physical: desired }, { mode: 'check' }),
				).resolves.toMatchObject({ kind: 'would-apply' });
				const afterCheck = await state();
				expect(afterCheck).toMatchObject(utc);
				expect(notifications).toStrictEqual([]);
				await expect(
					migratePg(sessionPool, { physical: initial }),
				).resolves.toStrictEqual({ kind: 'no-drift', applied: [] });
				expect(await state()).toMatchObject(utc);
				expect(notifications).toStrictEqual([]);
				expect(
					(await sessionPool.query(`SELECT tag FROM public."${audit}"`)).rows,
				).toStrictEqual([]);
				const before = await state();
				await expect(
					migratePg(sessionPool, { physical: desired }),
				).resolves.toStrictEqual({ kind: 'applied', applied: ['add_column'] });
				const after = await state();
				expect(notifications).toStrictEqual(['migration time zone changed']);
				expect(
					(
						await sessionPool.query(
							`SELECT tag, pid, timezone FROM public."${audit}"`,
						)
					).rows,
				).toStrictEqual([
					{ tag: 'ALTER TABLE', pid: before.pid, timezone: 'Pacific/Honolulu' },
				]);
				expect(after).toMatchObject(utc);
				expect(after.pid).not.toBe(before.pid);
				expect(afterCheck.pid).not.toBe(beforeCheck.pid);
			} finally {
				try {
					await removalPool.query(`
						DROP EVENT TRIGGER IF EXISTS "${event}";
						DROP FUNCTION IF EXISTS "${schema}".change_migration_timezone();
						DROP TABLE IF EXISTS public."${audit}";
					`);
				} finally {
					await sessionPool.end();
				}
			}
		});

		/**
		 * Runs `work` on a one-connection pool with its own values for the four
		 * settings, none of them the server's default. The trigger reports the
		 * value it finds, then changes the session at every matching command,
		 * scratch tables included.
		 */
		async function withSettingTrigger<T>(
			input: {
				readonly tags: readonly string[];
				readonly setting: string;
				readonly value: string;
				/** Only a statement matching this regular expression counts. */
				readonly statement?: string;
			},
			work: (session: {
				readonly pool: pg.Pool;
				readonly triggerSql: readonly [string, string];
				/** `<tag> <object identity> under <value found>`, in firing order. */
				readonly fired: readonly string[];
				readonly storedExpressions: () => Promise<readonly unknown[]>;
			}) => Promise<T>,
		): Promise<T> {
			const event = `${schema}_setting_event`;
			const handler = `public."${schema}_change_setting"`;
			const fired: string[] = [];
			const pool = new pg.Pool({
				connectionString: removalUrl,
				max: 1,
				options: `-c TimeZone=Asia/Tokyo -c DateStyle=ISO,DMY -c IntervalStyle=sql_standard -c search_path=${schema}_configured,public`,
			});
			pool.on('connect', (client) => {
				client.on('notice', ({ message }) => {
					if (message?.startsWith('setting ')) fired.push(message.slice(8));
				});
			});
			try {
				return await work({
					pool,
					fired,
					triggerSql: [
						`
							CREATE FUNCTION ${handler}() RETURNS event_trigger
							LANGUAGE plpgsql AS $$ BEGIN
								IF current_query() !~ '${input.statement ?? ''}' THEN RETURN; END IF;
								RAISE NOTICE 'setting % % under %', TG_TAG,
									(SELECT min(command.object_identity) FROM pg_event_trigger_ddl_commands() command WHERE TG_TAG LIKE '% ' || upper(command.object_type)),
									current_setting('${input.setting}');
								PERFORM set_config('${input.setting}', '${input.value}', false),
									set_config('application_name', 'set_by_trigger', false);
							END $$`,
						`CREATE EVENT TRIGGER "${event}" ON ddl_command_end
							WHEN TAG IN (${input.tags.map((tag) => `'${tag}'`).join(', ')})
							EXECUTE FUNCTION ${handler}()`,
					],
					storedExpressions: async () =>
						(
							await pool.query(
								`SELECT relation.relname AS "table",
								        (SELECT string_agg(attribute.attname || ' = ' || pg_get_expr(stored.adbin, stored.adrelid), '; ' ORDER BY attribute.attnum)
								           FROM pg_attrdef stored
								           JOIN pg_attribute attribute ON attribute.attrelid = stored.adrelid AND attribute.attnum = stored.adnum
								          WHERE stored.adrelid = relation.oid) AS defaults,
								        (SELECT string_agg(pg_get_expr(item.conbin, item.conrelid), '; ')
								           FROM pg_constraint item WHERE item.conrelid = relation.oid AND item.contype = 'c') AS checks,
								        (SELECT string_agg(pg_get_expr(item.indpred, item.indrelid), '; ')
								           FROM pg_index item WHERE item.indrelid = relation.oid AND item.indpred IS NOT NULL) AS predicates
								   FROM pg_class relation
								  WHERE relation.relnamespace = $1::regnamespace AND relation.relkind = 'r' AND relation.relname LIKE 'setting_%'
								  ORDER BY 1`,
								[schema],
							)
						).rows,
				});
			} finally {
				try {
					await removalPool.query(`
						DROP EVENT TRIGGER IF EXISTS "${event}";
						DROP FUNCTION IF EXISTS ${handler}();`);
				} finally {
					await pool.end();
				}
			}
		}

		const settingCases = [
			{
				setting: 'TimeZone',
				value: 'Pacific/Honolulu',
				column: { type: 'timestamp' },
				authored: "TIMESTAMPTZ '2026-03-01 02:00:00'",
				literal: '2026-03-01 02:00:00',
				stored: "'2026-03-01 02:00:00+09'::timestamp with time zone",
			},
			{
				setting: 'DateStyle',
				value: 'SQL, MDY',
				column: { type: 'date' },
				authored: "DATE '02/03/2026'",
				literal: '02/03/2026',
				stored: "'2026-03-02'::date",
			},
			{
				setting: 'IntervalStyle',
				value: 'postgres',
				column: { type: 'string', originalDbType: 'interval' },
				authored: "INTERVAL '-1 day 02:00:00'",
				literal: '-1 day 02:00:00',
				stored: "'-1 2:00:00'::interval",
			},
			{
				setting: 'search_path',
				value: 'public',
				column: { type: 'integer' },
				authored: 'setting_pick()',
				stored: 'setting_pick()',
			},
		] as readonly {
			readonly setting: string;
			readonly value: string;
			readonly column: Pick<
				TableIR['columns'][number],
				'type' | 'originalDbType'
			>;
			readonly authored: string;
			/** `migratePg` adds a column to a managed table with a literal default only. */
			readonly literal?: string;
			readonly stored: string;
		}[];

		it.each(
			settingCases.flatMap((row) => [
				// Installed by a step, the trigger spares the comparison's own scratch tables.
				{ ...row, installed: 'after the comparison (#1612)' as const },
				{ ...row, installed: 'before the call (#1745)' as const },
			]),
		)(
			'creates defaults, checks and partial indexes under the configured $setting when a trigger changes it at every statement, installed $installed',
			async ({ setting, value, column, authored, stored, installed }) => {
				const configured = `"${schema}_configured"`;
				const names = ['a', 'b'].map(
					(suffix) => `setting_${suffix}_${setting.toLowerCase()}`,
				);
				await removalPool.query(`
				CREATE SCHEMA ${configured};
				CREATE FUNCTION ${configured}.setting_pick() RETURNS integer IMMUTABLE LANGUAGE sql AS 'SELECT 1';
				CREATE FUNCTION public.setting_pick() RETURNS integer IMMUTABLE LANGUAGE sql AS 'SELECT 2';`);
				try {
					await withSettingTrigger(
						{
							tags: ['CREATE TABLE', 'CREATE INDEX', 'ALTER TABLE'],
							setting,
							value,
						},
						async ({ pool, triggerSql, fired, storedExpressions }) => {
							const early = installed === 'before the call (#1745)';
							if (early) for (const sql of triggerSql) await pool.query(sql);
							const declared = physical(
								names.map((name) => ({
									...table(name, false),
									columns: [
										{ name: 'id', type: 'integer', nullable: false },
										{
											name: 'chosen',
											...column,
											nullable: true,
											default: { sql: authored },
										},
									],
									checkConstraints: [
										{
											name: `${name}_check`,
											expression: `chosen <> ${authored}`,
										},
									],
									indexes: [
										{
											name: `${name}_partial`,
											columns: ['id'],
											unique: false,
											where: `chosen <> ${authored}`,
										},
									],
								})),
							);
							await expect(
								migratePg(pool, {
									physical: declared,
									...(early
										? {}
										: {
												steps: [
													beforeDdl(
														`setting-trigger-${setting}`,
														...triggerSql,
													),
												],
											}),
								}),
							).resolves.toMatchObject({ kind: 'applied' });
							const expression = `(chosen <> ${stored})`;
							expect(await storedExpressions()).toStrictEqual(
								names.map((name) => ({
									table: name,
									defaults: `chosen = ${stored}`,
									checks: expression,
									predicates: expression,
								})),
							);
							await expect(
								migratePg(pool, { physical: declared }),
							).resolves.toMatchObject({ kind: 'no-drift' });
							expect(
								new Set(
									fired
										.filter((line) => line.includes('pg_temp'))
										.map((line) => line.split(' pg_temp')[0]),
								),
							).toStrictEqual(
								new Set(['CREATE TABLE', 'CREATE INDEX', 'ALTER TABLE']),
							);
						},
					);
				} finally {
					await removalPool.query(`
					DROP TABLE IF EXISTS ${names.map((name) => `"${schema}"."${name}"`).join(', ')};
					DROP FUNCTION public.setting_pick();
					DROP SCHEMA ${configured} CASCADE;`);
				}
			},
		);

		it('observes an authored CHECK and predicate as equivalent to the text PostgreSQL gives them at a second reading (#1951)', async () => {
			const pool = await getTestPool();
			const name = 'second_reading';
			const authored = "status IN ('open', 'closed')";
			const once =
				"((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[]))";
			const twice =
				"((status)::text = ANY (ARRAY[('open'::character varying)::text, ('closed'::character varying)::text]))";
			try {
				await pool.query(`
					CREATE TABLE "${schema}"."${name}" (
						"id" integer NOT NULL PRIMARY KEY,
						"status" varchar(255) NOT NULL,
						CONSTRAINT "${name}_check" CHECK (${once})
					);
					CREATE INDEX "${name}_partial" ON "${schema}"."${name}" ("id") WHERE ${once};
					ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${name}_row" CHECK ("${name}" IS NOT NULL);
					ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${name}_new" CHECK (${once}) NOT VALID;
					CREATE FUNCTION "${schema}".lower(text) RETURNS text IMMUTABLE LANGUAGE sql AS 'SELECT $1';
					ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${name}_lower" CHECK ("${schema}".lower(status) = 'open');`);
				const issuer = createPgObservationIssuer();
				const context = await readPgObservationContextFromLessor(
					createPgTransitionLessor(pool),
					schema,
				);
				const observe = async (
					detail: Record<string, JsonValue>,
					searchPath?: string,
				) => {
					const client = await pool.connect();
					try {
						if (searchPath !== undefined)
							await client.query(`SET search_path TO ${searchPath}`);
						return await issuer.execute(
							{
								kind: 'postgresql.expression.deparse',
								scope: [],
								detail: {
									schema,
									table: name,
									category: 'predicate',
									...detail,
								},
							},
							client as unknown as Parameters<typeof issuer.execute>[1],
							context,
						);
					} finally {
						await client.query('RESET search_path');
						client.release();
					}
				};
				const check = {
					surface: 'table-check',
					constraint: `${name}_check`,
				};
				// PostgreSQL names the table in a whole-row condition, so the scratch
				// table cannot read it back.
				expect(
					await observe({
						surface: 'table-check',
						constraint: `${name}_row`,
						expression: 'id > 0',
					}),
				).toMatchObject({
					result: {
						value: {
							equivalentToCatalog: false,
							desiredCanonical: 'CHECK ((id > 0))',
						},
					},
				});
				expect(
					await observe({
						surface: 'table-check',
						constraint: `${name}_new`,
						expression: authored,
					}),
				).toMatchObject({ result: { value: { equivalentToCatalog: false } } });
				// On this path PostgreSQL writes the live function without its schema.
				expect(
					await observe(
						{
							surface: 'table-check',
							constraint: `${name}_lower`,
							expression: "pg_catalog.lower(status) = 'open'",
						},
						`"${schema}", pg_catalog`,
					),
				).toMatchObject({
					result: {
						value: {
							equivalentToCatalog: false,
							catalogCanonical:
								"CHECK ((lower((status)::text) = 'open'::text))",
						},
					},
				});
				const index = { surface: 'index-predicate', index: `${name}_partial` };
				expect(await observe({ ...check, expression: authored })).toMatchObject(
					{
						result: {
							value: {
								equivalentToCatalog: true,
								desiredCanonical: `CHECK (${twice})`,
								catalogCanonical: `CHECK (${twice})`,
								desiredPredicateCanonical: twice,
								catalogPredicateCanonical: twice,
								expression: { text: `CHECK (${twice})` },
								predicate: { text: twice },
							},
						},
					},
				);
				expect(await observe({ ...index, expression: authored })).toMatchObject(
					{
						result: {
							value: {
								equivalentToCatalog: true,
								desiredCanonical: twice,
								catalogCanonical: twice,
								predicate: { text: twice },
							},
						},
					},
				);
				for (const surface of [check, index])
					expect(
						await observe({
							...surface,
							expression: "status IN ('open', 'archived')",
						}),
					).toMatchObject({
						result: { value: { equivalentToCatalog: false } },
					});
			} finally {
				await pool.query(`
					DROP TABLE IF EXISTS "${schema}"."${name}";
					DROP FUNCTION IF EXISTS "${schema}".lower(text);`);
			}
		});

		it('proves existing indexes and expressions under the configured time zone when a trigger changes it on scratch tables (#1745)', async () => {
			const authored = "TIMESTAMPTZ '2026-03-01 02:00:00'";
			const stored = "'2026-03-01 02:00:00+09'::timestamp with time zone";
			const name = 'setting_adopted';
			try {
				await withSettingTrigger(
					{
						tags: ['CREATE TABLE', 'CREATE INDEX', 'ALTER TABLE'],
						setting: 'TimeZone',
						value: 'Pacific/Honolulu',
					},
					async ({ pool, triggerSql }) => {
						await pool.query(`
							CREATE TABLE "${schema}"."${name}" (
								"id" integer NOT NULL PRIMARY KEY,
								"at" timestamptz DEFAULT ${authored},
								CONSTRAINT "${name}_check" CHECK (at >= ${authored})
							);
							CREATE INDEX "${name}_partial" ON "${schema}"."${name}" ("id") WHERE at >= ${authored};`);
						for (const sql of triggerSql) await pool.query(sql);
						const issuer = createPgObservationIssuer();
						const context = await readPgObservationContextFromLessor(
							createPgTransitionLessor(pool),
							schema,
						);
						const observe = async (detail: Record<string, JsonValue>) => {
							const client = await pool.connect();
							try {
								return await issuer.execute(
									{
										kind: 'postgresql.expression.deparse',
										scope: [],
										detail: { schema, table: name, ...detail },
									},
									client as unknown as Parameters<typeof issuer.execute>[1],
									context,
								);
							} finally {
								client.release();
							}
						};
						expect(
							await observe({
								surface: 'column-default',
								category: 'scalar',
								column: 'at',
								left: { kind: 'portable', ast: '2026-03-01 02:00:00' },
								right: { sql: stored },
							}),
						).toMatchObject({
							result: { value: { desiredCanonical: stored } },
						});
						expect(
							await observe({
								surface: 'table-check',
								category: 'predicate',
								constraint: `${name}_check`,
								expression: `at >= ${authored}`,
							}),
						).toMatchObject({
							result: {
								value: {
									desiredCanonical: `CHECK ((at >= ${stored}))`,
								},
							},
						});
						expect(
							await observe({
								surface: 'index-predicate',
								category: 'predicate',
								index: `${name}_partial`,
								expression: `at >= ${authored}`,
							}),
						).toMatchObject({
							result: { value: { desiredCanonical: `(at >= ${stored})` } },
						});
						await expect(
							migratePg(
								pool,
								{
									physical: physical([
										{
											...table(name, false),
											columns: [
												{ name: 'id', type: 'integer', nullable: false },
												{
													name: 'at',
													type: 'timestamp',
													nullable: true,
													default: { sql: authored },
												},
											],
											checkConstraints: [
												{
													name: `${name}_check`,
													expression: `at >= ${authored}`,
												},
											],
											indexes: [
												{
													name: `${name}_partial`,
													columns: ['id'],
													unique: false,
													where: `at >= ${authored}`,
												},
											],
										},
									]),
								},
								{ initialize: 'adopt-existing' },
							),
						).resolves.toMatchObject({
							applied: ['adopt_table', 'adopt_index'],
						});
					},
				);
			} finally {
				await removalPool.query(`DROP TABLE IF EXISTS "${schema}"."${name}"`);
			}
		});

		it('puts the configured time zone back before each generated statement and for its transaction only (#1612)', async () => {
			const session: unknown[] = [];
			try {
				await withSettingTrigger(
					{
						tags: ['CREATE TABLE', 'CREATE INDEX'],
						setting: 'TimeZone',
						value: 'Pacific/Honolulu',
					},
					async ({ pool, triggerSql, fired, storedExpressions }) => {
						for (const sql of triggerSql) await pool.query(sql);
						await expect(
							migratePg(pool, {
								physical: physical([
									{
										...table('setting_parent', false),
										columns: [
											{ name: 'id', type: 'integer', nullable: false },
											{
												name: 'at',
												type: 'timestamp',
												nullable: true,
												default: { sql: "TIMESTAMPTZ '2026-03-01 02:00:00'" },
											},
										],
										primaryKey: ['id'],
									},
									{
										...table('setting_child', false),
										columns: [
											{ name: 'id', type: 'integer', nullable: false },
											{ name: 'parent_id', type: 'integer', nullable: true },
										],
										foreignKeys: [
											{
												columns: ['parent_id'],
												references: {
													table: 'setting_parent',
													columns: ['id'],
												},
											},
										],
									},
								]),
								steps: [
									beforeDdl(
										'setting-before',
										`CREATE TABLE "${schema}".created_by_step (x integer)`,
									),
									{
										kind: 'once',
										id: 'setting-after',
										digest: 'v1',
										phase: 'after-generated-ddl',
										apply: async (tx) => {
											session.push(
												...(
													await tx.query(
														`SELECT current_setting('TimeZone') AS timezone, current_setting('application_name') AS application`,
													)
												).rows,
											);
										},
									},
								],
							}),
						).resolves.toMatchObject({ kind: 'applied' });
						expect(
							fired.filter((line) => /setting_(parent|child)/.test(line)),
						).toStrictEqual([
							`CREATE TABLE ${schema}.setting_parent under Asia/Tokyo`,
							`CREATE TABLE ${schema}.setting_child under Asia/Tokyo`,
							`CREATE INDEX ${schema}.idx_setting_child_parent_id under Asia/Tokyo`,
						]);
						expect(session).toStrictEqual([
							{ timezone: 'Pacific/Honolulu', application: 'set_by_trigger' },
						]);
						expect(await storedExpressions()).toStrictEqual([
							{
								table: 'setting_child',
								defaults: null,
								checks: null,
								predicates: null,
							},
							{
								table: 'setting_parent',
								defaults:
									"at = '2026-03-01 02:00:00+09'::timestamp with time zone",
								checks: null,
								predicates: null,
							},
						]);
					},
				);
			} finally {
				await removalPool.query(
					`DROP TABLE IF EXISTS "${schema}".setting_child, "${schema}".setting_parent, "${schema}".created_by_step`,
				);
			}
		});

		it.each(settingCases)(
			'adds columns and a partial index to a managed table under the configured $setting when a trigger changes it at every statement (#1612)',
			async ({ setting, value, column, authored, literal, stored }) => {
				const configured = `"${schema}_configured"`;
				const initial: TableIR = {
					...table('setting_added', false),
					columns: [{ name: 'id', type: 'integer', nullable: false }],
				};
				const desired: TableIR = {
					...initial,
					columns: [
						...initial.columns,
						{ name: 'a_count', type: 'integer', nullable: false, default: 0 },
						{
							name: 'chosen',
							...column,
							...(literal === undefined
								? { nullable: true }
								: { nullable: false, default: literal }),
						},
					],
					indexes: [
						{
							name: 'setting_added_partial',
							columns: ['id'],
							unique: false,
							where: `chosen <> ${authored}`,
						},
					],
				};
				await removalPool.query(`
				CREATE SCHEMA ${configured};
				CREATE FUNCTION ${configured}.setting_pick() RETURNS integer IMMUTABLE LANGUAGE sql AS 'SELECT 1';
				CREATE FUNCTION public.setting_pick() RETURNS integer IMMUTABLE LANGUAGE sql AS 'SELECT 2';`);
				try {
					await withSettingTrigger(
						{ tags: ['ALTER TABLE', 'CREATE INDEX'], setting, value },
						async ({ pool, triggerSql, fired, storedExpressions }) => {
							await migratePg(pool, { physical: physical([initial]) });
							const { found } = (
								await pool.query(
									`SELECT current_setting('${setting}') AS found`,
								)
							).rows[0];
							for (const sql of triggerSql) await pool.query(sql);
							await expect(
								migratePg(pool, {
									physical: physical([desired]),
									existingTableIndexes: 'build-in-transaction',
								}),
							).resolves.toStrictEqual({
								kind: 'applied',
								applied: ['add_column', 'add_column', 'create_index'],
							});
							expect(await storedExpressions()).toStrictEqual([
								{
									table: 'setting_added',
									defaults:
										literal === undefined
											? 'a_count = 0'
											: `a_count = 0; chosen = ${stored}`,
									checks: null,
									predicates: `(chosen <> ${stored})`,
								},
							]);
							expect(
								fired.filter((line) =>
									line.includes(` ${schema}.setting_added`),
								),
							).toStrictEqual([
								`ALTER TABLE ${schema}.setting_added under ${found}`,
								`ALTER TABLE ${schema}.setting_added under ${found}`,
								`CREATE INDEX ${schema}.setting_added_partial under ${found}`,
							]);
						},
					);
				} finally {
					await removalPool.query(`
					DROP TABLE IF EXISTS "${schema}".setting_added;
					DROP FUNCTION public.setting_pick();
					DROP SCHEMA ${configured} CASCADE;`);
				}
			},
		);

		it.each([
			{ statement: 'ALTER TABLE .* DROP COLUMN "other"', kind: 'drop_column' },
			{ statement: 'ALTER TABLE .* ADD COLUMN "another"', kind: 'add_column' },
			{
				statement: 'ALTER TABLE .* "other" TYPE ',
				kind: 'alter_column_type',
			},
			{
				statement: 'ALTER TABLE .* "other" SET NOT NULL',
				kind: 'alter_column_nullable',
			},
			{
				statement: 'ALTER TABLE .* "other" DROP NOT NULL',
				kind: 'alter_column_nullable',
			},
			{ statement: 'CREATE TYPE .*"setting_enum"', kind: 'create_enum' },
			{
				statement: 'CREATE SEQUENCE .*"setting_sequence"',
				kind: 'create_sequence',
			},
		])(
			'compares expressions under the configured time zone when only $statement on scratch objects fires the trigger (#1745)',
			async ({ statement, kind }) => {
				const authored = "TIMESTAMPTZ '2026-03-01 02:00:00'";
				const name = 'setting_shaped';
				const other = {
					name: 'other',
					type: 'integer',
					nullable: true,
				} as const;
				const reshaped: TableIR['columns'] =
					kind === 'drop_column'
						? []
						: [
								{
									...other,
									...(kind === 'alter_column_type' ? { type: 'bigint' } : {}),
									nullable: !statement.includes('SET NOT NULL'),
								},
								...(kind === 'add_column'
									? [{ ...other, name: 'another' }]
									: []),
							];
				const tag = statement.split(' ').slice(0, 2).join(' ');
				try {
					await withSettingTrigger(
						{
							tags: [tag],
							setting: 'TimeZone',
							value: 'Pacific/Honolulu',
							statement,
						},
						async ({ pool, triggerSql, fired }) => {
							await pool.query(`
								CREATE TABLE "${schema}"."${name}" (
									"id" integer NOT NULL PRIMARY KEY,
									"at" timestamptz DEFAULT ${authored},
									"other" integer ${statement.includes('DROP NOT NULL') ? 'NOT NULL' : ''},
									CONSTRAINT "${name}_check" CHECK (at >= ${authored})
								);
								CREATE INDEX "${name}_partial" ON "${schema}"."${name}" ("id") WHERE at >= ${authored};`);
							for (const sql of triggerSql) await pool.query(sql);
							const diff = await comparePhysicalDatabaseSchema(
								createPgAdapter(pool),
								createPgPhysicalModel({
									mode: 'physical',
									schema,
									model: model(
										[
											{
												...table(name, false),
												columns: [
													{ name: 'id', type: 'integer', nullable: false },
													{
														name: 'at',
														type: 'timestamp',
														originalDbType: 'timestamptz',
														nullable: true,
														default: { sql: authored },
													},
													...reshaped,
												],
												checkConstraints: [
													{
														name: `${name}_check`,
														expression: `at >= ${authored}`,
													},
												],
												indexes: [
													{
														name: `${name}_partial`,
														columns: ['id'],
														unique: false,
														where: `at >= ${authored}`,
													},
												],
											},
										],
										kind === 'create_sequence'
											? [{ name: 'setting_sequence' }]
											: [],
										kind === 'create_enum'
											? [{ name: 'setting_enum', values: ['a'] }]
											: [],
									),
								}),
							);
							expect(
								diff.changes
									.filter(
										(change) =>
											change.table === name ||
											/setting_(enum|sequence)/.test(JSON.stringify(change)),
									)
									.map((change) => change.kind),
							).toStrictEqual([kind]);
							expect(
								new Set(fired.map((line) => line.split(' under ')[1])),
							).toStrictEqual(new Set(['Asia/Tokyo']));
						},
					);
				} finally {
					await removalPool.query(`DROP TABLE IF EXISTS "${schema}"."${name}"`);
				}
			},
		);

		it.each(['CREATE TABLE', 'ALTER TABLE'])(
			'reports an owned CHECK healthy under the configured time zone when a trigger changes it at %s on the scratch table (#1745)',
			async (tag) => {
				const authored = "TIMESTAMPTZ '2026-03-01 02:00:00'";
				const name = 'setting_owned';
				const checkName = `${name}_check`;
				const observed: unknown[] = [];
				const repair = vi.fn(async () => {});
				try {
					await withSettingTrigger(
						{
							tags: [tag],
							setting: 'TimeZone',
							value: 'Pacific/Honolulu',
						},
						async ({ pool, triggerSql, fired }) => {
							const desired = physical([
								{
									...table(name, false),
									columns: [
										{ name: 'id', type: 'integer', nullable: false },
										{ name: 'at', type: 'timestamp', nullable: true },
									],
									checkConstraints: [
										{ name: checkName, expression: `at >= ${authored}` },
									],
								},
							]);
							await migratePg(pool, { physical: desired });
							for (const sql of triggerSql) await pool.query(sql);
							await migratePg(pool, {
								physical: desired,
								steps: [
									{
										kind: 'assert',
										id: 'setting-owned',
										digest: 'v1',
										phase: 'after-generated-ddl',
										owns: { checks: [{ table: name, name: checkName }] },
										inspect: async (_tx, owned = emptyOwnedCheckInspection) => {
											observed.push(owned.checks[0]?.state);
											return owned.checks[0]?.state === 'healthy'
												? 'healthy'
												: 'unhealthy';
										},
										apply: repair,
									},
								],
							});
							expect(new Set(observed)).toStrictEqual(new Set(['healthy']));
							expect(repair).not.toHaveBeenCalled();
							expect(
								fired.some((line) =>
									/dbsp_owned_check_|_dbsp_check_canon_copy_/u.test(line),
								),
							).toBe(true);
						},
					);
				} finally {
					await removalPool.query(`DROP TABLE IF EXISTS "${schema}"."${name}"`);
				}
			},
		);

		it.each([
			['migration comparison (#1609)', false],
			['direct schema comparison (#1611)', true],
		])('discards the scratch client after %s', async (_label, direct) => {
			const name = direct
				? 'direct_scratch_session'
				: 'migrate_scratch_session';
			const target = `${schema}_${direct ? 'direct' : 'migrate'}`;
			const event = `"${schema}_scratch_event"`;
			const tableWithDefault: TableIR = {
				...table(name, false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{
						name: 'quantity',
						type: 'integer',
						nullable: false,
						default: { sql: '0' },
					},
				],
			};
			const desired = physical([tableWithDefault], target);
			const sessionPool = new pg.Pool({ connectionString: removalUrl, max: 1 });
			const notices: string[] = [];
			const releaseReasons: unknown[] = [];
			sessionPool.on('release', (reason) => {
				if (reason) releaseReasons.push(reason);
			});
			sessionPool.on('connect', (client) => {
				client.on('notice', ({ message }) => {
					if (message?.startsWith('scratch advisory lock on '))
						notices.push(message);
				});
			});
			const state = async (executor: pg.Pool | pg.PoolClient = sessionPool) =>
				(
					await executor.query<{ pid: number; locked: boolean }>(
						`SELECT pg_backend_pid() AS pid, EXISTS (
							SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
							AND pid = pg_backend_pid() AND classid = 7211420 AND objid = 1
							AND objsubid = 2 AND granted
						) AS locked`,
					)
				).rows[0]!;
			try {
				await removalPool.query(`CREATE SCHEMA "${target}"`);
				await migratePg(
					removalPool,
					{ physical: desired },
					{ initialize: 'pristine' },
				);
				await removalPool.query(`
					CREATE FUNCTION "${schema}".take_scratch_lock() RETURNS event_trigger
					LANGUAGE plpgsql AS $$ BEGIN
						PERFORM pg_advisory_lock(7211420, 1);
						RAISE NOTICE 'scratch advisory lock on %', pg_backend_pid();
					END $$;
					CREATE EVENT TRIGGER ${event} ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
					EXECUTE FUNCTION "${schema}".take_scratch_lock();
				`);
				const comparisons = direct
					? [
							async () => {
								const diff = await comparePhysicalDatabaseSchema(
									createPgAdapter(sessionPool),
									desired,
								);
								expect(diff.changes).toStrictEqual([]);
							},
						]
					: [
							async () => {
								await expect(
									migratePg(
										sessionPool,
										{ physical: desired },
										{ mode: 'check' },
									),
								).resolves.toStrictEqual({ kind: 'no-drift' });
							},
							async () => {
								await expect(
									migratePg(sessionPool, { physical: desired }),
								).resolves.toStrictEqual({ kind: 'no-drift', applied: [] });
							},
						];
				for (const compare of comparisons) {
					const before = await state();
					expect(before.locked).toBe(false);
					notices.length = 0;
					releaseReasons.length = 0;
					await compare();
					expect(notices).toContain(`scratch advisory lock on ${before.pid}`);
					const after = await state();
					expect(after.locked).toBe(false);
					expect(after.pid).not.toBe(before.pid);
					expect(releaseReasons).toContainEqual(
						new Error(
							direct
								? 'dbsp discarded its scratch client'
								: 'converge discarded its migration client',
						),
					);
				}
				if (direct) {
					const borrowed = await sessionPool.connect();
					try {
						const before = await state(borrowed);
						const adapter = createPgAdapter(borrowed, {
							borrowedClient: true,
							managedTransactions: true,
						});
						const diff = await comparePhysicalDatabaseSchema(adapter, desired);
						expect(diff.changes).toStrictEqual([]);
						expect(await state(borrowed)).toStrictEqual({
							pid: before.pid,
							locked: true,
						});
					} finally {
						borrowed.release(true);
					}
				}
			} finally {
				try {
					await removalPool.query(`
						DROP EVENT TRIGGER IF EXISTS ${event};
						DROP FUNCTION IF EXISTS "${schema}".take_scratch_lock();
						DROP SCHEMA IF EXISTS "${target}" CASCADE;
					`);
				} finally {
					await sessionPool.end();
				}
			}
		});

		it('discards the ledger bootstrap client before the next migration phase (#1610)', async () => {
			const admin = await getTestPool();
			const database = `${schema}_p17_initialize`;
			const url = new URL(removalUrl);
			url.pathname = `/${database}`;
			await admin.query(
				`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0`,
			);
			const pool = new pg.Pool({
				connectionString: url.toString(),
				max: 1,
				options: '-c TimeZone=UTC',
			});
			const acquisitions: pg.PoolClient[] = [];
			const releaseReasons: unknown[] = [];
			pool.on('acquire', (client) => acquisitions.push(client));
			pool.on('release', (reason) => {
				if (reason) releaseReasons.push(reason);
			});
			try {
				await pool.query(`
					CREATE SCHEMA "${schema}";
					CREATE TABLE public.ledger_trigger_log (scope text, timezone text);
					CREATE FUNCTION public.record_ledger_timezone() RETURNS event_trigger
					LANGUAGE plpgsql AS $$
					DECLARE ledger_scope text;
					BEGIN
						SELECT command.schema_name INTO ledger_scope
						FROM pg_event_trigger_ddl_commands() command
						WHERE command.schema_name IN ('dbsp_meta', '${schema}')
							AND command.object_type = 'table'
							AND command.object_identity NOT LIKE '%.dated_items';
						IF ledger_scope IS NULL THEN RETURN; END IF;
						INSERT INTO public.ledger_trigger_log
						VALUES (ledger_scope, current_setting('TimeZone'));
						IF ledger_scope = 'dbsp_meta' THEN
							PERFORM set_config('TimeZone', 'Pacific/Honolulu', false);
						END IF;
					END $$;
					CREATE EVENT TRIGGER ledger_timezone ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
					EXECUTE FUNCTION public.record_ledger_timezone();
				`);
				const declared: TableIR = {
					...table('dated_items', false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{
							name: 'at',
							type: 'timestamp',
							nullable: false,
							default: { sql: "TIMESTAMPTZ '2026-03-01 02:00:00'" },
						},
					],
				};
				acquisitions.length = 0;
				releaseReasons.length = 0;
				await expect(
					migratePg(
						pool,
						{ physical: physical([declared]) },
						{ initialize: 'pristine' },
					),
				).resolves.toStrictEqual({
					kind: 'applied',
					applied: ['create_table'],
				});
				const initializationClients = [...acquisitions];
				const initializationReleases = [...releaseReasons];
				await pool.query("SET TIME ZONE 'UTC'");
				const result = await pool.query(
					`SELECT column_default FROM information_schema.columns
					WHERE table_schema = $1 AND table_name = 'dated_items' AND column_name = 'at'`,
					[schema],
				);
				expect(result.rows).toStrictEqual([
					{
						column_default:
							"'2026-03-01 02:00:00+00'::timestamp with time zone",
					},
				]);
				expect(
					(
						await pool.query(
							'SELECT DISTINCT scope, timezone FROM public.ledger_trigger_log ORDER BY scope, timezone',
						)
					).rows,
				).toStrictEqual([
					{ scope: schema, timezone: 'UTC' },
					{ scope: 'dbsp_meta', timezone: 'Pacific/Honolulu' },
					{ scope: 'dbsp_meta', timezone: 'UTC' },
				]);
				expect(initializationClients.length).toBeGreaterThan(1);
				expect(new Set(initializationClients).size).toBe(
					initializationClients.length,
				);
				expect(initializationReleases).toHaveLength(
					initializationClients.length,
				);
				expect(
					initializationReleases.every((reason) => reason instanceof Error),
				).toBe(true);
			} finally {
				await pool.end();
				await admin.query(`DROP DATABASE ${quoteIdent(database)}`);
			}
		});

		it('refuses an enabled applicable event trigger and permits an unrelated event', async () => {
			const pool = removalPool;
			const name = 'late_drop_event_trigger';
			const relation = `"${schema}"."${name}"`;
			const event = `"${schema}_drop_guard"`;
			const rewriteEvent = `"${schema}_rewrite_guard"`;
			const desired = physical([table(name, false)]);
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`
				INSERT INTO ${relation} VALUES (1, 'source');
				CREATE FUNCTION "${schema}".drop_event_guard() RETURNS event_trigger
				LANGUAGE plpgsql AS $$ BEGIN
					IF TG_TAG = 'ALTER TABLE' THEN RAISE EXCEPTION 'drop protection fixture fired'; END IF;
				END $$;
			`);
			try {
				const refused = {
					refusal: 'unsupported-change',
					detail: expect.stringContaining(`${schema}_drop_guard`),
				};
				for (const point of ['ddl_command_start', 'sql_drop']) {
					await pool.query(`CREATE EVENT TRIGGER ${event} ON ${point} WHEN TAG IN ('ALTER TABLE')
						EXECUTE FUNCTION "${schema}".drop_event_guard()`);
					await expect(
						migratePg(
							pool,
							{ physical: desired },
							{
								...grant(name),
								mode: 'check',
							},
						),
					).rejects.toMatchObject(refused);
					await expect(
						migratePg(pool, { physical: desired }, grant(name)),
					).rejects.toMatchObject(refused);
					await pool.query(`DROP EVENT TRIGGER ${event}`);
				}
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'source' }]);
				await pool.query(`CREATE EVENT TRIGGER ${event}
					ON ddl_command_start WHEN TAG IN ('DROP TABLE') EXECUTE FUNCTION "${schema}".drop_event_guard();
					CREATE EVENT TRIGGER ${rewriteEvent}
					ON table_rewrite WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION "${schema}".drop_event_guard()`);
				await expect(
					migratePg(pool, { physical: desired }, grant(name)),
				).resolves.toStrictEqual({ kind: 'applied', applied: ['drop_column'] });
			} finally {
				await pool.query(
					`DROP EVENT TRIGGER IF EXISTS ${event}; DROP EVENT TRIGGER IF EXISTS ${rewriteEvent}`,
				);
			}
		});

		it.each(['all named', 'one unnamed', 'extra absent name'] as const)(
			'checks and applies column removal with event triggers: %s',
			async (scenario) => {
				const pool = removalPool;
				const name = `late_drop_named_${scenario.replaceAll(' ', '_')}`;
				const relation = `"${schema}"."${name}"`;
				const audit = 'public.named_drop_event_log';
				const handler = 'public.record_named_drop_event()';
				const desired = physical([table(name, false)]);
				await migratePg(pool, { physical: physical([table(name)]) });
				await pool.query(`
					INSERT INTO ${relation} VALUES (1, 'source');
					CREATE TABLE ${audit} (name text);
					CREATE FUNCTION ${handler} RETURNS event_trigger
					LANGUAGE plpgsql AS $$ BEGIN
						INSERT INTO ${audit} VALUES (TG_EVENT || ':' || TG_TAG);
					END $$;
				`);
				try {
					await pool.query(`
						CREATE EVENT TRIGGER named_drop_a ON sql_drop
							EXECUTE FUNCTION ${handler};
						CREATE EVENT TRIGGER named_drop_b ON ddl_command_end
							WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION ${handler};
						CREATE EVENT TRIGGER "named_drop_cÉxact" ON sql_drop
							WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION ${handler};
					`);
					const options = {
						...grant(name),
						allowEventTriggers: [
							'named_drop_a',
							'named_drop_b',
							scenario === 'one unnamed'
								? 'named_drop_céxact'
								: 'named_drop_cÉxact',
							...(scenario === 'extra absent name'
								? ['absent_drop_event']
								: []),
						],
					};
					if (scenario === 'one unnamed') {
						const expected = {
							refusal: 'unsupported-change',
							detail: `converge refuses drop_column ${name}.nickname: event trigger named_drop_cÉxact can run for the drop`,
						};
						const latin1ClientPool = new pg.Pool({
							connectionString: removalUrl,
							max: 1,
						});
						try {
							await latin1ClientPool.query("SET client_encoding TO 'LATIN1'");
							await expect(
								migratePg(
									latin1ClientPool,
									{ physical: desired },
									{
										...options,
										mode: 'check',
									},
								),
							).rejects.toMatchObject(expected);
							await latin1ClientPool.query("SET client_encoding TO 'LATIN1'");
							await expect(
								migratePg(latin1ClientPool, { physical: desired }, options),
							).rejects.toMatchObject(expected);
						} finally {
							await latin1ClientPool.end();
						}
						expect(
							(await pool.query(`SELECT * FROM ${relation}`)).rows,
						).toStrictEqual([{ id: 1, nickname: 'source' }]);
						expect(
							(await pool.query(`SELECT * FROM ${audit}`)).rows,
						).toStrictEqual([]);
					} else {
						await expect(
							migratePg(
								pool,
								{ physical: desired },
								{ ...options, mode: 'check' },
							),
						).resolves.toMatchObject({
							kind: 'would-apply',
							steps: [{ kind: 'drop_column', table: name, column: 'nickname' }],
						});
						expect(
							(await pool.query(`SELECT * FROM ${audit}`)).rows,
						).toStrictEqual([]);
						await expect(
							migratePg(pool, { physical: desired }, options),
						).resolves.toStrictEqual({
							kind: 'applied',
							applied: ['drop_column'],
						});
						expect(
							(await pool.query(`SELECT * FROM ${relation}`)).rows,
						).toStrictEqual([{ id: 1 }]);
						expect(
							(await pool.query(`SELECT name FROM ${audit} ORDER BY name`))
								.rows,
						).toStrictEqual([
							{ name: 'ddl_command_end:ALTER TABLE' },
							{ name: 'sql_drop:ALTER TABLE' },
							{ name: 'sql_drop:ALTER TABLE' },
						]);
					}
				} finally {
					await pool.query(`
						DROP EVENT TRIGGER IF EXISTS named_drop_a;
						DROP EVENT TRIGGER IF EXISTS named_drop_b;
						DROP EVENT TRIGGER IF EXISTS "named_drop_cÉxact";
						DROP FUNCTION ${handler};
						DROP TABLE ${audit};
					`);
				}
			},
		);

		it('ignores an absent event trigger name outside the database encoding', async () => {
			const database = `${removalDatabase}_latin1`;
			const admin = await getTestPool();
			await admin.query(
				`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'`,
			);
			const url = new URL(removalUrl);
			url.pathname = `/${database}`;
			const pool = new pg.Pool({ connectionString: url.toString() });
			const name = 'late_drop_named_latin1';
			const relation = `"${schema}"."${name}"`;
			try {
				await pool.query(`CREATE SCHEMA "${schema}"`);
				await migratePg(
					pool,
					{ physical: physical([table(name)]) },
					{
						initialize: 'pristine',
					},
				);
				await pool.query(`
					INSERT INTO ${relation} VALUES (1, 'source');
					CREATE FUNCTION public.latin1_drop_event() RETURNS event_trigger
						LANGUAGE plpgsql AS $$ BEGIN END $$;
					CREATE EVENT TRIGGER "événement" ON sql_drop
						WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public.latin1_drop_event();
				`);
				const desired = physical([table(name, false)]);
				const options = {
					...grant(name),
					allowEventTriggers: ['événement', 'absent_🚀'],
				};
				await expect(
					migratePg(pool, { physical: desired }, { ...options, mode: 'check' }),
				).resolves.toMatchObject({
					kind: 'would-apply',
					steps: [{ kind: 'drop_column', table: name, column: 'nickname' }],
				});
				await expect(
					migratePg(pool, { physical: desired }, options),
				).resolves.toStrictEqual({ kind: 'applied', applied: ['drop_column'] });
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1 }]);
			} finally {
				await pool.end();
				await admin.query(`DROP DATABASE ${quoteIdent(database)}`);
			}
		});

		it('refuses an unlisted event trigger installed after planning', async () => {
			const pool = removalPool;
			const name = 'late_drop_new_event';
			const relation = `"${schema}"."${name}"`;
			const desired = physical([table(name, false)]);
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`
				INSERT INTO ${relation} VALUES (1, 'source');
				CREATE FUNCTION public.late_drop_event() RETURNS event_trigger
					LANGUAGE plpgsql AS $$ BEGIN END $$;
				CREATE EVENT TRIGGER named_existing_event ON sql_drop
					WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public.late_drop_event();
			`);
			const log: string[] = [];
			let installed = false;
			const watched = watchRemovalPool(async (sql, run) => {
				if (sql !== `LOCK TABLE ONLY ${relation} IN ACCESS EXCLUSIVE MODE`)
					return undefined;
				const locked = await run(sql);
				await pool.query(`CREATE EVENT TRIGGER unlisted_late_event ON sql_drop
					WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public.late_drop_event()`);
				installed = true;
				return locked;
			}, log);
			try {
				await expect(
					migratePg(
						watched,
						{ physical: desired },
						{
							...grant(name),
							allowEventTriggers: ['named_existing_event'],
						},
					),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: `drop_column ${name}.nickname: converge refuses drop_column ${name}.nickname: event trigger unlisted_late_event can run for the drop`,
				});
				expect(installed).toBe(true);
				expect(log).not.toContain(
					`ALTER TABLE ONLY ${relation} DROP COLUMN "nickname" RESTRICT`,
				);
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'source' }]);
			} finally {
				await watched.end();
				await pool.query(`
					DROP EVENT TRIGGER IF EXISTS unlisted_late_event;
					DROP EVENT TRIGGER named_existing_event;
					DROP FUNCTION public.late_drop_event();
				`);
			}
		});

		it('validates event trigger names before connecting in either mode', async () => {
			const desired = physical([table('late_drop_event_validation', false)]);
			const connect = vi.fn(async () => {
				throw new Error('test connection boundary');
			});
			const pool = { connect } as unknown as pg.Pool;
			for (const mode of ['check', 'apply'] as const) {
				for (const [allowEventTriggers, detail] of [
					[null, 'converge allowEventTriggers must be an array'],
					['named_drop', 'converge allowEventTriggers must be an array'],
					[
						[42],
						'converge allowEventTriggers[0] requires an event trigger name',
					],
					[
						[undefined],
						'converge allowEventTriggers[0] requires an event trigger name',
					],
					[
						['bad\0name'],
						'converge allowEventTriggers[0] requires an event trigger name',
					],
				] as const) {
					await expect(
						migratePg(pool, { physical: desired }, {
							mode,
							allowEventTriggers,
						} as never),
					).rejects.toMatchObject({ refusal: 'invalid-options', detail });
				}
			}
			expect(connect).not.toHaveBeenCalled();
		});

		it('refuses a column drop on a typed table', async () => {
			const pool = removalPool;
			const name = 'late_drop_typed_table';
			const relation = `"${schema}"."${name}"`;
			const type = `"${schema}".late_drop_typed_relation`;
			const desired = physical([table(name, false)]);
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`INSERT INTO ${relation} VALUES (1, 'original');
				ALTER TABLE ${relation} ALTER COLUMN nickname TYPE text;
				CREATE TYPE ${type} AS (id integer, nickname text);
				ALTER TABLE ${relation} OF ${type}`);
			const refuse = {
				refusal: 'unsupported-change',
				detail: expect.stringContaining('standalone'),
			};
			await expect(
				migratePg(
					pool,
					{ physical: desired },
					{ ...grant(name), mode: 'check' },
				),
			).rejects.toMatchObject(refuse);
			await expect(
				migratePg(pool, { physical: desired }, grant(name)),
			).rejects.toMatchObject(refuse);
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1, nickname: 'original' }]);
		});

		it('sees a late dependent index with a repeatable-read pool default', async () => {
			const pool = removalPool;
			const name = 'late_drop_index_race';
			const relation = `"${schema}"."${name}"`;
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`INSERT INTO ${relation} VALUES (1, 'original')`);
			const log: string[] = [];
			let added = false;
			const lock = `LOCK TABLE ONLY ${relation} IN ACCESS EXCLUSIVE MODE`;
			const watched = watchRemovalPool(async (sql, run) => {
				if (log.length === 1)
					await run("SET default_transaction_isolation TO 'repeatable read'");
				if (sql === lock && !added) {
					added = true;
					await pool.query(
						`CREATE INDEX late_drop_index_race_dep ON ${relation} (nickname)`,
					);
				}
				return undefined;
			}, log);
			try {
				await expect(
					migratePg(
						watched,
						{ physical: physical([table(name, false)]) },
						grant(name),
					),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: expect.stringContaining('late_drop_index_race_dep'),
				});
				expect(added).toBe(true);
				expect(log).not.toContain(
					`ALTER TABLE ONLY ${relation} DROP COLUMN "nickname" RESTRICT`,
				);
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'original' }]);
				expect(
					(
						await pool.query(
							'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname',
							[schema, name],
						)
					).rows,
				).toStrictEqual([
					{ indexname: 'late_drop_index_race_dep' },
					{ indexname: 'pk_late_drop_index_race' },
				]);
			} finally {
				await watched.end();
			}
		});

		it.each(['record-failure', 'rename', 'recreate'] as const)(
			'rolls back the drop for %s without recording absence',
			async (fault) => {
				const pool = removalPool;
				const name = `late_drop_${fault.replace('-', '_')}`;
				const relation = `"${schema}"."${name}"`;
				await migratePg(pool, { physical: physical([table(name)]) });
				await pool.query(`INSERT INTO ${relation} VALUES (1, 'original')`);
				const parent = await tableAddress(pool, name);
				const column = {
					...parent,
					kind: 'column' as const,
					name: 'nickname',
					parent,
				};
				const before = await readPgLedgerAddressChain(pool, ledgerHome, column);
				const drop = `ALTER TABLE ONLY ${relation} DROP COLUMN "nickname" RESTRICT`;
				let dropAttempted = false;
				const watched = watchRemovalPool(async (sql, run, params) => {
					if (sql === drop) {
						dropAttempted = true;
						if (fault === 'rename')
							return run(
								`ALTER TABLE ${relation} RENAME COLUMN nickname TO retained`,
							);
						const result = await run(sql, params);
						if (fault === 'recreate')
							await run(`ALTER TABLE ${relation} ADD COLUMN nickname text`);
						return result;
					}
					if (
						dropAttempted &&
						fault === 'record-failure' &&
						params?.includes('absent')
					)
						throw new Error('fault recording terminal absence');
					return undefined;
				});
				try {
					await expect(
						migratePg(
							watched,
							{ physical: physical([table(name, false)]) },
							grant(name),
						),
					).rejects.toMatchObject({
						refusal: 'execution-refused',
						detail: expect.stringContaining(
							fault === 'record-failure'
								? 'fault recording terminal absence'
								: 'the admitted slot or column name survived the drop',
						),
					});
					expect(dropAttempted).toBe(true);
					expect(
						(await pool.query(`SELECT * FROM ${relation}`)).rows,
					).toStrictEqual([{ id: 1, nickname: 'original' }]);
					expect(
						await readPgLedgerAddressChain(pool, ledgerHome, column),
					).toStrictEqual(before);
					await expect(
						migratePg(
							pool,
							{ physical: physical([table(name, false)]) },
							grant(name),
						),
					).resolves.toStrictEqual({
						kind: 'applied',
						applied: ['drop_column'],
					});
				} finally {
					await watched.end();
				}
			},
		);

		it('captures column-drop permissions before connection', async () => {
			const pool = removalPool;
			const mutateBeforeConnectionReturns = (mutate: () => void) =>
				new Proxy(pool, {
					get(target, property) {
						if (property === 'connect')
							return async () => {
								const client = await target.connect();
								mutate();
								return client;
							};
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === 'function' ? value.bind(target) : value;
					},
				});
			const name = 'late_drop_pending_permissions';
			const desired = physical([table(name, false)]);
			await migratePg(pool, { physical: physical([table(name)]) });
			for (const [initial, replacement, expected] of [
				['excluded', 'nickname', 'unsupported-change'],
				['nickname', 'excluded', 'drop_column'],
			] as const) {
				const options = grant(name, initial);
				const delayed = mutateBeforeConnectionReturns(() => {
					options.allowDropColumns[0]!.column = replacement;
				});
				const checked = migratePg(
					delayed,
					{ physical: desired },
					{
						...options,
						mode: 'check',
					},
				);
				if (expected === 'unsupported-change')
					await expect(checked).rejects.toMatchObject({ refusal: expected });
				else
					await expect(checked).resolves.toMatchObject({
						kind: 'would-apply',
						steps: [{ kind: expected, column: 'nickname' }],
					});
			}
			const two = 'late_drop_pending_append';
			const initial = table(two);
			await migratePg(pool, {
				physical: physical([
					{
						...initial,
						columns: [
							...initial.columns,
							{ name: 'other', type: 'integer', nullable: true },
						],
					},
				]),
			});
			const single = grant(two);
			const appended = mutateBeforeConnectionReturns(() => {
				single.allowDropColumns.push({ table: two, column: 'other' });
			});
			await expect(
				migratePg(
					appended,
					{ physical: physical([table(two, false)]) },
					{
						...single,
						mode: 'check',
					},
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				changes: [{ kind: 'drop_column', table: two, column: 'other' }],
			});
		});

		it('does not inspect an assertion in a drop-only preview', async () => {
			const pool = removalPool;
			const name = 'late_drop_assert_check';
			await migratePg(pool, { physical: physical([table(name)]) });
			const inspect = vi.fn(async () => 'unhealthy' as const);
			const apply = vi.fn(async () => {});
			await expect(
				migratePg(
					pool,
					{
						physical: physical([table(name, false)]),
						steps: [
							{
								kind: 'assert',
								phase: 'after-generated-ddl',
								id: 'preview-drop-only',
								digest: 'v1',
								inspect,
								apply,
							},
						],
					},
					{ ...grant(name), mode: 'check' },
				),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'application-step',
						id: 'preview-drop-only',
						inspected: false,
					},
					{ kind: 'drop_column', column: 'nickname' },
				],
			});
			expect(inspect).not.toHaveBeenCalled();
			expect(apply).not.toHaveBeenCalled();
		});

		it('inspects an assertion before late column removal', async () => {
			const pool = removalPool;
			const name = 'late_drop_asserting';
			const relation = `"${schema}"."${name}"`;
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`INSERT INTO ${relation} VALUES (1, 'source')`);
			const kept = table(name, false);
			const desired = physical([
				{
					...kept,
					columns: [
						...kept.columns,
						{ name: 'copy', type: 'string', nullable: true },
					],
				},
			]);
			const inspections: string[][] = [];
			const inspect = vi.fn(async (tx: PgApplicationStepTx) => {
				const names = (
					await tx.query(
						'SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum',
						[relation],
					)
				).rows.map(({ attname }) => attname as string);
				inspections.push(names);
				const value = (await tx.query(`SELECT copy FROM ${relation}`)).rows[0]
					?.copy;
				return value === 'source'
					? ('healthy' as const)
					: ('unhealthy' as const);
			});
			const apply = vi.fn(async (tx: PgApplicationStepTx) => {
				await tx.query(`UPDATE ${relation} SET copy = nickname`);
			});
			const options = {
				...grant(name),
				steps: [
					{
						kind: 'assert',
						phase: 'after-generated-ddl',
						id: 'late_drop_assert',
						digest: 'v1',
						inspect,
						apply,
					},
				] as const,
			};
			await expect(
				migratePg(
					pool,
					{ physical: desired, steps: options.steps },
					{ allowDropColumns: options.allowDropColumns, mode: 'check' },
				),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					{ kind: 'add_column', column: 'copy' },
					{
						kind: 'application-step',
						id: 'late_drop_assert',
						inspected: false,
					},
					{ kind: 'drop_column', column: 'nickname' },
				],
			});
			expect(inspect).not.toHaveBeenCalled();
			expect(apply).not.toHaveBeenCalled();
			await expect(
				migratePg(
					pool,
					{ physical: desired, steps: options.steps },
					{ allowDropColumns: options.allowDropColumns },
				),
			).resolves.toStrictEqual({
				kind: 'applied',
				applied: [
					'add_column',
					'application-step:late_drop_assert',
					'drop_column',
				],
			});
			expect(inspections).toStrictEqual([
				['id', 'nickname', 'copy'],
				['id', 'nickname', 'copy'],
			]);
			await expect(
				migratePg(
					pool,
					{ physical: desired, steps: options.steps },
					{ allowDropColumns: options.allowDropColumns },
				),
			).resolves.toStrictEqual({ kind: 'no-drift', applied: [] });
			expect(inspections).toStrictEqual([
				['id', 'nickname', 'copy'],
				['id', 'nickname', 'copy'],
				['id', 'copy'],
			]);
			expect(apply).toHaveBeenCalledOnce();
		});

		it('requires recorded slots for previously created columns', async () => {
			const pool = removalPool;
			const name = 'late_drop_created_slot';
			const relation = `"${schema}"."${name}"`;
			const event = `"${schema}_created_slot"`;
			const old = table(name);
			const extra = { name: 'other', type: 'integer', nullable: true } as const;
			await pool.query(`
				CREATE FUNCTION "${schema}".position_created_slot() RETURNS event_trigger
				LANGUAGE plpgsql AS $$ BEGIN
					IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands()
						WHERE object_identity = '${schema}.${name}') THEN
						ALTER TABLE ${relation} DROP COLUMN other;
						ALTER TABLE ${relation} RENAME COLUMN nickname TO other;
						ALTER TABLE ${relation} ADD COLUMN nickname integer;
					END IF;
				END $$;
				CREATE EVENT TRIGGER ${event} ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
				EXECUTE FUNCTION "${schema}".position_created_slot()
			`);
			try {
				await migratePg(pool, {
					physical: physical([
						{
							...old,
							columns: [
								old.columns[0]!,
								extra,
								{ name: 'nickname', type: 'integer', nullable: true },
							],
						},
					]),
				});
			} finally {
				await pool.query(`DROP EVENT TRIGGER IF EXISTS ${event}`);
			}
			const target = physical([
				{
					...table(name, false),
					columns: [...table(name, false).columns, extra],
				},
			]);
			await pool.query(
				`INSERT INTO ${relation}(id, nickname, other) VALUES (1, 21, 47)`,
			);
			const address = await tableAddress(pool, name);
			const chain = await readPgLedgerAddressChain(pool, ledgerHome, address);
			expect(chain.terminalMember?.observed?.value).toMatchObject({
				verifiedColumnPositions: [
					{ name: 'id', position: 1 },
					{ name: 'other', position: 3 },
					{ name: 'nickname', position: 4 },
				],
			});
			await expect(
				migratePg(
					pool,
					{ physical: target },
					{ ...grant(name), mode: 'check' },
				),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'drop_column', column: 'nickname' }],
			});
			await pool.query(`
				ALTER TABLE ${relation} RENAME COLUMN nickname TO saved;
				ALTER TABLE ${relation} RENAME COLUMN other TO nickname;
				ALTER TABLE ${relation} RENAME COLUMN saved TO other
			`);
			await expect(
				migratePg(pool, { physical: target }, grant(name)),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('does not match a recorded slot'),
			});
			expect(
				(await pool.query(`SELECT id, nickname, other FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1, nickname: 47, other: 21 }]);
			const legacy = {
				...(chain.terminalMember!.observed!.value as Record<string, unknown>),
			};
			delete legacy.verifiedColumnPositions;
			await rewriteRemovalLedger(
				schema,
				'UPDATE $EVENT SET observed = $1, observed_digest = $2 WHERE event_id = $3',
				[legacy, canonicalJsonDigest(legacy), chain.terminalMember!.eventId],
			);
			await expect(
				migratePg(pool, { physical: target }, grant(name)),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('predates recorded column positions'),
			});
		});

		it('keeps the original source after backfill failure and refuses a changed slot', async () => {
			const pool = removalPool;
			const name = 'late_drop_callback_failure';
			const relation = `"${schema}"."${name}"`;
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`INSERT INTO ${relation} VALUES (1, 'original')`);
			const desired = physical([table(name, false)]);
			const program = (
				id: string,
				apply: (tx: PgApplicationStepTx) => Promise<void>,
			) => ({
				physical: desired,
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id,
						digest: 'v1',
						apply,
					},
				] as const,
			});
			await expect(
				migratePg(
					pool,
					program('late-drop-rollback', async (tx) => {
						await tx.query(`UPDATE ${relation} SET nickname = 'changed'`);
						throw new Error('injected backfill failure');
					}),
					grant(name),
				),
			).rejects.toMatchObject({
				refusal: 'application-step-failed',
				detail: expect.stringContaining('injected backfill failure'),
			});
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1, nickname: 'original' }]);
			await expect(
				migratePg(
					pool,
					program('late-drop-replaced', async (tx) => {
						await tx.query(
							`ALTER TABLE ${relation} DROP COLUMN nickname, ADD COLUMN nickname varchar`,
						);
						await tx.query(`UPDATE ${relation} SET nickname = 'replacement'`);
					}),
					grant(name),
				),
			).rejects.toMatchObject({
				refusal: 'execution-refused',
				detail: expect.stringContaining('does not match a recorded slot'),
			});
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1, nickname: 'replacement' }]);
		});

		it('requires the rendered names for an opted-in column', async () => {
			const pool = removalPool;
			const name = 'lateDropCased';
			const target = 'late_drop_cased';
			const cased = (columns: TableIR['columns']) =>
				createPgPhysicalModel({
					mode: 'logical',
					model: model([{ ...table(name, false), columns }]),
					schema,
					dbCasing: 'snake_case',
				});
			const kept = table(name, false).columns;
			await migratePg(pool, {
				physical: cased([
					...kept,
					{ name: 'dirtyAt', type: 'integer', nullable: true },
				]),
			});
			await pool.query(`INSERT INTO "${schema}"."${target}" VALUES (1, 21)`);
			await expect(
				migratePg(pool, { physical: cased(kept) }, grant(name, 'dirtyAt')),
			).rejects.toMatchObject({
				refusal: 'invalid-options',
				detail: expect.stringContaining(name),
			});
			await expect(
				migratePg(pool, { physical: cased(kept) }, grant(target, 'dirtyAt')),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change drop_column',
			});
			const allowed = grant(target, 'dirty_at');
			await expect(
				migratePg(
					pool,
					{ physical: cased(kept) },
					{ ...allowed, mode: 'check' },
				),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'drop_column', table: target, column: 'dirty_at' }],
			});
			await expect(
				migratePg(
					pool,
					{ physical: cased(kept) },
					new (class {
						get allowDropColumns() {
							return allowed.allowDropColumns;
						}
					})(),
				),
			).resolves.toStrictEqual({ kind: 'applied', applied: ['drop_column'] });
			expect(
				(await pool.query(`SELECT * FROM "${schema}"."${target}"`)).rows,
			).toStrictEqual([{ id: 1 }]);
		});

		it.each(['refused', 'commit-not-sent', 'commit-not-acknowledged'] as const)(
			'preserves a once step when a drop is %s',
			async (fault) => {
				const pool = removalPool;
				const name = `late_drop_${fault.replaceAll('-', '_')}`;
				const relation = `"${schema}"."${name}"`;
				await migratePg(pool, { physical: physical([table(name)]) });
				await pool.query(`INSERT INTO ${relation} VALUES (1, 'source')`);
				const desired = physical([table(name, false)]);
				const apply = vi.fn(async () => {});
				const options = {
					...grant(name),
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: `late-drop-ack-once-${fault}`,
							digest: 'v1',
							apply,
						},
					] as const,
				};
				const released: unknown[] = [];
				let dropSent = false;
				const watched = watchRemovalPool(
					async (sql, run) => {
						if (
							sql ===
							`ALTER TABLE ONLY ${relation} DROP COLUMN "nickname" RESTRICT`
						) {
							dropSent = true;
							if (fault === 'refused') throw new Error('injected drop refusal');
						}
						if (dropSent && sql === 'COMMIT') {
							if (fault === 'commit-not-acknowledged') await run(sql);
							throw new Error('injected loss of late COMMIT acknowledgement');
						}
						return undefined;
					},
					[],
					released,
				);
				try {
					const result = migratePg(
						watched,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					);
					if (fault === 'refused')
						await expect(result).rejects.toMatchObject({
							refusal: 'execution-refused',
							detail: expect.stringContaining('injected drop refusal'),
						});
					else
						await expect(result).resolves.toMatchObject({
							kind: 'transport-ambiguous',
							detail: expect.stringContaining(
								'injected loss of late COMMIT acknowledgement',
							),
						});
					const committed = fault === 'commit-not-acknowledged';
					expect(dropSent).toBe(true);
					expect(released).toStrictEqual([expect.any(Error)]);
					expect(
						(await pool.query(`SELECT * FROM ${relation}`)).rows,
					).toStrictEqual(
						committed ? [{ id: 1 }] : [{ id: 1, nickname: 'source' }],
					);
					const parent = await tableAddress(pool, name);
					const column = {
						...parent,
						kind: 'column' as const,
						name: 'nickname',
						parent,
					};
					const chain = await readPgLedgerAddressChain(
						pool,
						ledgerHome,
						column,
					);
					expect(
						chain.events.filter(({ eventKind }) => eventKind === 'absent'),
					).toHaveLength(committed ? 1 : 0);
					await expect(
						migratePg(
							pool,
							{ physical: desired, steps: options.steps },
							{ allowDropColumns: options.allowDropColumns },
						),
					).resolves.toStrictEqual(
						committed
							? { kind: 'no-drift', applied: [] }
							: { kind: 'applied', applied: ['drop_column'] },
					);
					expect(apply).toHaveBeenCalledOnce();
					const finished = await readPgLedgerAddressChain(
						pool,
						ledgerHome,
						column,
					);
					expect(
						finished.events.filter(({ eventKind }) => eventKind === 'absent'),
					).toHaveLength(1);
					if (committed) expect(finished).toStrictEqual(chain);
				} finally {
					await watched.end();
				}
			},
		);

		it('refuses to infer provenance from the parent after a direct column record', async () => {
			const pool = removalPool;
			const name = 'late_drop_direct_history';
			const base = table(name, false);
			const column = {
				name: 'nickname',
				type: 'integer',
				nullable: false,
			} as const;
			await migratePg(pool, {
				physical: physical([{ ...base, columns: [...base.columns, column] }]),
			});
			const relation = `"${schema}"."${name}"`;
			await pool.query(`INSERT INTO ${relation} VALUES (1, 21)`);
			await expect(
				migratePg(pool, {
					physical: physical([
						{
							...base,
							columns: [...base.columns, { ...column, nullable: true }],
						},
					]),
				}),
			).resolves.toStrictEqual({
				kind: 'applied',
				applied: ['alter_column_nullable'],
			});
			const parent = await tableAddress(pool, name);
			const address = {
				...parent,
				kind: 'column' as const,
				name: 'nickname',
				parent,
			};
			const chain = await readPgLedgerAddressChain(pool, ledgerHome, address);
			expect(chain.events).not.toHaveLength(0);
			const expected = {
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('independent ledger history'),
			};
			await expect(
				migratePg(
					pool,
					{ physical: physical([base]) },
					{
						...grant(name),
						mode: 'check',
					},
				),
			).rejects.toMatchObject(expected);
			await expect(
				migratePg(pool, { physical: physical([base]) }, grant(name)),
			).rejects.toMatchObject(expected);
			expect(
				await readPgLedgerAddressChain(pool, ledgerHome, address),
			).toStrictEqual(chain);
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1, nickname: 21 }]);
			await expect(
				releasePgManagedAddress({ executor: pool, home: ledgerHome, address }),
			).resolves.toStrictEqual({ outcome: 'released' });
			await expect(
				migratePg(pool, { physical: physical([base]) }, grant(name)),
			).rejects.toMatchObject(expected);
		});

		it('keeps planned drops refused until an adoption mismatch is resolved', async () => {
			const pool = removalPool;
			const target = `${schema}_drop_adoption_mismatch`;
			const name = 'mismatched';
			await pool.query(`CREATE SCHEMA "${target}"; CREATE TABLE "${target}"."${name}" (id integer primary key, nickname integer);
				INSERT INTO "${target}"."${name}" VALUES (1, 21)`);
			const desired = physical(
				[{ ...table(name, false), adopt: true }],
				target,
			);
			try {
				await expect(
					migratePg(
						pool,
						{ physical: desired },
						{ ...grant(name), mode: 'check' },
					),
				).rejects.toMatchObject({ refusal: 'ledger-absent' });
				await expect(
					migratePg(pool, {
						physical: desired,
						requireAdoptionController: true,
					}),
				).rejects.toMatchObject({ refusal: 'ledger-absent' });
				expect(await ledgerRowCounts(pool, target)).toEqual(new Map());
				await expect(
					migratePg(
						pool,
						{ physical: desired },
						{
							...grant(name),
							initialize: 'adopt-existing',
						},
					),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					detail: expect.stringContaining('live shape mismatch'),
				});
				const address = { ...(await tableAddress(pool, name)), schema: target };
				const chain = await readPgLedgerAddressChain(
					pool,
					{ scope: 'schema', schema: target },
					address,
				);
				expect(chain.events).toStrictEqual([]);
				await expect(
					migratePg(
						pool,
						{ physical: desired },
						{ ...grant(name), mode: 'check' },
					),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					detail: expect.stringContaining('live shape mismatch'),
				});
				expect(
					(await pool.query(`SELECT * FROM "${target}"."${name}"`)).rows,
				).toStrictEqual([{ id: 1, nickname: 21 }]);
			} finally {
				await pool.query(`DROP SCHEMA "${target}" CASCADE`);
			}
		});

		it('bounds the late ONLY lock wait while preserving the original row', async () => {
			const pool = removalPool;
			const name = 'late_drop_lock_timeout';
			const relation = `"${schema}"."${name}"`;
			await migratePg(pool, { physical: physical([table(name)]) });
			await pool.query(`INSERT INTO ${relation} VALUES (1, 'source')`);
			const observed = vi.fn();
			const counts = await ledgerRowCounts(pool);
			const blocker = await pool.connect();
			const log: string[] = [];
			const watched = watchRemovalPool(async (sql) => {
				if (sql === `LOCK TABLE ONLY ${relation} IN ACCESS EXCLUSIVE MODE`) {
					observed();
					await blocker.query('BEGIN');
					await blocker.query(
						`LOCK TABLE ONLY ${relation} IN ACCESS SHARE MODE`,
					);
				}
				return undefined;
			}, log);
			try {
				await expect(
					migratePg(
						watched,
						{ physical: physical([table(name, false)]) },
						grant(name),
					),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: expect.stringContaining('lock timeout'),
				});
				expect(observed).toHaveBeenCalledOnce();
				expect(log.some((sql) => sql.includes(' DROP COLUMN '))).toBe(false);
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'source' }]);
				const parent = await tableAddress(pool, name);
				const address = {
					...parent,
					kind: 'column' as const,
					name: 'nickname',
					parent,
				};
				expect(
					(await readPgLedgerAddressChain(pool, ledgerHome, address)).events,
				).toStrictEqual([]);
				expect(await ledgerRowCounts(pool)).toStrictEqual(counts);
			} finally {
				await blocker.query('ROLLBACK');
				blocker.release();
				await watched.end();
			}
		});

		it('requires the complete recorded controller identity', async () => {
			const pool = removalPool;
			const name = 'late_drop_identity_controller';
			const other = `${schema}_other_controller`;
			await pool.query(`CREATE ROLE ${quoteIdent(other)}`);
			try {
				await migratePg(pool, { physical: physical([table(name)]) });
				const relation = `"${schema}"."${name}"`;
				await pool.query(`INSERT INTO ${relation} VALUES (1, 'source')`);
				const registered = (
					await readPgLedgerAddressChain(
						pool,
						ledgerHome,
						await tableAddress(pool, name),
					)
				).terminalMember!;
				const { oid } = (
					await pool.query(
						'SELECT oid::text FROM pg_roles WHERE rolname = $1',
						[other],
					)
				).rows[0];
				const target = physical([table(name, false)]);
				for (const [controller, controllerOid] of [
					[registered.controller, oid],
					[other, registered.controllerOid],
				]) {
					await rewriteRemovalLedger(
						schema,
						"UPDATE $EVENT SET controller = $1, controller_oid = $2::oid WHERE address_kind = 'table' AND address_name = $3",
						[controller, controllerOid, name],
					);
					const expected = {
						refusal: 'unmanaged-parent',
						detail: expect.stringContaining('ledger controller'),
					};
					await expect(
						migratePg(
							pool,
							{ physical: target },
							{ ...grant(name), mode: 'check' },
						),
					).rejects.toMatchObject(expected);
					await expect(
						migratePg(pool, { physical: target }, grant(name)),
					).rejects.toMatchObject(expected);
				}
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'source' }]);
			} finally {
				await pool.query(`DROP ROLE ${quoteIdent(other)}`);
			}
		});

		it('retains the positional proof for an adopted column whose type was masked', async () => {
			const pool = removalPool;
			const name = 'late_drop_masked_column_type';
			const relation = `"${schema}"."${name}"`;
			await pool.query(`CREATE TABLE ${relation} (id integer primary key, nickname integer);
				INSERT INTO ${relation} VALUES (1, 21)`);
			const initial = physical([{ ...table(name), adopt: true }]);
			const adopted = {
				steps: [
					{
						kind: 'assert',
						phase: 'after-generated-ddl',
						id: 'late-drop-own-type',
						digest: 'v1',
						owns: { columnTypes: [{ table: name, column: 'nickname' }] },
						inspect: async () => 'healthy' as const,
						apply: async () => {},
					},
				],
			} as const;
			await expect(
				migratePg(pool, { physical: initial, steps: adopted.steps }),
			).resolves.toStrictEqual({ kind: 'applied', applied: ['adopt_table'] });
			const chain = await readPgLedgerAddressChain(
				pool,
				ledgerHome,
				await tableAddress(pool, name),
			);
			expect(chain.terminalMember?.observed?.value).toMatchObject({
				verifiedColumnPositions: [
					{ name: 'id', position: 1 },
					{ name: 'nickname', position: 2 },
				],
			});
			await expect(
				migratePg(
					pool,
					{ physical: physical([table(name, false)]) },
					grant(name),
				),
			).resolves.toStrictEqual({ kind: 'applied', applied: ['drop_column'] });
			expect(
				(await pool.query(`SELECT * FROM ${relation}`)).rows,
			).toStrictEqual([{ id: 1 }]);
		});

		it.each(['inherited', 'partition', 'partitioned_parent'] as const)(
			'refuses a column drop on a table with %s topology',
			async (kind) => {
				const pool = removalPool;
				const name = `late_drop_topology_${kind}`;
				const relation = `"${schema}"."${name}"`;
				const other = `"${schema}"."${name}_peer"`;
				const base: TableIR = {
					name,
					...(kind === 'partitioned_parent'
						? { partition: { strategy: 'RANGE', columns: ['id'] } as const }
						: {}),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'nickname', type: 'integer', nullable: true },
					],
					indexes: [],
					foreignKeys: [],
				};
				if (kind === 'partitioned_parent') {
					await pool.query(`CREATE TABLE ${relation} (id integer NOT NULL, nickname integer) PARTITION BY RANGE (id);
						CREATE TABLE ${other} PARTITION OF ${relation} FOR VALUES FROM (0) TO (10)`);
					await migratePg(pool, {
						physical: physical([{ ...base, adopt: true }]),
					});
				} else await migratePg(pool, { physical: physical([base]) });
				await pool.query(`INSERT INTO ${relation} VALUES (1, 21)`);
				if (kind === 'inherited')
					await pool.query(`CREATE TABLE ${other} () INHERITS (${relation})`);
				else if (kind === 'partition')
					await pool.query(`CREATE TABLE ${other} (id integer NOT NULL, nickname integer) PARTITION BY RANGE (id);
				ALTER TABLE ${other} ATTACH PARTITION ${relation} FOR VALUES FROM (0) TO (10)`);
				const target = physical([{ ...base, columns: [base.columns[0]!] }]);
				const expected = {
					refusal: 'unsupported-change',
					detail: expect.stringContaining('standalone untyped'),
				};
				await expect(
					migratePg(
						pool,
						{ physical: target },
						{ ...grant(name), mode: 'check' },
					),
				).rejects.toMatchObject(expected);
				await expect(
					migratePg(pool, { physical: target }, grant(name)),
				).rejects.toMatchObject(expected);
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 21 }]);
				expect(
					(
						await pool.query(
							'SELECT 1 FROM pg_inherits WHERE inhrelid = $1::regclass AND inhparent = $2::regclass',
							kind === 'partition' ? [relation, other] : [other, relation],
						)
					).rowCount,
				).toBe(1);
			},
		);

		it('locks the adoption relation through the observation of column positions', async () => {
			const pool = removalPool;
			const name = 'late_drop_adoption_shape_lock';
			const relation = `"${schema}"."${name}"`;
			await pool.query(`CREATE TABLE ${relation} (id integer primary key, nickname integer);
				INSERT INTO ${relation} VALUES (1, 21)`);
			const outside = await pool.connect();
			const attempted: string[] = [];
			let claimed = false;
			let verifiedShape = false;
			const watched = watchRemovalPool(async (sql, _run, params) => {
				if (params?.includes('adopt-intent') && params.includes(name))
					claimed = true;
				if (
					claimed &&
					sql.includes("c.contype = 'f'") &&
					sql.includes('AS not_valid')
				)
					verifiedShape = true;
				if (
					verifiedShape &&
					(sql ===
						`LOCK TABLE ONLY ${relation} IN SHARE UPDATE EXCLUSIVE MODE` ||
						(sql.includes('col.attnum::pg_catalog.int4 AS position') &&
							params?.[1] === name))
				) {
					await outside.query('BEGIN');
					try {
						await outside.query("SET LOCAL lock_timeout TO '200ms'");
						try {
							await outside.query(
								`ALTER TABLE ${relation} DROP COLUMN nickname, ADD COLUMN nickname bigint`,
							);
							attempted.push('changed');
						} catch (error) {
							attempted.push((error as { code?: string }).code ?? 'unknown');
						}
					} finally {
						await outside.query('ROLLBACK');
					}
				}
				return undefined;
			});
			const base = table(name, false);
			try {
				const desired = physical([
					{
						...base,
						adopt: true,
						columns: [
							...base.columns,
							{ name: 'nickname', type: 'integer', nullable: true },
						],
					},
				]);
				await expect(
					migratePg(watched, {
						physical: desired,
						requireAdoptionController: true,
					}),
				).resolves.toStrictEqual({ kind: 'applied', applied: ['adopt_table'] });
				expect(attempted).toStrictEqual(['55P03', '55P03']);
				const chain = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					await tableAddress(pool, name),
				);
				expect(chain.terminalMember?.observed?.value).toMatchObject({
					verifiedColumnPositions: [
						{ name: 'id', position: 1 },
						{ name: 'nickname', position: 2 },
					],
				});
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 21 }]);
			} finally {
				outside.release();
				await watched.end();
			}
		});

		it('sees a changed adoption shape committed before the lock even with repeatable read defaults', async () => {
			const pool = removalPool;
			const name = 'late_drop_adopt_changed_shape';
			const relation = `"${schema}"."${name}"`;
			await pool.query(`CREATE TABLE ${relation} (id integer primary key, nickname integer);
				INSERT INTO ${relation} VALUES (1, 21)`);
			const initial = table(name);
			const target = physical([
				{
					...initial,
					adopt: true,
					columns: initial.columns.map((column) =>
						column.name === 'nickname'
							? { ...column, type: 'integer' }
							: column,
					),
				},
			]);
			await expect(
				migratePg(pool, { physical: target }, { mode: 'check' }),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'adopt_table' }],
			});
			const log: string[] = [];
			let changed = false;
			const watched = watchRemovalPool(async (sql, run) => {
				if (log.length === 1)
					await run("SET default_transaction_isolation TO 'repeatable read'");
				if (
					sql === `LOCK TABLE ONLY ${relation} IN SHARE UPDATE EXCLUSIVE MODE`
				) {
					changed = true;
					await pool.query(
						`ALTER TABLE ${relation} ALTER COLUMN nickname TYPE bigint`,
					);
				}
				return undefined;
			}, log);
			try {
				await expect(
					migratePg(watched, { physical: target }),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					detail: expect.stringContaining('live shape mismatch'),
				});
				expect(changed).toBe(true);
				const chain = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					await tableAddress(pool, name),
				);
				expect(
					chain.events.some(({ eventKind }) => eventKind === 'adopt'),
				).toBe(false);
				expect(chain.terminalMember?.observed).toBeUndefined();
				await expect(
					migratePg(
						pool,
						{ physical: physical([table(name, false)]) },
						grant(name),
					),
				).rejects.toMatchObject({ refusal: 'unmanaged-parent' });
				expect(
					await readPgLedgerAddressChain(
						pool,
						ledgerHome,
						await tableAddress(pool, name),
					),
				).toStrictEqual(chain);
				expect(
					(await pool.query(`SELECT id, nickname::text FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: '21' }]);
			} finally {
				await watched.end();
			}
		});

		it('orders active removals by table and column and includes them in the digest', async () => {
			const pool = removalPool;
			const first = 'late_drop_Z_address';
			const second = 'late_drop_a_address';
			const current = (name: string, column: string): TableIR => {
				const kept = table(name, false);
				return {
					...kept,
					columns: [
						...kept.columns,
						{ name: column, type: 'integer', nullable: true },
					],
				};
			};
			await migratePg(pool, {
				physical: physical([
					current(first, 'z_source'),
					current(second, 'a_source'),
				]),
			});
			const target = physical([
				current(first, 'counter'),
				table(second, false),
			]);
			const allowed = [
				{ table: second, column: 'a_source' },
				{ table: first, column: 'z_source' },
			];
			const checked = await migratePg(
				pool,
				{ physical: target },
				{
					allowDropColumns: allowed,
					mode: 'check',
				},
			);
			expect(checked).toMatchObject({
				kind: 'would-apply',
				steps: [
					{ kind: 'add_column', table: first, column: 'counter' },
					{ kind: 'drop_column', table: first, column: 'z_source' },
					{ kind: 'drop_column', table: second, column: 'a_source' },
				],
			});
			await expect(
				migratePg(
					pool,
					{ physical: target },
					{
						allowDropColumns: [...allowed].reverse(),
						mode: 'check',
					},
				),
			).resolves.toStrictEqual(checked);
			await pool.query(
				`ALTER TABLE "${schema}"."${first}" DROP COLUMN z_source`,
			);
			const other = await migratePg(
				pool,
				{ physical: target },
				{
					allowDropColumns: allowed,
					mode: 'check',
				},
			);
			expect(other).toMatchObject({
				kind: 'would-apply',
				steps: [
					{ kind: 'add_column', table: first, column: 'counter' },
					{ kind: 'drop_column', table: second, column: 'a_source' },
				],
			});
			if (checked.kind !== 'would-apply' || other.kind !== 'would-apply')
				throw new Error('expected two plans');
			expect(other.planDigest).not.toBe(checked.planDigest);
			await pool.query(
				`ALTER TABLE "${schema}"."${second}" DROP COLUMN a_source`,
			);
			const inert = await migratePg(
				pool,
				{ physical: target },
				{
					allowDropColumns: allowed,
					mode: 'check',
				},
			);
			expect(inert).toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'add_column', table: first, column: 'counter' }],
			});
			if (inert.kind !== 'would-apply')
				throw new Error('expected the ordinary plan');
			expect(inert.planDigest).not.toBe(other.planDigest);
		});

		it('keeps adoption and index maintenance committed when the late phase refuses', async () => {
			const pool = removalPool;
			const source = 'late_drop_with_maintenance';
			const adoption = 'late_drop_adoption_before_refusal';
			const indexed = 'late_drop_index_maintenance';
			const index = 'late_drop_index_to_rerecord';
			const indexedTable = {
				...table(indexed, false),
				indexes: [{ name: index, columns: ['id'] }],
			};
			const relation = `"${schema}"."${source}"`;
			const original = table(source);
			await migratePg(pool, {
				physical: physical([
					{
						...original,
						columns: [
							...original.columns,
							{ name: 'other', type: 'integer', nullable: true },
						],
					},
					indexedTable,
				]),
			});
			const parent = await tableAddress(pool, indexed);
			const indexAddress = {
				...parent,
				kind: 'index' as const,
				name: index,
				parent,
			};
			const beforeIndex = await readPgLedgerAddressChain(
				pool,
				ledgerHome,
				indexAddress,
			);
			await pool.query(`REINDEX INDEX CONCURRENTLY "${schema}"."${index}"`);
			const { oid } = (
				await pool.query('SELECT to_regclass($1)::oid::text AS oid', [
					`${schema}.${index}`,
				])
			).rows[0];
			await pool.query(`CREATE TABLE "${schema}"."${adoption}" (id integer primary key);
				INSERT INTO ${relation} VALUES (1, 'source', 21)`);
			const target = physical([
				{
					...table(source, false),
					columns: [
						...table(source, false).columns,
						{ name: 'counter', type: 'integer', nullable: true },
					],
				},
				indexedTable,
				{ ...table(adoption, false), adopt: true },
			]);
			const log: string[] = [];
			const watched = watchRemovalPool(async (sql) => {
				if (
					sql === `ALTER TABLE ONLY ${relation} DROP COLUMN "nickname" RESTRICT`
				)
					throw new Error('injected late refusal after earlier work');
				return undefined;
			}, log);
			const options = {
				allowDropColumns: [
					...grant(source).allowDropColumns,
					...grant(source, 'other').allowDropColumns,
				],
			};
			try {
				await expect(
					migratePg(watched, { physical: target }, options),
				).resolves.toStrictEqual({
					kind: 'partially-applied',
					completedStepKeys: ['converge:0:adoption', 'converge:1'],
					notStartedStepKeys: ['converge:2', 'converge:3'],
					detail: expect.stringContaining(
						'injected late refusal after earlier work',
					),
					ledgerMaintenance: {
						rerecordedIndexes: [{ table: indexed, index }],
						unprovedIndexes: [],
					},
				});
				const adopted = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					await tableAddress(pool, adoption),
				);
				expect(adopted.terminalMember).toMatchObject({ eventKind: 'adopt' });
				expect(
					log.filter((sql) => sql.includes(' DROP COLUMN ')),
				).toStrictEqual([
					`ALTER TABLE ONLY ${relation} DROP COLUMN "nickname" RESTRICT`,
				]);
				expect(
					beforeIndex.terminalMember?.catalogueIdentity?.value,
				).not.toMatchObject({ oid });
				const afterIndex = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					indexAddress,
				);
				expect(
					afterIndex.terminalMember?.catalogueIdentity?.value,
				).toMatchObject({ oid });
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([
					{ id: 1, nickname: 'source', other: 21, counter: null },
				]);
				const recheck = await migratePg(
					pool,
					{ physical: target },
					{
						...options,
						mode: 'check',
					},
				);
				expect(recheck).toMatchObject({
					kind: 'would-apply',
					steps: [
						{ kind: 'drop_column', column: 'nickname' },
						{ kind: 'drop_column', column: 'other' },
					],
				});
				expect(recheck).not.toHaveProperty('ledgerMaintenance');
			} finally {
				await watched.end();
			}
		});

		it('keeps already committed drops and retries after a late refusal', async () => {
			const pool = removalPool;
			const name = 'late_drop_partial_retry';
			const relation = `"${schema}"."${name}"`;
			const old = table(name);
			await migratePg(pool, {
				physical: physical([
					{
						...old,
						columns: [
							...old.columns,
							{ name: 'other', type: 'string', nullable: true },
						],
					},
				]),
			});
			await pool.query(`INSERT INTO ${relation} VALUES (1, 'source', 'other')`);
			const desired = physical([table(name, false)]);
			const apply = vi.fn(async () => {});
			const options = {
				allowDropColumns: [
					...grant(name, 'other').allowDropColumns,
					...grant(name).allowDropColumns,
				],
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'late-drop-partial-retry',
						digest: 'v1',
						apply,
					},
				] as const,
			};
			const checked = await migratePg(
				pool,
				{ physical: desired, steps: options.steps },
				{ allowDropColumns: options.allowDropColumns, mode: 'check' },
			);
			expect(checked).toMatchObject({
				kind: 'would-apply',
				steps: [
					{ kind: 'application-step' },
					{ kind: 'drop_column', column: 'nickname' },
					{ kind: 'drop_column', column: 'other' },
				],
			});
			const reverse = await migratePg(
				pool,
				{ physical: desired, steps: options.steps },
				{
					mode: 'check',
					allowDropColumns: [...options.allowDropColumns].reverse(),
				},
			);
			expect(reverse).toStrictEqual(checked);
			const watched = watchRemovalPool(async (sql) => {
				if (sql === `ALTER TABLE ONLY ${relation} DROP COLUMN "other" RESTRICT`)
					throw new Error('injected second drop failure');
				return undefined;
			});
			try {
				await expect(
					migratePg(
						watched,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).resolves.toStrictEqual({
					kind: 'partially-applied',
					completedStepKeys: ['converge:0'],
					notStartedStepKeys: ['converge:1'],
					detail: expect.stringContaining('injected second drop failure'),
				});
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, other: 'other' }]);
				await expect(
					migratePg(
						pool,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).resolves.toStrictEqual({ kind: 'applied', applied: ['drop_column'] });
				expect(apply).toHaveBeenCalledOnce();
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1 }]);
			} finally {
				await watched.end();
			}
		});

		it('backfills before retiring an opted-in column and then reports no drift', async () => {
			const pool = removalPool;
			const name = 'late_drop_files';
			const relation = `"${schema}"."${name}"`;
			const base = table(name, false);
			await migratePg(pool, {
				physical: physical([
					{
						...base,
						columns: [
							...base.columns,
							{
								name: 'dirty_at',
								type: 'timestamp',
								nullable: true,
							},
						],
					},
				]),
			});
			await pool.query(
				`INSERT INTO ${relation} VALUES (1, '2026-12-01T10:00:00Z'::timestamptz), (2, NULL)`,
			);
			const ledgerBefore = await ledgerRowCounts(pool);
			const parent = await tableAddress(pool, name);
			const desired = physical([
				{
					...base,
					columns: [
						...base.columns,
						{ name: 'mark_seq', type: 'bigint', nullable: false, default: 1 },
						{
							name: 'indexed_seq',
							type: 'bigint',
							nullable: false,
							default: 0,
						},
					],
				},
			]);
			const apply = vi.fn(async (tx: PgApplicationStepTx) => {
				await tx.query(`UPDATE ${relation} SET mark_seq = CASE WHEN dirty_at IS NULL THEN 4 ELSE 7 END,
					indexed_seq = CASE WHEN dirty_at IS NULL THEN 4 ELSE 2 END`);
			});
			const options = {
				allowDropColumns: [{ table: name, column: 'dirty_at' }],
				steps: [
					{
						kind: 'once',
						phase: 'after-generated-ddl',
						id: 'late-drop-files-backfill',
						digest: 'v1',
						apply,
					},
				] as const,
			};
			await expect(
				migratePg(pool, { physical: desired, steps: options.steps }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change drop_column',
			});
			const checkOptions = Object.defineProperty(
				{ ...options, mode: 'check' as const },
				'mode',
				{ enumerable: false },
			);
			const preview = await migratePg(
				pool,
				{ physical: desired, steps: checkOptions.steps },
				{
					mode: checkOptions.mode,
					allowDropColumns: checkOptions.allowDropColumns,
				},
			);
			expect(preview.kind).toBe('would-apply');
			if (preview.kind !== 'would-apply')
				throw new Error('expected change plan');
			expect(preview.steps).toMatchObject([
				{ kind: 'add_column', table: name, column: 'mark_seq' },
				{ kind: 'add_column', table: name, column: 'indexed_seq' },
				{ kind: 'application-step', id: 'late-drop-files-backfill' },
				{
					kind: 'drop_column',
					table: name,
					column: 'dirty_at',
					address: {
						engine: 'postgresql',
						database: parent.database,
						schema,
						kind: 'column',
						name: 'dirty_at',
						parent,
					},
				},
			]);
			expect(apply).not.toHaveBeenCalled();
			expect(await ledgerRowCounts(pool)).toStrictEqual(ledgerBefore);
			expect(
				(await pool.query(`SELECT * FROM ${relation} ORDER BY id`)).rows,
			).toStrictEqual([
				{ id: 1, dirty_at: new Date('2026-12-01T10:00:00Z') },
				{ id: 2, dirty_at: null },
			]);
			await expect(
				migratePg(
					pool,
					{ physical: desired, steps: options.steps },
					{ allowDropColumns: options.allowDropColumns },
				),
			).resolves.toStrictEqual({
				kind: 'applied',
				applied: [
					'add_column',
					'add_column',
					'application-step:late-drop-files-backfill',
					'drop_column',
				],
			});
			expect(
				(await pool.query(`SELECT * FROM ${relation} ORDER BY id`)).rows,
			).toStrictEqual([
				{ id: 1, mark_seq: '7', indexed_seq: '2' },
				{ id: 2, mark_seq: '4', indexed_seq: '4' },
			]);
			await expect(
				pool.query(`SELECT dirty_at FROM ${relation}`),
			).rejects.toMatchObject({ code: '42703' });
			const address = {
				...parent,
				kind: 'column' as const,
				name: 'dirty_at',
				parent,
			};
			const chain = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address,
			);
			expect(projectLedgerChain(chain)).toMatchObject({
				stableState: 'absent',
			});
			await expect(
				migratePg(
					pool,
					{ physical: desired, steps: options.steps },
					{ allowDropColumns: options.allowDropColumns },
				),
			).resolves.toStrictEqual({ kind: 'no-drift', applied: [] });
			await expect(
				migratePg(
					pool,
					{ physical: desired, steps: options.steps },
					{ allowDropColumns: options.allowDropColumns, mode: 'check' },
				),
			).resolves.toStrictEqual({ kind: 'no-drift' });
			expect(apply).toHaveBeenCalledTimes(1);
			expect(
				await readPgLedgerAddressChain(pool, ledgerHome, address),
			).toStrictEqual(chain);
		});

		it('refuses a concurrent controller change during explicit re-adoption', async () => {
			const pool = removalPool;
			const name = 'readoption_competing_controller';
			const unrelated = 'readoption_locked_peer';
			const managed = 'readoption_peer_ledger';
			const role = `${schema}_competing`;
			const url = new URL(removalUrl);
			url.username = role;
			url.password = 'readoption-fixture';
			const competitor = new pg.Pool({ connectionString: url.toString() });
			const relation = `"${schema}"."${name}"`;
			const options = { requireAdoptionController: true } as const;
			const desired = physical([{ ...table(name), adopt: true }]);
			const address = await tableAddress(pool, name);
			const otherAddress = await tableAddress(pool, unrelated);
			const managedAddress = await tableAddress(pool, managed);
			await pool.query(
				`CREATE ROLE ${quoteIdent(role)} LOGIN SUPERUSER PASSWORD 'readoption-fixture'`,
			);
			try {
				await migratePg(pool, {
					physical: physical([table(name), table(unrelated), table(managed)]),
				});
				await pool.query(`INSERT INTO ${relation} VALUES (1, 'original')`);
				const row = (
					await pool.query(`SELECT tableoid::text AS oid, * FROM ${relation}`)
				).rows[0];
				const shorter = physical([table(name, false)]);
				await expect(
					migratePg(
						competitor,
						{ physical: shorter },
						{
							...grant(name),
							mode: 'check',
						},
					),
				).rejects.toMatchObject({
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining('ledger controller'),
				});
				await expect(
					migratePg(competitor, { physical: shorter }, grant(name)),
				).rejects.toMatchObject({
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining('ledger controller'),
				});
				await expect(
					releasePgManagedAddress({
						executor: pool,
						home: ledgerHome,
						address,
					}),
				).resolves.toStrictEqual({ outcome: 'released' });
				await expect(
					migratePg(
						pool,
						{
							physical: desired,
							requireAdoptionController: options.requireAdoptionController,
						},
						{ mode: 'check' },
					),
				).resolves.toMatchObject({
					kind: 'would-apply',
					steps: [{ kind: 'adopt_table' }],
				});
				expect(
					await migratePg(competitor, {
						physical: desired,
						requireAdoptionController: options.requireAdoptionController,
					}),
				).toStrictEqual({ kind: 'applied', applied: ['adopt_table'] });
				const adopted = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					address,
				);
				expect(adopted.terminalMember).toMatchObject({
					eventKind: 'adopt',
					controller: role,
				});
				const pending = vi.fn(async () => {});
				const blocked = {
					refusal: 'adoption-refused',
					detail: expect.stringContaining('ledger controller'),
				};
				const before = await ledgerRowCounts(pool);
				const inherited = new (class {
					readonly physical = desired;
					get requireAdoptionController() {
						return true as const;
					}
				})();
				await expect(
					migratePg(pool, inherited, { mode: 'check' }),
				).rejects.toMatchObject(blocked);
				// A program can supply a non-enumerable controller policy.
				const guardedApply = Object.defineProperty(
					{
						physical: desired,
						steps: [
							{
								kind: 'once',
								phase: 'before-generated-ddl',
								id: 'must-not-run-after-race',
								digest: 'v1',
								apply: pending,
							} as const,
						],
					},
					'requireAdoptionController',
					{ value: true },
				);
				await expect(migratePg(pool, guardedApply)).rejects.toMatchObject(
					blocked,
				);
				expect(pending).not.toHaveBeenCalled();
				expect(await ledgerRowCounts(pool)).toStrictEqual(before);
				expect(
					await readPgLedgerAddressChain(pool, ledgerHome, address),
				).toStrictEqual(adopted);
				expect(
					(await pool.query(`SELECT tableoid::text AS oid, * FROM ${relation}`))
						.rows,
				).toStrictEqual([row]);
				await expect(
					migratePg(pool, { physical: desired }),
				).resolves.toStrictEqual({
					kind: 'no-drift',
					applied: [],
				});

				let attempt:
					| Awaited<ReturnType<typeof releasePgManagedAddress>>
					| undefined;
				await expect(
					releasePgManagedAddress({
						executor: pool,
						home: ledgerHome,
						address: otherAddress,
					}),
				).resolves.toStrictEqual({ outcome: 'released' });
				const released = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					otherAddress,
				);
				await expect(
					migratePg(pool, {
						physical: physical([table(unrelated)]),
						requireAdoptionController: options.requireAdoptionController,
					}),
				).rejects.toMatchObject({ refusal: 'unmanaged-object' });
				expect(
					await readPgLedgerAddressChain(pool, ledgerHome, otherAddress),
				).toStrictEqual(released);
				const watched = watchRemovalPool(async (sql) => {
					if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED' && !attempt) {
						attempt = await releasePgManagedAddress({
							executor: pool,
							home: ledgerHome,
							address: managedAddress,
						});
					}
					return undefined;
				});
				try {
					const guarded = physical([{ ...table(unrelated), adopt: true }]);
					await expect(
						migratePg(watched, {
							physical: guarded,
							requireAdoptionController: options.requireAdoptionController,
						}),
					).resolves.toStrictEqual({
						kind: 'applied',
						applied: ['adopt_table'],
					});
					expect(attempt).toMatchObject({
						outcome: 'release-refused',
						refusal: { code: 'ERR-08' },
					});
					await expect(
						releasePgManagedAddress({
							executor: pool,
							home: ledgerHome,
							address: managedAddress,
						}),
					).resolves.toStrictEqual({ outcome: 'released' });
				} finally {
					await watched.end();
				}
			} finally {
				await competitor.end();
				await pool.query(`DROP ROLE ${quoteIdent(role)}`);
			}
		});

		it('keeps pending drops and refuses to attest an incomplete adoption observation', async () => {
			const pool = removalPool;
			const adopted = 'late_drop_a_first_adoption';
			const failed = 'late_drop_b_second_adoption';
			const source = 'late_drop_adoption_pending_drop';
			const relation = `"${schema}"."${source}"`;
			await migratePg(pool, { physical: physical([table(source)]) });
			await pool.query(`
				CREATE TABLE "${schema}"."${adopted}" (id integer primary key);
				CREATE TABLE "${schema}"."${failed}" (id integer primary key);
				INSERT INTO ${relation} VALUES (1, 'source')`);
			const desired = physical([
				{ ...table(adopted, false), adopt: true },
				{ ...table(failed, false), adopt: true },
				table(source, false),
			]);
			const missing = vi.fn();
			const watched = watchRemovalPool(async (sql, _run, params) => {
				if (
					sql.includes('col.attnum::pg_catalog.int4 AS position') &&
					params?.[1] === failed
				) {
					missing();
					return { rows: [] } as unknown as pg.QueryResult;
				}
				return undefined;
			});
			try {
				await expect(
					migratePg(
						watched,
						{ physical: desired, requireAdoptionController: true },
						{ ...grant(source) },
					),
				).resolves.toStrictEqual({
					kind: 'partially-applied',
					completedStepKeys: ['converge:0:adoption'],
					notStartedStepKeys: ['converge:1:adoption', 'converge:2'],
					detail: expect.stringContaining(
						'could not prove the declared column positions',
					),
				});
				expect(missing).toHaveBeenCalledOnce();
				const first = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					await tableAddress(pool, adopted),
				);
				const second = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					await tableAddress(pool, failed),
				);
				expect(first.terminalMember).toMatchObject({ eventKind: 'adopt' });
				expect(second.events).toStrictEqual([]);
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'source' }]);
			} finally {
				await watched.end();
			}
		});

		it('binds explicit re-adoption to its initial role', async () => {
			const pool = removalPool;
			const name = 'protected_adoption_files';
			const role = `${schema}_role`;
			const controller = (
				await pool.query(
					'SELECT current_user::text AS name, current_database() AS database',
				)
			).rows[0];
			const address = {
				scope: 'schema' as const,
				engine: 'postgresql',
				database: controller.database,
				schema,
				kind: 'table' as const,
				name,
			};
			const home = { scope: 'schema' as const, schema };
			await pool.query(`CREATE ROLE ${quoteIdent(role)} SUPERUSER`);
			try {
				await migratePg(pool, { physical: physical([table(name)]) });
				await pool.query(
					`INSERT INTO "${schema}"."${name}" VALUES (1, 'original')`,
				);
				await expect(
					releasePgManagedAddress({ executor: pool, home, address }),
				).resolves.toStrictEqual({ outcome: 'released' });
				const desired = physical([{ ...table(name), adopt: true }]);
				const apply = vi.fn(async (tx: PgApplicationStepTx) => {
					await tx.query(`SET ROLE ${quoteIdent(role)}`);
					expect(
						(await tx.query('SELECT current_user::text AS name')).rows,
					).toStrictEqual([{ name: role }]);
				});
				await expect(
					migratePg(pool, {
						physical: desired,
						requireAdoptionController: true,
						steps: [
							{
								kind: 'once',
								phase: 'before-generated-ddl',
								id: 'protected-adoption-switch',
								digest: 'v1',
								apply,
							},
						],
					}),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					detail: expect.stringContaining('controller changed'),
				});
				expect(apply).toHaveBeenCalledOnce();
				expect(
					(await readPgLedgerAddressChain(pool, home, address)).terminalMember,
				).toMatchObject({ eventKind: 'released', controller: controller.name });
				expect(
					(await pool.query(`SELECT * FROM "${schema}"."${name}"`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'original' }]);
			} finally {
				await pool.query(`DROP ROLE ${quoteIdent(role)}`);
			}
		});

		it('refuses a role change inside the guarded adoption transaction before writing its claim', async () => {
			const pool = removalPool;
			const name = 'late_drop_adoption_bound_transaction';
			const relation = `"${schema}"."${name}"`;
			const role = quoteIdent(`${schema}_after_admission`);
			await pool.query(`CREATE ROLE ${role} SUPERUSER; CREATE TABLE ${relation} (id integer primary key);
				INSERT INTO ${relation} VALUES (1)`);
			const address = await tableAddress(pool, name);
			const initial = await readPgLedgerAddressChain(pool, ledgerHome, address);
			const switched = vi.fn();
			const watched = watchRemovalPool(async (sql, run) => {
				if (sql !== 'BEGIN ISOLATION LEVEL READ COMMITTED') return undefined;
				const started = await run(sql);
				await run(`SET LOCAL ROLE ${role}`);
				switched();
				return started;
			});
			try {
				await expect(
					migratePg(watched, {
						physical: physical([{ ...table(name, false), adopt: true }]),
						requireAdoptionController: true,
					}),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					detail: expect.stringContaining('changed calling controller'),
				});
				expect(switched).toHaveBeenCalledOnce();
				expect(
					await readPgLedgerAddressChain(pool, ledgerHome, address),
				).toStrictEqual(initial);
				expect(
					(await pool.query(`SELECT * FROM ${relation}`)).rows,
				).toStrictEqual([{ id: 1 }]);
			} finally {
				await watched.end();
				await pool.query(`DROP ROLE ${role}`);
			}
		});

		it.each(['name', 'oid'] as const)(
			'rejects a changed controller %s before the adoption terminal is written',
			async (attribute) => {
				const pool = removalPool;
				const name = `late_drop_final_controller_${attribute}`;
				await pool.query(
					`CREATE TABLE "${schema}"."${name}" (id integer primary key)`,
				);
				const address = await tableAddress(pool, name);
				const original = await readPgLedgerAddressChain(
					pool,
					ledgerHome,
					address,
				);
				let afterObservation = false;
				const fault = vi.fn();
				const watched = watchRemovalPool(async (sql, run, params) => {
					if (sql.includes('col.attnum::pg_catalog.int4 AS position'))
						afterObservation = true;
					if (
						!afterObservation ||
						!sql.includes('FROM pg_catalog.pg_roles WHERE rolname OPERATOR')
					)
						return undefined;
					const result = await run(sql, params);
					const prior = result.rows[0];
					const altered = attribute === 'name' ? 'different_controller' : '1';
					expect(prior[attribute]).not.toBe(altered);
					fault();
					return { ...result, rows: [{ ...prior, [attribute]: altered }] };
				});
				try {
					await expect(
						migratePg(watched, {
							physical: physical([{ ...table(name, false), adopt: true }]),
							requireAdoptionController: true,
						}),
					).rejects.toMatchObject({
						refusal: 'adoption-refused',
						detail: expect.stringContaining('changed calling controller'),
					});
					expect(fault).toHaveBeenCalledOnce();
					expect(
						await readPgLedgerAddressChain(pool, ledgerHome, address),
					).toStrictEqual(original);
				} finally {
					await watched.end();
				}
			},
		);

		it('compares every column and the whole key, whatever the privileges of the role (#2161)', async () => {
			const admin = removalPool;
			const database = `${schema}_privileges`;
			const role = `${schema}_partial`;
			const group = `${schema}_group`;
			const password = 'privilege-fixture';
			await admin.query(`CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD '${password}';
				CREATE ROLE ${quoteIdent(group)}`);
			await admin.query(
				`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0 OWNER ${quoteIdent(role)}`,
			);
			const rootUrl = new URL(removalUrl);
			rootUrl.pathname = `/${database}`;
			const roleUrl = new URL(rootUrl);
			roleUrl.username = role;
			roleUrl.password = password;
			const root = new pg.Pool({ connectionString: rootUrl.toString() });
			const deployment = new pg.Pool({ connectionString: roleUrl.toString() });
			const assignments = (
				name: string,
				columns: readonly string[],
				primaryKey: readonly string[] | undefined,
				adopt = true,
				noteType: TableIR['columns'][number]['type'] = 'integer',
			): TableIR => ({
				name,
				...(adopt ? { adopt: true as const } : {}),
				columns: columns.map((column) => ({
					name: column,
					type: column === 'note' ? noteType : 'integer',
					nullable: column === 'note',
				})),
				...(primaryKey === undefined ? {} : { primaryKey }),
				foreignKeys: [],
				indexes: [],
			});
			const every = ['employee_id', 'project_id', 'note'];
			const key = ['employee_id', 'project_id'];
			const migrate = (
				tables: readonly TableIR[],
				mode: 'check' | 'apply',
				initialize?: 'adopt-existing',
			) =>
				migratePg(
					deployment,
					{ physical: physical(tables, 'managed') },
					{ mode, ...(initialize === undefined ? {} : { initialize }) },
				);
			const refusedChanges = async (
				tables: readonly TableIR[],
				mode: 'check' | 'apply',
				initialize?: 'adopt-existing',
			) => {
				const error = await migrate(tables, mode, initialize).then(
					(result) => {
						throw new Error(`accepted: ${JSON.stringify(result)}`);
					},
					(reason: unknown) => reason,
				);
				if (!(error instanceof PgMigrateRefusalError)) throw error;
				return {
					refusal: error.refusal,
					detail: error.detail,
					changes: error.changes.map(({ kind, column, details }) =>
						column === undefined ? details : `${kind} ${column}`,
					),
				};
			};
			try {
				await root.query(
					`CREATE SCHEMA managed AUTHORIZATION ${quoteIdent(role)};
					GRANT USAGE ON SCHEMA managed TO ${quoteIdent(group)}`,
				);
				await migratePg(
					deployment,
					{
						physical: physical(
							[assignments('assignments_managed', every, key, false)],
							'managed',
						),
					},
					{ initialize: 'pristine' },
				);
				// Grants on the table, after every privilege of the role is removed.
				const access = {
					part_of_key: `GRANT TRUNCATE, SELECT (employee_id) ON managed.$table TO ${quoteIdent(role)}`,
					whole_key: `GRANT TRUNCATE, SELECT (employee_id, project_id) ON managed.$table TO ${quoteIdent(role)}`,
					member: `ALTER TABLE managed.$table OWNER TO ${quoteIdent(group)}`,
					owner: `ALTER TABLE managed.$table OWNER TO ${quoteIdent(role)}`,
				};
				await root.query(`GRANT ${quoteIdent(group)} TO ${quoteIdent(role)}`);
				for (const [holder, grant] of Object.entries(access)) {
					const name = `assignments_${holder}`;
					await root.query(`CREATE TABLE managed.${name} (employee_id integer NOT NULL,
							project_id integer NOT NULL, note integer, PRIMARY KEY (employee_id, project_id));
						${grant.replace('$table', name)}`);
					const before = await ledgerRowCounts(root, 'managed');
					for (const mode of ['check', 'apply'] as const) {
						const mismatch = {
							refusal: 'adoption-refused',
							detail: `declared adoption for ${name} refuses live shape mismatch`,
						};
						expect(
							await refusedChanges([assignments(name, key, key)], mode),
							`${holder} ${mode} without a column`,
						).toStrictEqual({ ...mismatch, changes: ['drop_column note'] });
						expect(
							await refusedChanges(
								[assignments(name, ['employee_id'], ['employee_id'])],
								mode,
							),
							`${holder} ${mode} with a part of the key`,
						).toStrictEqual({
							...mismatch,
							changes: [
								'drop_column project_id',
								'drop_column note',
								'Drop primary key (employee_id, project_id)',
								'Add primary key (employee_id)',
							],
						});
						expect(
							await refusedChanges([assignments(name, every, undefined)], mode),
							`${holder} ${mode} without the key`,
						).toStrictEqual({
							...mismatch,
							changes: ['Drop primary key (employee_id, project_id)'],
						});
						expect(
							await refusedChanges(
								[assignments(name, every, key, true, 'text')],
								mode,
							),
							`${holder} ${mode} with another type`,
						).toStrictEqual({
							...mismatch,
							changes: ['alter_column_type note'],
						});
						expect(
							await refusedChanges(
								[
									assignments('assignments_managed', every, key, false),
									assignments(name, key, key, false),
								],
								mode,
								'adopt-existing',
							),
							`${holder} ${mode} of every existing table`,
						).toStrictEqual({ ...mismatch, changes: ['drop_column note'] });
					}
					expect(await ledgerRowCounts(root, 'managed')).toStrictEqual(before);
					const whole = [assignments(name, every, key)];
					expect(await migrate(whole, 'check')).toMatchObject({
						kind: 'would-apply',
						steps: [{ kind: 'adopt_table', address: { name } }],
					});
					expect(await migrate(whole, 'apply')).toStrictEqual({
						kind: 'applied',
						applied: ['adopt_table'],
					});
					expect(await migrate(whole, 'check')).toStrictEqual({
						kind: 'no-drift',
					});
					const adopted = await readPgLedgerAddressChain(
						root,
						{ scope: 'schema', schema: 'managed' },
						{
							scope: 'schema',
							engine: 'postgresql',
							database,
							schema: 'managed',
							kind: 'table',
							name,
						},
					);
					expect(adopted.terminalMember?.observed?.value).toMatchObject({
						verifiedColumnPositions: [
							{ name: 'employee_id', position: 1 },
							{ name: 'project_id', position: 2 },
							{ name: 'note', position: 3 },
						],
					});
				}
				const name = 'assignments_managed';
				await root.query(`ALTER TABLE managed.${name} OWNER TO CURRENT_USER;
					REVOKE ALL ON managed.${name} FROM ${quoteIdent(role)};
					${access.whole_key.replace('$table', name)}`);
				for (const mode of ['check', 'apply'] as const) {
					expect(
						await migrate([assignments(name, every, key, false)], mode),
					).toMatchObject({ kind: 'no-drift' });
					expect(
						await refusedChanges([assignments(name, key, key, false)], mode),
					).toStrictEqual({
						refusal: 'unsupported-change',
						detail: 'converge refuses change drop_column',
						changes: ['drop_column note'],
					});
				}
				// The key of a managed table, for a role that sees one member, or no member.
				const unsupported = {
					refusal: 'unsupported-change',
					detail: 'converge refuses change drop_primary_key, add_primary_key',
				};
				for (const mode of ['check', 'apply'] as const)
					expect(
						await refusedChanges(
							[assignments('assignments_part_of_key', every, ['employee_id'])],
							mode,
						),
					).toStrictEqual({
						...unsupported,
						changes: [
							'Drop primary key (employee_id, project_id)',
							'Add primary key (employee_id)',
						],
					});
				await root.query(
					`GRANT SELECT ON managed.${name} TO ${quoteIdent(role)};
					REVOKE TRUNCATE ON managed.${name} FROM ${quoteIdent(role)}`,
				);
				for (const mode of ['check', 'apply'] as const)
					expect(
						await refusedChanges(
							[assignments(name, every, undefined, false)],
							mode,
						),
					).toStrictEqual({
						refusal: 'unsupported-change',
						detail: 'converge refuses change drop_primary_key',
						changes: ['Drop primary key (employee_id, project_id)'],
					});
				// The catalogue read leaves out a table the role holds nothing on.
				await root.query(`CREATE TABLE managed.assignments_closed (employee_id integer NOT NULL,
					project_id integer NOT NULL, note integer, PRIMARY KEY (employee_id, project_id))`);
				for (const mode of ['check', 'apply'] as const)
					await expect(
						migrate([assignments('assignments_closed', every, key)], mode),
					).rejects.toMatchObject({
						refusal: 'adoption-refused',
						detail:
							'declared adoption for assignments_closed refuses live shape mismatch',
					});
				await root.query(
					`REVOKE ALL ON managed.${name} FROM ${quoteIdent(role)};
					REVOKE ALL (employee_id, project_id) ON managed.${name} FROM ${quoteIdent(role)}`,
				);
				for (const mode of ['check', 'apply'] as const)
					await expect(
						migratePg(
							deployment,
							{
								physical: physical(
									[assignments(name, key, key, false)],
									'managed',
								),
							},
							{ mode, allowDropColumns: [{ table: name, column: 'note' }] },
						),
					).rejects.toMatchObject({
						refusal: 'unmanaged-object',
						detail: `converge refuses drop_column ${name}.note: the live column was not visible to convergence comparison`,
					});
			} finally {
				await Promise.all([root.end(), deployment.end()]);
				await admin.query(`DROP DATABASE ${quoteIdent(database)}`);
				await admin.query(
					`DROP ROLE ${quoteIdent(role)}; DROP ROLE ${quoteIdent(group)}`,
				);
			}
		});

		it('refuses missing ALTER TABLE authority before backfill', async () => {
			const admin = removalPool;
			const name = 'drop_privilege_files';
			const database = `${schema}_authority`;
			const role = `${schema}_deploy`;
			const password = 'column-drop-fixture';
			const owner = (await admin.query('SELECT current_user::text AS name'))
				.rows[0].name as string;
			await admin.query(
				`CREATE ROLE ${quoteIdent(role)} LOGIN SUPERUSER PASSWORD '${password}'`,
			);
			await admin.query(
				`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0 OWNER ${quoteIdent(role)}`,
			);
			const rootUrl = new URL(removalUrl);
			rootUrl.pathname = `/${database}`;
			const roleUrl = new URL(rootUrl);
			roleUrl.username = role;
			roleUrl.password = password;
			const root = new pg.Pool({ connectionString: rootUrl.toString() });
			const deployment = new pg.Pool({ connectionString: roleUrl.toString() });
			try {
				await root.query(
					`CREATE SCHEMA managed AUTHORIZATION ${quoteIdent(role)}`,
				);
				const current = table(name);
				const withCounter = {
					...current,
					columns: [
						...current.columns,
						{ name: 'counter', type: 'integer', nullable: true },
					],
				} satisfies TableIR;
				await migratePg(
					deployment,
					{ physical: physical([withCounter], 'managed') },
					{ initialize: 'pristine' },
				);
				await root.query(
					`INSERT INTO managed.${name} VALUES (1, 'original', NULL)`,
				);
				await root.query(`ALTER TABLE managed.${name} OWNER TO ${quoteIdent(owner)};
					GRANT SELECT, UPDATE ON managed.${name} TO ${quoteIdent(role)};
					ALTER ROLE ${quoteIdent(role)} NOSUPERUSER`);
				const lowAuthority = await deployment.connect();
				try {
					await lowAuthority.query('BEGIN');
					await lowAuthority.query(
						`LOCK TABLE ONLY managed.${name} IN ACCESS EXCLUSIVE MODE`,
					);
				} finally {
					await lowAuthority.query('ROLLBACK');
					lowAuthority.release();
				}
				const desired = physical(
					[
						{
							...withCounter,
							columns: withCounter.columns.filter(
								({ name }) => name !== 'nickname',
							),
						},
					],
					'managed',
				);
				const apply = vi.fn(async (tx: PgApplicationStepTx) => {
					await tx.query(`UPDATE managed.${name} SET counter = 47`);
				});
				const options = {
					allowDropColumns: [{ table: name, column: 'nickname' }],
					steps: [
						{
							kind: 'once',
							phase: 'after-generated-ddl',
							id: 'privilege-backfill',
							digest: 'v1',
							apply,
						},
					] as const,
				};
				const before = await ledgerRowCounts(root, 'managed');
				await expect(
					migratePg(
						deployment,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject({
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining('ALTER TABLE'),
				});
				await expect(
					migratePg(
						deployment,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject({
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining('ALTER TABLE'),
				});
				expect(apply).not.toHaveBeenCalled();
				expect(
					(await root.query(`SELECT * FROM managed.${name}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'original', counter: null }]);
				expect(await ledgerRowCounts(root, 'managed')).toStrictEqual(before);
				// The comparison sees the column without a privilege on it.
				await root.query(`REVOKE SELECT, UPDATE ON managed.${name} FROM ${quoteIdent(role)};
					GRANT SELECT (id, counter), UPDATE (id, counter) ON managed.${name} TO ${quoteIdent(role)}`);
				const noAuthority = {
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining('ALTER TABLE'),
				};
				await expect(
					migratePg(
						deployment,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject(noAuthority);
				await expect(
					migratePg(
						deployment,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject(noAuthority);
				expect(apply).not.toHaveBeenCalled();
				expect(
					(await root.query(`SELECT * FROM managed.${name}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'original', counter: null }]);
				expect(await ledgerRowCounts(root, 'managed')).toStrictEqual(before);
				const version = Number(
					(await root.query('SHOW server_version_num')).rows[0]
						.server_version_num,
				);
				const maintain = version >= 170000 ? ', MAINTAIN' : '';
				await root.query(`ALTER TABLE managed.${name} OWNER TO ${quoteIdent(role)};
					REVOKE UPDATE, DELETE, TRUNCATE${maintain} ON managed.${name} FROM ${quoteIdent(role)};
					GRANT SELECT, UPDATE(counter) ON managed.${name} TO ${quoteIdent(role)}`);
				const ownerWithoutLock = await deployment.connect();
				try {
					await ownerWithoutLock.query('BEGIN');
					await expect(
						ownerWithoutLock.query(
							`LOCK TABLE ONLY managed.${name} IN ACCESS EXCLUSIVE MODE`,
						),
					).rejects.toMatchObject({ code: '42501' });
					await ownerWithoutLock.query('ROLLBACK');
					await ownerWithoutLock.query('BEGIN');
					await ownerWithoutLock.query(
						`ALTER TABLE ONLY managed.${name} DROP COLUMN nickname RESTRICT`,
					);
				} finally {
					await ownerWithoutLock.query('ROLLBACK');
					ownerWithoutLock.release();
				}
				const noLock = {
					refusal: 'unmanaged-parent',
					detail: expect.stringContaining(
						'table privileges for ACCESS EXCLUSIVE LOCK',
					),
				};
				await expect(
					migratePg(
						deployment,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns, mode: 'check' },
					),
				).rejects.toMatchObject(noLock);
				await expect(
					migratePg(
						deployment,
						{ physical: desired, steps: options.steps },
						{ allowDropColumns: options.allowDropColumns },
					),
				).rejects.toMatchObject(noLock);
				expect(apply).not.toHaveBeenCalled();
				expect(
					(await root.query(`SELECT * FROM managed.${name}`)).rows,
				).toStrictEqual([{ id: 1, nickname: 'original', counter: null }]);
				expect(await ledgerRowCounts(root, 'managed')).toStrictEqual(before);
			} finally {
				await Promise.all([root.end(), deployment.end()]);
				await admin.query(`DROP DATABASE ${quoteIdent(database)}`);
				await admin.query(`DROP ROLE ${quoteIdent(role)}`);
			}
		});
	});

	it('refuses an option outside the published types, writes nothing, and runs a published call in the model schema', async () => {
		const pool = await getTestPool();
		const table = 'options_schema_items';
		const physical = createPgPhysicalModel({
			mode: 'logical',
			schema,
			model: model([
				{
					name: table,
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					foreignKeys: [],
					indexes: [],
				},
			]),
		});
		const apply = vi.fn(async (tx: PgApplicationStepTx) => {
			const current = await tx.query<{ readonly name: string }>(
				'SELECT current_schema() AS name',
			);
			expect(current.rows).toEqual([{ name: schema }]);
			await tx.query('CREATE TABLE options_schema_step (x integer)');
		});
		const steps = [
			{
				kind: 'once' as const,
				id: 'options-schema-step',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				apply,
			},
		];
		const relations = () =>
			pool.query(
				`SELECT n.nspname, c.relname FROM pg_catalog.pg_class c
				   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
				  WHERE n.nspname = ANY($1::text[]) AND c.relname = ANY($2::text[])`,
				[
					[schema, typesSchema],
					[table, 'options_schema_step'],
				],
			);
		const ledgerBefore = await ledgerRowCounts(pool);
		const otherLedgerBefore = await ledgerRowCounts(pool, typesSchema);
		for (const [options, key] of [
			[{ mode: 'check', schema: typesSchema }, 'schema'],
			[{ initialize: 'adopt-existing', schema: typesSchema }, 'schema'],
			[{ initialize: 'adopt-existing', dbCasing: 'snake_case' }, 'dbCasing'],
			[{ mode: 'check', stepz: steps }, 'stepz'],
			[{ initialize: 'adopt-existing', stepz: steps }, 'stepz'],
		] as const)
			await expect(
				Reflect.apply(migratePg, undefined, [
					pool,
					{ physical, steps },
					options,
				]),
			).rejects.toMatchObject({
				refusal: 'invalid-options',
				detail: `migration refuses unknown options key "${key}"; the published keys are mode, initialize, allowDropColumns, allowEventTriggers`,
			});
		expect(apply).not.toHaveBeenCalled();
		await expect(relations()).resolves.toMatchObject({ rows: [] });
		expect(await ledgerRowCounts(pool)).toEqual(ledgerBefore);
		expect(await ledgerRowCounts(pool, typesSchema)).toEqual(otherLedgerBefore);

		await expect(
			migratePg(
				pool,
				{ physical: physical, steps },
				{ initialize: 'adopt-existing' },
			),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: ['create_table', 'application-step:options-schema-step'],
		});
		expect(apply).toHaveBeenCalledTimes(1);
		await expect(relations()).resolves.toMatchObject({
			rows: expect.arrayContaining([
				{ nspname: schema, relname: table },
				{ nspname: schema, relname: 'options_schema_step' },
			]),
		});
		expect((await relations()).rows).toHaveLength(2);
	});

	it('checks and applies DROP NOT NULL once on a managed column', async () => {
		const pool = await getTestPool();
		const table = 'nullable_items';
		const target = `"${schema}"."${table}"`;
		const ddl = `ALTER TABLE ${target} ALTER COLUMN "note" DROP NOT NULL;`;
		const requiredType = 'nonnullable_integer';
		const derivedType = 'nonnullable_integer_derived';
		await pool.query(
			`CREATE DOMAIN "${typesSchema}"."${requiredType}" AS integer NOT NULL;
			 CREATE DOMAIN "${typesSchema}"."nonnullable_intermediate" AS "${typesSchema}"."${requiredType}";
			 CREATE DOMAIN "${typesSchema}"."${derivedType}" AS "${typesSchema}"."nonnullable_intermediate"`,
		);
		const columns: TableIR['columns'] = [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'pk_part', type: 'integer', nullable: false, default: 1 },
			{ name: 'note', type: 'string', nullable: false },
			{
				name: 'ticket',
				type: 'integer',
				nullable: false,
				identity: 'byDefault',
			},
			{ name: 'serial', type: 'integer', nullable: false, identity: 'always' },
			{ name: 'replica_key', type: 'integer', nullable: false },
			{
				name: 'required_value',
				type: 'integer',
				nullable: false,
				originalDbType: requiredType,
				originalDbTypeSchema: typesSchema,
			},
			{ name: 'replaced_note', type: 'integer', nullable: false, default: 7 },
			{
				name: 'nested_required',
				type: 'integer',
				nullable: false,
				originalDbType: derivedType,
				originalDbTypeSchema: typesSchema,
			},
			{
				name: 'domain_note',
				type: 'integer',
				nullable: false,
				default: 1,
				originalDbType: domain,
				originalDbTypeSchema: typesSchema,
			},
			{
				name: 'initially_optional',
				type: 'integer',
				nullable: true,
				default: 8,
			},
		];
		const scopedModel = (relaxed: readonly string[], definitions = columns) =>
			createPgPhysicalModel({
				mode: 'logical',
				schema,
				model: model([
					{
						name: table,
						columns: definitions.map((column) => ({
							...column,
							nullable: column.nullable || relaxed.includes(column.name),
						})),
						primaryKey: ['id', 'pk_part'],
						foreignKeys: [],
						indexes: [
							{
								name: 'nullable_items_replica_key',
								columns: ['id', 'replica_key'],
								include: ['note'],
								unique: true,
							},
							{
								name: 'nullable_items_unique_note',
								columns: ['note'],
								unique: true,
							},
						],
					},
				]),
			});
		const required = scopedModel([]);
		const relaxed = scopedModel(['note']);
		const catalog = (column = 'note') =>
			pool.query(
				`SELECT col.is_nullable, ARRAY(
				SELECT con.contype::text FROM pg_catalog.pg_constraint con
				WHERE con.conrelid = pg_catalog.to_regclass(pg_catalog.format('%I.%I', col.table_schema, col.table_name))
				  AND col.ordinal_position = ANY(con.conkey) AND con.contype = 'n'
			) AS not_null_constraints
			FROM information_schema.columns col
			WHERE col.table_schema = $1 AND col.table_name = $2 AND col.column_name = $3`,
				[schema, table, column],
			);
		const version = await pool.query<{ server_version_num: string }>(
			'SHOW server_version_num',
		);
		const before = [
			{
				is_nullable: 'NO',
				not_null_constraints:
					Number(version.rows[0]?.server_version_num) >= 180000 ? ['n'] : [],
			},
		];
		const sent: string[] = [];
		const timeouts: string[] = [];
		const observedPool = interceptingPool(async (sql, run) => {
			if (sql === ddl)
				timeouts.push(
					String((await run('SHOW lock_timeout')).rows[0]?.lock_timeout),
				);
			return undefined;
		}, sent);
		const alters = () =>
			sent.filter((sql) => sql.startsWith(`ALTER TABLE ${target} `));
		const change = (column: string, from = false) => ({
			kind: 'alter_column_nullable',
			table,
			column,
			details: `Change nullable of "${column}" from ${from} to ${!from}`,
		});
		const protectedChange = (...names: string[]) => ({
			name: 'PgMigrateRefusalError',
			refusal: 'unsupported-change',
			detail:
				'converge refuses change alter_column_nullable on protected or inherited columns',
			changes: names.map((name) => change(name)),
		});
		const unrecorded = (name: string) => ({
			name: 'PgMigrateRefusalError',
			refusal: 'unmanaged-object',
			changes: [change(name)],
		});
		const assertRefused = async (
			desired: typeof required,
			expected: object,
		) => {
			await expect(
				migratePg(observedPool, { physical: desired }, { mode: 'check' }),
			).rejects.toMatchObject(expected);
			await expect(
				migratePg(observedPool, { physical: desired }),
			).rejects.toMatchObject(expected);
		};
		try {
			await migratePg(pool, { physical: required });
			await pool.query(
				`CREATE TABLE "${typesSchema}"."${table}" (note integer PRIMARY KEY)`,
			);
			await pool.query(
				`ALTER TABLE ${target} REPLICA IDENTITY USING INDEX "nullable_items_replica_key"`,
			);
			await pool.query(
				`INSERT INTO ${target} (id, note, replica_key, required_value, nested_required) VALUES (1, 'kept', 1, 1, 1)`,
			);
			const ledgerBefore = await ledgerRowCounts(pool);
			await expect(
				migratePg(observedPool, { physical: relaxed }, { mode: 'check' }),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [change('note')],
			});
			expect(alters()).toEqual([]);
			await expect(catalog()).resolves.toMatchObject({ rows: before });
			expect(await ledgerRowCounts(pool)).toEqual(ledgerBefore);

			const ownedType = scopedModel(
				['note'],
				columns.map((column) =>
					column.name === 'note'
						? {
								...column,
								type: 'integer',
								originalDbType: requiredType,
								originalDbTypeSchema: typesSchema,
							}
						: column,
				),
			);
			const inspectType = vi.fn(async (tx: PgApplicationStepTx) => {
				const result = await tx.query<{ domain_name: string }>(
					'SELECT domain_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
					[schema, table, 'note'],
				);
				return result.rows[0]?.domain_name === requiredType
					? ('healthy' as const)
					: ('unhealthy' as const);
			});
			const typeOwner = {
				kind: 'assert' as const,
				id: 'nullable_type_owner',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { columnTypes: [{ table, column: 'note' }] },
				inspect: inspectType,
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`ALTER TABLE ${target} ALTER COLUMN note TYPE "${typesSchema}"."${requiredType}" USING 1`,
					);
				},
			};
			const ownerRefused = {
				name: 'PgMigrateRefusalError',
				refusal: 'unsupported-change',
				detail:
					'converge refuses change alter_column_nullable while an application step owns the column type',
				changes: [change('note')],
			};
			for (const phase of [
				'before-generated-ddl',
				'after-generated-ddl',
			] as const) {
				const steps = [{ ...typeOwner, phase }];
				await expect(
					migratePg(
						observedPool,
						{ physical: ownedType, steps },
						{ mode: 'check' },
					),
				).rejects.toMatchObject(ownerRefused);
				await expect(
					migratePg(observedPool, { physical: ownedType, steps }),
				).rejects.toMatchObject(ownerRefused);
			}
			expect(inspectType).not.toHaveBeenCalled();

			await assertRefused(
				scopedModel(['note', 'pk_part', 'ticket']),
				protectedChange('pk_part', 'ticket'),
			);
			for (const name of ['note', 'pk_part', 'ticket'])
				await expect(catalog(name)).resolves.toMatchObject({ rows: before });

			const free = (name: string, nullable: boolean): TableIR => ({
				name,
				columns: [{ name: 'id', type: 'integer', nullable }],
				foreignKeys: [],
				indexes: [],
			});
			const freeTable = 'nullable_free_items';
			const newTable = 'nullable_pending';
			await migratePgInternal(pool, model([free(freeTable, false)]), {
				schema,
			});
			const acrossTables = createPgPhysicalModel({
				mode: 'logical',
				schema,
				model: model([
					free(newTable, true),
					free(freeTable, true),
					scopedModel(['id']).model.tables.get(table)!,
				]),
			});
			await assertRefused(acrossTables, protectedChange('id'));
			await expect(
				pool.query(
					`SELECT
				   (SELECT is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'id') AS is_nullable,
				   pg_catalog.to_regclass($3)::text AS pending_table`,
					[schema, freeTable, `${schema}.${newTable}`],
				),
			).resolves.toMatchObject({
				rows: [{ is_nullable: 'NO', pending_table: null }],
			});

			const descendant = `"${schema}"."nullable_child"`;
			const steps = [
				beforeDdl(
					'nullable_child',
					`CREATE TABLE ${descendant} () INHERITS (${target})`,
				),
			];
			await expect(
				migratePg(observedPool, { physical: relaxed, steps }),
			).rejects.toMatchObject(protectedChange('note'));
			await expect(catalog()).resolves.toMatchObject({ rows: before });
			expect(alters()).toEqual([]);
			await pool.query(`DROP TABLE ${descendant}`);

			const backfill = beforeDdl(
				'nullable_backfill',
				`UPDATE ${target} SET note = 'filled' WHERE id = 1`,
			);
			await expect(
				migratePg(observedPool, { physical: relaxed, steps: [backfill] }),
			).resolves.toEqual({
				kind: 'applied',
				applied: [
					'alter_column_nullable',
					'application-step:nullable_backfill',
				],
			});
			await expect(catalog()).resolves.toMatchObject({
				rows: [{ is_nullable: 'YES', not_null_constraints: [] }],
			});
			await pool.query(
				`INSERT INTO ${target} (id, note, replica_key, required_value, nested_required) VALUES (2, NULL, 2, 1, 1)`,
			);
			await expect(
				pool.query(`SELECT id, note FROM ${target} ORDER BY id`),
			).resolves.toMatchObject({
				rows: [
					{ id: 1, note: 'filled' },
					{ id: 2, note: null },
				],
			});
			await expect(
				migratePg(observedPool, { physical: relaxed }),
			).resolves.toEqual({
				kind: 'no-drift',
				applied: [],
			});
			await assertRefused(required, {
				name: 'PgMigrateRefusalError',
				refusal: 'unsupported-change',
				changes: [change('note', true)],
			});
			for (const name of [
				'id',
				'ticket',
				'serial',
				'replica_key',
				'required_value',
				'nested_required',
			]) {
				await assertRefused(scopedModel(['note', name]), protectedChange(name));
				await expect(catalog(name)).resolves.toMatchObject({ rows: before });
			}

			await pool.query(`ALTER TABLE ${target} DROP COLUMN replaced_note;
				ALTER TABLE ${target} ADD COLUMN replaced_note integer NOT NULL DEFAULT 7`);
			await assertRefused(
				scopedModel(['note', 'replaced_note']),
				unrecorded('replaced_note'),
			);
			await expect(catalog('replaced_note')).resolves.toMatchObject({
				rows: before,
			});
			await pool.query(
				`ALTER TABLE ${target} ALTER COLUMN initially_optional SET NOT NULL`,
			);
			await assertRefused(relaxed, unrecorded('initially_optional'));
			await pool.query(
				`ALTER TABLE ${target} ALTER COLUMN initially_optional DROP NOT NULL`,
			);

			await pool.query(
				`ALTER TABLE ${target} ADD COLUMN outside integer NOT NULL DEFAULT 99`,
			);
			const withOutside: TableIR['columns'] = [
				...columns,
				{ name: 'outside', type: 'integer', nullable: false, default: 99 },
			];
			await assertRefused(
				scopedModel(['note', 'outside'], withOutside),
				unrecorded('outside'),
			);
			await expect(catalog('outside')).resolves.toMatchObject({ rows: before });
			const otherOwner = {
				...typeOwner,
				id: 'unrelated_type_owner',
				owns: { columnTypes: [{ table, column: 'required_value' }] },
				inspect: async () => 'healthy' as const,
				apply: vi.fn(),
			};
			await expect(
				migratePg(observedPool, {
					physical: scopedModel(['note', 'domain_note'], withOutside),
					steps: [otherOwner],
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['alter_column_nullable'],
			});
			expect(otherOwner.apply).not.toHaveBeenCalled();
			await expect(
				pool.query(
					`UPDATE ${target} SET domain_note = NULL WHERE id = 2 RETURNING domain_note`,
				),
			).resolves.toMatchObject({ rows: [{ domain_note: null }] });
			expect(alters()).toEqual([
				ddl,
				`ALTER TABLE ${target} ALTER COLUMN "domain_note" DROP NOT NULL;`,
			]);
			expect(timeouts).toEqual(['5s']);
		} finally {
			await observedPool.end();
		}
	});

	it('keeps inherited NOT NULL and relaxes a local constraint on an adopted partition', async () => {
		const pool = await getTestPool();
		const version = await pool.query<{ server_version_num: string }>(
			'SHOW server_version_num',
		);
		const supportsNoInherit =
			Number(version.rows[0]?.server_version_num) >= 180000;
		const table = (name: string, relaxed?: string): TableIR => ({
			name,
			adopt: true,
			columns: ['id', 'local'].map((column) => ({
				name: column,
				type: 'integer',
				nullable: column === relaxed,
			})),
			foreignKeys: [],
			indexes: [],
		});
		const ordinaryParent = 'nullable_ordinary_parent';
		const ordinaryChild = 'nullable_ordinary_child';
		const partitionParent = 'nullable_partition_parent';
		const partition = 'nullable_partition_leaf';
		const adopted = 'nullable_adopted_items';
		const legacy = 'nullable_legacy_adoption';
		const reverseOrder = (name: string, relaxed?: string): TableIR => {
			const definition = table(name, relaxed);
			return { ...definition, columns: [...definition.columns].reverse() };
		};
		await pool.query(`
			CREATE TABLE "${schema}"."${adopted}" (discarded integer, id integer NOT NULL, local integer NOT NULL);
			ALTER TABLE "${schema}"."${adopted}" DROP COLUMN discarded;
			CREATE TABLE "${schema}"."${legacy}" (discarded integer, id integer NOT NULL, local integer NOT NULL);
			ALTER TABLE "${schema}"."${legacy}" DROP COLUMN discarded;
			CREATE TABLE "${schema}"."${ordinaryParent}" (id integer NOT NULL, local integer NOT NULL);
			CREATE TABLE "${schema}"."${ordinaryChild}" () INHERITS ("${schema}"."${ordinaryParent}");
			CREATE TABLE "${schema}"."${partitionParent}" (id integer NOT NULL, local integer) PARTITION BY RANGE (id);
			CREATE TABLE "${schema}"."${partition}" PARTITION OF "${schema}"."${partitionParent}" FOR VALUES FROM (0) TO (10);
			ALTER TABLE "${schema}"."${partition}" ALTER COLUMN local SET NOT NULL;
		`);
		await expect(
			migratePgInternal(
				pool,
				model([
					table(ordinaryParent),
					table(ordinaryChild),
					table(partition),
					reverseOrder(adopted),
					table(legacy),
				]),
				{ schema },
			),
		).resolves.toEqual({
			kind: 'applied',
			applied: [
				'adopt_table',
				'adopt_table',
				'adopt_table',
				'adopt_table',
				'adopt_table',
			],
		});
		const databaseId = await database();
		const adoptionObservation = async (name: string) => {
			const chain = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address(databaseId, 'table', name),
			);
			expect(chain.terminalMember?.eventKind).toBe('adopt');
			return chain.terminalMember!.observed!;
		};
		const observed = await adoptionObservation(adopted);
		expect(observed.value).toMatchObject({
			kind: 'table',
			name: adopted,
			columnPositions: [
				{ name: 'id', position: 2 },
				{ name: 'local', position: 3 },
			],
		});
		expect(observed.digest).toBe(canonicalJsonDigest(observed.value));
		const { columnPositions: _columnPositions, ...legacyValue } = (
			await adoptionObservation(legacy)
		).value as Record<string, unknown>;
		await rewriteLedger(
			schema,
			"UPDATE $EVENT SET observed = $1, observed_digest = $2 WHERE address_kind = 'table' AND address_name = $3 AND event_kind = 'adopt'",
			[legacyValue, canonicalJsonDigest(legacyValue), legacy],
		);
		await expect(
			migratePgInternal(pool, model([table(legacy, 'local')]), {
				schema,
				mode: 'check',
			}),
		).rejects.toMatchObject({
			name: 'PgMigrateRefusalError',
			refusal: 'unmanaged-object',
			changes: [
				{ kind: 'alter_column_nullable', table: legacy, column: 'local' },
			],
		});
		await expect(
			migratePgInternal(pool, model([table(legacy, 'id')]), { schema }),
		).resolves.toEqual({
			kind: 'applied',
			applied: ['alter_column_nullable'],
		});
		for (const name of [ordinaryParent, ordinaryChild, partition]) {
			await expect(
				migratePgInternal(pool, model([table(name, 'id')]), {
					schema,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				name: 'PgMigrateRefusalError',
				refusal: 'unsupported-change',
				changes: [{ kind: 'alter_column_nullable', table: name, column: 'id' }],
			});
		}
		const adapter = createPgAdapter(pool);
		const partitionDefinition = (
			await adapter.introspect({ schema })
		).tables.get(partitionParent)!;
		await expect(
			migratePgInternal(
				pool,
				model([
					{
						...partitionDefinition,
						columns: partitionDefinition.columns.map((column) =>
							column.name === 'id' ? { ...column, nullable: true } : column,
						),
					},
				]),
				{ schema, mode: 'check' },
			),
		).rejects.toMatchObject({
			name: 'PgMigrateRefusalError',
			refusal: 'unsupported-change',
			detail:
				'converge refuses change alter_column_nullable on protected or inherited columns',
			changes: [
				{ kind: 'alter_column_nullable', table: partitionParent, column: 'id' },
			],
		});
		await pool.query(`ALTER TABLE "${schema}"."${adopted}" DROP COLUMN id;
			ALTER TABLE "${schema}"."${adopted}" ADD COLUMN id integer NOT NULL`);
		await expect(
			migratePgInternal(pool, model([reverseOrder(adopted, 'id')]), {
				schema,
				mode: 'check',
			}),
		).rejects.toMatchObject({
			name: 'PgMigrateRefusalError',
			refusal: 'unmanaged-object',
			changes: [
				{ kind: 'alter_column_nullable', table: adopted, column: 'id' },
			],
		});
		await expect(
			migratePgInternal(pool, model([reverseOrder(adopted, 'local')]), {
				schema,
			}),
		).resolves.toEqual({
			kind: 'applied',
			applied: ['alter_column_nullable'],
		});
		const relaxedPartition = model([table(partition, 'local')]);
		await expect(
			migratePgInternal(pool, relaxedPartition, { schema }),
		).resolves.toEqual({
			kind: 'applied',
			applied: ['alter_column_nullable'],
		});
		await expect(
			migratePgInternal(pool, relaxedPartition, { schema }),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
		const nullability = (name: string) =>
			pool.query(
				'SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
				[schema, name],
			);
		await expect(nullability(partition)).resolves.toMatchObject({
			rows: [
				{ column_name: 'id', is_nullable: 'NO' },
				{ column_name: 'local', is_nullable: 'YES' },
			],
		});
		await expect(
			releasePgManagedAddress({
				executor: pool,
				home: { scope: 'schema', schema },
				address: address(
					databaseId,
					'column',
					'local',
					address(databaseId, 'table', partition),
				),
			}),
		).resolves.toMatchObject({ outcome: 'released' });
		await pool.query(
			`ALTER TABLE "${schema}"."${partition}" ALTER COLUMN local SET NOT NULL`,
		);
		await expect(
			migratePgInternal(pool, relaxedPartition, { schema, mode: 'check' }),
		).rejects.toMatchObject({
			name: 'PgMigrateRefusalError',
			refusal: 'unmanaged-object',
			changes: [
				{ kind: 'alter_column_nullable', table: partition, column: 'local' },
			],
		});
		if (!supportsNoInherit) return;

		const localParent = 'nullable_local_parent';
		const localChild = 'nullable_local_child';
		await pool.query(`
			CREATE TABLE "${schema}"."${localParent}" (id integer NOT NULL NO INHERIT, local integer NOT NULL);
			CREATE TABLE "${schema}"."${localChild}" (id integer NOT NULL) INHERITS ("${schema}"."${localParent}");
		`);
		await expect(
			migratePgInternal(pool, model([table(localParent)]), { schema }),
		).resolves.toMatchObject({ kind: 'applied', applied: ['adopt_table'] });
		await expect(
			migratePgInternal(pool, model([table(localChild)]), { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: ['adopt_table'],
		});
		await expect(
			migratePgInternal(pool, model([table(localChild, 'id')]), { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: ['alter_column_nullable'],
		});
		await expect(
			migratePgInternal(pool, model([table(localParent, 'id')]), { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: ['alter_column_nullable'],
		});
		const localRows = [
			{ column_name: 'id', is_nullable: 'YES' },
			{ column_name: 'local', is_nullable: 'NO' },
		];
		await expect(nullability(localParent)).resolves.toMatchObject({
			rows: localRows,
		});
		await expect(nullability(localChild)).resolves.toMatchObject({
			rows: localRows,
		});
	});

	it('adopts an exact unmanaged declared table without changing its OID', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const name = 'legacy_items';
		await pool.query(
			`CREATE TABLE "${schema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL)`,
		);
		await pool.query(
			`CREATE INDEX "${name}_code_index" ON "${schema}"."${name}" ("code")`,
		);
		const oid = String(
			(
				await pool.query('SELECT $1::regclass::oid AS oid', [
					`${schema}.${name}`,
				])
			).rows[0]?.oid,
		);
		await expect(
			migratePgInternal(pool, model([legacyTable(name, false)]), { schema }),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
		});
		await expect(
			migratePgInternal(pool, model([legacyTable(name)]), { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await expect(managed(address(databaseId, 'table', name))).resolves.toBe(
			true,
		);
		await expect(
			pool.query('SELECT $1::regclass::oid::text AS oid', [
				`${schema}.${name}`,
			]),
		).resolves.toMatchObject({ rows: [{ oid }] });
		await expect(
			migratePgInternal(pool, model([legacyTable(name)]), { schema }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
	});

	it('checks an adoption and table plan without writing before applying it', async () => {
		const pool = await getTestPool();
		const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
		const adoptedName = `check_adopted_${suffix}`;
		const createdName = `check_created_${suffix}`;
		const desired = model([
			legacyTable(adoptedName),
			{
				name: createdName,
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'code', type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: `${createdName}_code_index`, columns: ['code'] }],
			},
		]);
		await pool.query(
			`CREATE TABLE "${schema}"."${adoptedName}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL)`,
		);
		await pool.query(
			`CREATE INDEX "${adoptedName}_code_index" ON "${schema}"."${adoptedName}" ("code")`,
		);
		const relationCount = async () =>
			Number(
				(
					await pool.query(
						'SELECT count(*)::text AS count FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1',
						[schema],
					)
				).rows[0]?.count,
			);
		const relationsBefore = await relationCount();
		const ledgerBefore = await ledgerRowCounts(pool);

		const checked = await migratePgInternal(pool, desired, {
			schema,
			mode: 'check',
		});
		expect(checked.kind).toBe('would-apply');
		if (checked.kind !== 'would-apply') return;
		expect(checked.steps.map(({ kind }) => kind)).toEqual([
			'adopt_table',
			'adopt_index',
			'create_table',
			'create_index',
		]);
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
				`${schema}.${createdName}`,
			]),
		).resolves.toMatchObject({ rows: [{ relation: null }] });
		expect(await relationCount()).toBe(relationsBefore);
		expect(await ledgerRowCounts(pool)).toEqual(ledgerBefore);

		const applied = await migratePgInternal(pool, desired, { schema });
		expect(applied).toMatchObject({
			kind: 'applied',
			applied: checked.steps.map(({ kind }) => kind),
		});
		await expect(
			migratePgInternal(pool, desired, { schema, mode: 'check' }),
		).resolves.toEqual({ kind: 'no-drift' });
	});

	it('records once and assert application steps through the public converge API', async () => {
		const pool = await getTestPool();
		const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
		const name = `application_items_${suffix}`;
		const functionName = 'items_touch';
		const marker = '-- items_touch v1';
		const desired = model([
			{
				name,
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'state', type: 'string', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			},
		]);
		const steps = [
			{
				kind: 'assert' as const,
				id: `${name}-state-check`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async (tx: PgApplicationStepTx) => {
					const result = await tx.query<{ definition?: string }>(
						"SELECT pg_catalog.pg_get_functiondef(procedure.oid) AS definition FROM pg_catalog.pg_proc AS procedure JOIN pg_catalog.pg_namespace AS function_namespace ON function_namespace.oid = procedure.pronamespace WHERE function_namespace.nspname = $1 AND procedure.proname = $2 AND pg_catalog.pg_get_function_identity_arguments(procedure.oid) = ''",
						[schema, functionName],
					);
					return result.rows[0]?.definition?.includes(marker)
						? 'healthy'
						: 'unhealthy';
				},
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`CREATE OR REPLACE FUNCTION "${schema}"."${functionName}"() RETURNS integer LANGUAGE sql AS $$ SELECT 1 ${marker} $$`,
					);
				},
			},
			{
				kind: 'once' as const,
				id: `${name}-backfill`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`INSERT INTO "${schema}"."${name}" ("id", "state") VALUES (1, 'ready')`,
					);
				},
			},
		];
		const first = await migratePgInternal(pool, desired, {
			schema,
			initialize: 'pristine',
			steps,
		});
		expect(first).toMatchObject({
			kind: 'applied',
			applied: [
				`create_table`,
				`application-step:${name}-state-check`,
				`application-step:${name}-backfill`,
			],
		});
		expect(
			await pool.query(
				`SELECT count(*)::text AS count FROM "${schema}"."${name}"`,
			),
		).toMatchObject({ rows: [{ count: '1' }] });
		const rowsBefore = await ledgerRowCounts(pool);
		await expect(
			migratePgInternal(pool, desired, { schema, steps }),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
		expect(await ledgerRowCounts(pool)).toEqual(rowsBefore);
		await pool.query(`DROP FUNCTION "${schema}"."${functionName}"()`);
		await expect(
			migratePgInternal(pool, desired, { schema, mode: 'check', steps }),
		).resolves.toMatchObject({
			kind: 'would-apply',
			steps: [
				{
					kind: 'application-step',
					id: `${name}-state-check`,
					step: 'assert',
					inspected: true,
				},
			],
		});
		await expect(
			migratePgInternal(pool, desired, { schema, steps }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: [`application-step:${name}-state-check`],
		});
		await expect(
			pool.query<{ readonly exists: boolean }>(
				"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS procedure JOIN pg_catalog.pg_namespace AS function_namespace ON function_namespace.oid = procedure.pronamespace WHERE function_namespace.nspname = $1 AND procedure.proname = $2 AND pg_catalog.pg_get_function_identity_arguments(procedure.oid) = '') AS exists",
				[schema, functionName],
			),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
	});

	it('runs unqualified application-step SQL in a mixed-case target schema before public', async () => {
		const targetSchema = `Mixed_Step_Path_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: '-c search_path=public',
			max: 1,
		});
		const steps = [
			{
				kind: 'once' as const,
				id: 'widgets-insert',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				apply: async (tx: PgApplicationStepTx) => {
					const currentSchema = await tx.query<{
						readonly current_schema: string;
					}>('SELECT current_schema() AS current_schema');
					expect(currentSchema.rows).toEqual([
						{ current_schema: targetSchema },
					]);
					await tx.query('CREATE TABLE step_made (id integer)');
					await tx.query('INSERT INTO widgets (id) VALUES (1)');
				},
			},
			{
				kind: 'assert' as const,
				id: 'widgets-present',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async (tx: PgApplicationStepTx) => {
					const result = await tx.query<{ readonly count: string }>(
						'SELECT count(*)::text AS count FROM widgets',
					);
					return result.rows[0]?.count === '1' ? 'healthy' : 'unhealthy';
				},
				apply: async () => undefined,
			},
		];
		try {
			await createSchema(targetSchema);
			await runPreflight([targetSchema], {
				writeAdoptionFile: async () => {},
			});
			const client = await dedicatedPool.connect();
			try {
				await client.query('CREATE TEMP TABLE widgets (id integer)');
			} finally {
				client.release();
			}
			await expect(
				migratePgInternal(dedicatedPool, model([table('widgets', false)]), {
					schema: targetSchema,
					steps,
				}),
			).resolves.toMatchObject({
				kind: 'applied',
				applied: ['create_table', 'application-step:widgets-insert'],
			});
			await expect(
				dedicatedPool.query(
					`SELECT count(*)::text AS count FROM "${targetSchema}".widgets`,
				),
			).resolves.toMatchObject({ rows: [{ count: '1' }] });
			await expect(
				dedicatedPool.query(
					"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = 'step_made') AS exists",
					[targetSchema],
				),
			).resolves.toMatchObject({ rows: [{ exists: true }] });
			await expect(
				dedicatedPool.query(
					"SELECT pg_catalog.to_regclass('public.widgets') AS relation",
				),
			).resolves.toMatchObject({ rows: [{ relation: null }] });
		} finally {
			try {
				await dropSchema(targetSchema);
			} finally {
				await dedicatedPool.end();
			}
		}
	});

	it('does not let the incoming search_path hijack application-step setup', async () => {
		const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
		const evilSchema = `s_evil_${suffix}`;
		const targetSchema = `converge_search_path_${suffix}`;
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			max: 1,
		});
		let createdEvilSchema = false;
		let createdTargetSchema = false;
		let testFailed = false;
		let testError: unknown;
		try {
			await dedicatedPool.query(`CREATE SCHEMA "${evilSchema}"`);
			createdEvilSchema = true;
			await dedicatedPool.query(
				`CREATE FUNCTION "${evilSchema}".set_config(text, text, boolean) RETURNS text LANGUAGE sql AS $$ SELECT 'hijacked' $$`,
			);
			await dedicatedPool.query(
				`CREATE TABLE "${evilSchema}".calls (query text)`,
			);
			await dedicatedPool.query(
				`CREATE FUNCTION "${evilSchema}".record_call() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN INSERT INTO "${evilSchema}".calls (query) VALUES (pg_catalog.current_query()); RETURN true; END $$`,
			);
			await dedicatedPool.query(
				`CREATE DOMAIN "${evilSchema}".text AS pg_catalog.text CHECK ("${evilSchema}".record_call())`,
			);
			await dedicatedPool.query(
				`SET search_path = "${evilSchema}", pg_catalog`,
			);
			await createSchema(targetSchema);
			createdTargetSchema = true;
			await runPreflight([targetSchema], {
				writeAdoptionFile: async () => {},
			});
			await expect(
				migratePgInternal(dedicatedPool, model([]), {
					schema: targetSchema,
					steps: [
						{
							kind: 'once',
							id: 'search-path-not-hijacked',
							digest: 'v1',
							phase: 'after-generated-ddl',
							apply: async (tx: PgApplicationStepTx) => {
								const currentSchema = await tx.query<{
									readonly current_schema: string;
								}>('SELECT current_schema() AS current_schema');
								expect(currentSchema.rows).toEqual([
									{ current_schema: targetSchema },
								]);
							},
						},
					],
				}),
			).resolves.toMatchObject({
				kind: 'applied',
				applied: ['application-step:search-path-not-hijacked'],
			});
			await expect(
				dedicatedPool.query<{ readonly count: number }>(
					`SELECT count(*)::integer AS count FROM "${evilSchema}".calls WHERE query LIKE '%set_config%'`,
				),
			).resolves.toMatchObject({ rows: [{ count: 0 }] });
		} catch (error) {
			testFailed = true;
			testError = error;
		}
		{
			let cleanupFailed = false;
			let firstCleanupError: unknown;
			try {
				await dedicatedPool.end();
			} catch (error) {
				cleanupFailed = true;
				firstCleanupError = error;
			}
			try {
				if (createdTargetSchema) await dropSchema(targetSchema);
			} catch (error) {
				if (!cleanupFailed) {
					cleanupFailed = true;
					firstCleanupError = error;
				}
			}
			try {
				if (createdEvilSchema) await dropSchema(evilSchema);
			} catch (error) {
				if (!cleanupFailed) {
					cleanupFailed = true;
					firstCleanupError = error;
				}
			}
			if (testFailed) throw testError;
			if (cleanupFailed) throw firstCleanupError;
		}
	});

	it('defers an after-generated-ddl assert inspection until its table exists', async () => {
		const pool = await getTestPool();
		const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
		const freshSchema = `converge_assert_phase_${suffix}`;
		const functionName = `widgets_verified_${suffix}`;
		const desired = model([
			{
				name: 'widgets',
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			},
		]);
		const steps = [
			{
				kind: 'assert' as const,
				id: 'widgets-function',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async (tx: PgApplicationStepTx) => {
					await tx.query(`SELECT count(*) FROM "${freshSchema}"."widgets"`);
					const result = await tx.query<{ readonly exists: boolean }>(
						'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc procedure JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace WHERE namespace.nspname = $1 AND procedure.proname = $2) AS exists',
						[freshSchema, functionName],
					);
					return result.rows[0]?.exists ? 'healthy' : 'unhealthy';
				},
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`CREATE FUNCTION "${freshSchema}"."${functionName}"() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$`,
					);
				},
			},
		];
		await createSchema(freshSchema);
		try {
			await migratePgInternal(pool, model([]), {
				schema: freshSchema,
				initialize: 'pristine',
			});
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					mode: 'check',
					steps,
				}),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					{ kind: 'create_table' },
					{
						kind: 'application-step',
						id: 'widgets-function',
						step: 'assert',
						inspected: false,
					},
				],
			});
			await expect(
				migratePgInternal(pool, desired, { schema: freshSchema, steps }),
			).resolves.toMatchObject({
				kind: 'applied',
				applied: ['create_table', 'application-step:widgets-function'],
			});
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					mode: 'check',
					steps,
				}),
			).resolves.toEqual({ kind: 'no-drift' });
			await pool.query(`DROP FUNCTION "${freshSchema}"."${functionName}"()`);
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					mode: 'check',
					steps,
				}),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'application-step',
						id: 'widgets-function',
						step: 'assert',
						inspected: true,
					},
				],
			});
		} finally {
			await dropSchema(freshSchema);
		}
	});

	it('runs chained after-DDL asserts after a repaired function is dropped', async () => {
		const pool = await getTestPool();
		const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
		const functionName = `assert_chain_${suffix}`;
		const createFunction = async (tx: PgApplicationStepTx, value: number) => {
			await tx.query(
				`CREATE OR REPLACE FUNCTION "${schema}"."${functionName}"() RETURNS integer LANGUAGE sql AS $$ SELECT ${value} $$`,
			);
		};
		const steps = [
			{
				kind: 'assert' as const,
				id: `${functionName}-exists`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async (tx: PgApplicationStepTx) => {
					const result = await tx.query<{ readonly exists: boolean }>(
						'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc procedure JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace WHERE namespace.nspname = $1 AND procedure.proname = $2) AS exists',
						[schema, functionName],
					);
					return result.rows[0]?.exists ? 'healthy' : 'unhealthy';
				},
				apply: async (tx: PgApplicationStepTx) => createFunction(tx, 1),
			},
			{
				kind: 'assert' as const,
				id: `${functionName}-value`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async (tx: PgApplicationStepTx) => {
					const result = await tx.query<{ readonly value: number }>(
						`SELECT "${schema}"."${functionName}"() AS value`,
					);
					return result.rows[0]?.value === 2 ? 'healthy' : 'unhealthy';
				},
				apply: async (tx: PgApplicationStepTx) => createFunction(tx, 2),
			},
		];
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
			steps,
		});
		await pool.query(`DROP FUNCTION "${schema}"."${functionName}"()`);
		await expect(
			migratePgInternal(pool, model([]), { schema, steps }),
		).resolves.toEqual({
			kind: 'applied',
			applied: [
				`application-step:${functionName}-exists`,
				`application-step:${functionName}-value`,
			],
		});
	});

	it('refuses planning inspection errors in apply and check mode without recording a step', async () => {
		const pool = await getTestPool();
		const id = `inspect-error-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: model([]),
			schema,
		});
		await migratePg(pool, { physical }, { initialize: 'pristine' });
		const before = await ledgerRowCounts(pool);
		const thrown = new ApplicationCallbackError('inspection failed');
		const steps = [
			{
				kind: 'assert' as const,
				id,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async () => {
					throw thrown;
				},
				apply: async () => undefined,
			},
		];
		for (const check of [false, true]) {
			const result = check
				? migratePg(pool, { physical: physical, steps }, { mode: 'check' })
				: migratePg(pool, { physical: physical, steps });
			const cause = await applicationCallbackCause(
				result,
				`application step ${id}: inspection failed`,
			);
			expect(cause).toBe(thrown);
			expect(cause).toBeInstanceOf(ApplicationCallbackError);
			expect(cause).toHaveProperty('diagnostic', 'callback detail');
			expect(await ledgerRowCounts(pool)).toEqual(before);
		}
	});

	it('rolls back a failing once and permits its later repaired declaration', async () => {
		const pool = await getTestPool();
		const id = `once-failure-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: model([]),
			schema,
		});
		await migratePg(pool, { physical }, { initialize: 'pristine' });
		const before = await ledgerRowCounts(pool);
		const thrown = new ApplicationCallbackError('backfill failed');
		const failed = {
			kind: 'once' as const,
			id,
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			apply: async () => {
				throw thrown;
			},
		};
		const result = migratePg(pool, { physical: physical, steps: [failed] });
		const cause = await applicationCallbackCause(
			result,
			`application step ${id}: backfill failed`,
		);
		expect(cause).toBe(thrown);
		expect(cause).toBeInstanceOf(ApplicationCallbackError);
		expect(cause).toHaveProperty('diagnostic', 'callback detail');
		expect(await ledgerRowCounts(pool)).toEqual(before);
		await expect(
			migratePgInternal(pool, model([]), {
				schema,
				steps: [{ ...failed, apply: async () => undefined }],
			}),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: [`application-step:${id}`],
		});
	});

	it.each(['initial inspection', 'repair', 'final inspection'] as const)(
		'preserves the callback failure in the assert %s before generated DDL',
		async (failingCallback) => {
			const pool = await getTestPool();
			const target = `${schema}_assert_error`;
			await createSchema(target);
			try {
				const desired = createPgPhysicalModel({
					mode: 'logical',
					model: model([table('widgets', false)]),
					schema: target,
				});
				await migratePg(
					pool,
					{
						physical: createPgPhysicalModel({
							mode: 'logical',
							model: model([]),
							schema: target,
						}),
					},
					{ initialize: 'pristine' },
				);
				const nested = Object.assign(new Error('driver message'), {
					code: '23505',
				});
				const thrown =
					failingCallback === 'repair'
						? 'repair failed'
						: new ApplicationCallbackError('inspection failed', {
								cause: nested,
							});
				let inspections = 0;
				const result = migratePg(pool, {
					physical: desired,
					steps: [
						{
							kind: 'assert',
							id: 'failing_assert',
							digest: 'v1',
							phase: 'before-generated-ddl',
							inspect: () => {
								inspections += 1;
								if (
									failingCallback === 'initial inspection' ||
									(failingCallback === 'final inspection' && inspections === 2)
								)
									throw thrown;
								return 'unhealthy';
							},
							apply: async () => {
								if (failingCallback === 'repair') throw thrown;
							},
						},
					],
				});
				const cause = await applicationCallbackCause(
					result,
					failingCallback === 'repair'
						? 'application step failing_assert: repair failed'
						: 'application step failing_assert: inspection failed',
				);
				expect(cause).toBe(thrown);
				if (typeof thrown !== 'string')
					expect((cause as Error).cause).toBe(nested);
				expect(inspections).toBe(
					failingCallback === 'final inspection' ? 2 : 1,
				);
				expect(
					(
						await pool.query('SELECT to_regclass($1) AS relation', [
							`${target}.widgets`,
						])
					).rows,
				).toEqual([{ relation: null }]);
			} finally {
				await dropSchema(target);
			}
		},
	);

	it.each([
		{ name: 'null', thrown: null, detail: 'null' },
		{ name: 'undefined', thrown: undefined, detail: 'undefined' },
		{
			name: 'structured message',
			thrown: { message: 'repair\nfailed', code: 'diagnostic-field' },
			detail: 'repair\\nfailed',
		},
		{
			name: 'unprintable object',
			thrown: Object.create(null),
			detail: 'application step callback failed without a diagnostic message',
		},
	])(
		'retains a $name rejection after generated DDL',
		async ({ thrown, detail }) => {
			const pool = await getTestPool();
			const target = `${schema}_after_ddl`;
			await createSchema(target);
			try {
				const desired = createPgPhysicalModel({
					mode: 'logical',
					model: model([table('widgets', false)]),
					schema: target,
				});
				const result = migratePg(
					pool,
					{
						physical: desired,
						steps: [
							{
								kind: 'once',
								id: 'rejected_value',
								digest: 'v1',
								phase: 'after-generated-ddl',
								apply: () => {
									throw thrown;
								},
							},
						],
					},
					{ initialize: 'pristine' },
				);
				const value = await applicationCallbackCause(
					result,
					`application step rejected_value: ${detail}`,
				);
				expect(value).toBe(thrown);
				expect(
					(
						await pool.query(
							'SELECT to_regclass($1) IS NOT NULL AS installed',
							[`${target}.widgets`],
						)
					).rows,
				).toEqual([{ installed: true }]);
			} finally {
				await dropSchema(target);
			}
		},
	);

	it('refuses a once declaration whose digest changes after completion', async () => {
		const pool = await getTestPool();
		const id = `once-digest-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const completed = {
			kind: 'once' as const,
			id,
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			apply: async () => undefined,
		};
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
			steps: [completed],
		});
		for (const check of [false, true]) {
			const result = check
				? migratePgInternal(pool, model([]), {
						schema,
						mode: 'check',
						steps: [{ ...completed, digest: 'v2' }],
					})
				: migratePgInternal(pool, model([]), {
						schema,
						steps: [{ ...completed, digest: 'v2' }],
					});
			await expect(result).rejects.toMatchObject({
				refusal: 'application-step-changed',
				detail: expect.stringContaining(id),
			});
		}
	});

	it('refuses a once when an assert was recorded under its id', async () => {
		const pool = await getTestPool();
		const id = `assert-once-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		let healthy = false;
		await migratePgInternal(pool, model([]), {
			schema,
			steps: [
				{
					kind: 'assert',
					id,
					digest: 'v1',
					phase: 'after-generated-ddl',
					inspect: async () => (healthy ? 'healthy' : 'unhealthy'),
					apply: async () => {
						healthy = true;
					},
				},
			],
		});
		await expect(
			migratePgInternal(pool, model([]), {
				schema,
				steps: [
					{
						kind: 'once',
						id,
						digest: 'v1',
						phase: 'after-generated-ddl',
						apply: async () => undefined,
					},
				],
			}),
		).rejects.toMatchObject({ refusal: 'application-step-changed' });
	});

	it('destroys a session that an application step changes with SET', async () => {
		const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL! });
		try {
			const before = await pool.connect();
			const defaultSearchPath = (
				await before.query<{ readonly search_path: string }>('SHOW search_path')
			).rows[0]?.search_path;
			before.release();
			await migratePgInternal(pool, model([]), {
				schema,
				steps: [
					{
						kind: 'once',
						id: `set-search-path-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
						digest: 'v1',
						phase: 'after-generated-ddl',
						apply: async (tx) => {
							await tx.query('SET search_path TO pg_catalog');
						},
					},
				],
			});
			expect(
				(await pool.query<{ readonly search_path: string }>('SHOW search_path'))
					.rows[0]?.search_path,
			).toBe(defaultSearchPath);
		} finally {
			await pool.end();
		}
	});

	it('does not record an assert that remains unhealthy after apply', async () => {
		const pool = await getTestPool();
		const id = `assert-failure-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
		});
		const before = await ledgerRowCounts(pool);
		await expect(
			migratePgInternal(pool, model([]), {
				schema,
				steps: [
					{
						kind: 'assert',
						id,
						digest: 'v1',
						phase: 'after-generated-ddl',
						inspect: async () => 'unhealthy' as const,
						apply: async () => undefined,
					},
				],
			}),
		).rejects.toMatchObject({
			refusal: 'application-step-failed',
			detail: expect.stringContaining(id),
		});
		expect(await ledgerRowCounts(pool)).toEqual(before);
	});

	it('runs application steps around generated DDL according to their phase', async () => {
		const pool = await getTestPool();
		const name = `phase_items_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		let beforeExists: string | null | undefined;
		let afterExists: string | null | undefined;
		const readRelation = async (tx: PgApplicationStepTx) =>
			(
				await tx.query<{ readonly relation: string | null }>(
					'SELECT pg_catalog.to_regclass($1)::text AS relation',
					[`${schema}.${name}`],
				)
			).rows[0]?.relation;
		await expect(
			migratePgInternal(pool, model([table(name, false)]), {
				schema,
				initialize: 'pristine',
				steps: [
					{
						kind: 'once',
						id: `${name}-before`,
						digest: 'v1',
						phase: 'before-generated-ddl',
						apply: async (tx) => {
							beforeExists = await readRelation(tx);
						},
					},
					{
						kind: 'once',
						id: `${name}-after`,
						digest: 'v1',
						phase: 'after-generated-ddl',
						apply: async (tx) => {
							afterExists = await readRelation(tx);
						},
					},
				],
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		expect(beforeExists).toBeNull();
		// The step's search_path starts with the target schema, so regclass renders the name unqualified.
		expect(afterExists).toBe(name);
	});

	it('rolls back a statement-timed-out application step without recording it', async () => {
		const pool = await getTestPool();
		const id = `timeout-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
		});
		const before = await ledgerRowCounts(pool);
		let driverError: unknown;
		const result = migratePgInternal(pool, model([]), {
			schema,
			steps: [
				{
					kind: 'once',
					id,
					digest: 'v1',
					phase: 'after-generated-ddl',
					statementTimeoutMs: 50,
					apply: async (tx) => {
						try {
							await tx.query('SELECT pg_catalog.pg_sleep(1)');
						} catch (error) {
							driverError = error;
							throw error;
						}
					},
				},
			],
		});
		await expect(result).rejects.toBeInstanceOf(PgMigrateRefusalError);
		expect(driverError).toBeInstanceOf(Error);
		const cause = await applicationCallbackCause(
			result,
			`application step ${id}: ${(driverError as Error).message}`,
		);
		expect(cause).toBe(driverError);
		expect(cause).toHaveProperty('code', '57014');
		expect(await ledgerRowCounts(pool)).toEqual(before);
	});

	it('refuses a multi-statement application callback without recording its step', async () => {
		const pool = await getTestPool();
		const id = `multi-statement-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
		});
		const before = await ledgerRowCounts(pool);
		await expect(
			migratePgInternal(pool, model([]), {
				schema,
				steps: [
					{
						kind: 'once',
						id,
						digest: 'v1',
						phase: 'after-generated-ddl',
						apply: async (tx) => {
							await tx.query('SELECT 1; COMMIT');
						},
					},
				],
			}),
		).rejects.toMatchObject({
			refusal: 'application-step-failed',
			detail: expect.stringContaining(id),
		});
		expect(await ledgerRowCounts(pool)).toEqual(before);
	});

	it('bounds planning inspections with the application-step statement timeout', async () => {
		const pool = await getTestPool();
		const id = `inspect-timeout-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
		});
		const before = await ledgerRowCounts(pool);
		await expect(
			migratePgInternal(pool, model([]), {
				schema,
				mode: 'check',
				steps: [
					{
						kind: 'assert',
						id,
						digest: 'v1',
						phase: 'after-generated-ddl',
						statementTimeoutMs: 50,
						inspect: async (tx) => {
							await tx.query('SELECT pg_catalog.pg_sleep(1)');
							return 'healthy' as const;
						},
						apply: async () => undefined,
					},
				],
			}),
		).rejects.toMatchObject({
			refusal: 'application-step-failed',
			detail: expect.stringContaining(id),
		});
		expect(await ledgerRowCounts(pool)).toEqual(before);
	});

	it('reports no drift in check mode for healthy asserts and completed once steps', async () => {
		const pool = await getTestPool();
		const prefix = `complete-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const steps = [
			{
				kind: 'assert' as const,
				id: `${prefix}-assert`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async () => 'healthy' as const,
				apply: async () => undefined,
			},
			{
				kind: 'once' as const,
				id: `${prefix}-once`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				apply: async () => undefined,
			},
		];
		await migratePgInternal(pool, model([]), {
			schema,
			initialize: 'pristine',
			steps,
		});
		const before = await ledgerRowCounts(pool);
		await expect(
			migratePgInternal(pool, model([]), { schema, mode: 'check', steps }),
		).resolves.toEqual({ kind: 'no-drift' });
		expect(await ledgerRowCounts(pool)).toEqual(before);
	});

	it('refuses check mode on a dedicated default-read-only session', async () => {
		const readOnlyPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			max: 1,
			options: '-c default_transaction_read_only=on',
		});
		try {
			await expect(
				migratePgInternal(readOnlyPool, model([]), { schema, mode: 'check' }),
			).rejects.toMatchObject({ refusal: 'database-read-only' });
		} finally {
			await readOnlyPool.end();
		}
	});

	it('adopts an advanced standalone sequence without changing its OID or value', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const name = 'union_group_seq';
		const declared = { name, adopt: true as const };
		await pool.query(`CREATE SEQUENCE "${schema}"."${name}"`);
		await pool.query(`SELECT nextval('"${schema}"."${name}"')`);
		await pool.query(`SELECT nextval('"${schema}"."${name}"')`);
		await pool.query(`SELECT nextval('"${schema}"."${name}"')`);
		const oid = String(
			(await pool.query(`SELECT '"${schema}"."${name}"'::regclass::oid AS oid`))
				.rows[0]?.oid,
		);
		await expect(
			migratePgInternal(pool, model([], [{ name }]), { schema }),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
			detail: `converge refuses unmanaged live sequence ${name}`,
		});
		await expect(
			migratePgInternal(pool, model([], [declared]), { schema }),
		).resolves.toEqual({
			kind: 'applied',
			applied: ['adopt_sequence'],
		});
		await expect(managed(address(databaseId, 'sequence', name))).resolves.toBe(
			true,
		);
		await expect(
			pool.query(`SELECT '"${schema}"."${name}"'::regclass::oid::text AS oid`),
		).resolves.toMatchObject({ rows: [{ oid }] });
		await expect(
			pool.query(`SELECT nextval('"${schema}"."${name}"')::text AS value`),
		).resolves.toMatchObject({ rows: [{ value: '4' }] });
		await expect(
			migratePgInternal(pool, model([], [declared]), { schema }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
		await pool.query(`ALTER SEQUENCE "${schema}"."${name}" CACHE 2`);
		await expect(
			migratePgInternal(pool, model([], [declared]), { schema }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
	});

	it('refuses sequence adoption for incompatible standalone and owned sequences', async () => {
		const pool = await getTestPool();
		const incrementName = 'sequence_adoption_increment';
		await pool.query(
			`CREATE SEQUENCE "${schema}"."${incrementName}" INCREMENT BY 2`,
		);
		await expect(
			migratePgInternal(
				pool,
				model([], [{ name: incrementName, adopt: true }]),
				{
					schema,
				},
			),
		).rejects.toMatchObject({ refusal: 'adoption-refused' });
		await expect(
			managed(address(await database(), 'sequence', incrementName)),
		).resolves.toBe(false);

		const ownedName = 'sequence_adoption_owned';
		await pool.query(
			`CREATE TABLE "${schema}"."sequence_adoption_owner" ("id" integer); CREATE SEQUENCE "${schema}"."${ownedName}" OWNED BY "${schema}"."sequence_adoption_owner"."id"`,
		);
		await expect(
			migratePgInternal(pool, model([], [{ name: ownedName, adopt: true }]), {
				schema,
			}),
		).rejects.toMatchObject({ refusal: 'adoption-refused' });

		await pool.query(
			`CREATE TABLE "${schema}"."sequence_adoption_identity" ("id" bigint GENERATED BY DEFAULT AS IDENTITY)`,
		);
		const identityName = String(
			(
				await pool.query(
					`SELECT pg_get_serial_sequence('"${schema}"."sequence_adoption_identity"', 'id') AS name`,
				)
			).rows[0]?.name,
		)
			.split('.')
			.at(-1)!
			.replaceAll('"', '');
		await expect(
			migratePgInternal(
				pool,
				model([], [{ name: identityName, adopt: true }]),
				{
					schema,
				},
			),
		).rejects.toMatchObject({ refusal: 'adoption-refused' });
	});

	it('adopts a camelCase sequence at its snake_case physical name', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const logicalName = 'camelCaseSequence';
		const physicalName = 'camel_case_sequence';
		await pool.query(`CREATE SEQUENCE "${schema}"."${physicalName}"`);
		await expect(
			migratePgInternal(pool, model([], [{ name: logicalName, adopt: true }]), {
				schema,
				dbCasing: 'snake_case',
			}),
		).resolves.toMatchObject({ kind: 'applied', applied: ['adopt_sequence'] });
		await expect(
			managed(address(databaseId, 'sequence', physicalName)),
		).resolves.toBe(true);
		await expect(
			migratePgInternal(pool, model([], [{ name: logicalName }]), {
				schema,
				dbCasing: 'snake_case',
			}),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
	});

	it('adopts foreign-key-linked declared tables and converges them without drift', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		await pool.query(
			`CREATE TABLE "${schema}"."projects" ("id" integer PRIMARY KEY); CREATE TABLE "${schema}"."project_state" ("project_id" integer PRIMARY KEY REFERENCES "${schema}"."projects"("id"))`,
		);
		const desired = model(adoptedProjectTables());

		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'applied',
				applied: ['adopt_table', 'adopt_table'],
			},
		);
		await expect(
			managed(address(databaseId, 'table', 'projects')),
		).resolves.toBe(true);
		await expect(
			managed(address(databaseId, 'table', 'project_state')),
		).resolves.toBe(true);
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'no-drift',
				applied: [],
			},
		);
	});

	it('reads the catalogue once for all pre-claim adoption checks and twice more per table', async () => {
		const pool = await getTestPool();
		const names = ['read_once_a', 'read_once_b', 'read_once_c'];
		for (const name of names)
			await pool.query(
				`CREATE TABLE "${schema}"."${name}" ("id" integer PRIMARY KEY, "nickname" varchar)`,
			);
		const original = pg.Client.prototype.query;
		const inventoryReads: { text: string; values: unknown[] }[] = [];
		const query = vi
			.spyOn(pg.Client.prototype, 'query')
			.mockImplementation(function (this: pg.Client, ...args: unknown[]) {
				const text =
					typeof args[0] === 'string'
						? args[0]
						: (args[0] as { text?: string } | undefined)?.text;
				if (text?.includes('partition_lookup_columns') === true)
					inventoryReads.push({
						text,
						values: (args[1] as unknown[] | undefined) ?? [],
					});
				return Reflect.apply(original, this, args);
			} as typeof original);
		try {
			await expect(
				migratePgInternal(
					pool,
					model(names.map((name) => ({ ...table(name), adopt: true }))),
					{ schema },
				),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_table', 'adopt_table'],
			});
		} finally {
			query.mockRestore();
		}
		// One to plan, one before the first claim, then two for each table.
		expect(inventoryReads).toHaveLength(8);

		// Whether an index backs a constraint is decided from one constraint scan.
		const explained = await pool.query(
			`EXPLAIN (ANALYZE, FORMAT JSON) ${inventoryReads[0]!.text}`,
			inventoryReads[0]!.values,
		);
		type PlanNode = {
			readonly 'Relation Name'?: string;
			readonly Alias?: string;
			readonly 'Actual Loops': number;
			readonly Plans?: readonly PlanNode[];
		};
		const constraintScans: number[] = [];
		const visit = (node: PlanNode): void => {
			if (
				node['Relation Name'] === 'pg_constraint' &&
				/^k(_\d+)?$/.test(node.Alias ?? '')
			)
				constraintScans.push(node['Actual Loops']);
			for (const child of node.Plans ?? []) visit(child);
		};
		visit(explained.rows[0]['QUERY PLAN'][0].Plan);
		expect(constraintScans).toEqual([1]);
	});

	it.each([
		[
			'table',
			'late_drift_b',
			(target: string) =>
				`ALTER TABLE "${target}"."late_drift_b" ADD COLUMN "extra" integer`,
		],
		[
			'sequence',
			'late_drift_sequence',
			(target: string) =>
				`ALTER SEQUENCE "${target}"."late_drift_sequence" INCREMENT BY 7`,
		],
	] as const)(
		'adopts nothing when a later %s changes after planning',
		async (_kind, changed, change) => {
			const target = `converge_late_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
			const pool = await getTestPool();
			await createSchema(target);
			const original = pg.Client.prototype.query;
			let executionStarts = 0;
			let query: { mockRestore(): void } | undefined;
			try {
				for (const name of ['late_drift_a', 'late_drift_b'])
					await pool.query(
						`CREATE TABLE "${target}"."${name}" ("id" integer PRIMARY KEY, "nickname" varchar)`,
					);
				await pool.query(`CREATE SEQUENCE "${target}"."late_drift_sequence"`);
				query = vi
					.spyOn(pg.Client.prototype, 'query')
					.mockImplementation(function (this: pg.Client, ...args: unknown[]) {
						// Planning reads the database name once; the second read starts execution.
						if (
							args[0] === 'SELECT current_database() AS database_id' &&
							++executionStarts === 2
						)
							return pool
								.query(change(target))
								.then(() => Reflect.apply(original, this, args));
						return Reflect.apply(original, this, args);
					} as typeof original);
				await expect(
					migratePg(
						pool,
						{
							physical: createPgPhysicalModel({
								mode: 'logical',
								model: model(
									[table('late_drift_a'), table('late_drift_b')],
									[{ name: 'late_drift_sequence' }],
								),
								schema: target,
							}),
						},
						{ initialize: 'adopt-existing' },
					),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					message: expect.stringContaining(changed),
				});
				expect(executionStarts).toBe(2);
				query.mockRestore();
				query = undefined;
				await expect(
					pool.query(
						`SELECT count(*)::int AS count FROM "${target}"."dbsp_ledger_event" WHERE event_kind IN ('adopt-intent', 'adopt')`,
					),
				).resolves.toMatchObject({ rows: [{ count: 0 }] });
			} finally {
				query?.mockRestore();
				await dropSchema(target);
			}
		},
	);

	it('finds the same adoption differences from a shared catalogue read', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE "${schema}"."shared_parent" (
				"id" integer PRIMARY KEY, "nickname" varchar DEFAULT 'none',
				CONSTRAINT "shared_parent_id_check" CHECK ("id" > 0)
			);
			CREATE TABLE "${schema}"."shared_child" (
				"id" integer PRIMARY KEY,
				"parent_id" integer NOT NULL REFERENCES "${schema}"."shared_parent"("id")
			);
			CREATE INDEX "shared_child_parent_partial"
				ON "${schema}"."shared_child" ("parent_id") WHERE "parent_id" > 0;
			CREATE TABLE "${schema}"."shared_drift" ("id" integer PRIMARY KEY)`);
		const tables: readonly TableIR[] = [
			{
				...table('shared_parent'),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{
						name: 'nickname',
						type: 'string',
						nullable: true,
						default: 'none',
					},
				],
				checkConstraints: [
					{ name: 'shared_parent_id_check', expression: '"id" > 0' },
				],
			},
			{
				...table('shared_child', false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'parent_id', type: 'integer', nullable: false },
				],
				foreignKeys: [
					{
						columns: ['parent_id'],
						references: { table: 'shared_parent', columns: ['id'] },
					},
				],
				indexes: [
					{
						name: 'shared_child_parent_partial',
						columns: ['parent_id'],
						where: '"parent_id" > 0',
					},
				],
			},
			table('shared_drift'),
		];
		const client = await pool.connect();
		try {
			const compare = async (
				declared: TableIR,
				catalogRead?: Parameters<
					typeof comparePgDeclaredAdoptionSchema
				>[0]['catalogRead'],
			) =>
				(
					await comparePgDeclaredAdoptionSchema({
						executor: client,
						model: modelForDeclaredAdoption(declared),
						schema,
						dbCasing: 'preserve',
						...(catalogRead === undefined ? {} : { catalogRead }),
					})
				).changes;
			const separate = new Map<string, unknown>();
			for (const declared of tables)
				separate.set(declared.name, await compare(declared));
			expect(separate.get('shared_parent')).toEqual([]);
			expect(separate.get('shared_child')).toEqual([]);
			expect(separate.get('shared_drift')).toMatchObject([
				{
					kind: 'add_column',
					table: 'shared_drift',
					column: 'nickname',
					destructive: false,
				},
			]);
			for (const order of [tables, [...tables].reverse()]) {
				const catalogRead = {};
				// Twice, so a comparison that altered the shared read would show.
				for (const declared of [...order, ...order])
					expect(await compare(declared, catalogRead), declared.name).toEqual(
						separate.get(declared.name),
					);
			}
		} finally {
			client.release();
		}
	});

	it('refuses a dropped and recreated managed declared adoption during planning', async () => {
		const pool = await getTestPool();
		const name = 'legacy_replaced_after_management';
		await pool.query(
			`CREATE TABLE "${schema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL)`,
		);
		await pool.query(
			`CREATE INDEX "${name}_code_index" ON "${schema}"."${name}" ("code")`,
		);
		await expect(
			migratePgInternal(pool, model([legacyTable(name)]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await pool.query(`DROP TABLE "${schema}"."${name}"`);
		await pool.query(
			`CREATE TABLE "${schema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL)`,
		);
		await pool.query(
			`CREATE INDEX "${name}_code_index" ON "${schema}"."${name}" ("code")`,
		);

		for (let attempt = 0; attempt < 2; attempt += 1)
			await expect(
				migratePgInternal(pool, model([legacyTable(name)]), { schema }),
			).rejects.toMatchObject({ refusal: 'adoption-refused' });
	});

	it('refuses an absent declared adoption without recording a ledger terminal', async () => {
		const pool = await getTestPool();
		const name = 'legacy_absent';
		await expect(
			migratePgInternal(pool, model([legacyTable(name)]), { schema }),
		).rejects.toMatchObject({
			refusal: 'adoption-refused',
		});
		await expect(
			pool.query('SELECT to_regclass($1) AS relation', [`${schema}.${name}`]),
		).resolves.toMatchObject({ rows: [{ relation: null }] });
		await expect(
			pool.query(
				`SELECT count(*)::int AS count FROM "${schema}".dbsp_ledger_event WHERE address_kind = 'table' AND address_name = $1`,
				[name],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
	});

	it('refuses a declared adoption with a missing live column before DDL', async () => {
		const pool = await getTestPool();
		const name = 'legacy_missing_column';
		await pool.query(
			`CREATE TABLE "${schema}"."${name}" ("id" integer NOT NULL PRIMARY KEY)`,
		);
		await expect(
			migratePgInternal(pool, model([legacyTable(name)]), { schema }),
		).rejects.toMatchObject({
			refusal: 'adoption-refused',
		});
		await expect(
			pool.query(
				'SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
				[schema, name, 'code'],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
	});

	it('adopts a PostgreSQL-canonicalized bigint default', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const name = 'legacy_default';
		await pool.query(
			`CREATE TABLE "${schema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "count" bigint NOT NULL DEFAULT 0)`,
		);
		const desired: TableIR = {
			name,
			adopt: true,
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{
					name: 'count',
					type: 'bigint',
					nullable: false,
					default: { sql: '0' },
				},
			],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
		};
		await expect(
			migratePgInternal(pool, model([desired]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(managed(address(databaseId, 'table', name))).resolves.toBe(
			true,
		);
	});

	it('adds same-column partial indexes by their carried physical names', async () => {
		const pool = await getTestPool();
		const name = 'same_column_partial_indexes';
		const desired = model([
			{
				...table(name, false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'score', type: 'integer', nullable: false },
				],
				indexes: [
					{
						name: `${name}_positive`,
						columns: ['score'],
						where: 'score > 0',
					},
					{
						name: `${name}_negative`,
						columns: ['score'],
						where: 'score < 0',
					},
				],
			},
		]);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await expect(
			pool.query(
				'SELECT indexname, indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = ANY($3::text[]) ORDER BY indexname',
				[schema, name, [`${name}_negative`, `${name}_positive`]],
			),
		).resolves.toMatchObject({
			rows: [
				{
					indexname: `${name}_negative`,
					indexdef: expect.stringContaining('WHERE (score < 0)'),
				},
				{
					indexname: `${name}_positive`,
					indexdef: expect.stringContaining('WHERE (score > 0)'),
				},
			],
		});
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'no-drift',
				applied: [],
			},
		);
	});

	it('masks a caller-named external index while adopting', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const name = 'legacy_external_index';
		await pool.query(
			`CREATE TABLE "${schema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL)`,
		);
		await pool.query(
			`CREATE INDEX "${name}_extra_index" ON "${schema}"."${name}" ("code")`,
		);
		const desired = { ...legacyTable(name), indexes: [] };
		await expect(
			migratePgInternal(pool, model([desired]), {
				schema,
				externalIndexes: [{ table: name, name: `${name}_extra_index` }],
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(managed(address(databaseId, 'table', name))).resolves.toBe(
			true,
		);
	});

	it('uses the physical snake_case table address for adoption', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		await pool.query(
			`CREATE TABLE "${schema}"."legacy_orders" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL)`,
		);
		await pool.query(
			`CREATE INDEX "legacy_orders_code_index" ON "${schema}"."legacy_orders" ("code")`,
		);
		await expect(
			migratePgInternal(pool, model([legacyTable('legacyOrders')]), {
				schema,
				dbCasing: 'snake_case',
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			managed(address(databaseId, 'table', 'legacy_orders')),
		).resolves.toBe(true);
	});

	it('refuses a snake_case declared adoption mismatch without a ledger row or DDL', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${schema}"."legacy_shipments" ("id" integer NOT NULL PRIMARY KEY)`,
		);
		const desired = { ...legacyTable('legacyShipments'), indexes: [] };
		await expect(
			migratePgInternal(pool, model([desired]), {
				schema,
				dbCasing: 'snake_case',
			}),
		).rejects.toMatchObject({ refusal: 'adoption-refused' });
		await expect(
			pool.query(
				`SELECT count(*)::int AS count FROM "${schema}".dbsp_ledger_event WHERE address_kind = 'table' AND address_name = $1`,
				['legacy_shipments'],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
		await expect(
			pool.query(
				'SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
				[schema, 'legacy_shipments', 'code'],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
	});

	it('creates a declared table and nullable column with a managed table terminal', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const desired = model([table('first_fixture')]);
		await expect(
			pool.query(`SELECT to_regclass($1) AS relation`, [
				`${schema}.first_fixture`,
			]),
		).resolves.toMatchObject({ rows: [{ relation: null }] });

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		const root = address(databaseId, 'table', 'first_fixture');
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
				`${schema}.first_fixture`,
			]),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
		await expect(
			pool.query(
				'SELECT is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
				[schema, 'first_fixture', 'nickname'],
			),
		).resolves.toMatchObject({ rows: [{ is_nullable: 'YES' }] });
		await expect(managed(root)).resolves.toBe(true);
		await expect(
			pool.query(
				`SELECT 1 FROM "${schema}".dbsp_ledger_event WHERE address_kind = 'column' AND address_parent @> jsonb_build_object('kind', 'table', 'name', 'first_fixture')`,
			),
		).resolves.toMatchObject({ rows: [] });
	});

	it('rolls back a fresh table and its colliding index as one converge transaction', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const desired = model([
			{
				name: 'atomic_parent',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'code', type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'atomic_collision', columns: ['code'] }],
			},
		]);
		const parent = address(databaseId, 'table', 'atomic_parent');
		const index = address(databaseId, 'index', 'atomic_collision', parent);
		await pool.query(
			`CREATE VIEW "${schema}"."atomic_collision" AS SELECT 1 AS one`,
		);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).rejects.toMatchObject({
			name: 'PgMigrateRefusalError',
			refusal: 'execution-refused',
			message: expect.stringContaining('already exists'),
		});
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
				`${schema}.atomic_parent`,
			]),
		).resolves.toMatchObject({ rows: [{ relation: null }] });
		await expect(managed(parent)).resolves.toBe(false);
		await expect(
			pool.query(
				`SELECT count(*)::int AS count FROM "${schema}"."dbsp_ledger_reservation" WHERE address_name = $1`,
				['atomic_parent'],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });

		await pool.query(`DROP VIEW "${schema}"."atomic_collision"`);
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'applied',
				applied: ['create_table', 'create_index'],
			},
		);
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
				`${schema}.atomic_parent`,
			]),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
				`${schema}.atomic_collision`,
			]),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
		await expect(managed(parent)).resolves.toBe(true);
		await expect(managed(index)).resolves.toBe(true);
	});

	it.each([1, 2])(
		'requires reconciliation of %i seeded predecessor claims before convergence',
		async (count) => {
			const pool = await getTestPool();
			const databaseId = await database();
			const runIds = Array.from(
				{ length: count },
				(_, ordinal) =>
					`converge-predecessor-${count}-${ordinal}-${randomUUID()}`,
			);
			for (const [ordinal, runId] of runIds.entries()) {
				const claimId = `${runId}:claim`;
				const plannedClaimKey = 'converge-predecessor:0';
				const openAddress = address(
					databaseId,
					'table',
					`predecessor_gate_fixture_${count}_${ordinal}`,
				);
				const plan = {
					observations: [],
					claims: [],
					assumptions: [],
					preconditions: [],
					segments: [],
					steps: [
						{
							address: openAddress,
							plannedClaimKeys: [plannedClaimKey],
						},
					],
					postconditions: [],
				} as unknown as ProvenPlanShape;
				const run: TransitionRunMetadata = {
					runId,
					planDigest: transitionPlanDigest(plan),
					targetContextDigest: 'converge-predecessor-e2e',
					databaseId,
					coreVersion: 'converge-predecessor-e2e',
					startedAt: new Date().toISOString(),
					replayability: 'replayable',
				};
				const operation: PhysicalOperation = {
					ref: 'postgresql:converge-predecessor-e2e',
					operationKind: {
						artifact: { id: semanticArtifactId('dbsp.e2e'), version: '1' },
						name: 'ConvergePredecessorE2e',
					},
					payload: {},
				};
				const reservation: LedgerReservationRow = {
					address: openAddress,
					claimKind: 'intent',
					executionId: runId,
					rootClaimId: claimId,
					homeLedger: { scope: 'schema', schema },
				};

				await createPgTransitionRunPersister(pool).persist(run, plan);
				const journalRun = await openPgTransitionJournalRun(pool, runId);
				await appendIntentJournal(journalRun, {
					runId,
					run,
					stepId: plannedClaimKey,
					operation,
					recordedAt: new Date().toISOString(),
				});
				await appendPgLedgerClaim(
					pool,
					{ scope: 'schema', schema },
					{
						eventId: claimId,
						eventKind: 'intent',
						address: openAddress,
						executionId: runId,
						rootClaimId: claimId,
						plannedClaimKey,
					},
					[reservation],
				);
			}

			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: model([]),
				schema,
			});
			const checkWithLocks = async (ordinal: number): Promise<void> => {
				if (ordinal === runIds.length) {
					const listed = runIds.map((id) => `run ${id}`).join(', ');
					await expect(migratePg(pool, { physical })).rejects.toMatchObject({
						refusal: 'busy',
						busyRunIds: runIds,
						detail: `converge found live ledger reservations; ${listed} ${count === 1 ? 'is' : 'are'} still executing; retry the same migration after ${count === 1 ? 'it finishes' : 'they finish'}`,
					});
					return;
				}
				await expect(
					withPgTransitionRunLock(pool, runIds[ordinal]!, () =>
						checkWithLocks(ordinal + 1),
					),
				).resolves.toMatchObject({ kind: 'acquired' });
			};
			await checkWithLocks(0);
			await expect(migratePg(pool, { physical })).rejects.toMatchObject({
				refusal: 'recovery-required',
				runIds,
			});
			for (const runId of runIds)
				await expect(
					reconcilePgTransitionRun(pool, runId),
				).resolves.toMatchObject({
					kind: 'completed',
					runId,
				});
			await expect(migratePg(pool, { physical })).resolves.toEqual({
				kind: 'no-drift',
				applied: [],
			});
		},
	);

	it('creates a domain column after validating the ledger on the step session', async () => {
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: `-c search_path=${typesSearchPath}`,
		});
		try {
			expect(
				(await dedicatedPool.query<{ search_path: string }>('SHOW search_path'))
					.rows[0]?.search_path,
			).toBe(typesSearchPath);
			const desired = model([
				{
					...table('domain_fixture', false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{
							name: 'value',
							type: 'integer',
							nullable: true,
							originalDbType: domain,
						},
					],
				},
			]);

			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				dedicatedPool.query(
					'SELECT attribute.atttypid = domain_type.oid AS uses_domain FROM pg_catalog.pg_attribute attribute JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid JOIN pg_catalog.pg_namespace relation_namespace ON relation_namespace.oid = relation.relnamespace JOIN pg_catalog.pg_type domain_type ON domain_type.typname = $4 JOIN pg_catalog.pg_namespace domain_namespace ON domain_namespace.oid = domain_type.typnamespace AND domain_namespace.nspname = $5 WHERE relation_namespace.nspname = $1 AND relation.relname = $2 AND attribute.attname = $3 AND NOT attribute.attisdropped',
					[schema, 'domain_fixture', 'value', domain, typesSchema],
				),
			).resolves.toMatchObject({ rows: [{ uses_domain: true }] });
		} finally {
			await dedicatedPool.end();
		}
	});

	it('converges a declared enum column when the target schema is off search_path', async () => {
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: '-c search_path=pg_catalog',
		});
		const name = 'mood_819_items';
		const typeName = 'mood_819_scalar';
		const desired = model(
			[enumColumnTable(name, schema, false, typeName)],
			[],
			[{ name: typeName, values: ['calm', 'busy'] }],
		);
		try {
			await dedicatedPool.query(
				`CREATE TYPE "${schema}"."${typeName}" AS ENUM ('calm', 'busy')`,
			);
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toMatchObject({
				kind: 'applied',
			});
			const databaseId = await database();
			const tableAddress = address(databaseId, 'table', name);
			await expect(managed(tableAddress)).resolves.toBe(true);
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toEqual({
				kind: 'no-drift',
				applied: [],
			});
			const { changes } = await comparePgDatabaseSchema(
				createPgAdapter(dedicatedPool),
				desired,
				{ schema },
			);
			expect(changes.filter((change) => change.table === name)).toEqual([]);
		} finally {
			await dedicatedPool.end();
		}
	});

	it('converges an undeclared enum column when the target schema is off search_path', async () => {
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: '-c search_path=pg_catalog',
		});
		const name = 'undeclared_mood_819_items';
		const typeName = 'mood_819_undeclared';
		const desired = model([enumColumnTable(name, schema, false, typeName)]);
		try {
			await dedicatedPool.query(
				`CREATE TYPE "${schema}"."${typeName}" AS ENUM ('calm', 'busy')`,
			);
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toMatchObject({
				kind: 'applied',
			});
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toEqual({
				kind: 'no-drift',
				applied: [],
			});
			const { changes } = await comparePgDatabaseSchema(
				createPgAdapter(dedicatedPool),
				desired,
				{ schema },
			);
			expect(changes.filter((change) => change.table === name)).toEqual([]);
		} finally {
			await dedicatedPool.end();
		}
	});

	it('converges a declared enum array column when the target schema is off search_path', async () => {
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: '-c search_path=pg_catalog',
		});
		const name = 'mood_819_array_items';
		const desired = model(
			[enumColumnTable(name, schema, false, 'mood_819[]')],
			[],
			[{ name: 'mood_819', values: ['calm', 'busy'] }],
		);
		try {
			await dedicatedPool.query(
				`CREATE TYPE "${schema}"."mood_819" AS ENUM ('calm', 'busy')`,
			);
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			await dedicatedPool.end();
		}
	});

	it('refuses adding a nullable enum column whose type names the target schema', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const name = 'add_mood_819_items';
		const typeName = 'mood_819_nullable';
		const initial = model([
			{
				name,
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			},
		]);
		const desired = model([enumColumnTable(name, schema, true, typeName)]);
		await pool.query(
			`CREATE TYPE "${schema}"."${typeName}" AS ENUM ('calm', 'busy')`,
		);
		await expect(
			migratePgInternal(pool, initial, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
		});
		await expect(
			pool.query(
				'SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
				[schema, name, 'mood'],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
		const tableAddress = address(databaseId, 'table', name);
		const chain = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema },
			address(databaseId, 'column', 'mood', tableAddress),
		);
		expect(chain.events).toEqual([]);
	});

	it('converges a mixed-case enum schema when it is off search_path', async () => {
		const mixedSchema = `Mixed_Case_819_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const name = 'mixed_mood_819_items';
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: '-c search_path=pg_catalog',
		});
		let createdMixedSchema = false;
		const desired = model(
			[enumColumnTable(name, mixedSchema)],
			[],
			[{ name: 'mood_819', values: ['calm', 'busy'] }],
		);
		try {
			await dedicatedPool.query(`CREATE SCHEMA "${mixedSchema}"`);
			createdMixedSchema = true;
			await runPreflight([mixedSchema], { writeAdoptionFile: async () => {} });
			await dedicatedPool.query(
				`CREATE TYPE "${mixedSchema}"."mood_819" AS ENUM ('calm', 'busy')`,
			);
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema: mixedSchema }),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(dedicatedPool, desired, { schema: mixedSchema }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			const { changes } = await comparePgDatabaseSchema(
				createPgAdapter(dedicatedPool),
				desired,
				{ schema: mixedSchema },
			);
			expect(changes.filter((change) => change.table === name)).toEqual([]);
		} finally {
			await dedicatedPool.end();
			if (createdMixedSchema) await dropSchema(mixedSchema);
		}
	});

	it('creates a fresh declaration with indexes, CHECKs, FKs, and a sequence', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const desired = model(
			[
				{
					...table('fresh_users', false),
					columns: [
						{
							name: 'id',
							type: 'integer',
							nullable: false,
							default: {
								sql: `nextval('${schema}.fresh_sequence'::regclass)`,
							},
						},
						{ name: 'external_id', type: 'integer', nullable: false },
						{
							name: 'profile',
							type: 'string',
							nullable: true,
							originalDbType: 'jsonb',
						},
					],
					indexes: [
						{
							name: 'fresh_users_external_id_unique',
							columns: ['external_id'],
							unique: true,
						},
						{
							name: 'fresh_users_profile_gin',
							columns: ['profile'],
							method: 'gin',
						},
					],
					checkConstraints: [
						{ name: 'fresh_users_id_check', expression: 'id > 0' },
					],
				},
				{
					...table('fresh_posts', false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'user_id', type: 'integer', nullable: false },
					],
					foreignKeys: [
						{
							columns: ['user_id'],
							references: { table: 'fresh_users', columns: ['external_id'] },
						},
					],
					indexes: [
						{ name: 'fresh_posts_user_id_index', columns: ['user_id'] },
					],
					checkConstraints: [
						{ name: 'fresh_posts_id_check', expression: 'id > 0' },
					],
				},
			],
			[{ name: 'fresh_sequence' }],
		);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'no-drift',
				applied: [],
			},
		);
		const users = address(databaseId, 'table', 'fresh_users');
		const posts = address(databaseId, 'table', 'fresh_posts');
		await expect(
			managed(
				address(databaseId, 'index', 'fresh_users_external_id_unique', users),
			),
		).resolves.toBe(true);
		await expect(
			managed(address(databaseId, 'constraint', 'fresh_users_id_check', users)),
		).resolves.toBe(true);
		await expect(
			managed(
				address(databaseId, 'constraint', 'fk_fresh_posts_user_id', posts),
			),
		).resolves.toBe(true);
		await expect(
			managed(address(databaseId, 'sequence', 'fresh_sequence')),
		).resolves.toBe(true);
	});

	it('converges a camelCase declared sequence to its snake_case ledger address', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const desired = model([], [{ name: 'orderNumberSeq' }]);

		await expect(
			migratePgInternal(pool, desired, { schema, dbCasing: 'snake_case' }),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			migratePgInternal(pool, desired, { schema, dbCasing: 'snake_case' }),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
				`${schema}.order_number_seq`,
			]),
		).resolves.toMatchObject({
			rows: [{ relation: `${schema}.order_number_seq` }],
		});
		await expect(
			managed(address(databaseId, 'sequence', 'order_number_seq')),
		).resolves.toBe(true);
	});

	it('refuses a legacy raw sequence instead of creating a second snake_case counter', async () => {
		const pool = await getTestPool();
		const desired = model([], [{ name: 'invoiceNumberSeq' }]);
		await pool.query(`CREATE SEQUENCE "${schema}"."invoiceNumberSeq"`);

		await expect(
			migratePg(pool, {
				physical: createPgPhysicalModel({
					mode: 'logical',
					model: desired,
					schema,
					dbCasing: 'snake_case',
				}),
			}),
		).rejects.toThrow(
			`ALTER SEQUENCE "${schema}"."invoiceNumberSeq" RENAME TO "invoice_number_seq"`,
		);
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present', [
				`"${schema}"."invoiceNumberSeq"`,
			]),
		).resolves.toMatchObject({ rows: [{ present: true }] });
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present', [
				`"${schema}"."invoice_number_seq"`,
			]),
		).resolves.toMatchObject({ rows: [{ present: false }] });
	});

	it.each([
		[
			'partial unique index',
			[
				{
					name: 'partial_unique_parent_external_id',
					columns: ['external_id'],
					unique: true,
					where: 'external_id IS NOT NULL',
				},
			],
		],
		['no unique key', []],
	] as const)(
		'refuses a fresh FK to columns with a %s before creating either table',
		async (_reason, parentIndexes) => {
			const pool = await getTestPool();
			const desired = model([
				{
					...table('partial_unique_parent', false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'external_id', type: 'integer', nullable: false },
					],
					indexes: parentIndexes,
				},
				{
					...table('partial_unique_child', false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'parent_external_id', type: 'integer', nullable: false },
					],
					foreignKeys: [
						{
							columns: ['parent_external_id'],
							references: {
								table: 'partial_unique_parent',
								columns: ['external_id'],
							},
						},
					],
					indexes: [
						{
							name: 'partial_unique_child_parent_external_id_index',
							columns: ['parent_external_id'],
						},
					],
				},
			]);

			await expect(
				migratePgInternal(pool, desired, { schema }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: expect.stringContaining('partial_unique_parent(external_id)'),
			});
			for (const tableName of ['partial_unique_parent', 'partial_unique_child'])
				await expect(
					pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
						`${schema}.${tableName}`,
					]),
				).resolves.toMatchObject({ rows: [{ relation: null }] });
		},
	);

	it('ignores undeclared live sequences', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE SEQUENCE "${schema}"."undeclared_sequence"`);

		await expect(
			migratePgInternal(pool, model([]), { schema }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
				`${schema}.undeclared_sequence`,
			]),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
	});

	it('ignores an undeclared live enum while creating a declared table', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		await pool.query(
			`CREATE TYPE "${schema}"."unrelated_mood" AS ENUM ('calm', 'busy')`,
		);

		await expect(
			migratePgInternal(pool, model([table('enum_scope_items', false)]), {
				schema,
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			managed(address(databaseId, 'table', 'enum_scope_items')),
		).resolves.toBe(true);
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
				`${schema}.enum_scope_items`,
			]),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
		await expect(
			pool.query(
				'SELECT enum.enumlabel FROM pg_catalog.pg_enum enum JOIN pg_catalog.pg_type type ON type.oid = enum.enumtypid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = type.typnamespace WHERE namespace.nspname = $1 AND type.typname = $2 ORDER BY enum.enumsortorder',
				[schema, 'unrelated_mood'],
			),
		).resolves.toMatchObject({
			rows: [{ enumlabel: 'calm' }, { enumlabel: 'busy' }],
		});
		await expect(
			migratePgInternal(pool, model([table('enum_scope_items', false)]), {
				schema,
			}),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
	});

	it('refuses declared enum label differences', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TYPE "${schema}"."declared_mood" AS ENUM ('calm', 'busy')`,
		);

		await expect(
			migratePgInternal(
				pool,
				model([], [], [{ name: 'declared_mood', values: ['calm'] }]),
				{ schema },
			),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
			detail:
				'converge refuses Cannot remove \'busy\' from enum "declared_mood": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one',
		});
	});

	it('creates cyclic foreign keys after both fresh tables', async () => {
		const databaseId = await database();
		const pool = await getTestPool();
		const desired = model([
			{
				...table('cycle_left', false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'right_id', type: 'integer', nullable: true },
				],
				foreignKeys: [
					{
						columns: ['right_id'],
						references: { table: 'cycle_right', columns: ['id'] },
					},
				],
				indexes: [{ name: 'cycle_left_right_id_index', columns: ['right_id'] }],
			},
			{
				...table('cycle_right', false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'left_id', type: 'integer', nullable: true },
				],
				foreignKeys: [
					{
						columns: ['left_id'],
						references: { table: 'cycle_left', columns: ['id'] },
					},
				],
				indexes: [{ name: 'cycle_right_left_id_index', columns: ['left_id'] }],
			},
		]);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		for (const [tableName, indexName] of [
			['cycle_left', 'cycle_left_right_id_index'],
			['cycle_right', 'cycle_right_left_id_index'],
		] as const) {
			await expect(
				pool.query(
					'SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname',
					[schema, tableName],
				),
			).resolves.toMatchObject({
				rows: [{ indexname: indexName }, { indexname: `pk_${tableName}` }],
			});
			const parent = address(databaseId, 'table', tableName);
			await expect(
				managed(address(databaseId, 'index', indexName, parent)),
			).resolves.toBe(true);
		}
		for (const [tableName, foreignKeyName] of [
			['cycle_left', 'fk_cycle_left_right_id'],
			['cycle_right', 'fk_cycle_right_left_id'],
		] as const) {
			await expect(
				pool.query(
					'SELECT constraint_item.conname FROM pg_catalog.pg_constraint constraint_item JOIN pg_catalog.pg_class relation ON relation.oid = constraint_item.conrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2 AND constraint_item.contype = $3',
					[schema, tableName, 'f'],
				),
			).resolves.toMatchObject({ rows: [{ conname: foreignKeyName }] });
			const parent = address(databaseId, 'table', tableName);
			await expect(
				managed(address(databaseId, 'constraint', foreignKeyName, parent)),
			).resolves.toBe(true);
		}
	});

	it('validates a managed NOT VALID foreign key it created in the group once declared valid', async () => {
		const pool = await getTestPool();
		const parent = table('not_valid_parent', false);
		const child = (notValid: boolean): TableIR => ({
			...table('not_valid_child', false),
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'parent_id', type: 'integer', nullable: true },
			],
			foreignKeys: [
				{
					columns: ['parent_id'],
					references: { table: 'not_valid_parent', columns: ['id'] },
					...(notValid ? { notValid: true } : {}),
				},
			],
			indexes: [
				{ name: 'not_valid_child_parent_id_index', columns: ['parent_id'] },
			],
		});
		await expect(
			migratePgInternal(pool, model([parent, child(true)]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			pool.query(
				'SELECT convalidated FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = $2',
				[`${schema}.not_valid_child`, 'f'],
			),
		).resolves.toMatchObject({ rows: [{ convalidated: false }] });

		const valid = model([parent, child(false)]);
		const checked = await migratePgInternal(pool, valid, {
			schema,
			mode: 'check',
		});
		expect(checked).toMatchObject({
			kind: 'would-apply',
			steps: [{ kind: 'validate_constraint' }],
		});
		expect(
			(checked as { readonly steps: readonly unknown[] }).steps,
		).toHaveLength(1);
		await expect(migratePgInternal(pool, valid, { schema })).resolves.toEqual({
			kind: 'applied',
			applied: ['validate_constraint'],
		});
		await expect(
			pool.query(
				'SELECT convalidated FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = $2',
				[`${schema}.not_valid_child`, 'f'],
			),
		).resolves.toMatchObject({ rows: [{ convalidated: true }] });
		await expect(
			migratePgInternal(pool, valid, { schema, mode: 'check' }),
		).resolves.toEqual({ kind: 'no-drift' });
	});

	it('refuses NOT ENFORCED foreign keys with one repair each, sorted by table then name', async () => {
		const pool = await getTestPool();
		const parent = table('enforce_parent', false);
		const columns = [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'p1', type: 'integer', nullable: true },
			{ name: 'p2', type: 'integer', nullable: true },
		] satisfies TableIR['columns'];
		const toParent = (column: string) => ({
			columns: [column],
			references: { table: 'enforce_parent', columns: ['id'] },
		});
		const declaredFirst: TableIR = {
			...table('enforce_z', false),
			columns,
			foreignKeys: [toParent('p1')],
			indexes: [{ name: 'enforce_z_p1_index', columns: ['p1'] }],
		};
		const declaredSecond: TableIR = {
			...table('enforce_a', false),
			columns,
			foreignKeys: [toParent('p2'), toParent('p1')],
			indexes: [
				{ name: 'enforce_a_p1_index', columns: ['p1'] },
				{ name: 'enforce_a_p2_index', columns: ['p2'] },
			],
		};
		const desired = [parent, declaredFirst, declaredSecond];
		await expect(
			migratePgInternal(pool, model(desired), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		// Live names chosen so that table order and name order disagree with comparison order.
		for (const [tableName, generated, name] of [
			['enforce_z', 'fk_enforce_z_p1', 'z_only_fk'],
			['enforce_a', 'fk_enforce_a_p2', 'z_fk'],
			['enforce_a', 'fk_enforce_a_p1', 'a_fk'],
		])
			await pool.query(
				`ALTER TABLE "${schema}"."${tableName}" RENAME CONSTRAINT "${generated}" TO "${name}"; ALTER TABLE "${schema}"."${tableName}" ALTER CONSTRAINT "${name}" NOT ENFORCED`,
			);
		const refuses = (tableName: string, name: string) =>
			`converge refuses foreign key ${name} on ${tableName}: it is NOT ENFORCED; remove the rows that break it, then run ALTER TABLE "${schema}"."${tableName}" ALTER CONSTRAINT "${name}" ENFORCED`;

		await expect(
			migratePgInternal(pool, model(desired), { schema }),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
			detail: [
				refuses('enforce_a', 'a_fk'),
				refuses('enforce_a', 'z_fk'),
				refuses('enforce_z', 'z_only_fk'),
			].join('; '),
		});
	});

	it('refuses a mismatched adoption before a NOT ENFORCED foreign key', async () => {
		const pool = await getTestPool();
		const parent = table('enforce_first_parent', false);
		const child: TableIR = {
			...table('enforce_first_child', false),
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'parent_id', type: 'integer', nullable: true },
			],
			foreignKeys: [
				{
					columns: ['parent_id'],
					references: { table: 'enforce_first_parent', columns: ['id'] },
				},
			],
			indexes: [
				{ name: 'enforce_first_child_parent_id_index', columns: ['parent_id'] },
			],
		};
		await expect(
			migratePgInternal(pool, model([parent, child]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await pool.query(
			`ALTER TABLE "${schema}"."enforce_first_child" ALTER CONSTRAINT "fk_enforce_first_child_parent_id" NOT ENFORCED; CREATE TABLE "${schema}"."enforce_adopt_mismatch" ("id" integer NOT NULL PRIMARY KEY)`,
		);
		await expect(
			migratePgInternal(
				pool,
				model([parent, child, legacyTable('enforce_adopt_mismatch')]),
				{ schema },
			),
		).rejects.toMatchObject({ refusal: 'adoption-refused' });
	});

	it('converges a partial FK index alongside a distinct full lookup index', async () => {
		const pool = await getTestPool();
		const target = `${schema}_partial_fk`;
		await createSchema(target);
		try {
			const desired = defineSchema(
				{
					parents: { id: { type: 'integer', primaryKey: true } },
					children: {
						id: { type: 'integer', primaryKey: true },
						nickname: {
							type: 'string',
							dbType: 'varchar(255)',
							nullable: true,
						},
						parent_id: ref('parents', { nullable: false }),
					},
				},
				{
					parents: {
						indexes: [{ name: 'idx_children_parent_id_fk', columns: ['id'] }],
					},
					children: {
						indexes: [
							{ columns: ['parent_id'], where: 'nickname IS NOT NULL' },
						],
					},
				},
			);
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: desired.model,
				schema: target,
			});
			await expect(
				migratePg(pool, { physical }, { initialize: 'pristine' }),
			).resolves.toMatchObject({ kind: 'applied' });
			const orm = createOrm({
				schema: desired,
				adapter: createPgAdapter(pool, { schemaName: target }),
			});
			const lookupIndexes = () =>
				pool.query(
					"SELECT indexname, indexdef, to_regclass(format('%I.%I', schemaname, indexname))::oid AS oid FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = 'children' AND indexname LIKE 'idx_%' ORDER BY indexname",
					[target],
				);
			const before = (await lookupIndexes()).rows;
			await expect(
				migratePg(pool, { physical }, { mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
			await expect(migratePg(pool, { physical })).resolves.toEqual({
				kind: 'no-drift',
				applied: [],
			});
			expect((await lookupIndexes()).rows).toEqual(before);
			await orm.ddl.dropIndex('idx_children_parent_id');
			expect((await lookupIndexes()).rows).toEqual([
				{
					indexname: 'idx_children_parent_id_fk1',
					indexdef: `CREATE INDEX idx_children_parent_id_fk1 ON ${target}.children USING btree (parent_id)`,
					oid: before[1]?.oid,
				},
			]);
			expect(generateDDL(physical)).toEqual([
				`CREATE TABLE "${target}"."parents" (\n  "id" INTEGER NOT NULL,\n  CONSTRAINT "pk_parents" PRIMARY KEY ("id")\n);`,
				`CREATE TABLE "${target}"."children" (\n  "id" INTEGER NOT NULL,\n  "nickname" VARCHAR(255),\n  "parent_id" INTEGER NOT NULL,\n  CONSTRAINT "pk_children" PRIMARY KEY ("id")\n);`,
				`ALTER TABLE "${target}"."children" ADD CONSTRAINT "fk_children_parent_id" FOREIGN KEY ("parent_id") REFERENCES "${target}"."parents" ("id");`,
				`CREATE INDEX "idx_children_parent_id_fk" ON "${target}"."parents" ("id");`,
				`CREATE INDEX "idx_children_parent_id" ON "${target}"."children" ("parent_id") WHERE nickname IS NOT NULL;`,
				`CREATE INDEX "idx_children_parent_id_fk1" ON "${target}"."children" ("parent_id");`,
			]);
			expect(
				before.map(({ indexname, indexdef }) => ({ indexname, indexdef })),
			).toEqual([
				{
					indexname: 'idx_children_parent_id',
					indexdef: `CREATE INDEX idx_children_parent_id ON ${target}.children USING btree (parent_id) WHERE (nickname IS NOT NULL)`,
				},
				{
					indexname: 'idx_children_parent_id_fk1',
					indexdef: `CREATE INDEX idx_children_parent_id_fk1 ON ${target}.children USING btree (parent_id)`,
				},
			]);
		} finally {
			await dropSchema(target);
		}
	});

	it('converges a fresh single-column FK with its carried automatic index and rechecks cleanly', async () => {
		const pool = await getTestPool();
		const desired = model([
			table('fk_auto_index_default_parent', false),
			{
				...table('fk_auto_index_default_child', false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'parent_id', type: 'integer', nullable: false },
				],
				foreignKeys: [
					{
						columns: ['parent_id'],
						references: {
							table: 'fk_auto_index_default_parent',
							columns: ['id'],
						},
					},
				],
			},
		]);
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: desired,
			schema,
		});
		const autoIndexName = physical.model.getTable(
			'fk_auto_index_default_child',
		)!.foreignKeys[0]!.autoIndexName!;
		await expect(migratePg(pool, { physical })).resolves.toMatchObject({
			kind: 'applied',
		});
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
				`${schema}.${autoIndexName}`,
			]),
		).resolves.toMatchObject({
			rows: [{ relation: `${schema}.${autoIndexName}` }],
		});
		await expect(
			migratePg(pool, { physical }, { mode: 'check' }),
		).resolves.toEqual({ kind: 'no-drift' });
	});

	it('refuses a colliding partial FK index and accepts a distinct name', async () => {
		const pool = await getTestPool();
		const target = `${schema}_partial_fk_added`;
		await createSchema(target);
		try {
			const tables = {
				parents: { id: { type: 'integer', primaryKey: true } },
				children: {
					id: { type: 'integer', primaryKey: true },
					nickname: { type: 'string', nullable: true },
					parent_id: ref('parents', { nullable: false }),
				},
			} as const;
			const physical = (desired: ModelIR) =>
				createPgPhysicalModel({
					mode: 'logical',
					model: desired,
					schema: target,
				});
			await migratePg(
				pool,
				{ physical: physical(defineSchema(tables).model) },
				{
					initialize: 'pristine',
				},
			);
			const indexes = async () =>
				(
					await pool.query(
						"SELECT indexname, indexdef, to_regclass(format('%I.%I', schemaname, indexname))::oid AS oid FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = 'children' AND indexname LIKE 'idx_%' ORDER BY indexname",
						[target],
					)
				).rows;
			const before = await indexes();
			expect(before).toEqual([
				{
					indexname: 'idx_children_parent_id',
					indexdef: `CREATE INDEX idx_children_parent_id ON ${target}.children USING btree (parent_id)`,
					oid: expect.any(Number),
				},
			]);
			const withPartialIndex = (name?: string) =>
				physical(
					defineSchema(tables, {
						children: {
							indexes: [
								{
									...(name === undefined ? {} : { name }),
									columns: ['parent_id'],
									where: 'nickname IS NOT NULL',
								},
							],
						},
					}).model,
				);
			const adapter = createPgAdapter(pool, { schemaName: target });
			const collision = await comparePhysicalDatabaseSchema(
				adapter,
				withPartialIndex(),
				{ ignoreUnmanagedExtensions: true },
			);
			const collisionMessage =
				'Cannot add partial index idx_children_parent_id on children: an index of that name already exists; give the new partial index a distinct name';
			expect(() => generateMigrationSQL(collision)).toThrow(collisionMessage);
			expect(() => generateDownSQL(collision)).toThrow(collisionMessage);
			for (const name of [undefined, 'idx_children_parent_id']) {
				await expect(
					migratePg(pool, {
						physical: withPartialIndex(name),
						existingTableIndexes: 'build-in-transaction',
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses create_index idx_children_parent_id on children: a relation of that name already exists; give the new partial index a distinct name',
				});
			}
			expect(await indexes()).toEqual(before);
			const desired = withPartialIndex('idx_children_parent_id_active');
			const distinct = await comparePhysicalDatabaseSchema(adapter, desired, {
				ignoreUnmanagedExtensions: true,
			});
			expect(generateMigrationSQL(distinct)).toEqual([
				`CREATE INDEX "idx_children_parent_id_active" ON "${target}"."children" ("parent_id") WHERE (nickname IS NOT NULL);`,
			]);
			expect(generateDownSQL(distinct)).toEqual([
				`DROP INDEX IF EXISTS "${target}"."idx_children_parent_id_active";`,
			]);
			await expect(
				migratePg(pool, {
					physical: desired,
					existingTableIndexes: 'build-in-transaction',
				}),
			).resolves.toMatchObject({
				kind: 'applied',
			});
			expect(await indexes()).toEqual([
				...before,
				{
					indexname: 'idx_children_parent_id_active',
					indexdef: `CREATE INDEX idx_children_parent_id_active ON ${target}.children USING btree (parent_id) WHERE (nickname IS NOT NULL)`,
					oid: expect.any(Number),
				},
			]);
			await expect(
				migratePg(pool, { physical: desired }, { mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
			const childModel = defineSchema(tables, {
				children: {
					indexes: [
						{
							name: 'idx_children_parent_id_active',
							columns: ['parent_id'],
							where: 'nickname IS NOT NULL',
						},
					],
				},
			}).model;
			const newTableCollision = createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				fkAutoIndex: false,
				model: model([
					...childModel.tables.values(),
					{
						...table('extras', false),
						indexes: [
							{
								name: 'idx_children_parent_id',
								columns: ['id'],
								where: 'id > 0',
							},
						],
					},
				]),
			});
			await expect(
				migratePg(pool, { physical: newTableCollision }, { mode: 'check' }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses create_index idx_children_parent_id on extras: a relation of that name already exists; give the new partial index a distinct name',
			});
			await pool.query(
				`ALTER TABLE "${target}"."parents" RENAME CONSTRAINT "pk_parents" TO "idx_existing_pk"`,
			);
			const next = model([
				...childModel.tables.values(),
				{
					...table('extras', false),
					indexes: [
						{ name: 'idx_existing_pk', columns: ['id'], where: 'id > 0' },
					],
				},
			]);
			const held = await comparePhysicalDatabaseSchema(adapter, physical(next));
			expect(() => generateMigrationSQL(held)).toThrow(
				'give the new partial index a distinct name',
			);
		} finally {
			await dropSchema(target);
		}
	});

	it('creates one index for a nullable foreign key with an authored index on its present keys (#2348)', async () => {
		const pool = await getTestPool();
		const target = `converge_present_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const later = `${target}_later`;
		const automatic = 'idx_employees_department_id';
		const authored = 'idx_employees_department_present';
		const program = (directory: string, indexed: boolean) => ({
			physical: createPgPhysicalModel({
				mode: 'logical' as const,
				schema: directory,
				dbCasing: 'snake_case' as const,
				model: defineSchema(
					{
						departments: { id: { type: 'integer', primaryKey: true } },
						employees: {
							id: { type: 'integer', primaryKey: true },
							departmentId: ref('departments', {
								nullable: true,
								onDelete: 'SET NULL',
							}),
						},
					},
					indexed
						? {
								employees: {
									indexes: [
										{
											name: authored,
											columns: ['departmentId'],
											where: 'department_id IS NOT NULL',
										},
									],
								},
							}
						: {},
				).model,
			}),
			existingTableIndexes: 'build-in-transaction' as const,
		});
		const indexes = async (directory: string) =>
			(
				await pool.query<{ name: string; oid: string }>(
					`SELECT c.relname AS name, c.oid::text AS oid FROM pg_index i
					 JOIN pg_class c ON c.oid = i.indexrelid
					 WHERE i.indrelid = $1::regclass AND NOT i.indisprimary ORDER BY c.relname`,
					[`${directory}.employees`],
				)
			).rows;
		await createSchema(target);
		await createSchema(later);
		try {
			await expect(
				migratePg(pool, program(target, true), { initialize: 'pristine' }),
			).resolves.toMatchObject({ kind: 'applied' });
			expect((await indexes(target)).map(({ name }) => name)).toEqual([
				authored,
			]);

			// A database that already has the automatic index keeps it.
			await migratePg(pool, program(later, false), { initialize: 'pristine' });
			const [prior] = await indexes(later);
			expect(prior?.name).toBe(automatic);
			await expect(
				migratePg(pool, program(later, true)),
			).resolves.toMatchObject({ kind: 'applied', applied: ['create_index'] });
			expect(await indexes(later)).toEqual([
				prior,
				{ name: authored, oid: expect.any(String) },
			]);

			for (const directory of [target, later]) {
				const before = await indexes(directory);
				await expect(
					migratePg(pool, program(directory, true), { mode: 'check' }),
				).resolves.toEqual({ kind: 'no-drift' });
				await expect(
					migratePg(pool, program(directory, true)),
				).resolves.toEqual({ kind: 'no-drift', applied: [] });
				expect(await indexes(directory)).toEqual(before);
			}
		} finally {
			await dropSchema(target);
			await dropSchema(later);
		}
	});

	it('adopts a physical snapshot with catalog primary-key and CHECK names without renaming either', async () => {
		const pool = await getTestPool();
		const adoptionSchema = `converge_physical_names_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		await createSchema(adoptionSchema);
		try {
			await pool.query(
				`CREATE TABLE "${adoptionSchema}"."widgets" (id integer NOT NULL, CONSTRAINT "widgets_catalog_pkey" PRIMARY KEY (id), CONSTRAINT "pk_widgets" CHECK (id > 0))`,
			);
			const physical = createPgPhysicalModel({
				mode: 'physical',
				schema: adoptionSchema,
				model: model([
					{
						name: 'widgets',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						primaryKey: 'id',
						primaryKeyName: 'widgets_catalog_pkey',
						foreignKeys: [],
						indexes: [],
						checkConstraints: [{ name: 'pk_widgets', expression: 'id > 0' }],
						adopt: true,
					},
				]),
			});
			await expect(
				migratePg(pool, { physical }, { initialize: 'adopt-existing' }),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePg(pool, { physical }, { mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		} finally {
			await dropSchema(adoptionSchema);
		}
	});

	it('refuses fresh single-column FKs without declared foreign key indexes when automatic indexes are disabled', async () => {
		const pool = await getTestPool();
		const desired = model([
			table('fk_auto_index_refusal_parent', false),
			{
				...table('fk_auto_index_refusal_child', false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'parent_id', type: 'integer', nullable: false },
				],
				foreignKeys: [
					{
						columns: ['parent_id'],
						references: {
							table: 'fk_auto_index_refusal_parent',
							columns: ['id'],
						},
					},
				],
			},
		]);

		await expect(
			migratePgInternal(pool, desired, { schema, fkAutoIndex: false }),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
			detail: expect.stringContaining(
				'converge refuses fresh foreign keys without a declared foreign key index: fk_auto_index_refusal_child.parent_id; declare a single-column index on each listed column, or a primary key or btree index (without expressions, non-partial or, for a key of a built-in type, WHERE <column> IS NOT NULL) whose first column is that column',
			),
		});
		for (const tableName of [
			'fk_auto_index_refusal_parent',
			'fk_auto_index_refusal_child',
		])
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${schema}.${tableName}`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: null }] });
	});

	it('admits a partial FK index when the only unindexed fresh FK is declared', async () => {
		const pool = await getTestPool();
		const parent = 'fk_admission_parent';
		const partialChild = 'fk_admission_partial_child';
		const unindexedChild = 'fk_admission_unindexed_child';
		const partialIndex = {
			name: `${partialChild}_parent_id_index`,
			columns: ['parent_id'],
			where: 'parent_id IS NOT NULL',
		} satisfies TableIR['indexes'][number];
		const desired = (unindexedIndexes: TableIR['indexes'] = []) =>
			model([
				table(parent, false),
				{
					...table(partialChild, false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'parent_id', type: 'integer', nullable: true },
					],
					foreignKeys: [
						{
							columns: ['parent_id'],
							references: { table: parent, columns: ['id'] },
						},
					],
					indexes: [partialIndex],
				},
				{
					...table(unindexedChild, false),
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'parent_id', type: 'integer', nullable: true },
					],
					foreignKeys: [
						{
							columns: ['parent_id'],
							references: { table: parent, columns: ['id'] },
						},
					],
					indexes: unindexedIndexes,
				},
			]);

		await expect(
			migratePgInternal(pool, desired(), { schema, fkAutoIndex: false }),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
			detail: expect.stringContaining(
				`converge refuses fresh foreign keys without a declared foreign key index: ${unindexedChild}.parent_id; declare a single-column index on each listed column, or a primary key or btree index (without expressions, non-partial or, for a key of a built-in type, WHERE <column> IS NOT NULL) whose first column is that column`,
			),
		});
		await expect(
			migratePgInternal(
				pool,
				desired([
					{ name: `${unindexedChild}_parent_id_index`, columns: ['parent_id'] },
				]),
				{ schema, fkAutoIndex: false },
			),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			migratePgInternal(
				pool,
				desired([
					{ name: `${unindexedChild}_parent_id_index`, columns: ['parent_id'] },
				]),
				{ schema, fkAutoIndex: false },
			),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
		await expect(
			pool.query(
				'SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname',
				[schema, partialChild],
			),
		).resolves.toMatchObject({
			rows: [
				{ indexname: 'fk_admission_partial_child_parent_id_index' },
				{ indexname: 'pk_fk_admission_partial_child' },
			],
		});
	});

	it('converges FKs covered by a primary key and a leading composite index', async () => {
		const pool = await getTestPool();
		const prefix = 'fk_coverage_converge';
		const desired = fkCoverageModel(prefix);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'no-drift',
				applied: [],
			},
		);
		for (const [tableName, indexes] of [
			[`${prefix}_projects`, [`pk_${prefix}_projects`]],
			[`${prefix}_project_state`, [`pk_${prefix}_project_state`]],
			[
				`${prefix}_files`,
				[`${prefix}_files_project_id_path_index`, `pk_${prefix}_files`],
			],
		] as const) {
			await expect(
				pool.query(
					'SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname',
					[schema, tableName],
				),
			).resolves.toMatchObject({
				rows: indexes.map((indexname) => ({ indexname })),
			});
		}
	});

	it('admits a new-table child that targets an existing managed table', async () => {
		const pool = await getTestPool();
		await expect(
			migratePgInternal(pool, model([table('managed_parent', false)]), {
				schema,
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		const desired = model([
			table('managed_parent', false),
			{
				...table('new_child', false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'parent_id', type: 'integer', nullable: false },
				],
				foreignKeys: [
					{
						columns: ['parent_id'],
						references: { table: 'managed_parent', columns: ['id'] },
					},
				],
				indexes: [
					{ name: 'new_child_parent_id_index', columns: ['parent_id'] },
				],
				checkConstraints: [
					{ name: 'new_child_id_check', expression: 'id > 0' },
				],
			},
		]);
		await expect(migratePgInternal(pool, desired, { schema })).resolves.toEqual(
			{
				kind: 'applied',
				applied: [
					'create_table',
					'create_index',
					'add_foreign_key',
					'add_check_constraint',
				],
			},
		);
		await expect(
			pool.query(
				'SELECT convalidated FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = $2',
				[`${schema}.new_child`, 'f'],
			),
		).resolves.toMatchObject({ rows: [{ convalidated: true }] });
	});

	it('refuses a declared unmanaged sequence', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE SEQUENCE "${schema}"."unmanaged_sequence"`);
		await expect(
			migratePgInternal(pool, model([], [{ name: 'unmanaged_sequence' }]), {
				schema,
			}),
		).rejects.toMatchObject({ refusal: 'unmanaged-object' });
	});

	it('adds a nullable column to a managed table with a managed column terminal', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		await expect(
			migratePgInternal(pool, model([table('add_column_fixture', false)]), {
				schema,
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			migratePgInternal(pool, model([table('add_column_fixture')]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			pool.query(
				'SELECT is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
				[schema, 'add_column_fixture', 'nickname'],
			),
		).resolves.toMatchObject({ rows: [{ is_nullable: 'YES' }] });
		const root = address(databaseId, 'table', 'add_column_fixture');
		await expect(
			managed(address(databaseId, 'column', 'nickname', root)),
		).resolves.toBe(true);
	});

	describe('P01 physical automatic foreign-key index plans', () => {
		const parents = table('parents', false);
		const children: TableIR = {
			...table('children', false),
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'parent_id', type: 'integer', nullable: false },
			],
			foreignKeys: [
				{
					columns: ['parent_id'],
					references: { table: 'parents', columns: ['id'] },
				},
			],
		};

		it('A9 ignores a carried name when automatic allocation is disabled (#1286)', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_disabled`;
			await createSchema(target);
			try {
				const enabled = createPgPhysicalModel({
					mode: 'logical',
					model: model([parents, children]),
					schema: target,
				});
				expect(
					enabled.model.getTable('children')?.foreignKeys[0]?.autoIndexName,
				).toBe('idx_children_parent_id');
				const carried = createPgPhysicalModel({
					mode: 'physical',
					schema: target,
					model: model([
						parents,
						{
							...children,
							foreignKeys: children.foreignKeys.map((fk) => ({
								...fk,
								autoIndexName: 'idx_children_parent_id_fk',
							})),
						},
					]),
				});
				expect(generateDDL(carried)).toContain(
					`CREATE INDEX "idx_children_parent_id_fk" ON "${target}"."children" ("parent_id");`,
				);
				const disabled = createPgPhysicalModel({
					mode: 'physical',
					model: enabled.model,
					schema: target,
					fkAutoIndex: false,
				});
				await expect(
					migratePg(pool, { physical: disabled }, { initialize: 'pristine' }),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: expect.stringContaining('children.parent_id'),
				});
				expect(
					(
						await pool.query(
							'SELECT pg_catalog.to_regclass($1)::text AS parent, pg_catalog.to_regclass($2)::text AS child',
							[`${target}.parents`, `${target}.children`],
						)
					).rows,
				).toEqual([{ parent: null, child: null }]);
				await expect(
					migratePg(pool, { physical: enabled }),
				).resolves.toMatchObject({
					kind: 'applied',
				});
				expect(
					(
						await pool.query(
							'SELECT pg_get_indexdef($1::regclass, 1, false) AS key',
							[`${target}.idx_children_parent_id`],
						)
					).rows,
				).toEqual([{ key: 'parent_id' }]);
			} finally {
				await dropSchema(target);
			}
		});

		it('A11 admits an existing FK source with a declared partial and then reports no drift', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_partial_source`;
			await createSchema(target);
			try {
				const indexed = {
					...children,
					indexes: [
						{
							name: 'child_partial',
							columns: ['parent_id'],
							where: 'parent_id > 0',
						},
					],
				};
				const declaration = model([parents, indexed]);
				await migratePgInternal(
					pool,
					model([parents, { ...indexed, foreignKeys: [] }]),
					{
						schema: target,
						initialize: 'pristine',
					},
				);
				await expect(
					migratePgInternal(pool, declaration, { schema: target }),
				).resolves.toMatchObject({
					kind: 'applied',
					applied: expect.arrayContaining(['add_foreign_key']),
				});
				await expect(
					pool.query(
						`SELECT indexrelid::regclass::text AS name
					 FROM pg_index WHERE indrelid = $1::regclass AND NOT indisprimary`,
						[`${target}.children`],
					),
				).resolves.toMatchObject({
					rows: [{ name: `${target}.child_partial` }],
				});
				await expect(
					migratePgInternal(pool, declaration, {
						schema: target,
						mode: 'check',
					}),
				).resolves.toEqual({ kind: 'no-drift' });
			} finally {
				await dropSchema(target);
			}
		});

		it('A11 keeps a missing lookup on a retained table out of startup convergence', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_no_lookup`;
			await createSchema(target);
			try {
				const declaration = model([parents, children]);
				await migratePgInternal(pool, declaration, {
					schema: target,
					initialize: 'pristine',
				});
				await pool.query(`DROP INDEX "${target}".idx_children_parent_id`);
				await expect(
					migratePgInternal(pool, declaration, {
						schema: target,
						mode: 'check',
					}),
				).resolves.toEqual({ kind: 'no-drift' });
				for (const settings of [
					{},
					{ existingTableIndexes: 'build-in-transaction' } as const,
				]) {
					await expect(
						migratePgInternal(pool, declaration, {
							schema: target,
							...settings,
						}),
					).resolves.toEqual({ kind: 'no-drift', applied: [] });
				}
				await expect(
					pool.query('SELECT to_regclass($1)::oid::text AS lookup', [
						`${target}.idx_children_parent_id`,
					]),
				).resolves.toMatchObject({ rows: [{ lookup: null }] });
			} finally {
				await dropSchema(target);
			}
		});

		it('A10 adopts a lookup matching its actual key, even when its name suggests a different FK', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_adopt_lookup`;
			await createSchema(target);
			try {
				const declared = model([
					parents,
					{
						...children,
						columns: [
							...children.columns,
							{ name: 'alternate_id', type: 'integer', nullable: false },
						],
						foreignKeys: [
							...children.foreignKeys,
							{
								columns: ['alternate_id'],
								references: { table: 'parents', columns: ['id'] },
							},
						],
					},
				]);
				const physical = createPgPhysicalModel({
					mode: 'logical',
					model: declared,
					schema: target,
					fkAutoIndex: false,
				});
				for (const statement of generateDDL(physical))
					await pool.query(statement);
				await pool.query(
					`CREATE INDEX idx_children_parent_id ON "${target}".children (alternate_id)`,
				);
				const read = () =>
					pool.query('SELECT to_regclass($1)::oid::text AS oid', [
						`${target}.idx_children_parent_id`,
					]);
				const oid = (await read()).rows[0]!.oid;
				await expect(
					migratePgInternal(pool, declared, {
						schema: target,
						initialize: 'adopt-existing',
						fkAutoIndex: false,
					}),
				).resolves.toMatchObject({ kind: 'applied' });
				await expect(read()).resolves.toMatchObject({ rows: [{ oid }] });
				await expect(
					pool.query(
						`SELECT count(*)::int AS count FROM "${target}".dbsp_ledger_event WHERE address_kind = 'index'`,
					),
				).resolves.toMatchObject({ rows: [{ count: 0 }] });
				for (const fkAutoIndex of [true, false]) {
					await expect(
						migratePgInternal(pool, declared, { schema: target, fkAutoIndex }),
					).resolves.toEqual({ kind: 'no-drift', applied: [] });
				}
			} finally {
				await dropSchema(target);
			}
		});

		it('V2 allocates around a relation outside the declaration-scoped view', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_outside_names`;
			await createSchema(target);
			try {
				const declaration = model([parents, children]);
				await migratePgInternal(pool, model([parents]), {
					schema: target,
					initialize: 'pristine',
				});
				await pool.query(
					`CREATE VIEW "${target}".idx_children_parent_id AS SELECT 1`,
				);
				const prior = await pool.query(
					'SELECT to_regclass($1)::oid::text AS oid',
					[`${target}.idx_children_parent_id`],
				);
				await expect(
					migratePgInternal(pool, declaration, { schema: target }),
				).resolves.toMatchObject({ kind: 'applied' });
				await expect(
					pool.query(
						`SELECT to_regclass($1)::oid::text AS oid, to_regclass($2)::oid::text AS automatic`,
						[
							`${target}.idx_children_parent_id`,
							`${target}.idx_children_parent_id_fk`,
						],
					),
				).resolves.toMatchObject({
					rows: [{ oid: prior.rows[0]!.oid, automatic: expect.any(String) }],
				});
			} finally {
				await dropSchema(target);
			}
		});

		it('A12 retires the authored partial and preserves the suffix OID without adopting it', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_retire`;
			await createSchema(target);
			try {
				const authored = {
					...children,
					indexes: [
						{
							name: 'idx_children_parent_id',
							columns: ['parent_id'],
							where: 'parent_id > 0',
						},
					],
				};
				const read = async () =>
					(
						await pool.query(
							'SELECT to_regclass($1)::oid::text AS partial, to_regclass($2)::oid::text AS automatic',
							[
								`${target}.idx_children_parent_id`,
								`${target}.idx_children_parent_id_fk`,
							],
						)
					).rows[0]!;
				const indexEvents = async () =>
					(
						await pool.query(
							`SELECT DISTINCT address_name AS name, event_kind AS kind
					 FROM "${target}".dbsp_ledger_event WHERE address_kind = 'index'
					 ORDER BY name, kind`,
						)
					).rows;
				await expect(
					migratePgInternal(pool, model([parents, authored]), {
						schema: target,
						initialize: 'pristine',
					}),
				).resolves.toMatchObject({ kind: 'applied' });
				const before = await read();
				expect(before).toEqual({
					partial: expect.any(String),
					automatic: expect.any(String),
				});
				expect(await indexEvents()).toEqual([
					{ name: 'idx_children_parent_id', kind: 'intent' },
					{ name: 'idx_children_parent_id', kind: 'observed' },
				]);
				await expect(
					migratePgInternal(pool, model([parents, children]), {
						schema: target,
					}),
				).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
				expect(await read()).toEqual({
					partial: null,
					automatic: before.automatic,
				});
				expect(await indexEvents()).toEqual([
					{ name: 'idx_children_parent_id', kind: 'absent' },
					{ name: 'idx_children_parent_id', kind: 'intent' },
					{ name: 'idx_children_parent_id', kind: 'observed' },
					{ name: 'idx_children_parent_id', kind: 'retire-intent' },
				]);
				await expect(
					migratePgInternal(pool, model([parents, children]), {
						schema: target,
						mode: 'check',
					}),
				).resolves.toEqual({ kind: 'no-drift' });
			} finally {
				await dropSchema(target);
			}
		});

		it('A13 compares an automatic index exactly like its authored counterpart (#1427)', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_plan`;
			await createSchema(target);
			try {
				const initial = createPgPhysicalModel({
					mode: 'logical',
					model: model([parents, children]),
					schema: target,
				});
				for (const statement of generateDDL(initial))
					await pool.query(statement);
				await pool.query(
					`ALTER INDEX "${target}".idx_children_parent_id RENAME TO idx_children_parent_id_fk`,
				);
				await pool.query(
					`ALTER TABLE "${target}".parents ADD COLUMN code integer`,
				);
				const withoutCompatibilityCarriers = (snapshot: ModelIR) =>
					model(
						[...snapshot.tables.values()].map((item) => ({
							...item,
							primaryKeyName: `pk_${item.name}`,
							foreignKeys: item.foreignKeys.map((fk) => ({
								...fk,
								name: 'fk_children_parent_id',
							})),
						})),
					);
				const existing = withoutCompatibilityCarriers(
					await createPgAdapter(pool).introspect({ schema: target }),
				);
				const desired = (authored: boolean) =>
					createPgPhysicalModel({
						mode: 'physical',
						schema: target,
						model: model(
							[...existing.tables.values()].map((item) =>
								item.name === 'children' && !authored
									? { ...item, indexes: [] }
									: item,
							),
						),
					});
				const read = async (
					client: Parameters<Parameters<typeof planPgTransitionRun>[1]>[0],
				) =>
					withoutCompatibilityCarriers(
						await createPgAdapter(client as unknown as pg.PoolClient, {
							borrowedClient: true,
						}).introspect({ schema: target }),
					);
				expect(
					(
						await planPgTransitionRun(desired(true), read, pool, {
							persist: false,
						})
					).kind,
				).toBe('no-drift');
				expect(
					(
						await planPgTransitionRun(desired(false), read, pool, {
							persist: false,
						})
					).kind,
				).toBe('no-drift');
				const automatic = desired(false);
				const withoutFlags = async (client: Parameters<typeof read>[0]) => {
					const current = await read(client);
					return model(
						[...current.tables.values()].map((item) => ({
							...item,
							indexes: item.indexes.map(
								({ valid: _valid, ready: _ready, ...index }) => index,
							),
						})),
					);
				};
				expect(
					(
						await planPgTransitionRun(automatic, withoutFlags, pool, {
							persist: false,
						})
					).kind,
				).toBe('no-drift');
				expect(
					automatic.model.getTable('children')?.foreignKeys[0]?.autoIndexName,
				).toBe('idx_children_parent_id');
				const withUnique = createPgPhysicalModel({
					mode: 'physical',
					schema: target,
					model: model(
						[...automatic.model.tables.values()].map((item) =>
							item.name === 'parents'
								? {
										...item,
										indexes: [
											{
												name: 'parents_code_idx',
												unique: true,
												columns: ['code'],
											},
										],
									}
								: item,
						),
					),
				});
				const proven = await planPgTransitionRun(withUnique, read, pool, {
					persist: false,
				});
				expect(proven.kind).toBe('proven');
				if (proven.kind !== 'proven')
					throw new Error(
						'Expected the independent unique-index transition to prove',
					);
				expect(
					proven.plan.declarations?.declarations
						.filter(
							({ address }) =>
								address.kind === 'index' && address.parent?.name === 'children',
						)
						.map(({ address }) => address.name),
				).toEqual(['idx_children_parent_id_fk']);
				expect(proven.plan.declarations?.declarations).toContainEqual(
					expect.objectContaining({
						address: expect.objectContaining({
							kind: 'constraint',
							name: 'fk_children_parent_id',
						}),
						fragment: expect.objectContaining({
							autoIndexName: 'idx_children_parent_id_fk',
						}),
					}),
				);
				await pool.query(`
					CREATE INDEX children_covering ON "${target}".children (parent_id, id);
					DROP INDEX "${target}".idx_children_parent_id_fk;
					CREATE INDEX idx_children_parent_id_fk ON "${target}".children (parent_id DESC);
				`);
				const after = withoutCompatibilityCarriers(
					await createPgAdapter(pool).introspect({ schema: target }),
				);
				const covered = createPgPhysicalModel({
					mode: 'physical',
					schema: target,
					model: model(
						[...after.tables.values()].map((item) => ({
							...item,
							indexes: item.indexes.filter(
								(index) => index.name !== 'idx_children_parent_id_fk',
							),
						})),
					),
				});
				expect(covered.automaticIndexes).toEqual([]);
				const mismatch = await planPgTransitionRun(covered, read, pool, {
					persist: false,
				});
				expect(mismatch.kind).not.toBe('no-drift');
			} finally {
				await dropSchema(target);
			}
		});

		it('A14 projects one address across two accepted foreign keys on the same column', async () => {
			const pool = await getTestPool();
			const target = `${schema}_p01_shared_lookup`;
			await createSchema(target);
			try {
				const shared = [
					{ ...children.foreignKeys[0]!, name: 'fk_parent_a' },
					{
						columns: ['parent_id'],
						name: 'fk_parent_b',
						references: { table: 'parents_b', columns: ['id'] },
					},
				];
				const snapshot = (foreignKeys: TableIR['foreignKeys']) =>
					createPgPhysicalModel({
						mode: 'physical',
						schema: target,
						model: model([
							{ ...parents, primaryKeyName: 'pk_parents' },
							{ ...parents, name: 'parents_b', primaryKeyName: 'pk_parents_b' },
							{ ...children, primaryKeyName: 'pk_children', foreignKeys },
						]),
					});
				const initial = snapshot(shared);
				const carried = initial.model.getTable('children')!.foreignKeys;
				expect(carried.map((fk) => fk.autoIndexName)).toEqual([
					'idx_children_parent_id',
					undefined,
				]);
				expect(
					snapshot(carried).automaticIndexes.map(({ index }) => index.name),
				).toEqual(['idx_children_parent_id']);
				const afterFirst = snapshot(carried.slice(1));
				expect(
					afterFirst.model
						.getTable('children')!
						.foreignKeys.map((fk) => fk.autoIndexName),
				).toEqual(['idx_children_parent_id']);
				await migratePg(
					pool,
					{ physical: initial },
					{ mode: 'apply', initialize: 'pristine' },
				);
				await expect(
					pool.query(
						`SELECT i.relname AS lookup FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
					 WHERE x.indrelid = $1::regclass AND NOT x.indisprimary`,
						[`${target}.children`],
					),
				).resolves.toMatchObject({
					rows: [{ lookup: 'idx_children_parent_id' }],
				});
				await pool.query(`
					ALTER INDEX "${target}".idx_children_parent_id RENAME TO idx_children_parent_id_fk;
					CREATE INDEX idx_children_parent_id ON "${target}".children (parent_id);
				`);
				const retained = await pool.query(
					'SELECT to_regclass($1)::oid::text AS oid',
					[`${target}.idx_children_parent_id_fk`],
				);
				const withOldCarrier = snapshot(
					shared.map((fk, ordinal) => ({
						...fk,
						autoIndexName:
							ordinal === 0
								? 'idx_children_parent_id_fk'
								: 'idx_children_parent_id_fk1',
					})),
				);
				for (const snapshot of [withOldCarrier, { ...withOldCarrier }]) {
					await expect(
						migratePg(pool, { physical: snapshot }, { mode: 'check' }),
					).rejects.toMatchObject({
						refusal: 'unmanaged-object',
						changes: [
							{
								kind: 'drop_index',
								table: 'children',
								index: 'idx_children_parent_id',
							},
						],
						detail:
							'converge refuses drop_index idx_children_parent_id on children: dbsp does not manage it',
					});
				}
				const {
					mode,
					schema: rebuiltSchema,
					fkAutoIndex,
					automaticIndexes,
					model: rebuiltModel,
					inventory,
					claims,
					computedNameCollisions,
				} = withOldCarrier;
				await expect(
					migratePg(
						pool,
						{
							physical: {
								mode,
								schema: rebuiltSchema,
								fkAutoIndex,
								automaticIndexes,
								model: rebuiltModel,
								inventory,
								claims,
								computedNameCollisions,
							},
						},
						{ mode: 'check' },
					),
				).rejects.toMatchObject({
					refusal: 'invalid-options',
					detail:
						'migration program.physical must preserve the snapshot from createPgPhysicalModel in this adapter instance',
				});
				await expect(
					migratePg(
						pool,
						{ physical: { ...withOldCarrier, computedNameCollisions: [] } },
						{ mode: 'check' },
					),
				).rejects.toMatchObject({ refusal: 'invalid-options' });
				const compared = await comparePhysicalDatabaseSchema(
					createPgAdapter(pool),
					withOldCarrier,
					{ ignoreUnmanagedExtensions: true },
				);
				const sql = generateMigrationSQL(compared);
				expect(
					sql.map((statement) =>
						statement.replace(/^-- Before dropping [^\n]*\n/u, ''),
					),
				).toEqual([
					`DROP INDEX IF EXISTS "${target}"."idx_children_parent_id";`,
				]);
				await pool.query(sql[0]!);
				await expect(
					pool.query('SELECT to_regclass($1)::oid::text AS oid', [
						`${target}.idx_children_parent_id_fk`,
					]),
				).resolves.toMatchObject({ rows: [{ oid: retained.rows[0]!.oid }] });
			} finally {
				await dropSchema(target);
			}
		});

		it.each([false, true])(
			'A12 a historically authored full lookup still reaches index removal admission (recreated: %s)',
			async (recreated) => {
				const pool = await getTestPool();
				const target = `${schema}_p01_authored`;
				await createSchema(target);
				try {
					const authored = {
						...children,
						indexes: [
							{ name: 'idx_children_parent_id', columns: ['parent_id'] },
						],
					};
					const name = `${target}.idx_children_parent_id`;
					await expect(
						migratePgInternal(pool, model([parents, authored]), {
							schema: target,
							initialize: 'pristine',
						}),
					).resolves.toMatchObject({ kind: 'applied' });
					const read = () =>
						pool.query('SELECT to_regclass($1)::oid::text AS oid', [name]);
					const initial = (await read()).rows[0]!.oid;
					await expect(read()).resolves.toMatchObject({
						rows: [{ oid: expect.any(String) }],
					});
					if (recreated) {
						await pool.query(
							`REINDEX INDEX CONCURRENTLY "${target}".idx_children_parent_id`,
						);
						const newOid = (await read()).rows[0]!.oid;
						expect(newOid).not.toBe(initial);
						await expect(
							migratePgInternal(pool, model([parents, children]), {
								schema: target,
							}),
						).rejects.toMatchObject({
							refusal: 'unmanaged-object',
							detail: expect.stringContaining('stale'),
						});
						await expect(read()).resolves.toMatchObject({
							rows: [{ oid: newOid }],
						});
						return;
					}
					await expect(
						migratePgInternal(pool, model([parents, children]), {
							schema: target,
						}),
					).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
					await expect(read()).resolves.toMatchObject({
						rows: [{ oid: null }],
					});
				} finally {
					await dropSchema(target);
				}
			},
		);
	});

	it('plans no schema drift when introspection adds transport provenance', async () => {
		const pool = await getTestPool();
		const source = `${schema}_catalogue_plan`;
		await createSchema(source);
		try {
			await pool.query(`CREATE TABLE "${source}".t (note text)`);
			const fresh = await createPgAdapter(pool).introspect({ schema: source });
			const previous = model(
				[...fresh.tables.values()].map((table) => ({
					...table,
					columns: table.columns.map(
						({ originalPgCatalogTypeName, ...column }) => column,
					),
				})),
			);
			expect(fresh.getTable('t')?.columns[0]?.originalPgCatalogTypeName).toBe(
				'text',
			);
			const physical = createPgPhysicalModel({
				mode: 'physical',
				model: previous,
				schema: source,
			});
			const result = await planPgTransitionRun(
				physical,
				(client, target) =>
					createPgAdapter(client as unknown as pg.PoolClient, {
						borrowedClient: true,
					}).introspect(target === undefined ? {} : { schema: target }),
				pool,
				{ persist: false },
			);
			expect(result.kind).toBe('no-drift');
			expect(result.compare.kind).toBe('no-drift');
		} finally {
			await dropSchema(source);
		}
	});

	it('plans from the UNIQUE constraints of a snapshot and of a partitioned parent', async () => {
		const pool = await getTestPool();
		const source = `${schema}_unique_plan`;
		await createSchema(source);
		try {
			await pool.query(
				`CREATE TABLE "${source}".t (area integer, code integer, CONSTRAINT t_pair UNIQUE (area, code)) PARTITION BY LIST (area);
				 CREATE TABLE "${source}".t_1 PARTITION OF "${source}".t FOR VALUES IN (1)`,
			);
			const fresh = await createPgAdapter(pool).introspect({ schema: source });
			const copy = (
				await pool.query<{ conname: string }>(
					`SELECT conname FROM pg_constraint WHERE conrelid = '"${source}".t_1'::regclass`,
				)
			).rows[0]!.conname;
			const declaring = (names: Record<string, string>) =>
				model(
					[...fresh.tables.values()].map((item) => ({
						...item,
						...(names[item.name] === undefined
							? {}
							: {
									uniqueConstraints: [
										{ name: names[item.name]!, columns: ['area', 'code'] },
									],
								}),
					})),
				);
			const plan = async (target: ModelIR) =>
				(
					await planPgTransitionRun(
						createPgPhysicalModel({
							mode: 'physical',
							model: target,
							schema: source,
						}),
						(client, name) =>
							createPgAdapter(client as unknown as pg.PoolClient, {
								borrowedClient: true,
							}).introspect(name === undefined ? {} : { schema: name }),
						pool,
						{ persist: false },
					)
				).compare.kind;
			const recorded = Object.getOwnPropertySymbols(fresh).find(
				({ description }) => description === 'PostgreSQL observed constraints',
			)!;
			const snapshot = Object.assign(declaring({}), {
				[recorded]: (fresh as unknown as Record<symbol, unknown>)[recorded],
			});
			expect({
				snapshot: await plan(snapshot),
				parent: await plan(declaring({ t: 't_pair' })),
				both: await plan(declaring({ t: 't_pair', t_1: copy })),
				neither: await plan(declaring({})),
			}).toEqual({
				snapshot: 'no-drift',
				parent: 'no-drift',
				both: 'no-drift',
				neither: 'unsupported',
			});
			await pool.query(`ALTER TABLE "${source}".t DROP CONSTRAINT t_pair`);
			expect(await plan(snapshot)).toBe('unsupported');
		} finally {
			await dropSchema(source);
		}
	});

	it('converges a nullable native column from an introspected model', async () => {
		const pool = await getTestPool();
		const source = `${schema}_catalogue_add`;
		const target = `${schema}_catalogue_target`;
		await createSchema(source);
		await createSchema(target);
		try {
			await pool.query(
				`CREATE TABLE "${source}".t (id integer PRIMARY KEY, note text)`,
			);
			const initial = createPgPhysicalModel({
				mode: 'logical',
				model: model([table('t', false)]),
				schema: target,
			});
			await expect(
				migratePg(pool, { physical: initial }, { initialize: 'pristine' }),
			).resolves.toMatchObject({ kind: 'applied' });
			const observed = await createPgAdapter(pool).introspect({
				schema: source,
			});
			expect(
				observed.getTable('t')?.columns.find((column) => column.name === 'note')
					?.originalPgCatalogTypeName,
			).toBe('text');
			const desired = createPgPhysicalModel({
				mode: 'logical',
				model: observed,
				schema: target,
			});
			await expect(
				migratePg(pool, { physical: desired }),
			).resolves.toMatchObject({
				kind: 'applied',
			});
			const result = await pool.query(
				'SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
				[target, 't', 'note'],
			);
			expect(result.rows).toStrictEqual([
				{ data_type: 'text', is_nullable: 'YES' },
			]);
		} finally {
			await dropSchema(target);
			await dropSchema(source);
		}
	});

	it('leaves a caller-named external index in place and otherwise still refuses it', async () => {
		const pool = await getTestPool();
		const name = 'external_index_no_drift_fixture';
		const index = 'idx_external_index_no_drift';
		const desired = model([table(name, false)]);
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await pool.query(
			`CREATE INDEX "${index}" ON "${schema}"."${name}" ("id") WHERE "id" > 0`,
		);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
		});
		const externalOptions = {
			schema,
			externalIndexes: [{ table: name, name: index }],
		};
		await expect(
			migratePgInternal(pool, desired, externalOptions),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
		await expect(
			pool.query(
				'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3) AS exists',
				[schema, name, index],
			),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
	});

	it('refuses undeclared quoted and expression indexes unless each is external', async () => {
		const pool = await getTestPool();
		const name = 'undeclared_index_refusal_fixture';
		const manualIndex = 'idx-embeddings-manual';
		const expressionIndex = 'idx-embeddings-expression-manual';
		const desired = model([
			{
				...table(name, false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'name', type: 'string', nullable: false },
				],
			},
		]);
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		await pool.query(
			`CREATE INDEX "${manualIndex}" ON "${schema}"."${name}" ("name")`,
		);

		await expect(
			migratePgInternal(pool, desired, { schema, mode: 'check' }),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
			changes: [
				expect.objectContaining({
					kind: 'drop_index',
					index: manualIndex,
				}),
			],
		});
		const manualExternal = {
			schema,
			mode: 'check' as const,
			externalIndexes: [{ table: name, name: manualIndex }],
		};
		await expect(
			migratePgInternal(pool, desired, manualExternal),
		).resolves.toMatchObject({ kind: 'no-drift' });

		await pool.query(
			`CREATE INDEX "${expressionIndex}" ON "${schema}"."${name}" ((lower("name")))`,
		);
		const { changes } = await comparePgDatabaseSchema(
			createPgAdapter(pool),
			desired,
			{ schema },
		);
		expect(changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: 'drop_index',
					table: name,
					destructive: true,
					meta: expect.objectContaining({
						index: expect.objectContaining({ name: expressionIndex }),
					}),
				}),
			]),
		);
		await expect(
			migratePgInternal(pool, desired, manualExternal),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
			changes: [
				expect.objectContaining({
					kind: 'drop_index',
					index: expressionIndex,
				}),
			],
		});
		await expect(
			migratePgInternal(pool, desired, {
				...manualExternal,
				externalIndexes: [
					{ table: name, name: manualIndex },
					{ table: name, name: expressionIndex },
				],
			}),
		).resolves.toMatchObject({ kind: 'no-drift' });
	});

	it('names the table and the CHECK that PostgreSQL refuses in the logged warning (#1832)', async () => {
		const pool = await getTestPool();
		const table: TableIR = {
			name: 'refused_check_fixture',
			columns: [{ name: 'id', type: 'integer', nullable: false }],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
		};
		await expect(
			migratePgInternal(pool, model([table]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });

		const warning = vi.fn();
		setLogger({ warn: warning });
		try {
			await expect(
				migratePgInternal(
					pool,
					model([
						{
							...table,
							checkConstraints: [
								{
									name: 'refused_check_fixture_id_check',
									expression: 'missing_function(id)',
								},
							],
						},
					]),
					{ schema, mode: 'check' },
				),
			).rejects.toThrow('converge refuses change add_check_constraint');
		} finally {
			resetLogger();
		}
		expect(warning.mock.calls).toEqual([
			[
				'Warning: Could not canonicalize CHECK constraint "refused_check_fixture_id_check" on table "refused_check_fixture" with PostgreSQL; falling back to best-effort raw string comparison. Reason: function missing_function(integer) does not exist',
			],
		]);
	});

	it('does not warn for serial defaults or pristine defaulted tables', async () => {
		const pool = await getTestPool();
		const serialName = 'serial_default_no_warning_fixture';
		const pristineSchema = `converge_pristine_default_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const serialTable: TableIR = {
			name: serialName,
			columns: [
				{
					name: 'id',
					type: 'integer',
					nullable: false,
					autoIncrement: true,
				},
			],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
		};
		await expect(
			migratePgInternal(pool, model([serialTable]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });

		const warning = vi.fn();
		setLogger({ warn: warning });
		try {
			await expect(
				migratePgInternal(pool, model([serialTable]), {
					schema,
					mode: 'check',
				}),
			).resolves.toMatchObject({ kind: 'no-drift' });
			expect(warning).not.toHaveBeenCalled();

			const defaultedTable: TableIR = {
				name: 'pristine_default_no_warning_fixture',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{
						name: 'state',
						type: 'string',
						nullable: false,
						default: 'pending',
					},
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			await createSchema(pristineSchema);
			try {
				await expect(
					migratePgInternal(pool, model([defaultedTable]), {
						schema: pristineSchema,
						initialize: 'pristine',
					}),
				).resolves.toMatchObject({ kind: 'applied' });
				expect(warning).not.toHaveBeenCalled();
			} finally {
				await dropSchema(pristineSchema);
			}
		} finally {
			resetLogger();
		}
	});

	it('applies a declared nullable column without dropping a caller-named external index', async () => {
		const pool = await getTestPool();
		const name = 'external_index_add_column_fixture';
		const index = 'idx_external_index_add_column';
		await expect(
			migratePgInternal(pool, model([table(name, false)]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await pool.query(
			`CREATE INDEX "${index}" ON "${schema}"."${name}" ("id") WHERE "id" > 0`,
		);
		const externalOptions = {
			schema,
			externalIndexes: [{ table: name, name: index }],
		};

		await expect(
			migratePgInternal(pool, model([table(name)]), externalOptions),
		).resolves.toEqual({ kind: 'applied', applied: ['add_column'] });
		await expect(
			pool.query(
				'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3) AS exists',
				[schema, name, index],
			),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
	});

	it('refuses when an undeclared index remains after masking only the caller-named one', async () => {
		const pool = await getTestPool();
		const name = 'external_index_remaining_fixture';
		const external = 'idx_external_index_named';
		const remaining = 'idx_external_index_remaining';
		const desired = model([table(name, false)]);
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		for (const index of [external, remaining]) {
			await pool.query(
				`CREATE INDEX "${index}" ON "${schema}"."${name}" ("id") WHERE "id" > 0`,
			);
		}
		const externalOptions = {
			schema,
			externalIndexes: [{ table: name, name: external }],
		};

		await expect(
			migratePgInternal(pool, desired, externalOptions),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
			changes: [expect.objectContaining({ kind: 'drop_index' })],
		});
		for (const index of [external, remaining]) {
			await expect(
				pool.query(
					'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3) AS exists',
					[schema, name, index],
				),
			).resolves.toMatchObject({ rows: [{ exists: true }] });
		}
	});

	it('refuses a defaulted constrained-domain column on a populated managed table', async () => {
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: `-c search_path=${typesSearchPath}`,
		});
		const name = 'defaulted_domain_fixture';
		try {
			await expect(
				migratePgInternal(dedicatedPool, model([table(name, false)]), {
					schema,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await dedicatedPool.query(
				`INSERT INTO "${schema}"."${name}" ("id") VALUES (1)`,
			);

			await expect(
				migratePgInternal(
					dedicatedPool,
					model([
						{
							...table(name, false),
							columns: [
								{ name: 'id', type: 'integer', nullable: false },
								{
									name: 'value',
									type: 'integer',
									nullable: false,
									originalDbType: domain,
									default: 1,
								},
							],
						},
					]),
					{ schema },
				),
			).rejects.toMatchObject({ refusal: 'unsupported-change' });
			await expect(
				dedicatedPool.query(
					'SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3) AS exists',
					[schema, name, 'value'],
				),
			).resolves.toMatchObject({ rows: [{ exists: false }] });
		} finally {
			await dedicatedPool.end();
		}
	});

	it('adds consumer-style NOT NULL literal-default columns to a populated managed table without a rewrite', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const name = 'literal_default_columns_fixture';
		const columns = [
			{ name: 'is_primary', type: 'boolean', nullable: false, default: false },
			{
				name: 'coverage_epoch',
				type: 'bigint',
				nullable: false,
				js: 'bigint',
				originalDbType: 'BIGINT',
				default: '0',
			},
			{
				name: 'file_state_version',
				type: 'bigint',
				nullable: false,
				js: 'bigint',
				originalDbType: 'BIGINT',
				default: '0',
			},
			{ name: 'is_test', type: 'boolean', nullable: false, default: false },
			{
				name: 'description_stale',
				type: 'boolean',
				nullable: false,
				default: false,
			},
			{
				name: 'call_kind',
				type: 'string',
				nullable: false,
				default: 'unknown',
			},
			{
				name: 'resolution_status',
				type: 'string',
				nullable: false,
				default: 'pending',
			},
		] satisfies TableIR['columns'];

		await expect(
			migratePgInternal(pool, model([table(name, false)]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await pool.query(`INSERT INTO "${schema}"."${name}" ("id") VALUES (1)`);
		await expect(
			migratePgInternal(
				pool,
				model([
					{
						...table(name, false),
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							...columns,
						],
					},
				]),
				{ schema },
			),
		).resolves.toMatchObject({ kind: 'applied' });

		const nullability = await pool.query<{
			column_name: string;
			is_nullable: string;
		}>(
			'SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = ANY($3)',
			[schema, name, columns.map((column) => column.name)],
		);
		expect(nullability.rows).toHaveLength(columns.length);
		expect(nullability.rows).toEqual(
			expect.arrayContaining(
				columns.map((column) => ({
					column_name: column.name,
					is_nullable: 'NO',
				})),
			),
		);
		await expect(
			pool.query(
				`SELECT "is_primary", "coverage_epoch"::text, "file_state_version"::text, "is_test", "description_stale", "call_kind", "resolution_status" FROM "${schema}"."${name}" WHERE "id" = 1`,
			),
		).resolves.toMatchObject({
			rows: [
				{
					is_primary: false,
					coverage_epoch: '0',
					file_state_version: '0',
					is_test: false,
					description_stale: false,
					call_kind: 'unknown',
					resolution_status: 'pending',
				},
			],
		});
		await expect(
			pool.query(
				'SELECT attribute.attname AS column_name, attribute.atthasmissing FROM pg_catalog.pg_attribute attribute JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2 AND attribute.attname = ANY($3) AND NOT attribute.attisdropped',
				[schema, name, columns.map((column) => column.name)],
			),
		).resolves.toMatchObject({
			rows: expect.arrayContaining(
				columns.map((column) => ({
					column_name: column.name,
					atthasmissing: true,
				})),
			),
		});
		const root = address(databaseId, 'table', name);
		for (const column of columns)
			await expect(
				managed(address(databaseId, 'column', column.name, root)),
			).resolves.toBe(true);
		await expect(
			migratePgInternal(
				pool,
				model([
					{
						...table(name, false),
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							...columns,
						],
					},
				]),
				{ schema },
			),
		).resolves.toEqual({ kind: 'no-drift', applied: [] });
		const relaxed = model([
			{
				...table(name, false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					...columns.map((column) =>
						column.name === 'is_primary'
							? { ...column, nullable: true }
							: column,
					),
				],
			},
		]);
		await expect(migratePgInternal(pool, relaxed, { schema })).resolves.toEqual(
			{
				kind: 'applied',
				applied: ['alter_column_nullable'],
			},
		);
		await expect(
			pool.query(
				`UPDATE "${schema}"."${name}" SET is_primary = NULL WHERE id = 1 RETURNING is_primary`,
			),
		).resolves.toMatchObject({ rows: [{ is_primary: null }] });
		await expect(
			readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address(databaseId, 'column', 'is_primary', root),
			),
		).resolves.toMatchObject({
			terminalMember: {
				eventKind: 'observed',
				catalogueIdentity: {
					value: { parentOid: expect.any(String), name: 'is_primary' },
				},
				observed: { value: { kind: 'column', nullable: true } },
			},
		});
	});

	it('adds a string literal default containing quotes and backslashes intact', async () => {
		const pool = await getTestPool();
		const name = 'escaped_default_fixture';
		const value = "O'Reilly\\backslash";
		await expect(
			migratePgInternal(pool, model([table(name, false)]), { schema }),
		).resolves.toMatchObject({ kind: 'applied' });
		await pool.query(`INSERT INTO "${schema}"."${name}" ("id") VALUES (1)`);
		await expect(
			migratePgInternal(
				pool,
				model([
					{
						...table(name, false),
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							{
								name: 'escaped_default',
								type: 'string',
								nullable: false,
								default: value,
							},
						],
					},
				]),
				{ schema },
			),
		).resolves.toMatchObject({ kind: 'applied' });
		await expect(
			pool.query(
				`SELECT "escaped_default" FROM "${schema}"."${name}" WHERE "id" = 1`,
			),
		).resolves.toMatchObject({ rows: [{ escaped_default: value }] });
	});

	it.each([
		[
			'not-null column without a default',
			{ name: 'missing_default', type: 'string', nullable: false },
		],
		[
			'function-like default',
			{
				name: 'function_default',
				type: 'string',
				nullable: false,
				default: 'now()',
			},
		],
	] satisfies readonly [string, TableIR['columns'][number]][])(
		'refuses a %s without adding it',
		async (_kind, column) => {
			const pool = await getTestPool();
			const name = `refused_${column.name}_fixture`;
			await expect(
				migratePgInternal(pool, model([table(name, false)]), { schema }),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(
					pool,
					model([
						{
							...table(name, false),
							columns: [
								{ name: 'id', type: 'integer', nullable: false },
								column,
							],
						},
					]),
					{ schema },
				),
			).rejects.toBeInstanceOf(PgMigrateRefusalError);
			await expect(
				pool.query(
					'SELECT count(*)::text AS count FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
					[schema, name, column.name],
				),
			).resolves.toMatchObject({ rows: [{ count: '0' }] });
		},
	);

	it('leaves unobstructed declarations absent on refusal, then applies all after the obstacle is removed', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const names = ['resume_one', 'resume_two', 'resume_three'];
		const desired = model(names.map((name) => table(name)));
		await pool.query(`CREATE TABLE "${schema}"."resume_two" ("other" integer)`);

		await expect(
			migratePgInternal(pool, desired, { schema }),
		).rejects.toBeInstanceOf(PgMigrateRefusalError);
		for (const name of ['resume_one', 'resume_three'])
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${schema}.${name}`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: null }] });
		await expect(
			pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
				`${schema}.resume_two`,
			]),
		).resolves.toMatchObject({ rows: [{ exists: true }] });
		await pool.query(`DROP TABLE "${schema}"."resume_two"`);
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).resolves.toMatchObject({
			kind: 'applied',
		});
		for (const name of names) {
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists', [
					`${schema}.${name}`,
				]),
			).resolves.toMatchObject({ rows: [{ exists: true }] });
			await expect(managed(address(databaseId, 'table', name))).resolves.toBe(
				true,
			);
		}
	});

	it('refuses an absent schema ledger without creating relations', async () => {
		const absentLedgerSchema = `converge_absent_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		await createSchema(absentLedgerSchema);
		try {
			const relationCount = async () =>
				Number(
					(
						await pool.query(
							'SELECT count(*)::text AS count FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1',
							[absentLedgerSchema],
						)
					).rows[0]?.count,
				);
			const before = await relationCount();

			await expect(
				migratePgInternal(pool, model([]), { schema: absentLedgerSchema }),
			).rejects.toMatchObject({
				refusal: 'ledger-absent',
			});
			expect(await relationCount()).toBe(before);
		} finally {
			await dropSchema(absentLedgerSchema);
		}
	});

	it('initializes a fresh schema through migratePgInternal, then reports no drift', async () => {
		const initializedSchema = `converge_pristine_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'fresh_items';
		await createSchema(initializedSchema);
		try {
			await expect(
				migratePgInternal(pool, model([table(name)]), {
					schema: initializedSchema,
					initialize: 'pristine',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${initializedSchema}.dbsp_ledger_marker`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: expect.any(String) }] });
			await expect(
				migratePgInternal(pool, model([table(name)]), {
					schema: initializedSchema,
					initialize: 'pristine',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('adopts legacy tables and sequences, including a standing adoption', async () => {
		const initializedSchema = `converge_adopt_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const first = 'legacy_first';
		const second = 'legacy_second';
		const sequence = 'legacy_sequence';
		await createSchema(initializedSchema);
		try {
			for (const name of [first, second])
				await pool.query(
					`CREATE TABLE "${initializedSchema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL); CREATE INDEX "${name}_code_index" ON "${initializedSchema}"."${name}" ("code")`,
				);
			await pool.query(`CREATE SEQUENCE "${initializedSchema}"."${sequence}"`);
			await pool.query(
				`INSERT INTO "${initializedSchema}"."${first}" VALUES (1, 7)`,
			);
			const firstModel = model(
				[legacyTable(first, false)],
				[{ name: sequence }],
			);
			await expect(
				migratePgInternal(pool, firstModel, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_sequence', 'adopt_index'],
			});
			await expect(
				pool.query(
					`SELECT "code"::text AS code FROM "${initializedSchema}"."${first}"`,
				),
			).resolves.toMatchObject({ rows: [{ code: '7' }] });
			await expect(
				migratePgInternal(pool, firstModel, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });

			const expanded = model([
				legacyTable(first, false),
				legacyTable(second, false),
			]);
			await expect(
				migratePgInternal(pool, expanded, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_index'],
			});
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('does not treat a declared-table view as standing adoption', async () => {
		const initializedSchema = `converge_adopt_view_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'legacy_view';
		await createSchema(initializedSchema);
		try {
			await runPreflight([initializedSchema], {
				writeAdoptionFile: async () => {},
			});
			await pool.query(
				`CREATE VIEW "${initializedSchema}"."${name}" AS SELECT 1::integer AS "id", 7::integer AS "code"`,
			);
			const desired = model([legacyTable(name, false)]);
			const settle = async (initialize: 'never' | 'adopt-existing') => {
				try {
					return await migratePgInternal(pool, desired, {
						schema: initializedSchema,
						mode: 'check',
						initialize,
					});
				} catch (error) {
					if (!(error instanceof PgMigrateRefusalError)) throw error;
					return { refusal: error.refusal };
				}
			};
			const never = await settle('never');
			const adoptExisting = await settle('adopt-existing');

			expect(adoptExisting).toEqual(never);
			expect(adoptExisting).not.toEqual({
				refusal: 'adoption-refused',
			});
			if ('kind' in adoptExisting && adoptExisting.kind === 'would-apply') {
				expect(
					adoptExisting.steps.some(
						(step) =>
							step.kind === 'adopt_table' &&
							(step.address.name === name ||
								('table' in step && step.table === name)),
					),
				).toBe(false);
			}
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('converges nullable columns on managed tables under standing and explicit adoption', async () => {
		const initializedSchema = `converge_adopt_evolve_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const adopted = 'adopted_items';
		const created = 'created_items';
		const evolve = (name: string, column: string): TableIR => {
			const base = legacyTable(name);
			return {
				...base,
				columns: [
					...base.columns,
					{ name: column, type: 'string', nullable: true },
				],
			};
		};
		await createSchema(initializedSchema);
		try {
			await pool.query(
				`CREATE TABLE "${initializedSchema}"."${adopted}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL); CREATE INDEX "${adopted}_code_index" ON "${initializedSchema}"."${adopted}" ("code")`,
			);
			const adoptedModel = model([legacyTable(adopted)]);
			await expect(
				migratePgInternal(pool, adoptedModel, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_index'],
			});
			await expect(
				migratePgInternal(pool, adoptedModel, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });

			const adoptedEvolved = model([evolve(adopted, 'nickname')]);
			const standingCheck = await migratePgInternal(pool, adoptedEvolved, {
				schema: initializedSchema,
				initialize: 'adopt-existing',
				mode: 'check',
			});
			expect(standingCheck).toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'add_column' }],
			});
			if (standingCheck.kind === 'would-apply')
				expect(standingCheck.steps.map(({ kind }) => kind)).toEqual([
					'add_column',
				]);
			await expect(
				migratePgInternal(pool, adoptedEvolved, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['add_column'] });
			await expect(
				migratePgInternal(pool, adoptedEvolved, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });

			const createdModel = model([legacyTable(created)]);
			await expect(
				migratePgInternal(pool, createdModel, {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			const createdEvolved = model([evolve(created, 'description')]);
			const explicitCheck = await migratePgInternal(pool, createdEvolved, {
				schema: initializedSchema,
				mode: 'check',
				initialize: 'never',
			});
			expect(explicitCheck).toMatchObject({
				kind: 'would-apply',
				steps: [{ kind: 'add_column' }],
			});
			if (explicitCheck.kind === 'would-apply')
				expect(explicitCheck.steps.map(({ kind }) => kind)).toEqual([
					'add_column',
				]);
			await expect(
				migratePgInternal(pool, createdEvolved, {
					schema: initializedSchema,
					initialize: 'never',
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['add_column'] });
			await expect(
				migratePgInternal(pool, createdEvolved, {
					schema: initializedSchema,
					initialize: 'never',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('keeps normal unmanaged-object behavior and refuses a non-pristine schema', async () => {
		const initializedSchema = `converge_guard_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'raw_items';
		await createSchema(initializedSchema);
		try {
			await pool.query(
				`CREATE TABLE "${initializedSchema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL); CREATE INDEX "${name}_code_index" ON "${initializedSchema}"."${name}" ("code")`,
			);
			await expect(
				migratePgInternal(pool, model([legacyTable(name, false)]), {
					schema: initializedSchema,
					initialize: 'pristine',
				}),
			).rejects.toMatchObject({
				refusal: 'initialization-refused',
				initialization: {
					code: 'pristine-live-relations',
				},
				detail: expect.stringContaining(name),
			});
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${initializedSchema}.dbsp_ledger_marker`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: null }] });
			await expect(
				migratePgInternal(pool, model([legacyTable(name, false)]), {
					schema: initializedSchema,
				}),
			).rejects.toMatchObject({ refusal: 'ledger-absent' });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('refuses a later unmanaged table once initialize is back to never', async () => {
		const initializedSchema = `converge_never_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const first = 'managed_first';
		const second = 'unmanaged_second';
		await createSchema(initializedSchema);
		try {
			await pool.query(
				`CREATE TABLE "${initializedSchema}"."${first}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL); CREATE INDEX "${first}_code_index" ON "${initializedSchema}"."${first}" ("code")`,
			);
			await expect(
				migratePgInternal(pool, model([legacyTable(first, false)]), {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await pool.query(
				`CREATE TABLE "${initializedSchema}"."${second}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL); CREATE INDEX "${second}_code_index" ON "${initializedSchema}"."${second}" ("code")`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([legacyTable(first, false), legacyTable(second, false)]),
					{
						schema: initializedSchema,
						initialize: 'never',
					},
				),
			).rejects.toMatchObject({ refusal: 'unmanaged-object' });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('allows concurrent pristine initializers to settle only as applied, no-drift, or busy', async () => {
		const initializedSchema = `converge_pristine_race_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'race_items';
		await createSchema(initializedSchema);
		try {
			const settled = await Promise.allSettled(
				Array.from({ length: 3 }, () =>
					migratePgInternal(pool, model([table(name)]), {
						schema: initializedSchema,
						initialize: 'pristine',
					}),
				),
			);
			for (const outcome of settled) {
				if (outcome.status === 'fulfilled') {
					expect(['applied', 'no-drift']).toContain(outcome.value.kind);
					continue;
				}
				if (!(outcome.reason instanceof PgMigrateRefusalError))
					throw outcome.reason;
				expect(outcome.reason.refusal).toBe('busy');
			}
			const followUp = await migratePgInternal(pool, model([table(name)]), {
				schema: initializedSchema,
				initialize: 'pristine',
			});
			const concurrentApply = settled.some(
				(outcome) =>
					outcome.status === 'fulfilled' && outcome.value.kind === 'applied',
			);
			if (concurrentApply)
				expect(followUp).toEqual({ kind: 'no-drift', applied: [] });
			else
				expect(followUp).toEqual({
					kind: 'applied',
					applied: ['create_table'],
				});
			await expect(
				migratePgInternal(pool, model([table(name)]), {
					schema: initializedSchema,
					initialize: 'pristine',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			await expect(
				pool.query<{ readonly count: string }>(
					`SELECT count(*)::text AS count FROM "${initializedSchema}".${quoteIdent(DBSP_LEDGER_MARKER_TABLE)}`,
				),
			).resolves.toMatchObject({ rows: [{ count: '1' }] });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('refuses adopt-existing when a declared live table shape differs after initialization', async () => {
		const initializedSchema = `converge_adopt_mismatch_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'legacy_mismatch';
		await createSchema(initializedSchema);
		try {
			await pool.query(
				`CREATE TABLE "${initializedSchema}"."${name}" ("id" integer NOT NULL PRIMARY KEY, "code" integer NOT NULL, "extra" text NOT NULL); CREATE INDEX "${name}_code_index" ON "${initializedSchema}"."${name}" ("code"); INSERT INTO "${initializedSchema}"."${name}" VALUES (1, 7, 'preserve')`,
			);
			await expect(
				migratePgInternal(pool, model([legacyTable(name, false)]), {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).rejects.toMatchObject({ refusal: 'adoption-refused' });
			await expect(
				pool.query(
					`SELECT "id"::text AS id, "code"::text AS code, "extra" FROM "${initializedSchema}"."${name}"`,
				),
			).resolves.toMatchObject({
				rows: [{ id: '1', code: '7', extra: 'preserve' }],
			});
			await expect(
				pool.query<{ readonly count: number }>(
					'SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2',
					[initializedSchema, name],
				),
			).resolves.toMatchObject({ rows: [{ count: 3 }] });
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${initializedSchema}.${DBSP_LEDGER_MARKER_TABLE}`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: expect.any(String) }] });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('creates an absent adopt:true table through adopt-existing instead of adopting it', async () => {
		const initializedSchema = `converge_adopt_create_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'declared_absent';
		await createSchema(initializedSchema);
		try {
			const result = await migratePgInternal(pool, model([legacyTable(name)]), {
				schema: initializedSchema,
				initialize: 'adopt-existing',
			});
			expect(result.kind).toBe('applied');
			if (result.kind !== 'applied')
				throw new Error('adopt-existing did not create the absent table');
			expect(result.applied).toContain('create_table');
			expect(result.applied).not.toContain('adopt_table');
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${initializedSchema}.${name}`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: expect.any(String) }] });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('refuses adopt-existing on a non-current ledger without archiving relations', async () => {
		const initializedSchema = `converge_adopt_marker_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		await createSchema(initializedSchema);
		try {
			await runPreflight([initializedSchema], {
				writeAdoptionFile: async () => {},
			});
			await pool.query(
				`UPDATE "${initializedSchema}".${quoteIdent(DBSP_LEDGER_MARKER_TABLE)} SET version = $1`,
				[PG_LEDGER_SHAPE_VERSION + 1],
			);
			await expect(
				migratePgInternal(pool, model([]), {
					schema: initializedSchema,
					initialize: 'adopt-existing',
				}),
			).rejects.toMatchObject({ refusal: 'incompatible-ledger' });
			await expect(
				pool.query<{ readonly count: string }>(
					'SELECT count(*)::text AS count FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND left(relation.relname, 9) = $2',
					[initializedSchema, '_archive_'],
				),
			).resolves.toMatchObject({ rows: [{ count: '0' }] });
		} finally {
			await dropSchema(initializedSchema);
		}
	});

	it('refuses pristine initialization for an absent schema without creating it', async () => {
		const absentSchema = `converge_missing_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const schemaExists = async () =>
			(
				await pool.query<{ readonly exists: boolean }>(
					'SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS exists',
					[absentSchema],
				)
			).rows[0]?.exists;
		try {
			expect(await schemaExists()).toBe(false);
			const failure = await migratePgInternal(pool, model([]), {
				schema: absentSchema,
				initialize: 'pristine',
			}).catch((error: unknown) => error);
			if (!(failure instanceof PgMigrateRefusalError)) throw failure;
			expect(failure).toMatchObject({
				refusal: 'initialization-refused',
				initialization: { home: { scope: 'schema', schema: absentSchema } },
			});
			expect(await schemaExists()).toBe(false);
		} finally {
			await dropSchema(absentSchema);
		}
	});

	it('lets an after-DDL assert repair an owned CHECK body while the unowned baseline refuses it', async () => {
		const pool = await getTestPool();
		const name = `owned_check_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_score_check`;
		const initial = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 0' }],
			},
		]);
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 10' }],
			},
		]);
		const step = {
			kind: 'assert' as const,
			id: `${name}-score-check`,
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			owns: { checks: [{ table: name, name: checkName }] },
			inspect: async (tx: PgApplicationStepTx) => {
				const result = await tx.query<{ readonly definition: string }>(
					'SELECT pg_catalog.pg_get_constraintdef(con.oid) AS definition FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = pg_catalog.current_schema() AND relation.relname = $1 AND con.conname = $2',
					[name, checkName],
				);
				return result.rows[0]?.definition === 'CHECK ((score > 10))'
					? 'healthy'
					: 'unhealthy';
			},
			apply: async (tx: PgApplicationStepTx) => {
				await tx.query(
					`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"`,
				);
				await tx.query(
					`ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${checkName}" CHECK (score > 10)`,
				);
			},
		};

		await migratePgInternal(pool, initial, { schema });
		await expect(
			migratePgInternal(pool, desired, { schema }),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
		});
		await expect(
			migratePgInternal(pool, desired, { schema, steps: [step] }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: [`application-step:${step.id}`],
		});
		await expect(
			pool.query<{ readonly definition: string }>(
				'SELECT pg_catalog.pg_get_constraintdef(con.oid) AS definition FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2 AND con.conname = $3',
				[schema, name, checkName],
			),
		).resolves.toMatchObject({
			rows: [{ definition: 'CHECK ((score > 10))' }],
		});
		await expect(
			migratePgInternal(pool, desired, { schema, steps: [step] }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
	});

	it('lets an assert own only a column type, not that column default', async () => {
		const pool = await getTestPool();
		const name = `owned_type_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
			},
		]);
		const step = {
			kind: 'assert' as const,
			id: `${name}-score-type`,
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			owns: { columnTypes: [{ table: name, column: 'score' }] },
			inspect: async (tx: PgApplicationStepTx) => {
				const result = await tx.query<{ readonly data_type: string }>(
					'SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
					[schema, name, 'score'],
				);
				return result.rows[0]?.data_type === 'integer'
					? 'healthy'
					: 'unhealthy';
			},
			apply: async (tx: PgApplicationStepTx) => {
				await tx.query(
					`ALTER TABLE "${schema}"."${name}" ALTER COLUMN score TYPE integer`,
				);
			},
		};
		await migratePgInternal(pool, desired, { schema });
		await pool.query(
			`ALTER TABLE "${schema}"."${name}" ALTER COLUMN score TYPE bigint`,
		);
		await expect(
			migratePgInternal(pool, desired, { schema, steps: [step] }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: [`application-step:${step.id}`],
		});
		await expect(
			migratePgInternal(pool, desired, { schema, steps: [step] }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
		const defaultChanged = model([
			{
				...table(name, false),
				columns: [
					{ name: 'score', type: 'integer', nullable: false, default: 1 },
				],
				primaryKey: 'score',
			},
		]);
		await expect(
			migratePgInternal(pool, defaultChanged, { schema, steps: [step] }),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
			changes: expect.arrayContaining([
				expect.objectContaining({ kind: 'alter_column_default', table: name }),
			]),
		});
	});

	it('creates a fresh owned CHECK only after its assert creates the function it calls', async () => {
		const freshSchema = `converge_owned_function_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const name = 'scores';
		const functionName = 'score_is_valid';
		const checkName = 'scores_valid_check';
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [
					{
						name: checkName,
						expression: `"${freshSchema}"."${functionName}"(score)`,
					},
				],
			},
		]);
		const step = {
			kind: 'assert' as const,
			id: 'scores-function-and-check',
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			owns: { checks: [{ table: name, name: checkName }] },
			inspect: async (tx: PgApplicationStepTx) => {
				const result = await tx.query<{ readonly exists: boolean }>(
					'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = pg_catalog.current_schema() AND relation.relname = $1 AND con.conname = $2) AS exists',
					[name, checkName],
				);
				return result.rows[0]?.exists ? 'healthy' : 'unhealthy';
			},
			apply: async (tx: PgApplicationStepTx) => {
				await tx.query(
					`CREATE FUNCTION "${freshSchema}"."${functionName}"(value integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT value > 0 $$`,
				);
				await tx.query(
					`ALTER TABLE scores ADD CONSTRAINT "${checkName}" CHECK ("${freshSchema}"."${functionName}"(score))`,
				);
			},
		};
		await createSchema(freshSchema);
		try {
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					initialize: 'pristine',
					steps: [step],
				}),
			).resolves.toMatchObject({
				kind: 'applied',
				applied: ['create_table', `application-step:${step.id}`],
			});
			await expect(
				pool.query<{ readonly exists: boolean }>(
					'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2 AND con.conname = $3) AS exists',
					[freshSchema, name, checkName],
				),
			).resolves.toMatchObject({ rows: [{ exists: true }] });
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					steps: [step],
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			await dropSchema(freshSchema);
		}
	});

	it('treats an owned index as healthy drift but refuses the same unowned index under another name', async () => {
		const pool = await getTestPool();
		const name = `owned_index_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const indexName = `idx_${name}_a`;
		const desired = model([
			{
				...table(name, false),
				columns: [
					{ name: 'a', type: 'integer', nullable: false },
					{ name: 'b', type: 'integer', nullable: false },
				],
				primaryKey: 'a',
				indexes: [{ name: indexName, columns: ['a'] }],
			},
		]);
		const step = {
			kind: 'assert' as const,
			id: `${name}-index`,
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			owns: { indexes: [{ table: name, name: indexName }] },
			inspect: async () => 'healthy' as const,
			apply: async () => undefined,
		};
		await migratePgInternal(pool, desired, { schema });
		await pool.query(`DROP INDEX "${schema}"."${indexName}"`);
		await pool.query(
			`CREATE INDEX "${indexName}" ON "${schema}"."${name}" (a, b)`,
		);
		await expect(
			migratePgInternal(pool, desired, { schema, steps: [step] }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
		await pool.query(
			`CREATE INDEX "${indexName}_unowned" ON "${schema}"."${name}" (a)`,
		);
		await expect(
			migratePgInternal(pool, desired, { schema, steps: [step] }),
		).rejects.toMatchObject({
			refusal: 'unmanaged-object',
			changes: expect.arrayContaining([
				expect.objectContaining({ kind: 'drop_index', table: name }),
			]),
		});
	});

	it('includes canonical ownership in a check plan digest and reports no drift for owned drift', async () => {
		const pool = await getTestPool();
		const name = `owned_digest_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_check`;
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 0' }],
			},
		]);
		const base = {
			kind: 'assert' as const,
			id: `${name}-assert`,
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			inspect: async () => 'unhealthy' as const,
			apply: async () => undefined,
		};
		await migratePgInternal(pool, desired, { schema });
		await pool.query(
			`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"`,
		);
		const owned = {
			...base,
			owns: { checks: [{ table: name, name: checkName }] },
		};
		const ownedCheck = await migratePgInternal(pool, desired, {
			schema,
			mode: 'check',
			steps: [owned],
		});
		expect(ownedCheck).toMatchObject({ kind: 'would-apply' });
		const withoutOwns = await migratePgInternal(pool, model([]), {
			schema,
			mode: 'check',
			steps: [base],
		});
		const withoutOwnsAgain = await migratePgInternal(pool, model([]), {
			schema,
			mode: 'check',
			steps: [{ ...base }],
		});
		if (
			withoutOwns.kind !== 'would-apply' ||
			withoutOwnsAgain.kind !== 'would-apply'
		)
			throw new Error('expected check plans for an unhealthy assertion');
		expect(withoutOwns.planDigest).toBe(withoutOwnsAgain.planDigest);
		if (ownedCheck.kind !== 'would-apply')
			throw new Error('expected an owned check plan');
		expect(ownedCheck.planDigest).not.toBe(withoutOwns.planDigest);

		const indexedName = `${name}_indexed`;
		const indexName = `idx_${indexedName}_score`;
		const indexed = model([
			{
				...table(indexedName, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				indexes: [{ name: indexName, columns: ['score'] }],
			},
		]);
		await migratePgInternal(pool, indexed, { schema });
		const indexStep = {
			...base,
			id: `${name}-index-assert`,
			owns: { indexes: [{ table: indexedName, name: indexName }] },
		};
		const withEmptyChecks = await migratePgInternal(pool, indexed, {
			schema,
			mode: 'check',
			steps: [
				{
					...indexStep,
					owns: { checks: [], indexes: indexStep.owns.indexes },
				},
			],
		});
		const withIndexesOnly = await migratePgInternal(pool, indexed, {
			schema,
			mode: 'check',
			steps: [indexStep],
		});
		if (
			withEmptyChecks.kind !== 'would-apply' ||
			withIndexesOnly.kind !== 'would-apply'
		)
			throw new Error('expected canonical ownership check plans');
		expect(withEmptyChecks.planDigest).toBe(withIndexesOnly.planDigest);
		const withoutIndexOwnership = await migratePgInternal(pool, indexed, {
			schema,
			mode: 'check',
			steps: [{ ...base, id: indexStep.id }],
		});
		if (withoutIndexOwnership.kind !== 'would-apply')
			throw new Error('expected an unowned index check plan');
		expect(withIndexesOnly.planDigest).not.toBe(
			withoutIndexOwnership.planDigest,
		);
		await expect(
			migratePgInternal(pool, desired, {
				schema,
				mode: 'check',
				steps: [
					{
						...owned,
						inspect: async () => 'healthy' as const,
					},
				],
			}),
		).resolves.toEqual({ kind: 'no-drift' });
	});

	it('adopts an owned CHECK difference but refuses an unowned difference on the same table', async () => {
		const pool = await getTestPool();
		const makeAdoption = (name: string): ModelIR =>
			model([
				{
					...table(name, false),
					adopt: true,
					columns: [{ name: 'score', type: 'integer', nullable: false }],
					primaryKey: 'score',
					checkConstraints: [
						{ name: `${name}_owned`, expression: 'score > 10' },
						{ name: `${name}_unowned`, expression: 'score < 100' },
					],
				},
			]);
		const adoptOwnedDifference = async (
			name: string,
			unownedExpression: string,
		) => {
			const adoptionSchema = `converge_owned_adopt_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
			await createSchema(adoptionSchema);
			try {
				await pool.query(
					`CREATE TABLE "${adoptionSchema}"."${name}" (score integer NOT NULL PRIMARY KEY, CONSTRAINT "${name}_owned" CHECK (score > 0), CONSTRAINT "${name}_unowned" CHECK (${unownedExpression}))`,
				);
				return await migratePgInternal(pool, makeAdoption(name), {
					schema: adoptionSchema,
					initialize: 'adopt-existing',
					steps: [
						{
							kind: 'assert' as const,
							id: `${name}-owned-check`,
							digest: 'v1',
							phase: 'after-generated-ddl' as const,
							owns: { checks: [{ table: name, name: `${name}_owned` }] },
							inspect: async () => 'healthy' as const,
							apply: async () => undefined,
						},
					],
				});
			} finally {
				await dropSchema(adoptionSchema);
			}
		};
		await expect(
			adoptOwnedDifference('owned_only', 'score < 100'),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: ['adopt_table'],
		});
		await expect(
			adoptOwnedDifference('owned_and_unowned', 'score < 50'),
		).rejects.toMatchObject({
			refusal: 'adoption-refused',
			detail: expect.stringContaining('owned_and_unowned'),
		});
	});

	it('allows snake_case fresh foreign-key coverage supplied only by an owned index', async () => {
		const freshSchema = `converge_owned_snake_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const ownedIndex = 'idx_child_records_parent_id';
		const desired = model([
			{
				name: 'parentRecords',
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
				checkConstraints: [{ name: 'parentValid', expression: 'id > 0' }],
			},
			{
				name: 'childRecords',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'parentId', type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [
					{
						columns: ['parentId'],
						references: { table: 'parentRecords', columns: ['id'] },
					},
				],
				indexes: [{ name: ownedIndex, columns: ['parentId'] }],
			},
		]);
		const step = {
			kind: 'assert' as const,
			id: 'snake-owned-surfaces',
			digest: 'v1',
			phase: 'after-generated-ddl' as const,
			owns: {
				checks: [{ table: 'parentRecords', name: 'parentValid' }],
				indexes: [{ table: 'childRecords', name: ownedIndex }],
			},
			inspect: async (tx: PgApplicationStepTx) => {
				const result = await tx.query<{ readonly healthy: boolean }>(
					'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = pg_catalog.current_schema() AND relation.relname = $1 AND con.conname = $2) AND EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = pg_catalog.current_schema() AND tablename = $3 AND indexname = $4) AS healthy',
					['parent_records', 'parent_valid', 'child_records', ownedIndex],
				);
				return result.rows[0]?.healthy ? 'healthy' : 'unhealthy';
			},
			apply: async (tx: PgApplicationStepTx) => {
				await tx.query(
					'ALTER TABLE parent_records ADD CONSTRAINT parent_valid CHECK (id > 0)',
				);
				await tx.query(
					`CREATE INDEX "${ownedIndex}" ON child_records (parent_id)`,
				);
			},
		};
		await createSchema(freshSchema);
		try {
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					initialize: 'pristine',
					dbCasing: 'snake_case',
					steps: [step],
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					dbCasing: 'snake_case',
					steps: [{ ...step, inspect: async () => 'healthy' as const }],
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			await dropSchema(freshSchema);
		}
	});

	it('passes owned CHECK state to an assert and repairs its physical constraint', async () => {
		const pool = await getTestPool();
		const name = `owned_state_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_score_check`;
		const id = `${name}-assert`;
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 0' }],
			},
		]);
		let owned: OwnedCheckInspection | undefined;
		const steps = [
			{
				kind: 'assert' as const,
				id,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: name, name: checkName }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					inspected: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					owned = inspected;
					return inspected.checks.every(({ state }) => state === 'healthy')
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: async (
					tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					const check = owned.checks[0];
					if (!check) throw new Error('apply did not receive the owned CHECK');
					await tx.query(
						`ALTER TABLE "${check.physicalTable}" DROP CONSTRAINT IF EXISTS "${check.physicalName}"`,
					);
					await tx.query(
						`ALTER TABLE "${check.physicalTable}" ADD CONSTRAINT "${check.physicalName}" CHECK (score > 0)`,
					);
				},
			},
		];
		await expect(
			migratePgInternal(pool, desired, {
				schema,
				initialize: 'pristine',
				steps,
			}),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: ['create_table', `application-step:${id}`],
		});
		expect(owned?.checks).toEqual([
			expect.objectContaining({
				table: name,
				name: checkName,
				physicalTable: name,
				physicalName: checkName,
				state: 'healthy',
			}),
		]);
		await expect(
			migratePgInternal(pool, desired, { schema, steps }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
		await pool.query(
			`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"`,
		);
		await pool.query(
			`ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${checkName}" CHECK (score > 1)`,
		);
		await expect(
			migratePgInternal(pool, desired, { schema, steps }),
		).resolves.toMatchObject({
			kind: 'applied',
			applied: [`application-step:${id}`],
		});
		await expect(
			migratePgInternal(pool, desired, { schema, steps }),
		).resolves.toEqual({
			kind: 'no-drift',
			applied: [],
		});
	});

	it('renders an owned enum CHECK in its target schema rather than the pool search_path', async () => {
		const targetSchema = `converge_owned_enum_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const dedicatedPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
			options: '-c search_path=public',
			max: 1,
		});
		const desired = model(
			[
				{
					name: 'jobs',
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{
							name: 'status',
							type: 'string',
							nullable: false,
							originalDbType: 'status',
							originalDbTypeSchema: targetSchema,
							originalDbTypeSchemaScope: 'target',
						},
					],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
					checkConstraints: [
						{ name: 'jobs_status_check', expression: "status = 'queued'" },
					],
				},
			],
			[],
			[{ name: 'status', schema: targetSchema, values: ['queued', 'done'] }],
		);
		const steps = [
			{
				kind: 'assert' as const,
				id: 'jobs-status-check',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: 'jobs', name: 'jobs_status_check' }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) =>
					owned.checks.every(({ state }) => state === 'healthy')
						? ('healthy' as const)
						: ('unhealthy' as const),
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						"ALTER TABLE jobs ADD CONSTRAINT jobs_status_check CHECK (status = 'queued')",
					);
				},
			},
		];
		await createSchema(targetSchema);
		try {
			await runPreflight([targetSchema], { writeAdoptionFile: async () => {} });
			await dedicatedPool.query(
				`CREATE TYPE "${targetSchema}".status AS ENUM ('queued', 'done')`,
			);
			await expect(
				migratePgInternal(dedicatedPool, desired, {
					schema: targetSchema,
					steps,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(dedicatedPool, desired, {
					schema: targetSchema,
					steps,
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			try {
				await dedicatedPool.end();
			} finally {
				await dropSchema(targetSchema);
			}
		}
	});

	it('creates a fresh owned CHECK after its assert creates the referenced function', async () => {
		const freshSchema = `converge_owned_state_function_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const functionName = 'score_is_valid';
		const desired = model([
			{
				...table('scores', false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [
					{
						name: 'scores_valid_check',
						expression: `"${freshSchema}"."${functionName}"(score)`,
					},
				],
			},
		]);
		const steps = [
			{
				kind: 'assert' as const,
				id: 'scores-valid-check',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: 'scores', name: 'scores_valid_check' }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) =>
					owned.checks.every(({ state }) => state === 'healthy')
						? ('healthy' as const)
						: ('unhealthy' as const),
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`CREATE FUNCTION "${freshSchema}"."${functionName}"(value integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT value > 0 $$`,
					);
					await tx.query(
						`ALTER TABLE scores ADD CONSTRAINT scores_valid_check CHECK ("${freshSchema}"."${functionName}"(score))`,
					);
				},
			},
		];
		await createSchema(freshSchema);
		try {
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					initialize: 'pristine',
					steps,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(pool, desired, { schema: freshSchema, steps }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		} finally {
			await dropSchema(freshSchema);
		}
	});

	it('reports an owned CHECK drift in check mode without changing the CHECK or ledger', async () => {
		const pool = await getTestPool();
		const name = `owned_check_mode_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_check`;
		const id = `${name}-assert`;
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 0' }],
			},
		]);
		const steps = [
			{
				kind: 'assert' as const,
				id,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: name, name: checkName }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) =>
					owned.checks[0]?.state === 'healthy'
						? ('healthy' as const)
						: ('unhealthy' as const),
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`ALTER TABLE "${name}" DROP CONSTRAINT IF EXISTS "${checkName}"`,
					);
					await tx.query(
						`ALTER TABLE "${name}" ADD CONSTRAINT "${checkName}" CHECK (score > 0)`,
					);
				},
			},
		];
		await migratePgInternal(pool, desired, {
			schema,
			initialize: 'pristine',
			steps,
		});
		await pool.query(
			`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"`,
		);
		const before = await ledgerRowCounts(pool);
		const definitionBefore = await pool.query<{ readonly definition: string }>(
			'SELECT pg_catalog.pg_get_constraintdef(con.oid) AS definition FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2 AND con.conname = $3',
			[schema, name, checkName],
		);
		await expect(
			migratePgInternal(pool, desired, { schema, mode: 'check', steps }),
		).resolves.toMatchObject({
			kind: 'would-apply',
			steps: [
				expect.objectContaining({
					kind: 'application-step',
					id,
					step: 'assert',
					inspected: true,
				}),
			],
		});
		expect(await ledgerRowCounts(pool)).toEqual(before);
		await expect(
			pool.query<{ readonly definition: string }>(
				'SELECT pg_catalog.pg_get_constraintdef(con.oid) AS definition FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_class AS relation ON relation.oid = con.conrelid JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2 AND con.conname = $3',
				[schema, name, checkName],
			),
		).resolves.toEqual(definitionBefore);
	});

	it('finds an owned CHECK healthy when PostgreSQL stored it as a second reading of the declared text (#1951)', async () => {
		const pool = await getTestPool();
		const name = `owned_reread_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_check`;
		const observed: string[] = [];
		const desired = model([
			{
				...table(name, false),
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'status', type: 'string', nullable: false },
				],
				primaryKey: 'id',
				checkConstraints: [
					{ name: checkName, expression: "status IN ('open', 'closed')" },
				],
			},
		]);
		const run = () =>
			migratePgInternal(pool, desired, {
				schema,
				initialize: 'pristine',
				steps: [
					{
						kind: 'assert' as const,
						id: `${name}-assert`,
						digest: 'v1',
						phase: 'after-generated-ddl' as const,
						owns: { checks: [{ table: name, name: checkName }] },
						inspect: async (
							_tx: PgApplicationStepTx,
							owned: OwnedCheckInspection = emptyOwnedCheckInspection,
						) => {
							const state = owned.checks[0]?.state;
							if (state) observed.push(state);
							return state === 'healthy'
								? ('healthy' as const)
								: ('unhealthy' as const);
						},
						apply: async (tx: PgApplicationStepTx) => {
							await tx.query(
								`ALTER TABLE "${name}" DROP CONSTRAINT IF EXISTS "${checkName}"`,
							);
							await tx.query(
								`ALTER TABLE "${name}" ADD CONSTRAINT "${checkName}" CHECK ((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[]))`,
							);
						},
					},
				],
			});
		await run();
		expect(observed.at(-1)).toBe('healthy');

		observed.length = 0;
		await pool.query(`
			ALTER TABLE "${schema}"."${name}"
				DROP CONSTRAINT "${checkName}",
				ADD CONSTRAINT "${checkName}" CHECK ((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[])) NOT VALID`);
		await run();
		expect(observed[0]).toBe('unvalidated');
		expect(observed.at(-1)).toBe('healthy');
	});

	it('reports and repairs absent, mismatched, unvalidated, and unrenderable owned CHECK state', async () => {
		const pool = await getTestPool();
		const name = `owned_states_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_check`;
		const desired = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 0' }],
			},
		]);
		const observed: string[] = [];
		const steps = [
			{
				kind: 'assert' as const,
				id: `${name}-assert`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: name, name: checkName }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					const state = owned.checks[0]?.state;
					if (state) observed.push(state);
					return state === 'healthy'
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`ALTER TABLE "${name}" DROP CONSTRAINT IF EXISTS "${checkName}"`,
					);
					await tx.query(
						`ALTER TABLE "${name}" ADD CONSTRAINT "${checkName}" CHECK (score > 0)`,
					);
				},
			},
		];
		await migratePgInternal(pool, desired, {
			schema,
			initialize: 'pristine',
			steps,
		});
		for (const [state, sql] of [
			[
				'absent',
				`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"`,
			],
			[
				'definition-mismatch',
				`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"; ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${checkName}" CHECK (score > 1)`,
			],
			[
				'unvalidated',
				`ALTER TABLE "${schema}"."${name}" DROP CONSTRAINT "${checkName}"; ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${checkName}" CHECK (score > 0) NOT VALID`,
			],
		] as const) {
			await pool.query(sql);
			observed.length = 0;
			await expect(
				migratePgInternal(pool, desired, { schema, steps }),
			).resolves.toMatchObject({
				kind: 'applied',
			});
			expect(observed).toContain(state);
			expect(observed).toContain('healthy');
		}

		const unrenderableFunction = `${name}_missing`;
		const unrenderableDesired = model([
			{
				...desired.tables.get(name)!,
				checkConstraints: [
					{ name: checkName, expression: `${unrenderableFunction}(score)` },
				],
			},
		]);
		const unrenderableSteps = [
			{
				...steps[0]!,
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					const state = owned.checks[0]?.state;
					if (state) observed.push(state);
					return state === 'healthy'
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						`CREATE FUNCTION "${unrenderableFunction}"(value integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT value > 0 $$`,
					);
					await tx.query(
						`ALTER TABLE "${name}" DROP CONSTRAINT IF EXISTS "${checkName}"`,
					);
					await tx.query(
						`ALTER TABLE "${name}" ADD CONSTRAINT "${checkName}" CHECK (${unrenderableFunction}(score))`,
					);
				},
			},
		];
		observed.length = 0;
		await expect(
			migratePgInternal(pool, unrenderableDesired, {
				schema,
				steps: unrenderableSteps,
			}),
		).resolves.toMatchObject({ kind: 'applied' });
		expect(observed).toContain('unrenderable');
		expect(observed).toContain('healthy');
	});

	it('refuses to read owned CHECK state through a replaced boolean parser (#1733)', async () => {
		const name = `owned_boolean_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		await (await getTestPool()).query(
			`CREATE TABLE "${schema}"."${name}" (score integer NOT NULL);
			 ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${name}_check" CHECK (score > 0) NOT VALID`,
		);
		const read = async (parse?: (value: string) => unknown) => {
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				types: {
					getTypeParser: ((oid: number, format?: 'text') =>
						oid === 16 && parse
							? parse
							: pg.types.getTypeParser(
									oid,
									format,
								)) as typeof pg.types.getTypeParser,
				},
			});
			try {
				return await createPgAdapter(pool).withScratchScope((scope) =>
					renderOwnedTableChecksInScratchScope(scope as never, {
						schema,
						physicalTable: name,
						checks: [
							{ physicalName: `${name}_check`, expression: 'score > 0' },
						],
						tempPrefix: name,
					}),
				);
			} finally {
				await pool.end();
			}
		};
		await expect(read()).resolves.toEqual([
			{ physicalName: `${name}_check`, state: 'unvalidated' },
		]);
		// 0 and 1, then a parser that keeps the text of false, which is truthy.
		await expect(read((value) => (value === 't' ? 1 : 0))).rejects.toThrow(
			/reading the table checks: the database returned a boolean and the driver gave a value of type number/,
		);
		await expect(
			read((value) => (value === 't' ? true : value)),
		).rejects.toThrow(
			/reading the table checks: the database returned a boolean and the driver gave a value of type string/,
		);
		await expect(read((value) => (value === 't' ? true : 0))).rejects.toThrow(
			/reading the table checks: the database returned a boolean and the driver gave a value of type number/,
		);

		// Through a migration, with one answer misread at a time.
		const inspect = vi.fn(async () => 'healthy' as const);
		const migrate = async () =>
			migratePgInternal(
				await getTestPool(),
				model([
					{
						...table(name, false),
						columns: [{ name: 'score', type: 'integer', nullable: false }],
						primaryKey: 'score',
						adopt: true,
						checkConstraints: [
							{ name: `${name}_check`, expression: 'score > 0' },
						],
					},
				]),
				{
					schema,
					steps: [
						{
							kind: 'assert' as const,
							id: `${name}-assert`,
							digest: 'v1',
							phase: 'after-generated-ddl' as const,
							owns: { checks: [{ table: name, name: `${name}_check` }] },
							inspect,
							apply: async () => {},
						},
					],
				},
			);
		await (await getTestPool()).query(
			`ALTER TABLE "${schema}"."${name}" ADD PRIMARY KEY (score)`,
		);
		const original = pg.Client.prototype.query;
		for (const [column, parse, type] of [
			[
				'c.convalidated AS validated',
				(value: string) => (value === 't' ? 1 : 0),
				'number',
			],
			['c.convalidated AS validated', (value: string) => value, 'string'],
		] as const) {
			const query = vi
				.spyOn(pg.Client.prototype, 'query')
				.mockImplementation(function (this: pg.Client, ...args: unknown[]) {
					if (typeof args[0] === 'string' && args[0].includes(column))
						args[0] = {
							text: args[0],
							types: {
								getTypeParser: (oid: number, format?: 'text') =>
									oid === 16 ? parse : pg.types.getTypeParser(oid, format),
							},
						};
					return Reflect.apply(original, this, args);
				} as typeof original);
			try {
				await expect(migrate(), column).rejects.toThrow(
					`reading the table checks: the database returned a boolean and the driver gave a value of type ${type}`,
				);
			} finally {
				query.mockRestore();
			}
		}
		expect(inspect).not.toHaveBeenCalled();
	});

	it('keeps same-named owned CHECK state with the table that owns it', async () => {
		const pool = await getTestPool();
		const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
		const projects = `owned_same_name_projects_${suffix}`;
		const accounts = `owned_same_name_accounts_${suffix}`;
		const observed: (readonly string[])[] = [];
		let repairs = 0;
		const repair = async (tx: PgApplicationStepTx) => {
			repairs++;
			for (const tableName of [projects, accounts]) {
				await tx.query(
					`ALTER TABLE "${tableName}" DROP CONSTRAINT IF EXISTS positive`,
				);
				await tx.query(
					`ALTER TABLE "${tableName}" ADD CONSTRAINT positive CHECK (score > 0)`,
				);
			}
		};
		const desired = model(
			[projects, accounts].map((name) => ({
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: 'positive', expression: 'score > 0' }],
			})),
		);
		const steps = [
			{
				kind: 'assert' as const,
				id: `owned-same-name-${suffix}`,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: {
					checks: [
						{ table: projects, name: 'positive' },
						{ table: accounts, name: 'positive' },
					],
				},
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					const states = owned.checks.map((check) => check.state);
					observed.push(states);
					return states.every((state) => state === 'healthy')
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: repair,
			},
		];

		await migratePgInternal(pool, desired, {
			schema,
			initialize: 'pristine',
			steps,
		});
		observed.length = 0;
		repairs = 0;
		await pool.query(
			`ALTER TABLE "${schema}"."${projects}" DROP CONSTRAINT positive`,
		);
		await expect(
			migratePgInternal(pool, desired, { schema, steps }),
		).resolves.toMatchObject({ kind: 'applied' });
		expect(observed).toContainEqual(['absent', 'healthy']);
		expect(observed).toContainEqual(['healthy', 'healthy']);
		expect(repairs).toBe(1);
	});

	it('uses snake_case physical CHECK names for a camelCase owned assertion', async () => {
		const freshSchema = `converge_owned_casing_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const desired = model([
			{
				name: 'userProfiles',
				columns: [{ name: 'scoreValue', type: 'integer', nullable: false }],
				primaryKey: 'scoreValue',
				foreignKeys: [],
				indexes: [],
				checkConstraints: [
					{ name: 'scoreIsValid', expression: 'score_value > 0' },
				],
			},
		]);
		let owned: OwnedCheckInspection | undefined;
		const steps = [
			{
				kind: 'assert' as const,
				id: 'profile-score-check',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: 'userProfiles', name: 'scoreIsValid' }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					inspected: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					owned = inspected;
					return inspected.checks[0]?.state === 'healthy'
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: async (
					tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					const check = owned.checks[0];
					if (!check) throw new Error('apply did not receive the owned CHECK');
					await tx.query(
						`ALTER TABLE "${check.physicalTable}" DROP CONSTRAINT IF EXISTS "${check.physicalName}"`,
					);
					await tx.query(
						`ALTER TABLE "${check.physicalTable}" ADD CONSTRAINT "${check.physicalName}" CHECK (score_value > 0)`,
					);
				},
			},
		];
		await createSchema(freshSchema);
		try {
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					initialize: 'pristine',
					dbCasing: 'snake_case',
					steps,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			expect(owned?.checks).toEqual([
				expect.objectContaining({
					physicalTable: 'user_profiles',
					physicalName: 'score_is_valid',
					state: 'healthy',
				}),
			]);
			await pool.query(
				`ALTER TABLE "${freshSchema}".user_profiles DROP CONSTRAINT score_is_valid`,
			);
			await expect(
				migratePgInternal(pool, desired, {
					schema: freshSchema,
					dbCasing: 'snake_case',
					steps,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
		} finally {
			await dropSchema(freshSchema);
		}
	});

	it('sets the target schema before rendering an owned CHECK for inspect', async () => {
		const targetSchema = `converge_owned_render_path_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const pool = await getTestPool();
		const desired = model([
			{
				...table('scores', false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: 'scores_check', expression: 'score > 0' }],
			},
		]);
		let renderedSchema: string | undefined;
		const steps = [
			{
				kind: 'assert' as const,
				id: 'scores-check',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { checks: [{ table: 'scores', name: 'scores_check' }] },
				inspect: async (
					tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					renderedSchema = (
						await tx.query<{ readonly schema: string }>(
							'SELECT pg_catalog.current_schema() AS schema',
						)
					).rows[0]?.schema;
					return owned.checks[0]?.state === 'healthy'
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(
						'ALTER TABLE scores ADD CONSTRAINT scores_check CHECK (score > 0)',
					);
				},
			},
		];
		await createSchema(targetSchema);
		try {
			await migratePgInternal(pool, desired, {
				schema: targetSchema,
				initialize: 'pristine',
				steps,
			});
			renderedSchema = undefined;
			await expect(
				migratePgInternal(pool, desired, { schema: targetSchema, steps }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			expect(renderedSchema).toBe(targetSchema);
		} finally {
			await dropSchema(targetSchema);
		}
	});

	it('rolls back an assert when its post-apply owned-CHECK rendering hits the step lock timeout', async () => {
		const pool = await getTestPool();
		const lockPool = new pg.Pool({
			connectionString: process.env.DATABASE_URL!,
		});
		const name = `owned_render_lock_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const checkName = `${name}_check`;
		const effectTable = `${name}_effect`;
		const sideTable = `${name}_side`;
		const id = `${name}-assert`;
		const base = model([
			{
				...table(name, false),
				columns: [{ name: 'score', type: 'integer', nullable: false }],
				primaryKey: 'score',
				checkConstraints: [{ name: checkName, expression: 'score > 0' }],
			},
		]);
		const desired = model([
			...base.tables.values(),
			...model([table(sideTable, false)]).tables.values(),
		]);
		let lockClient: pg.PoolClient | undefined;
		let inspectCalls = 0;
		let repairRan = false;
		const steps = [
			{
				kind: 'assert' as const,
				id,
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				lockTimeoutMs: 25,
				owns: { checks: [{ table: name, name: checkName }] },
				inspect: async (
					_tx: PgApplicationStepTx,
					owned: OwnedCheckInspection = emptyOwnedCheckInspection,
				) => {
					inspectCalls++;
					if (inspectCalls === 1) {
						lockClient = await lockPool.connect();
						await lockClient.query('BEGIN');
						await lockClient.query(
							`LOCK TABLE "${schema}"."${name}" IN ACCESS EXCLUSIVE MODE`,
						);
						return 'unhealthy' as const;
					}
					return owned.checks[0]?.state === 'healthy'
						? ('healthy' as const)
						: ('unhealthy' as const);
				},
				apply: async (tx: PgApplicationStepTx) => {
					await tx.query(`CREATE TABLE "${effectTable}" (id integer)`);
					repairRan = true;
				},
			},
		];
		try {
			await migratePgInternal(pool, base, { schema, initialize: 'pristine' });
			await expect(
				migratePgInternal(pool, desired, { schema, steps }),
			).rejects.toMatchObject({
				refusal: 'application-step-failed',
				changes: expect.any(Array),
				detail: expect.stringContaining(`application step ${id}: 55P03 `),
				cause: { code: '55P03' },
			});
			expect(repairRan).toBe(true);
			await expect(
				pool.query<{ readonly event_kind: string }>(
					`SELECT event_kind FROM "${schema}".dbsp_ledger_event WHERE planned_claim_key = $1 AND event_kind IN ('intent', 'observed')`,
					[id],
				),
			).resolves.toMatchObject({ rows: [] });
			await expect(
				pool.query('SELECT pg_catalog.to_regclass($1) AS relation', [
					`${schema}.${effectTable}`,
				]),
			).resolves.toMatchObject({ rows: [{ relation: null }] });
		} finally {
			try {
				if (lockClient) await lockClient.query('ROLLBACK');
			} finally {
				lockClient?.release();
				await lockPool.end();
			}
		}
	});

	describe('index records and removals', () => {
		const withoutSynthetic = () => model([symbolsTable([bodyHash])]);
		const withBoth = () => model([symbolsTable([synthetic, bodyHash])]);

		it.each([
			{
				suffix: '_id',
				applied: ['adopt_table', 'adopt_table'],
				records: [],
			},
			{
				suffix: '',
				applied: ['adopt_table', 'adopt_table', 'adopt_index', 'adopt_index'],
				records: ['adopt-intent', 'adopt'],
			},
		])(
			'adopts a table with two lookups with suffix "$suffix" (#1718)',
			async ({ suffix, applied, records }) => {
				const target = await indexSchema();
				const pool = await getTestPool();
				const physical = createPgPhysicalModel({
					mode: 'logical',
					schema: target,
					model: defineSchema(
						{
							parents: { id: { type: 'integer', primaryKey: true } },
							children: {
								id: { type: 'integer', primaryKey: true },
								parent_id: ref('parents', {
									as: 'parent',
									onDelete: 'CASCADE',
								}),
								guardian_id: ref('parents', {
									as: 'guardian',
									onDelete: 'CASCADE',
								}),
							},
						},
						{
							children: {
								indexes: [
									{ name: 'idx_children_parent', columns: ['parent_id'] },
									{ name: 'idx_children_guardian', columns: ['guardian_id'] },
								],
							},
						},
					).model,
				});
				await pool.query(`
				CREATE TABLE "${target}".parents (id integer PRIMARY KEY);
				CREATE TABLE "${target}".children (
					id integer PRIMARY KEY,
					parent_id integer NOT NULL REFERENCES "${target}".parents(id) ON DELETE CASCADE,
					guardian_id integer NOT NULL REFERENCES "${target}".parents(id) ON DELETE CASCADE
				);
				CREATE INDEX "idx_children_parent${suffix}" ON "${target}".children (parent_id);
				CREATE INDEX "idx_children_guardian${suffix}" ON "${target}".children (guardian_id);
				INSERT INTO "${target}".parents VALUES (1), (3);
				INSERT INTO "${target}".children VALUES (2,1,3);
			`);
				const indexes = async () =>
					(
						await pool.query(
							`SELECT c.oid::text AS oid, c.relname AS name, pg_get_indexdef(c.oid) AS definition
						FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
						WHERE i.indrelid = $1::regclass ORDER BY c.relname`,
							[`${target}.children`],
						)
					).rows;
				const before = await indexes();
				expect(before.map(({ name }) => name)).toEqual([
					'children_pkey',
					`idx_children_guardian${suffix}`,
					`idx_children_parent${suffix}`,
				]);
				await expect(
					migratePg(pool, { physical }, { initialize: 'adopt-existing' }),
				).resolves.toEqual({ kind: 'applied', applied });
				expect(await indexes()).toEqual(before);
				await expect(
					pool.query(`SELECT * FROM "${target}".children`),
				).resolves.toMatchObject({
					rows: [{ id: 2, parent_id: 1, guardian_id: 3 }],
				});
				for (const name of ['idx_children_guardian', 'idx_children_parent']) {
					expect(
						(await indexEvents(target, name)).map((event) => event.event_kind),
					).toEqual(records);
					expect(await indexEvents(target, `${name}_id`)).toEqual([]);
				}
			},
		);

		it('refuses a constraint-backed historical lookup during adoption (#1718)', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: defineSchema(
					{
						parents: { id: { type: 'integer', primaryKey: true } },
						children: {
							id: { type: 'integer', primaryKey: true },
							parent_id: ref('parents', { onDelete: 'CASCADE' }),
						},
					},
					{
						children: {
							indexes: [{ name: 'by_parent', columns: ['parent_id'] }],
						},
					},
				).model,
			});
			await pool.query(`
				CREATE TABLE "${target}".parents (id integer PRIMARY KEY);
				CREATE TABLE "${target}".children (
					id integer PRIMARY KEY,
					parent_id integer NOT NULL REFERENCES "${target}".parents(id) ON DELETE CASCADE,
					CONSTRAINT idx_children_parent_id EXCLUDE USING btree (parent_id WITH =)
				);
				INSERT INTO "${target}".parents VALUES (1);
				INSERT INTO "${target}".children VALUES (2,1);
			`);
			const historical = await liveIndexOid(target, 'idx_children_parent_id');
			expect(historical).not.toBeNull();
			await expect(
				pool.query(`INSERT INTO "${target}".children VALUES (3,1)`),
			).rejects.toMatchObject({ code: '23P01' });
			await expect(
				migratePg(pool, { physical }, { initialize: 'adopt-existing' }),
			).rejects.toMatchObject({
				refusal: 'adoption-refused',
				changes: [
					{
						kind: 'create_index',
						table: 'children',
						index: 'by_parent',
						details: 'Create index on (parent_id)',
					},
				],
			});
			expect(await liveIndexOid(target, 'idx_children_parent_id')).toBe(
				historical,
			);
			expect(await liveIndexOid(target, 'by_parent')).toBeNull();
			await expect(
				pool.query(`SELECT * FROM "${target}".children`),
			).resolves.toMatchObject({ rows: [{ id: 2, parent_id: 1 }] });
		});

		it('distinguishes an adopted index record from its table declaration (#1718)', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: defineSchema(
					{
						parents: { id: { type: 'integer', primaryKey: true } },
						children: {
							id: { type: 'integer', primaryKey: true },
							parent_id: ref('parents', { onDelete: 'CASCADE' }),
						},
					},
					{
						children: {
							indexes: [{ name: 'by_parent', columns: ['parent_id'] }],
						},
					},
				).model,
			});
			await pool.query(`
				CREATE TABLE "${target}".parents (id integer PRIMARY KEY);
				CREATE TABLE "${target}".children (
					id integer PRIMARY KEY,
					parent_id integer NOT NULL REFERENCES "${target}".parents(id) ON DELETE CASCADE
				);
				CREATE INDEX idx_children_parent_id ON "${target}".children (parent_id);
				CREATE INDEX by_parent ON "${target}".children (parent_id);
				INSERT INTO "${target}".parents VALUES (1);
				INSERT INTO "${target}".children VALUES (2,1);
			`);
			await expect(
				migratePg(pool, { physical }, { initialize: 'adopt-existing' }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_table', 'adopt_index'],
			});
			const events = await indexEvents(target, 'by_parent');
			expect(events.map(({ event_kind }) => event_kind)).toEqual([
				'adopt-intent',
				'adopt',
			]);
			await pool.query(`DROP INDEX "${target}".by_parent`);
			const historical = await liveIndexOid(target, 'idx_children_parent_id');
			expect(historical).not.toBeNull();
			const check = () =>
				migratePg(
					pool,
					{ physical, existingTableIndexes: 'build-in-transaction' },
					{ mode: 'check' },
				);
			await expect(check()).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'create_index',
						table: 'children',
						address: { kind: 'index', name: 'by_parent' },
					},
				],
			});
			expect(await indexEvents(target, 'by_parent')).toEqual(events);
			expect(await liveIndexOid(target, 'by_parent')).toBeNull();

			await deleteIndexChain(target, 'by_parent');
			await expect(
				pool.query(
					`SELECT declared #> '{shape,indexes}' AS indexes
				FROM "${target}".dbsp_ledger_event WHERE address_kind = 'table'
				  AND address_name = 'children' AND event_kind = 'adopt-intent'`,
				),
			).resolves.toMatchObject({
				rows: [
					{
						indexes: [
							{ name: 'by_parent', unique: false, columns: ['parent_id'] },
						],
					},
				],
			});
			const count = await eventCount(target);
			await expect(check()).resolves.toEqual({ kind: 'no-drift' });
			expect(await indexEvents(target, 'by_parent')).toEqual([]);
			expect(await eventCount(target)).toBe(count);
			expect(await liveIndexOid(target, 'by_parent')).toBeNull();
			expect(await liveIndexOid(target, 'idx_children_parent_id')).toBe(
				historical,
			);
			await expect(
				pool.query(`SELECT * FROM "${target}".children`),
			).resolves.toMatchObject({ rows: [{ id: 2, parent_id: 1 }] });
		});

		it('drops a managed partial index the model no longer declares, then reports no drift', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const before = await eventCount(target);
			const oid = await liveIndexOid(target, synthetic.name);
			const checked = await migratePgInternal(pool, withoutSynthetic(), {
				schema: target,
				mode: 'check',
			});
			expect(checked).toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'drop_index',
						table: 'symbols',
						address: { kind: 'index', name: synthetic.name },
					},
				],
			});
			if (checked.kind === 'would-apply') expect(checked.steps).toHaveLength(1);
			expect(await eventCount(target)).toBe(before);
			expect(await liveIndexOid(target, synthetic.name)).toBe(oid);

			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
			expect(await liveIndexOid(target, synthetic.name)).toBeNull();
			expect(await liveIndexOid(target, bodyHash.name)).not.toBeNull();
			const events = await indexEvents(target, synthetic.name);
			expect(events.map((event) => event.event_kind).sort()).toEqual(
				['absent', 'intent', 'observed', 'retire-intent'].sort(),
			);
			const retire = events.find(
				(event) => event.event_kind === 'retire-intent',
			);
			const absent = events.find((event) => event.event_kind === 'absent');
			expect(retire?.at).toBe(absent?.at);

			await expect(
				migratePgInternal(pool, withoutSynthetic(), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		});

		it('drops a managed index the same way under adopt-existing', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, withoutSynthetic(), {
					schema: target,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
			expect(await liveIndexOid(target, synthetic.name)).toBeNull();
		});

		it('bounds an index removal by lock_timeout and leaves no claim behind', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const before = await indexEvents(target, synthetic.name);
			const holder = await holdSymbols(target);
			try {
				const started = Date.now();
				await expect(
					migratePgInternal(pool, withoutSynthetic(), { schema: target }),
				).rejects.toMatchObject({ refusal: 'execution-refused' });
				const elapsed = Date.now() - started;
				expect(elapsed).toBeGreaterThanOrEqual(4500);
				expect(elapsed).toBeLessThanOrEqual(15000);
			} finally {
				await holder.query('ROLLBACK');
				await holder.end();
			}
			expect(await liveIndexOid(target, synthetic.name)).not.toBeNull();
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
			expect(await reservationCount(target)).toBe(0);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
		}, 60_000);

		it('keeps a committed index record when the removal after it times out', async () => {
			const target = await prePortSymbols();
			const pool = await getTestPool();
			const checked = await migratePgInternal(pool, withoutSynthetic(), {
				schema: target,
				mode: 'check',
			});
			if (checked.kind !== 'would-apply') throw new Error(checked.kind);
			const [adopt, drop] = checked.steps as readonly {
				readonly stepKey: string;
			}[];
			const holder = await holdSymbols(target);
			let result: unknown;
			try {
				result = await migratePgInternal(pool, withoutSynthetic(), {
					schema: target,
				});
			} finally {
				await holder.query('ROLLBACK');
				await holder.end();
			}
			expect(result).toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: [adopt!.stepKey],
				notStartedStepKeys: [drop!.stepKey],
			});
			expect(
				(await indexEvents(target, synthetic.name)).map(
					(event) => event.event_kind,
				),
			).toEqual(['adopt-intent', 'adopt']);
			expect(await reservationCount(target)).toBe(0);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
		}, 60_000);

		it('records every declared index of a table it adopts under adopt-existing', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query(createSymbolsSql(target));
			await pool.query(createSyntheticSql(target));
			await pool.query(createBodyHashSql(target));
			await expect(
				migratePgInternal(pool, withBoth(), {
					schema: target,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_index', 'adopt_index'],
			});
			for (const index of [synthetic, bodyHash]) {
				const events = await indexEvents(target, index.name);
				expect(events.map((event) => event.event_kind)).toEqual([
					'adopt-intent',
					'adopt',
				]);
				expect(events[0]!.declared).toMatchObject({ name: index.name });
				expect(events[1]!.catalogue_identity?.value.oid).toBe(
					await liveIndexOid(target, index.name),
				);
				expect(events[1]!.observed).not.toBeNull();
				expect(events[0]!.at).toBe(events[1]!.at);
				const chain = await readPgLedgerAddressChain(
					pool,
					{ scope: 'schema', schema: target },
					{
						scope: 'schema',
						engine: 'postgresql',
						database: await database(),
						schema: target,
						kind: 'index',
						name: index.name,
						parent: {
							engine: 'postgresql',
							database: await database(),
							schema: target,
							kind: 'table',
							name: 'symbols',
						},
					} as LedgerAddress,
				);
				expect(projectLedgerChain(chain)).toMatchObject({
					kind: 'projected-ledger-chain',
					stableState: 'managed',
				});
			}
			await expect(
				migratePgInternal(pool, withBoth(), {
					schema: target,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		});

		it('records the declared indexes of a table marked adopt: true', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query(createSymbolsSql(target));
			await pool.query(createSyntheticSql(target));
			await pool.query(createBodyHashSql(target));
			await runPreflight([target], { writeAdoptionFile: async () => {} });
			await expect(
				migratePgInternal(
					pool,
					model([symbolsTable([synthetic, bodyHash], { adopt: true })]),
					{ schema: target },
				),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_table', 'adopt_index', 'adopt_index'],
			});
		});

		it('backfills a declared index of an install adopted before index records', async () => {
			const target = await prePortSymbols();
			const pool = await getTestPool();
			const before = await eventCount(target);
			const checked = await migratePgInternal(pool, withBoth(), {
				schema: target,
				mode: 'check',
			});
			expect(checked).toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'adopt_index',
						table: 'symbols',
						details: `Adopt index ${synthetic.name}`,
						address: { kind: 'index', name: synthetic.name },
						dependencyOrder: [],
					},
				],
			});
			if (checked.kind === 'would-apply') expect(checked.steps).toHaveLength(1);
			expect(await eventCount(target)).toBe(before);
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
			const events = await indexEvents(target, synthetic.name);
			expect(events.map((event) => event.event_kind)).toEqual([
				'adopt-intent',
				'adopt',
			]);
			expect(events[1]!.catalogue_identity?.value.oid).toBe(
				await liveIndexOid(target, synthetic.name),
			);
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		});

		it('backfills then drops an undeclared index of an install adopted before index records, in one call', async () => {
			const target = await prePortSymbols();
			const pool = await getTestPool();
			const checked = await migratePgInternal(pool, withoutSynthetic(), {
				schema: target,
				mode: 'check',
			});
			expect(checked.kind).toBe('would-apply');
			if (checked.kind !== 'would-apply') return;
			expect(checked.steps.map((step) => step.kind)).toEqual([
				'adopt_index',
				'drop_index',
			]);
			const [adopt, drop] = checked.steps as readonly {
				readonly stepKey: string;
				readonly dependencyOrder: readonly string[];
			}[];
			expect(drop!.dependencyOrder).toContain(adopt!.stepKey);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_index', 'drop_index'],
			});
			expect(await liveIndexOid(target, synthetic.name)).toBeNull();
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		});

		it('orders table adoptions, index adoptions, removals and additions in one call', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const quiet = { name: 'idx_symbols_quiet', columns: ['title'] };
			await pool.query(createSymbolsSql(target));
			await pool.query(createSyntheticSql(target));
			await pool.query(createBodyHashSql(target));
			await pool.query(
				`CREATE INDEX idx_symbols_quiet ON "${target}".symbols (title)`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([symbolsTable([synthetic, bodyHash, quiet])]),
					{
						schema: target,
						initialize: 'adopt-existing',
					},
				),
			).resolves.toMatchObject({ kind: 'applied' });
			await deleteIndexChain(target, synthetic.name);
			await pool.query(
				`CREATE TABLE "${target}".a_new (id integer NOT NULL PRIMARY KEY, code integer NOT NULL); CREATE INDEX idx_a_new_code ON "${target}".a_new (code)`,
			);
			const aNew = {
				name: 'a_new',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'code', type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'idx_a_new_code', columns: ['code'] }],
			} satisfies TableIR;
			const desired = model([
				aNew,
				symbolsTable([synthetic, bodyHash], {
					columns: [
						...symbolsTable([]).columns,
						{
							name: 'extra',
							type: 'string',
							nullable: true,
							originalDbType: 'text',
						},
					],
				}),
			]);
			const checked = await migratePgInternal(pool, desired, {
				schema: target,
				initialize: 'adopt-existing',
				mode: 'check',
			});
			expect(checked.kind).toBe('would-apply');
			if (checked.kind !== 'would-apply') return;
			const steps = checked.steps as readonly {
				readonly kind: string;
				readonly stepKey: string;
				readonly dependencyOrder: readonly string[];
				readonly address: { readonly name: string };
			}[];
			expect(steps.map((step) => [step.kind, step.address.name])).toEqual([
				['adopt_table', 'a_new'],
				['adopt_index', 'idx_a_new_code'],
				['adopt_index', synthetic.name],
				['drop_index', 'idx_symbols_quiet'],
				['add_column', 'extra'],
			]);
			expect(steps[1]!.dependencyOrder).toContain(steps[0]!.stepKey);
			await expect(
				migratePgInternal(pool, desired, {
					schema: target,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: [
					'adopt_table',
					'adopt_index',
					'adopt_index',
					'drop_index',
					'add_column',
				],
			});
		});

		it('rolls back an index adoption whose index vanished after planning, writing nothing', async () => {
			const target = await prePortSymbols();
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, withBoth(), {
					schema: target,
					steps: [
						beforeDdl(
							'drop-synthetic',
							`DROP INDEX "${target}".${synthetic.name}`,
						),
					],
				}),
			).rejects.toMatchObject({
				refusal: 'adoption-refused',
				detail: expect.stringContaining('no live index has its name any more'),
			});
			expect(await indexEvents(target, synthetic.name)).toEqual([]);
			expect(await reservationCount(target)).toBe(0);
		});

		it('records an adopted index recreated identically before its backfill, then drops it on removal', async () => {
			const target = await prePortSymbols();
			const pool = await getTestPool();
			const original = await liveIndexOid(target, synthetic.name);
			await pool.query(`DROP INDEX "${target}".${synthetic.name}`);
			await pool.query(createSyntheticSql(target));
			const recreated = await liveIndexOid(target, synthetic.name);
			expect(recreated).not.toBe(original);
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
			expect(
				(await indexEvents(target, synthetic.name))[1]!.catalogue_identity
					?.value.oid,
			).toBe(recreated);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
		});

		it('drops a managed index even when it is invalid', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			await pool.query(
				`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${target}".${synthetic.name}'::regclass`,
			);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
		});

		it('backfills a declared index with no record on a converge-created table', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			await deleteIndexChain(target, bodyHash.name);
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
		});

		it('refuses a removal whose index was recreated by an application step after planning', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const before = await indexEvents(target, synthetic.name);
			const original = await liveIndexOid(target, synthetic.name);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), {
					schema: target,
					steps: [
						beforeDdl(
							'recreate-synthetic',
							`DROP INDEX "${target}".${synthetic.name}`,
							createSyntheticSql(target),
						),
					],
				}),
			).rejects.toMatchObject({ refusal: 'execution-refused' });
			const recreated = await liveIndexOid(target, synthetic.name);
			expect(recreated).not.toBeNull();
			expect(recreated).not.toBe(original);
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
			expect(await reservationCount(target)).toBe(0);
		});

		it('refuses a removal whose index definition an application step changed after planning', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const before = await indexEvents(target, synthetic.name);
			const original = await liveIndexOid(target, synthetic.name);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), {
					schema: target,
					steps: [
						beforeDdl(
							'refill-synthetic',
							`ALTER INDEX "${target}".${synthetic.name} SET (fillfactor = 50)`,
						),
					],
				}),
			).rejects.toMatchObject({
				refusal: 'execution-refused',
				detail: expect.stringContaining(
					`index removal for ${synthetic.name} refuses: its definition changed after planning`,
				),
			});
			expect(await liveIndexOid(target, synthetic.name)).toBe(original);
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
			expect(await reservationCount(target)).toBe(0);
		});

		it('escapes the name of a foreign key created after planning in the removal detail', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const parentOnly = (indexes: TableIR['indexes']) =>
				model([
					{
						name: 'parent',
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							{ name: 'code', type: 'integer', nullable: false },
						],
						primaryKey: 'id',
						foreignKeys: [],
						indexes,
					},
				]);
			await migratePgInternal(pool, parentOnly([parentCode]), {
				schema: target,
				initialize: 'pristine',
			});
			const refusal = await migratePgInternal(pool, parentOnly([]), {
				schema: target,
				steps: [
					beforeDdl(
						'outsider-fk',
						`CREATE TABLE "${target}".outsider (id integer PRIMARY KEY, parent_code integer, CONSTRAINT "fk_line\nbreak" FOREIGN KEY (parent_code) REFERENCES "${target}".parent (code))`,
					),
				],
			}).then(
				() => undefined,
				(error: unknown) => error as { refusal?: string; detail?: string },
			);
			expect(refusal?.refusal).toBe('execution-refused');
			expect(refusal?.detail).toContain('fk_line\\nbreak');
			expect(refusal?.detail).not.toContain('\n');
		});

		it('rolls back a removal whose DROP fails inside its statement', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const before = await indexEvents(target, synthetic.name);
			const trigger = `block_${target}`;
			await pool.query(
				`CREATE FUNCTION "${target}".block_drop() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger_dropped_objects() WHERE object_identity = '${target}.${synthetic.name}') THEN RAISE EXCEPTION 'drop blocked'; END IF; END $$`,
			);
			await pool.query(
				`CREATE EVENT TRIGGER "${trigger}" ON sql_drop EXECUTE FUNCTION "${target}".block_drop()`,
			);
			try {
				await expect(
					migratePgInternal(pool, withoutSynthetic(), { schema: target }),
				).rejects.toMatchObject({ refusal: 'execution-refused' });
			} finally {
				await pool.query(`DROP EVENT TRIGGER "${trigger}"`);
			}
			expect(await liveIndexOid(target, synthetic.name)).not.toBeNull();
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
			expect(await reservationCount(target)).toBe(0);
		});

		it('drops a managed unique index no constraint depends on', async () => {
			const unique = {
				name: 'idx_symbols_title',
				columns: ['title'],
				unique: true,
			};
			const target = await createdSymbols([bodyHash, unique]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
					schema: target,
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
			expect(await liveIndexOid(target, unique.name)).toBeNull();
		});

		it('drops a unique index while a foreign key keeps using another one on the same column', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const parent = (indexes: TableIR['indexes']): TableIR => ({
				name: 'parent',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'code', type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes,
			});
			const child: TableIR = {
				name: 'child',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'parent_code', type: 'integer', nullable: true },
				],
				primaryKey: 'id',
				indexes: [{ name: 'idx_child_parent_code', columns: ['parent_code'] }],
				foreignKeys: [
					{
						name: 'fk_child_parent_code',
						columns: ['parent_code'],
						references: { table: 'parent', columns: ['code'] },
					},
				],
			};
			const first = { name: 'a_parent_code', columns: ['code'], unique: true };
			const second = { name: 'z_parent_code', columns: ['code'], unique: true };
			await expect(
				migratePgInternal(pool, model([parent([first, second]), child]), {
					schema: target,
					initialize: 'pristine',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			const referenced = (
				await pool.query<{ readonly index: string }>(
					`SELECT constraint_item.conindid::regclass::text AS index FROM pg_catalog.pg_constraint constraint_item WHERE constraint_item.conname = 'fk_child_parent_code' AND constraint_item.connamespace = $1::regnamespace`,
					[target],
				)
			).rows[0]!.index;
			expect(referenced).toContain(first.name);
			await expect(
				migratePgInternal(pool, model([parent([first]), child]), {
					schema: target,
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
			expect(await liveIndexOid(target, second.name)).toBeNull();
			expect(await liveIndexOid(target, first.name)).not.toBeNull();
		});

		it('records only the still-declared index when an index named at adoption was dropped by hand', async () => {
			const target = await prePortSymbols([synthetic.name, bodyHash.name]);
			const pool = await getTestPool();
			await pool.query(`DROP INDEX "${target}".${bodyHash.name}`);
			const declaredOnly = model([symbolsTable([synthetic])]);
			await expect(
				migratePgInternal(pool, declaredOnly, { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
			expect(await indexEvents(target, bodyHash.name)).toEqual([]);
			await expect(
				migratePgInternal(pool, declaredOnly, { schema: target }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		});

		it('keeps refusing a declared index dropped by hand, as today', async () => {
			const target = await createdSymbols([bodyHash]);
			const pool = await getTestPool();
			await pool.query(`DROP INDEX "${target}".${bodyHash.name}`);
			await expect(
				migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
					schema: target,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change create_index',
			});
		});

		it('defers an assert when a backfill is the only work', async () => {
			const target = await prePortSymbols();
			const pool = await getTestPool();
			const assert = {
				kind: 'assert' as const,
				id: 'healthy-assert',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				inspect: async () => 'healthy' as const,
				apply: async () => undefined,
			};
			await expect(
				migratePgInternal(pool, withBoth(), {
					schema: target,
					mode: 'check',
					steps: [assert],
				}),
			).resolves.toMatchObject({
				kind: 'would-apply',
				steps: [
					expect.objectContaining({ kind: 'adopt_index' }),
					expect.objectContaining({
						kind: 'application-step',
						id: 'healthy-assert',
						inspected: false,
					}),
				],
			});
		});

		it('keeps the first index adoption when a later one fails', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const first = { name: 'idx_symbols_a_first', columns: ['file_id'] };
			const second = { name: 'idx_symbols_z_second', columns: ['body_hash'] };
			await pool.query(createSymbolsSql(target));
			await pool.query(
				`CREATE INDEX ${first.name} ON "${target}".symbols (file_id); CREATE INDEX ${second.name} ON "${target}".symbols (body_hash)`,
			);
			const desired = model([symbolsTable([second, first])]);
			await migratePgInternal(pool, desired, {
				schema: target,
				initialize: 'adopt-existing',
			});
			await deleteIndexChain(target, first.name);
			await deleteIndexChain(target, second.name);
			const result = await migratePgInternal(pool, desired, {
				schema: target,
				steps: [
					beforeDdl('drop-second', `DROP INDEX "${target}".${second.name}`),
				],
			});
			expect(result).toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: [expect.stringMatching(/index-adoption$/)],
			});
			expect(
				(await indexEvents(target, first.name)).map(
					(event) => event.event_kind,
				),
			).toEqual(['adopt-intent', 'adopt']);
			expect(await indexEvents(target, second.name)).toEqual([]);
		});

		it('refuses to drop a hand-made index on a converge-created table', async () => {
			const target = await createdSymbols([bodyHash]);
			const pool = await getTestPool();
			await pool.query(`CREATE INDEX hand_made ON "${target}".symbols (title)`);
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
						schema: target,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unmanaged-object',
					detail:
						'converge refuses drop_index hand_made on symbols: dbsp does not manage it',
				});
			expect(await liveIndexOid(target, 'hand_made')).not.toBeNull();
			expect(await indexEvents(target, 'hand_made')).toEqual([]);
		});

		it('handles an adopted index whose definition changed by hand', async () => {
			const otherSynthetic = {
				...synthetic,
				where: "body_hash LIKE 'other-%'",
			};
			const pool = await getTestPool();
			const changed = async () => {
				const target = await prePortSymbols();
				await pool.query(`DROP INDEX "${target}".${synthetic.name}`);
				await pool.query(
					`CREATE INDEX ${synthetic.name} ON "${target}".symbols (file_id) WHERE body_hash LIKE 'other-%'`,
				);
				return target;
			};
			const matched = await changed();
			await expect(
				migratePgInternal(
					pool,
					model([symbolsTable([otherSynthetic, bodyHash])]),
					{
						schema: matched,
					},
				),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });

			const drifted = await changed();
			await expect(
				migratePgInternal(pool, withBoth(), { schema: drifted }),
			).rejects.toMatchObject({ refusal: 'unsupported-change' });
			expect(await indexEvents(drifted, synthetic.name)).toEqual([]);

			const removed = await changed();
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, withoutSynthetic(), {
						schema: removed,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unmanaged-object',
					detail: `converge refuses drop_index ${synthetic.name} on symbols: dbsp does not manage it: its definition differs from the one recorded when the table was adopted`,
				});
			expect(await liveIndexOid(removed, synthetic.name)).not.toBeNull();
			expect(await indexEvents(removed, synthetic.name)).toEqual([]);
		});

		it('refuses to drop an adopted index recreated with another collation', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const titled = { name: 'idx_symbols_title', columns: ['title'] };
			await pool.query(createSymbolsSql(target));
			await pool.query(
				`CREATE INDEX ${titled.name} ON "${target}".symbols (title)`,
			);
			await migratePgInternal(pool, model([symbolsTable([titled])]), {
				schema: target,
				initialize: 'adopt-existing',
			});
			await deleteIndexChain(target, titled.name);
			await pool.query(`DROP INDEX "${target}".${titled.name}`);
			await pool.query(
				`CREATE INDEX ${titled.name} ON "${target}".symbols (title COLLATE "C")`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('its definition differs'),
			});
			expect(await liveIndexOid(target, titled.name)).not.toBeNull();
			expect(await indexEvents(target, titled.name)).toEqual([]);
		});

		it('refuses to drop an adopted trigram index recreated with other operator-class parameters', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
			const trigram = {
				name: 'idx_symbols_title_trgm',
				columns: ['title'],
				method: 'gist',
				opclass: { title: 'gist_trgm_ops' },
			};
			await pool.query(createSymbolsSql(target));
			await pool.query(
				`CREATE INDEX ${trigram.name} ON "${target}".symbols USING gist (title gist_trgm_ops)`,
			);
			await migratePgInternal(pool, model([symbolsTable([trigram])]), {
				schema: target,
				initialize: 'adopt-existing',
			});
			await deleteIndexChain(target, trigram.name);
			await pool.query(`DROP INDEX "${target}".${trigram.name}`);
			await pool.query(
				`CREATE INDEX ${trigram.name} ON "${target}".symbols USING gist (title gist_trgm_ops(siglen=32))`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('its definition differs'),
			});
		});

		it('does not record or drop two adopted indexes whose definitions were swapped', async () => {
			const pool = await getTestPool();
			const first = { name: 'a_ix', columns: ['file_id'] };
			const second = { name: 'z_ix', columns: ['body_hash'] };
			const swapped = async () => {
				const target = await indexSchema();
				await pool.query(createSymbolsSql(target));
				await pool.query(
					`CREATE INDEX a_ix ON "${target}".symbols (file_id); CREATE INDEX z_ix ON "${target}".symbols (body_hash)`,
				);
				await migratePgInternal(pool, model([symbolsTable([first, second])]), {
					schema: target,
					initialize: 'adopt-existing',
				});
				await deleteIndexChain(target, 'a_ix');
				await deleteIndexChain(target, 'z_ix');
				await pool.query(
					`DROP INDEX "${target}".a_ix; DROP INDEX "${target}".z_ix; CREATE INDEX a_ix ON "${target}".symbols (body_hash); CREATE INDEX z_ix ON "${target}".symbols (file_id)`,
				);
				return target;
			};
			const declared = await swapped();
			await expect(
				migratePgInternal(pool, model([symbolsTable([first, second])]), {
					schema: declared,
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			expect(await indexEvents(declared, 'a_ix')).toEqual([]);

			const removed = await swapped();
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), { schema: removed }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail:
					'converge refuses drop_index a_ix on symbols: dbsp does not manage it: its definition differs from the one recorded when the table was adopted',
			});
			expect(await liveIndexOid(removed, 'a_ix')).not.toBeNull();
			expect(await liveIndexOid(removed, 'z_ix')).not.toBeNull();
			expect(await indexEvents(removed, 'a_ix')).toEqual([]);
			expect(await indexEvents(removed, 'z_ix')).toEqual([]);
		});

		it('refuses an invalid adopted declared index with its repair, and does not drop an undeclared one', async () => {
			const pool = await getTestPool();
			const unique = {
				name: 'idx_symbols_title_unique',
				columns: ['title'],
				unique: true,
			};
			const invalid = async () => {
				const target = await indexSchema();
				await pool.query(createSymbolsSql(target));
				await pool.query(
					`CREATE UNIQUE INDEX ${unique.name} ON "${target}".symbols (title)`,
				);
				await migratePgInternal(pool, model([symbolsTable([unique])]), {
					schema: target,
					initialize: 'adopt-existing',
				});
				await deleteIndexChain(target, unique.name);
				await pool.query(`DROP INDEX "${target}".${unique.name}`);
				await pool.query(
					`INSERT INTO "${target}".symbols VALUES (1, 1, NULL, 'same'), (2, 2, NULL, 'same')`,
				);
				await pool
					.query(
						`CREATE UNIQUE INDEX CONCURRENTLY ${unique.name} ON "${target}".symbols (title)`,
					)
					.catch(() => undefined);
				return target;
			};
			const declared = await invalid();
			const events = await eventCount(declared);
			for (const options of [{ mode: 'check' as const }, {}])
				await expect(
					Reflect.apply(migratePgInternal, undefined, [
						pool,
						model([symbolsTable([unique])]),
						{ schema: declared, ...options },
					]),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: invalidIndexDetail(declared, 'symbols', unique.name),
				});
			expect(await eventCount(declared)).toBe(events);
			expect(await indexEvents(declared, unique.name)).toEqual([]);

			const removed = await invalid();
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), { schema: removed }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining(
					'it is not valid (indisvalid, indisready or indislive is false)',
				),
			});
		});

		it('refuses to drop an index created by hand after its table was adopted', async () => {
			const target = await prePortSymbols([]);
			const pool = await getTestPool();
			await pool.query(`CREATE INDEX hand_made ON "${target}".symbols (title)`);
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining(
					'it is not named in the declaration recorded when the table was adopted',
				),
			});
			expect(await indexEvents(target, 'hand_made')).toEqual([]);
		});

		it('refuses a removal when the recorded adoption declaration holds an unnamed index entry', async () => {
			const target = await prePortSymbols([]);
			const pool = await getTestPool();
			await rewriteLedger(
				target,
				`UPDATE $EVENT SET declared = jsonb_set(declared, '{shape,indexes,1}', (declared #> '{shape,indexes,1}') - 'name') WHERE address_kind = 'table' AND event_kind = 'adopt-intent'`,
			);
			await pool.query(`CREATE INDEX hand_made ON "${target}".symbols (title)`);
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('holds an unnamed index entry'),
			});
		});

		it('neither records nor drops an index released with dbsp release', async () => {
			const pool = await getTestPool();
			const released = async () => {
				const target = await prePortSymbols();
				await migratePgInternal(pool, withBoth(), { schema: target });
				const databaseId = await database();
				await expect(
					releasePgManagedAddress({
						executor: pool,
						home: { scope: 'schema', schema: target },
						address: {
							scope: 'schema',
							engine: 'postgresql',
							database: databaseId,
							schema: target,
							kind: 'index',
							name: synthetic.name,
							parent: {
								engine: 'postgresql',
								database: databaseId,
								schema: target,
								kind: 'table',
								name: 'symbols',
							},
						} as LedgerAddress,
					}),
				).resolves.toMatchObject({ outcome: 'released' });
				return target;
			};
			const removed = await released();
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: removed }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('its ledger record was released'),
			});
			expect(await liveIndexOid(removed, synthetic.name)).not.toBeNull();

			const declared = await released();
			await expect(
				migratePgInternal(pool, withBoth(), { schema: declared }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
		});

		const fkModel = (parentIndexes: TableIR['indexes']) =>
			model([
				{
					name: 'parent',
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'code', type: 'integer', nullable: false },
					],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: parentIndexes,
				},
				{
					name: 'child',
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'parent_code', type: 'integer', nullable: true },
					],
					primaryKey: 'id',
					indexes: [
						{ name: 'idx_child_parent_code', columns: ['parent_code'] },
					],
					foreignKeys: [
						{
							name: 'fk_child_parent_code',
							columns: ['parent_code'],
							references: { table: 'parent', columns: ['code'] },
						},
					],
				},
			]);
		const parentCode = {
			name: 'uq_parent_code',
			columns: ['code'],
			unique: true,
		};

		it('refuses to drop a unique index a declared foreign key references', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await migratePgInternal(pool, fkModel([parentCode]), {
				schema: target,
				initialize: 'pristine',
			});
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, fkModel([]), {
						schema: target,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: `converge refuses drop_index ${parentCode.name}: constraint fk_child_parent_code on child depends on it`,
				});
		});

		const adoptedFkTables = async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".parent (id integer NOT NULL PRIMARY KEY, code integer NOT NULL); CREATE UNIQUE INDEX ${parentCode.name} ON "${target}".parent (code); CREATE TABLE "${target}".child (id integer NOT NULL PRIMARY KEY, parent_code integer, CONSTRAINT fk_child_parent_code FOREIGN KEY (parent_code) REFERENCES "${target}".parent (code)); CREATE INDEX idx_child_parent_code ON "${target}".child (parent_code)`,
			);
			await expect(
				migratePgInternal(pool, fkModel([parentCode]), {
					schema: target,
					initialize: 'adopt-existing',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await deleteIndexChain(target, parentCode.name);
			return target;
		};

		it('gives the foreign key reason for an unrecorded referenced index whose definition differs', async () => {
			const target = await adoptedFkTables();
			const pool = await getTestPool();
			await pool.query(
				`ALTER INDEX "${target}".${parentCode.name} SET (fillfactor = 70)`,
			);
			await expect(
				migratePgInternal(pool, fkModel([]), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: expect.stringContaining(
					'constraint fk_child_parent_code on child depends on it',
				),
			});
		});

		it('records a declared unique index that a declared foreign key references', async () => {
			const target = await adoptedFkTables();
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, fkModel([parentCode]), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
		});

		it('refuses to drop a unique index a hand-made foreign key references', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const parentOnly = (indexes: TableIR['indexes']) =>
				model([
					{
						name: 'parent',
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							{ name: 'code', type: 'integer', nullable: false },
						],
						primaryKey: 'id',
						foreignKeys: [],
						indexes,
					},
				]);
			await migratePgInternal(pool, parentOnly([parentCode]), {
				schema: target,
				initialize: 'pristine',
			});
			await pool.query(
				`CREATE TABLE "${target}".outsider (id integer PRIMARY KEY, parent_code integer REFERENCES "${target}".parent (code))`,
			);
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, parentOnly([]), {
						schema: target,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: expect.stringContaining('on outsider depends on it'),
				});
		});

		it('drops a withdrawn twin and keeps the declared index at its address', async () => {
			const first = { name: 'a_ix', columns: ['file_id'] };
			const second = { name: 'z_ix', columns: ['file_id'] };
			const target = await createdSymbols([first, second]);
			const pool = await getTestPool();
			expect(await liveIndexOid(target, 'a_ix')).not.toBeNull();
			const kept = await liveIndexOid(target, 'z_ix');
			expect(kept).not.toBeNull();
			await expect(
				migratePgInternal(pool, model([symbolsTable([second])]), {
					schema: target,
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['drop_index'],
			});
			expect(await liveIndexOid(target, 'a_ix')).toBeNull();
			expect(await liveIndexOid(target, 'z_ix')).toBe(kept);
		});

		it('keeps an unnamed declared index under its truncated name while dropping its twin', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const column = `c_${'x'.repeat(58)}`;
			const longTable = (indexes: TableIR['indexes']): TableIR => ({
				name: 'long_names',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: column, type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes,
			});
			const unnamed = { columns: [column] };
			const twin = { name: 'zz_twin', columns: [column] };
			await migratePgInternal(pool, model([longTable([unnamed, twin])]), {
				schema: target,
				initialize: 'pristine',
			});
			const truncated = (
				await pool.query<{ readonly name: string }>(
					`SELECT relname AS name FROM pg_catalog.pg_class WHERE relnamespace = $1::regnamespace AND relname LIKE 'idx_long_names_%'`,
					[target],
				)
			).rows[0]!.name;
			expect(Buffer.byteLength(truncated)).toBe(63);
			await expect(
				migratePgInternal(pool, model([longTable([unnamed])]), {
					schema: target,
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
			expect(await liveIndexOid(target, truncated)).not.toBeNull();
			expect(await liveIndexOid(target, 'zz_twin')).toBeNull();
		});

		it('drops an index whose table has an unrelated renamed declaration', async () => {
			const original = { name: 'a_ix', columns: ['file_id'] };
			const other = { name: 'q_ix', columns: ['body_hash'] };
			const target = await createdSymbols([original, other]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([symbolsTable([{ name: 'z_ix', columns: ['file_id'] }])]),
					{
						schema: target,
					},
				),
			).resolves.toEqual({ kind: 'applied', applied: ['drop_index'] });
			expect(await liveIndexOid(target, 'q_ix')).toBeNull();
		});

		it('refuses a removal whose kept twin vanished after planning', async () => {
			const first = { name: 'a_ix', columns: ['file_id'] };
			const second = { name: 'z_ix', columns: ['file_id'] };
			const target = await createdSymbols([first, second]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model([symbolsTable([first])]), {
					schema: target,
					steps: [beforeDdl('drop-kept', `DROP INDEX "${target}".a_ix`)],
				}),
			).rejects.toMatchObject({ refusal: 'execution-refused' });
			expect(await liveIndexOid(target, 'z_ix')).not.toBeNull();
		});

		it('leaves owned and external indexes out of index records and removals', async () => {
			const pool = await getTestPool();
			const owned = await prePortSymbols();
			await expect(
				migratePgInternal(pool, withBoth(), {
					schema: owned,
					steps: [
						{
							kind: 'assert' as const,
							id: 'synthetic-owner',
							digest: 'v1',
							phase: 'after-generated-ddl' as const,
							owns: { indexes: [{ table: 'symbols', name: synthetic.name }] },
							inspect: async () => 'healthy' as const,
							apply: async () => undefined,
						},
					],
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			expect(await indexEvents(owned, synthetic.name)).toEqual([]);

			const external = await prePortSymbols();
			await expect(
				migratePgInternal(pool, withoutSynthetic(), {
					schema: external,
					externalIndexes: [{ table: 'symbols', name: synthetic.name }],
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			expect(await liveIndexOid(external, synthetic.name)).not.toBeNull();
		});

		it('refuses a changed definition of a managed index with the comparison refusal first', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const before = await indexEvents(target, synthetic.name);
			await pool.query(`DROP INDEX "${target}".${synthetic.name}`);
			await pool.query(
				`CREATE INDEX ${synthetic.name} ON "${target}".symbols (file_id) WHERE body_hash LIKE 'x-%'`,
			);
			const oid = await liveIndexOid(target, synthetic.name);
			await expect(
				migratePgInternal(
					pool,
					model([
						symbolsTable([
							{ ...synthetic, where: "body_hash LIKE 'y-%'" },
							bodyHash,
						]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change create_index',
			});
			expect(await liveIndexOid(target, synthetic.name)).toBe(oid);
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
		});

		it('refuses a removal on a table dbsp does not manage with the removal detail', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await runPreflight([target], { writeAdoptionFile: async () => {} });
			await pool.query(createSymbolsSql(target));
			await pool.query(createBodyHashSql(target));
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: `converge refuses drop_index ${bodyHash.name} on symbols: dbsp does not manage table symbols`,
			});
		});

		it('handles a declaration satisfied by a live index of another name', async () => {
			const pool = await getTestPool();
			const live = { name: 'a_ix', columns: ['file_id'] };
			const renamed = { name: 'z_ix', columns: ['file_id'] };
			const recorded = await indexSchema();
			await pool.query(createSymbolsSql(recorded));
			await pool.query(`CREATE INDEX a_ix ON "${recorded}".symbols (file_id)`);
			await migratePgInternal(pool, model([symbolsTable([live])]), {
				schema: recorded,
				initialize: 'adopt-existing',
			});
			await deleteIndexChain(recorded, 'a_ix');
			await expect(
				migratePgInternal(pool, model([symbolsTable([renamed])]), {
					schema: recorded,
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			expect(await indexEvents(recorded, 'a_ix')).toEqual([]);
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), {
					schema: recorded,
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_index', 'drop_index'],
			});

			const handMade = await indexSchema();
			await pool.query(createSymbolsSql(handMade));
			await migratePgInternal(pool, model([symbolsTable([])]), {
				schema: handMade,
				initialize: 'adopt-existing',
			});
			await pool.query(`CREATE INDEX a_ix ON "${handMade}".symbols (file_id)`);
			await expect(
				migratePgInternal(pool, model([symbolsTable([renamed])]), {
					schema: handMade,
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), {
					schema: handMade,
				}),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('it is not named in the declaration'),
			});
		});

		it('refuses adoption on a new ledger when a live index is not declared, as today', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query(createSymbolsSql(target));
			await pool.query(createSyntheticSql(target));
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), {
					schema: target,
					initialize: 'adopt-existing',
				}),
			).rejects.toMatchObject({ refusal: 'adoption-refused' });
			const rows = await pool.query(
				`SELECT count(*)::int AS count FROM "${target}".dbsp_ledger_event WHERE address_name IN ('symbols', $1)`,
				[synthetic.name],
			);
			expect(rows.rows[0]?.count).toBe(0);
		});

		it('refuses to drop a partitioned index or an index attached to one', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".events (id integer NOT NULL, k integer NOT NULL) PARTITION BY RANGE (k); CREATE INDEX idx_events_k ON "${target}".events (k); CREATE TABLE "${target}".events_low PARTITION OF "${target}".events FOR VALUES FROM (0) TO (100)`,
			);
			const columns = [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'k', type: 'integer', nullable: false },
			] satisfies TableIR['columns'];
			const parent = (indexes: TableIR['indexes']): TableIR =>
				({
					name: 'events',
					columns,
					foreignKeys: [],
					indexes,
					partition: { strategy: 'RANGE', columns: ['k'] },
				}) as TableIR;
			const leaf = (indexes: TableIR['indexes']): TableIR => ({
				name: 'events_low',
				columns,
				foreignKeys: [],
				indexes,
			});
			const kIndex = { name: 'idx_events_k', columns: ['k'] };
			const leafIndex = { name: 'events_low_k_idx', columns: ['k'] };
			await migratePgInternal(
				pool,
				model([parent([kIndex]), leaf([leafIndex])]),
				{
					schema: target,
					initialize: 'adopt-existing',
				},
			);
			await expect(
				migratePgInternal(pool, model([parent([]), leaf([leafIndex])]), {
					schema: target,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses drop_index idx_events_k on events: it is a partitioned index',
			});
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, model([parent([kIndex]), leaf([])]), {
						schema: target,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses drop_index events_low_k_idx on events_low: it is attached to partitioned index idx_events_k',
				});
		});

		it("refuses to drop the table's replica identity index, also when set after planning", async () => {
			const identity = {
				name: 'idx_symbols_file_unique',
				columns: ['file_id'],
				unique: true,
			};
			const pool = await getTestPool();
			const planned = await createdSymbols([bodyHash, identity]);
			await pool.query(
				`ALTER TABLE "${planned}".symbols REPLICA IDENTITY USING INDEX ${identity.name}`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
					schema: planned,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: `converge refuses drop_index ${identity.name} on symbols: it is the table's replica identity`,
			});
			expect(await liveIndexOid(planned, identity.name)).not.toBeNull();

			const late = await createdSymbols([bodyHash, identity]);
			await expect(
				migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
					schema: late,
					steps: [
						beforeDdl(
							'replica-identity',
							`ALTER TABLE "${late}".symbols REPLICA IDENTITY USING INDEX ${identity.name}`,
						),
					],
				}),
			).rejects.toMatchObject({ refusal: 'execution-refused' });
			expect(await liveIndexOid(late, identity.name)).not.toBeNull();
		});

		it('refuses an invalid declared index with its repair, but not one an assert owns', async () => {
			const pool = await getTestPool();
			const first = { name: 'a_ix', columns: ['file_id'], unique: true };
			const second = { name: 'z_ix', columns: ['file_id'], unique: true };
			const twins = await createdSymbols([first, second]);
			await pool.query(
				`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${twins}".a_ix'::regclass`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([first])]), {
					schema: twins,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(twins, 'symbols', 'a_ix'),
			});
			expect(await liveIndexOid(twins, 'z_ix')).not.toBeNull();

			const quiet = { name: 'w_ix', columns: ['title'] };
			const siblings = await createdSymbols([synthetic, bodyHash, quiet]);
			await pool.query(
				`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${siblings}".w_ix'::regclass`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([synthetic, quiet])]), {
					schema: siblings,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(siblings, 'symbols', 'w_ix'),
			});
			expect(await liveIndexOid(siblings, bodyHash.name)).not.toBeNull();

			const owned = await createdSymbols([synthetic, bodyHash, quiet]);
			await pool.query(
				`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${owned}".w_ix'::regclass`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([synthetic, quiet])]), {
					schema: owned,
					steps: [
						{
							kind: 'assert' as const,
							id: 'quiet-owner',
							digest: 'v1',
							phase: 'after-generated-ddl' as const,
							owns: { indexes: [{ table: 'symbols', name: 'w_ix' }] },
							inspect: async () => 'healthy' as const,
							apply: async () => undefined,
						},
					],
				}),
			).resolves.toMatchObject({ kind: 'applied', applied: ['drop_index'] });
		});

		it('refuses a removal whose recorded definition no longer builds on the table', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			const flagged = {
				name: 'idx_symbols_flagged',
				columns: ['file_id'],
				where: 'old_flag',
			};
			const withFlag = (indexes: TableIR['indexes']) =>
				symbolsTable(indexes, {
					columns: [
						...symbolsTable([]).columns,
						{ name: 'old_flag', type: 'boolean', nullable: true },
					],
				});
			await pool.query(createSymbolsSql(target));
			await pool.query(
				`ALTER TABLE "${target}".symbols ADD COLUMN old_flag boolean`,
			);
			await pool.query(
				`CREATE INDEX ${flagged.name} ON "${target}".symbols (file_id) WHERE old_flag`,
			);
			await migratePgInternal(pool, model([withFlag([flagged])]), {
				schema: target,
				initialize: 'adopt-existing',
			});
			await deleteIndexChain(target, flagged.name);
			await pool.query(`DROP INDEX "${target}".${flagged.name}`);
			await pool.query(`ALTER TABLE "${target}".symbols DROP COLUMN old_flag`);
			await pool.query(
				`CREATE INDEX ${flagged.name} ON "${target}".symbols (file_id) WHERE body_hash IS NULL`,
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([])]), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining(
					'its recorded definition no longer applies to the table',
				),
			});
			expect(await liveIndexOid(target, flagged.name)).not.toBeNull();
		});

		it('gives the released reason for a released index on a converge-created table', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			const databaseId = await database();
			await expect(
				releasePgManagedAddress({
					executor: pool,
					home: { scope: 'schema', schema: target },
					address: {
						scope: 'schema',
						engine: 'postgresql',
						database: databaseId,
						schema: target,
						kind: 'index',
						name: synthetic.name,
						parent: {
							engine: 'postgresql',
							database: databaseId,
							schema: target,
							kind: 'table',
							name: 'symbols',
						},
					} as LedgerAddress,
				}),
			).resolves.toMatchObject({ outcome: 'released' });
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('its ledger record was released'),
			});
		});

		it('drops an index whose declaration and owns are removed together, unless it is external', async () => {
			const pool = await getTestPool();
			const owner = (_target: string) => ({
				kind: 'assert' as const,
				id: 'synthetic-owner',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { indexes: [{ table: 'symbols', name: synthetic.name }] },
				inspect: async () => 'healthy' as const,
				apply: async () => undefined,
			});
			const dropped = await prePortSymbols();
			await migratePgInternal(pool, withBoth(), {
				schema: dropped,
				steps: [owner(dropped)],
			});
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: dropped }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['adopt_index', 'drop_index'],
			});

			const kept = await prePortSymbols();
			await migratePgInternal(pool, withBoth(), {
				schema: kept,
				steps: [owner(kept)],
			});
			await expect(
				migratePgInternal(pool, withoutSynthetic(), {
					schema: kept,
					externalIndexes: [{ table: 'symbols', name: synthetic.name }],
				}),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			expect(await liveIndexOid(kept, synthetic.name)).not.toBeNull();
		});

		it('reads only the adoption declaration the terminal adopt resolved', async () => {
			const target = await prePortSymbols([]);
			const pool = await getTestPool();
			// Rebuild the table chain as `adopt-intent` (declaring the synthetic index),
			// `refused`, then an `adopt-intent` declaring only the body-hash index, `adopt`.
			await rewriteLedger(
				target,
				`CREATE TEMP TABLE chain_original AS SELECT * FROM $EVENT WHERE address_kind = 'table' AND address_name = 'symbols'; DELETE FROM $EVENT WHERE address_kind = 'table' AND address_name = 'symbols'; WITH intent AS (SELECT * FROM chain_original WHERE event_kind = 'adopt-intent'), adopt AS (SELECT * FROM chain_original WHERE event_kind = 'adopt') INSERT INTO $EVENT (event_id, address_engine, address_database, address_schema, address_parent, address_kind, address_name, execution_id, planned_claim_key, claim_group_id, root_claim_id, catalogue_identity, event_kind, predecessor, declared, declared_digest, observed, observed_digest, refusal_code, refusal_cause, refusal_state, refusal_withheld_authority, refusal_resolving_command) SELECT 'first-intent', address_engine, address_database, address_schema, address_parent, address_kind, address_name, 'first', 'first:root', 'first-claim', 'first-claim', NULL::jsonb, 'adopt-intent', NULL::text, declared, declared_digest, NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text FROM intent UNION ALL SELECT 'first-refused', address_engine, address_database, address_schema, address_parent, address_kind, address_name, 'first', 'first:root', 'first-claim', 'first-claim', NULL::jsonb, 'refused', 'first-intent', NULL::jsonb, NULL::text, NULL::jsonb, NULL::text, 'ERR-05', 'test', 'unknown', 'shape', 'retry' FROM intent UNION ALL SELECT 'second-intent', address_engine, address_database, address_schema, address_parent, address_kind, address_name, execution_id, planned_claim_key, claim_group_id, root_claim_id, NULL::jsonb, 'adopt-intent', 'first-refused', jsonb_set(declared, '{shape,indexes}', jsonb_path_query_array(declared, '$.shape.indexes[*] ? (@.name == "${bodyHash.name}")')), declared_digest, NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text FROM intent UNION ALL SELECT 'second-adopt', address_engine, address_database, address_schema, address_parent, address_kind, address_name, execution_id, planned_claim_key, claim_group_id, root_claim_id, catalogue_identity, 'adopt', 'second-intent', NULL::jsonb, NULL::text, observed, observed_digest, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text FROM adopt; DROP TABLE chain_original`,
			);
			await deleteIndexChain(target, synthetic.name);
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: expect.stringContaining('it is not named in the declaration'),
			});
		});

		it('refuses a declared index whose live key collation differs', async () => {
			const pool = await getTestPool();
			const titled = { name: 'idx_symbols_title', columns: ['title'] };
			const refusalFor = (name: string, what: string) => ({
				refusal: 'unsupported-change',
				changes: [],
				detail: `converge refuses index ${name} on symbols: its live definition differs from its declaration in ${what}; recreate it as declared`,
			});
			const target = await adoptedSymbolsWith(
				[titled],
				[
					`CREATE INDEX ${titled.name} ON "$SCHEMA".symbols (title COLLATE "C")`,
				],
			);
			const oid = await liveIndexOid(target, titled.name);
			for (const mode of ['check', 'apply'] as const) {
				const refused = await migratePgInternal(
					pool,
					model([symbolsTable([titled])]),
					{ schema: target, mode: mode as never },
				).then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(refused).toBeInstanceOf(PgMigrateRefusalError);
				expect(refused).toMatchObject(
					refusalFor(titled.name, 'a key collation'),
				);
			}
			expect(await liveIndexOid(target, titled.name)).toBe(oid);
			expect(await indexEvents(target, titled.name)).toEqual([]);

			// The first index in declaration order that differs is the one named.
			const late = { name: 'z_ix', columns: ['title'] };
			const early = { name: 'a_ix', columns: ['body_hash'] };
			const ordered = await adoptedSymbolsWith(
				[late, early],
				[
					`CREATE INDEX z_ix ON "$SCHEMA".symbols (title COLLATE "C")`,
					`CREATE INDEX a_ix ON "$SCHEMA".symbols (body_hash COLLATE "C")`,
				],
			);
			await expect(
				migratePgInternal(pool, model([symbolsTable([late, early])]), {
					schema: ordered,
					mode: 'check',
				}),
			).rejects.toMatchObject(refusalFor('z_ix', 'a key collation'));

			// Two hidden fields on one index, with an addition pending.
			await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
			const trigram = {
				name: 'idx_symbols_title_trgm',
				columns: ['title'],
				method: 'gist',
				opclass: { title: 'gist_trgm_ops' },
			};
			const combined = await adoptedSymbolsWith(
				[trigram],
				[
					`CREATE INDEX ${trigram.name} ON "$SCHEMA".symbols USING gist (title COLLATE "C" gist_trgm_ops(siglen=32))`,
				],
				`CREATE INDEX ${trigram.name} ON "$SCHEMA".symbols USING gist (title gist_trgm_ops)`,
			);
			const withNote = symbolsTable([trigram]);
			const events = await eventCount(combined);
			const log: string[] = [];
			const watched = interceptingPool(async () => undefined, log);
			try {
				await expect(
					migratePgInternal(
						watched,
						model([
							{
								...withNote,
								columns: [
									...withNote.columns,
									{
										name: 'note',
										type: 'string',
										nullable: true,
										originalDbType: 'text',
									},
								],
							},
						]),
						{ schema: combined },
					),
				).rejects.toMatchObject(
					refusalFor(
						trigram.name,
						'a key collation, operator-class parameters',
					),
				);
			} finally {
				await watched.end();
			}
			expect(
				(
					await pool.query(
						`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'symbols' AND column_name = 'note'`,
						[combined],
					)
				).rowCount,
			).toBe(0);
			expect(await eventCount(combined)).toBe(events);
			expect(await reservationCount(combined)).toBe(0);
			expect(log.some((sql) => /CREATE TEMP TABLE/u.test(sql))).toBe(true);
			expect(
				log.filter((sql) =>
					/INSERT INTO[^;]*dbsp_ledger_(event|reservation)/iu.test(sql),
				),
			).toEqual([]);
		});

		it('refuses a declared index whose operator-class parameters differ', async () => {
			const pool = await getTestPool();
			await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
			const trigram = {
				name: 'idx_symbols_title_trgm',
				columns: ['title'],
				method: 'gist',
				opclass: { title: 'gist_trgm_ops' },
			};
			const target = await adoptedSymbolsWith(
				[trigram],
				[
					`CREATE INDEX ${trigram.name} ON "$SCHEMA".symbols USING gist (title gist_trgm_ops(siglen=32))`,
				],
				`CREATE INDEX ${trigram.name} ON "$SCHEMA".symbols USING gist (title gist_trgm_ops)`,
			);
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, model([symbolsTable([trigram])]), {
						schema: target,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: `converge refuses index ${trigram.name} on symbols: its live definition differs from its declaration in operator-class parameters; recreate it as declared`,
				});
			expect(await indexEvents(target, trigram.name)).toEqual([]);
		});

		it('refuses a declared index built on another operator class of the same name', async () => {
			const pool = await getTestPool();
			const target = await createdSymbols([]);
			await createOtherTextOps(target);
			const declared = {
				name: 'idx_other_ops',
				columns: ['title'],
				opclass: { title: 'text_ops' },
			};
			for (const mode of ['check', 'apply'] as const)
				await expect(
					migratePgInternal(pool, model([symbolsTable([declared])]), {
						schema: target,
						mode: mode as never,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses index idx_other_ops on symbols: its live definition differs from its declaration in an operator class; recreate it as declared',
				});
			expect(await indexEvents(target, 'idx_other_ops')).toEqual([]);
		});

		it('refuses the adoption of a table whose declared index differs in a key collation', async () => {
			const pool = await getTestPool();
			const titled = { name: 'idx_symbols_title', columns: ['title'] };
			const refusal = {
				refusal: 'unsupported-change',
				detail: `converge refuses index ${titled.name} on symbols: its live definition differs from its declaration in a key collation; recreate it as declared`,
			};
			const target = await indexSchema();
			await pool.query(createSymbolsSql(target));
			await pool.query(
				`CREATE INDEX ${titled.name} ON "${target}".symbols (title COLLATE "C")`,
			);
			const desired = model([symbolsTable([titled])]);
			for (let attempt = 0; attempt < 2; attempt++)
				await expect(
					migratePgInternal(pool, desired, {
						schema: target,
						initialize: 'adopt-existing',
					}),
				).rejects.toMatchObject(refusal);
			await expect(
				migratePgInternal(pool, desired, {
					schema: target,
					initialize: 'adopt-existing',
					mode: 'check',
				}),
			).rejects.toMatchObject(refusal);
			await expect(
				migratePgInternal(
					pool,
					model([symbolsTable([titled], { adopt: true })]),
					{
						schema: target,
					},
				),
			).rejects.toMatchObject(refusal);
			expect(await eventCount(target)).toBe(0);
			expect(await reservationCount(target)).toBe(0);

			// A difference that also touches the sort order is outside the rule.
			const mixed = await indexSchema();
			await pool.query(createSymbolsSql(mixed));
			await pool.query(
				`CREATE INDEX ${titled.name} ON "${mixed}".symbols (title COLLATE "C" DESC)`,
			);
			await expect(
				migratePgInternal(pool, desired, {
					schema: mixed,
					initialize: 'adopt-existing',
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_table'] });
			expect(await indexEvents(mixed, titled.name)).toEqual([]);
			await expect(
				migratePgInternal(pool, desired, { schema: mixed, mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it('leaves an owned index out of the definition refusal', async () => {
			const titled = { name: 'idx_symbols_title', columns: ['title'] };
			const target = await adoptedSymbolsWith(
				[titled],
				[
					`CREATE INDEX ${titled.name} ON "$SCHEMA".symbols (title COLLATE "C")`,
				],
			);
			const log: string[] = [];
			const watched = interceptingPool(async () => undefined, log);
			try {
				await expect(
					migratePgInternal(watched, model([symbolsTable([titled])]), {
						schema: target,
						mode: 'check',
						steps: [
							{
								kind: 'assert' as const,
								id: 'title-owner',
								digest: 'v1',
								phase: 'after-generated-ddl' as const,
								owns: { indexes: [{ table: 'symbols', name: titled.name }] },
								inspect: async () => 'healthy' as const,
								apply: async () => undefined,
							},
						],
					}),
				).resolves.toEqual({ kind: 'no-drift' });
			} finally {
				await watched.end();
			}
			expect(log.length).toBeGreaterThan(0);
			expect(log.some((sql) => /CREATE TEMP TABLE/u.test(sql))).toBe(false);
		});

		it('escapes the index name in the definition refusal', async () => {
			const pool = await getTestPool();
			const target = await createdSymbols([]);
			const name = 'idx_title\ncontinued';
			await pool.query(
				`CREATE INDEX "${name}" ON "${target}".symbols (title COLLATE "C")`,
			);
			const logical = createPgPhysicalModel({
				mode: 'logical',
				model: model([symbolsTable([])]),
				schema: target,
			});
			const physical = createPgPhysicalModel({
				mode: 'physical',
				model: model([
					{
						...logical.model.getTable('symbols')!,
						indexes: [{ name, columns: ['title'] }],
					},
				]),
				schema: target,
			});
			const refused = await migratePg(
				pool,
				{ physical },
				{
					mode: 'check',
				},
			).then(
				() => undefined,
				(error: unknown) => error as { refusal?: string; detail?: string },
			);
			expect(refused?.refusal).toBe('unsupported-change');
			expect(refused?.detail).toBe(
				'converge refuses index idx_title\\ncontinued on symbols: its live definition differs from its declaration in a key collation; recreate it as declared',
			);
		});

		it('records a declared index that is its table replica identity', async () => {
			const pool = await getTestPool();
			const identity = {
				name: 'idx_symbols_file_unique',
				columns: ['file_id'],
				unique: true,
			};
			const target = await createdSymbols([]);
			await pool.query(
				`CREATE UNIQUE INDEX ${identity.name} ON "${target}".symbols (file_id); ALTER TABLE "${target}".symbols REPLICA IDENTITY USING INDEX ${identity.name}`,
			);
			const checked = await migratePgInternal(
				pool,
				model([symbolsTable([identity])]),
				{ schema: target, mode: 'check' },
			);
			expect(checked.kind).toBe('would-apply');
			if (checked.kind !== 'would-apply') return;
			expect(checked.steps.map((step) => step.kind)).toEqual(['adopt_index']);
		});

		it('does not take over an index recreated over an absent record', async () => {
			const target = await createdSymbols();
			const pool = await getTestPool();
			await migratePgInternal(pool, withoutSynthetic(), { schema: target });
			await pool.query(createSyntheticSql(target));
			await expect(
				migratePgInternal(pool, withBoth(), { schema: target }),
			).resolves.toEqual({ kind: 'no-drift', applied: [] });
			await expect(
				migratePgInternal(pool, withoutSynthetic(), { schema: target }),
			).rejects.toMatchObject({ refusal: 'unmanaged-object' });
		});

		it('keeps the PostgreSQL error when a ledger lock query fails', async () => {
			const timeout = () =>
				Object.assign(
					new Error('canceling statement due to statement timeout'),
					{ code: '57014' },
				);
			const expected = (target: string) =>
				`ledger advisory lock error for ${target}: canceling statement due to statement timeout (SQLSTATE 57014)`;

			// The lock of an application step's own transaction: the only
			// transaction-scoped ledger lock this call takes.
			const stepped = await createdSymbols();
			let thrown = false;
			const stepPool = interceptingPool(async (sql) => {
				if (!thrown && sql.includes('pg_try_advisory_xact_lock')) {
					thrown = true;
					throw timeout();
				}
				return undefined;
			});
			try {
				const refused = await migratePgInternal(
					stepPool,
					model([symbolsTable([synthetic, bodyHash])]),
					{ schema: stepped, steps: [beforeDdl('noop', 'SELECT 1')] },
				).then(
					() => undefined,
					(error: unknown) => error as { refusal?: string; detail?: string },
				);
				expect(thrown).toBe(true);
				expect(refused?.refusal).toBe('application-step-failed');
				expect(refused?.detail).toBe(
					'application step noop: 57014 canceling statement due to statement timeout',
				);
			} finally {
				await stepPool.end();
			}

			// The lock of an index record's transaction.
			const backfill = await prePortSymbols();
			let inIndexOperation = false;
			const indexPool = interceptingPool(async (sql) => {
				if (sql.startsWith('BEGIN ISOLATION LEVEL READ COMMITTED'))
					inIndexOperation = true;
				if (inIndexOperation && sql.includes('pg_try_advisory_xact_lock')) {
					inIndexOperation = false;
					throw timeout();
				}
				return undefined;
			});
			try {
				await expect(
					migratePgInternal(
						indexPool,
						model([symbolsTable([synthetic, bodyHash])]),
						{
							schema: backfill,
						},
					),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: expected(backfill),
				});
			} finally {
				await indexPool.end();
			}
			expect(await indexEvents(backfill, synthetic.name)).toEqual([]);
			expect(await reservationCount(backfill)).toBe(0);

			// The lock of an index removal's transaction.
			const removed = await createdSymbols();
			const beforeRemoval = await indexEvents(removed, synthetic.name);
			let inRemoval = false;
			const removalPool = interceptingPool(async (sql) => {
				if (sql.startsWith('BEGIN ISOLATION LEVEL READ COMMITTED'))
					inRemoval = true;
				if (inRemoval && sql.includes('pg_try_advisory_xact_lock')) {
					inRemoval = false;
					throw timeout();
				}
				return undefined;
			});
			try {
				await expect(
					migratePgInternal(removalPool, withoutSynthetic(), {
						schema: removed,
					}),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: expected(removed),
				});
			} finally {
				await removalPool.end();
			}
			expect(await liveIndexOid(removed, synthetic.name)).not.toBeNull();
			expect(await indexEvents(removed, synthetic.name)).toEqual(beforeRemoval);

			// The lock of a release.
			const databaseId = await database();
			const releasePool = interceptingPool(async (sql) => {
				if (sql.includes('pg_try_advisory_xact_lock')) throw timeout();
				return undefined;
			});
			const releaseClient = await releasePool.connect();
			try {
				await expect(
					releasePgManagedAddress({
						executor: releaseClient,
						home: { scope: 'schema', schema: removed },
						address: {
							scope: 'schema',
							engine: 'postgresql',
							database: databaseId,
							schema: removed,
							kind: 'index',
							name: synthetic.name,
							parent: {
								engine: 'postgresql',
								database: databaseId,
								schema: removed,
								kind: 'table',
								name: 'symbols',
							},
						},
					}),
				).resolves.toMatchObject({
					outcome: 'release-refused',
					detail: expected(removed),
				});
			} finally {
				releaseClient.release();
				await releasePool.end();
			}
			expect(await indexEvents(removed, synthetic.name)).toEqual(beforeRemoval);
		});

		it('returns transport-ambiguous and destroys the session when a removal COMMIT is not acknowledged', async () => {
			const target = await createdSymbols();
			let dropped = false;
			const released: unknown[] = [];
			const pool = interceptingPool(
				async (sql, run) => {
					if (sql.startsWith('DROP INDEX')) dropped = true;
					if (dropped && sql === 'COMMIT') {
						dropped = false;
						await run('COMMIT');
						throw new Error('Connection terminated unexpectedly');
					}
					return undefined;
				},
				[],
				released,
			);
			try {
				await expect(
					migratePgInternal(pool, withoutSynthetic(), { schema: target }),
				).resolves.toMatchObject({ kind: 'transport-ambiguous' });
				expect(released.some((error) => error instanceof Error)).toBe(true);
			} finally {
				await pool.end();
			}
		});

		it('returns transport-ambiguous and destroys the session when an index adoption COMMIT is not acknowledged', async () => {
			const target = await prePortSymbols();
			let adopting = false;
			const released: unknown[] = [];
			const pool = interceptingPool(
				async (sql, run) => {
					if (sql.startsWith('BEGIN ISOLATION LEVEL READ COMMITTED'))
						adopting = true;
					if (adopting && sql === 'COMMIT') {
						adopting = false;
						await run('COMMIT');
						throw new Error('Connection terminated unexpectedly');
					}
					return undefined;
				},
				[],
				released,
			);
			try {
				await expect(
					migratePgInternal(pool, withBoth(), { schema: target }),
				).resolves.toMatchObject({ kind: 'transport-ambiguous' });
				expect(released.some((error) => error instanceof Error)).toBe(true);
			} finally {
				await pool.end();
			}
		});

		it('writes no absent terminal when the admitted index survives its DROP', async () => {
			const target = await createdSymbols();
			const before = await indexEvents(target, synthetic.name);
			// The DROP is replaced by a rename: the name is free, the admitted OID survives.
			const pool = interceptingPool(async (sql, run) =>
				sql.startsWith('DROP INDEX')
					? run(
							`ALTER INDEX "${target}".${synthetic.name} RENAME TO idx_symbols_renamed`,
						)
					: undefined,
			);
			try {
				await expect(
					migratePgInternal(pool, withoutSynthetic(), { schema: target }),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: expect.stringContaining('survived its DROP'),
				});
			} finally {
				await pool.end();
			}
			expect(await liveIndexOid(target, synthetic.name)).not.toBeNull();
			expect(await liveIndexOid(target, 'idx_symbols_renamed')).toBeNull();
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
			expect(await reservationCount(target)).toBe(0);
		});

		it('writes no absent terminal when another relation takes the name after the DROP', async () => {
			const target = await createdSymbols();
			const before = await indexEvents(target, synthetic.name);
			const original = await liveIndexOid(target, synthetic.name);
			const pool = interceptingPool(async (sql, run) => {
				if (!sql.startsWith('DROP INDEX')) return undefined;
				const result = await run(sql);
				await run(createSyntheticSql(target));
				return result;
			});
			try {
				await expect(
					migratePgInternal(pool, withoutSynthetic(), { schema: target }),
				).rejects.toMatchObject({
					refusal: 'execution-refused',
					detail: expect.stringContaining('another relation holds its name'),
				});
			} finally {
				await pool.end();
			}
			expect(await liveIndexOid(target, synthetic.name)).toBe(original);
			expect(await indexEvents(target, synthetic.name)).toEqual(before);
		});

		it('decides a removal from catalogue reads taken after its locks', async () => {
			const target = await createdSymbols();
			const original = await liveIndexOid(target, synthetic.name);
			const pool = interceptingPool(async (sql, run) => {
				if (!/^LOCK TABLE ONLY .* IN ACCESS EXCLUSIVE MODE$/.test(sql))
					return undefined;
				const result = await run(sql);
				await run(`DROP INDEX "${target}".${synthetic.name}`);
				await run(createSyntheticSql(target));
				return result;
			});
			try {
				await expect(
					migratePgInternal(pool, withoutSynthetic(), { schema: target }),
				).rejects.toMatchObject({ refusal: 'execution-refused' });
			} finally {
				await pool.end();
			}
			expect(await liveIndexOid(target, synthetic.name)).toBe(original);
		});

		it('rolls back both adoption events when the transaction fails after adopt-intent', async () => {
			const target = await prePortSymbols();
			let intentWritten = false;
			const pool = interceptingPool(async (sql, _run, params) => {
				if (
					/INSERT INTO .*dbsp_ledger_event/.test(sql) &&
					params?.includes('adopt-intent')
				)
					intentWritten = true;
				else if (
					intentWritten &&
					/INSERT INTO .*dbsp_ledger_event/.test(sql) &&
					params?.includes('adopt')
				)
					throw new Error('injected fault after adopt-intent');
				return undefined;
			});
			try {
				await expect(
					migratePgInternal(pool, withBoth(), { schema: target }),
				).rejects.toBeInstanceOf(PgMigrateRefusalError);
			} finally {
				await pool.end();
			}
			expect(intentWritten).toBe(true);
			expect(await indexEvents(target, synthetic.name)).toEqual([]);
			expect(await reservationCount(target)).toBe(0);
		});

		it('proves an index adoption only inside its transaction, after its locks', async () => {
			const target = await prePortSymbols();
			const log: string[] = [];
			const pool = interceptingPool(async () => undefined, log);
			try {
				await expect(
					migratePgInternal(pool, withBoth(), { schema: target }),
				).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
			} finally {
				await pool.end();
			}
			const proofs = log
				.map((sql, position) => ({ sql, position }))
				.filter(({ sql }) =>
					sql.startsWith('CREATE TEMP TABLE "dbsp_index_proof_table_'),
				);
			expect(proofs).toHaveLength(2);
			const begin = log.findIndex((sql) =>
				sql.startsWith('BEGIN ISOLATION LEVEL READ COMMITTED'),
			);
			const lock = log.findIndex(
				(sql, position) =>
					position > begin &&
					/^LOCK TABLE ONLY .* IN ACCESS SHARE MODE$/.test(sql),
			);
			expect(begin).toBeGreaterThan(proofs[0]!.position);
			expect(lock).toBeGreaterThan(begin);
			expect(proofs[1]!.position).toBeGreaterThan(lock);
		});

		it('fails the definition proof for another operator class of the same name', async () => {
			const target = await indexSchema();
			const pool = await getTestPool();
			await pool.query(createSymbolsSql(target));
			await createOtherTextOps(target);
			await pool.query(
				`CREATE INDEX idx_default_ops ON "${target}".symbols (title); ALTER TABLE "${target}".symbols ALTER COLUMN title SET NOT NULL; CREATE UNIQUE INDEX idx_identity_c ON "${target}".symbols (title COLLATE "C"); ALTER TABLE "${target}".symbols REPLICA IDENTITY USING INDEX idx_identity_c`,
			);
			const client = await pool.connect();
			try {
				await expect(
					provePgIndexDefinition(client, {
						schema: target,
						table: 'symbols',
						name: 'idx_other_ops',
						expected: {
							name: 'idx_other_ops',
							columns: ['title'],
							opclass: { title: 'text_ops' },
						},
					}),
				).resolves.toMatchObject({
					kind: 'differs',
					differingFields: ['opclassOids'],
				});
				await expect(
					provePgIndexDefinition(client, {
						schema: target,
						table: 'symbols',
						name: 'idx_default_ops',
						expected: { name: 'idx_default_ops', columns: ['title'] },
					}),
				).resolves.toMatchObject({ kind: 'match' });
				// The replica-identity flag is a table setting, not a definition field.
				await expect(
					provePgIndexDefinition(client, {
						schema: target,
						table: 'symbols',
						name: 'idx_identity_c',
						expected: {
							name: 'idx_identity_c',
							columns: ['title'],
							unique: true,
						},
					}),
				).resolves.toMatchObject({
					kind: 'differs',
					differingFields: ['collationOids'],
				});
				// An index on another table than the expected one lists no field.
				await expect(
					provePgIndexDefinition(client, {
						schema: target,
						table: 'symbols',
						name: 'idx_default_ops',
						expected: { name: 'idx_default_ops', columns: ['title'] },
						relationOid: '1',
					}),
				).resolves.toMatchObject({ kind: 'differs', differingFields: [] });
			} finally {
				client.release();
			}
		});

		describe('an index whose predicate needs a second reading (#2046)', () => {
			const rendered = `((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[]))`;
			const orders = (indexes: TableIR['indexes']): TableIR => ({
				name: 'orders',
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{
						name: 'status',
						type: 'string',
						originalDbType: 'varchar(255)',
						nullable: true,
					},
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes,
			});
			const partial = {
				name: 'orders_index',
				columns: ['id'],
				where: "status IN ('open', 'closed')",
			};
			const restoredOrders = async (index: string) => {
				const target = await indexSchema();
				await (await getTestPool()).query(
					`CREATE TABLE "${target}".orders (id integer PRIMARY KEY, status varchar(255)); CREATE INDEX orders_index ON "${target}".orders ${index}`,
				);
				return target;
			};

			it('records it with its table and removes it later', async () => {
				const target = await restoredOrders(`(id) WHERE ${rendered}`);
				const run = async (indexes: TableIR['indexes']) =>
					migratePgInternal(await getTestPool(), model([orders(indexes)]), {
						schema: target,
						initialize: 'adopt-existing',
					});
				await expect(run([partial])).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_table', 'adopt_index'],
				});
				// The record holds what the database has, not the declared text.
				expect(
					(await indexEvents(target, 'orders_index')).at(-1),
				).toMatchObject({
					event_kind: 'adopt',
					observed: {
						projection: {
							predicate:
								"((status)::text = ANY (ARRAY[('open'::character varying)::text, ('closed'::character varying)::text]))",
						},
					},
				});
				await expect(run([partial])).resolves.toMatchObject({
					kind: 'no-drift',
				});
				await expect(run([])).resolves.toEqual({
					kind: 'applied',
					applied: ['drop_index'],
				});
				const { rows } = await (await getTestPool()).query(
					'SELECT pg_catalog.to_regclass($1) AS oid',
					[`"${target}".orders_index`],
				);
				expect(rows).toEqual([{ oid: null }]);
			});

			it('removes it when only the adoption of its table was recorded', async () => {
				const target = await restoredOrders(`(id) WHERE ${rendered}`);
				const run = async (indexes: TableIR['indexes']) =>
					migratePgInternal(await getTestPool(), model([orders(indexes)]), {
						schema: target,
						initialize: 'adopt-existing',
					});
				await run([partial]);
				await deleteIndexChain(target, 'orders_index');
				await expect(run([])).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_index', 'drop_index'],
				});
			});

			it.each([
				['another value', { ...partial, where: "status IN ('open', 'sent')" }],
				['no predicate', { name: 'orders_index', columns: ['id'] }],
			])('still tells another predicate apart: %s', async (_case, expected) => {
				const target = await restoredOrders(`(id) WHERE ${rendered}`);
				const client = await (await getTestPool()).connect();
				try {
					await expect(
						provePgIndexDefinition(client, {
							schema: target,
							table: 'orders',
							name: 'orders_index',
							expected,
						}),
					).resolves.toMatchObject({
						kind: 'differs',
						differingFields: ['predicate'],
					});
				} finally {
					client.release();
				}
			});

			it('reports another key collation beside such a predicate', async () => {
				const target = await restoredOrders(
					`(status COLLATE "C") WHERE ${rendered}`,
				);
				await expect(
					migratePgInternal(
						await getTestPool(),
						model([orders([{ ...partial, columns: ['status'] }])]),
						{ schema: target, initialize: 'adopt-existing' },
					),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses index orders_index on orders: its live definition differs from its declaration in a key collation; recreate it as declared',
				});
			});
		});

		describe('concurrent reindex (#1187)', () => {
			const titled = { name: 'idx_symbols_title', columns: ['title'] };
			const archiveTitle = { name: 'idx_archive_title', columns: ['title'] };
			const entry = (index: string, table = 'symbols') => ({ table, index });
			const reindex = async (target: string, name: string) =>
				(await getTestPool()).query(
					`REINDEX INDEX CONCURRENTLY "${target}".${name}`,
				);
			const kinds = async (target: string, name: string) =>
				(await indexEvents(target, name)).map((event) => event.event_kind);
			const lastAdopt = async (target: string, name: string) =>
				(await indexEvents(target, name))
					.filter((event) => event.event_kind === 'adopt')
					.at(-1);
			/** A pool whose statements are logged, for checks that must not prove or write. */
			const watching = async <T>(
				run: (pool: pg.Pool) => Promise<T>,
			): Promise<{ readonly result: T; readonly log: readonly string[] }> => {
				const log: string[] = [];
				const watched = interceptingPool(async () => undefined, log);
				try {
					return { result: await run(watched), log };
				} finally {
					await watched.end();
				}
			};
			const proves = (log: readonly string[]) =>
				log.some((sql) => /CREATE TEMP TABLE/u.test(sql));
			const writesLedger = (log: readonly string[]) =>
				log.some((sql) => /INSERT INTO\s+\S*dbsp_ledger_event/u.test(sql));
			const rerecorded = (...indexes: string[]) => ({
				rerecordedIndexes: indexes.map((index) => entry(index)),
				unprovedIndexes: [],
			});
			/**
			 * `symbols` whose indexes are recorded through `executeGeneratorPlan`
			 * with no index operations, as `dbsp apply` records them: the thin
			 * generated postcondition projection.
			 */
			const thinSymbols = async (indexes: TableIR['indexes']) => {
				const target = await createdSymbols([]);
				const pool = await getTestPool();
				const databaseId = await database();
				for (const index of indexes) {
					const step = createPgGeneratedManagedStep({
						change: {
							kind: 'create_index',
							table: 'symbols',
							destructive: false,
							details: `create ${index.name}`,
							meta: { index },
						},
						database: databaseId,
						schema: target,
						stepKey: 'generator:0',
						order: 0,
						statements: [
							`CREATE INDEX ${index.name} ON "${target}".symbols (${index.columns.join(', ')})`,
						],
					});
					const plan = {
						observations: [],
						claims: [],
						assumptions: [],
						preconditions: [],
						segments: [],
						steps: [step],
						postconditions: [],
					} as unknown as ProvenPlanShape;
					const planDigest = transitionPlanDigest(plan);
					const runId = `thin-symbols:${randomUUID()}`;
					await expect(
						executeGeneratorPlan({
							pool,
							plan: plan as never,
							planDigest,
							schema: target,
							run: lockPgJournalRun(
								mintDurablyLoadedRun({
									runId,
									planDigest,
									targetContextDigest: `thin-symbols:${target}`,
									databaseId,
									coreVersion: 'thin-symbols-e2e',
									startedAt: new Date().toISOString(),
									replayability: 'replayable',
								}),
							),
							runId,
							recordAttempt: async () => undefined,
						}),
					).resolves.toMatchObject({ outcome: 'completed' });
					const observed = (await indexEvents(target, index.name as string)).at(
						-1,
					)?.observed as { readonly projection?: object } | undefined;
					expect(observed?.projection).toBeDefined();
					expect(observed?.projection).not.toHaveProperty('collationOids');
					expect(observed?.projection).not.toHaveProperty('opclassOids');
					expect(observed?.projection).not.toHaveProperty('opclassOptions');
				}
				return target;
			};

			it.each([
				['REINDEX INDEX CONCURRENTLY', [titled], [titled.name]],
				[
					'REINDEX TABLE CONCURRENTLY',
					[titled, bodyHash],
					[bodyHash.name, titled.name],
				],
			] as const)(
				're-records declared indexes after %s, consumer path',
				async (statement, indexes, names) => {
					const target = await createdSymbols([...indexes]);
					const pool = await getTestPool();
					const desired = model([symbolsTable([...indexes])]);
					await pool.query(
						statement === 'REINDEX INDEX CONCURRENTLY'
							? `REINDEX INDEX CONCURRENTLY "${target}".${titled.name}`
							: `REINDEX TABLE CONCURRENTLY "${target}".symbols`,
					);
					const before = await Promise.all(
						names.map((name) => indexEvents(target, name)),
					);
					const checked = await watching((watched) =>
						migratePgInternal(watched, desired, {
							schema: target,
							mode: 'check',
						}),
					);
					expect(checked.result).toEqual({
						kind: 'no-drift',
						ledgerMaintenance: {
							staleIndexRecords: names.map((name) => entry(name)),
						},
					});
					expect(proves(checked.log)).toBe(false);
					expect(writesLedger(checked.log)).toBe(false);
					expect(
						await Promise.all(names.map((name) => indexEvents(target, name))),
					).toEqual(before);
					await expect(
						migratePgInternal(pool, desired, { schema: target }),
					).resolves.toEqual({
						kind: 'no-drift',
						applied: [],
						ledgerMaintenance: rerecorded(...names),
					});
					for (const name of names) {
						expect((await kinds(target, name)).slice(-2)).toEqual([
							'adopt-intent',
							'adopt',
						]);
						const adopt = await lastAdopt(target, name);
						expect(adopt?.catalogue_identity?.value.oid).toBe(
							await liveIndexOid(target, name),
						);
						expect(adopt?.observed).toMatchObject({
							kind: 'index',
							name,
							projection: {
								collationOids: ['100'],
								opclassOids: ['3126'],
								opclassOptions: [null],
							},
						});
					}
					expect(await indexEvents(target, 'symbols_pkey')).toEqual([]);
					await expect(
						migratePgInternal(pool, desired, { schema: target, mode: 'check' }),
					).resolves.toEqual({ kind: 'no-drift' });
					await expect(
						migratePgInternal(pool, desired, { schema: target }),
					).resolves.toEqual({ kind: 'no-drift', applied: [] });
				},
			);

			it('re-records a reindexed index whose record is thin', async () => {
				const target = await thinSymbols([titled]);
				const pool = await getTestPool();
				await reindex(target, titled.name);
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: target,
					}),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: rerecorded(titled.name),
				});
				expect((await lastAdopt(target, titled.name))?.observed).toMatchObject({
					projection: { collationOids: ['100'] },
				});
			});

			it('records the whole definition of an index converge creates', async () => {
				const target = await createdSymbols([titled]);
				expect(
					(await indexEvents(target, titled.name)).at(-1)?.observed,
				).toEqual({
					kind: 'index',
					name: titled.name,
					projection: expect.objectContaining({
						collationOids: ['100'],
						opclassOids: ['3126'],
						opclassOptions: [null],
						keyColumns: ['title'],
					}),
				});
			});

			it('lists and re-records stale indexes by table, then name, by code unit', async () => {
				const pool = await getTestPool();
				const target = await indexSchema();
				const archive = symbolsTable([archiveTitle], { name: 'archive' });
				const desired = model([symbolsTable([titled]), archive]);
				await migratePgInternal(pool, desired, {
					schema: target,
					initialize: 'pristine',
				});
				await reindex(target, titled.name);
				await reindex(target, archiveTitle.name);
				await expect(
					migratePgInternal(pool, desired, { schema: target, mode: 'check' }),
				).resolves.toEqual({
					kind: 'no-drift',
					ledgerMaintenance: {
						staleIndexRecords: [
							entry(archiveTitle.name, 'archive'),
							entry(titled.name),
						],
					},
				});
				await expect(
					migratePgInternal(pool, desired, { schema: target }),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: {
						rerecordedIndexes: [
							entry(archiveTitle.name, 'archive'),
							entry(titled.name),
						],
						unprovedIndexes: [],
					},
				});
				const order = (
					await pool.query<{ readonly address_name: string }>(
						`SELECT address_name FROM "${target}".dbsp_ledger_event WHERE address_kind = 'index' AND event_kind = 'adopt' ORDER BY recorded_at`,
					)
				).rows.map((row) => row.address_name);
				expect(order).toEqual([archiveTitle.name, titled.name]);

				const cased = [
					{ name: 'idx_symbols_aaa', columns: ['title'] },
					{ name: 'idx_symbols_Zed', columns: ['body_hash'] },
				];
				const casedTarget = await createdSymbols(cased);
				const casedModel = model([symbolsTable(cased)]);
				await reindex(casedTarget, '"idx_symbols_Zed"');
				await reindex(casedTarget, 'idx_symbols_aaa');
				await expect(
					migratePgInternal(pool, casedModel, {
						schema: casedTarget,
						mode: 'check',
					}),
				).resolves.toEqual({
					kind: 'no-drift',
					ledgerMaintenance: {
						staleIndexRecords: [
							entry('idx_symbols_Zed'),
							entry('idx_symbols_aaa'),
						],
					},
				});
				await expect(
					migratePgInternal(pool, casedModel, { schema: casedTarget }),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: rerecorded('idx_symbols_Zed', 'idx_symbols_aaa'),
				});
			});

			it('orders backfills and re-records together, by table then index name', async () => {
				const pool = await getTestPool();
				const target = await indexSchema();
				const archive = symbolsTable([archiveTitle], { name: 'archive' });
				const desired = model([symbolsTable([titled]), archive]);
				await migratePgInternal(pool, desired, {
					schema: target,
					initialize: 'pristine',
				});
				await deleteIndexChain(target, titled.name);
				await reindex(target, archiveTitle.name);
				await expect(
					migratePgInternal(pool, desired, { schema: target }),
				).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_index'],
					ledgerMaintenance: {
						rerecordedIndexes: [entry(archiveTitle.name, 'archive')],
						unprovedIndexes: [],
					},
				});
				const order = (
					await pool.query<{ readonly address_name: string }>(
						`SELECT address_name FROM "${target}".dbsp_ledger_event WHERE address_kind = 'index' AND event_kind = 'adopt' ORDER BY recorded_at`,
					)
				).rows.map((row) => row.address_name);
				expect(order).toEqual([archiveTitle.name, titled.name]);
			});

			it('leaves the stale indexes of a table the call adopts for the next call', async () => {
				const target = await createdSymbols([titled]);
				const pool = await getTestPool();
				const desired = model([symbolsTable([titled])]);
				await reindex(target, titled.name);
				await rewriteLedger(
					target,
					`DELETE FROM $EVENT WHERE address_kind = 'table' AND address_name = 'symbols'`,
				);
				const before = await indexEvents(target, titled.name);
				await expect(
					migratePgInternal(pool, desired, {
						schema: target,
						initialize: 'adopt-existing',
					}),
				).resolves.toEqual({ kind: 'applied', applied: ['adopt_table'] });
				expect(await indexEvents(target, titled.name)).toEqual(before);
				await expect(
					migratePgInternal(pool, desired, { schema: target }),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: rerecorded(titled.name),
				});
			});

			it('counts neither an absent live index nor a terminal without an OID as stale', async () => {
				const pool = await getTestPool();
				const absent = await createdSymbols([titled, bodyHash]);
				const withoutTitled = model([symbolsTable([bodyHash])]);
				const absentBefore = await indexEvents(absent, titled.name);
				await pool.query(`DROP INDEX "${absent}".${titled.name}`);
				// No output of migratePgInternal can show an undeclared absent candidate,
				// so the candidate query itself must not return it.
				await expect(
					readStaleIndexCandidates(pool, await database(), absent, ['symbols']),
				).resolves.toEqual([]);
				await expect(
					migratePgInternal(pool, withoutTitled, {
						schema: absent,
						mode: 'check',
					}),
				).resolves.toEqual({ kind: 'no-drift' });
				await expect(
					migratePgInternal(pool, withoutTitled, { schema: absent }),
				).resolves.toEqual({ kind: 'no-drift', applied: [] });
				expect(await indexEvents(absent, titled.name)).toEqual(absentBefore);

				const noOid = await createdSymbols([titled]);
				const desired = model([symbolsTable([titled])]);
				await rewriteLedger(
					noOid,
					`UPDATE $EVENT SET catalogue_identity = NULL WHERE address_kind = 'index' AND address_name = $1 AND event_kind = 'observed'`,
					[titled.name],
				);
				await reindex(noOid, titled.name);
				const noOidBefore = await indexEvents(noOid, titled.name);
				await expect(
					migratePgInternal(pool, desired, { schema: noOid, mode: 'check' }),
				).resolves.toEqual({ kind: 'no-drift' });
				await expect(
					migratePgInternal(pool, desired, { schema: noOid }),
				).resolves.toEqual({ kind: 'no-drift', applied: [] });
				expect(await indexEvents(noOid, titled.name)).toEqual(noOidBefore);
			});

			it('re-records an index again after a second reindex, and one first recorded by a backfill', async () => {
				const target = await createdSymbols([titled]);
				const pool = await getTestPool();
				const desired = model([symbolsTable([titled])]);
				await reindex(target, titled.name);
				await migratePgInternal(pool, desired, { schema: target });
				await reindex(target, titled.name);
				await expect(
					migratePgInternal(pool, desired, { schema: target }),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: rerecorded(titled.name),
				});
				expect((await kinds(target, titled.name)).slice(-4)).toEqual([
					'adopt-intent',
					'adopt',
					'adopt-intent',
					'adopt',
				]);
				const adopt = await lastAdopt(target, titled.name);
				expect(adopt?.catalogue_identity?.value.oid).toBe(
					await liveIndexOid(target, titled.name),
				);
				expect(adopt?.observed).toMatchObject({
					projection: { collationOids: ['100'] },
				});

				const backfilled = await prePortSymbols();
				await expect(
					migratePgInternal(pool, withBoth(), { schema: backfilled }),
				).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
				await reindex(backfilled, synthetic.name);
				await expect(
					migratePgInternal(pool, withBoth(), { schema: backfilled }),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: rerecorded(synthetic.name),
				});
				expect((await kinds(backfilled, synthetic.name)).slice(-4)).toEqual([
					'adopt-intent',
					'adopt',
					'adopt-intent',
					'adopt',
				]);
			});

			it('does not defer an assert for a stale index', async () => {
				const target = await createdSymbols([titled]);
				const pool = await getTestPool();
				await reindex(target, titled.name);
				const inspect = vi.fn(async () => 'healthy' as const);
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: target,
						mode: 'check',
						steps: [
							{
								kind: 'assert' as const,
								id: 'healthy-assert',
								digest: 'v1',
								phase: 'after-generated-ddl' as const,
								inspect,
								apply: async () => undefined,
							},
						],
					}),
				).resolves.toEqual({
					kind: 'no-drift',
					ledgerMaintenance: { staleIndexRecords: [entry(titled.name)] },
				});
				expect(inspect).toHaveBeenCalledTimes(1);
			});

			it('leaves the plan and its digest unchanged when an index goes stale', async () => {
				const pool = await getTestPool();
				const plain = await createdSymbols([titled, bodyHash]);
				const desired = model([
					symbolsTable([titled, bodyHash]),
					symbolsTable([archiveTitle], { name: 'archive' }),
				]);
				await migratePgInternal(pool, desired, { schema: plain });
				const oid = await liveIndexOid(plain, titled.name);
				await pool.query(`REINDEX INDEX "${plain}".${titled.name}`);
				expect(await liveIndexOid(plain, titled.name)).toBe(oid);
				const checked = await watching((watched) =>
					migratePgInternal(watched, desired, { schema: plain, mode: 'check' }),
				);
				expect(checked.result).toEqual({ kind: 'no-drift' });
				expect(
					checked.log.filter((sql) => /AS recorded_oid FROM/u.test(sql)),
				).toHaveLength(1);
				await expect(
					migratePgInternal(pool, desired, { schema: plain }),
				).resolves.toEqual({ kind: 'no-drift', applied: [] });

				const target = await createdSymbols([titled]);
				const noted = model([
					symbolsTable([titled], {
						columns: [
							...symbolsTable([]).columns,
							{
								name: 'note',
								type: 'string',
								nullable: true,
								originalDbType: 'text',
							},
						],
					}),
				]);
				const first = await migratePgInternal(pool, noted, {
					schema: target,
					mode: 'check',
				});
				await reindex(target, titled.name);
				const second = await migratePgInternal(pool, noted, {
					schema: target,
					mode: 'check',
				});
				expect(second).toMatchObject({
					kind: 'would-apply',
					steps: [{ kind: 'add_column', stepKey: 'converge:0' }],
					ledgerMaintenance: { staleIndexRecords: [entry(titled.name)] },
				});
				expect(second.kind === 'would-apply' && second.steps).toHaveLength(1);
				expect(first.kind === 'would-apply' && first.planDigest).toBe(
					second.kind === 'would-apply' && second.planDigest,
				);
				await expect(
					migratePgInternal(pool, noted, { schema: target }),
				).resolves.toEqual({
					kind: 'applied',
					applied: ['add_column'],
					ledgerMaintenance: rerecorded(titled.name),
				});
			});

			it.each([
				[
					'a key collation',
					async (target: string) => {
						const pool = await getTestPool();
						await pool.query(
							`DROP INDEX "${target}".${titled.name}; CREATE INDEX ${titled.name} ON "${target}".symbols (title COLLATE "C")`,
						);
						return titled;
					},
				],
				[
					'an operator class',
					async (target: string) => {
						const pool = await getTestPool();
						await pool.query(`DROP INDEX "${target}".${titled.name}`);
						await createOtherTextOps(target, titled.name);
						return { ...titled, opclass: { title: 'text_ops' } };
					},
				],
				[
					'operator-class parameters',
					async (target: string) => {
						const pool = await getTestPool();
						await pool.query(
							`DROP INDEX "${target}".idx_symbols_title_trgm; CREATE INDEX idx_symbols_title_trgm ON "${target}".symbols USING gist (title gist_trgm_ops(siglen=32))`,
						);
						return {
							name: 'idx_symbols_title_trgm',
							columns: ['title'],
							method: 'gist',
							opclass: { title: 'gist_trgm_ops' },
						};
					},
				],
			] as const)(
				'refuses a recorded declared index recreated with a different %s, in apply only',
				async (what, recreate) => {
					const pool = await getTestPool();
					let target: string;
					if (what === 'operator-class parameters') {
						target = await indexSchema();
						await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
						await pool.query(createSymbolsSql(target));
						await pool.query(
							`CREATE INDEX idx_symbols_title_trgm ON "${target}".symbols USING gist (title gist_trgm_ops)`,
						);
						await migratePgInternal(
							pool,
							model([
								symbolsTable([
									{
										name: 'idx_symbols_title_trgm',
										columns: ['title'],
										method: 'gist',
										opclass: { title: 'gist_trgm_ops' },
									},
								]),
							]),
							{ schema: target, initialize: 'adopt-existing' },
						);
					} else
						target = await createdSymbols([
							what === 'an operator class'
								? { ...titled, opclass: { title: 'text_ops' } }
								: titled,
						]);
					const declared = await recreate(target);
					const desired = model([symbolsTable([declared])]);
					const before = await indexEvents(target, declared.name);
					expect(await liveIndexOid(target, declared.name)).not.toBe(
						before.at(-1)?.catalogue_identity?.value.oid,
					);
					const checked = await watching((watched) =>
						migratePgInternal(watched, desired, {
							schema: target,
							mode: 'check',
						}),
					);
					expect(checked.result).toEqual({
						kind: 'no-drift',
						ledgerMaintenance: { staleIndexRecords: [entry(declared.name)] },
					});
					expect(proves(checked.log)).toBe(false);
					const applied = migratePgInternal(pool, desired, { schema: target });
					await expect(applied).rejects.toBeInstanceOf(PgMigrateRefusalError);
					await expect(applied).rejects.toMatchObject({
						refusal: 'unsupported-change',
						detail: `converge refuses index ${declared.name} on symbols: its live definition differs from its declaration in ${what}; recreate it as declared`,
					});
					expect(await indexEvents(target, declared.name)).toEqual(before);
					expect(await reservationCount(target)).toBe(0);
				},
			);

			it('refuses at planning on the first declared index, before any re-record', async () => {
				const zeta = { name: 'idx_symbols_zeta', columns: ['title'] };
				const target = await createdSymbols([zeta, bodyHash, titled]);
				const pool = await getTestPool();
				await reindex(target, bodyHash.name);
				await pool.query(
					`DROP INDEX "${target}".${zeta.name}; CREATE INDEX ${zeta.name} ON "${target}".symbols (title COLLATE "C"); DROP INDEX "${target}".${titled.name}; CREATE INDEX ${titled.name} ON "${target}".symbols (title COLLATE "C")`,
				);
				const names = [zeta.name, bodyHash.name, titled.name];
				const before = await Promise.all(
					names.map((name) => indexEvents(target, name)),
				);
				await expect(
					migratePgInternal(
						pool,
						model([symbolsTable([zeta, bodyHash, titled])]),
						{
							schema: target,
						},
					),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: `converge refuses index ${zeta.name} on symbols: its live definition differs from its declaration in a key collation; recreate it as declared`,
				});
				expect(
					await Promise.all(names.map((name) => indexEvents(target, name))),
				).toEqual(before);
				expect(await reservationCount(target)).toBe(0);
			});

			it('refuses a thin record recreated with a different collation', async () => {
				const target = await thinSymbols([titled]);
				const pool = await getTestPool();
				await pool.query(
					`DROP INDEX "${target}".${titled.name}; CREATE INDEX ${titled.name} ON "${target}".symbols (title COLLATE "C")`,
				);
				const before = await indexEvents(target, titled.name);
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: target,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: `converge refuses index ${titled.name} on symbols: its live definition differs from its declaration in a key collation; recreate it as declared`,
				});
				expect(await indexEvents(target, titled.name)).toEqual(before);
			});

			it.each([
				['reindexed concurrently', 'reindex'],
				['recreated by hand under the same name', 'recreate'],
			] as const)(
				'refuses to drop a recorded index %s, naming its stale identity',
				async (_label, how) => {
					const target = await createdSymbols();
					const pool = await getTestPool();
					if (how === 'reindex') await reindex(target, synthetic.name);
					else
						await pool.query(
							`DROP INDEX "${target}".${synthetic.name}; CREATE INDEX ${synthetic.name} ON "${target}".symbols (title)`,
						);
					const before = await indexEvents(target, synthetic.name);
					const events = await eventCount(target);
					for (const mode of ['check', 'apply'] as const) {
						const run = await watching(async (watched) => {
							try {
								if (mode === 'check')
									await migratePgInternal(watched, withoutSynthetic(), {
										schema: target,
										mode,
									});
								else
									await migratePgInternal(watched, withoutSynthetic(), {
										schema: target,
									});
								return undefined;
							} catch (error) {
								return error;
							}
						});
						expect(run.result, mode).toBeInstanceOf(PgMigrateRefusalError);
						expect(run.result, mode).toMatchObject({
							refusal: 'unmanaged-object',
							detail: `converge refuses drop_index ${synthetic.name} on symbols: dbsp does not manage it: its recorded identity is stale (the index was reindexed); declare the index again, converge, then remove the declaration`,
						});
						expect(proves(run.log), mode).toBe(false);
					}
					expect(await liveIndexOid(target, synthetic.name)).not.toBeNull();
					expect(await indexEvents(target, synthetic.name)).toEqual(before);
					expect(await eventCount(target)).toBe(events);
				},
			);

			it.each([
				[
					'its definition differs from its declaration',
					titled,
					`DROP INDEX "$SCHEMA".${titled.name}; CREATE INDEX ${titled.name} ON "$SCHEMA".symbols (title COLLATE "C" DESC)`,
					undefined,
				],
				[
					'its definition differs from the one recorded',
					{ name: titled.name, columns: ['body_hash'] },
					`DROP INDEX "$SCHEMA".${titled.name}; CREATE INDEX ${titled.name} ON "$SCHEMA".symbols (body_hash)`,
					undefined,
				],
				[
					'its recorded projection is incomplete',
					titled,
					`REINDEX INDEX CONCURRENTLY "$SCHEMA".${titled.name}`,
					`UPDATE $EVENT SET observed = jsonb_build_object('kind', 'index', 'name', address_name) WHERE address_kind = 'index' AND address_name = '${titled.name}' AND event_kind = 'observed'`,
				],
			] as [string, TableIR['indexes'][number], string, string | undefined][])(
				'lists a stale declared index it cannot prove: %s',
				async (reason, declared, statements, ledgerRewrite) => {
					const target = await createdSymbols([titled]);
					const pool = await getTestPool();
					for (const statement of statements
						.replaceAll('$SCHEMA', target)
						.split('; '))
						await pool.query(statement);
					if (ledgerRewrite !== undefined)
						await rewriteLedger(target, ledgerRewrite);
					const before = await indexEvents(target, titled.name);
					await expect(
						migratePgInternal(pool, model([symbolsTable([declared])]), {
							schema: target,
						}),
					).resolves.toEqual({
						kind: 'no-drift',
						applied: [],
						ledgerMaintenance: {
							rerecordedIndexes: [],
							unprovedIndexes: [{ ...entry(titled.name), reason }],
						},
					});
					expect(await indexEvents(target, titled.name)).toEqual(before);
				},
			);

			it('refuses a stale declared index that is not valid with its repair, then converges after it', async () => {
				const target = await createdSymbols([titled]);
				const pool = await getTestPool();
				await pool.query(
					`REINDEX INDEX CONCURRENTLY "${target}".${titled.name}`,
				);
				await pool.query(
					`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${target}".${titled.name}'::regclass`,
				);
				const before = await indexEvents(target, titled.name);
				const error = await migratePgInternal(
					pool,
					model([symbolsTable([titled])]),
					{
						schema: target,
					},
				).then(
					(result) => result,
					(caught: unknown) => caught,
				);
				expect(error).toMatchObject({
					refusal: 'unsupported-change',
					detail: invalidIndexDetail(target, 'symbols', titled.name),
				});
				expect(JSON.stringify(error)).not.toContain('unprovedIndexes');
				expect(await indexEvents(target, titled.name)).toEqual(before);
				await pool.query(`DROP INDEX "${target}"."${titled.name}"`);
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: target,
						existingTableIndexes: 'build-in-transaction',
					}),
				).resolves.toMatchObject({
					kind: 'applied',
					applied: ['create_index'],
				});
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: target,
						mode: 'check',
					}),
				).resolves.toEqual({ kind: 'no-drift' });
			});

			it('lists a reindexed index whose declaration cannot be built as unproved', async () => {
				const target = await createdSymbols([titled]);
				const pool = await getTestPool();
				const duplicated = 'idx_symbols_duplicated';
				await pool.query(
					`CREATE INDEX ${duplicated} ON "${target}".symbols (lower(title), lower(title))`,
				);
				// No real path records this shape: append its chain from titled's rows.
				await rewriteLedger(
					target,
					`INSERT INTO $EVENT (event_id, address_engine, address_database, address_schema, address_parent, address_kind, address_name, execution_id, planned_claim_key, claim_group_id, root_claim_id, catalogue_identity, event_kind, predecessor, declared, declared_digest, observed, observed_digest, refusal_code, refusal_cause, refusal_state, refusal_withheld_authority, refusal_resolving_command) SELECT 'dup-' || event_id, address_engine, address_database, address_schema, address_parent, address_kind, $1, execution_id, planned_claim_key, claim_group_id, root_claim_id, CASE WHEN catalogue_identity IS NULL THEN NULL ELSE jsonb_set(catalogue_identity, '{value,oid}', to_jsonb($2::text)) END, event_kind, CASE WHEN predecessor IS NULL THEN NULL ELSE 'dup-' || predecessor END, declared, declared_digest, observed, observed_digest, refusal_code, refusal_cause, refusal_state, refusal_withheld_authority, refusal_resolving_command FROM $EVENT WHERE address_kind = 'index' AND address_name = $3`,
					[duplicated, await liveIndexOid(target, duplicated), titled.name],
				);
				const databaseId = await database();
				const chain = await readPgLedgerAddressChain(
					pool,
					{ scope: 'schema', schema: target },
					{
						scope: 'schema',
						engine: 'postgresql',
						database: databaseId,
						schema: target,
						kind: 'index',
						name: duplicated,
						parent: {
							engine: 'postgresql',
							database: databaseId,
							schema: target,
							kind: 'table',
							name: 'symbols',
						},
					} as LedgerAddress,
				);
				expect(projectLedgerChain(chain)).toMatchObject({
					kind: 'projected-ledger-chain',
					stableState: 'managed',
				});
				await reindex(target, duplicated);
				const declared = (
					await comparePgDatabaseSchema(
						createPgAdapter(pool),
						model([symbolsTable([titled])]),
						{ schema: target },
					)
				).changes.find(
					(change) =>
						change.kind === 'drop_index' &&
						(change.meta?.index as { name?: string } | undefined)?.name ===
							duplicated,
				)?.meta?.index as TableIR['indexes'][number];
				expect(declared).toBeDefined();
				const desired = model([symbolsTable([titled, declared])]);
				const before = await indexEvents(target, duplicated);
				await expect(
					migratePgInternal(pool, desired, { schema: target, mode: 'check' }),
				).resolves.toEqual({
					kind: 'no-drift',
					ledgerMaintenance: { staleIndexRecords: [entry(duplicated)] },
				});
				await expect(
					migratePgInternal(pool, desired, { schema: target }),
				).resolves.toEqual({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: {
						rerecordedIndexes: [],
						unprovedIndexes: [
							{
								...entry(duplicated),
								reason: 'its definition no longer builds on the table',
							},
						],
					},
				});
				expect(await indexEvents(target, duplicated)).toEqual(before);
			});

			it('stops at a re-record that cannot take its table lock, then completes on the next call', async () => {
				const pool = await getTestPool();
				const target = await indexSchema();
				const archive = symbolsTable([archiveTitle], { name: 'archive' });
				await migratePgInternal(
					pool,
					model([symbolsTable([titled]), archive]),
					{
						schema: target,
						initialize: 'pristine',
					},
				);
				await reindex(target, titled.name);
				const noted = model([
					symbolsTable([titled]),
					symbolsTable([archiveTitle], {
						name: 'archive',
						columns: [
							...archive.columns,
							{
								name: 'note',
								type: 'string',
								nullable: true,
								originalDbType: 'text',
							},
						],
					}),
				]);
				const before = await indexEvents(target, titled.name);
				const events = await eventCount(target);
				let holder: pg.Client | undefined;
				const locking = interceptingPool(async (sql) => {
					if (
						holder === undefined &&
						/^LOCK TABLE ONLY .*symbols.* IN ACCESS SHARE MODE/u.test(sql)
					) {
						holder = new pg.Client({
							connectionString: process.env.DATABASE_URL,
						});
						await holder.connect();
						await holder.query('BEGIN');
						await holder.query(
							`LOCK TABLE "${target}".symbols IN ACCESS EXCLUSIVE MODE`,
						);
					}
					return undefined;
				});
				try {
					const started = Date.now();
					await expect(
						migratePgInternal(locking, noted, { schema: target }),
					).rejects.toMatchObject({
						refusal: 'execution-refused',
						detail: expect.stringContaining('lock timeout'),
					});
					const elapsed = Date.now() - started;
					expect(elapsed).toBeGreaterThanOrEqual(4500);
					expect(elapsed).toBeLessThanOrEqual(15000);
					expect(await eventCount(target)).toBe(events);
					expect(await reservationCount(target)).toBe(0);
					expect(await indexEvents(target, titled.name)).toEqual(before);
					const note = await pool.query(
						`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'archive' AND column_name = 'note'`,
						[target],
					);
					expect(note.rowCount).toBe(0);
				} finally {
					await holder?.query('ROLLBACK');
					await holder?.end();
					await locking.end();
				}
				await expect(
					migratePgInternal(pool, noted, { schema: target, mode: 'check' }),
				).resolves.toMatchObject({
					ledgerMaintenance: { staleIndexRecords: [entry(titled.name)] },
				});
				await expect(
					migratePgInternal(pool, noted, { schema: target }),
				).resolves.toEqual({
					kind: 'applied',
					applied: ['add_column'],
					ledgerMaintenance: rerecorded(titled.name),
				});
				expect((await kinds(target, titled.name)).slice(-2)).toEqual([
					'adopt-intent',
					'adopt',
				]);
			});

			it('reports the completed re-records of a call stopped at a later one', async () => {
				const pool = await getTestPool();
				const target = await indexSchema();
				const archive = symbolsTable([archiveTitle], { name: 'archive' });
				const desired = model([symbolsTable([titled, bodyHash]), archive]);
				await migratePgInternal(pool, desired, {
					schema: target,
					initialize: 'pristine',
				});
				await reindex(target, archiveTitle.name);
				await reindex(target, titled.name);
				await pool.query(
					`DROP INDEX "${target}".${bodyHash.name}; CREATE INDEX ${bodyHash.name} ON "${target}".symbols (body_hash DESC)`,
				);
				const titledBefore = await indexEvents(target, titled.name);
				let holder: pg.Client | undefined;
				const locking = interceptingPool(async (sql) => {
					if (
						holder === undefined &&
						/^LOCK TABLE ONLY .*symbols.* IN ACCESS SHARE MODE/u.test(sql)
					) {
						holder = new pg.Client({
							connectionString: process.env.DATABASE_URL,
						});
						await holder.connect();
						await holder.query('BEGIN');
						await holder.query(
							`LOCK TABLE "${target}".symbols IN ACCESS EXCLUSIVE MODE`,
						);
					}
					return undefined;
				});
				try {
					await expect(
						migratePgInternal(locking, desired, { schema: target }),
					).resolves.toEqual({
						kind: 'partially-applied',
						completedStepKeys: [],
						notStartedStepKeys: [],
						detail: expect.stringContaining('lock timeout'),
						ledgerMaintenance: {
							rerecordedIndexes: [entry(archiveTitle.name, 'archive')],
							unprovedIndexes: [
								{
									...entry(bodyHash.name),
									reason: 'its definition differs from its declaration',
								},
							],
						},
					});
				} finally {
					await holder?.query('ROLLBACK');
					await holder?.end();
					await locking.end();
				}
				expect((await kinds(target, archiveTitle.name)).slice(-2)).toEqual([
					'adopt-intent',
					'adopt',
				]);
				expect(await indexEvents(target, titled.name)).toEqual(titledBefore);
			});

			it('neither lists nor re-records a stale index owned by an assert or named external', async () => {
				const pool = await getTestPool();
				const owned = await createdSymbols([titled]);
				await reindex(owned, titled.name);
				const ownedBefore = await indexEvents(owned, titled.name);
				const owner = {
					kind: 'assert' as const,
					id: 'title-owner',
					digest: 'v1',
					phase: 'after-generated-ddl' as const,
					owns: { indexes: [{ table: 'symbols', name: titled.name }] },
					inspect: async () => 'healthy' as const,
					apply: async () => undefined,
				};
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: owned,
						mode: 'check',
						steps: [owner],
					}),
				).resolves.not.toHaveProperty('ledgerMaintenance');
				await expect(
					migratePgInternal(pool, model([symbolsTable([titled])]), {
						schema: owned,
						steps: [owner],
					}),
				).resolves.not.toHaveProperty('ledgerMaintenance');
				expect(await indexEvents(owned, titled.name)).toEqual(ownedBefore);

				const external = await createdSymbols([titled, bodyHash]);
				await reindex(external, titled.name);
				const externalBefore = await indexEvents(external, titled.name);
				const externalIndexes = [{ table: 'symbols', name: titled.name }];
				await expect(
					migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
						schema: external,
						mode: 'check',
						externalIndexes,
					}),
				).resolves.not.toHaveProperty('ledgerMaintenance');
				await expect(
					migratePgInternal(pool, model([symbolsTable([bodyHash])]), {
						schema: external,
						externalIndexes,
					}),
				).resolves.not.toHaveProperty('ledgerMaintenance');
				expect(await indexEvents(external, titled.name)).toEqual(
					externalBefore,
				);
			});

			it('refuses a re-record whose index changed after its proof', async () => {
				const target = await createdSymbols([titled]);
				await reindex(target, titled.name);
				const before = await indexEvents(target, titled.name);
				const events = await eventCount(target);
				let altered = false;
				const altering = interceptingPool(async (sql, run) => {
					if (!altered && /INSERT INTO\s+\S*dbsp_ledger_event/u.test(sql)) {
						altered = true;
						await run(
							`ALTER INDEX "${target}".${titled.name} SET (fillfactor = 50)`,
						);
					}
					return undefined;
				});
				try {
					await expect(
						migratePgInternal(altering, model([symbolsTable([titled])]), {
							schema: target,
						}),
					).rejects.toMatchObject({
						refusal: 'adoption-refused',
						detail: expect.stringContaining(
							`index adoption for ${titled.name} refuses: its identity changed after its proof`,
						),
					});
				} finally {
					await altering.end();
				}
				expect(altered).toBe(true);
				expect(await indexEvents(target, titled.name)).toEqual(before);
				expect(await eventCount(target)).toBe(events);
				expect(await reservationCount(target)).toBe(0);
			});
		});
	});

	describe('existing tables (#1133, #1146)', () => {
		const buildOption = {
			existingTableIndexes: 'build-in-transaction',
		} as const;
		const intColumn = (name: string, nullable = false) => ({
			name,
			type: 'integer' as const,
			nullable,
		});
		const textColumn = (name: string, nullable = false) => ({
			name,
			type: 'string' as const,
			nullable,
		});
		const parentTable = (indexes: TableIR['indexes'] = []): TableIR => ({
			name: 'parent',
			columns: [intColumn('id'), textColumn('code', true)],
			primaryKey: 'id',
			foreignKeys: [],
			indexes,
		});
		const fkTo = (
			column: string,
			referenced: string,
			extra: Partial<TableIR['foreignKeys'][number]> = {},
		): TableIR['foreignKeys'][number] => ({
			columns: [column],
			references: { table: referenced, columns: ['id'] },
			...extra,
		});
		const childTable = (
			foreignKeys: TableIR['foreignKeys'] = [],
			indexes: TableIR['indexes'] = [
				{ name: 'child_parent_id_index', columns: ['parent_id'] },
			],
			name = 'child',
		): TableIR => ({
			name,
			columns: [intColumn('id'), intColumn('parent_id', true)],
			primaryKey: 'id',
			foreignKeys,
			indexes,
		});

		/** A fresh schema whose tables converge created and manages. */
		async function managedTables(tables: readonly TableIR[]): Promise<string> {
			const target = await indexSchema();
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model(tables), {
					schema: target,
					initialize: 'pristine',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			return target;
		}

		async function refusalOf(
			call: Promise<unknown>,
		): Promise<PgMigrateRefusalError> {
			const outcome = await call.then(
				(result) => ({ result }),
				(error: unknown) => ({ error }),
			);
			if (!('error' in outcome))
				throw new Error(
					`expected a refusal, got ${JSON.stringify(outcome.result)}`,
				);
			expect(outcome.error).toBeInstanceOf(PgMigrateRefusalError);
			return outcome.error as PgMigrateRefusalError;
		}

		async function foreignKeys(target: string): Promise<
			readonly {
				readonly table: string;
				readonly name: string;
				readonly valid: boolean;
			}[]
		> {
			const pool = await getTestPool();
			return (
				await pool.query<{ table: string; name: string; valid: boolean }>(
					`SELECT relation.relname AS table, constraint_item.conname AS name, constraint_item.convalidated AS valid
					   FROM pg_catalog.pg_constraint constraint_item
					   JOIN pg_catalog.pg_class relation ON relation.oid = constraint_item.conrelid
					   JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
					  WHERE namespace.nspname = $1 AND constraint_item.contype = 'f' AND relation.relname NOT LIKE 'dbsp\\_%'
					  ORDER BY 1, 2`,
					[target],
				)
			).rows;
		}

		async function indexDefinition(
			target: string,
			name: string,
		): Promise<
			{ readonly definition: string; readonly valid: boolean } | undefined
		> {
			const pool = await getTestPool();
			return (
				await pool.query<{ definition: string; valid: boolean }>(
					`SELECT pg_catalog.pg_get_indexdef(index_item.indexrelid) AS definition, index_item.indisvalid AS valid
					   FROM pg_catalog.pg_index index_item
					  WHERE index_item.indexrelid = pg_catalog.to_regclass(format('%I.%I', $1::text, $2::text))`,
					[target, name],
				)
			).rows[0];
		}

		async function projectsManaged(
			target: string,
			kind: LedgerAddress['kind'],
			name: string,
			parentName?: string,
		): Promise<boolean> {
			const pool = await getTestPool();
			const databaseId = await database();
			const base = {
				scope: 'schema' as const,
				engine: 'postgresql',
				database: databaseId,
				schema: target,
			};
			const chain = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema: target },
				{
					...base,
					kind,
					name,
					...(parentName === undefined
						? {}
						: {
								parent: { ...base, kind: 'table' as const, name: parentName },
							}),
				},
			);
			const state = projectLedgerChain(chain);
			return (
				state.kind === 'projected-ledger-chain' &&
				state.stableState === 'managed'
			);
		}

		const stepKinds = (result: unknown) =>
			(
				result as { readonly steps: readonly { readonly kind: string }[] }
			).steps.map(({ kind }) => kind);
		type PlannedStep = {
			readonly stepKey: string;
			readonly kind: string;
			readonly dependencyOrder: readonly string[];
		};
		const plannedSteps = (result: unknown) =>
			(result as { readonly steps: readonly PlannedStep[] }).steps;

		it('I1 / no option: refuses an index on an existing table and adds nothing', async () => {
			const retainedIndex = {
				name: 'parent_retained_index',
				columns: ['id'],
			};
			const target = await managedTables([parentTable([retainedIndex])]);
			const pool = await getTestPool();
			const retainedOid = await liveIndexOid(target, retainedIndex.name);
			expect(retainedOid).not.toBeNull();
			await pool.query(`INSERT INTO "${target}".parent VALUES (1, 'a')`);
			const desired = model([
				{
					...parentTable([
						retainedIndex,
						{
							name: 'parent_code_index',
							columns: ['code'],
						},
					]),
					columns: [...parentTable().columns, intColumn('extra', true)],
				},
			]);
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: desired,
				schema: target,
			});
			for (const options of [{}, { existingTableIndexes: 'refuse' as const }]) {
				await expect(
					migratePg(pool, { physical, ...options }),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: 'converge refuses change create_index',
				});
				await expect(
					liveIndexOid(target, 'parent_code_index'),
				).resolves.toBeNull();
				await expect(liveIndexOid(target, retainedIndex.name)).resolves.toBe(
					retainedOid,
				);
			}
			expect(
				(
					await pool.query(
						'SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
						[target, 'parent', 'extra'],
					)
				).rowCount,
			).toBe(0);
		});

		it('I1 / option: builds a declared index on an existing table through the exported entry', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(`INSERT INTO "${target}".parent VALUES (1, 'a')`);
			const tables = [
				{
					...parentTable([
						{
							name: 'parent_extra_index',
							columns: ['extra'],
							where: 'extra IS NOT NULL',
						},
					]),
					columns: [...parentTable().columns, intColumn('extra', true)],
				},
			];
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: model(tables),
				schema: target,
			});
			const checked = await convertPhysicalCheck(pool, physical);
			expect(checked.kind).toBe('would-apply');
			expect(stepKinds(checked)).toEqual(['add_column', 'create_index']);
			await expect(
				migratePg(pool, {
					physical: physical,
					existingTableIndexes: buildOption.existingTableIndexes,
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_column', 'create_index'],
			});
			await expect(
				indexDefinition(target, 'parent_extra_index'),
			).resolves.toEqual({
				definition: `CREATE INDEX parent_extra_index ON ${target}.parent USING btree (extra) WHERE (extra IS NOT NULL)`,
				valid: true,
			});
			await expect(
				projectsManaged(target, 'index', 'parent_extra_index', 'parent'),
			).resolves.toBe(true);
			await expect(
				migratePg(pool, { physical }, { mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });

			async function convertPhysicalCheck(
				currentPool: pg.Pool,
				snapshot: typeof physical,
			) {
				return migratePg(
					currentPool,
					{
						physical: snapshot,
						existingTableIndexes: buildOption.existingTableIndexes,
					},
					{ mode: 'check' },
				);
			}
		});

		it('I2: a unique index over duplicate rows fails its step and leaves nothing, each time', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(
				`INSERT INTO "${target}".parent VALUES (1, 'same'), (2, 'same')`,
			);
			const desired = model([
				parentTable([
					{ name: 'parent_code_unique', columns: ['code'], unique: true },
				]),
			]);
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const error = await refusalOf(
					migratePgInternal(pool, desired, { schema: target, ...buildOption }),
				);
				expect(error.refusal).toBe('execution-refused');
				expect(error.detail).toContain('could not create unique index');
				await expect(
					liveIndexOid(target, 'parent_code_unique'),
				).resolves.toBeNull();
			}
		});

		it('I3: a changed definition of a managed index stays refused under the option', async () => {
			const target = await managedTables([
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
			]);
			const pool = await getTestPool();
			const before = await liveIndexOid(target, 'parent_code_index');
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable([
							{ name: 'parent_code_index', columns: ['code', 'id'] },
						]),
					]),
					{ schema: target, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses drop_index parent_code_index on parent: the model declares parent_code_index',
			});
			await expect(liveIndexOid(target, 'parent_code_index')).resolves.toBe(
				before,
			);
		});

		it('I4: refuses an index on an existing partitioned table and builds nothing', async () => {
			const partitioned: TableIR = {
				name: 'events',
				columns: [intColumn('id'), intColumn('kind', true)],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
				partition: { strategy: 'RANGE', columns: ['id'] },
			};
			const target = await managedTables([partitioned]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						{
							...partitioned,
							indexes: [{ name: 'events_kind_index', columns: ['kind'] }],
						},
					]),
					{ schema: target, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses create_index events_kind_index on partitioned table events',
			});
			await expect(
				liveIndexOid(target, 'events_kind_index'),
			).resolves.toBeNull();
		});

		it('I5: refuses an expression index on an existing table and builds nothing', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable([
							{
								name: 'parent_lower_code',
								columns: [],
								expressions: ['lower(code)'],
							},
						]),
					]),
					{ schema: target, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses create_index parent_lower_code on parent: an index on an expression cannot be added to an existing table',
			});
			await expect(
				liveIndexOid(target, 'parent_lower_code'),
			).resolves.toBeNull();
		});

		it('I6: refuses a rename and redefinition of a managed unique index before any step', async () => {
			const users = (indexes: TableIR['indexes']): TableIR => ({
				name: 'users',
				columns: [
					intColumn('id'),
					textColumn('email', true),
					textColumn('login', true),
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes,
			});
			const target = await managedTables([
				users([{ name: 'a_ix', columns: ['email'], unique: true }]),
			]);
			const pool = await getTestPool();
			const before = await liveIndexOid(target, 'a_ix');
			const events = await eventCount(target);
			await expect(
				migratePgInternal(
					pool,
					model([users([{ name: 'b_ix', columns: ['login'], unique: true }])]),
					{ schema: target, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses create_index b_ix on users: the same call drops index a_ix; declare the new index under its own name while keeping the old one, and remove the old one in a later call once the new one is built',
			});
			await expect(liveIndexOid(target, 'a_ix')).resolves.toBe(before);
			await expect(liveIndexOid(target, 'b_ix')).resolves.toBeNull();
			expect(await eventCount(target)).toBe(events);
			// A drop on another table does not refuse the build.
			const other = await managedTables([
				users([{ name: 'a_ix', columns: ['email'], unique: true }]),
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
			]);
			await expect(
				migratePgInternal(
					pool,
					model([
						users([
							{ name: 'a_ix', columns: ['email'], unique: true },
							{ name: 'b_ix', columns: ['login'], unique: true },
						]),
						parentTable(),
					]),
					{ schema: other, ...buildOption },
				),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(liveIndexOid(other, 'b_ix')).resolves.not.toBeNull();
			await expect(
				liveIndexOid(other, 'parent_code_index'),
			).resolves.toBeNull();
		});

		it('I6 rebuilds a missing declared twin and retains the matching address', async () => {
			const pool = await getTestPool();
			const twins = [
				parentTable([
					{ name: 'a_ix', columns: ['code'] },
					{ name: 'z_ix', columns: ['code'] },
				]),
			];
			const twinSchema = await managedTables(twins);
			await pool.query(`DROP INDEX "${twinSchema}".a_ix`);
			const zBefore = await liveIndexOid(twinSchema, 'z_ix');
			expect(zBefore).not.toBeNull();
			await expect(
				migratePgInternal(pool, model(twins), {
					schema: twinSchema,
					...buildOption,
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['create_index'],
			});
			expect(await liveIndexOid(twinSchema, 'a_ix')).not.toBeNull();
			await expect(liveIndexOid(twinSchema, 'z_ix')).resolves.toBe(zBefore);
			await expect(
				migratePgInternal(pool, model(twins), {
					schema: twinSchema,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
			await pool.query(`DROP INDEX "${twinSchema}".a_ix, "${twinSchema}".z_ix`);
			await expect(
				migratePgInternal(pool, model(twins), {
					schema: twinSchema,
					...buildOption,
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['create_index', 'create_index'],
			});
			await expect(
				migratePgInternal(pool, model(twins), {
					schema: twinSchema,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});
		it('I6 refuses a conflicting index definition at an occupied address', async () => {
			const pool = await getTestPool();
			const covered = (indexes: TableIR['indexes']): TableIR => ({
				...childTable([fkTo('parent_id', 'parent')], indexes),
				columns: [
					intColumn('id'),
					intColumn('parent_id', true),
					intColumn('code', true),
				],
			});
			const choice = await managedTables([
				parentTable(),
				covered([
					{ name: 'ix_choice', columns: ['parent_id'] },
					{ name: 'ix_cover', columns: ['parent_id', 'code'] },
				]),
			]);
			const choiceBefore = await liveIndexOid(choice, 'ix_choice');
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						covered([
							{ name: 'ix_choice', columns: ['code'] },
							{ name: 'ix_cover', columns: ['parent_id', 'code'] },
						]),
					]),
					{ schema: choice, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses drop_index ix_choice on child: the model declares ix_choice',
			});
			await expect(liveIndexOid(choice, 'ix_choice')).resolves.toBe(
				choiceBefore,
			);
			// A name another table's index holds in the schema refuses before the column addition.
			const elsewhere = await managedTables([parentTable(), childTable()]);
			await pool.query(
				`CREATE TABLE "${elsewhere}".undeclared (id integer); CREATE INDEX parent_extra_index ON "${elsewhere}".undeclared (id)`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([
						{
							...parentTable([
								{ name: 'parent_extra_index', columns: ['extra'] },
							]),
							columns: [...parentTable().columns, intColumn('extra', true)],
						},
						childTable(),
					]),
					{ schema: elsewhere, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses create_index parent_extra_index on parent: a relation of that name already exists; drop it or rename the declaration first',
			});
			expect(
				(
					await pool.query(
						'SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3',
						[elsewhere, 'parent', 'extra'],
					)
				).rowCount,
			).toBe(0);
		});

		it('F1 / split: adds a foreign key on existing tables NOT VALID, then validates it', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`INSERT INTO "${target}".parent VALUES (1, 'a'); INSERT INTO "${target}".child VALUES (1, 1), (2, NULL)`,
			);
			const desired = model([
				parentTable(),
				childTable([fkTo('parent_id', 'parent')]),
			]);
			const checked = await migratePgInternal(pool, desired, {
				schema: target,
				mode: 'check',
			});
			const steps = plannedSteps(checked);
			expect(steps.map(({ kind }) => kind)).toEqual([
				'add_foreign_key',
				'validate_constraint',
			]);
			expect(steps[1]?.dependencyOrder).toEqual([steps[0]?.stepKey]);
			await expect(
				migratePgInternal(pool, desired, { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key', 'validate_constraint'],
			});
			const [constraint] = await foreignKeys(target);
			expect(constraint).toMatchObject({ table: 'child', valid: true });
			await expect(
				migratePgInternal(pool, desired, { schema: target, mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it('F2 / orphan and retry: leaves the constraint NOT VALID and validates it once fixed', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`INSERT INTO "${target}".parent VALUES (1, 'a'); INSERT INTO "${target}".child VALUES (1, 99)`,
			);
			const desired = model([
				parentTable(),
				childTable([fkTo('parent_id', 'parent')]),
			]);
			const result = await migratePgInternal(pool, desired, { schema: target });
			expect(result).toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0'],
				notStartedStepKeys: ['converge:1'],
			});
			expect((result as { readonly detail: string }).detail).toContain(
				'fk_child_parent_id',
			);
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
			]);
			await expect(
				pool.query(`INSERT INTO "${target}".child VALUES (2, 98)`),
			).rejects.toMatchObject({ code: '23503' });
			expect(
				stepKinds(
					await migratePgInternal(pool, desired, {
						schema: target,
						mode: 'check',
					}),
				),
			).toEqual(['validate_constraint']);
			await pool.query(`DELETE FROM "${target}".child WHERE parent_id = 99`);
			await expect(
				migratePgInternal(pool, desired, { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['validate_constraint'],
			});
			await expect(
				migratePgInternal(pool, desired, { schema: target, mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it('keeps pending drops in an ordinary partial result', async () => {
			const retained = 'fk_partial_drop';
			const current = table(retained);
			const target = `${schema}_ordinary_partial`;
			const pool = removalPool;
			await pool.query(`CREATE SCHEMA ${quoteIdent(target)}`);
			await migratePg(
				pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						schema: target,
						model: model([
							parentTable(),
							childTable(),
							{
								...current,
								columns: [
									...current.columns,
									{ name: 'other', type: 'integer', nullable: true },
								],
							},
						]),
					}),
				},
				{ initialize: 'pristine' },
			);
			await pool.query(`INSERT INTO "${target}".parent VALUES (1, 'a');
				INSERT INTO "${target}".child VALUES (1, 99);
				INSERT INTO "${target}"."${retained}" VALUES (1, 'original', 47)`);
			const desired = createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: model([
					parentTable(),
					childTable([fkTo('parent_id', 'parent')]),
					table(retained, false),
				]),
			});
			const options = {
				allowDropColumns: [
					{ table: retained, column: 'nickname' },
					{ table: retained, column: 'other' },
				],
			};
			const preview = await migratePg(
				pool,
				{ physical: desired },
				{
					...options,
					mode: 'check',
				},
			);
			expect(preview.kind).toBe('would-apply');
			if (preview.kind !== 'would-apply')
				throw new Error('expected change plan');
			expect(stepKinds(preview)).toStrictEqual([
				'add_foreign_key',
				'validate_constraint',
				'drop_column',
				'drop_column',
			]);
			await expect(
				migratePg(pool, { physical: desired }, options),
			).resolves.toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0'],
				notStartedStepKeys: ['converge:1', 'converge:2', 'converge:3'],
			});
			expect(
				(
					await pool.query(
						`SELECT nickname, other FROM "${target}"."${retained}"`,
					)
				).rows,
			).toStrictEqual([{ nickname: 'original', other: 47 }]);
		});

		it('F2 / second foreign key: a failed validation leaves the other addition committed', async () => {
			const other = childTable(
				[],
				[{ name: 'other_parent_id_index', columns: ['parent_id'] }],
				'other',
			);
			const target = await managedTables([parentTable(), childTable(), other]);
			const pool = await getTestPool();
			await pool.query(
				`INSERT INTO "${target}".parent VALUES (1, 'a'); INSERT INTO "${target}".child VALUES (1, 99); INSERT INTO "${target}".other VALUES (1, 1)`,
			);
			const desired = model([
				parentTable(),
				childTable([fkTo('parent_id', 'parent')]),
				{ ...other, foreignKeys: [fkTo('parent_id', 'parent')] },
			]);
			const checked = await migratePgInternal(pool, desired, {
				schema: target,
				mode: 'check',
			});
			expect(stepKinds(checked)).toEqual([
				'add_foreign_key',
				'add_foreign_key',
				'validate_constraint',
				'validate_constraint',
			]);
			await expect(
				migratePgInternal(pool, desired, { schema: target }),
			).resolves.toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0', 'converge:1'],
				notStartedStepKeys: ['converge:2', 'converge:3'],
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
				{ table: 'other', name: 'fk_other_parent_id', valid: false },
			]);
		});

		it('F3 / declared index rule: refuses a foreign key on an existing table without a declared index', async () => {
			const target = await managedTables([parentTable(), childTable([], [])]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([parentTable(), childTable([fkTo('parent_id', 'parent')], [])]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses fresh foreign keys without a declared foreign key index: child.parent_id; declare a single-column index on each listed column, or a primary key or btree index (without expressions, non-partial or, for a key of a built-in type, WHERE <column> IS NOT NULL) whose first column is that column',
			});
			await expect(foreignKeys(target)).resolves.toEqual([]);
		});

		it('F3 / partial index admitted: a declared single-column partial index admits the foreign key', async () => {
			const partial = [
				{
					name: 'child_parent_id_partial',
					columns: ['parent_id'],
					where: 'parent_id IS NOT NULL',
				},
			];
			const target = await managedTables([
				parentTable(),
				childTable([], partial),
			]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						childTable([fkTo('parent_id', 'parent')], partial),
					]),
					{ schema: target },
				),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key', 'validate_constraint'],
			});
		});

		it('F3 / index on the present keys: a multi-column one admits the foreign key, one on fewer keys does not', async () => {
			const pool = await getTestPool();
			const index = (where: string) => [
				{ name: 'child_present', columns: ['parent_id', 'id'], where },
			];
			const present = index('parent_id IS NOT NULL');
			const fewer = index('parent_id IS NOT NULL AND id > 0');
			const migrate = (target: string, indexes: ReturnType<typeof index>) =>
				migratePgInternal(
					pool,
					model([
						parentTable(),
						childTable([fkTo('parent_id', 'parent')], indexes),
					]),
					{ schema: target, fkAutoIndex: false },
				);

			const existing = await managedTables([
				parentTable(),
				childTable([], present),
			]);
			await expect(migrate(existing, present)).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key', 'validate_constraint'],
			});
			const refused = await managedTables([
				parentTable(),
				childTable([], fewer),
			]);
			await expect(migrate(refused, fewer)).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: expect.stringContaining('child.parent_id'),
			});
			await expect(foreignKeys(refused)).resolves.toEqual([]);

			const fresh = await managedTables([parentTable()]);
			await expect(migrate(fresh, fewer)).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: expect.stringContaining('child.parent_id'),
			});
			await expect(migrate(fresh, present)).resolves.toMatchObject({
				kind: 'applied',
			});
			await expect(foreignKeys(fresh)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: true },
			]);
		});

		it('F3 / owned referencing index: an index an after-generated-ddl assert owns admits the foreign key', async () => {
			const owned = [{ name: 'child_parent_id_owned', columns: ['parent_id'] }];
			const target = await managedTables([parentTable(), childTable([], [])]);
			const pool = await getTestPool();
			const step = {
				kind: 'assert' as const,
				id: 'child-parent-index',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: { indexes: [{ table: 'child', name: 'child_parent_id_owned' }] },
				inspect: async () => 'healthy' as const,
				apply: async () => undefined,
			};
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						childTable([fkTo('parent_id', 'parent')], owned),
					]),
					{ schema: target, steps: [step] },
				),
			).resolves.toMatchObject({
				kind: 'applied',
				applied: expect.arrayContaining([
					'add_foreign_key',
					'validate_constraint',
				]),
			});
		});

		it('F3 / created source automatic index: a created table referencing an existing one gets its automatic index', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([parentTable(), childTable([fkTo('parent_id', 'parent')], [])]),
					{ schema: target },
				),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['create_table', 'add_foreign_key'],
			});
			const indexes = (
				await pool.query<{ readonly definition: string }>(
					'SELECT indexdef AS definition FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname',
					[target, 'child'],
				)
			).rows.map(({ definition }) => definition);
			expect(indexes).toContain(
				`CREATE INDEX idx_child_parent_id ON ${target}.child USING btree (parent_id)`,
			);
		});

		it('F4 / declared notValid: adds the foreign key alone and leaves it NOT VALID', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			const desired = model([
				parentTable(),
				childTable([fkTo('parent_id', 'parent', { notValid: true })]),
			]);
			await expect(
				migratePgInternal(pool, desired, { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key'],
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
			]);
			await expect(
				migratePgInternal(pool, desired, { schema: target, mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		/** The public entry, on the physical model of a logical one. */
		const migrateLogical = (
			pool: Awaited<ReturnType<typeof getTestPool>>,
			desired: ModelIR,
			{ schema, ...options }: { schema: string; mode?: 'check' },
		) =>
			migratePg(
				pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						schema,
						model: desired,
					}),
				},
				options,
			);

		const DEFINED = `SELECT constraint_item.conname AS name, constraint_item.oid::text AS oid, replace(pg_catalog.pg_get_constraintdef(constraint_item.oid), $1 || '.', '') AS definition
			   FROM pg_catalog.pg_constraint constraint_item
			  WHERE constraint_item.conrelid = to_regclass($1 || '.child') AND constraint_item.contype = 'f'`;
		const definedKey = async (target: string) =>
			(await (await getTestPool()).query(DEFINED, [target])).rows[0];
		const LISTED = {
			match: 'FULL',
			onDelete: 'SET NULL',
			onDeleteColumns: ['parent_id'],
			deferred: true,
		} as const;
		const LISTED_SQL =
			'FOREIGN KEY (parent_id) REFERENCES parent(id) MATCH FULL ON DELETE SET NULL (parent_id) DEFERRABLE INITIALLY DEFERRED';

		it.each([
			[
				'a new table',
				LISTED,
				LISTED_SQL,
				true,
				['create_table', 'create_index', 'add_foreign_key'],
			],
			[
				'a new table, deferrable alone',
				{ deferrable: true },
				'FOREIGN KEY (parent_id) REFERENCES parent(id) DEFERRABLE',
				true,
				['create_table', 'create_index', 'add_foreign_key'],
			],
			[
				'an existing table',
				LISTED,
				LISTED_SQL,
				false,
				['add_foreign_key', 'validate_constraint'],
			],
			[
				'an existing table, not enforced',
				{ notEnforced: true },
				'FOREIGN KEY (parent_id) REFERENCES parent(id) NOT ENFORCED',
				false,
				['add_foreign_key'],
			],
		] as const)(
			'creates a foreign key with its attributes on %s',
			async (_label, attributes, definition, fresh, applied) => {
				const target = await managedTables(
					fresh ? [parentTable()] : [parentTable(), childTable()],
				);
				const pool = await getTestPool();
				const desired = model([
					parentTable(),
					childTable([fkTo('parent_id', 'parent', attributes)]),
				]);
				await expect(
					migrateLogical(pool, desired, { schema: target }),
				).resolves.toEqual({ kind: 'applied', applied: [...applied] });
				expect(await definedKey(target)).toMatchObject({ definition });
				await expect(
					migrateLogical(pool, desired, { schema: target, mode: 'check' }),
				).resolves.toEqual({ kind: 'no-drift' });
			},
		);

		it('refuses a managed foreign key made deferrable by hand, with both timings', async () => {
			const desired = [
				parentTable(),
				childTable([fkTo('parent_id', 'parent')]),
			];
			const target = await managedTables(desired);
			const pool = await getTestPool();
			await pool.query(
				`ALTER TABLE "${target}".child ALTER CONSTRAINT fk_child_parent_id DEFERRABLE`,
			);
			const before = await definedKey(target);
			await expect(
				migrateLogical(pool, model(desired), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: expect.stringContaining(
					'DEFERRABLE INITIALLY IMMEDIATE → NOT DEFERRABLE (foreign key fk_child_parent_id on child)',
				),
			});
			expect(await definedKey(target)).toEqual(before);
		});

		it('converges a managed foreign key that has another live name', async () => {
			const desired = [
				parentTable(),
				childTable([fkTo('parent_id', 'parent')]),
			];
			const target = await managedTables(desired);
			const pool = await getTestPool();
			await pool.query(
				`ALTER TABLE "${target}".child RENAME CONSTRAINT fk_child_parent_id TO renamed_fk`,
			);
			const before = await definedKey(target);
			await expect(
				migrateLogical(pool, model(desired), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
			const parent = parentTable();
			const child = childTable([
				recordForeignKeyName(fkTo('parent_id', 'parent'), {
					name: 'declared_fk',
					source: 'declaration',
				}),
			]);
			await expect(
				migrateLogical(pool, model([parent, child]), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
			const wider = model([
				parent,
				{ ...child, columns: [...child.columns, intColumn('extra', true)] },
			]);
			await expect(
				migrateLogical(pool, wider, { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['add_column'] });
			await pool.query(`SELECT extra FROM "${target}".child`);
			expect(await definedKey(target)).toEqual(before);
		});

		describe('adoption of a table with foreign-key attributes', () => {
			const ALL =
				'MATCH FULL ON DELETE SET NULL (b) DEFERRABLE INITIALLY DEFERRED';
			const DECLARED = {
				match: 'FULL',
				onDelete: 'SET NULL',
				onDeleteColumns: ['b'],
				deferred: true,
			} as const;
			async function adopts(
				live: string,
				attributes: Partial<TableIR['foreignKeys'][number]>,
			) {
				const parent: TableIR = {
					name: 'parent',
					columns: [
						intColumn('id'),
						intColumn('a'),
						intColumn('b'),
						intColumn('c'),
					],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [
						{ name: 'parent_key', columns: ['a', 'b', 'c'], unique: true },
					],
				};
				const target = await managedTables([parent]);
				const pool = await getTestPool();
				await pool.query(
					`CREATE TABLE "${target}".child (id integer CONSTRAINT pk_child PRIMARY KEY, a integer, b integer, c integer, CONSTRAINT manual_fk FOREIGN KEY (a, b, c) REFERENCES "${target}".parent (a, b, c) ${live})`,
				);
				const before = await definedKey(target);
				const result = await migrateLogical(
					pool,
					model([
						parent,
						{
							name: 'child',
							adopt: true,
							columns: [
								intColumn('id'),
								intColumn('a', true),
								intColumn('b', true),
								intColumn('c', true),
							],
							primaryKey: 'id',
							foreignKeys: [
								recordForeignKeyName(
									{
										columns: ['a', 'b', 'c'],
										references: { table: 'parent', columns: ['a', 'b', 'c'] },
										...attributes,
									},
									{ name: 'declared_fk', source: 'declaration' },
								),
							],
							indexes: [],
						},
					]),
					{ schema: target },
				).catch((error: unknown) => error);
				expect(await definedKey(target)).toEqual(before);
				return result;
			}

			it.each<[string, string, Partial<TableIR['foreignKeys'][number]>]>([
				[
					'another match type',
					ALL,
					{ onDelete: 'SET NULL', onDeleteColumns: ['b'], deferred: true },
				],
				['another list', ALL, { ...DECLARED, onDeleteColumns: ['a'] }],
				[
					'another timing',
					ALL,
					{ ...DECLARED, deferred: false, deferrable: true },
				],
			])('refuses %s', async (_label, live, attributes) => {
				expect(await adopts(live, attributes)).toMatchObject({
					refusal: 'adoption-refused',
				});
			});

			it.each<[string, string, Partial<TableIR['foreignKeys'][number]>]>([
				['the same attributes, under another name', ALL, DECLARED],
				[
					'a list in another order',
					'ON DELETE SET NULL (b, a)',
					{ onDelete: 'SET NULL', onDeleteColumns: ['a', 'b'] },
				],
				[
					'a list of every column against none',
					'ON DELETE SET NULL (c, b, a)',
					{ onDelete: 'SET NULL' },
				],
				['deferrable false against absent', '', { deferrable: false }],
				['notValid against a validated key', '', { notValid: true }],
			])('adopts %s', async (_label, live, attributes) => {
				expect(await adopts(live, attributes)).toEqual({
					kind: 'applied',
					applied: ['adopt_table'],
				});
			});
		});

		it('F4 / constraint name held: a foreign key under a name a constraint of the table holds refuses', async () => {
			const pool = await getTestPool();
			const parent: TableIR = {
				name: 'parent',
				columns: [intColumn('id')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			const child = (foreignKeys: TableIR['foreignKeys']): TableIR => ({
				name: 'child',
				columns: [intColumn('id'), intColumn('a', true), intColumn('b', true)],
				primaryKey: 'id',
				foreignKeys,
				indexes: [
					{ name: 'child_a_index', columns: ['a'] },
					{ name: 'child_b_index', columns: ['b'] },
				],
			});
			// Physical names: the logical snapshot's names, with the foreign keys renamed as declared.
			const physical = (
				target: string,
				foreignKeys: TableIR['foreignKeys'],
			) => {
				const logical = createPgPhysicalModel({
					mode: 'logical',
					schema: target,
					model: model([parent, child(foreignKeys)]),
				});
				const tables = [...logical.model.tables.values()].map((table) =>
					table.name !== 'child'
						? table
						: {
								...table,
								foreignKeys: table.foreignKeys.map((foreignKey) => {
									const name = foreignKeys.find(
										(declared) => declared.columns[0] === foreignKey.columns[0],
									)?.name;
									return name === undefined
										? foreignKey
										: { ...foreignKey, name };
								}),
							},
				);
				return createPgPhysicalModel({
					mode: 'physical',
					schema: target,
					model: model(tables),
				});
			};
			const target = await indexSchema();
			await expect(
				migratePg(
					pool,
					{
						physical: physical(target, [
							{
								name: 'fk_x',
								columns: ['a'],
								references: { table: 'parent', columns: ['id'] },
							},
						]),
					},
					{ initialize: 'pristine' },
				),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePg(pool, {
					physical: physical(target, [
						{
							name: 'fk_y',
							columns: ['a'],
							references: { table: 'parent', columns: ['id'] },
						},
						{
							name: 'fk_x',
							columns: ['b'],
							references: { table: 'parent', columns: ['id'] },
							notValid: true,
						},
					]),
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_x on child: a constraint of that name already exists; drop it or rename the declaration first',
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_x', valid: true },
			]);
		});

		it('A1 / converge retry: validates a managed NOT VALID foreign key once declared valid', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			await expect(
				migrateLogical(
					pool,
					model([
						parentTable(),
						childTable([fkTo('parent_id', 'parent', { notValid: true })]),
					]),
					{ schema: target },
				),
			).resolves.toEqual({ kind: 'applied', applied: ['add_foreign_key'] });
			const desired = model([
				parentTable(),
				childTable([fkTo('parent_id', 'parent')]),
			]);
			expect(
				stepKinds(
					await migrateLogical(pool, desired, {
						schema: target,
						mode: 'check',
					}),
				),
			).toEqual(['validate_constraint']);
			await expect(
				migrateLogical(pool, desired, { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['validate_constraint'],
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: true },
			]);
			await expect(
				migrateLogical(pool, desired, { schema: target, mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it.each(['fk_child_parent_id', 'declared_fk'])(
			'validates a managed foreign key under its live name when %s is declared',
			async (declaredName) => {
				const target = await managedTables([parentTable(), childTable()]);
				const pool = await getTestPool();
				await migrateLogical(
					pool,
					model([
						parentTable(),
						childTable([fkTo('parent_id', 'parent', { notValid: true })]),
					]),
					{ schema: target },
				);
				const named = recordForeignKeyName(fkTo('parent_id', 'parent'), {
					name: declaredName,
					source: 'declaration',
				});
				await expect(
					migrateLogical(pool, model([parentTable(), childTable([named])]), {
						schema: target,
					}),
				).resolves.toEqual({
					kind: 'applied',
					applied: ['validate_constraint'],
				});
				await expect(foreignKeys(target)).resolves.toEqual([
					{ table: 'child', name: 'fk_child_parent_id', valid: true },
				]);
			},
		);

		it('F5 / to a created table: plans the created table, the dependent addition and its validation', async () => {
			const owners: TableIR = {
				name: 'owners',
				columns: [intColumn('id')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			const desired = model([
				owners,
				childTable([fkTo('parent_id', 'owners')]),
			]);
			const steps = plannedSteps(
				await migratePgInternal(pool, desired, {
					schema: target,
					mode: 'check',
				}),
			);
			expect(steps.map(({ kind }) => kind)).toEqual([
				'create_table',
				'add_foreign_key',
				'validate_constraint',
			]);
			expect(steps[1]?.dependencyOrder).toEqual([steps[0]?.stepKey]);
			expect(steps[2]?.dependencyOrder).toEqual([steps[1]?.stepKey]);
			await expect(
				migratePgInternal(pool, desired, { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['create_table', 'add_foreign_key', 'validate_constraint'],
			});
		});

		it('F5 / created unique key: the split addition depends on the unique index its created target builds', async () => {
			const owners: TableIR = {
				name: 'owners',
				columns: [intColumn('id'), intColumn('code')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [
					{ name: 'owners_code_unique', columns: ['code'], unique: true },
				],
			};
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			const desired = model([
				owners,
				childTable([
					{
						columns: ['parent_id'],
						references: { table: 'owners', columns: ['code'] },
					},
				]),
			]);
			const steps = plannedSteps(
				await migratePgInternal(pool, desired, {
					schema: target,
					mode: 'check',
				}),
			);
			expect(steps.map(({ kind }) => kind)).toEqual([
				'create_table',
				'create_index',
				'add_foreign_key',
				'validate_constraint',
			]);
			expect([...(steps[2]?.dependencyOrder ?? [])].sort()).toEqual(
				[steps[0]?.stepKey, steps[1]?.stepKey].sort(),
			);
		});

		it('F7 / referenced key: refuses a foreign key to columns of an existing table that are not a key', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						childTable([
							{
								columns: ['parent_id'],
								references: { table: 'parent', columns: ['code'] },
							},
						]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses fresh foreign key fk_child_parent_id: referenced columns parent(code) have no declared qualifying unique key',
			});
		});

		it('F8 / order: builds the referenced unique index before the created tables, which depend on it', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			const desired = model([
				parentTable([
					{ name: 'parent_code_unique', columns: ['code'], unique: true },
				]),
				{
					...childTable(
						[
							{
								columns: ['parent_code'],
								references: { table: 'parent', columns: ['code'] },
							},
						],
						[{ name: 'child_parent_code_index', columns: ['parent_code'] }],
					),
					columns: [intColumn('id'), textColumn('parent_code', true)],
				},
			]);
			const steps = plannedSteps(
				await migratePgInternal(pool, desired, {
					schema: target,
					mode: 'check',
					...buildOption,
				}),
			);
			expect(steps.map(({ kind }) => kind)).toEqual([
				'create_index',
				'create_table',
				'create_index',
				'add_foreign_key',
			]);
			expect(steps[3]?.dependencyOrder).toContain(steps[0]?.stepKey);
			// The moved index commits before the group: a failed group keeps it.
			const failing = await managedTables([parentTable()]);
			await pool.query(
				`CREATE VIEW "${failing}".child_parent_code_index AS SELECT 1 AS one`,
			);
			await expect(
				migratePgInternal(pool, desired, { schema: failing, ...buildOption }),
			).resolves.toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0'],
			});
			await expect(
				liveIndexOid(failing, 'parent_code_unique'),
			).resolves.not.toBeNull();
			await expect(liveIndexOid(failing, 'child')).resolves.toBeNull();
			await expect(
				migratePgInternal(pool, desired, { schema: target, ...buildOption }),
			).resolves.toEqual({
				kind: 'applied',
				applied: [
					'create_index',
					'create_table',
					'create_index',
					'add_foreign_key',
				],
			});
		});

		it('F8 / transitive move: moves the key index with the columns it needs, and nothing else', async () => {
			const base: TableIR = {
				name: 'parent',
				columns: [intColumn('id')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			const target = await managedTables([base]);
			const pool = await getTestPool();
			const desired = model([
				{
					...base,
					columns: [
						intColumn('id'),
						textColumn('code', true),
						textColumn('label', true),
						textColumn('extra', true),
					],
					indexes: [
						{
							name: 'parent_code_unique',
							columns: ['code'],
							unique: true,
							include: ['label'],
						},
					],
				},
				{
					...childTable(
						[
							{
								columns: ['parent_code'],
								references: { table: 'parent', columns: ['code'] },
							},
						],
						[{ name: 'child_parent_code_index', columns: ['parent_code'] }],
					),
					columns: [intColumn('id'), textColumn('parent_code', true)],
				},
			]);
			const checked = await migratePgInternal(pool, desired, {
				schema: target,
				mode: 'check',
				...buildOption,
			});
			expect(
				(
					checked as {
						readonly steps: readonly {
							readonly kind: string;
							readonly details: string;
						}[];
					}
				).steps.map(({ kind, details }) => `${kind}:${details}`),
			).toEqual([
				expect.stringMatching(/^add_column:.*code/),
				expect.stringMatching(/^add_column:.*label/),
				expect.stringMatching(/^create_index:/),
				expect.stringMatching(/^create_table:/),
				expect.stringMatching(/^create_index:/),
				expect.stringMatching(/^add_foreign_key:/),
				expect.stringMatching(/^add_column:.*extra/),
			]);
			// The moved columns and index commit before the group; the independent column waits.
			const failing = await managedTables([base]);
			await pool.query(
				`CREATE VIEW "${failing}".child_parent_code_index AS SELECT 1 AS one`,
			);
			await expect(
				migratePgInternal(pool, desired, { schema: failing, ...buildOption }),
			).resolves.toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0', 'converge:1', 'converge:2'],
			});
			await expect(
				pool.query(
					'SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
					[failing, 'parent'],
				),
			).resolves.toMatchObject({
				rows: [
					{ column_name: 'id' },
					{ column_name: 'code' },
					{ column_name: 'label' },
				],
			});
			await expect(
				liveIndexOid(failing, 'parent_code_unique'),
			).resolves.not.toBeNull();
			await expect(
				migratePgInternal(pool, desired, { schema: target, ...buildOption }),
			).resolves.toMatchObject({ kind: 'applied' });
		});

		it('F8 / independent steps keep their order: a failed group rolls back before an independent column', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE VIEW "${target}".fresh_collision AS SELECT 1 AS one`,
			);
			const desired = model([
				{
					...parentTable(),
					columns: [...parentTable().columns, intColumn('extra', true)],
				},
				{
					name: 'fresh',
					columns: [intColumn('id'), intColumn('code')],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [{ name: 'fresh_collision', columns: ['code'] }],
				},
			]);
			expect(
				stepKinds(
					await migratePgInternal(pool, desired, {
						schema: target,
						mode: 'check',
					}),
				),
			).toEqual(['create_table', 'create_index', 'add_column']);
			await expect(
				migratePgInternal(pool, desired, { schema: target }),
			).rejects.toMatchObject({
				refusal: 'execution-refused',
				message: expect.stringContaining('already exists'),
			});
			await expect(liveIndexOid(target, 'fresh')).resolves.toBeNull();
		});

		it('F9 / existing partition: refuses a foreign key added to an existing partition', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".measures (id integer NOT NULL, parent_id integer) PARTITION BY RANGE (id); CREATE TABLE "${target}".measures_low PARTITION OF "${target}".measures FOR VALUES FROM (0) TO (100)`,
			);
			const partition: TableIR = {
				name: 'measures_low',
				adopt: true,
				columns: [intColumn('id'), intColumn('parent_id', true)],
				foreignKeys: [],
				indexes: [],
			};
			await expect(
				migratePgInternal(pool, model([parentTable(), partition]), {
					schema: target,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			const { adopt: _adopt, ...managedPartition } = partition;
			const leafIndex = [
				{ name: 'measures_low_parent_id_index', columns: ['parent_id'] },
			];
			// A partition is not partitioned: its index alone is built.
			await expect(
				migratePgInternal(
					pool,
					model([parentTable(), { ...managedPartition, indexes: leafIndex }]),
					{ schema: target, ...buildOption },
				),
			).resolves.toEqual({ kind: 'applied', applied: ['create_index'] });
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						{
							...managedPartition,
							foreignKeys: [fkTo('parent_id', 'parent')],
							indexes: [
								{
									name: 'measures_low_parent_id_index',
									columns: ['parent_id'],
								},
							],
						},
					]),
					{ schema: target, ...buildOption },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_measures_low_parent_id on measures_low: a partitioned table or a partition is involved',
			});
		});

		const partitionedEvents = (
			foreignKeys: TableIR['foreignKeys'] = [],
		): TableIR => ({
			name: 'events',
			columns: [intColumn('id'), intColumn('parent_id', true)],
			primaryKey: 'id',
			foreignKeys,
			indexes: [{ name: 'events_parent_id_index', columns: ['parent_id'] }],
			partition: { strategy: 'RANGE', columns: ['id'] },
		});

		it('F9 / partitioned source: refuses a foreign key on an existing partitioned table', async () => {
			const target = await managedTables([parentTable(), partitionedEvents()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						partitionedEvents([fkTo('parent_id', 'parent')]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_events_parent_id on events: a partitioned table or a partition is involved',
			});
		});

		it('F9 / existing partitioned target: refuses a foreign key to an existing partitioned table', async () => {
			const target = await managedTables([partitionedEvents(), childTable()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						partitionedEvents(),
						childTable([fkTo('parent_id', 'events')]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_child_parent_id on child: a partitioned table or a partition is involved',
			});
		});

		it('F9 / created partitioned target: refuses a foreign key to a partitioned table the call creates', async () => {
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						partitionedEvents(),
						childTable([fkTo('parent_id', 'events')]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_child_parent_id on child: a partitioned table or a partition is involved',
			});
			await expect(liveIndexOid(target, 'events')).resolves.toBeNull();
		});

		it('F9 / created partitioned source: refuses a created partitioned table referencing an existing one', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						partitionedEvents([fkTo('parent_id', 'parent')]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_events_parent_id on events: a partitioned table or a partition is involved',
			});
		});

		it('F10 / other schema: refuses a foreign key to a table in another schema', async () => {
			const other = await indexSchema();
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${other}".remote (id integer PRIMARY KEY)`,
			);
			const remote = {
				columns: ['parent_id'],
				references: { schema: other, table: 'remote', columns: ['id'] },
			};
			const target = await managedTables([childTable()]);
			await expect(
				migratePgInternal(pool, model([childTable([remote])]), {
					schema: target,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_child_parent_id on child: it references a table in another schema',
			});
			await expect(
				migratePgInternal(
					pool,
					model([
						childTable(),
						childTable(
							[remote],
							[{ name: 'fresh_parent_id_index', columns: ['parent_id'] }],
							'fresh',
						),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_fresh_parent_id on fresh: it references a table in another schema',
			});
			// A local table of the same name created by the call does not stand for the remote one.
			await expect(
				migratePgInternal(
					pool,
					model([
						childTable(),
						{
							name: 'remote',
							columns: [intColumn('id')],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
						},
						childTable(
							[remote],
							[{ name: 'fresh_parent_id_index', columns: ['parent_id'] }],
							'fresh',
						),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses add_foreign_key fk_fresh_parent_id on fresh: it references a table in another schema',
			});
			await expect(liveIndexOid(target, 'remote')).resolves.toBeNull();
			await expect(liveIndexOid(target, 'fresh')).resolves.toBeNull();
		});

		describe('adoption of a table that lacks parts (#2052)', () => {
			const childIndex = {
				name: 'child_parent_id_index',
				columns: ['parent_id'],
			};
			const rankIndex = { name: 'child_rank_index', columns: ['rank'] };
			const rankedChild = (extra: Partial<TableIR> = {}): TableIR => ({
				...childTable(),
				columns: [
					intColumn('id'),
					intColumn('parent_id', true),
					intColumn('rank', true),
				],
				...extra,
			});
			const plainParent: TableIR = {
				...parentTable(),
				columns: [intColumn('id')],
			};

			/** A schema with an empty current ledger and tables that dbsp did not create. */
			async function restored(...statements: string[]): Promise<string> {
				const target = await indexSchema();
				const pool = await getTestPool();
				await migratePg(pool, programOf(target, []), {
					initialize: 'pristine',
				});
				for (const statement of statements)
					await pool.query(statement.replaceAll('@', `"${target}"`));
				expect(await eventCount(target)).toBe(0);
				return target;
			}

			const programOf = (
				target: string,
				tables: readonly TableIR[],
				withIndexes = true,
			) => ({
				physical: createPgPhysicalModel({
					mode: 'logical',
					model: model(tables),
					schema: target,
				}),
				...(withIndexes ? buildOption : {}),
			});
			const adoptExisting = { initialize: 'adopt-existing' } as const;
			const converge = async (
				target: string,
				tables: readonly TableIR[],
				initialize: 'never' | 'adopt-existing' = 'adopt-existing',
			) =>
				migratePg(await getTestPool(), programOf(target, tables), {
					initialize,
				});
			const checkOf = async (
				target: string,
				tables: readonly TableIR[],
				initialize: 'never' | 'adopt-existing' = 'never',
			) =>
				migratePg(await getTestPool(), programOf(target, tables), {
					initialize,
					mode: 'check',
				});

			const expectNoDrift = async (
				target: string,
				tables: readonly TableIR[],
			) => expect(await checkOf(target, tables)).toEqual({ kind: 'no-drift' });

			const createParent = 'CREATE TABLE @.parent (id integer PRIMARY KEY)';
			const createChild =
				'CREATE TABLE @.child (id integer PRIMARY KEY, parent_id integer)';
			const createRankedChild =
				'CREATE TABLE @.child (id integer PRIMARY KEY, parent_id integer, rank integer)';
			const createChildIndex =
				'CREATE INDEX child_parent_id_index ON @.child (parent_id)';

			it.each([
				['every declared table that exists', false],
				['the tables marked adopt', true],
			])('adds a missing index to %s', async (_label, marked) => {
				const target = await restored(
					createParent,
					createRankedChild,
					createChildIndex,
				);
				const kept = await liveIndexOid(target, 'child_parent_id_index');
				const desired = [
					plainParent,
					rankedChild({ indexes: [childIndex, rankIndex] }),
				];
				const adopting: readonly TableIR[] = marked
					? desired.map((declared) => ({ ...declared, adopt: true }))
					: desired;
				const initialize = marked ? 'never' : 'adopt-existing';
				const steps = [
					'adopt_table',
					'adopt_table',
					'adopt_index',
					'create_index',
				];

				const checked = await checkOf(target, adopting, initialize);
				if (checked.kind !== 'would-apply') throw new Error(checked.kind);
				expect(
					checked.steps.map((step) => [
						step.kind,
						'address' in step ? step.address?.name : undefined,
					]),
				).toEqual([
					['adopt_table', 'parent'],
					['adopt_table', 'child'],
					['adopt_index', 'child_parent_id_index'],
					['create_index', 'child_rank_index'],
				]);
				expect(await eventCount(target)).toBe(0);
				await expect(
					liveIndexOid(target, 'child_rank_index'),
				).resolves.toBeNull();

				await expect(converge(target, adopting, initialize)).resolves.toEqual({
					kind: 'applied',
					applied: steps,
				});
				const { rows: adopted } = await (await getTestPool()).query(
					`SELECT address_name FROM "${target}".dbsp_ledger_event
					 WHERE event_kind = 'adopt' ORDER BY recorded_at`,
				);
				expect(adopted.map(({ address_name }) => address_name)).toEqual([
					'parent',
					'child',
					'child_parent_id_index',
				]);
				await expect(
					liveIndexOid(target, 'child_parent_id_index'),
				).resolves.toBe(kept);
				await expect(
					liveIndexOid(target, 'child_rank_index'),
				).resolves.not.toBeNull();
				await expectNoDrift(target, desired);
			});

			it('adopts and completes a table in one call when the schema has no ledger', async () => {
				const target = await indexSchema();
				await (await getTestPool()).query(
					`CREATE TABLE "${target}".child (id integer PRIMARY KEY, parent_id integer)`,
				);
				const desired = [rankedChild({ indexes: [childIndex, rankIndex] })];
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: [
						'adopt_table',
						'add_column',
						'create_index',
						'create_index',
					],
				});
				await expectNoDrift(target, desired);
			});

			it('adds a missing column with its index and foreign key, and records only what existed', async () => {
				const target = await restored(
					createParent,
					'CREATE TABLE @.child (id integer PRIMARY KEY)',
				);
				const desired = [
					plainParent,
					childTable([fkTo('parent_id', 'parent')], [childIndex]),
				];
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: [
						'adopt_table',
						'adopt_table',
						'add_column',
						'create_index',
						'add_foreign_key',
						'validate_constraint',
					],
				});
				await expect(foreignKeys(target)).resolves.toEqual([
					{ table: 'child', name: 'fk_child_parent_id', valid: true },
				]);
				const { rows } = await (await getTestPool()).query<{
					shape: TableIR;
				}>(
					`SELECT CASE event_kind WHEN 'adopt' THEN observed ELSE declared END->'shape' AS shape
					 FROM "${target}".dbsp_ledger_event
					 WHERE event_kind IN ('adopt-intent', 'adopt') AND address_kind = 'table' AND address_name = 'child'`,
				);
				expect(
					rows.map(({ shape }) => [
						shape.columns.map(({ name }) => name),
						shape.indexes,
						shape.foreignKeys,
					]),
				).toEqual([
					[['id'], [], []],
					[['id'], [], []],
				]);
				await expectNoDrift(target, desired);
			});

			it('adds a foreign key from a managed table to a table the call adopts', async () => {
				const target = await managedTables([childTable()]);
				await (await getTestPool()).query(
					`CREATE TABLE "${target}".parent (id integer PRIMARY KEY)`,
				);
				const desired = [
					plainParent,
					childTable([fkTo('parent_id', 'parent')]),
				];
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_table', 'add_foreign_key', 'validate_constraint'],
				});
				await expect(foreignKeys(target)).resolves.toEqual([
					{ table: 'child', name: 'fk_child_parent_id', valid: true },
				]);
				await expectNoDrift(target, desired);
			});

			it('creates a table with a foreign key to a table the call adopts', async () => {
				const target = await restored(createParent);
				const desired = [
					plainParent,
					childTable([fkTo('parent_id', 'parent')]),
				];
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: [
						'adopt_table',
						'create_table',
						'create_index',
						'add_foreign_key',
					],
				});
				await expect(foreignKeys(target)).resolves.toEqual([
					{ table: 'child', name: 'fk_child_parent_id', valid: true },
				]);
				await expectNoDrift(target, desired);
			});

			it('keeps the adoption when a unique index fails, and builds the index alone afterwards', async () => {
				const target = await restored(
					createRankedChild,
					createChildIndex,
					'INSERT INTO @.child VALUES (1, NULL, 7), (2, NULL, 7)',
				);
				const desired = [
					rankedChild({
						indexes: [childIndex, { ...rankIndex, unique: true }],
					}),
				];
				await expect(converge(target, desired)).resolves.toMatchObject({
					kind: 'partially-applied',
					completedStepKeys: [
						'converge:0:adoption',
						'converge:1:index-adoption',
					],
					notStartedStepKeys: ['converge:2'],
				});
				await expect(
					liveIndexOid(target, 'child_rank_index'),
				).resolves.toBeNull();
				await (await getTestPool()).query(
					`UPDATE "${target}".child SET rank = id`,
				);
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: ['create_index'],
				});
				await expectNoDrift(target, desired);
			});

			it('keeps the foreign key NOT VALID over an orphan row, and validates it alone afterwards', async () => {
				const target = await restored(
					createParent,
					createChild,
					createChildIndex,
					'INSERT INTO @.child VALUES (1, 99)',
				);
				const desired = [
					plainParent,
					childTable([fkTo('parent_id', 'parent')]),
				];
				await expect(converge(target, desired)).resolves.toMatchObject({
					kind: 'partially-applied',
					notStartedStepKeys: ['converge:4'],
				});
				await expect(foreignKeys(target)).resolves.toEqual([
					{ table: 'child', name: 'fk_child_parent_id', valid: false },
				]);
				await (await getTestPool()).query(`DELETE FROM "${target}".child`);
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: ['validate_constraint'],
				});
				await expectNoDrift(target, desired);
			});

			it('adds a column that a partitioned table and its partition both lack once', async () => {
				const target = await restored(
					'CREATE TABLE @.events (id integer PRIMARY KEY) PARTITION BY RANGE (id)',
					'CREATE TABLE @.events_low PARTITION OF @.events FOR VALUES FROM (0) TO (100)',
				);
				const columns = [intColumn('id'), intColumn('rank', true)];
				const desired: TableIR[] = [
					{
						name: 'events',
						columns,
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
						partition: { strategy: 'RANGE', columns: ['id'] },
					},
					{
						name: 'events_low',
						columns,
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
					},
				];
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_table', 'adopt_table', 'add_column'],
				});
				await expectNoDrift(target, desired);
			});

			it('adds that column when the partition key is an expression', async () => {
				const target = await restored(
					'CREATE TABLE @.events (id integer NOT NULL) PARTITION BY RANGE ((id + 1))',
					'CREATE TABLE @.events_low PARTITION OF @.events (PRIMARY KEY (id)) FOR VALUES FROM (0) TO (100)',
				);
				const columns = [intColumn('id'), intColumn('rank', true)];
				const desired: TableIR[] = [
					{ name: 'events', columns, foreignKeys: [], indexes: [] },
					{
						name: 'events_low',
						columns,
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
					},
				];
				await expect(converge(target, desired)).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_table', 'adopt_table', 'add_column'],
				});
				await expectNoDrift(target, desired);
			});

			it('refuses a partition whose inherited foreign key the model keeps there only', async () => {
				const target = await restored(
					createParent,
					'CREATE TABLE @.events (id integer PRIMARY KEY, parent_id integer) PARTITION BY RANGE (id)',
					'ALTER TABLE @.events ADD CONSTRAINT fk_events_parent_id FOREIGN KEY (parent_id) REFERENCES @.parent (id)',
					'CREATE TABLE @.events_low PARTITION OF @.events FOR VALUES FROM (0) TO (100)',
				);
				const events = (foreignKeys: TableIR['foreignKeys']): TableIR => ({
					name: 'events',
					columns: [intColumn('id'), intColumn('parent_id', true)],
					primaryKey: 'id',
					foreignKeys,
					indexes: [],
					partition: { strategy: 'RANGE', columns: ['id'] },
				});
				const pool = await getTestPool();
				const run = (tables: readonly TableIR[]) =>
					migratePg(
						pool,
						{
							physical: createPgPhysicalModel({
								mode: 'logical',
								model: model(tables),
								schema: target,
								fkAutoIndex: false,
							}),
							...buildOption,
						},
						adoptExisting,
					);
				const key = fkTo('parent_id', 'parent');
				await expect(run([plainParent, events([key])])).resolves.toMatchObject({
					kind: 'applied',
				});
				const before = await eventCount(target);
				await expect(
					run([
						plainParent,
						events([]),
						{
							name: 'events_low',
							columns: [intColumn('id'), intColumn('parent_id', true)],
							primaryKey: 'id',
							foreignKeys: [key],
							indexes: [childIndex],
						},
					]),
				).rejects.toMatchObject({
					refusal: 'adoption-refused',
					changes: [
						{ kind: 'create_index', table: 'events_low' },
						{ kind: 'add_foreign_key', table: 'events_low' },
					],
				});
				expect(await eventCount(target)).toBe(before);
			});

			describe('two foreign keys to one table name in two schemas', () => {
				async function twoTargets() {
					const other = await restored(createParent);
					const target = await restored(
						createParent,
						`CREATE TABLE @.child (id integer CONSTRAINT child_pk PRIMARY KEY, parent_id integer
						 CONSTRAINT other_parent REFERENCES "${other}".parent (id))`,
						createChildIndex,
					);
					const key = (name: string, schema?: string) => ({
						name,
						columns: ['parent_id'],
						references: {
							table: 'parent',
							columns: ['id'],
							...(schema === undefined ? {} : { schema }),
						},
					});
					const run = (pool: pg.Pool) =>
						migratePg(
							pool,
							{
								physical: createPgPhysicalModel({
									mode: 'physical',
									model: model([
										{ ...plainParent, primaryKeyName: 'parent_pkey' },
										{
											...childTable([
												key('other_parent', other),
												key('own_parent'),
											]),
											primaryKeyName: 'child_pk',
										},
									]),
									schema: target,
								}),
								existingTableIndexes: 'build-in-transaction',
							},
							{ initialize: 'adopt-existing' },
						);
					return { other, target, run };
				}

				it('records the one that existed', async () => {
					const { target, run } = await twoTargets();
					const pool = await getTestPool();
					await expect(run(pool)).resolves.toMatchObject({ kind: 'applied' });
					const { rows } = await pool.query<{ names: string[] }>(
						`SELECT ARRAY(SELECT key->>'name' FROM pg_catalog.jsonb_array_elements(declared->'shape'->'foreignKeys') key) AS names
						 FROM "${target}".dbsp_ledger_event
						 WHERE event_kind = 'adopt-intent' AND address_kind = 'table' AND address_name = 'child'`,
					);
					expect(rows).toEqual([{ names: ['other_parent'] }]);
				});

				it('refuses the adoption when the missing one changes before the table lock', async () => {
					const { target, run } = await twoTargets();
					const pool = await getTestPool();
					let swapped = false;
					const watched = interceptingPool(async (sql) => {
						if (
							!swapped &&
							sql ===
								`LOCK TABLE ONLY "${target}"."child" IN SHARE UPDATE EXCLUSIVE MODE`
						) {
							swapped = true;
							await pool.query(
								`ALTER TABLE "${target}".child DROP CONSTRAINT other_parent,
								 ADD CONSTRAINT own_parent FOREIGN KEY (parent_id) REFERENCES "${target}".parent (id)`,
							);
						}
						return undefined;
					});
					try {
						await expect(run(watched)).rejects.toMatchObject({
							refusal: 'adoption-refused',
							detail: 'declared adoption for child refuses live shape mismatch',
						});
					} finally {
						await watched.end();
					}
					expect(swapped).toBe(true);
					await expect(foreignKeys(target)).resolves.toEqual([
						{ table: 'child', name: 'own_parent', valid: true },
					]);
				});
			});

			const missingRankIndex = rankedChild({
				indexes: [childIndex, rankIndex],
			});
			it.each<{
				readonly name: string;
				readonly statements: readonly string[];
				readonly desired: readonly TableIR[];
				readonly refused?: string;
				readonly withIndexes?: boolean;
			}>([
				{
					name: 'another column type beside a missing index',
					statements: [
						'CREATE TABLE @.child (id integer PRIMARY KEY, parent_id text, rank integer)',
						createChildIndex,
					],
					desired: [missingRankIndex],
				},
				{
					name: 'another type on a second table',
					statements: [
						createRankedChild,
						createChildIndex,
						'CREATE TABLE @.parent (id bigint PRIMARY KEY)',
					],
					desired: [missingRankIndex, plainParent],
					refused: 'parent',
				},
				{
					name: 'a missing index without the index option',
					statements: [createRankedChild, createChildIndex],
					desired: [missingRankIndex],
					withIndexes: false,
				},
				{
					name: 'a missing CHECK',
					statements: [createRankedChild, createChildIndex],
					desired: [
						rankedChild({
							checkConstraints: [
								{ name: 'child_rank_positive', expression: 'rank > 0' },
							],
						}),
					],
				},
				{
					name: 'a missing column with a function default',
					statements: [createChild, createChildIndex],
					desired: [
						{
							...childTable(),
							columns: [
								...childTable().columns,
								{
									name: 'created_at',
									type: 'timestamp',
									nullable: false,
									default: 'now()',
								},
							],
						},
					],
				},
				{
					name: 'a NOT NULL column that the model makes nullable',
					statements: [
						'CREATE TABLE @.child (id integer PRIMARY KEY, parent_id integer NOT NULL)',
						createChildIndex,
					],
					desired: [childTable()],
				},
			])(
				'refuses $name and adopts nothing',
				async ({ statements, desired, refused = 'child', withIndexes }) => {
					const target = await restored(...statements);
					await expect(
						migratePg(
							await getTestPool(),
							programOf(target, desired, withIndexes),
							adoptExisting,
						),
					).rejects.toMatchObject({
						refusal: 'adoption-refused',
						detail: `declared adoption for ${refused} refuses live shape mismatch`,
					});
					expect(await eventCount(target)).toBe(0);
					await expect(
						liveIndexOid(target, 'child_rank_index'),
					).resolves.toBeNull();
				},
			);

			it('refuses a missing index on an expression as on a managed table, before the adoption', async () => {
				const target = await restored(
					createParent,
					createChild,
					createChildIndex,
				);
				await expect(
					converge(target, [
						childTable(),
						{
							...plainParent,
							indexes: [
								{
									name: 'parent_next_id',
									columns: [],
									expressions: ['(id + 1)'],
								},
							],
						},
					]),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses create_index parent_next_id on parent: an index on an expression cannot be added to an existing table',
				});
				expect(await eventCount(target)).toBe(0);
			});

			it('refuses the adoption when a missing index appears before the table lock', async () => {
				const target = await restored(
					createParent,
					'CREATE TABLE @.child (id integer PRIMARY KEY, parent_id integer REFERENCES @.parent (id))',
				);
				const pool = await getTestPool();
				let appeared = false;
				const watched = interceptingPool(async (sql) => {
					if (
						!appeared &&
						sql ===
							`LOCK TABLE ONLY "${target}"."child" IN SHARE UPDATE EXCLUSIVE MODE`
					) {
						appeared = true;
						await pool.query(createChildIndex.replaceAll('@', `"${target}"`));
					}
					return undefined;
				});
				try {
					await expect(
						migratePg(
							watched,
							programOf(target, [
								childTable([fkTo('parent_id', 'parent')]),
								plainParent,
							]),
							adoptExisting,
						),
					).rejects.toMatchObject({
						refusal: 'adoption-refused',
						detail: 'declared adoption for child refuses live shape mismatch',
					});
				} finally {
					await watched.end();
				}
				expect(appeared).toBe(true);
				await expect(
					liveIndexOid(target, 'child_parent_id_index'),
				).resolves.not.toBeNull();
				const { rows } = await pool.query(
					`SELECT address_name FROM "${target}".dbsp_ledger_event WHERE event_kind = 'adopt'`,
				);
				expect(rows).toEqual([]);
			});
		});

		it("F11 / undeclared or unmanaged target: keeps today's refusals", async () => {
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".legacy (id integer PRIMARY KEY)`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([childTable([fkTo('parent_id', 'legacy')])]),
					{
						schema: target,
					},
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change add_foreign_key',
			});
			const legacy: TableIR = {
				name: 'legacy',
				columns: [intColumn('id')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			await expect(
				migratePgInternal(
					pool,
					model([legacy, childTable([fkTo('parent_id', 'legacy')])]),
					{
						schema: target,
					},
				),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: 'converge refuses unmanaged live table legacy',
			});
		});

		it('F13 / existing key: a created table referencing an existing unique key moves nothing', async () => {
			const keyed = parentTable([
				{ name: 'parent_code_unique', columns: ['code'], unique: true },
			]);
			const target = await managedTables([keyed]);
			const pool = await getTestPool();
			const desired = model([
				parentTable([
					{ name: 'parent_code_unique', columns: ['code'], unique: true },
					{
						name: 'parent_code_id_unique',
						columns: ['code'],
						unique: true,
						include: ['id'],
					},
				]),
				{
					...childTable(
						[
							{
								columns: ['parent_code'],
								references: { table: 'parent', columns: ['code'] },
								notValid: true,
							},
						],
						[{ name: 'child_parent_code_index', columns: ['parent_code'] }],
					),
					columns: [intColumn('id'), textColumn('parent_code', true)],
				},
			]);
			const steps = plannedSteps(
				await migratePgInternal(pool, desired, {
					schema: target,
					mode: 'check',
					...buildOption,
				}),
			);
			expect(steps.map(({ kind }) => kind)).toEqual([
				'create_table',
				'create_index',
				'add_foreign_key',
				'create_index',
			]);
			expect(steps[2]?.dependencyOrder).toEqual([steps[0]?.stepKey]);
			await expect(
				migratePgInternal(pool, desired, { schema: target, ...buildOption }),
			).resolves.toEqual({
				kind: 'applied',
				applied: [
					'create_table',
					'create_index',
					'add_foreign_key',
					'create_index',
				],
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_code', valid: false },
			]);
		});

		it('G1 / group committed first: a failed validation leaves the created table and the addition committed', async () => {
			const owners: TableIR = {
				name: 'owners',
				columns: [intColumn('id')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			await pool.query(`INSERT INTO "${target}".child VALUES (1, 5)`);
			const result = await migratePgInternal(
				pool,
				model([owners, childTable([fkTo('parent_id', 'owners')])]),
				{ schema: target },
			);
			expect(result).toMatchObject({
				kind: 'partially-applied',
				completedStepKeys: ['converge:0', 'converge:1'],
				notStartedStepKeys: ['converge:2'],
			});
			await expect(liveIndexOid(target, 'owners')).resolves.not.toBeNull();
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
			]);
		});

		it('A2 / unmanaged same name: refuses to validate a NOT VALID foreign key made by hand', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`ALTER TABLE "${target}".child ADD CONSTRAINT fk_child_parent_id FOREIGN KEY (parent_id) REFERENCES "${target}".parent (id) NOT VALID`,
			);
			await expect(
				migrateLogical(
					pool,
					model([parentTable(), childTable([fkTo('parent_id', 'parent')])]),
					{
						schema: target,
					},
				),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail:
					'converge refuses validate_constraint fk_child_parent_id on child: dbsp does not manage a constraint of that name',
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
			]);
		});

		it('A2 / re-created under the recorded name: refuses a constraint recreated by hand', async () => {
			const target = await managedTables([parentTable(), childTable()]);
			const pool = await getTestPool();
			const notValid = model([
				parentTable(),
				childTable([fkTo('parent_id', 'parent', { notValid: true })]),
			]);
			await expect(
				migratePgInternal(pool, notValid, { schema: target }),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key'],
			});
			await pool.query(
				`ALTER TABLE "${target}".child DROP CONSTRAINT fk_child_parent_id; ALTER TABLE "${target}".child ADD CONSTRAINT fk_child_parent_id FOREIGN KEY (parent_id) REFERENCES "${target}".parent (id) NOT VALID`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([parentTable(), childTable([fkTo('parent_id', 'parent')])]),
					{
						schema: target,
					},
				),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail:
					'converge refuses validate_constraint fk_child_parent_id on child: dbsp does not manage a constraint of that name',
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
			]);
		});

		it('A5 / partitioned source validation: refuses to validate a foreign key on a partitioned table', async () => {
			const target = await managedTables([
				parentTable(),
				partitionedEvents([fkTo('parent_id', 'parent', { notValid: true })]),
			]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						partitionedEvents([fkTo('parent_id', 'parent')]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses validate_constraint fk_events_parent_id on events: a partitioned table or a partition is involved',
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'events', name: 'fk_events_parent_id', valid: false },
			]);
		});

		it('A5 / partitioned target validation: refuses to validate a foreign key to a partitioned table', async () => {
			const target = await managedTables([
				partitionedEvents(),
				childTable([fkTo('parent_id', 'events', { notValid: true })]),
			]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(
					pool,
					model([
						partitionedEvents(),
						childTable([fkTo('parent_id', 'events')]),
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail:
					'converge refuses validate_constraint fk_child_parent_id on child: a partitioned table or a partition is involved',
			});
			await expect(foreignKeys(target)).resolves.toEqual([
				{ table: 'child', name: 'fk_child_parent_id', valid: false },
			]);
		});

		it('A3 / CHECK validation: keeps refusing to validate a NOT VALID CHECK', async () => {
			const checked = (notValid: boolean): TableIR => ({
				...parentTable(),
				checkConstraints: [
					{
						name: 'parent_id_positive',
						expression: 'id > 0',
						...(notValid ? { notValid: true } : {}),
					},
				],
			});
			const target = await managedTables([checked(true)]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model([checked(false)]), { schema: target }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change validate_constraint',
			});
		});

		/** Mark a live index not valid, as a failed concurrent build leaves it. */
		async function invalidate(target: string, index: string): Promise<void> {
			const pool = await getTestPool();
			await pool.query(
				"UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = pg_catalog.to_regclass(format('%I.%I', $1::text, $2::text))",
				[target, index],
			);
		}

		it('B4 / order: lists invalid indexes by table then index name in code-unit order', async () => {
			const tables = [
				parentTable([
					{ name: 'idx_aaa', columns: ['code'] },
					{ name: 'idx_Zed', columns: ['id', 'code'] },
				]),
				childTable([], [{ name: 'zz_child_index', columns: ['parent_id'] }]),
			];
			const target = await managedTables(tables);
			const pool = await getTestPool();
			for (const [, index] of [
				['parent', 'idx_aaa'],
				['parent', 'idx_Zed'],
				['child', 'zz_child_index'],
			])
				await invalidate(target, index!);
			await expect(
				migratePgInternal(pool, model(tables), {
					schema: target,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: [
					invalidIndexDetail(target, 'child', 'zz_child_index'),
					invalidIndexDetail(target, 'parent', 'idx_Zed'),
					invalidIndexDetail(target, 'parent', 'idx_aaa'),
				].join('; '),
			});
		});

		it('B6 / precedence: the invalid-index refusal follows adoption and precedes admission', async () => {
			const tables = [
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
				childTable([], []),
			];
			const target = await managedTables(tables);
			const pool = await getTestPool();
			await invalidate(target, 'parent_code_index');
			await expect(
				migratePgInternal(pool, model([tables[0]!, childTable()]), {
					schema: target,
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(target, 'parent', 'parent_code_index'),
			});
			await pool.query(
				`CREATE TABLE "${target}".legacy (id integer PRIMARY KEY, extra integer)`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([
						...tables,
						{
							name: 'legacy',
							adopt: true,
							columns: [intColumn('id')],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
						},
					]),
					{ schema: target },
				),
			).rejects.toMatchObject({ refusal: 'adoption-refused' });
		});

		it('B7 / repair: the stated DROP INDEX then an apply with the option converges again', async () => {
			const tables = [
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
			];
			const target = await managedTables(tables);
			const pool = await getTestPool();
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: model(tables),
				schema: target,
			});
			const before = await liveIndexOid(target, 'parent_code_index');
			const chainBefore = await indexEvents(target, 'parent_code_index');
			await invalidate(target, 'parent_code_index');
			const error = await refusalOf(migratePg(pool, { physical }));
			expect(error.detail).toBe(
				invalidIndexDetail(target, 'parent', 'parent_code_index'),
			);
			const statement = /run (DROP INDEX "[^"]+"\."[^"]+")/.exec(
				String(error.detail),
			)?.[1];
			expect(statement).toBe(`DROP INDEX "${target}"."parent_code_index"`);
			await pool.query(statement!);
			await expect(
				migratePg(pool, { physical }, { mode: 'check' }),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: 'converge refuses change create_index',
			});
			await expect(
				migratePg(
					pool,
					{
						physical,
						existingTableIndexes: 'build-in-transaction',
					},
					{ mode: 'apply' },
				),
			).resolves.toEqual({ kind: 'applied', applied: ['create_index'] });
			const after = await liveIndexOid(target, 'parent_code_index');
			expect(after).not.toBe(before);
			const chainAfter = await indexEvents(target, 'parent_code_index');
			expect(chainAfter.slice(0, chainBefore.length)).toEqual(chainBefore);
			expect(chainAfter.length).toBeGreaterThan(chainBefore.length);
			expect(chainAfter.at(-1)).toMatchObject({
				event_kind: 'observed',
				catalogue_identity: { value: { oid: after } },
			});
			await expect(
				migratePg(pool, { physical }, { mode: 'check' }),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it('B7 / expression index: an invalid expression index gets the REINDEX repair, which converges', async () => {
			const keyed: TableIR = {
				name: 'keyed',
				columns: [
					intColumn('id'),
					{ ...textColumn('code', true), originalDbType: 'text' },
					intColumn('group_id', true),
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [
					{
						name: 'keyed_code_group',
						columns: ['group_id'],
						expressions: ['lower(code)'],
						unique: true,
					},
				],
			};
			const target = await managedTables([keyed]);
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model([keyed]), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
			const before = await liveIndexOid(target, 'keyed_code_group');
			await invalidate(target, 'keyed_code_group');
			const error = await refusalOf(
				migratePg(
					pool,
					{
						physical: createPgPhysicalModel({
							mode: 'logical',
							schema: target,
							model: model([keyed]),
						}),
					},
					{ mode: 'check' },
				),
			);
			expect(error).toMatchObject({
				refusal: 'unsupported-change',
				detail: `converge refuses invalid index "keyed_code_group" on "keyed": it is not valid (indisvalid, indisready or indislive is false); when no CREATE INDEX, REINDEX or DROP INDEX CONCURRENTLY of it is in progress (pg_stat_progress_create_index shows builds and reindexes; a concurrent drop shows as a session waiting in pg_stat_activity, visible in full only to a role allowed to see other sessions, otherwise ask the operator who runs maintenance), fix what made its build fail (duplicate keys for a unique index), run REINDEX INDEX "${target}"."keyed_code_group" (it blocks writes to the table, and new queries can wait for it, while it runs), then call migratePg again; converge does not rebuild an index on an expression on an existing table`,
			});
			const statement = /run (REINDEX INDEX "[^"]+"\."[^"]+")/.exec(
				String(error.detail),
			)?.[1];
			expect(statement).toBe(`REINDEX INDEX "${target}"."keyed_code_group"`);
			await pool.query(statement!);
			await expect(liveIndexOid(target, 'keyed_code_group')).resolves.toBe(
				before,
			);
			await expect(
				migratePgInternal(pool, model([keyed]), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		describe('an index declared in another form than the stored one (#1276)', () => {
			const keyed = (
				index: Omit<TableIR['indexes'][number], 'name'>,
				codeType = 'text',
			): TableIR => ({
				name: 'keyed',
				columns: [
					intColumn('id'),
					{ ...textColumn('code', true), originalDbType: codeType },
					intColumn('group_id', true),
				],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'keyed_index', ...index }],
			});
			const lower = { columns: [], expressions: ['lower(code)'] };

			it.each([
				[
					'an implicit cast',
					{ columns: ['group_id'], expressions: ['lower(code)'] },
					'varchar',
				],
				[
					'a column among the expressions',
					{ columns: [], expressions: ['lower(code)', 'group_id'] },
				],
				[
					'a column before the expression',
					{ columns: [], expressions: ['group_id', 'lower(code)'] },
				],
				[
					'the default operator class',
					{ columns: ['group_id'], opclass: { group_id: 'int4_ops' } },
				],
				[
					'a collation',
					{ columns: [], expressions: ['lower(code) COLLATE "C"'] },
				],
				['a sort order', { columns: [], expressions: ['lower(code) DESC'] }],
				['other spacing', { columns: [], expressions: ['lower( code )'] }],
				['a bracket', { columns: [], expressions: ['(ARRAY[code, code])'] }],
				[
					'a quoted parenthesis',
					{ columns: [], expressions: ["(code || '(')", 'lower(code)'] },
				],
				[
					'an IN list',
					{
						columns: [],
						expressions: ["(code IN ('a','b'))"],
					},
					'varchar',
				],
			] as [string, Omit<TableIR['indexes'][number], 'name'>, string?][])(
				'%s: the next calls find no drift',
				async (_name, index, codeType) => {
					const table = keyed(index, codeType);
					const target = await managedTables([table]);
					const pool = await getTestPool();
					const before = await liveIndexOid(target, 'keyed_index');
					expect(before).not.toBeNull();
					await expect(
						migratePgInternal(pool, model([table]), {
							schema: target,
							mode: 'check',
						}),
					).resolves.toEqual({ kind: 'no-drift' });
					await expect(
						migratePgInternal(pool, model([table]), { schema: target }),
					).resolves.toEqual({ kind: 'no-drift', applied: [] });
					await expect(liveIndexOid(target, 'keyed_index')).resolves.toBe(
						before,
					);
				},
			);

			it.each([
				['another expression', { columns: [], expressions: ['upper(code)'] }],
				['another sort order', { ...lower, expressions: ['lower(code) DESC'] }],
				[
					'another collation',
					{ ...lower, expressions: ['lower(code) COLLATE "C"'] },
				],
				['uniqueness', { ...lower, unique: true }],
				[
					'another operator class',
					{ ...lower, expressions: ['lower(code) text_pattern_ops'] },
				],
				[
					'a column that is not there',
					{ ...lower, expressions: ['lower(gone)'] },
				],
			] as [string, Omit<TableIR['indexes'][number], 'name'>][])(
				'%s is still a difference',
				async (_name, index) => {
					const target = await managedTables([keyed(lower)]);
					const pool = await getTestPool();
					await expect(
						migratePgInternal(pool, model([keyed(index)]), {
							schema: target,
							mode: 'check',
						}),
					).rejects.toMatchObject({ refusal: 'unsupported-change' });
				},
			);

			it.each(['indisvalid', 'indisready'])(
				'one with %s off is paired and gets the REINDEX repair',
				async (flag) => {
					const table = keyed({ columns: [], expressions: ['lower( code )'] });
					const target = await managedTables([table]);
					await (await getTestPool()).query(
						`UPDATE pg_catalog.pg_index SET ${flag} = false WHERE indexrelid = pg_catalog.to_regclass($1)`,
						[`"${target}"."keyed_index"`],
					);
					const error = await refusalOf(
						migratePgInternal(await getTestPool(), model([table]), {
							schema: target,
							mode: 'check',
						}),
					);
					expect(error.detail).toContain(
						`converge refuses invalid index "keyed_index" on "keyed"`,
					);
					expect(error.detail).toContain(
						`run REINDEX INDEX "${target}"."keyed_index"`,
					);
				},
			);

			it('an invalid one with another definition gets no REINDEX repair', async () => {
				const target = await managedTables([keyed(lower)]);
				await invalidate(target, 'keyed_index');
				const error = await refusalOf(
					migratePgInternal(
						await getTestPool(),
						model([keyed({ columns: [], expressions: ['upper( code )'] })]),
						{ schema: target, mode: 'check' },
					),
				);
				expect(error.refusal).toBe('unsupported-change');
				expect(error.detail).not.toContain('REINDEX');
			});

			it.each([
				['a missing column', 'upper(gone)'],
				['a value that is not of its type', "(code || 'x'::integer::text)"],
				['a function that is not immutable', '(code || now()::text)'],
			])(
				'an index PostgreSQL cannot build hides neither itself nor the next one: %s',
				async (_name, refused) => {
					const table = keyed({ columns: [], expressions: ['lower( code )'] });
					const indexes = (first: string) => ({
						...table,
						indexes: [
							{ name: 'a_index', columns: [], expressions: [first] },
							...table.indexes,
						],
					});
					const target = await managedTables([indexes('upper(code)')]);
					await expect(
						migratePgInternal(await getTestPool(), model([indexes(refused)]), {
							schema: target,
							mode: 'check',
						}),
					).rejects.toMatchObject({
						refusal: 'unsupported-change',
						changes: [{ kind: 'create_index', index: 'a_index' }],
					});
				},
			);

			describe('compared without converge', () => {
				type Index = Omit<TableIR['indexes'][number], 'name'>;
				/** The changes and pairs found, and the temporary copies asked for. */
				async function compared(
					live: string,
					index: Index,
					options: Record<string, unknown> = {},
					{
						before = '',
						cancel = false,
						change = (table: TableIR): TableIR => table,
					} = {},
				) {
					const target = await indexSchema();
					const pool = await getTestPool();
					await pool.query(
						`CREATE TABLE "${target}".keyed (id integer PRIMARY KEY, code text, group_id integer)`,
					);
					await pool.query(live.replace(' ON keyed', ` ON "${target}".keyed`));
					const client = await pool.connect();
					const copies: string[] = [];
					try {
						await client.query('BEGIN');
						if (before) await client.query(before);
						const query = client.query.bind(client) as (
							...args: unknown[]
						) => unknown;
						client.query = ((...args: unknown[]) => {
							const sql =
								typeof args[0] === 'string'
									? args[0]
									: (args[0] as { text: string }).text;
							if (/CREATE TEMP TABLE "dbsp_index_proof/.test(sql))
								copies.push(sql.slice(sql.indexOf('(LIKE')));
							if (cancel && /CREATE INDEX "dbsp_index_proof/.test(sql))
								return Promise.reject(
									Object.assign(new Error('canceling statement'), {
										code: '57014',
									}),
								);
							return query(...args);
						}) as typeof client.query;
						const diff = await comparePgDatabaseSchema(
							createPgAdapter(client, { borrowedClient: true }),
							model([change(keyed(index))]),
							{ schema: target, ...options },
						);
						const left = await query(
							"SELECT 1 FROM pg_catalog.pg_class WHERE relname LIKE 'dbsp_index_proof%' AND relnamespace = pg_catalog.pg_my_temp_schema()",
						);
						const kept = await query(
							"SELECT pg_catalog.to_regclass('pg_temp.of_the_caller') IS NOT NULL AS kept",
						);
						return {
							kinds: diff.changes.map((change) => change.kind).sort(),
							kept: (kept as { rows: { kept: boolean }[] }).rows[0]?.kept,
							pairs: diff.matches?.indexes.map((pair) => [
								pair.declared.columns,
								pair.declared.expressions,
								pair.live.columns,
							]),
							copies: copies.map((copy) => copy.replace(target, 'S')),
							left: (left as { rows: unknown[] }).rows,
						};
					} finally {
						delete (client as { query?: unknown }).query;
						await client.query('ROLLBACK');
						client.release();
					}
				}
				const changed = ['create_index', 'drop_index'];
				const oneCopy = [
					'(LIKE "S"."keyed" INCLUDING DEFAULTS INCLUDING IDENTITY)',
				];
				const spaced = { columns: [], expressions: ['lower( code )'] };
				const stored = 'CREATE INDEX keyed_index ON keyed (lower(code))';

				it('builds on one temporary copy, removes it, and keeps the declaration in the pair', async () => {
					await expect(
						compared(
							'CREATE INDEX keyed_index ON keyed (lower(code), group_id)',
							{ columns: [], expressions: ['lower(code)', 'group_id'] },
							{},
							{ before: 'CREATE TEMP TABLE of_the_caller ()' },
						),
					).resolves.toEqual({
						kinds: [],
						kept: true,
						pairs: [[[], ['lower(code)', 'group_id'], ['group_id']]],
						copies: oneCopy,
						left: [],
					});
				});

				it.each([
					[
						'the texts are equal',
						'CREATE INDEX keyed_index ON keyed (lower(code), group_id)',
						{ columns: ['group_id'], expressions: ['lower(code)'] },
						[],
					],
					[
						'the texts are equal, with a predicate',
						"CREATE INDEX keyed_index ON keyed (lower(code), group_id) WHERE (code <> 'x'::text)",
						{
							columns: ['group_id'],
							expressions: ['lower(code)'],
							where: "(code <> 'x'::text)",
						},
						[],
					],
					[
						'the index has no expression and no operator class',
						'CREATE INDEX keyed_index ON keyed (code)',
						{ columns: ['code'], unique: true, opclass: {} },
						changed,
					],
					[
						'no live index has the name',
						'CREATE INDEX other_index ON keyed (upper(code))',
						spaced,
						changed,
					],
				] as [string, string, Index, string[]][])(
					'makes no copy when %s',
					async (_name, live, index, kinds) => {
						await expect(compared(live, index)).resolves.toMatchObject({
							kinds,
							copies: [],
						});
					},
				);

				it.each([
					[
						'canonicalizeExpressions: false',
						{ canonicalizeExpressions: false },
						'',
					],
					['a read-only transaction', {}, 'SET TRANSACTION READ ONLY'],
				])('compares the texts with %s', async (_name, options, before) => {
					await expect(
						compared(stored, spaced, options, { before }),
					).resolves.toMatchObject({ kinds: changed, copies: [] });
				});

				it.each([
					[
						'the type of its column',
						'code',
						'type',
						{ originalDbType: 'varchar' },
					],
					[
						'the type of another column',
						'group_id',
						'type',
						{ type: 'bigint', originalDbType: 'bigint' },
					],
					[
						'the collation of its column',
						'code',
						'collation',
						{ collation: 'C' },
					],
				] as [string, string, string, Partial<TableIR['columns'][number]>][])(
					'compares the texts when %s changes too',
					async (_name, column, kind, facts) => {
						await expect(
							compared(
								stored,
								spaced,
								{},
								{
									change: (table) => ({
										...table,
										columns: table.columns.map((item) =>
											item.name === column ? { ...item, ...facts } : item,
										),
									}),
								},
							),
						).resolves.toMatchObject({
							kinds: [`alter_column_${kind}`, ...changed],
						});
					},
				);

				it.each([
					[
						'names its table',
						stored,
						{ columns: [], expressions: ['lower(keyed.code)'] },
					],
					[
						'uses a feature its method does not have',
						'CREATE INDEX keyed_index ON keyed (code, group_id)',
						{
							columns: ['code', 'group_id'],
							method: 'hash',
							opclass: { code: 'text_ops' },
						},
					],
				] as [string, string, Index][])(
					'compares the texts when the index %s',
					async (_name, live, index) => {
						await expect(compared(live, index)).resolves.toMatchObject({
							kinds: changed,
							copies: oneCopy,
						});
					},
				);

				it('throws a cancellation instead of comparing the texts', async () => {
					await expect(
						compared(stored, spaced, {}, { cancel: true }),
					).rejects.toMatchObject({ code: '57014' });
				});

				it('keeps the refusal of a partial index with an expression that differs', async () => {
					await expect(
						compared(
							"CREATE INDEX keyed_index ON keyed (lower(code)) WHERE code <> 'x'",
							{ ...spaced, where: "code <> 'y'" },
						),
					).rejects.toMatchObject({
						name: 'ExpressionKeyedIndexPredicateCanonicalizationUnsupportedError',
					});
				});

				it('still refuses an index expression in strict mode', async () => {
					await expect(
						compared(stored, spaced, {
							requireExpressionCanonicalization: true,
						}),
					).rejects.toMatchObject({
						name: 'ExpressionCanonicalizationUnavailableError',
					});
				});

				it.each([
					[
						'an expression and a predicate',
						"CREATE INDEX keyed_index ON keyed (lower(code)) WHERE code <> 'x'",
						{ ...spaced, where: "code <> 'x'" },
					],
					[
						'an operator class and a predicate with a backslash',
						"CREATE INDEX keyed_index ON keyed (group_id) WHERE code ~ E'\\\\d+'",
						{
							columns: ['group_id'],
							opclass: { group_id: 'int4_ops' },
							where: "code ~ E'\\\\d+'",
						},
					],
				] as [string, string, Index][])(
					'pairs %s',
					async (_name, live, index) => {
						await expect(compared(live, index)).resolves.toMatchObject({
							kinds: [],
							copies: oneCopy,
						});
					},
				);

				it.each([
					['the method', 'USING hash (code)', {}],
					['an included column', '(code) INCLUDE (id)', {}],
					['a storage parameter', '(code) WITH (fillfactor = 70)', {}],
					[
						'the predicate',
						'(code) WHERE group_id > 1',
						{ where: 'group_id > 2' },
					],
					['NULLS NOT DISTINCT', '(code) NULLS NOT DISTINCT', { unique: true }],
				] as [string, string, Partial<Index>][])(
					'tells %s apart',
					async (_name, definition, facts) => {
						await expect(
							compared(
								`CREATE ${facts.unique ? 'UNIQUE ' : ''}INDEX keyed_index ON keyed ${definition}`,
								{ columns: ['code'], opclass: { code: 'text_ops' }, ...facts },
							),
						).resolves.toMatchObject({ kinds: changed, copies: oneCopy });
					},
				);
			});

			it('another order of the keys is still a difference', async () => {
				const target = await managedTables([
					keyed({ columns: [], expressions: ['lower(code)', 'group_id'] }),
				]);
				const pool = await getTestPool();
				await expect(
					migratePgInternal(
						pool,
						model([
							keyed({ columns: [], expressions: ['group_id', 'lower(code)'] }),
						]),
						{ schema: target, mode: 'check' },
					),
				).rejects.toMatchObject({ refusal: 'unsupported-change' });
			});
		});

		it('B9 / paired by structure: names the live index the comparison paired with another declared name', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(`CREATE INDEX a_ix ON "${target}".parent (code)`);
			await invalidate(target, 'a_ix');
			await expect(
				migratePgInternal(
					pool,
					model([parentTable([{ name: 'z_ix', columns: ['code'] }])]),
					{ schema: target, mode: 'check' },
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(target, 'parent', 'a_ix'),
			});
		});

		it('B13 / external index: an invalid external index paired with a declaration refuses', async () => {
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(`CREATE INDEX a_ix ON "${target}".parent (code)`);
			await invalidate(target, 'a_ix');
			await expect(
				migratePgInternal(
					pool,
					model([parentTable([{ name: 'z_ix', columns: ['code'] }])]),
					{
						schema: target,
						mode: 'check',
						externalIndexes: [{ table: 'parent', name: 'a_ix' }],
					},
				),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(target, 'parent', 'a_ix'),
			});
		});

		it('B11 reports a stray invalid lookup as an unmanaged index', async () => {
			const tables = [
				parentTable(),
				{
					...childTable(
						[fkTo('parent_id', 'parent')],
						[
							{
								name: 'child_parent_id_id_index',
								columns: ['parent_id', 'id'],
							},
						],
					),
				},
			];
			const target = await indexSchema();
			const pool = await getTestPool();
			await expect(
				migratePgInternal(pool, model(tables), {
					schema: target,
					initialize: 'pristine',
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			await pool.query(
				`CREATE INDEX stray_parent_id ON "${target}".child (parent_id)`,
			);
			await invalidate(target, 'stray_parent_id');
			const strayOid = await liveIndexOid(target, 'stray_parent_id');
			expect(strayOid).not.toBeNull();
			await expect(
				migratePgInternal(pool, model(tables), {
					schema: target,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail:
					'converge refuses drop_index stray_parent_id on child: dbsp does not manage it',
			});
			expect(await liveIndexOid(target, 'stray_parent_id')).toBe(strayOid);
		});

		it('B12 / adopted table: adopts a table with an invalid declared index, then refuses next call', async () => {
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".legacy (id integer PRIMARY KEY, code integer); CREATE INDEX legacy_code_index ON "${target}".legacy (code)`,
			);
			await invalidate(target, 'legacy_code_index');
			const legacy: TableIR = {
				name: 'legacy',
				columns: [intColumn('id'), intColumn('code', true)],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'legacy_code_index', columns: ['code'] }],
			};
			await expect(
				migratePgInternal(
					pool,
					model([childTable(), { ...legacy, adopt: true }]),
					{
						schema: target,
					},
				),
			).resolves.toMatchObject({ kind: 'applied', applied: ['adopt_table'] });
			await expect(
				migratePgInternal(pool, model([childTable(), legacy]), {
					schema: target,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(target, 'legacy', 'legacy_code_index'),
			});
		});

		it("B15 / unmanaged table: a paired invalid index on an unmanaged table keeps today's refusal", async () => {
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".legacy (id integer PRIMARY KEY, code integer); CREATE INDEX legacy_code_index ON "${target}".legacy (code)`,
			);
			await invalidate(target, 'legacy_code_index');
			await expect(
				migratePgInternal(
					pool,
					model([
						childTable(),
						{
							name: 'legacy',
							columns: [intColumn('id'), intColumn('code', true)],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [{ name: 'legacy_code_index', columns: ['code'] }],
						},
					]),
					{ schema: target, mode: 'check' },
				),
			).rejects.toMatchObject({
				refusal: 'unmanaged-object',
				detail: 'converge refuses unmanaged live table legacy',
			});
		});

		it('B16 / detail read lost: an index dropped before the detail read is reported gone', async () => {
			const tables = [
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
			];
			const target = await managedTables(tables);
			await invalidate(target, 'parent_code_index');
			let dropped = false;
			const pool = interceptingPool(async (sql) => {
				if (
					!dropped &&
					sql.includes('pg_catalog.pg_inherits') &&
					sql.includes('indisready AS ready')
				) {
					dropped = true;
					const other = await getTestPool();
					await other.query(`DROP INDEX "${target}".parent_code_index`);
				}
				return undefined;
			});
			try {
				await expect(
					migratePg(
						pool,
						{
							physical: createPgPhysicalModel({
								mode: 'logical',
								schema: target,
								model: model(tables),
							}),
						},
						{ mode: 'check' },
					),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses invalid index "parent_code_index" on "parent": it was not valid when compared and is gone or replaced now; call migratePg again before any repair',
				});
				expect(dropped).toBe(true);
			} finally {
				await pool.end();
			}
		});

		it('F7 / referenced key variants: admits an inline unique column, refuses a partial unique index', async () => {
			const pool = await getTestPool();
			const uniqueColumn: TableIR = {
				...parentTable(),
				columns: [
					intColumn('id'),
					{ ...textColumn('code', true), unique: true },
				],
			};
			const codeKey = [
				{
					columns: ['parent_code'],
					references: { table: 'parent', columns: ['code'] },
				},
			];
			const child = {
				...childTable(codeKey, [
					{ name: 'child_parent_code_index', columns: ['parent_code'] },
				]),
				columns: [intColumn('id'), textColumn('parent_code', true)],
			};
			const childBase = { ...child, foreignKeys: [] };
			const inline = await managedTables([uniqueColumn, childBase]);
			await expect(
				migratePgInternal(pool, model([uniqueColumn, child]), {
					schema: inline,
				}),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key', 'validate_constraint'],
			});
			for (const index of [
				{
					name: 'parent_code_partial',
					columns: ['code'],
					unique: true,
					where: 'code IS NOT NULL',
				},
			]) {
				const tables = [parentTable([index]), childBase];
				const target = await managedTables(tables);
				await expect(
					migratePgInternal(pool, model([parentTable([index]), child]), {
						schema: target,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses fresh foreign key fk_child_parent_code: referenced columns parent(code) have no declared qualifying unique key',
				});
			}
		});

		it('F3 / composite key: a composite foreign key on an existing table needs no declared index', async () => {
			const pool = await getTestPool();
			const pair: TableIR = {
				name: 'pair',
				columns: [intColumn('a'), intColumn('b')],
				primaryKey: ['a', 'b'],
				foreignKeys: [],
				indexes: [],
			};
			const holder = (foreignKeys: TableIR['foreignKeys']): TableIR => ({
				name: 'holder',
				columns: [intColumn('id'), intColumn('a', true), intColumn('b', true)],
				primaryKey: 'id',
				foreignKeys,
				indexes: [],
			});
			const target = await managedTables([pair, holder([])]);
			await expect(
				migratePgInternal(
					pool,
					model([
						pair,
						holder([
							{
								columns: ['a', 'b'],
								references: { table: 'pair', columns: ['a', 'b'] },
							},
						]),
					]),
					{ schema: target },
				),
			).resolves.toEqual({
				kind: 'applied',
				applied: ['add_foreign_key', 'validate_constraint'],
			});
		});

		it('F9 / partition target: a foreign key to a partition is added and validated', async () => {
			const target = await managedTables([childTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".measures (id integer NOT NULL, kind integer) PARTITION BY RANGE (id); CREATE TABLE "${target}".measures_low PARTITION OF "${target}".measures FOR VALUES FROM (0) TO (100); ALTER TABLE "${target}".measures_low ADD PRIMARY KEY (id)`,
			);
			const leaf: TableIR = {
				name: 'measures_low',
				columns: [intColumn('id'), intColumn('kind', true)],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			};
			await expect(
				migratePgInternal(
					pool,
					model([childTable(), { ...leaf, adopt: true }]),
					{
						schema: target,
					},
				),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(
					pool,
					model([
						childTable([fkTo('parent_id', 'measures_low', { notValid: true })]),
						leaf,
					]),
					{ schema: target },
				),
			).resolves.toEqual({ kind: 'applied', applied: ['add_foreign_key'] });
			await expect(
				migratePgInternal(
					pool,
					model([childTable([fkTo('parent_id', 'measures_low')]), leaf]),
					{ schema: target },
				),
			).resolves.toEqual({ kind: 'applied', applied: ['validate_constraint'] });
		});

		it('B5 / not ready: an index that is valid but not ready refuses', async () => {
			const tables = [
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
			];
			const target = await managedTables(tables);
			const pool = await getTestPool();
			await pool.query(
				"UPDATE pg_catalog.pg_index SET indisready = false WHERE indexrelid = pg_catalog.to_regclass(format('%I.%I', $1::text, $2::text))",
				[target, 'parent_code_index'],
			);
			await expect(
				migratePgInternal(pool, model(tables), {
					schema: target,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: invalidIndexDetail(target, 'parent', 'parent_code_index'),
			});
		});

		it('B4 / quoting and one read: doubles quotes in identifiers and reads the refused indexes once', async () => {
			const target = await managedTables([parentTable()]);
			await (await getTestPool()).query(
				`CREATE INDEX "ix""quoted" ON "${target}".parent (code); CREATE INDEX idx_other ON "${target}".parent (id, code); CREATE INDEX idx_valid ON "${target}".parent (code, id)`,
			);
			await invalidate(target, 'ix"quoted');
			await invalidate(target, 'idx_other');
			const declared = model([
				parentTable([
					{ name: 'z_code', columns: ['code'] },
					{ name: 'z_id_code', columns: ['id', 'code'] },
					{ name: 'z_code_id', columns: ['code', 'id'] },
				]),
			]);
			const log: string[] = [];
			const detailReads: unknown[][] = [];
			const pool = interceptingPool(async (sql, _run, params) => {
				if (
					sql.includes('pg_catalog.pg_inherits') &&
					sql.includes('indisready AS ready')
				)
					detailReads.push(params ?? []);
				return undefined;
			}, log);
			try {
				await expect(
					migratePgInternal(pool, declared, { schema: target, mode: 'check' }),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: `${invalidIndexDetail(target, 'parent', 'idx_other')}; converge refuses invalid index "ix""quoted" on "parent": it is not valid (indisvalid, indisready or indislive is false); when no CREATE INDEX, REINDEX or DROP INDEX CONCURRENTLY of it is in progress (pg_stat_progress_create_index shows builds and reindexes; a concurrent drop shows as a session waiting in pg_stat_activity, visible in full only to a role allowed to see other sessions, otherwise ask the operator who runs maintenance), fix what made its build fail (duplicate keys for a unique index), run DROP INDEX "${target}"."ix""quoted" (it takes ACCESS EXCLUSIVE on the table), then run migratePg with mode: 'apply' and program.existingTableIndexes set to 'build-in-transaction' when the declared index must be rebuilt`,
				});
				expect(
					log.filter(
						(sql) =>
							sql.includes('pg_catalog.pg_inherits') &&
							sql.includes('indisready AS ready'),
					),
				).toHaveLength(1);
				expect(detailReads).toEqual([[target, ['idx_other', 'ix"quoted']]]);
			} finally {
				await pool.end();
			}
		});

		it('B16 / replaced: an index replaced by a usable one before the detail read is reported replaced', async () => {
			const tables = [
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
			];
			const target = await managedTables(tables);
			await invalidate(target, 'parent_code_index');
			let replaced = false;
			const pool = interceptingPool(async (sql) => {
				if (
					!replaced &&
					sql.includes('pg_catalog.pg_inherits') &&
					sql.includes('indisready AS ready')
				) {
					replaced = true;
					const other = await getTestPool();
					await other.query(
						`DROP INDEX "${target}".parent_code_index; CREATE INDEX parent_code_index ON "${target}".parent (code)`,
					);
				}
				return undefined;
			});
			try {
				await expect(
					migratePgInternal(pool, model(tables), {
						schema: target,
						mode: 'check',
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses invalid index "parent_code_index" on "parent": it was not valid when compared and is gone or replaced now; call migratePg again before any repair',
				});
				expect(replaced).toBe(true);
			} finally {
				await pool.end();
			}
		});

		it('B10 / attached partitioned index: an invalid partitioned index attached to another gets the partitioned entry', async () => {
			const partitioned: TableIR = {
				name: 'events_mid',
				columns: [intColumn('id'), intColumn('kind', true)],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'events_mid_kind', columns: ['kind'] }],
				partition: { strategy: 'RANGE', columns: ['id'] },
			};
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".events (id integer NOT NULL, kind integer, PRIMARY KEY (id)) PARTITION BY RANGE (id);
				 CREATE TABLE "${target}".events_mid PARTITION OF "${target}".events FOR VALUES FROM (0) TO (100) PARTITION BY RANGE (id);
				 CREATE TABLE "${target}".events_leaf PARTITION OF "${target}".events_mid FOR VALUES FROM (0) TO (50);
				 CREATE INDEX events_kind ON ONLY "${target}".events (kind);
				 CREATE INDEX events_mid_kind ON ONLY "${target}".events_mid (kind);
				 ALTER INDEX "${target}".events_kind ATTACH PARTITION "${target}".events_mid_kind`,
			);
			await expect(
				migratePgInternal(
					pool,
					model([parentTable(), { ...partitioned, adopt: true }]),
					{ schema: target },
				),
			).resolves.toMatchObject({ kind: 'applied' });
			await expect(
				migratePgInternal(pool, model([parentTable(), partitioned]), {
					schema: target,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: `converge refuses invalid index "events_mid_kind" on "events_mid": it is not valid; every partition, at every level, needs a valid attached index: attach one with ALTER INDEX "${target}"."events_mid_kind" ATTACH PARTITION "<partition schema>"."<partition index>", rebuild an attached one that is not valid with REINDEX INDEX, and repair a partitioned one below the same way first; converge does not build an index on an existing partitioned table`,
			});
		});

		it('F3 / declared index rule: the refusal carries only the uncovered addition', async () => {
			const twoColumns = (foreignKeys: TableIR['foreignKeys']): TableIR => ({
				...childTable(foreignKeys),
				columns: [
					intColumn('id'),
					intColumn('parent_id', true),
					intColumn('other_id', true),
				],
			});
			const target = await managedTables([parentTable(), twoColumns([])]);
			const pool = await getTestPool();
			const error = await refusalOf(
				migratePgInternal(
					pool,
					model([
						parentTable(),
						twoColumns([
							fkTo('parent_id', 'parent'),
							fkTo('other_id', 'parent'),
						]),
					]),
					{ schema: target },
				),
			);
			expect(error.detail).toContain(
				'without a declared foreign key index: child.other_id;',
			);
			expect(
				error.changes.map(({ kind, details }) => ({
					kind,
					uncovered: details.includes('other_id'),
				})),
			).toEqual([{ kind: 'add_foreign_key', uncovered: true }]);
		});

		it('B16 / another table: a same-name index on another table at the detail read is not the refused one', async () => {
			const tables = [
				parentTable([{ name: 'parent_code_index', columns: ['code'] }]),
				childTable(),
			];
			const target = await managedTables(tables);
			await invalidate(target, 'parent_code_index');
			let moved = false;
			const pool = interceptingPool(async (sql) => {
				if (
					!moved &&
					sql.includes('pg_catalog.pg_inherits') &&
					sql.includes('indisready AS ready')
				) {
					moved = true;
					const other = await getTestPool();
					await other.query(
						`DROP INDEX "${target}".parent_code_index; CREATE INDEX parent_code_index ON "${target}".child (parent_id); UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${target}".parent_code_index'::regclass`,
					);
				}
				return undefined;
			});
			try {
				await expect(
					migratePgInternal(pool, model(tables), {
						schema: target,
						mode: 'check',
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail:
						'converge refuses invalid index "parent_code_index" on "parent": it was not valid when compared and is gone or replaced now; call migratePg again before any repair',
				});
				expect(moved).toBe(true);
			} finally {
				await pool.end();
			}
		});

		it('F3 / referencing key forms: a primary key, a unique column or a leading btree admits, a non-leading one refuses', async () => {
			const pool = await getTestPool();
			const forms: readonly [string, Partial<TableIR>, boolean][] = [
				['primary key', { primaryKey: 'parent_id', indexes: [] }, true],
				[
					'unique column',
					{
						columns: [
							intColumn('id'),
							{ ...intColumn('parent_id', true), unique: true },
						],
						indexes: [],
					},
					true,
				],
				[
					'leading composite btree',
					{
						indexes: [
							{ name: 'child_parent_id_id', columns: ['parent_id', 'id'] },
						],
					},
					true,
				],
				[
					'non-leading composite btree',
					{
						indexes: [
							{ name: 'child_id_parent_id', columns: ['id', 'parent_id'] },
						],
					},
					false,
				],
			];
			for (const [form, shape, admitted] of forms) {
				const base: TableIR = {
					...childTable([], []),
					...(form === 'primary key'
						? { columns: [intColumn('id'), intColumn('parent_id')] }
						: {}),
					...shape,
				};
				const target = await managedTables([parentTable(), base]);
				const call = migratePgInternal(
					pool,
					model([
						parentTable(),
						{ ...base, foreignKeys: [fkTo('parent_id', 'parent')] },
					]),
					{ schema: target },
				);
				if (admitted)
					await expect(call, form).resolves.toEqual({
						kind: 'applied',
						applied: ['add_foreign_key', 'validate_constraint'],
					});
				else
					await expect(call, form).rejects.toMatchObject({
						refusal: 'unsupported-change',
						detail: expect.stringContaining(
							'without a declared foreign key index: child.parent_id;',
						),
					});
			}
		});

		it('B15 / re-created table: a table re-created by hand under its recorded name keeps the unmanaged refusal', async () => {
			const legacy: TableIR = {
				name: 'legacy',
				columns: [intColumn('id'), intColumn('code', true)],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'legacy_code_index', columns: ['code'] }],
			};
			const target = await managedTables([legacy]);
			const pool = await getTestPool();
			const before = await liveIndexOid(target, 'legacy');
			await pool.query(
				`DROP TABLE "${target}".legacy; CREATE TABLE "${target}".legacy (id integer PRIMARY KEY, code integer); CREATE INDEX legacy_code_index ON "${target}".legacy (code)`,
			);
			await invalidate(target, 'legacy_code_index');
			expect(await liveIndexOid(target, 'legacy')).not.toBe(before);
			const error = await refusalOf(
				migratePgInternal(pool, model([legacy]), {
					schema: target,
					mode: 'check',
				}),
			);
			expect(error.refusal).toBe('unmanaged-object');
			expect(error.detail).not.toContain('converge refuses invalid index');
		});

		it('B14 / attached leaf recorded after repair: plans and records the missing leaf index once repaired', async () => {
			const parentSchema = await indexSchema();
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${parentSchema}".events (id integer NOT NULL, kind integer) PARTITION BY RANGE (id);
				 CREATE TABLE "${target}".events_low (id integer NOT NULL, kind integer);
				 ALTER TABLE "${parentSchema}".events ATTACH PARTITION "${target}".events_low FOR VALUES FROM (0) TO (100)`,
			);
			const leaf: TableIR = {
				name: 'events_low',
				columns: [intColumn('id'), intColumn('kind', true)],
				foreignKeys: [],
				indexes: [],
			};
			await expect(
				migratePgInternal(
					pool,
					model([parentTable(), { ...leaf, adopt: true }]),
					{
						schema: target,
					},
				),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_table'] });
			await pool.query(
				`CREATE INDEX events_kind ON ONLY "${parentSchema}".events (kind);
				 CREATE INDEX events_low_kind ON "${target}".events_low (kind);
				 ALTER INDEX "${parentSchema}".events_kind ATTACH PARTITION "${target}".events_low_kind`,
			);
			await invalidate(target, 'events_low_kind');
			const declaredLeaf = {
				...leaf,
				indexes: [{ name: 'events_low_kind', columns: ['kind'] }],
			};
			await expect(
				migratePgInternal(pool, model([parentTable(), declaredLeaf]), {
					schema: target,
					mode: 'check',
				}),
			).rejects.toMatchObject({
				refusal: 'unsupported-change',
				detail: `converge refuses invalid index "events_low_kind" on "events_low": it is not valid and is attached to partitioned index "events_kind"; fix what made its build fail, run REINDEX INDEX "${target}"."events_low_kind", then ALTER INDEX "${parentSchema}"."events_kind" ATTACH PARTITION "${target}"."events_low_kind"`,
			});
			await pool.query(`REINDEX INDEX "${target}"."events_low_kind"`);
			await pool.query(
				`ALTER INDEX "${parentSchema}"."events_kind" ATTACH PARTITION "${target}"."events_low_kind"`,
			);
			await expect(
				projectsManaged(target, 'index', 'events_low_kind', 'events_low'),
			).resolves.toBe(false);
			const next = await migratePgInternal(
				pool,
				model([parentTable(), declaredLeaf]),
				{
					schema: target,
					mode: 'check',
				},
			);
			expect(next).toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'adopt_index',
						table: 'events_low',
						address: { kind: 'index', name: 'events_low_kind' },
					},
				],
			});
			expect(stepKinds(next)).toHaveLength(1);
			await expect(
				migratePgInternal(pool, model([parentTable(), declaredLeaf]), {
					schema: target,
				}),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
			await expect(
				projectsManaged(target, 'index', 'events_low_kind', 'events_low'),
			).resolves.toBe(true);
			await expect(
				migratePgInternal(pool, model([parentTable(), declaredLeaf]), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it('B10 / partitioned index: refuses an invalid partitioned index, then converges after the stated ATTACH', async () => {
			const partitioned: TableIR = {
				name: 'events',
				columns: [intColumn('id'), intColumn('kind', true)],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [{ name: 'events_kind_index', columns: ['kind'] }],
				partition: { strategy: 'RANGE', columns: ['id'] },
			};
			const target = await managedTables([{ ...partitioned, indexes: [] }]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${target}".events_low PARTITION OF "${target}".events FOR VALUES FROM (0) TO (100); CREATE INDEX events_kind_index ON ONLY "${target}".events (kind)`,
			);
			const error = await refusalOf(
				migratePgInternal(pool, model([partitioned]), {
					schema: target,
					mode: 'check',
				}),
			);
			expect(error).toMatchObject({
				refusal: 'unsupported-change',
				detail: `converge refuses invalid index "events_kind_index" on "events": it is not valid; every partition, at every level, needs a valid attached index: attach one with ALTER INDEX "${target}"."events_kind_index" ATTACH PARTITION "<partition schema>"."<partition index>", rebuild an attached one that is not valid with REINDEX INDEX, and repair a partitioned one below the same way first; converge does not build an index on an existing partitioned table`,
			});
			await pool.query(
				`CREATE INDEX events_low_kind ON "${target}".events_low (kind); ALTER INDEX "${target}"."events_kind_index" ATTACH PARTITION "${target}"."events_low_kind"`,
			);
			const next = await migratePgInternal(pool, model([partitioned]), {
				schema: target,
				mode: 'check',
			});
			expect(next).toMatchObject({
				kind: 'would-apply',
				steps: [
					{
						kind: 'adopt_index',
						table: 'events',
						address: { kind: 'index', name: 'events_kind_index' },
					},
				],
			});
			expect(stepKinds(next)).toHaveLength(1);
			await expect(
				projectsManaged(target, 'index', 'events_kind_index', 'events'),
			).resolves.toBe(false);
			await expect(
				migratePgInternal(pool, model([partitioned]), { schema: target }),
			).resolves.toEqual({ kind: 'applied', applied: ['adopt_index'] });
			await expect(
				projectsManaged(target, 'index', 'events_kind_index', 'events'),
			).resolves.toBe(true);
			await expect(
				migratePgInternal(pool, model([partitioned]), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		it('B14 / attached leaf: names the partitioned parent in its own schema, then converges after REINDEX and ATTACH', async () => {
			const parentSchema = await indexSchema();
			const target = await managedTables([parentTable()]);
			const pool = await getTestPool();
			await pool.query(
				`CREATE TABLE "${parentSchema}".events (id integer NOT NULL, kind integer) PARTITION BY RANGE (id);
				 CREATE TABLE "${target}".events_low (id integer NOT NULL, kind integer);
				 INSERT INTO "${target}".events_low VALUES (1, 7);
				 ALTER TABLE "${parentSchema}".events ATTACH PARTITION "${target}".events_low FOR VALUES FROM (0) TO (100);
				 CREATE INDEX events_kind ON ONLY "${parentSchema}".events (kind);
				 CREATE INDEX events_low_kind ON "${target}".events_low (kind);
				 ALTER INDEX "${parentSchema}".events_kind ATTACH PARTITION "${target}".events_low_kind`,
			);
			const leaf: TableIR = {
				name: 'events_low',
				adopt: true,
				columns: [intColumn('id'), intColumn('kind', true)],
				foreignKeys: [],
				indexes: [{ name: 'events_low_kind', columns: ['kind'] }],
			};
			await expect(
				migratePgInternal(pool, model([parentTable(), leaf]), {
					schema: target,
				}),
			).resolves.toMatchObject({ kind: 'applied' });
			const { adopt: _adopt, ...managedLeaf } = leaf;
			await invalidate(target, 'events_low_kind');
			const error = await refusalOf(
				migratePgInternal(pool, model([parentTable(), managedLeaf]), {
					schema: target,
					mode: 'check',
				}),
			);
			expect(error).toMatchObject({
				refusal: 'unsupported-change',
				detail: `converge refuses invalid index "events_low_kind" on "events_low": it is not valid and is attached to partitioned index "events_kind"; fix what made its build fail, run REINDEX INDEX "${target}"."events_low_kind", then ALTER INDEX "${parentSchema}"."events_kind" ATTACH PARTITION "${target}"."events_low_kind"`,
			});
			await pool.query(`REINDEX INDEX "${target}"."events_low_kind"`);
			await pool.query(
				`ALTER INDEX "${parentSchema}"."events_kind" ATTACH PARTITION "${target}"."events_low_kind"`,
			);
			const next = await migratePgInternal(
				pool,
				model([parentTable(), managedLeaf]),
				{
					schema: target,
					mode: 'check',
				},
			);
			// The leaf's record was made when the table was adopted; REINDEX keeps its OID.
			expect(next).toEqual({ kind: 'no-drift' });
			await expect(
				projectsManaged(target, 'index', 'events_low_kind', 'events_low'),
			).resolves.toBe(true);
			await expect(
				migratePgInternal(pool, model([parentTable(), managedLeaf]), {
					schema: target,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});

		describe('declared multi-column UNIQUE constraints (#1763)', () => {
			const pair = {
				name: 'employees_pair',
				columns: ['area', 'code'],
			} as const;
			const employees = (
				uniqueConstraints: TableIR['uniqueConstraints'],
				extra: Partial<TableIR> = {},
			): TableIR => ({
				name: 'employees',
				columns: [
					intColumn('area'),
					intColumn('code'),
					intColumn('note', true),
				],
				primaryKey: ['area', 'code'],
				foreignKeys: [],
				indexes: [],
				...(uniqueConstraints ? { uniqueConstraints } : {}),
				...extra,
			});
			/** A table whose foreign key needs the unique key (code, area). */
			const badges: TableIR = {
				name: 'badges',
				columns: [
					intColumn('id'),
					intColumn('code', true),
					intColumn('badge_area', true),
				],
				primaryKey: 'id',
				foreignKeys: [
					{
						columns: ['code', 'badge_area'],
						references: { table: 'staff', columns: ['code', 'area'] },
					},
				],
				indexes: [{ name: 'badges_code', columns: ['code', 'badge_area'] }],
			};
			const staff = (
				uniqueConstraints: TableIR['uniqueConstraints'],
			): TableIR => ({
				name: 'staff',
				columns: [intColumn('id'), intColumn('area'), intColumn('code')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
				...(uniqueConstraints ? { uniqueConstraints } : {}),
			});
			const staffKey = { name: 'staff_key', columns: ['code', 'area'] };

			const migrate = async (
				desired: ModelIR,
				{ schema: target, ...options }: MigratePgOptions & { schema: string },
			) =>
				migratePg(
					await getTestPool(),
					{
						physical: createPgPhysicalModel({
							mode: 'logical',
							model: desired,
							schema: target,
						}),
					},
					options,
				);
			async function created(tables: readonly TableIR[]) {
				const target = await indexSchema();
				await expect(
					migrate(model(tables), { schema: target, initialize: 'pristine' }),
				).resolves.toMatchObject({ kind: 'applied' });
				return target;
			}

			async function badgeKeys(target: string) {
				const pool = await getTestPool();
				return (
					await pool.query<{ name: string; definition: string }>(
						`SELECT conname AS name, replace(pg_get_constraintdef(oid), $1 || '.', '') AS definition FROM pg_constraint
						  WHERE conrelid = ($1 || '.badges')::regclass AND contype = 'f'`,
						[target],
					)
				).rows.map(({ name, definition }) => `${name} | ${definition}`);
			}
			const BADGE_KEY =
				'fk_badges_code_badge_area | FOREIGN KEY (code, badge_area) REFERENCES staff(code, area)';

			async function uniques(target: string) {
				const pool = await getTestPool();
				return (
					await pool.query<{ name: string; definition: string }>(
						`SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
						  WHERE connamespace = $1::regnamespace AND contype = 'u' AND conrelid::regclass::text NOT LIKE '%dbsp\\_%'
						  ORDER BY conname`,
						[target],
					)
				).rows.map(({ name, definition }) => `${name} | ${definition}`);
			}

			it('creates them with their table, one of them on the primary-key columns', async () => {
				const tables = [
					employees([
						pair,
						{
							name: 'Employees "note"',
							columns: ['note', 'area'],
							include: ['code'],
							nullsNotDistinct: true,
							initiallyDeferred: true,
						},
					]),
				];
				const target = await created(tables);
				expect(await uniques(target)).toEqual([
					'Employees "note" | UNIQUE NULLS NOT DISTINCT (note, area) INCLUDE (code) DEFERRABLE INITIALLY DEFERRED',
					'employees_pair | UNIQUE (area, code)',
				]);
				await expect(
					projectsManaged(target, 'constraint', 'employees_pair', 'employees'),
				).resolves.toBe(true);
				await expect(
					migrate(model(tables), {
						schema: target,
						mode: 'check',
					}),
				).resolves.toEqual({ kind: 'no-drift' });
			});

			it.each(['check', 'apply'] as const)(
				'refuses to %s a model that does not declare one the table has (#1784)',
				async (mode) => {
					const target = await created([employees([pair])]);
					const refused = await refusalOf(
						migrate(model([employees(undefined)]), { schema: target, mode }),
					);
					expect({
						refusal: refused.refusal,
						detail: refused.detail,
						changes: refused.changes,
					}).toEqual({
						refusal: 'unsupported-change',
						detail:
							'converge refuses Drop UNIQUE constraint "employees_pair": UNIQUE ("area", "code")',
						changes: [
							{
								kind: 'drop_unique_constraint',
								table: 'employees',
								details:
									'Drop UNIQUE constraint "employees_pair": UNIQUE ("area", "code")',
							},
						],
					});
					expect(await uniques(target)).toEqual([
						'employees_pair | UNIQUE (area, code)',
					]);
				},
			);

			it('refuses to add or change one on an existing table', async () => {
				const target = await created([employees(undefined)]);
				const pool = await getTestPool();
				await expect(
					migrate(model([employees([pair])]), {
						schema: target,
					}),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: 'converge refuses change add_unique_constraint',
				});
				expect(await uniques(target)).toEqual([]);
				await pool.query(
					`ALTER TABLE "${target}".employees ADD CONSTRAINT employees_pair UNIQUE (code, area)`,
				);
				const refused = await refusalOf(
					migrate(model([employees([pair])]), {
						schema: target,
					}),
				);
				expect(refused.refusal).toBe('unsupported-change');
				expect(refused.detail).toContain(
					'UNIQUE constraint "employees_pair" on "employees" is declared as UNIQUE ("area", "code"); the database has that name on UNIQUE ("code", "area")',
				);
				expect(await uniques(target)).toEqual([
					'employees_pair | UNIQUE (code, area)',
				]);
			});

			it('refuses to adopt a table that lacks one', async () => {
				const target = await created([staff(undefined)]);
				const pool = await getTestPool();
				await pool.query(
					`CREATE TABLE "${target}".employees (area integer NOT NULL, code integer NOT NULL, note integer, CONSTRAINT pk_employees PRIMARY KEY (area, code))`,
				);
				const refused = await refusalOf(
					migrate(
						model([staff(undefined), employees([pair], { adopt: true })]),
						{ schema: target },
					),
				);
				expect(refused).toMatchObject({
					refusal: 'adoption-refused',
					changes: [{ kind: 'add_unique_constraint', table: 'employees' }],
				});
				await expect(
					projectsManaged(target, 'table', 'employees'),
				).resolves.toBe(false);
				expect(await uniques(target)).toEqual([]);
				await expect(
					migrate(
						model([staff(undefined), employees(undefined, { adopt: true })]),
						{ schema: target },
					),
				).resolves.toMatchObject({ kind: 'applied' });
			});

			const withBadges = (
				key: TableIR['uniqueConstraints'],
				...others: readonly TableIR[]
			) => model([...others, staff(key), badges]);

			it('makes a new foreign key depend on the step that adds its key', async () => {
				const target = await created([parentTable()]);
				const desired = withBadges([staffKey], parentTable());
				const planned = plannedSteps(
					await migrate(desired, {
						schema: target,
						mode: 'check',
					}),
				);
				const key = planned.find(
					({ kind }) => kind === 'add_unique_constraint',
				);
				const fk = planned.find(({ kind }) => kind === 'add_foreign_key');
				expect(key).toBeDefined();
				expect(fk?.dependencyOrder).toContain(key?.stepKey);
				await expect(
					migrate(desired, { schema: target }),
				).resolves.toMatchObject({ kind: 'applied' });
				expect(await uniques(target)).toEqual([
					'staff_key | UNIQUE (code, area)',
				]);
				expect(await badgeKeys(target)).toEqual([BADGE_KEY]);
			});

			it('needs no step for a key that is already there', async () => {
				const target = await created([staff([staffKey])]);
				const steps = plannedSteps(
					await migrate(withBadges([staffKey]), {
						schema: target,
						mode: 'check',
					}),
				);
				expect(steps.map(({ kind }) => kind)).not.toContain(
					'add_unique_constraint',
				);
				const byKey = new Map(
					steps.map(({ stepKey, kind }) => [stepKey, kind]),
				);
				expect(
					steps
						.filter(({ kind }) => kind === 'add_foreign_key')
						.map(({ dependencyOrder }) =>
							dependencyOrder.map((stepKey) => byKey.get(stepKey)),
						),
				).toEqual([['create_table']]);
				await expect(
					migrate(withBadges([staffKey]), { schema: target }),
				).resolves.toMatchObject({ kind: 'applied' });
				expect(await badgeKeys(target)).toEqual([BADGE_KEY]);
			});

			it('refuses a foreign key whose only key is deferrable', async () => {
				const deferrable = [{ ...staffKey, deferrable: true }];
				const detail =
					'converge refuses fresh foreign key fk_badges_code_badge_area: referenced columns staff(code, area) have no declared qualifying unique key';
				await expect(
					migrate(withBadges(deferrable), {
						schema: await indexSchema(),
						initialize: 'pristine',
					}),
				).rejects.toMatchObject({ detail });
				await expect(
					migrate(withBadges(deferrable), {
						schema: await created([staff(deferrable)]),
					}),
				).rejects.toMatchObject({ detail });
			});
		});
	});

	describe('foreign keys in transition planning', () => {
		type ForeignKey = TableIR['foreignKeys'][number];
		const toParents = (overrides: Partial<ForeignKey> = {}): ForeignKey => ({
			columns: ['parent_id'],
			references: { table: 'parents', columns: ['id'] },
			...overrides,
		});
		const pair = (
			columns: string[],
			references: string[],
			name = 'manual_fk',
		): ForeignKey => ({
			columns,
			name,
			references: { table: 'parents', columns: references },
		});
		const COMPOSITE =
			'FOREIGN KEY (parent_id, other_id) REFERENCES $S.parents (a, b)';
		const TO_PARENTS = 'FOREIGN KEY (parent_id) REFERENCES $S.parents (id)';

		/** Plans the live schema against itself, `children` declaring these foreign keys. */
		async function planned(
			constraints: readonly string[],
			foreignKeys: readonly ForeignKey[],
			reread: (live: ModelIR) => ModelIR = (live) => live,
			mode: 'physical' | 'logical' = 'physical',
		) {
			const pool = await getTestPool();
			const target = `${schema}_fk_plan`;
			await createSchema(target);
			try {
				await pool.query(`
					CREATE TABLE "${target}".parents (id integer PRIMARY KEY, a integer, b integer);
					CREATE UNIQUE INDEX parents_pair ON "${target}".parents (a, b);
					CREATE TABLE "${target}".rooms (id int4range, held daterange);
					CREATE UNIQUE INDEX rooms_pair ON "${target}".rooms (id, held);
					ALTER TABLE "${target}".rooms ADD UNIQUE (id, held WITHOUT OVERLAPS);
					CREATE TABLE "${target}".children (id integer PRIMARY KEY, parent_id integer, other_id integer, room int4range, held daterange);
					CREATE INDEX children_parent_id ON "${target}".children (parent_id);
					CREATE INDEX children_other_id ON "${target}".children (other_id);
				`);
				for (const constraint of constraints)
					await pool.query(
						`ALTER TABLE "${target}".children ADD CONSTRAINT ${constraint.replaceAll('$S', `"${target}"`)}`,
					);
				const live = await createPgAdapter(pool).introspect({ schema: target });
				const { kind, compare } = await planPgTransitionRun(
					createPgPhysicalModel({
						mode,
						schema: target,
						model: Object.assign(
							model(
								[...live.tables.values()].map((item) => ({
									...item,
									primaryKeyName: `${item.name}_pkey`,
									foreignKeys: item.name === 'children' ? foreignKeys : [],
								})),
							),
							{ relations: live.relations },
						),
					}),
					async (client) =>
						reread(
							await createPgAdapter(client as unknown as pg.PoolClient, {
								borrowedClient: true,
							}).introspect({ schema: target }),
						),
					pool,
					{ persist: false },
				);
				return { kind, compare: compare.kind };
			} finally {
				await dropSchema(target);
			}
		}

		const noDrift = { kind: 'no-drift', compare: 'no-drift' };
		const unsupported = { kind: 'blocked', compare: 'unsupported' };

		it.each<[string, string[], ForeignKey[]]>([
			[
				'declared in the reverse of name order',
				[
					`a_fk ${TO_PARENTS}`,
					'b_fk FOREIGN KEY (other_id) REFERENCES $S.parents (id)',
				],
				[
					toParents({ columns: ['other_id'], name: 'b_fk' }),
					toParents({ name: 'a_fk' }),
				],
			],
			[
				'two keys of one shape in the reverse of name order',
				[`a_fk ${TO_PARENTS}`, `b_fk ${TO_PARENTS}`],
				[toParents({ name: 'b_fk' }), toParents({ name: 'a_fk' })],
			],
			[
				'declared notValid false',
				[`manual_fk ${TO_PARENTS}`],
				[toParents({ name: 'manual_fk', notValid: false })],
			],
			[
				'unnamed and declared deferrable false',
				[`manual_fk ${TO_PARENTS}`],
				[toParents({ deferrable: false })],
			],
			[
				'declared deferred false',
				[`manual_fk ${TO_PARENTS}`],
				[toParents({ name: 'manual_fk', deferred: false })],
			],
			[
				'one unnamed before a named one of the same shape',
				[`a_fk ${TO_PARENTS} ON DELETE CASCADE`, `z_fk ${TO_PARENTS}`],
				[toParents(), toParents({ name: 'a_fk', onDelete: 'CASCADE' })],
			],
			[
				'declared NO ACTION',
				[`manual_fk ${TO_PARENTS}`],
				[
					toParents({
						name: 'manual_fk',
						onDelete: 'NO ACTION',
						onUpdate: 'NO ACTION',
					}),
				],
			],
		])(
			'plans no change for foreign keys whose live names match (#1435): %s',
			async (_label, constraints, declared) => {
				expect(await planned(constraints, declared)).toEqual(noDrift);
			},
		);

		it('plans no change for foreign keys whose live names match (#1435): named with ref', async () => {
			const declared = defineSchema({
				parents: { id: { type: 'integer', primaryKey: true } },
				children: { parent_id: ref('parents', { name: 'manual_fk' }) },
			}).model.getTable('children')?.foreignKeys;
			expect(
				await planned(
					[`manual_fk ${TO_PARENTS}`],
					declared ?? [],
					undefined,
					'logical',
				),
			).toEqual(noDrift);
		});

		it('plans no change for a temporal key that nothing declares', async () => {
			expect(
				await planned(
					[
						'manual_fk FOREIGN KEY (room, PERIOD held) REFERENCES $S.rooms (id, PERIOD held)',
					],
					[],
				),
			).toEqual(noDrift);
		});

		it('takes the ordinary key when the declaration has the name of a temporal one on the same columns', async () => {
			expect(
				await planned(
					[
						'a_fk FOREIGN KEY (room, PERIOD held) REFERENCES $S.rooms (id, PERIOD held)',
						'b_fk FOREIGN KEY (room, held) REFERENCES $S.rooms (id, held)',
					],
					[
						{
							name: 'a_fk',
							columns: ['room', 'held'],
							references: { table: 'rooms', columns: ['id', 'held'] },
						},
					],
				),
			).toEqual(noDrift);
		});

		it('reports exchanged actions when a reader states the names in another order than the facts', async () => {
			const reversed = (live: ModelIR) => {
				const facts: { table: string; name: string }[] = Reflect.get(
					live,
					'foreignKeyFacts',
				);
				return Object.assign(
					model(
						[...live.tables.values()].map((item) => {
							const named = facts.filter(({ table }) => table === item.name);
							return {
								...item,
								foreignKeys: item.foreignKeys
									.map((key, index) => ({ ...key, name: named[index]?.name }))
									.reverse() as ForeignKey[],
							};
						}),
					),
					{ relations: live.relations, foreignKeyFacts: facts },
				);
			};
			const live = [
				`a_fk ${TO_PARENTS} ON DELETE CASCADE`,
				`z_fk ${TO_PARENTS}`,
			];
			const a = toParents({ name: 'a_fk' });
			const z = toParents({ name: 'z_fk' });
			expect(
				await planned(live, [{ ...a, onDelete: 'CASCADE' }, z], reversed),
			).toEqual(noDrift);
			expect(
				await planned(live, [a, { ...z, onDelete: 'CASCADE' }], reversed),
			).toEqual(unsupported);
		});

		/** A reader that states the constraint names itself, with or without the facts. */
		const naming = (keepFacts: boolean) => (live: ModelIR) =>
			Object.assign(
				model(
					[...live.tables.values()].map((item) => ({
						...item,
						foreignKeys: item.foreignKeys.map((key) => ({
							...key,
							name: 'manual_fk',
						})),
					})),
				),
				{ relations: live.relations },
				keepFacts
					? { foreignKeyFacts: Reflect.get(live, 'foreignKeyFacts') }
					: {},
			);

		it.each<
			[
				string,
				string,
				ForeignKey,
				typeof noDrift,
				((live: ModelIR) => ModelIR)?,
			]
		>([
			[
				'a different live name',
				`manual_fk ${TO_PARENTS}`,
				toParents({ name: 'declared_fk' }),
				noDrift,
			],
			[
				'an unnamed declaration',
				`manual_fk ${TO_PARENTS}`,
				toParents(),
				noDrift,
			],
			[
				'a reader without facts',
				`manual_fk ${TO_PARENTS}`,
				toParents({ name: 'manual_fk' }),
				noDrift,
				naming(false),
			],
			[
				'NOT VALID declared valid',
				`manual_fk ${TO_PARENTS} NOT VALID`,
				toParents({ name: 'manual_fk' }),
				unsupported,
			],
			[
				'NOT VALID declared notValid false',
				`manual_fk ${TO_PARENTS} NOT VALID`,
				toParents({ name: 'manual_fk', notValid: false }),
				unsupported,
			],
			[
				'ON DELETE CASCADE declared NO ACTION',
				`manual_fk ${TO_PARENTS} ON DELETE CASCADE`,
				toParents({ name: 'manual_fk', onDelete: 'NO ACTION' }),
				unsupported,
			],
			[
				'ON UPDATE CASCADE declared NO ACTION',
				`manual_fk ${TO_PARENTS} ON UPDATE CASCADE`,
				toParents({ name: 'manual_fk', onUpdate: 'NO ACTION' }),
				unsupported,
			],
			[
				'NOT ENFORCED',
				`manual_fk ${TO_PARENTS} NOT ENFORCED`,
				toParents({ name: 'manual_fk' }),
				unsupported,
			],
			[
				'NOT ENFORCED declared NOT VALID',
				`manual_fk ${TO_PARENTS} NOT ENFORCED`,
				toParents({ name: 'manual_fk', notValid: true }),
				unsupported,
			],
			[
				'DEFERRABLE INITIALLY IMMEDIATE',
				`manual_fk ${TO_PARENTS} DEFERRABLE INITIALLY IMMEDIATE`,
				toParents({ name: 'manual_fk' }),
				unsupported,
			],
			[
				'MATCH FULL',
				`manual_fk ${COMPOSITE} MATCH FULL`,
				pair(['parent_id', 'other_id'], ['a', 'b']),
				unsupported,
			],
			[
				'a delete action naming its columns',
				`manual_fk ${COMPOSITE} ON DELETE SET NULL (other_id)`,
				{
					...pair(['parent_id', 'other_id'], ['a', 'b']),
					onDelete: 'SET NULL',
				},
				unsupported,
			],
			[
				'PERIOD',
				'manual_fk FOREIGN KEY (room, PERIOD held) REFERENCES $S.rooms (id, PERIOD held)',
				{
					name: 'manual_fk',
					columns: ['room', 'held'],
					references: { table: 'rooms', columns: ['id', 'held'] },
				},
				unsupported,
			],
			[
				'NOT VALID on both sides',
				`manual_fk ${TO_PARENTS} NOT VALID`,
				toParents({ name: 'manual_fk', notValid: true }),
				noDrift,
			],
			[
				'column pairs in another order',
				`manual_fk ${COMPOSITE}`,
				pair(['other_id', 'parent_id'], ['b', 'a']),
				unsupported,
			],
			[
				'a reader stating the name and NOT VALID, declared valid',
				`manual_fk ${TO_PARENTS} NOT VALID`,
				toParents({ name: 'manual_fk' }),
				unsupported,
				naming(true),
			],
			[
				'a reader stating the name: DEFERRABLE INITIALLY IMMEDIATE',
				`manual_fk ${TO_PARENTS} DEFERRABLE INITIALLY IMMEDIATE`,
				toParents({ name: 'manual_fk' }),
				unsupported,
				naming(true),
			],
			[
				'a reader stating the name: MATCH FULL',
				`manual_fk ${COMPOSITE} MATCH FULL`,
				pair(['parent_id', 'other_id'], ['a', 'b']),
				unsupported,
				naming(true),
			],
			[
				'a reader stating the name: a delete action naming its columns',
				`manual_fk ${COMPOSITE} ON DELETE SET NULL (other_id)`,
				{
					...pair(['parent_id', 'other_id'], ['a', 'b']),
					onDelete: 'SET NULL',
				},
				unsupported,
				naming(true),
			],
			[
				'a reader stating the name: PERIOD',
				'manual_fk FOREIGN KEY (room, PERIOD held) REFERENCES $S.rooms (id, PERIOD held)',
				{
					name: 'manual_fk',
					columns: ['room', 'held'],
					references: { table: 'rooms', columns: ['id', 'held'] },
				},
				unsupported,
				naming(true),
			],
			[
				'a reader stating the name of a NOT ENFORCED key',
				`manual_fk ${TO_PARENTS} NOT ENFORCED`,
				toParents({ name: 'manual_fk' }),
				unsupported,
				naming(true),
			],
			[
				'a delete list in another order',
				`manual_fk ${COMPOSITE} ON DELETE SET NULL (other_id, parent_id)`,
				{
					...pair(['parent_id', 'other_id'], ['a', 'b']),
					onDelete: 'SET NULL',
					onDeleteColumns: ['parent_id', 'other_id'],
				},
				noDrift,
			],
			[
				'another delete list',
				`manual_fk ${COMPOSITE} ON DELETE SET NULL (other_id)`,
				{
					...pair(['parent_id', 'other_id'], ['a', 'b']),
					onDelete: 'SET NULL',
					onDeleteColumns: ['parent_id'],
				},
				unsupported,
			],
			[
				'every attribute declared',
				`manual_fk ${COMPOSITE} MATCH FULL ON DELETE SET NULL (other_id) DEFERRABLE INITIALLY DEFERRED NOT VALID`,
				{
					...pair(['parent_id', 'other_id'], ['a', 'b']),
					match: 'FULL',
					onDelete: 'SET NULL',
					onDeleteColumns: ['other_id'],
					deferred: true,
					notValid: true,
				},
				noDrift,
			],
		])(
			'keeps the other foreign-key answers of transition planning: %s',
			async (_label, constraint, declared, answer, reread) => {
				expect(await planned([constraint], [declared], reread)).toEqual(answer);
			},
		);
	});

	describe('objects read together in a check (#1950)', () => {
		/** The suite can also run with every read sent alone, as an apply does. */
		const SENT_ALONE = 'DBSP_TEST_WITHOUT_GROUPS';
		const itGrouped = it.skipIf(process.env[SENT_ALONE] === '1');
		const isReadTogether = (sql: string) => sql.includes('AS asked_place');

		/** What a read of the admission asks for. */
		function nameOf(sql: string, params: readonly unknown[]) {
			if (sql.includes('FROM pg_catalog.pg_roles WHERE rolname')) return 'role';
			if (sql.includes('AS replica_identity')) return 'indexes';
			if (sql.includes('address_name = ') && params.length === 6)
				return `records of ${[...new Set([params[4]].flat())]}`;
			if (sql.includes('relation.oid::text AS oid FROM pg_catalog.pg_class'))
				return sql.includes("relkind = 'S'") ? 'sequences' : 'tables';
			return undefined;
		}

		type Before = (
			sql: string,
			params: readonly unknown[],
		) => Promise<string | undefined> | string | undefined;

		/**
		 * Runs `work` on one connection and returns every query it sent. `before`
		 * runs ahead of each and may return a statement to send in its place.
		 */
		async function watched<T>(
			connectionString: string,
			work: (pool: pg.Pool) => Promise<T>,
			before: Before = () => undefined,
		): Promise<{ readonly result: T; readonly sent: readonly string[] }> {
			const own = new pg.Pool({ connectionString, max: 1 });
			const sent: string[] = [];
			own.on('connect', (client) => {
				const query = client.query.bind(client) as (
					...args: unknown[]
				) => Promise<unknown>;
				client.query = (async (...args: unknown[]) => {
					const first = args[0] as string | { readonly text: string };
					const sql = typeof first === 'string' ? first : first.text;
					sent.push(sql);
					const instead = await before(
						sql,
						(Array.isArray(args[1]) ? args[1] : []) as readonly unknown[],
					);
					if (instead === undefined) return query(...args);
					return instead.includes('$1')
						? query(instead, args[1])
						: query(instead);
				}) as typeof client.query;
			});
			try {
				return { result: await work(own), sent };
			} finally {
				await own.end();
			}
		}

		/** What a caller sees of a call: its result, or its refusal. */
		const outcome = (call: Promise<unknown>) =>
			call.catch((error: unknown) => {
				const { refusal, detail, message, changes, cause } =
					error as PgMigrateRefusalError;
				const { code } = (cause ?? {}) as { readonly code?: unknown };
				return { refusal, detail, message, changes, code };
			});

		type Input = { readonly adopt?: true; readonly list?: true };

		/** Per table: a key, two CHECKs, two defaults, three indexes, a sequence. */
		function orders(tables: number, input: Input = {}): ModelIR {
			const adopt = input.adopt === true ? { adopt: true as const } : {};
			return model(
				Array.from({ length: tables }, (_, at): TableIR => {
					const name = `orders_${at}`;
					return {
						name,
						...adopt,
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							{ name: 'parent_id', type: 'integer', nullable: true },
							{
								name: 'status',
								type: 'string',
								nullable: false,
								default: 'open',
							},
							{ name: 'amount', type: 'integer', nullable: false, default: 0 },
						],
						primaryKey: 'id',
						foreignKeys: [
							{
								name: `${name}_parent_id_fkey`,
								columns: ['parent_id'],
								references: { table: 'orders_0', columns: ['id'] },
							},
						],
						checkConstraints: [
							{ name: `${name}_amount_check`, expression: 'amount >= 0' },
							{
								name: `${name}_status_check`,
								expression: input.list
									? "status IN ('open', 'closed')"
									: "status <> ''",
							},
						],
						indexes: [
							{ name: `${name}_parent_id_index`, columns: ['parent_id'] },
							{
								name: `${name}_open_index`,
								columns: ['amount'],
								where: input.list
									? "status IN ('open', 'closed')"
									: "status = 'open'",
							},
							{
								name: `${name}_paid_index`,
								columns: ['status'],
								where: 'amount > 0',
							},
						],
					};
				}),
				Array.from({ length: tables }, (_, at) => ({
					name: `orders_${at}_numbers`,
					...adopt,
				})),
			);
		}

		const program = (target: string, declared: ModelIR) => ({
			physical: createPgPhysicalModel({
				mode: 'logical',
				model: declared,
				schema: target,
			}),
		});

		/** What the model declares, created without the ledger. */
		async function createByHand(
			database: pg.Pool,
			target: string,
			declared: ModelIR,
		) {
			for (const statement of generateDDL(program(target, declared).physical))
				await database.query(statement);
		}

		/** A schema of its own, dropped at the end. */
		async function inSchema<T>(
			database: pg.Pool,
			work: (target: string) => Promise<T>,
		): Promise<T> {
			const target = `read_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
			await database.query(`CREATE SCHEMA "${target}"`);
			try {
				return await work(target);
			} finally {
				await database.query(`DROP SCHEMA "${target}" CASCADE`);
			}
		}

		/** The same check with the reads together, then one by one. */
		async function bothWays(
			declared: Parameters<typeof migratePg>[1],
			prepare: () => Before = () => () => undefined,
			restore: () => Promise<unknown> = async () => undefined,
		) {
			const check = () =>
				watched(
					removalUrl,
					(own) => outcome(migratePg(own, declared, { mode: 'check' })),
					prepare(),
				);
			const before = process.env[SENT_ALONE];
			try {
				const together = await check();
				await restore();
				process.env[SENT_ALONE] = '1';
				const alone = await check();
				await restore();
				expect(together.result).toEqual(alone.result);
				expect(alone.sent.some(isReadTogether)).toBe(false);
				if (before !== '1')
					expect(together.sent.some(isReadTogether)).toBe(true);
				return together;
			} finally {
				if (before === undefined) delete process.env[SENT_ALONE];
				else process.env[SENT_ALONE] = before;
			}
		}

		describe('sends the same number of queries for 2 and for 12 tables', () => {
			/** What the guide promises. */
			const MOST = 70;

			async function count(
				database: pg.Pool,
				url: string,
				tables: number,
				input: Input = {},
			) {
				return inSchema(database, async (target) => {
					const declared = program(target, orders(tables, input));
					if (input.adopt) {
						await createByHand(database, target, orders(tables));
						await migratePg(database, declared, {
							initialize: 'adopt-existing',
						});
						const { rows } = await database.query(
							`SELECT address_kind AS kind, count(DISTINCT (address_parent, address_name))::int AS objects FROM "${target}".dbsp_ledger_event GROUP BY 1 ORDER BY 1`,
						);
						expect(rows).toEqual([
							{ kind: 'index', objects: 3 * tables },
							{ kind: 'sequence', objects: tables },
							{ kind: 'table', objects: tables },
						]);
					} else
						await expect(
							migratePg(database, declared, { initialize: 'pristine' }),
						).resolves.toMatchObject({ kind: 'applied' });
					const reads: string[] = [];
					const { result, sent } = await watched(
						url,
						(own) =>
							migratePg(
								own,
								input.adopt
									? { ...declared, requireAdoptionController: true }
									: declared,
								{
									mode: 'check',
									...(input.adopt ? { initialize: 'never' as const } : {}),
								},
							),
						(sql, params) => {
							const read = nameOf(sql, params);
							if (read !== undefined)
								reads.push(
									isReadTogether(sql)
										? `${read}, ${(params[0] as unknown[]).length / tables} per table`
										: read,
								);
							return undefined;
						},
					);
					expect(result).toEqual({ kind: 'no-drift' });
					// Each phase asks once, in the order in which it decides.
					const recorded = [
						'records of table, 1 per table',
						'tables, 1 per table',
					];
					const sequences = [
						'sequences, 1 per table',
						'records of sequence, 1 per table',
					];
					const declaredTables = [...recorded].reverse();
					const indexes = [
						...declaredTables,
						'indexes, 1 per table',
						'records of index, 3 per table',
					];
					expect(reads).toEqual(
						input.adopt
							? [
									'role',
									'records of table, 1 per table', // of the controllers
									...recorded,
									...declaredTables, // the adopted ones
									...sequences, // the adopted ones
									...sequences,
									...declaredTables,
									...indexes,
								]
							: [...recorded, ...sequences, ...declaredTables, ...indexes],
					);
					return sent;
				});
			}

			itGrouped.each([
				['recorded objects', {}],
				['expressions read back', { list: true }],
				['adopted objects', { adopt: true }],
			] as const)('with %s', async (_label, input) => {
				const two = await count(removalPool, removalUrl, 2, input);
				const twelve = await count(removalPool, removalUrl, 12, input);
				expect(twelve.length).toBe(two.length);
				expect(twelve.length).toBeLessThanOrEqual(MOST);
			});

			itGrouped('with event triggers', async () => {
				const pool = await getTestPool();
				const url = process.env.DATABASE_URL!;
				await pool.query(`
					CREATE FUNCTION public.converge_1950_seen() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
					CREATE EVENT TRIGGER converge_1950_end ON ddl_command_end EXECUTE FUNCTION public.converge_1950_seen();
					CREATE EVENT TRIGGER converge_1950_drop ON sql_drop EXECUTE FUNCTION public.converge_1950_seen()`);
				try {
					const two = await count(pool, url, 2);
					const twelve = await count(pool, url, 12);
					expect(twelve.length).toBe(two.length);
					expect(twelve.length).toBeLessThanOrEqual(MOST);
				} finally {
					await pool.query(`
						DROP EVENT TRIGGER converge_1950_end;
						DROP EVENT TRIGGER converge_1950_drop;
						DROP FUNCTION public.converge_1950_seen()`);
				}
			});
		});

		/** The awaited statements that fail while `work` runs, with their code. */
		async function failedDuring(work: (own: pg.Pool) => Promise<void>) {
			const own = new pg.Pool({ connectionString: removalUrl, max: 1 });
			const failed: unknown[] = [];
			own.on('connect', (client) => {
				const query = client.query.bind(client) as (
					...args: unknown[]
				) => Promise<unknown>;
				client.query = ((...args: unknown[]) =>
					query(...args).catch((error: unknown) => {
						failed.push([args[0], (error as { code?: unknown }).code]);
						throw error;
					})) as typeof client.query;
			});
			try {
				await work(own);
			} finally {
				await own.end();
			}
			return failed;
		}

		it('sends no savepoint outside a transaction when nothing drifts (#2054)', () =>
			inSchema(removalPool, async (target) => {
				const plain = program(target, orders(2, { list: true }));
				const declared = {
					...plain,
					steps: [
						{
							kind: 'assert' as const,
							id: 'amounts',
							digest: 'v1',
							phase: 'after-generated-ddl' as const,
							owns: {
								checks: [{ table: 'orders_0', name: 'orders_0_amount_check' }],
							},
							inspect: async () => 'healthy' as const,
							apply: async () => undefined,
						},
					],
				};
				await migratePg(removalPool, plain, { initialize: 'pristine' });
				const failed = await failedDuring(async (own) => {
					for (const mode of ['check', 'apply'] as const)
						await expect(
							migratePg(own, declared, { mode }),
						).resolves.toMatchObject({ kind: 'no-drift' });
				});
				expect(failed).toEqual([]);
			}));

		/** Two applied tables and sequences; `work` then changes what is live. */
		const applied = <T>(work: (target: string) => Promise<T>) =>
			inSchema(removalPool, async (target) => {
				await migratePg(removalPool, program(target, orders(2)), {
					initialize: 'pristine',
				});
				return work(target);
			});

		/** Forget what the ledger holds of some objects. */
		const forget = (target: string, kind: string, ...names: string[]) =>
			rewriteRemovalLedger(
				target,
				'DELETE FROM $EVENT WHERE address_kind = $1 AND address_name = ANY($2)',
				[kind, names],
			);

		it('refuses the first unmanaged table in the order of the model', () =>
			applied(async (target) => {
				await forget(target, 'table', 'orders_0', 'orders_1');
				const { tables, sequences } = orders(2);
				const reversed = model([...tables.values()].reverse(), [
					...(sequences?.values() ?? []),
				]);
				for (const [declared, first] of [
					[orders(2), 'orders_0'],
					[reversed, 'orders_1'],
				] as const) {
					const { result } = await bothWays(program(target, declared));
					expect(result).toMatchObject({
						refusal: 'unmanaged-object',
						detail: `converge refuses unmanaged live table ${first}`,
					});
				}
			}));

		/** Another table of the same shape under the same name. */
		async function replaceSecondByHand(target: string) {
			await removalPool.query(`
				ALTER TABLE "${target}".orders_1 RENAME TO orders_old;
				CREATE TABLE "${target}".orders_1 (LIKE "${target}".orders_old INCLUDING ALL);
				DROP TABLE "${target}".orders_old;
				ALTER TABLE "${target}".orders_1 ADD CONSTRAINT orders_1_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES "${target}".orders_0 (id)`);
			const { rows } = await removalPool.query(
				'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2',
				[target, 'orders_1'],
			);
			for (const { indexname } of rows as { indexname: string }[]) {
				const wanted = indexname.includes('parent_id')
					? 'orders_1_parent_id_index'
					: indexname.includes('amount')
						? 'orders_1_open_index'
						: indexname.includes('status')
							? 'orders_1_paid_index'
							: undefined;
				if (wanted !== undefined && wanted !== indexname)
					await removalPool.query(
						`ALTER INDEX "${target}"."${indexname}" RENAME TO ${wanted}`,
					);
			}
		}

		it('refuses a table replaced by hand', () =>
			applied(async (target) => {
				await replaceSecondByHand(target);
				const { result } = await bothWays(program(target, orders(2)));
				expect(result).toMatchObject({
					refusal: 'unmanaged-object',
					detail: 'converge refuses unmanaged live table orders_1',
				});
			}));

		it('refuses an unmanaged sequence before an unmanaged table', () =>
			applied(async (target) => {
				await forget(target, 'table', 'orders_0');
				await forget(target, 'sequence', 'orders_1_numbers');
				const { result } = await bothWays(program(target, orders(2)));
				expect(result).toMatchObject({
					refusal: 'unmanaged-object',
					detail: 'converge refuses unmanaged live sequence orders_1_numbers',
				});
			}));

		it('refuses a table that disappears after the comparison', () =>
			applied(async (target) => {
				const rename = (from: string, to: string) =>
					removalPool.query(`ALTER TABLE "${target}".${from} RENAME TO ${to}`);
				const asked: unknown[] = [];
				const { result } = await bothWays(
					program(target, orders(2)),
					() => {
						let done = false;
						return async (sql, params) => {
							// The stale index records are read once, right after the comparison.
							if (!done && sql.includes('AS recorded_oid')) {
								done = true;
								await rename('orders_1', 'orders_gone');
							}
							if (done && nameOf(sql, params) === 'records of table')
								asked.push(params[5]);
							return undefined;
						};
					},
					() => rename('orders_gone', 'orders_1'),
				);
				expect(result).toMatchObject({
					refusal: 'concurrent-drift',
					detail:
						'converge observed declared table orders_1 absent after comparison',
				});
				// In each of the two calls, for the table that is still there only.
				expect(asked).toEqual([
					process.env[SENT_ALONE] === '1' ? 'orders_0' : ['orders_0'],
					'orders_0',
				]);
			}));

		it('refuses the first table before it decodes an unreadable record of the second', () =>
			inSchema(removalPool, async (target) => {
				// With a foreign key, every record would be read before any refusal.
				const { tables } = orders(2);
				const declared = program(
					target,
					model(
						[...tables.values()].map((entry) => ({
							...entry,
							foreignKeys: [],
						})),
					),
				);
				await migratePg(removalPool, declared, { initialize: 'pristine' });
				await rewriteRemovalLedger(
					target,
					"UPDATE $EVENT SET event_kind = 'refused', refusal_code = 'unheard-of', refusal_cause = '', refusal_state = 'unknown', refusal_withheld_authority = '', refusal_resolving_command = '' WHERE address_kind = 'table' AND address_name = 'orders_1'",
					[],
				);
				const second = await bothWays(declared);
				expect(second.result).toMatchObject({
					message: 'ledger refusal protocol has an unknown code',
				});
				await forget(target, 'table', 'orders_0');
				const first = await bothWays(declared);
				expect(first.result).toMatchObject({
					refusal: 'unmanaged-object',
					detail: 'converge refuses unmanaged live table orders_0',
				});
			}));

		it('reports a refused read of the controllers as it is', () =>
			inSchema(removalPool, async (target) => {
				const declared = program(target, orders(2, { adopt: true }));
				await migratePg(removalPool, program(target, orders(2)), {
					initialize: 'pristine',
				});
				const { result } = await bothWays(
					{ ...declared, requireAdoptionController: true },
					() => {
						let locked = false;
						return (sql) => {
							if (sql.startsWith('BEGIN')) locked = true;
							if (sql.startsWith('ROLLBACK')) locked = false;
							return locked && sql.includes('address_name = ')
								? `DO $$ BEGIN RAISE EXCEPTION 'permission denied for table dbsp_ledger_event' USING ERRCODE = '42501'; END $$`
								: undefined;
						};
					},
				);
				expect(result).toMatchObject({
					refusal: 'adoption-refused',
					detail:
						'converge could not verify the adoption controller: permission denied for table dbsp_ledger_event',
				});
			}));

		it('goes on read by read when PostgreSQL refuses to read together', () =>
			applied(async (target) => {
				await forget(target, 'table', 'orders_1');
				const { result } = await bothWays(
					program(target, orders(2)),
					() => (sql) =>
						isReadTogether(sql)
							? `DO $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '42501'; END $$`
							: undefined,
				);
				expect(result).toMatchObject({
					detail: 'converge refuses unmanaged live table orders_1',
				});
			}));

		it.each([
			[
				'refused after another was answered',
				() =>
					`DO $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '42501'; END $$`,
			],
			[
				'answered with a place nobody can read',
				(sql: string) => sql.replace('asked.place::', "('x' || asked.place)::"),
			],
		] as const)(
			'goes on read by read when one read together is %s',
			(_label, instead) =>
				applied(async (target) => {
					const { result, sent } = await bothWays(
						program(target, orders(2)),
						() => (sql) =>
							isReadTogether(sql) && sql.includes('address_name = ')
								? instead(sql)
								: undefined,
					);
					expect(result).toEqual({ kind: 'no-drift' });
					expect(
						sent.some(
							(sql) => !isReadTogether(sql) && sql.includes('address_name = '),
						),
					).toBe(true);
				}),
		);

		it('goes on table by table when PostgreSQL refuses to read the indexes together', () =>
			applied(async (target) => {
				await forget(target, 'index', 'orders_1_paid_index');
				const asked: unknown[] = [];
				const { result } = await bothWays(
					program(target, orders(2)),
					() => (sql, params) => {
						if (nameOf(sql, params) !== 'indexes') return undefined;
						asked.push(params[1]);
						return isReadTogether(sql)
							? `DO $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '42501'; END $$`
							: undefined;
					},
				);
				expect(result).toMatchObject({
					kind: 'would-apply',
					steps: [
						{ kind: 'adopt_index', address: { name: 'orders_1_paid_index' } },
					],
				});
				const alone = ['orders_0', 'orders_1'];
				expect(asked).toEqual([
					...(process.env[SENT_ALONE] === '1' ? [] : [alone]),
					...alone,
					...alone,
				]);
			}));

		it('reports every difference of a table it refuses to adopt', () =>
			inSchema(removalPool, async (target) => {
				await migratePg(removalPool, program(target, model([])), {
					initialize: 'pristine',
				});
				await createByHand(removalPool, target, orders(2));
				await removalPool.query(
					`ALTER TABLE "${target}".orders_1 ALTER COLUMN status DROP NOT NULL, ALTER COLUMN amount DROP NOT NULL`,
				);
				const { result } = await bothWays(
					program(target, orders(2, { adopt: true })),
				);
				expect(result).toMatchObject({
					refusal: 'adoption-refused',
					detail: 'declared adoption for orders_1 refuses live shape mismatch',
					changes: [
						{
							kind: 'alter_column_nullable',
							table: 'orders_1',
							column: 'status',
							details: 'Change nullable of "status" from true to false',
						},
						{
							kind: 'alter_column_nullable',
							table: 'orders_1',
							column: 'amount',
							details: 'Change nullable of "amount" from true to false',
						},
					],
				});
			}));

		it('adopts sequences in the order of the model', () =>
			inSchema(removalPool, async (target) => {
				await migratePg(removalPool, program(target, model([])), {
					initialize: 'pristine',
				});
				const names = ['order_numbers', 'invoice_numbers'];
				for (const name of names)
					await removalPool.query(`CREATE SEQUENCE "${target}".${name}`);
				const { result } = await bothWays(
					program(
						target,
						model(
							[],
							names.map((name) => ({ name, adopt: true as const })),
						),
					),
				);
				expect(result).toMatchObject({
					kind: 'would-apply',
					steps: [
						{ kind: 'adopt_sequence', address: { name: 'order_numbers' } },
						{ kind: 'adopt_sequence', address: { name: 'invoice_numbers' } },
					],
				});
			}));

		itGrouped('stops when a read together fails for another reason', () =>
			applied(async (target) => {
				const { result, sent } = await watched(
					removalUrl,
					(own) =>
						outcome(
							migratePg(own, program(target, orders(2)), { mode: 'check' }),
						),
					(sql) =>
						isReadTogether(sql) && sql.includes('address_name = ')
							? `DO $$ BEGIN RAISE EXCEPTION 'canceled' USING ERRCODE = '57014'; END $$`
							: undefined,
				);
				expect(result).toMatchObject({ message: 'canceled' });
				const reads = sent.filter((sql) => sql.includes('address_name = '));
				expect(reads.map(isReadTogether)).toEqual([true]);
			}),
		);

		it('reads object by object in an apply with nothing to do', () =>
			applied(async (target) => {
				const reads: (string | undefined)[] = [];
				const { result, sent } = await watched(
					removalUrl,
					(own) => migratePg(own, program(target, orders(2))),
					(sql, params) => {
						reads.push(nameOf(sql, params));
						return undefined;
					},
				);
				expect(result).toMatchObject({ kind: 'no-drift' });
				expect(sent.some(isReadTogether)).toBe(false);
				expect(reads.filter((read) => read === 'indexes')).toHaveLength(2);
				expect(
					reads.filter((read) => read === 'records of index'),
				).toHaveLength(6);
			}));

		it('reads the controllers table by table in an apply', () =>
			inSchema(removalPool, async (target) => {
				await createByHand(removalPool, target, orders(2));
				const declared = program(target, orders(2, { adopt: true }));
				await migratePg(removalPool, declared, {
					initialize: 'adopt-existing',
				});
				const asked: unknown[] = [];
				let proving = false;
				const { result, sent } = await watched(
					removalUrl,
					(own) =>
						migratePg(
							own,
							{ ...declared, requireAdoptionController: true },
							{ initialize: 'never' },
						),
					(sql, params) => {
						const read = nameOf(sql, params);
						if (read === 'role') proving = true;
						if (/^(COMMIT|ROLLBACK)/u.test(sql)) proving = false;
						if (proving && read === 'records of table') asked.push(params[5]);
						return undefined;
					},
				);
				expect(result).toMatchObject({ kind: 'no-drift' });
				expect(sent.some(isReadTogether)).toBe(false);
				expect(asked).toEqual(['orders_0', 'orders_1']);
			}));

		it('reads each table when an apply decides on it', () =>
			applied(async (target) => {
				let decided = 0;
				const { result, sent } = await watched(
					removalUrl,
					(own) => outcome(migratePg(own, program(target, orders(2)))),
					async (sql, params) => {
						if (
							sql.includes("relkind IN ('r', 'p', 'f')") &&
							params[1] === 'orders_0'
						) {
							decided += 1;
							if (decided === 1) await replaceSecondByHand(target);
						}
						return undefined;
					},
				);
				expect(sent.some(isReadTogether)).toBe(false);
				expect(result).toMatchObject({
					refusal: 'unmanaged-object',
					detail: 'converge refuses unmanaged live table orders_1',
				});
			}));

		describe('for application steps', () => {
			type Owned = Parameters<PgMigrateAssertStep['inspect']>[1];

			const once = (id: string, digest = 'v1') => ({
				kind: 'once' as const,
				id,
				digest,
				phase: 'after-generated-ddl' as const,
				apply: async () => undefined,
			});

			/** An assert that owns both CHECKs of each table and keeps what it gets. */
			const owner = (tables: number, seen: Owned[] = []) => ({
				kind: 'assert' as const,
				id: 'order-checks',
				digest: 'v1',
				phase: 'after-generated-ddl' as const,
				owns: {
					checks: Array.from({ length: tables }, (_, at) =>
						['amount', 'status'].map((column) => ({
							table: `orders_${at}`,
							name: `orders_${at}_${column}_check`,
						})),
					).flat(),
				},
				inspect: async (_tx: PgApplicationStepTx, owned: Owned) => {
					seen.push(owned);
					return 'healthy' as const;
				},
				apply: async () => undefined,
			});

			/** The live CHECKs asked for by one statement, or undefined. */
			const ownedTables = (sql: string, params: readonly unknown[]) =>
				sql.includes('c.convalidated AS validated')
					? [...new Set(params[1] as string[])].map(
							(relation) => relation.split('"')[3],
						)
					: undefined;

			itGrouped(
				'sends the same number of queries for 2 and for 12 tables and steps',
				async () => {
					/** PostgreSQL's own text of a list, which it renders otherwise once read back. */
					const listed = (...values: string[]) =>
						`(status)::text = ANY ((ARRAY[${values.map((value) => `'${value}'::character varying`).join(', ')}])::text[])`;
					const count = (size: number, amountCheck: string) =>
						inSchema(removalPool, async (target) => {
							const { tables, sequences } = orders(size, { list: true });
							const lists = model(
								[...tables.values()].map((entry) => ({
									...entry,
									checkConstraints: [
										{
											name: `${entry.name}_amount_check`,
											expression: "status IN ('open', 'closed', 'held')",
										},
										...entry.checkConstraints!.slice(1),
									],
								})),
								[...(sequences?.values() ?? [])],
							);
							const declared = {
								...program(target, lists),
								steps: [
									...Array.from({ length: size }, (_, at) =>
										once(`fill-${at}`),
									),
									owner(size),
								],
							};
							await migratePg(removalPool, declared, {
								initialize: 'pristine',
							});
							for (let at = 0; at < size; at++)
								for (const [column, condition] of [
									['amount', amountCheck],
									['status', listed('open', 'closed')],
								])
									await removalPool.query(
										`ALTER TABLE "${target}".orders_${at} ADD CONSTRAINT orders_${at}_${column}_check CHECK (${condition})`,
									);
							const seen: Owned[] = [];
							const records: unknown[] = [];
							const { result, sent } = await watched(
								removalUrl,
								(own) =>
									migratePg(
										own,
										{
											...declared,
											steps: [
												...declared.steps.slice(0, -1),
												owner(size, seen),
											],
										},
										{ mode: 'check' },
									),
								(sql, params) => {
									if (nameOf(sql, params) === 'records of application-step')
										records.push(params[5]);
									return undefined;
								},
							);
							expect(result).toEqual({ kind: 'no-drift' });
							expect(records).toEqual([declared.steps.map(({ id }) => id)]);
							expect(
								seen.map(({ checks }) => checks.map(({ state }) => state)),
							).toEqual([Array(2 * size).fill('healthy')]);
							return sent.length;
						});
					// One text of each table to read back, then two.
					const two = await count(2, "status IN ('open', 'closed', 'held')");
					const twelve = await count(12, listed('open', 'closed', 'held'));
					expect(twelve).toBe(two);
				},
			);

			it('gives an assert the state of each CHECK it owns', () =>
				inSchema(removalPool, async (target) => {
					await migratePg(removalPool, program(target, orders(6)), {
						initialize: 'pristine',
					});
					const amount = (at: number, condition?: string) =>
						removalPool.query(
							`ALTER TABLE "${target}".orders_${at} DROP CONSTRAINT orders_${at}_amount_check${
								condition === undefined
									? ''
									: `, ADD CONSTRAINT orders_${at}_amount_check ${condition}`
							}`,
						);
					await amount(1);
					await amount(2, 'CHECK (amount >= 0) NOT VALID');
					await amount(3, 'CHECK (amount >= 1)');
					const { tables, sequences } = orders(6);
					const declared = model(
						[...tables.values()].map((entry) =>
							entry.name === 'orders_4'
								? {
										...entry,
										checkConstraints: [
											{
												name: 'orders_4_amount_check',
												expression: 'no_such_function(amount)',
											},
											...entry.checkConstraints!.slice(1),
										],
									}
								: entry,
						),
						[...(sequences?.values() ?? [])],
					);
					const seen: Owned[] = [];
					const { result } = await bothWays({
						...program(target, declared),
						steps: [owner(6, seen)],
					});
					expect(result).toEqual({ kind: 'no-drift' });
					const [together, alone] = seen;
					expect(together).toEqual(alone);
					expect(
						together?.checks.map(({ table, name, state }) => [
							table,
							name,
							state,
						]),
					).toEqual([
						['orders_0', 'orders_0_amount_check', 'healthy'],
						['orders_0', 'orders_0_status_check', 'healthy'],
						['orders_1', 'orders_1_amount_check', 'absent'],
						['orders_1', 'orders_1_status_check', 'healthy'],
						['orders_2', 'orders_2_amount_check', 'unvalidated'],
						['orders_2', 'orders_2_status_check', 'healthy'],
						['orders_3', 'orders_3_amount_check', 'definition-mismatch'],
						['orders_3', 'orders_3_status_check', 'healthy'],
						['orders_4', 'orders_4_amount_check', 'unrenderable'],
						['orders_4', 'orders_4_status_check', 'healthy'],
						['orders_5', 'orders_5_amount_check', 'healthy'],
						['orders_5', 'orders_5_status_check', 'healthy'],
					]);
				}));

			it('keeps apart the constraints that share a name', () =>
				inSchema(removalPool, async (target) => {
					const { tables, sequences } = orders(3);
					const names = ['Orders', 'orders', 'items'];
					const declared = model(
						[...tables.values()].map((entry, at) => ({
							...entry,
							name: names[at]!,
							foreignKeys: [],
							checkConstraints: [
								{ name: 'Amount_check', expression: 'amount >= 0' },
							],
						})),
						[...(sequences?.values() ?? [])],
					);
					await migratePg(removalPool, program(target, declared), {
						initialize: 'pristine',
					});
					await removalPool.query(
						`ALTER TABLE "${target}".orders DROP CONSTRAINT "Amount_check", ADD CONSTRAINT "Amount_check" CHECK (amount >= 0) NOT VALID;
						ALTER TABLE "${target}".items DROP CONSTRAINT "Amount_check";
						CREATE FUNCTION "${target}".leave() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
						CREATE CONSTRAINT TRIGGER "Amount_check" AFTER INSERT ON "${target}".items FOR EACH ROW EXECUTE FUNCTION "${target}".leave()`,
					);
					const seen: Owned[] = [];
					const { result } = await bothWays({
						...program(target, declared),
						steps: [
							{
								...owner(0, seen),
								owns: {
									checks: names.map((table) => ({
										table,
										name: 'Amount_check',
									})),
								},
							},
						],
					});
					expect(result).toEqual({ kind: 'no-drift' });
					const expected = [
						['Orders', 'healthy'],
						['orders', 'unvalidated'],
						['items', 'absent'],
					];
					expect(
						seen.map(({ checks }) =>
							checks.map(({ table, state }) => [table, state]),
						),
					).toEqual([expected, expected]);
				}));

			itGrouped(
				'reads the owned CHECKs of each table when PostgreSQL refuses to read them together',
				() =>
					applied(async (target) => {
						const asked: string[][] = [];
						const seen: Owned[] = [];
						const { result } = await watched(
							removalUrl,
							(own) =>
								migratePg(
									own,
									{ ...program(target, orders(2)), steps: [owner(2, seen)] },
									{ mode: 'check' },
								),
							(sql, params) => {
								const tables = ownedTables(sql, params);
								if (tables !== undefined) asked.push(tables as string[]);
								return tables !== undefined && tables.length > 1
									? `DO $$ BEGIN RAISE EXCEPTION 'not together' USING ERRCODE = '42501'; END $$`
									: undefined;
							},
						);
						expect(result).toEqual({ kind: 'no-drift' });
						expect(asked).toEqual([
							['orders_0', 'orders_1'],
							['orders_0'],
							['orders_1'],
						]);
						expect(
							seen.map(({ checks }) => checks.map(({ state }) => state)),
						).toEqual([Array(4).fill('healthy')]);
					}),
			);

			it('stops at a cancellation of the owned CHECKs and names the step', () =>
				applied(async (target) => {
					const seen: Owned[] = [];
					const { result } = await bothWays(
						{ ...program(target, orders(2)), steps: [owner(2, seen)] },
						() => {
							let next: 'read' | 'cancel' | 'nothing' = 'read';
							return (sql, params) => {
								if (next === 'read' && ownedTables(sql, params) !== undefined)
									next = 'cancel';
								if (next !== 'cancel' || !sql.includes('CREATE TEMP TABLE'))
									return undefined;
								// Once: a second try would succeed.
								next = 'nothing';
								return `DO $$ BEGIN RAISE EXCEPTION 'stopped by hand' USING ERRCODE = '57014'; END $$`;
							};
						},
					);
					expect(result).toMatchObject({
						refusal: 'application-step-failed',
						detail: 'application step order-checks: 57014 stopped by hand',
						code: '57014',
					});
					expect(seen).toEqual([]);
				}));

			it('applies the limits of the step to its owned CHECKs', () =>
				applied(async (target) => {
					const { result } = await bothWays(
						{
							...program(target, orders(2)),
							steps: [
								{ ...owner(2), lockTimeoutMs: 210, statementTimeoutMs: 340 },
							],
						},
						() => {
							let reading = false;
							return (sql, params) => {
								if (ownedTables(sql, params) !== undefined) reading = true;
								return reading && sql.includes('CREATE TEMP TABLE')
									? `DO $$ BEGIN RAISE EXCEPTION '% and %', current_setting('lock_timeout'), current_setting('statement_timeout') USING ERRCODE = '55P03'; END $$`
									: undefined;
							};
						},
					);
					expect(result).toMatchObject({
						refusal: 'application-step-failed',
						detail: 'application step order-checks: 55P03 210ms and 340ms',
					});
				}));

			it('plans the steps in their order, recorded or not', () =>
				inSchema(removalPool, async (target) => {
					const declared = program(target, orders(1));
					await migratePg(
						removalPool,
						{ ...declared, steps: [once('second')] },
						{ initialize: 'pristine' },
					);
					const { result } = await bothWays({
						...declared,
						steps: [once('first'), once('second'), owner(1), once('third')],
					});
					expect(result).toMatchObject({
						kind: 'would-apply',
						steps: [
							{ kind: 'application-step', id: 'first', step: 'once' },
							{
								kind: 'application-step',
								id: 'order-checks',
								step: 'assert',
								inspected: false,
							},
							{ kind: 'application-step', id: 'third', step: 'once' },
						],
					});
				}));

			it('reports a refused read of the records of the steps', () =>
				applied(async (target) => {
					const { result } = await bothWays(
						{ ...program(target, orders(1)), steps: [once('first')] },
						() => (sql, params) =>
							nameOf(sql, params) === 'records of application-step'
								? `DO $$ BEGIN RAISE EXCEPTION 'not these records' USING ERRCODE = '42501'; END $$`
								: undefined,
					);
					expect(result).toMatchObject({ message: 'not these records' });
				}));

			it.each([
				['name', "controller = 'pg_monitor'"],
				['OID', "controller_oid = 'pg_monitor'::regrole::oid"],
			])(
				'compares the %s of the controller of every recorded step',
				(_, other) =>
					inSchema(removalPool, async (target) => {
						const declared = {
							...program(target, orders(1)),
							steps: [once('first'), once('second')],
						};
						await migratePg(removalPool, declared, { initialize: 'pristine' });
						await rewriteRemovalLedger(
							target,
							`UPDATE $EVENT SET ${other} WHERE address_name = 'second'`,
							[],
						);
						const { result } = await bothWays(declared);
						expect(result).toMatchObject({
							refusal: 'application-step-failed',
							detail:
								'application step second: application step controller mismatch',
						});
					}),
			);

			it('refuses the first changed step, before it decodes the record of the second', () =>
				inSchema(removalPool, async (target) => {
					const declared = program(target, orders(1));
					await migratePg(
						removalPool,
						{ ...declared, steps: [once('first'), once('second')] },
						{ initialize: 'pristine' },
					);
					const changed = [once('first', 'v2'), once('second', 'v2')];
					for (const [steps, id] of [
						[changed, 'first'],
						[[...changed].reverse(), 'second'],
					] as const) {
						const { result } = await bothWays({ ...declared, steps });
						expect(result).toMatchObject({
							refusal: 'application-step-changed',
							detail: `application step ${id}: application step once digest changed`,
						});
					}
					await rewriteRemovalLedger(
						target,
						"UPDATE $EVENT SET event_kind = 'refused', refusal_code = 'unheard-of', refusal_cause = '', refusal_state = 'unknown', refusal_withheld_authority = '', refusal_resolving_command = '' WHERE address_name = 'second'",
						[],
					);
					const first = await bothWays({ ...declared, steps: changed });
					expect(first.result).toMatchObject({
						refusal: 'application-step-changed',
						detail: expect.stringContaining('first'),
					});
					const second = await bothWays({
						...declared,
						steps: [once('first'), once('second')],
					});
					expect(second.result).toMatchObject({
						message: 'ledger refusal protocol has an unknown code',
					});
				}));

			it('reads step by step and table by table in an apply', () =>
				applied(async (target) => {
					const asked: unknown[] = [];
					const seen: Owned[] = [];
					const { result, sent } = await watched(
						removalUrl,
						(own) =>
							migratePg(own, {
								...program(target, orders(2)),
								steps: [once('first'), owner(2, seen)],
							}),
						(sql, params) => {
							const tables = ownedTables(sql, params);
							if (tables !== undefined) asked.push(tables);
							return undefined;
						},
					);
					expect(result).toEqual({
						kind: 'applied',
						applied: ['application-step:first'],
					});
					expect(sent.some(isReadTogether)).toBe(false);
					expect(asked).toEqual([['orders_0'], ['orders_1']]);
					expect(seen).toHaveLength(1);
				}));

			itGrouped('groups the plan of an apply, not the step it repairs', () =>
				applied(async (target) => {
					let repaired = false;
					const asked: { tables: unknown; severalAfter: boolean }[] = [];
					const { result } = await watched(
						removalUrl,
						(own) =>
							migratePg(own, {
								...program(target, orders(2)),
								steps: [
									{
										...owner(2),
										inspect: async () => (repaired ? 'healthy' : 'unhealthy'),
										apply: async () => {
											repaired = true;
										},
									},
								],
							}),
						(sql, params) => {
							const tables = ownedTables(sql, params);
							if (tables !== undefined)
								asked.push({ tables, severalAfter: false });
							else if (sql.includes('CREATE TEMP TABLE') && sql.includes(';\n'))
								for (const read of asked.slice(-1)) read.severalAfter = true;
							return undefined;
						},
					);
					expect(result).toMatchObject({
						kind: 'applied',
						applied: ['application-step:order-checks'],
					});
					const alone = [
						{ tables: ['orders_0'], severalAfter: false },
						{ tables: ['orders_1'], severalAfter: false },
					];
					expect(asked).toEqual([
						{ tables: ['orders_0', 'orders_1'], severalAfter: true },
						...alone,
						...alone,
					]);
				}),
			);
		});
	});
});
