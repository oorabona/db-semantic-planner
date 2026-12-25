import { randomUUID } from 'node:crypto';
import {
	canonicalJsonDigest,
	decideDestructiveDecision,
	escapeDiagnosticText,
	outcomeClaimEventId,
	outcomeClaimId,
	projectLedgerChain,
	type ValidatedManagedStepManifest,
	validateNormalizedManagedStepManifest,
} from '@dbsp/core/internal';
import type {
	LedgerAddress,
	LedgerPayload,
	ModelIR,
	NormalizedManagedStep,
} from '@dbsp/types';
import type { ScopedApprovalSet } from '@dbsp/types/internal';
import { quoteIdent } from '../ddl/phases/utils.js';
import type { SchemaChange } from '../ddl/schema-diff.js';
import { validateIdentifier } from '../validate.js';
import {
	pgLedgerAddressChainRead,
	readPgLedgerAddressChain,
} from './chain-reader.js';
import type { TransitionJournalQueryable } from './journal.js';
import { acquirePgLedgerLocks, pgLedgerLockFailureDetail } from './ledger.js';
import {
	beginPgOutcome,
	commitPgOutcome,
	executePgAdmittedOperation,
	PgCommitAcknowledgementAmbiguousError,
	type PgLockedRun,
	type PgOutcomeTransactionalRequest,
	readPgOutcomeSessionCompromise,
	rollbackPgOutcomeGroup,
} from './outcome-protocol.js';
import { pgPhaseReads } from './phase-reads.js';

type RefusalCode =
	| 'invalid-options'
	| 'adoption-refused'
	| 'unmanaged-parent'
	| 'unmanaged-object'
	| 'unsupported-change'
	| 'execution-refused';

export class PgColumnDropRefusal extends Error {
	constructor(
		readonly code: RefusalCode,
		detail: string,
		readonly change?: SchemaChange,
	) {
		super(detail);
	}
}

interface ColumnPair {
	readonly table: string;
	readonly column: string;
}

interface Controller {
	readonly name: string;
	readonly oid: string;
}

export const columnDropKey = (table: string, column: string) =>
	`${table}\0${column}`;

export function resolveColumnDropPermissions(
	value: unknown,
	model: ModelIR,
): ReadonlyMap<string, ColumnPair> {
	const pairs = new Map<string, ColumnPair>();
	if (value === undefined) return pairs;
	if (!Array.isArray(value))
		throw new PgColumnDropRefusal(
			'invalid-options',
			'converge allowDropColumns must be an array',
		);
	const tables = new Map(
		[...model.tables.values()].map((table) => [table.name, table]),
	);
	for (const [position, entry] of (value as readonly unknown[]).entries()) {
		const pair = entry as Partial<ColumnPair> | undefined;
		const table = pair?.table;
		const column = pair?.column;
		if (
			typeof entry !== 'object' ||
			typeof table !== 'string' ||
			typeof column !== 'string'
		)
			throw new PgColumnDropRefusal(
				'invalid-options',
				`converge allowDropColumns[${position}] requires table and column strings`,
			);
		const label = escapeDiagnosticText(`${table}.${column}`);
		try {
			validateIdentifier(table, 'table');
			validateIdentifier(column, 'column');
		} catch {
			throw new PgColumnDropRefusal(
				'invalid-options',
				`converge allowDropColumns has an invalid identifier for ${label}`,
			);
		}
		const declared = tables.get(table);
		if (!declared)
			throw new PgColumnDropRefusal(
				'invalid-options',
				`converge allowDropColumns names an undeclared table: ${label}`,
			);
		if (declared.columns.some((candidate) => candidate.name === column))
			throw new PgColumnDropRefusal(
				'invalid-options',
				`converge allowDropColumns names a declared column: ${label}`,
			);
		const key = columnDropKey(table, column);
		if (pairs.has(key))
			throw new PgColumnDropRefusal(
				'invalid-options',
				`converge allowDropColumns repeats ${label}`,
			);
		pairs.set(key, { table, column });
	}
	return pairs;
}

