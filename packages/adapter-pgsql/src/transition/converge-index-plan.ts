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
import {
	observePgIndex,
	type PgIndexDefinitionProof,
	pgIndexDefinitionText,
	provePgIndexDefinition,
} from '../ddl/index-definition-proof.js';
import { canonicalDesiredModelOf, pgsqlSurfaceKey } from '../ddl/live-diff.js';
import {
	indexComparisonKey,
	type SchemaChange,
	type SchemaDiff,
} from '../ddl/schema-diff.js';
import { readPgCatalogueIdentity } from './catalogue-identity.js';
import { readPgLedgerAddressChain } from './chain-reader.js';
import type { TransitionJournalQueryable } from './journal.js';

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
} as const;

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

async function liveIndexFacts(
	executor: Queryable,
	schema: string,
	table: string,
): Promise<ReadonlyMap<string, LiveIndexFacts>> {
	const rows = (
		await executor.query(
			`SELECT index_relation.relname AS name, index_relation.oid::text AS oid, (index_meta.indisvalid AND index_meta.indisready AND index_meta.indislive) AS usable, index_relation.relkind = 'I' AS partitioned, (SELECT parent.relname FROM pg_catalog.pg_inherits inheritance JOIN pg_catalog.pg_class parent ON parent.oid = inheritance.inhparent WHERE inheritance.inhrelid = index_relation.oid LIMIT 1) AS attached_to, index_meta.indisreplident AS replica_identity, ARRAY(SELECT pg_catalog.format('constraint %s on %s', dependent.conname, dependent_table.relname) FROM pg_catalog.pg_constraint dependent JOIN pg_catalog.pg_class dependent_table ON dependent_table.oid = dependent.conrelid WHERE dependent.conindid = index_relation.oid ORDER BY dependent.conname) AS dependents FROM pg_catalog.pg_index index_meta JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_meta.indexrelid JOIN pg_catalog.pg_class relation ON relation.oid = index_meta.indrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = $2`,
			[schema, table],
		)
	).rows;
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
async function recordedAdoptionIndexes(
	executor: Queryable,
	schema: string,
	table: LedgerAddress,
): Promise<readonly IndexIR[] | undefined> {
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
				readonly shape?: { readonly indexes?: unknown };
		  }
		| undefined;
	if (value?.kind !== 'table' || !Array.isArray(value.shape?.indexes))
		return undefined;
	return value.shape.indexes as readonly IndexIR[];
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
			if (chain.events.length !== 0) throw unmanaged();
			const recorded = await recordedAdoptionIndexes(
				client,
				schema,
				tableAddress(database, schema, table),
			);
			if (recorded === undefined) throw unmanaged();
			if (!facts.usable) throw unmanaged(REASON.invalid);
			const entry = recorded.find((candidate) => candidate.name === name);
			if (!entry)
				throw unmanaged(
					recorded.some(
						(candidate) =>
							typeof candidate.name !== 'string' || candidate.name.length === 0,
					)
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

/**
 * D2a: declared, unowned, valid indexes on managed tables with no ledger event
 * of their own whose definition proof matches the model. Runs after the
 * existing table guards, so an absent or unmanaged table refuses first. The
 * first such index whose proof differs only in fields the comparison cannot
 * see refuses the call.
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
	readonly refuse: ConvergeIndexRefusal;
}): Promise<readonly PlannedIndexAdoption[]> {
	const { client, database, schema, model } = input;
	const declaredAdoptions: PlannedIndexAdoption[] = [];
	for (const table of model.tables.values()) {
		if (input.createdTables.has(table.name)) continue;
		const candidates = table.indexes.filter(
			(index) =>
				typeof index.name === 'string' &&
				index.name.length > 0 &&
				!input.ownedIndexKeys.has(ownedKey(table.name, index.name)),
		);
		if (candidates.length === 0) continue;
		const managed =
			input.adoptedTables.has(table.name) ||
			(await managedUnderLiveIdentity(
				client,
				schema,
				tableAddress(database, schema, table.name),
			));
		if (!managed) continue;
		const facts = await liveIndexFacts(client, schema, table.name);
		for (const index of candidates) {
			const name = index.name as string;
			const live = facts.get(name);
			if (!live?.usable) continue;
			const address = pgIndexAddress(database, schema, table.name, name);
			const chain = await readPgLedgerAddressChain(
				client,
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
			if (hidden !== undefined)
				throw input.refuse(
					'unsupported-change',
					[],
					`converge refuses index ${text(name)} on ${text(table.name)}: its live definition differs from its declaration in ${hidden}; recreate it as declared`,
				);
			if (proof.kind !== 'match') continue;
			declaredAdoptions.push({ table: table.name, index, address });
		}
	}
	return [...declaredAdoptions, ...input.dropAdoptions].sort((left, right) =>
		left.table === right.table
			? left.address.name < right.address.name
				? -1
				: 1
			: left.table < right.table
				? -1
				: 1,
	);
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
}) {
	return {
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
