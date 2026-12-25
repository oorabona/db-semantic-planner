/**
 * Converge's index planning: which live indexes it records at their own ledger
 * address (index adoption) and which removals it admits.
 *
 * - A declared, unowned, valid index on a managed table with no ledger event of
 *   its own is recorded when its definition proof matches the model's entry.
 * - A removal the comparison emits is admitted when, in this order: its table is
 *   managed; it is neither a partitioned index nor attached to one; it is not the
 *   replica identity; no constraint depends on it; it is managed under its live
 *   OID, or it is named in its table's recorded adoption declaration and proves
 *   equal to that entry (then it is recorded first); its name is not declared;
 *   and every declaration that is a structural twin of it has a live index of its
 *   own name matching that declaration.
 */
import { isDeepStrictEqual } from 'node:util';
import {
	canonicalJson,
	canonicalJsonDigest,
	escapeDiagnosticText,
	projectLedgerChain,
} from '@dbsp/core/internal';
import type {
	IndexIR,
	LedgerAddress,
	LedgerHome,
	LedgerPayload,
	ModelIR,
	NormalizedManagedStep,
} from '@dbsp/types';
import { canonicalResourceParent } from '@dbsp/types';
import { ledgerAddressParentJson } from '@dbsp/types/internal';
import {
	observePgIndex,
	type PgIndexDefinitionProjection,
	type PgIndexDefinitionProof,
	pgIndexDefinitionText,
	provePgIndexDefinition,
} from '../ddl/index-definition-proof.js';
import { canonicalDesiredModelOf, pgsqlSurfaceKey } from '../ddl/live-diff.js';
import { generatedPostconditionForChange } from '../ddl/managed-step-manifest.js';
import {
	indexComparisonKey,
	type SchemaChange,
	type SchemaDiff,
} from '../ddl/schema-diff.js';
import { recordedIndexSpellings } from '../physical-model/index.js';
import { readPgCatalogueIdentity } from './catalogue-identity.js';
import {
	pgLedgerAddressChainRead,
	pgLedgerEventTable,
	readPgLedgerAddressChain,
} from './chain-reader.js';
import type { TransitionJournalQueryable } from './journal.js';
import { type PgRead, pgReadText } from './pg-read.js';
import { pgPhaseReads } from './phase-reads.js';

type Queryable = TransitionJournalQueryable;

export type ConvergeIndexRefusal = (
	kind: 'unsupported-change' | 'unmanaged-object',
	changes: readonly SchemaChange[],
	detail: string,
) => Error;

export interface PlannedIndexAdoption {
	readonly table: string;
	readonly index: IndexIR;
	readonly address: LedgerAddress;
}

/** A declaration that must keep its own matching live index for a removal. */
interface TwinDeclaration {
	readonly name: string;
	readonly expected: IndexIR;
}

export interface PlannedIndexRemoval {
	readonly change: SchemaChange;
	readonly table: string;
	readonly name: string;
	/** Set when the removal is admitted through a recorded adoption entry. */
	readonly adoption?: PlannedIndexAdoption;
	readonly twins: readonly TwinDeclaration[];
	/**
	 * The target's definition read at planning. D5.4 requires it unchanged under
	 * the locks: the declarations are fixed for the call, so an unchanged target
	 * keeps the planned twin set, and a changed one refuses instead of
	 * recomputing it.
	 */
	readonly definition: string;
}

/** A declared index whose managed record names an OID that is no longer live. */
export interface StaleIndexCandidate {
	readonly table: string;
	readonly name: string;
	readonly recordedOid: string;
}

/** A re-record of a declared index whose recorded identity went stale. */
export interface PlannedIndexReRecord extends PlannedIndexAdoption {
	readonly declaration: LedgerPayload;
	readonly recordedOid: string;
	/** The chain's last observed payload, compared again under the locks. */
	readonly recordedObservation: LedgerPayload | undefined;
}

export interface ConvergeIndexListEntry {
	readonly table: string;
	readonly index: string;
}

export interface ConvergeUnprovedIndex extends ConvergeIndexListEntry {
	readonly reason: string;
}

export interface ConvergeIndexPlan {
	/** Drop-case adoptions chosen by the removal planning. */
	readonly adoptions: readonly PlannedIndexAdoption[];
	readonly removals: ReadonlyMap<SchemaChange, PlannedIndexRemoval>;
}

const REASON = {
	released: 'its ledger record was released',
	invalid: 'it is not valid (indisvalid, indisready or indislive is false)',
	notNamed:
		'it is not named in the declaration recorded when the table was adopted',
	unnamed:
		'the declaration recorded when the table was adopted holds an unnamed index entry, so it cannot prove which live index it adopted',
	noLongerApplies: 'its recorded definition no longer applies to the table',
	absent: 'no live index has its name any more',
	differs:
		'its definition differs from the one recorded when the table was adopted',
	stale:
		'its recorded identity is stale (the index was reindexed); declare the index again, converge, then remove the declaration',
} as const;