export function resolveAllowedEventTriggers(value: unknown): readonly Buffer[] {
	if (value === undefined) return [];
	if (!Array.isArray(value))
		throw new PgColumnDropRefusal(
			'invalid-options',
			'converge allowEventTriggers must be an array',
		);
	const names: Buffer[] = [];
	const length = value.length;
	for (let position = 0; position < length; position += 1) {
		const name: unknown = value[position];
		if (
			typeof name !== 'string' ||
			name.length === 0 ||
			name.includes('\0') ||
			/[\uD800-\uDFFF]/u.test(name)
		)
			throw new PgColumnDropRefusal(
				'invalid-options',
				`converge allowEventTriggers[${position}] requires an event trigger name`,
			);
		// An absent name may contain characters the database cannot store as text.
		names.push(Buffer.from(name, 'utf8'));
	}
	return names;
}

export async function readDropController(
	executor: TransitionJournalQueryable,
	code: 'adoption-refused' | 'unmanaged-parent' = 'unmanaged-parent',
): Promise<Controller> {
	const {
		rows: [row],
	} = await executor.query(
		'SELECT rolname::pg_catalog.text AS name, oid::pg_catalog.text AS oid FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) current_user',
	);
	if (
		typeof row?.name !== 'string' ||
		typeof row.oid !== 'string' ||
		!/^[a-z_][a-z0-9_$]*$/.test(row.name)
	)
		throw new PgColumnDropRefusal(
			code,
			'converge cannot verify the current controller with the ledger role spelling',
		);
	return { name: row.name, oid: row.oid };
}

export function sameDropController(
	left: Controller,
	right: Controller,
): boolean {
	return left.name === right.name && left.oid === right.oid;
}

const schemaHome = (schema: string) => ({ scope: 'schema' as const, schema });

function tableAddress(database: string, schema: string, name: string) {
	return {
		...schemaHome(schema),
		engine: 'postgresql',
		database,
		kind: 'table' as const,
		name,
	};
}

async function withLockedLedgerProof<T>(
	client: TransitionJournalQueryable,
	schema: string,
	read: () => Promise<T>,
): Promise<T> {
	await beginPgOutcome(
		client,
		undefined,
		'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY',
	);
	let result: T;
	try {
		await client.query('SET LOCAL search_path TO pg_catalog, pg_temp');
		const lock = await acquirePgLedgerLocks(client, [schemaHome(schema)]);
		if (lock.kind !== 'acquired')
			throw new Error(pgLedgerLockFailureDetail(lock));
		result = await read();
	} finally {
		await rollbackPgOutcomeGroup(client);
	}
	const compromised = readPgOutcomeSessionCompromise(client);
	if (compromised) throw compromised;
	return result;
}