/** Why a stale declared index is not re-recorded. */
const UNPROVED = {
	differsFromDeclaration: 'its definition differs from its declaration',
	noLongerBuilds: 'its definition no longer builds on the table',
	invalid: REASON.invalid,
	differsFromRecord: 'its definition differs from the one recorded',
	incomplete: 'its recorded projection is incomplete',
} as const;

/** Orders index work and lists by table, then index name, by code unit. */
export function compareIndexEntries(
	left: { readonly table: string; readonly name: string },
	right: { readonly table: string; readonly name: string },
): number {
	if (left.table !== right.table) return left.table < right.table ? -1 : 1;
	if (left.name === right.name) return 0;
	return left.name < right.name ? -1 : 1;
}

/**
 * Index addresses of the given tables whose ledger terminal records an OID
 * other than the live index of that name on that table. One statement; an
 * absent live index or a terminal without an OID is never stale.
 */
export async function readStaleIndexCandidates(
	executor: Queryable,
	database: string,
	schema: string,
	tables: readonly string[],
): Promise<readonly StaleIndexCandidate[]> {
	if (tables.length === 0) return [];
	const events = pgLedgerEventTable(home(schema));
	const rows = (
		await executor.query(
			`SELECT event.address_parent ->> 'name' AS table_name, event.address_name AS index_name, event.catalogue_identity -> 'value' ->> 'oid' AS recorded_oid FROM ${events} event JOIN pg_catalog.pg_namespace namespace ON namespace.nspname = event.address_schema JOIN pg_catalog.pg_class relation ON relation.relnamespace = namespace.oid AND relation.relname = event.address_parent ->> 'name' AND relation.relkind IN ('r', 'p') JOIN pg_catalog.pg_index index_meta ON index_meta.indrelid = relation.oid JOIN pg_catalog.pg_class live ON live.oid = index_meta.indexrelid AND live.relname = event.address_name WHERE event.address_engine = 'postgresql' AND event.address_database = $1 AND event.address_schema = $2 AND event.address_kind = 'index' AND event.address_parent = ANY($3::jsonb[]) AND event.catalogue_identity -> 'value' ->> 'oid' IS NOT NULL AND event.catalogue_identity -> 'value' ->> 'oid' <> live.oid::text AND NOT EXISTS (SELECT 1 FROM ${events} successor WHERE successor.address_engine = event.address_engine AND successor.address_database = event.address_database AND successor.address_schema = event.address_schema AND successor.address_parent = event.address_parent AND successor.address_kind = event.address_kind AND successor.address_name = event.address_name AND successor.predecessor = event.event_id)`,
			[
				database,
				schema,
				tables.map((table) =>
					ledgerAddressParentJson(
						pgIndexAddress(database, schema, table, 'parent-of'),
					),
				),
			],
		)
	).rows;
	return rows
		.map((row) => ({
			table: String(row.table_name),
			name: String(row.index_name),
			recordedOid: String(row.recorded_oid),
		}))
		.sort(compareIndexEntries);
}

/** The keys both record formats hold, `constraintOwned` aside. */
const COMMON_RECORDED_FIELDS = [
	'live',
	'ready',
	'valid',
	'method',
	'unique',
	'primary',
	'exclusion',
	'immediate',
	'opclasses',
	'predicate',
	'keyColumns',
	'keyOptions',
	'reloptions',
	'includeColumns',
	'keyDefinitions',
	'nullsNotDistinct',
] as const;
const RICH_ONLY_FIELDS = [
	'collationOids',
	'opclassOids',
	'opclassOptions',
] as const;

/**
 * Compare a recorded index observation with a live projection on the fields
 * the record holds. A thin record (written by the generated postcondition
 * reader) holds no rich-only field and its `constraintOwned` counts any
 * constraint kind, so it is not compared; a rich record holds all three.
 * Address coordinates and `replicaIdentity` are never compared.
 */
export function compareRecordedIndexProjection(
	recorded: LedgerPayload | undefined,
	live: PgIndexDefinitionProjection,
): 'agrees' | 'disagrees' | 'incomplete' {
	const value = recorded?.value as
		| { readonly projection?: unknown }
		| undefined;
	const projection = value?.projection;
	if (
		projection === null ||
		typeof projection !== 'object' ||
		Array.isArray(projection)
	)
		return 'incomplete';
	const fields = projection as Record<string, unknown>;
	const rich = RICH_ONLY_FIELDS.filter((field) => field in fields).length;
	const compared: readonly (keyof PgIndexDefinitionProjection)[] =
		rich === 0
			? COMMON_RECORDED_FIELDS
			: [...COMMON_RECORDED_FIELDS, 'constraintOwned', ...RICH_ONLY_FIELDS];
	const required =
		rich === 0 ? [...compared, 'constraintOwned' as const] : compared;
	if (!required.every((field) => field in fields)) return 'incomplete';
	const canonical = (field: string, item: unknown) =>
		canonicalJson(
			(field === 'reloptions' && Array.isArray(item)
				? [...item].map(String).sort()
				: item) as never,
		);
	return compared.every(
		(field) =>
			canonical(field, fields[field]) === canonical(field, live[field]),
	)
		? 'agrees'
		: 'disagrees';
}

/** The v3 declaration a re-record writes: converge's create_index postcondition. */
function reRecordDeclaration(
	schema: string,
	table: string,
	index: IndexIR,
): LedgerPayload {
	const declaration = generatedPostconditionForChange({
		change: {
			kind: 'create_index',
			table,
			destructive: false,
			details: `Re-record index ${index.name}`,
			meta: { index },
		},
		schema,
	});
	if (declaration === undefined)
		throw new Error(`no generated postcondition for index ${index.name}`);
	return declaration;
}

function tableAddress(
	database: string,
	schema: string,
	table: string,
): LedgerAddress {
	return {
		scope: 'schema',
		engine: 'postgresql',
		database,
		schema,
		kind: 'table',
		name: table,
	};
}

export function pgIndexAddress(
	database: string,
	schema: string,
	table: string,
	name: string,
): LedgerAddress {
	return {
		scope: 'schema',
		engine: 'postgresql',
		database,
		schema,
		kind: 'index',
		name,
		parent: canonicalResourceParent(tableAddress(database, schema, table)),
	} as LedgerAddress;
}

function home(schema: string): LedgerHome {
	return { scope: 'schema', schema };
}

function indexOf(change: SchemaChange): IndexIR {
	const index = change.meta?.index;
	if (!index || typeof index !== 'object' || Array.isArray(index))
		throw new Error(`converge drop_index on ${change.table} carries no index`);
	return index as IndexIR;
}

/** Managed under its live OID: a projected `managed` chain whose recorded identity is live. */
async function managedUnderLiveIdentity(
	executor: Queryable,
	schema: string,
	address: LedgerAddress,
): Promise<boolean> {
	const live = await readPgCatalogueIdentity(executor, address);
	if (!live?.catalogueIdentity) return false;
	const chain = await readPgLedgerAddressChain(executor, home(schema), address);
	const projection = projectLedgerChain(chain);
	return (
		projection.kind === 'projected-ledger-chain' &&
		projection.stableState === 'managed' &&
		isDeepStrictEqual(
			chain.terminalMember?.catalogueIdentity,
			live.catalogueIdentity,
		)
	);
}

interface LiveIndexFacts {
	readonly oid: string;
	readonly usable: boolean;
	readonly partitioned: boolean;
	readonly attachedTo?: string;
	readonly replicaIdentity: boolean;
	readonly dependents: readonly string[];
}

function liveIndexFactsRead(schema: string, table: string): PgRead {
	return {
		statement: (parameter) =>
			`SELECT index_relation.relname AS name, index_relation.oid::text AS oid, (index_meta.indisvalid AND index_meta.indisready AND index_meta.indislive) AS usable, index_relation.relkind = 'I' AS partitioned, (SELECT parent.relname FROM pg_catalog.pg_inherits inheritance JOIN pg_catalog.pg_class parent ON parent.oid = inheritance.inhparent WHERE inheritance.inhrelid = index_relation.oid LIMIT 1) AS attached_to, index_meta.indisreplident AS replica_identity, ARRAY(SELECT pg_catalog.format('constraint %s on %s', dependent.conname, dependent_table.relname) FROM pg_catalog.pg_constraint dependent JOIN pg_catalog.pg_class dependent_table ON dependent_table.oid = dependent.conrelid WHERE dependent.conindid = index_relation.oid ORDER BY dependent.conname) AS dependents FROM pg_catalog.pg_index index_meta JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_meta.indexrelid JOIN pg_catalog.pg_class relation ON relation.oid = index_meta.indrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = ${parameter(1)} AND relation.relname = ${parameter(2)}`,
		types: ['name', 'name'],
		values: [schema, table],
	};
}

async function liveIndexFacts(
	executor: Queryable,
	schema: string,
	table: string,
): Promise<ReadonlyMap<string, LiveIndexFacts>> {
	const read = liveIndexFactsRead(schema, table);
	const { rows } = await executor.query(pgReadText(read), read.values);
	return new Map(
		rows.map((row) => [
			String(row.name),
			{
				oid: String(row.oid),
				usable: row.usable === true,
				partitioned: row.partitioned === true,
				...(typeof row.attached_to === 'string'
					? { attachedTo: row.attached_to }
					: {}),
				replicaIdentity: row.replica_identity === true,
				dependents: Array.isArray(row.dependents)
					? row.dependents.map((item) => String(item))
					: [],
			},
		]),
	);
}