export async function guardConvergeAdoptionControllers(
	client: TransitionJournalQueryable,
	database: string,
	schema: string,
	tables: readonly string[],
	check: boolean,
): Promise<Controller> {
	try {
		return await withLockedLedgerProof(client, schema, async () => {
			const expected = await readDropController(client, 'adoption-refused');
			const together = pgPhaseReads(client, check, true);
			await together?.ask(
				tables.map((name) =>
					pgLedgerAddressChainRead(
						schemaHome(schema),
						tableAddress(database, schema, name),
					),
				),
			);
			for (const name of tables) {
				const chain = await readPgLedgerAddressChain(
					together ?? client,
					schemaHome(schema),
					tableAddress(database, schema, name),
				);
				const state = projectLedgerChain(chain);
				const member = chain.terminalMember;
				if (
					state.kind !== 'projected-ledger-chain' ||
					(state.stableState === 'managed' &&
						(member?.controller !== expected.name ||
							member.controllerOid !== expected.oid))
				)
					throw new PgColumnDropRefusal(
						'adoption-refused',
						`converge refuses work on ${escapeDiagnosticText(name)}: the ledger controller does not match the calling role`,
					);
			}
			return expected;
		});
	} catch (error) {
		if (error instanceof PgColumnDropRefusal) throw error;
		throw new PgColumnDropRefusal(
			'adoption-refused',
			`converge could not verify the adoption controller: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

interface ColumnFacts {
	readonly oid: string;
	readonly position: number | null;
	readonly topology: boolean;
	readonly generated: boolean;
	readonly alterable: boolean;
	readonly lockable: boolean;
	readonly otherColumn: boolean;
	readonly dependency: string | null;
	readonly trigger: string | null;
}

/** Every authority bit comes back with the addressed relation, including the absence of a dependency. */
async function readColumnFacts(
	client: TransitionJournalQueryable,
	schema: string,
	{ table, column }: ColumnPair,
	allowedEventTriggers: readonly Buffer[],
): Promise<ColumnFacts | undefined> {
	const { rows } = await client.query(
		`SELECT r.oid::pg_catalog.text AS oid, a.attnum::pg_catalog.int4 AS position,
		 (r.relkind <> 'r' OR r.relispartition OR r.reloftype <> 0 OR EXISTS (
		   SELECT 1 FROM pg_catalog.pg_inherits i WHERE r.oid IN (i.inhparent, i.inhrelid)
		 )) AS topology,
		 COALESCE(a.attgenerated <> '', false) AS generated,
		 pg_catalog.pg_has_role(r.relowner, 'USAGE') AS alterable,
		 pg_catalog.has_table_privilege(r.oid, 'UPDATE, DELETE, TRUNCATE' ||
		   CASE WHEN pg_catalog.current_setting('server_version_num')::pg_catalog.int4 >= 170000
		     THEN ', MAINTAIN' ELSE '' END) AS lockable,
		 EXISTS (SELECT 1 FROM pg_catalog.pg_attribute b
		   WHERE b.attrelid = r.oid AND b.attnum > 0 AND NOT b.attisdropped AND b.attname <> $3) AS "otherColumn",
		 (SELECT COALESCE(pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid), 'unknown dependency')
		   FROM pg_catalog.pg_depend d
		   WHERE d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
		     AND d.refobjid = r.oid AND d.refobjsubid = a.attnum
		     AND NOT (d.deptype = 'a' AND d.objsubid = 0 AND (
		       EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef def
		         WHERE d.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
		           AND def.oid = d.objid AND def.adrelid = r.oid AND def.adnum = a.attnum)
		       OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
		         WHERE d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass
		           AND c.oid = d.objid AND c.conrelid = r.oid AND c.contype = 'n'
		           AND c.conkey = ARRAY[a.attnum] AND c.conislocal AND c.coninhcount = 0)
		     ) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dependant
		       WHERE dependant.refclassid = d.classid AND dependant.refobjid = d.objid))
		   ORDER BY d.classid, d.objid, d.objsubid LIMIT 1) AS dependency,
		 (SELECT trigger_name.bytes FROM pg_catalog.pg_event_trigger
		   CROSS JOIN LATERAL (
		     SELECT pg_catalog.convert_to(evtname::pg_catalog.text,
		       CASE WHEN pg_catalog.getdatabaseencoding() = 'SQL_ASCII' THEN 'SQL_ASCII' ELSE 'UTF8' END
		     ) AS bytes
		   ) AS trigger_name
		   WHERE COALESCE(pg_catalog.current_setting('event_triggers', true), 'on') <> 'off'
		     AND evtevent IN ('ddl_command_start', 'ddl_command_end', 'sql_drop')
		     AND (evttags IS NULL OR 'ALTER TABLE' = ANY(evttags))
		     AND (evtenabled = 'A' OR
		       evtenabled = CASE WHEN pg_catalog.current_setting('session_replication_role') = 'replica' THEN 'R' ELSE 'O' END)
		     AND trigger_name.bytes <> ALL($4::pg_catalog.bytea[])
		   ORDER BY evtname LIMIT 1) AS trigger
		 FROM pg_catalog.pg_class r
		 JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
		 LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attname = $3
		   AND a.attnum > 0 AND NOT a.attisdropped
		 WHERE n.nspname = $1 AND r.relname = $2`,
		[schema, table, column, allowedEventTriggers],
	);
	if (rows.length === 0) return undefined;
	const row = rows[0];
	if (
		rows.length !== 1 ||
		typeof row?.oid !== 'string' ||
		!(
			row.position === null ||
			(typeof row.position === 'number' &&
				Number.isInteger(row.position) &&
				row.position > 0)
		) ||
		typeof row.topology !== 'boolean' ||
		typeof row.generated !== 'boolean' ||
		typeof row.alterable !== 'boolean' ||
		typeof row.lockable !== 'boolean' ||
		typeof row.otherColumn !== 'boolean' ||
		!(row.dependency === null || typeof row.dependency === 'string') ||
		!(row.trigger === null || Buffer.isBuffer(row.trigger))
	)
		throw new Error('incomplete column catalogue evidence');
	return {
		oid: row.oid,
		position: row.position,
		topology: row.topology,
		generated: row.generated,
		alterable: row.alterable,
		lockable: row.lockable,
		otherColumn: row.otherColumn,
		dependency: row.dependency,
		trigger: row.trigger?.toString('utf8') ?? null,
	};
}

interface DropEvidence {
	readonly oid: string;
	readonly position: number;
	readonly tableEvent: string;
}

type AddressChain = Awaited<ReturnType<typeof readPgLedgerAddressChain>>;

interface PlannedDrop extends ColumnPair {
	readonly address: NonNullable<NormalizedManagedStep['address']>;
	readonly change: SchemaChange;
	readonly evidence: DropEvidence;
}

function dropRefusal(
	pair: ColumnPair,
	code: RefusalCode,
	reason: string,
	change?: SchemaChange,
) {
	return new PgColumnDropRefusal(
		code,
		`converge refuses drop_column ${escapeDiagnosticText(`${pair.table}.${pair.column}`)}: ${reason}`,
		change,
	);
}

async function proveDrop(
	client: TransitionJournalQueryable,
	parent: ReturnType<typeof tableAddress>,
	pair: ColumnPair,
	address: LedgerAddress,
	change: SchemaChange,
	controller: Controller,
	facts: ColumnFacts,
	parentChain: AddressChain,
): Promise<DropEvidence> {
	const home = schemaHome(parent.schema);
	const state = projectLedgerChain(parentChain);
	const terminal = parentChain.terminalMember;
	const recorded = terminal?.catalogueIdentity?.value as
		| { readonly oid?: unknown }
		| undefined;
	if (
		state.kind !== 'projected-ledger-chain' ||
		state.stableState !== 'managed' ||
		state.openClaim ||
		recorded?.oid !== facts.oid ||
		terminal?.controller !== controller.name ||
		terminal.controllerOid !== controller.oid
	)
		throw dropRefusal(
			pair,
			'unmanaged-parent',
			'the live parent is not managed by the calling ledger controller',
			change,
		);
	if (!facts.alterable)
		throw dropRefusal(
			pair,
			'unmanaged-parent',
			'the calling role lacks PostgreSQL ALTER TABLE authority',
			change,
		);
	if (!facts.lockable)
		throw dropRefusal(
			pair,
			'unmanaged-parent',
			'the calling role lacks PostgreSQL table privileges for ACCESS EXCLUSIVE LOCK',
			change,
		);
	const columnChain = await readPgLedgerAddressChain(client, home, address);
	if (columnChain.events.length !== 0)
		throw dropRefusal(
			pair,
			'unmanaged-object',
			'the column has independent ledger history without positional proof',
			change,
		);
	const observation = terminal.observed?.value as
		| {
				readonly kind?: unknown;
				readonly verifiedColumnPositions?: readonly {
					readonly name: string;
					readonly position: number;
				}[];
				readonly columnPositions?: unknown;
				readonly columns?: readonly { readonly name: string }[];
				readonly shape?: {
					readonly columns?: readonly { readonly name: string }[];
				};
		  }
		| undefined;
	const positions = observation?.verifiedColumnPositions;
	const observedColumns =
		terminal.eventKind === 'adopt'
			? observation?.shape?.columns
			: observation?.columns;
	if (!Array.isArray(positions)) {
		const reason = Array.isArray(observation?.columnPositions)
			? 'the table observation predates verified locked column positions'
			: 'the table observation predates recorded column positions';
		throw dropRefusal(
			pair,
			'unmanaged-object',
			`${reason}. Verify the old declaration and values, release the table, mark only it adopt: true, then use migratePg(pool, { ...oldProgram, physical: oldPhysical, requireAdoptionController: true }, { ...oldOptions, initialize: 'never', mode: 'apply' })`,
			change,
		);
	}
	if (
		facts.position === null ||
		observation?.kind !== 'table' ||
		!Array.isArray(observedColumns) ||
		!observedColumns.some((item) => item?.name === pair.column) ||
		!positions.some(
			(item) => item?.name === pair.column && item.position === facts.position,
		)
	)
		throw dropRefusal(
			pair,
			'unmanaged-object',
			'the live column does not match a recorded slot',
			change,
		);
	if (
		facts.topology ||
		facts.generated ||
		facts.dependency !== null ||
		facts.trigger !== null
	)
		throw dropRefusal(
			pair,
			'unsupported-change',
			facts.topology
				? 'the relation is not a standalone untyped table'
				: facts.generated
					? 'the selected column is generated'
					: facts.dependency !== null
						? `dependent object ${escapeDiagnosticText(facts.dependency)}`
						: `event trigger ${escapeDiagnosticText(facts.trigger!)} can run for the drop`,
			change,
		);
	return {
		oid: facts.oid,
		position: facts.position,
		tableEvent: terminal.eventId,
	};
}

export async function planConvergeColumnDrops(input: {
	readonly client: TransitionJournalQueryable;
	readonly database: string;
	readonly schema: string;
	readonly model: ModelIR;
	readonly permissions: ReadonlyMap<string, ColumnPair>;
	readonly allowedEventTriggers: readonly Buffer[];
	readonly changes: readonly SchemaChange[];
}): Promise<readonly PlannedDrop[]> {
	if (input.permissions.size === 0) return [];
	const drops = new Map(
		input.changes.flatMap((change) =>
			change.kind === 'drop_column' && change.column !== undefined
				? [[columnDropKey(change.table, change.column), change] as const]
				: [],
		),
	);
	const modelTables = new Map(
		[...input.model.tables.values()].map((table) => [table.name, table]),
	);
	try {
		return await withLockedLedgerProof(input.client, input.schema, async () => {
			const result: PlannedDrop[] = [];
			const parents = new Map<string, AddressChain>();
			let controller: Controller | undefined;
			for (const [key, pair] of [...input.permissions].sort(
				([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
			)) {
				const change = drops.get(key);
				try {
					const facts = await readColumnFacts(
						input.client,
						input.schema,
						pair,
						input.allowedEventTriggers,
					);
					if (!facts || facts.position === null) {
						if (change)
							throw dropRefusal(
								pair,
								'unmanaged-object',
								'the compared column is no longer live',
								change,
							);
						continue;
					}
					if (!change)
						throw dropRefusal(
							pair,
							'unmanaged-object',
							'the live column was not visible to convergence comparison',
						);
					if (modelTables.get(pair.table)?.columns.length === 0)
						throw dropRefusal(
							pair,
							'unsupported-change',
							'the target model would leave a zero-column table',
							change,
						);
					const parent = tableAddress(input.database, input.schema, pair.table);
					const address = {
						...parent,
						kind: 'column' as const,
						name: pair.column,
						parent,
					};
					controller ??= await readDropController(input.client);
					let parentChain = parents.get(pair.table);
					if (!parentChain) {
						parentChain = await readPgLedgerAddressChain(
							input.client,
							schemaHome(input.schema),
							parent,
						);
						parents.set(pair.table, parentChain);
					}
					const evidence = await proveDrop(
						input.client,
						parent,
						pair,
						address,
						change,
						controller,
						facts,
						parentChain,
					);
					result.push({ ...pair, address, change, evidence });
				} catch (error) {
					if (error instanceof PgColumnDropRefusal) throw error;
					throw dropRefusal(
						pair,
						'execution-refused',
						error instanceof Error
							? error.message
							: 'unavailable column drop evidence',
						change,
					);
				}
			}
			return result;
		});
	} catch (error) {
		if (error instanceof PgColumnDropRefusal) throw error;
		throw new PgColumnDropRefusal(
			'execution-refused',
			`converge could not read column drop evidence: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function createConvergeColumnDropManifest(
	drops: readonly PlannedDrop[],
	offset: number,
) {
	const entries = drops.map((drop, index) => {
		const stepKey = `converge:${offset + index}`;
		const recordKey = `${stepKey}:record`;
		const shared = {
			address: drop.address,
			requiresVacancy: false,
			segmentId: `${stepKey}:late`,
		} as const;
		const record: NormalizedManagedStep = {
			...shared,
			stepKey: recordKey,
			order: 2 * index,
			dependencyOrder: [],
			claimKind: 'adopt-intent',
			plannedClaimKeys: [`${recordKey}:root`],
			statementBundle: { statements: [] },
			classification: 'non-destructive',
			replayPolicy: 'recorded',
		};
		const step: NormalizedManagedStep = {
			...shared,
			stepKey,
			order: 2 * index + 1,
			dependencyOrder: [recordKey],
			claimKind: 'retire-intent',
			plannedClaimKeys: [`${stepKey}:root`],
			statementBundle: {
				statements: [
					{
						ordinal: 0,
						sql: `ALTER TABLE ONLY ${qualifiedTable(drop)} DROP COLUMN ${quoteIdent(drop.column, 'column')} RESTRICT`,
					},
				],
			},
			classification: 'removal',
			replayPolicy: 'fresh-live-only',
		};
		return { drop, record, step };
	});
	const validation = validateNormalizedManagedStepManifest(
		entries.flatMap(({ record, step }) => [record, step]),
	);
	if (!validation.ok) throw new Error(validation.detail);
	return { entries, manifest: validation.manifest };
}