/** The declaration the terminal `adopt` of a table chain resolved, when any. */
export async function recordedAdoptionIndexes(
	executor: Queryable,
	schema: string,
	table: LedgerAddress,
): Promise<readonly (readonly IndexIR[])[] | undefined> {
	const chain = await readPgLedgerAddressChain(executor, home(schema), table);
	const terminal = chain.terminalMember;
	if (terminal?.eventKind !== 'adopt' || terminal.predecessor === undefined)
		return undefined;
	const intent = chain.events.find(
		(event) =>
			event.eventId === terminal.predecessor &&
			event.eventKind === 'adopt-intent',
	);
	const value = intent?.declared?.value as
		| {
				readonly kind?: unknown;
				readonly shape?: {
					readonly name?: unknown;
					readonly indexes?: unknown;
				};
		  }
		| undefined;
	if (
		value?.kind !== 'table' ||
		typeof value.shape?.name !== 'string' ||
		!Array.isArray(value.shape.indexes)
	)
		return undefined;
	const live = await readPgCatalogueIdentity(executor, table);
	if (
		live?.catalogueIdentity === undefined ||
		!isDeepStrictEqual(terminal.catalogueIdentity, live.catalogueIdentity)
	)
		return undefined;
	const logicalTable = value.shape.name;
	return (value.shape.indexes as readonly IndexIR[]).map((index) =>
		recordedIndexSpellings(logicalTable, table.name, index),
	);
}

function proofReason(proof: PgIndexDefinitionProof): string | undefined {
	switch (proof.kind) {
		case 'match':
			return undefined;
		case 'invalid':
			return REASON.invalid;
		case 'no-longer-applies':
			return REASON.noLongerApplies;
		case 'absent':
			return REASON.absent;
		case 'differs':
			return REASON.differs;
	}
}

function ownedKey(table: string, name: string): string {
	return pgsqlSurfaceKey(table, name);
}

/** Escape a name for a refusal detail; `changes[].index` keeps it raw. */
const text = (value: string) => escapeDiagnosticText(value);

export async function planConvergeIndexWork(input: {
	readonly client: Queryable;
	readonly database: string;
	readonly schema: string;
	/** The physical model; every declared index carries its physical name. */
	readonly model: ModelIR;
	readonly diff: SchemaDiff;
	readonly ownedIndexKeys: ReadonlySet<string>;
	/** Tables an adoption step of this call adopts. */
	readonly adoptedTables: ReadonlySet<string>;
	/** `removalKey`s of the stale candidates this call read. */
	readonly staleIndexes: ReadonlySet<string>;
	readonly refuse: ConvergeIndexRefusal;
}): Promise<ConvergeIndexPlan> {
	const { client, database, schema, model } = input;
	const managedTables = new Map<string, boolean>();
	const isManagedTable = async (table: string) => {
		const known = managedTables.get(table);
		if (known !== undefined) return known;
		const managed =
			input.adoptedTables.has(table) ||
			(await managedUnderLiveIdentity(
				client,
				schema,
				tableAddress(database, schema, table),
			));
		managedTables.set(table, managed);
		return managed;
	};
	const factsByTable = new Map<string, ReadonlyMap<string, LiveIndexFacts>>();
	const factsOf = async (table: string) => {
		const known = factsByTable.get(table);
		if (known !== undefined) return known;
		const facts = await liveIndexFacts(client, schema, table);
		factsByTable.set(table, facts);
		return facts;
	};

	// Removals, in plan order, fail-fast.
	const removals = new Map<SchemaChange, PlannedIndexRemoval>();
	const dropAdoptions: PlannedIndexAdoption[] = [];
	const canonical = canonicalDesiredModelOf(input.diff);
	for (const change of input.diff.changes) {
		if (change.kind !== 'drop_index') continue;
		const live = indexOf(change);
		const name = live.name;
		const table = change.table;
		if (typeof name !== 'string' || name.length === 0)
			throw input.refuse(
				'unsupported-change',
				[change],
				`converge refuses drop_index on ${text(table)}: the live index has no name`,
			);
		const prefix = `converge refuses drop_index ${text(name)} on ${text(table)}`;
		// D1.4: parent table managed under its live OID.
		if (!(await isManagedTable(table)) || input.adoptedTables.has(table))
			throw input.refuse(
				'unmanaged-object',
				[change],
				`${prefix}: dbsp does not manage table ${text(table)}`,
			);
		const facts = (await factsOf(table)).get(name);
		if (!facts)
			throw input.refuse(
				'unmanaged-object',
				[change],
				`${prefix}: dbsp does not manage it`,
			);
		// D1.2: partitioned or attached to a partitioned index.
		if (facts.partitioned)
			throw input.refuse(
				'unsupported-change',
				[change],
				`${prefix}: it is a partitioned index`,
			);
		if (facts.attachedTo !== undefined)
			throw input.refuse(
				'unsupported-change',
				[change],
				`${prefix}: it is attached to partitioned index ${text(facts.attachedTo)}`,
			);
		// D1.5: replica identity.
		if (facts.replicaIdentity)
			throw input.refuse(
				'unsupported-change',
				[change],
				`${prefix}: it is the table's replica identity`,
			);
		// D3: constraint dependents, by OID.
		if (facts.dependents.length > 0)
			throw input.refuse(
				'unsupported-change',
				[change],
				`converge refuses drop_index ${text(name)}: ${facts.dependents.map(text).join(', ')} depends on it`,
			);
		// D1.3 with D2b: managed, or recorded through its table's adoption entry.
		const address = pgIndexAddress(database, schema, table, name);
		let adoption: PlannedIndexAdoption | undefined;
		if (!(await managedUnderLiveIdentity(client, schema, address))) {
			const chain = await readPgLedgerAddressChain(
				client,
				home(schema),
				address,
			);
			const unmanaged = (reason?: string) =>
				input.refuse(
					'unmanaged-object',
					[change],
					`${prefix}: dbsp does not manage it${reason === undefined ? '' : `: ${reason}`}`,
				);
			if (chain.terminalMember?.eventKind === 'released')
				throw unmanaged(REASON.released);
			if (chain.events.length !== 0) {
				const projected = projectLedgerChain(chain);
				throw unmanaged(
					input.staleIndexes.has(removalKey(table, name)) &&
						projected.kind === 'projected-ledger-chain' &&
						projected.stableState === 'managed'
						? REASON.stale
						: undefined,
				);
			}
			const recorded = await recordedAdoptionIndexes(
				client,
				schema,
				tableAddress(database, schema, table),
			);
			if (recorded === undefined) throw unmanaged();
			if (!facts.usable) throw unmanaged(REASON.invalid);
			const live = await factsOf(table);
			const candidates = recorded.flatMap((spellings) => {
				const present = spellings.filter(
					(candidate) =>
						candidate.name !== undefined && live.has(candidate.name),
				);
				if (present.some((candidate) => candidate.name !== name)) return [];
				return present;
			});
			const entries = new Map(
				candidates.map((candidate) => [canonicalJson(candidate), candidate]),
			);
			const entry =
				entries.size === 1 ? entries.values().next().value : undefined;
			if (!entry)
				throw unmanaged(
					recorded.some((spellings) => spellings.length === 0)
						? REASON.unnamed
						: REASON.notNamed,
				);
			const proof = await provePgIndexDefinition(client, {
				schema,
				table,
				name,
				expected: entry,
			});
			const reason = proofReason(proof);
			if (reason !== undefined) throw unmanaged(reason);
			adoption = { table, index: entry, address };
			dropAdoptions.push(adoption);
		}
		// D1.1: the target is not declared, and its structural twins keep their own index.
		const declaredTable = model.tables.get(table);
		const declared = (declaredTable?.indexes ?? []).filter(
			(index) =>
				typeof index.name === 'string' &&
				!input.ownedIndexKeys.has(ownedKey(table, index.name)),
		);
		if ((declaredTable?.indexes ?? []).some((index) => index.name === name))
			throw input.refuse(
				'unsupported-change',
				[change],
				`${prefix}: the model declares ${text(name)}`,
			);
		const canonicalTable = canonical?.tables.get(table) ?? declaredTable;
		const targetKey = indexComparisonKey(live);
		const twins = declared
			.filter((index) => {
				const canonicalIndex =
					canonicalTable?.indexes.find((item) => item.name === index.name) ??
					index;
				return indexComparisonKey(canonicalIndex) === targetKey;
			})
			.map((index) => ({ name: index.name as string, expected: index }));
		const twinFailure = await firstTwinFailure(client, schema, table, twins);
		if (twinFailure !== undefined)
			throw input.refuse(
				'unsupported-change',
				[change],
				`${prefix}: declared index ${text(twinFailure.name)} has no live index of its own name matching its definition (${twinFailure.reason}); converge drops no index on ${text(table)} until each declaration has its own matching index`,
			);
		const observed = await observePgIndex(client, { schema, table, name });
		if (observed === undefined)
			throw input.refuse(
				'unmanaged-object',
				[change],
				`${prefix}: dbsp does not manage it: ${REASON.absent}`,
			);
		removals.set(change, {
			change,
			table,
			name,
			...(adoption === undefined ? {} : { adoption }),
			twins,
			definition: pgIndexDefinitionText(observed.projection),
		});
	}

	return { adoptions: dropAdoptions, removals };
}

/**
 * The definition fields the schema comparison cannot see. A declared index
 * whose proof differs in these fields only would otherwise stay unrecorded and
 * unreported.
 */