function qualifiedTable({ address, table }: PlannedDrop): string {
	return `${quoteIdent(address.schema!, 'schema')}.${quoteIdent(table, 'table')}`;
}

export async function executeConvergeColumnDrop(input: {
	readonly client: TransitionJournalQueryable;
	readonly run: PgLockedRun;
	readonly manifest: ValidatedManagedStepManifest;
	readonly planDigest: string;
	readonly allowedEventTriggers: readonly Buffer[];
	readonly entry: ReturnType<
		typeof createConvergeColumnDropManifest
	>['entries'][number];
}): Promise<void> {
	const {
		client,
		run,
		manifest,
		planDigest,
		allowedEventTriggers,
		entry: { drop, record, step },
	} = input;
	const address = drop.address;
	const schema = address.schema!;
	const home = schemaHome(schema);
	const parent = tableAddress(address.database, schema, drop.table);
	const approval: ScopedApprovalSet = {
		approvals: [
			{
				class: `destructive-plan-accepted:${planDigest}`,
				withinScope: [
					{ kind: 'column', schema, name: drop.column, within: parent },
				],
			},
		],
	};
	await beginPgOutcome(
		client,
		undefined,
		'BEGIN ISOLATION LEVEL READ COMMITTED',
	);
	try {
		await client.query('SET LOCAL search_path TO pg_catalog, pg_temp');
		const lock = await acquirePgLedgerLocks(client, [home]);
		if (lock.kind !== 'acquired')
			throw new Error(pgLedgerLockFailureDetail(lock));
		await client.query(
			`LOCK TABLE ONLY ${qualifiedTable(drop)} IN ACCESS EXCLUSIVE MODE`,
		);
		const {
			rows: [lockRow],
		} = await client.query(
			'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks WHERE locktype = $1 AND relation = $2::pg_catalog.oid AND pid = pg_catalog.pg_backend_pid() AND mode = $3 AND granted) AS locked',
			['relation', drop.evidence.oid, 'AccessExclusiveLock'],
		);
		const facts = await readColumnFacts(
			client,
			schema,
			drop,
			allowedEventTriggers,
		);
		if (lockRow?.locked !== true || !facts?.otherColumn)
			throw new Error(
				'the admitted parent is not locked or no other user column would remain',
			);
		const controller = await readDropController(client);
		const current = await proveDrop(
			client,
			parent,
			drop,
			address,
			drop.change,
			controller,
			facts,
			await readPgLedgerAddressChain(client, home, parent),
		);
		if (
			current.oid !== drop.evidence.oid ||
			current.position !== drop.evidence.position ||
			current.tableEvent !== drop.evidence.tableEvent
		)
			throw new Error('column provenance changed after planning');
		const executionId = randomUUID();
		const value = {
			kind: 'column',
			name: drop.column,
			position: current.position,
		};
		const observed: LedgerPayload = {
			value,
			digest: canonicalJsonDigest(value),
		};
		const applyClaim = async (
			item: NormalizedManagedStep,
			resolution: 'adopt' | 'absent',
			args: Partial<PgOutcomeTransactionalRequest>,
		) => {
			const plannedClaimKey = item.plannedClaimKeys[0]!;
			const claimId = outcomeClaimId(executionId, plannedClaimKey, address);
			const result = await executePgAdmittedOperation(client, {
				run,
				manifest,
				recomputedPlanDigest: planDigest,
				approval,
				operation: {
					kind: 'single-outcome',
					...(resolution === 'absent'
						? { requireDestructiveApproval: true }
						: {}),
					request: {
						plan: {
							claimId,
							executionId,
							plannedClaimKey,
							claimGroupId: claimId,
							rootClaimId: claimId,
							address,
							requiresVacancy: false,
							...(resolution === 'adopt'
								? {
										claimSpecies: 'adoption',
										claimKind: 'adopt-intent',
										statementBundle: { statements: [] },
										declared: observed,
									}
								: {
										claimSpecies: 'sql-bearing',
										claimKind: 'retire-intent',
										statementBundle: item.statementBundle,
									}),
						},
						reservations: [
							{
								address,
								claimKind: item.claimKind,
								executionId,
								rootClaimId: claimId,
								homeLedger: home,
							},
						],
						resolution: {
							eventId: outcomeClaimEventId(claimId, resolution),
							eventKind: resolution,
						},
						transactionOpen: true,
						...args,
					},
				},
			});
			if (result.kind !== 'executed-outcome-claim')
				throw new Error('reason' in result ? result.reason : result.kind);
		};
		await applyClaim(record, 'adopt', {
			readBack: async () => observed,
			recordCatalogueIdentity: true,
		});
		await applyClaim(step, 'absent', {
			destructiveDecision: async () =>
				decideDestructiveDecision(
					{ kind: 'removal', address },
					{
						declaration: 'requires-removal',
						ownership: 'managed-by-me',
						catalogueIdentity: 'matches-recorded',
						operatorAcceptance: 'destructive-plan-accepted',
						containment: 'all-contained-or-managed',
						ledgerLineage: 'matches-database',
					},
				),
			verifyAfterStatements: async () => {
				const {
					rows: [row],
				} = await client.query(
					`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = $1::pg_catalog.oid
					  AND attnum = $2 AND attisdropped) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
					  WHERE attrelid = $1::pg_catalog.oid AND attname = $3 AND attnum > 0 AND NOT attisdropped) AS absent`,
					[current.oid, current.position, drop.column],
				);
				return row?.absent === true
					? undefined
					: {
							kind: 'outcome-protocol-refused',
							reason: 'the admitted slot or column name survived the drop',
						};
			},
		});
		await commitPgOutcome(client);
	} catch (error) {
		if (!(error instanceof PgCommitAcknowledgementAmbiguousError))
			await rollbackPgOutcomeGroup(client);
		throw error;
	}
}