const HIDDEN_DEFINITION_FIELDS = [
	['collationOids', 'a key collation'],
	['opclassOids', 'an operator class'],
	['opclassOptions', 'operator-class parameters'],
] as const;

function hiddenDefinitionDifference(
	proof: PgIndexDefinitionProof,
): string | undefined {
	if (proof.kind !== 'differs' || proof.differingFields.length === 0)
		return undefined;
	const hidden = new Map<string, string>(HIDDEN_DEFINITION_FIELDS);
	if (!proof.differingFields.every((field) => hidden.has(field)))
		return undefined;
	return HIDDEN_DEFINITION_FIELDS.filter(([field]) =>
		proof.differingFields.includes(field),
	)
		.map(([, label]) => label)
		.join(', ');
}

/** What the declared walk plans and reports. */
export interface DeclaredIndexWork {
	/** Backfill and drop-case adoptions, sorted. */
	readonly adoptions: readonly PlannedIndexAdoption[];
	/** Apply: re-records of stale declared indexes, sorted. */
	readonly reRecords: readonly PlannedIndexReRecord[];
	/** Check: stale declared indexes it would re-record, sorted. */
	readonly stale: readonly ConvergeIndexListEntry[];
	/** Apply: stale declared indexes it does not re-record, sorted. */
	readonly unproved: readonly ConvergeUnprovedIndex[];
}

/**
 * D2a: declared, unowned, valid indexes on managed tables with no ledger event
 * of their own whose definition proof matches the model. Runs after the
 * existing table guards, so an absent or unmanaged table refuses first. The
 * first such index whose proof differs only in fields the comparison cannot
 * see refuses the call.
 *
 * The same walk plans the re-record of a declared index whose managed record
 * names a stale OID, on a table managed under its live identity and not adopted
 * by this call. Check lists it on its stale OID alone. Apply proves it against
 * its declaration, then against its recorded projection, then builds its
 * declaration; an index that fails one of these is listed with the reason, and
 * one that differs from its declaration only in a hidden field refuses.
 */
export async function planDeclaredIndexAdoptions(input: {
	readonly client: Queryable;
	readonly database: string;
	readonly schema: string;
	readonly model: ModelIR;
	readonly ownedIndexKeys: ReadonlySet<string>;
	readonly adoptedTables: ReadonlySet<string>;
	readonly createdTables: ReadonlySet<string>;
	/** Adoptions the removal planning already chose; returned merged and sorted. */
	readonly dropAdoptions: readonly PlannedIndexAdoption[];
	/** The stale candidates this call read, by `removalKey`. */
	readonly staleIndexes: ReadonlyMap<string, StaleIndexCandidate>;
	readonly check: boolean;
	readonly refuse: ConvergeIndexRefusal;
}): Promise<DeclaredIndexWork> {
	const { client, database, schema, model } = input;
	const declaredAdoptions: PlannedIndexAdoption[] = [];
	const reRecords: PlannedIndexReRecord[] = [];
	const stale: ConvergeIndexListEntry[] = [];
	const unproved: ConvergeUnprovedIndex[] = [];
	const hiddenRefusal = (name: string, table: string, hidden: string) =>
		input.refuse(
			'unsupported-change',
			[],
			`converge refuses index ${text(name)} on ${text(table)}: its live definition differs from its declaration in ${hidden}; recreate it as declared`,
		);
	const considered = [...model.tables.values()].flatMap((table) => {
		if (input.createdTables.has(table.name)) return [];
		const candidates = table.indexes.filter(
			(index) =>
				typeof index.name === 'string' &&
				index.name.length > 0 &&
				!input.ownedIndexKeys.has(ownedKey(table.name, index.name)),
		);
		return candidates.length === 0 ? [] : [{ table, candidates }];
	});
	const together = pgPhaseReads(client, input.check);
	if (together !== undefined) {
		await together.askOwnership(
			considered
				.filter(({ table }) => !input.adoptedTables.has(table.name))
				.map(({ table }) => tableAddress(database, schema, table.name)),
			() => home(schema),
		);
		await together.ask(
			considered.map(({ table }) => liveIndexFactsRead(schema, table.name)),
		);
		await together.ask(
			considered.flatMap(({ table, candidates }) => {
				const live = new Set(
					together
						.rowsOf(liveIndexFactsRead(schema, table.name))
						.map((row) => row.name),
				);
				return candidates
					.filter(({ name }) => live.has(name))
					.map((index) =>
						pgLedgerAddressChainRead(
							home(schema),
							pgIndexAddress(
								database,
								schema,
								table.name,
								index.name as string,
							),
						),
					);
			}),
		);
	}
	const reads = together ?? client;
	for (const { table, candidates } of considered) {
		const adoptedHere = input.adoptedTables.has(table.name);
		const managed =
			adoptedHere ||
			(await managedUnderLiveIdentity(
				reads,
				schema,
				tableAddress(database, schema, table.name),
			));
		if (!managed) continue;
		const facts = await liveIndexFacts(reads, schema, table.name);
		for (const index of candidates) {
			const name = index.name as string;
			const address = pgIndexAddress(database, schema, table.name, name);
			const candidate = adoptedHere
				? undefined
				: input.staleIndexes.get(removalKey(table.name, name));
			if (candidate !== undefined) {
				const chain = await readPgLedgerAddressChain(
					reads,
					home(schema),
					address,
				);
				const projected = projectLedgerChain(chain);
				if (
					projected.kind === 'projected-ledger-chain' &&
					projected.stableState === 'managed'
				) {
					const entry = { table: table.name, index: name };
					if (input.check) {
						stale.push(entry);
						continue;
					}
					const unprove = (reason: string) =>
						unproved.push({ ...entry, reason });
					const proof = await provePgIndexDefinition(client, {
						schema,
						table: table.name,
						name,
						expected: index,
					});
					if (proof.kind === 'absent') continue;
					const hidden = hiddenDefinitionDifference(proof);
					if (hidden !== undefined)
						throw hiddenRefusal(name, table.name, hidden);
					if (proof.kind === 'invalid') {
						unprove(UNPROVED.invalid);
						continue;
					}
					if (proof.kind === 'no-longer-applies') {
						unprove(UNPROVED.noLongerBuilds);
						continue;
					}
					if (proof.kind !== 'match') {
						unprove(UNPROVED.differsFromDeclaration);
						continue;
					}
					const recorded = compareRecordedIndexProjection(
						projected.observation,
						proof.projection,
					);
					if (recorded !== 'agrees') {
						unprove(
							recorded === 'incomplete'
								? UNPROVED.incomplete
								: UNPROVED.differsFromRecord,
						);
						continue;
					}
					let declaration: LedgerPayload;
					try {
						declaration = reRecordDeclaration(schema, table.name, index);
					} catch (error) {
						unprove(error instanceof Error ? error.message : String(error));
						continue;
					}
					reRecords.push({
						table: table.name,
						index,
						address,
						declaration,
						recordedOid: candidate.recordedOid,
						recordedObservation: projected.observation,
					});
					continue;
				}
			}
			const live = facts.get(name);
			if (!live?.usable) continue;
			const chain = await readPgLedgerAddressChain(
				reads,
				home(schema),
				address,
			);
			if (chain.events.length !== 0) continue;
			const proof = await provePgIndexDefinition(client, {
				schema,
				table: table.name,
				name,
				expected: index,
			});
			const hidden = hiddenDefinitionDifference(proof);
			if (hidden !== undefined) throw hiddenRefusal(name, table.name, hidden);
			if (proof.kind !== 'match') continue;
			declaredAdoptions.push({ table: table.name, index, address });
		}
	}
	const byAddress = (left: PlannedIndexAdoption, right: PlannedIndexAdoption) =>
		compareIndexEntries(
			{ table: left.table, name: left.address.name },
			{ table: right.table, name: right.address.name },
		);
	const byEntry = (
		left: ConvergeIndexListEntry,
		right: ConvergeIndexListEntry,
	) =>
		compareIndexEntries(
			{ table: left.table, name: left.index },
			{ table: right.table, name: right.index },
		);
	return {
		adoptions: [...declaredAdoptions, ...input.dropAdoptions].sort(byAddress),
		reRecords: reRecords.sort(byAddress),
		stale: stale.sort(byEntry),
		unproved: unproved.sort(byEntry),
	};
}

async function firstTwinFailure(
	executor: Queryable,
	schema: string,
	table: string,
	twins: readonly TwinDeclaration[],
): Promise<{ readonly name: string; readonly reason: string } | undefined> {
	for (const twin of twins) {
		const proof = await provePgIndexDefinition(executor, {
			schema,
			table,
			name: twin.name,
			expected: twin.expected,
		});
		if (proof.kind === 'match') continue;
		return {
			name: twin.name,
			reason:
				proof.kind === 'absent'
					? 'no live index has its name'
					: proof.kind === 'invalid'
						? 'its own index is not valid'
						: proof.kind === 'no-longer-applies'
							? 'its definition no longer builds on the table'
							: 'its own index has another definition',
		};
	}
	return undefined;
}

/** The canonical read-back an index adoption records with `adopt`. */
function observedIndexPayload(name: string, projection: object): LedgerPayload {
	const value = JSON.parse(
		canonicalJson({ kind: 'index', name, projection }),
	) as LedgerPayload['value'];
	return { value, digest: canonicalJsonDigest(value) };
}

/** Execution-time callbacks, run under the index operation's locks. */
export function convergeIndexOperations(input: {
	readonly schema: string;
	readonly removals: ReadonlyMap<string, PlannedIndexRemoval>;
	/** Re-records, by step key. */
	readonly reRecords?: ReadonlyMap<string, PlannedIndexReRecord>;
}) {
	const reRecords = input.reRecords ?? new Map<string, PlannedIndexReRecord>();
	/** The whole projection each re-record's proof observed, by step key. */
	const provedDefinitions = new Map<string, string>();
	return {
		reRecords,
		observeIndex: async (executor: Queryable, address: LedgerAddress) => {
			const parent = address.parent;
			if (parent?.kind !== 'table') return undefined;
			const observed = await observePgIndex(executor, {
				schema: input.schema,
				table: parent.name,
				name: address.name,
			});
			return observed === undefined
				? undefined
				: {
						oid: observed.oid,
						observed: observedIndexPayload(address.name, observed.projection),
					};
		},
		confirmReRecord: async (
			executor: Queryable,
			step: NormalizedManagedStep,
			proof: { readonly oid: string },
		): Promise<string | undefined> => {
			const address = step.address;
			const parent = address?.parent;
			if (!address || parent?.kind !== 'table')
				return 'the step carries no index address';
			const observed = await observePgIndex(executor, {
				schema: input.schema,
				table: parent.name,
				name: address.name,
			});
			return observed !== undefined &&
				observed.oid === proof.oid &&
				JSON.stringify(observed.projection) ===
					provedDefinitions.get(step.stepKey)
				? undefined
				: 'its identity changed after its proof';
		},
		proveAdoption: async (
			executor: Queryable,
			step: NormalizedManagedStep,
			parentRelationOid: string,
		) => {
			const lifecycle = step.lifecycle;
			const address = step.address;
			const parent = address?.parent;
			if (
				lifecycle?.kind !== 'index-adoption' ||
				!address ||
				parent?.kind !== 'table'
			)
				return {
					kind: 'refused' as const,
					reason: 'the step carries no index adoption material',
				};
			const proof = await provePgIndexDefinition(executor, {
				schema: input.schema,
				table: parent.name,
				name: address.name,
				expected: lifecycle.shape,
				relationOid: parentRelationOid,
			});
			const reRecord = reRecords.get(step.stepKey);
			if (reRecord !== undefined) {
				// (b) against the declaration, then (a) on the same observation.
				if (proof.kind !== 'match')
					return {
						kind: 'refused' as const,
						reason:
							proof.kind === 'invalid'
								? UNPROVED.invalid
								: proof.kind === 'no-longer-applies'
									? UNPROVED.noLongerBuilds
									: proof.kind === 'absent'
										? REASON.absent
										: UNPROVED.differsFromDeclaration,
					};
				const recorded = compareRecordedIndexProjection(
					reRecord.recordedObservation,
					proof.projection,
				);
				if (recorded !== 'agrees')
					return {
						kind: 'refused' as const,
						reason:
							recorded === 'incomplete'
								? UNPROVED.incomplete
								: UNPROVED.differsFromRecord,
					};
				provedDefinitions.set(step.stepKey, JSON.stringify(proof.projection));
			}
			if (proof.kind !== 'match')
				return {
					kind: 'refused' as const,
					reason: proofReason(proof) ?? REASON.differs,
				};
			return {
				kind: 'match' as const,
				oid: proof.oid,
				observed: observedIndexPayload(address.name, proof.projection),
			};
		},
		recheckRemoval: async (
			executor: Queryable,
			step: NormalizedManagedStep,
		): Promise<string | undefined> => {
			const address = step.address;
			const parent = address?.parent;
			if (!address || parent?.kind !== 'table')
				return 'the step carries no index address';
			const removal = input.removals.get(removalKey(parent.name, address.name));
			if (!removal) return 'the removal was not planned by this call';
			const facts = (
				await liveIndexFacts(executor, input.schema, parent.name)
			).get(address.name);
			if (!facts) return 'the index is absent';
			if (facts.replicaIdentity) return "it is the table's replica identity";
			if (facts.dependents.length > 0)
				return `${facts.dependents.map(text).join(', ')} depends on it`;
			// The declarations are fixed for this call. The target's definition is
			// required unchanged, so the planned twin set is the one to re-prove.
			const observed = await observePgIndex(executor, {
				schema: input.schema,
				table: parent.name,
				name: address.name,
			});
			if (
				observed === undefined ||
				pgIndexDefinitionText(observed.projection) !== removal.definition
			)
				return 'its definition changed after planning';
			const twin = await firstTwinFailure(
				executor,
				input.schema,
				parent.name,
				removal.twins,
			);
			return twin === undefined
				? undefined
				: `declared index ${text(twin.name)} has no live index of its own name matching its definition (${twin.reason})`;
		},
	};
}

export function removalKey(table: string, name: string): string {
	return `${table}\u0000${name}`;
}
