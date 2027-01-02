/**
 * The schema-differ producer used by the no-argument apply command.
 *
 * This deliberately lives beside `apply`, rather than in the transition
 * planner: generated removals have a different replay contract.  The emitted
 * document is nevertheless persisted in the same journal and digest domain so
 * that it is inspectable before an operator makes a fresh live-state decision.
 */
import { randomUUID } from 'node:crypto';
import {
	assertDeclarableChangeKind,
	classifyGeneratedMutation,
	compareSchemata,
	createPgAdapter,
	createPgGeneratedManagedStep,
	createPgPhysicalModel,
	createPgTransitionLessor,
	createPgTransitionRunPersister,
	generatedPostconditionForChange,
	ReferencedKeyRemovalError,
	readPgCatalogueIdentity,
	readPgLedgerAddressChain,
	renderPgTableReaddressStatements,
	type SchemaChange,
	type SchemaDiff,
	withPgCreationDigests,
} from '@dbsp/adapter-pgsql';
import {
	addressForChange,
	collectReferencedKeyRemovalConflicts,
	comparePgDatabaseSchema,
	comparePgDeclaredAdoptionSchema,
	createPgDeclaredAdoptionStep,
	formatPgIndexRemovalPrecondition,
	generateMigrationSQL as generateMigrationSQLForPhysicalDiff,
	getPhase,
	managedSchemaDiff,
	modelForRecordedAdoption,
	needsDataMigration,
	pgDeclaredAdoptionDeclaration,
	pgRowSecurityOffDeclaration,
	readPgReplacementRowSecurityRefusal,
} from '@dbsp/adapter-pgsql/internal';
import type { InProcessProvenPlan } from '@dbsp/core/internal';
import {
	acquireTransitionLease,
	canonicalJsonDigest,
	projectLedgerChain,
	transitionPlanDigest,
	validateNormalizedManagedStepManifest,
} from '@dbsp/core/internal';
import type {
	CatalogueIdentity,
	ColumnIR,
	ForeignKeyIR,
	LedgerAddress,
	LedgerPayload,
	NormalizedManagedStep,
	PlanAssessment,
	TableIR,
	TableReaddressDeclaration,
	TransitionRunMetadata,
} from '@dbsp/types';
import type { Pool } from 'pg';
import { createDbConnection } from '../utils/db-utils.js';
import { loadSchema } from '../utils/schema-loader.js';
import { isUndeclaredIdentity } from '../verifier.js';
import type { PlanResult } from './plan.js';

export interface GeneratorPlanMaterial {
	readonly kind: 'schema-differ-generator';
	/** Digest-covered execution context captured with the reviewed generator run. */
	readonly planningSchema?: string;
	/** Omitted for preserve so historical plan bytes and digests remain unchanged. */
	readonly dbCasing?: 'snake_case' | 'camelCase';
	/** Diagnostic provenance only. Execution reads plan.steps, never this list. */
	readonly changes: readonly {
		readonly kind: string;
		readonly table: string;
		readonly column?: string;
		readonly classification: ReturnType<typeof classifyGeneratedMutation>;
		readonly details: string;
		/** Exact SQL attributed to this change for its token-gated claim. */
		readonly statements: readonly string[];
		/** Present only for the paired table re-addressing executor. */
		readonly readdress?: TableReaddressDeclaration;
		/** Present only for a reviewed declaration to adopt an existing table. */
		readonly adoption?: {
			readonly declaration: LedgerPayload;
			readonly shape: TableIR;
			/** Physical identity observed with the reviewed live shape. */
			readonly catalogueIdentity: CatalogueIdentity;
		};
		/** A digest-covered replacement is executed only when --replace names it. */
		readonly replacement?: {
			readonly retireStatements: readonly string[];
			readonly createStatements: readonly string[];
		};
	}[];
}

/** Extra persisted material is digest-covered; the regular applier never executes it. */
export type GeneratorDurablePlan = InProcessProvenPlan & {
	readonly generator: GeneratorPlanMaterial;
};

export type DecodedGeneratorPlanMaterial = Omit<
	GeneratorPlanMaterial,
	'dbCasing'
> & {
	readonly dbCasing: 'snake_case' | 'camelCase' | 'preserve';
};

/** Decode persisted generator-only context without rewriting historical material. */
export function decodeGeneratorPlanMaterial(
	material: unknown,
): DecodedGeneratorPlanMaterial {
	if (
		material === null ||
		typeof material !== 'object' ||
		Array.isArray(material) ||
		!('kind' in material) ||
		material.kind !== 'schema-differ-generator'
	)
		throw new Error('persisted generator material has an invalid kind');
	const dbCasing = 'dbCasing' in material ? material.dbCasing : undefined;
	if (
		dbCasing !== undefined &&
		dbCasing !== 'snake_case' &&
		dbCasing !== 'camelCase'
	)
		throw new Error('persisted generator material has an invalid dbCasing');
	return {
		...(material as GeneratorPlanMaterial),
		dbCasing: dbCasing ?? 'preserve',
	};
}

function replacementStatements(table: TableIR, schema: string) {
	const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
	const createDiff: SchemaDiff = {
		changes: [
			{
				kind: 'create_table',
				table: table.name,
				destructive: false,
				details: `Create table "${table.name}"`,
				meta: { table },
			},
		],
		hasDestructive: false,
		summary: {
			tables: { added: 1, dropped: 0 },
			columns: { added: 0, dropped: 0, altered: 0 },
			indexes: { added: 0, dropped: 0 },
			constraints: { added: 0, dropped: 0, altered: 0 },
		},
	};
	return {
		retireStatements: [`DROP TABLE ${quote(schema)}.${quote(table.name)}`],
		createStatements: generateMigrationSQLForPhysicalDiff(createDiff, {
			includeDestructive: true,
			schemaName: schema,
		}),
	};
}

/** The paired executor sends only SQL that the persisted root step carries. */
function readdressStatements(
	database: string,
	schema: string,
	declaration: TableReaddressDeclaration,
): readonly string[] {
	const endpoint = (
		value: TableReaddressDeclaration['from'],
	): LedgerAddress => ({
		scope: 'schema',
		engine: 'postgresql',
		database: value.database ?? database,
		schema: value.schema ?? schema,
		kind: value.kind ?? 'table',
		name: value.name,
	});
	return renderPgTableReaddressStatements(
		endpoint(declaration.from),
		endpoint(declaration.to),
	);
}

function lifecycleStep(input: {
	readonly stepKey: string;
	readonly order: number;
	readonly database: string;
	readonly schema: string;
	readonly table: string;
	readonly classification: ReturnType<typeof classifyGeneratedMutation>;
	readonly statements?: readonly string[];
	readonly selection?: NormalizedManagedStep['selection'];
	readonly lifecycle?: NormalizedManagedStep['lifecycle'];
	readonly expectedDeclaration?: LedgerPayload;
	readonly expectedCatalogueIdentity?: CatalogueIdentity;
	readonly requiresVacancy?: boolean;
	readonly claimKind?: NormalizedManagedStep['claimKind'];
}): NormalizedManagedStep {
	// Lifecycle-only table work has no SchemaChange, but it must pass the same
	// sole declarable boundary as ordinary diff-produced manifest steps.
	assertDeclarableChangeKind('create_table');
	const address = {
		scope: 'schema' as const,
		engine: 'postgresql',
		database: input.database,
		schema: input.schema,
		kind: 'table' as const,
		name: input.table,
	};
	return {
		stepKey: input.stepKey,
		order: input.order,
		segmentId: `generator-segment-${input.order}`,
		// Dependencies are assigned once the complete manifest exists.  A numeric
		// order is not itself a step key: replacement emits two differently named
		// steps at adjacent orders.
		dependencyOrder: [],
		address,
		claimKind:
			input.claimKind ??
			(input.classification === 'removal'
				? 'retire-intent'
				: input.classification === 'paired-readdress'
					? 'readdress-intent'
					: 'intent'),
		plannedClaimKeys: [`${input.stepKey}:root`],
		statementBundle: {
			statements: (input.statements ?? []).map((sql, ordinal) => ({
				ordinal,
				sql,
			})),
		},
		classification: input.classification,
		requiresVacancy: input.requiresVacancy ?? false,
		...(input.expectedDeclaration === undefined
			? {}
			: { expectedDeclaration: input.expectedDeclaration }),
		...(input.expectedCatalogueIdentity === undefined
			? {}
			: { expectedCatalogueIdentity: input.expectedCatalogueIdentity }),
		...(input.selection === undefined ? {} : { selection: input.selection }),
		...(input.lifecycle === undefined ? {} : { lifecycle: input.lifecycle }),
		replayPolicy:
			input.classification === 'removal' ? 'fresh-live-only' : 'recorded',
	};
}

/**
 * The differ is deliberately sequential: each emitted step follows the exact
 * previously emitted step, including both halves of a reviewed replacement.
 * Assign the graph from concrete keys only after every lifecycle expansion.
 */
export function linearizeGeneratedManagedStepDependencies(
	steps: readonly NormalizedManagedStep[],
): readonly NormalizedManagedStep[] {
	const linearized: NormalizedManagedStep[] = [];
	for (const step of steps) {
		const previous = linearized.at(-1);
		linearized.push({
			...step,
			dependencyOrder: previous === undefined ? [] : [previous.stepKey],
		});
	}
	return linearized;
}

/**
 * A durable manifest is an execution boundary, so lifecycle exclusivity is
 * checked again after deserialization instead of trusting its producer.
 */
export function persistedLifecycleDirectiveError(
	steps: readonly NormalizedManagedStep[],
): string | undefined {
	const directivesByTable = new Map<string, Set<string>>();
	for (const step of steps) {
		const directive = step.selection?.kind;
		if (
			directive !== 'adoption' &&
			directive !== 'replacement' &&
			directive !== 'readdress'
		)
			continue;
		const address = step.address ?? step.closure?.root;
		if (address?.kind !== 'table') continue;
		const key = [
			address.engine,
			address.database,
			address.schema ?? '',
			address.name,
		].join('\u0000');
		const directives = directivesByTable.get(key) ?? new Set<string>();
		directives.add(directive);
		directivesByTable.set(key, directives);
		if (directives.size > 1)
			return `persisted lifecycle for ${address.name} cannot set ${[...directives].sort().join(' and ')} together`;
	}
	return undefined;
}

/** A change a replacement would lose, named by the object it creates. */
function lostObject(change: SchemaDiff['changes'][number]): string {
	const meta = change.meta as
		| Readonly<Record<string, { readonly name?: unknown } | undefined>>
		| undefined;
	const name =
		meta?.index?.name ??
		meta?.fk?.name ??
		meta?.check?.name ??
		meta?.uniqueConstraint?.name ??
		meta?.policy?.name ??
		(change.column !== undefined
			? `on column ${change.column}`
			: change.kind === 'add_comment'
				? 'on table'
				: undefined);
	return typeof name === 'string' ? `${change.kind} ${name}` : change.kind;
}

function declaredLifecycleDirectiveError(table: TableIR): string | undefined {
	const directives = [
		table.adopt === true ? 'adopt' : undefined,
		table.replace === true ? 'replace' : undefined,
		table.readdress === undefined ? undefined : 'readdress',
	].filter((directive): directive is string => directive !== undefined);
	return directives.length > 1
		? `declared lifecycle for ${table.name} cannot set ${directives.join(' and ')} together`
		: undefined;
}

function assessment(): PlanAssessment {
	return {
		decision: 'applicable',
		assurance: 'established',
		lifecycle: 'planned',
		continuation: 'none',
		reasons: [],
	};
}

/** `SchemaChange.table` is overloaded for non-table resources; never use it alone. */
function changeTargetsDeclaredTable(
	change: SchemaDiff['changes'][number],
	table: string,
): boolean {
	if (change.table !== table) return false;
	return !new Set([
		'create_extension',
		'drop_extension',
		'extension_schema_mismatch',
		'create_enum',
		'drop_enum',
		'alter_enum_add_value',
		'create_sequence',
		'drop_sequence',
		'alter_sequence',
	]).has(change.kind);
}

/**
 * Managed steps run in phase order, except for a removed enum. When its own step
 * converts columns, it goes just before the column changes. Otherwise it goes
 * before the creations, which can take its name.
 */
function stepOrder(change: SchemaDiff['changes'][number]): number {
	if (change.meta?.lookupReplacement !== undefined)
		return getPhase('create_index') + 0.5;
	if (change.kind !== 'drop_enum') return getPhase(change.kind);
	const conversions = change.meta?.columnTransitions as
		| readonly unknown[]
		| undefined;
	return (
		getPhase(conversions?.length ? 'alter_column_type' : 'create_enum') - 0.5
	);
}

/**
 * A removed partition goes before its parent: PostgreSQL removes the partitions
 * of a table with it, and the step of the partition would then find nothing.
 */
function partitionDepth(change: SchemaDiff['changes'][number]): number {
	if (change.kind !== 'drop_table') return 0;
	const catalog = change.meta?.catalog as
		| { readonly ancestors: readonly unknown[] }
		| undefined;
	return catalog?.ancestors.length ?? 0;
}

function requiredAdoptionIdentity(
	identities: ReadonlyMap<string, CatalogueIdentity>,
	table: string,
): CatalogueIdentity {
	const identity = identities.get(table);
	if (!identity)
		throw new Error(`declared adoption for ${table} has no live identity`);
	return identity;
}

function asDurableGeneratorPlan(
	material: GeneratorPlanMaterial,
	steps: readonly NormalizedManagedStep[],
): GeneratorDurablePlan {
	const validation = validateNormalizedManagedStepManifest(steps);
	if (!validation.ok)
		throw new Error(
			`generator planning refuses invalid managed-step manifest: ${validation.detail}`,
		);
	return {
		observations: [],
		claims: [],
		assumptions: [],
		preconditions: [],
		segments: [],
		// Persist exactly the canonical manifest that the digest covers. The brand
		// itself is in-memory only; its normalized step payload is durable JSON.
		steps: validation.manifest.steps,
		postconditions: [],
		generator: material,
	} as unknown as GeneratorDurablePlan;
}

function indexRemovalPrecondition(
	step: NormalizedManagedStep,
): readonly string[] {
	const address = step.address;
	const observation = step.expectedCatalogueIdentity;
	if (
		step.classification !== 'removal' ||
		address?.kind !== 'index' ||
		address.schema === undefined ||
		observation?.format !== 2
	)
		return [];
	const { oid, tableOid, definition, tablespace } = observation.value;
	if (
		typeof oid !== 'string' ||
		typeof tableOid !== 'string' ||
		typeof definition !== 'string' ||
		typeof tablespace !== 'string'
	)
		return [];
	return [
		formatPgIndexRemovalPrecondition(address.schema, address.name, {
			oid,
			tableOid,
			definition,
			tablespace,
		}),
	];
}

function render(
	plan: { readonly steps: readonly NormalizedManagedStep[] },
	planDigest: string,
): string {
	const destructive = plan.steps.filter(
		(step) => step.classification !== 'non-destructive',
	);
	return [
		'-- dbsp schema-differ generator plan; apply by id executes this exact normalized manifest unless a removal requires fresh live planning.',
		...plan.steps.flatMap((step) => [
			`-- ${step.classification}: ${step.stepKey}`,
			...indexRemovalPrecondition(step),
			...step.statementBundle.statements.map((statement) =>
				statement.sql.endsWith(';') ? statement.sql : `${statement.sql};`,
			),
		]),
		...(destructive.length === 0
			? []
			: [
					`-- destructive acceptance required: --accept destructive-plan-accepted:${planDigest}`,
				]),
	].join('\n');
}

async function databaseId(pool: Pool): Promise<string> {
	const result = await pool.query('SELECT current_database() AS database_id');
	const value = result.rows[0]?.database_id;
	if (typeof value !== 'string' || value.length === 0)
		throw new Error(
			'schema-differ generator could not read current database identity',
		);
	return value;
}

/** A step that proves the whole column after it ran expects the identity that the plan keeps. */
function withKeptIdentity(
	change: SchemaChange,
	kept: readonly SchemaChange[],
): SchemaChange {
	const identity = kept.find(
		({ table, column }) => table === change.table && column === change.column,
	)?.meta?.previousIdentity;
	const column = change.meta?.column;
	if (identity === undefined || column === undefined) return change;
	return {
		...change,
		meta: { ...change.meta, column: { ...(column as ColumnIR), identity } },
	};
}

/**
 * Produce and (unless previewing) persist the differ's full mutation set.
 * Every change is classified before it can reach the rendered statement list.
 */
export async function runGeneratorPlan(input: {
	readonly db: string;
	readonly schemaFile: string;
	readonly schema?: string;
	readonly dryRun?: boolean;
	readonly routingPendingAdoption?: boolean;
}): Promise<PlanResult> {
	const loaded = await loadSchema(input.schemaFile);
	for (const sequence of loaded.model.sequences?.values() ?? []) {
		if (sequence.adopt === true)
			throw new Error(
				`generator planning refuses sequence adoption for ${sequence.name}: sequence adoption is available through migratePg / dbsp migrate`,
			);
	}
	const schema = input.schema ?? 'public';
	const dbCasing = loaded.dbCasing ?? 'preserve';
	const physical = createPgPhysicalModel({
		mode: 'logical',
		model: loaded.model,
		schema,
		...(loaded.dbCasing === undefined ? {} : { dbCasing: loaded.dbCasing }),
	});
	const physicalTable = (name: string) =>
		physical.inventory.get({ kind: 'table', schema, name });
	for (const table of loaded.model.tables.values()) {
		if (table.replace !== true) continue;
		// Conflicting lifecycle directives are refused for themselves, before what a replacement would lose.
		const lifecycleError = declaredLifecycleDirectiveError(table);
		if (lifecycleError) throw new Error(lifecycleError);
		const physicalName = physicalTable(table.name);
		if (physicalName !== table.name)
			throw new Error(
				`generator planning refuses replacement ${table.name}: dbCasing addresses physical table ${physicalName}; replacement requires preserve casing`,
			);
		// The replacement renders the declared table as written: every column must keep its name physically.
		const renamed = table.columns.find(
			(column) =>
				!physical.model.tables
					.get(table.name)
					?.columns.some(
						(physicalColumn) => physicalColumn.name === column.name,
					),
		);
		if (renamed !== undefined)
			throw new Error(
				`generator planning refuses replacement ${table.name}: dbCasing renames column ${renamed.name}; replacement requires preserve casing`,
			);
		// DROP TABLE without CASCADE fails on a foreign key from another table, live or created by this plan.
		const referencing = [...loaded.model.tables.values()].find(
			(other) =>
				other.name !== table.name &&
				other.foreignKeys.some((fk) => fk.references.table === table.name),
		);
		if (referencing !== undefined)
			throw new Error(
				`generator planning refuses replacement ${table.name}: table ${referencing.name} declares a foreign key to it, which DROP TABLE would break`,
			);
		// The replacement re-creates the table with CREATE TABLE alone. Anything else creating the declared table
		// would need is what the comparison emits beside that create_table: a replacement would lose it.
		const tables = new Map(
			[...physical.model.tables].filter(([name]) => name !== table.name),
		);
		const lost = compareSchemata(
			physical,
			createPgPhysicalModel({
				mode: 'physical',
				model: {
					...physical.model,
					tables,
					getTable: (name: string) => tables.get(name),
				},
				schema,
			}),
		).changes.filter(
			(change) =>
				changeTargetsDeclaredTable(change, table.name) &&
				change.kind !== 'create_table',
		);
		if (lost.length > 0)
			throw new Error(
				`generator planning refuses replacement ${table.name}: the replacement drops the table and re-creates it with CREATE TABLE alone, so it would lose ${lost.map(lostObject).join('; ')}; remove replace: true and let the plan change the table (to re-create it, drop the table first)`,
			);
	}
	const { pool } = await createDbConnection(input.db);
	try {
		// The execution of the plan checks this again: it can come much later.
		const secured = await readPgReplacementRowSecurityRefusal({
			executor: pool,
			tables: [...physical.model.tables.values()]
				.filter(
					(table) =>
						table.replace === true &&
						pgRowSecurityOffDeclaration(table) === undefined,
				)
				.map(({ name }) => ({ schema, name })),
		});
		if (secured !== undefined)
			throw new Error(
				`generator planning refuses replacement ${secured.address.name}: ${secured.detail}`,
			);
		const compared = await comparePgDatabaseSchema(
			createPgAdapter(pool),
			physical.model,
			{
				schema,
				physicalIndexModel: physical,
				respectIndexLedger: true,
				// `apply --schema` owns one schema. Extensions are database-scoped,
				// so an extension not declared by this schema must not become a
				// schema-plan removal merely because it is installed in the database.
				ignoreUnmanagedExtensions: true,
			},
		);
		// The adoption or the replacement of a table decides about its identities.
		const lifecycleTables = new Set(
			[...loaded.model.tables.values()].flatMap((table) =>
				table.adopt === true || table.replace === true
					? [physicalTable(table.name)]
					: [],
			),
		);
		const keptIdentities = compared.changes.filter(
			(change) =>
				isUndeclaredIdentity(change) && !lifecycleTables.has(change.table),
		);
		const warnings =
			keptIdentities.length === 0
				? {}
				: {
						warnings: [
							`The plan leaves alone what a schema file cannot declare: the identity of ${keptIdentities.map(({ table, column }) => `"${table}"."${column}"`).join(', ')}`,
						],
					};
		// An undeclared partition of a table that stays is reported, never changed.
		const diff = managedSchemaDiff({
			...compared,
			changes: compared.changes
				.filter(
					(change) =>
						change.kind !== 'undeclared_partition' &&
						!keptIdentities.includes(change),
				)
				.map((change) => withKeptIdentity(change, keptIdentities)),
		});
		const declaredLifecycleWork = [...loaded.model.tables.values()].some(
			(table) =>
				table.adopt === true ||
				table.replace === true ||
				table.readdress !== undefined,
		);
		const lifecycleError = [...loaded.model.tables.values()]
			.map(declaredLifecycleDirectiveError)
			.find((detail) => detail !== undefined);
		if (lifecycleError) throw new Error(lifecycleError);
		const readdressRefusal = diff.changes.find(
			(change) =>
				change.kind === 'readdress_table' &&
				(change.meta?.readdressAssessment === 'source-missing' ||
					change.meta?.readdressAssessment === 'target-occupied'),
		);
		if (readdressRefusal)
			throw new Error(
				`generator planning refuses ${readdressRefusal.details}; no re-address manifest was created`,
			);
		const readdresses = diff.changes.filter(
			(change) => change.kind === 'readdress_table',
		);
		const [firstReaddress] = readdresses;
		if (firstReaddress !== undefined) {
			const refuse = (change: SchemaChange, why: string): never => {
				throw new Error(
					`generator planning refuses ${change.details}: ${why}; no re-address manifest was created`,
				);
			};
			// A re-address runs alone: nothing else of the run waits on its move.
			const others = diff.changes.filter(
				(change) => change.kind !== 'readdress_table',
			);
			if (others.length > 0)
				refuse(
					firstReaddress,
					`a run that re-addresses a table holds nothing else (${others.map((change) => change.details).join('; ')}); apply the re-address alone, then remove the directive and run the other changes after`,
				);
			// One re-address per run: a refusal never follows a move already committed.
			const [, secondReaddress] = readdresses;
			if (secondReaddress !== undefined) {
				// A directive left over a completed move is validated, and its refusal could follow a commit.
				const done = readdresses.find(
					(change) => change.meta?.readdressAssessment === 'target-only',
				);
				if (done !== undefined)
					refuse(
						done,
						'its target is present and its source absent, as after a completed move; remove its directive, or apply it alone to check it, then apply again',
					);
				refuse(
					secondReaddress,
					`a run renames one table (${firstReaddress.details} is in the same run); rename each table with its own apply`,
				);
			}
			const database = await databaseId(pool);
			for (const change of readdresses) {
				const declaration = change.meta?.readdress as TableReaddressDeclaration;
				const fromSchema = declaration.from.schema ?? schema;
				const source = `${fromSchema}.${declaration.from.name}`;
				if (
					(declaration.from.database ?? database) !== database ||
					(declaration.to.database ?? database) !== database
				)
					refuse(change, `a re-address stays in database "${database}"`);
				if (
					declaration.to.name !== change.table ||
					(declaration.to.schema ?? schema) !== schema
				)
					refuse(
						change,
						`its target is "${declaration.to.schema ?? schema}"."${declaration.to.name}", not the table "${change.table}" it is declared on`,
					);
				if (
					fromSchema === schema &&
					[...physical.model.tables.values()].some(
						(table) => table.name === declaration.from.name,
					)
				)
					refuse(
						change,
						`its source "${source}" is also declared, and the move would take it away`,
					);
			}
		}
		if (diff.changes.length === 0 && !declaredLifecycleWork) {
			return {
				compareKind: 'no-drift',
				proveKind: 'no-drift',
				assessment: {
					...assessment(),
					decision: 'inapplicable',
					lifecycle: 'completed',
				},
				persisted: false,
				runId: null,
				planDigest: null,
				...warnings,
			};
		}
		const adoptionPhysicalNames = new Map<string, string>();
		const adoptionMismatches = new Set<string>();
		for (const table of loaded.model.tables.values()) {
			if (table.adopt !== true) continue;
			const physicalName = physicalTable(table.name);
			adoptionPhysicalNames.set(table.name, physicalName);
			const compared = await comparePgDeclaredAdoptionSchema({
				executor: pool,
				model: modelForRecordedAdoption(table),
				schema,
				dbCasing,
			});
			const refused = compared.changes.find(
				({ kind }) =>
					kind === 'foreign_key_ambiguous' ||
					kind === 'policy_roles_undeclared',
			);
			if (refused)
				throw new Error(`generator planning refuses ${refused.details}`);
			if (compared.changes.length > 0) adoptionMismatches.add(physicalName);
		}
		const database = await databaseId(pool);
		const adoptionIdentities = new Map<string, CatalogueIdentity>();
		for (const table of loaded.model.tables.values()) {
			const physicalName = adoptionPhysicalNames.get(table.name);
			if (
				table.adopt !== true ||
				physicalName === undefined ||
				adoptionMismatches.has(physicalName)
			)
				continue;
			const live = await readPgCatalogueIdentity(pool, {
				engine: 'postgresql',
				database,
				schema: input.schema ?? 'public',
				kind: 'table',
				name: physicalName,
			});
			if (!live?.catalogueIdentity)
				throw new Error(
					`declared adoption for ${physicalName} refuses absent live identity`,
				);
			adoptionIdentities.set(physicalName, live.catalogueIdentity);
		}
		// A declared lifecycle request owns every change at that address. Adoption
		// is a refusal rather than a mutation; replacement is its own reviewed
		// retire-and-create protocol. Keep unrelated drift intact.
		const executableDiff: SchemaDiff = {
			...diff,
			changes: diff.changes.filter(
				(change) =>
					![...loaded.model.tables.values()].some(
						(table) =>
							(table.adopt === true || table.replace === true) &&
							changeTargetsDeclaredTable(
								change,
								table.adopt === true
									? (adoptionPhysicalNames.get(table.name) ?? table.name)
									: table.name,
							),
					),
			),
		};
		if (input.routingPendingAdoption) {
			const fresh = new Set(
				diff.changes.flatMap((change) =>
					change.kind === 'create_table' ? [change.table] : [],
				),
			);
			const incompatible = diff.changes.find(
				(change) =>
					change.kind === 'alter_enum_add_value' ||
					change.kind === 'readdress_table' ||
					(!fresh.has(change.table) &&
						((change.kind === 'alter_column_nullable' &&
							change.meta?.nullable === false) ||
							change.kind === 'add_check_constraint' ||
							change.kind === 'add_unique_constraint' ||
							(change.kind === 'validate_constraint' &&
								// Foreign-key validation on the adopted table is admission drift.
								!(change.meta?.fk && adoptionMismatches.has(change.table))) ||
							(change.kind === 'create_index' &&
								(change.meta?.index as { unique?: boolean })?.unique ===
									true))),
			);
			if (incompatible) {
				const operation =
					incompatible.kind === 'alter_column_nullable'
						? `${incompatible.details} (requires external-ddl-exclusion)`
						: incompatible.details;
				return refuseAdoptionCombination(operation);
			}
		}
		// A change only a data migration can make refuses the plan with its details, and
		// so does a diagnostic state. A table under a reviewed replacement never carries
		// one here: a diagnosed constraint is declared, and its replacement was refused at planning.
		const blocking = executableDiff.changes.find(
			(change) =>
				change.kind === 'foreign_key_not_enforced' ||
				change.kind === 'foreign_key_name_taken' ||
				change.kind === 'foreign_key_ambiguous' ||
				change.kind === 'extension_schema_mismatch' ||
				change.kind === 'unique_constraint_mismatch' ||
				change.kind === 'policy_roles_undeclared' ||
				needsDataMigration(change),
		);
		if (blocking)
			throw new Error(`generator planning refuses ${blocking.details}`);
		// A removal needs the containment of the internal triggers (#1252), and a
		// replacement would commit its DROP and its ADD separately.
		const foreignKeyRemoval = executableDiff.changes.find(
			(change) =>
				change.kind === 'drop_foreign_key' ||
				change.kind === 'alter_foreign_key',
		);
		if (foreignKeyRemoval) {
			const { table, kind, meta } = foreignKeyRemoval;
			const live = meta?.live as { readonly name: string } | undefined;
			const fk = meta?.fk as ForeignKeyIR | undefined;
			const name = live?.name ?? fk?.name ?? `(${fk?.columns.join(', ')})`;
			throw new Error(
				`generator planning refuses to ${kind === 'drop_foreign_key' ? 'remove' : 'replace'} foreign key ${JSON.stringify(name)} on table ${JSON.stringify(table)}: dbsp apply cannot do it; run a reviewed manual migration for it, then plan again`,
			);
		}
		// A foreign-key validation acts on an existing constraint: only one the ledger manages.
		for (const change of executableDiff.changes) {
			if (
				change.kind !== 'validate_constraint' ||
				change.meta?.fk === undefined
			)
				continue;
			const address = addressForChange({ change, database, schema });
			const chain = await readPgLedgerAddressChain(
				pool,
				{ scope: 'schema', schema },
				address,
			).catch((error: unknown) => {
				// A schema without a ledger (undefined table) manages nothing.
				if ((error as { readonly code?: unknown }).code === '42P01')
					return undefined;
				throw error;
			});
			const projection =
				chain === undefined ? undefined : projectLedgerChain(chain);
			if (
				projection?.kind !== 'projected-ledger-chain' ||
				projection.stableState !== 'managed'
			)
				throw new Error(
					`generator planning refuses validate_constraint for foreign key ${address.name} on ${change.table}: dbsp does not manage it`,
				);
		}
		const freshTableNames = new Set(
			executableDiff.changes.flatMap((change) =>
				change.kind === 'create_table' ? [change.table] : [],
			),
		);
		const automaticByTable = new Map<string, SchemaDiff['changes'][number][]>();
		const standaloneChanges = executableDiff.changes.filter((change) => {
			if (
				change.kind !== 'create_index' ||
				change.meta?.automaticForeignKeyIndex !== true ||
				!freshTableNames.has(change.table)
			)
				return true;
			const indexes = automaticByTable.get(change.table) ?? [];
			indexes.push(change);
			automaticByTable.set(change.table, indexes);
			return false;
		});
		const phaseOrderedChanges = [...standaloneChanges].sort(
			(left, right) =>
				stepOrder(left) - stepOrder(right) ||
				partitionDepth(right) - partitionDepth(left),
		);
		const referencedKeyConflicts =
			collectReferencedKeyRemovalConflicts(phaseOrderedChanges);
		if (referencedKeyConflicts.length > 0)
			throw new ReferencedKeyRemovalError(referencedKeyConflicts);
		const ordinaryChanges = phaseOrderedChanges.map((change) => ({
			kind: change.kind,
			table: change.table,
			...(change.column ? { column: change.column } : {}),
			classification: classifyGeneratedMutation(change.kind, change),
			details: change.details,
			statements:
				change.kind === 'readdress_table' && change.meta?.readdress
					? readdressStatements(
							database,
							schema,
							change.meta.readdress as TableReaddressDeclaration,
						)
					: generateMigrationSQLForPhysicalDiff(
							{
								...executableDiff,
								changes: [
									change,
									...(change.kind === 'create_table'
										? (automaticByTable.get(change.table) ?? [])
										: []),
								],
							},
							{
								includeDestructive: true,
								schemaName: schema,
								fkAutoIndex: physical.fkAutoIndex,
								managedStep: true,
							},
						),
			...(change.kind === 'readdress_table' && change.meta?.readdress
				? { readdress: change.meta.readdress as TableReaddressDeclaration }
				: {}),
		}));
		const material: GeneratorPlanMaterial = {
			kind: 'schema-differ-generator',
			planningSchema: schema,
			...(dbCasing === 'preserve' ? {} : { dbCasing }),
			changes: [
				...ordinaryChanges,
				...[...loaded.model.tables.values()].flatMap((table) => {
					const physicalName = adoptionPhysicalNames.get(table.name);
					if (
						physicalName === undefined ||
						!adoptionMismatches.has(physicalName)
					)
						return [];
					return [
						{
							kind: 'adoption_refused',
							table: physicalName,
							classification: 'non-destructive' as const,
							details: `Refuse adoption of table "${physicalName}": live shape does not match declaration`,
							statements: [],
						},
					];
				}),
				// Adoption is admitted only by its declaration-scoped comparison.
				...[...loaded.model.tables.values()].flatMap((table) => {
					const physicalName = adoptionPhysicalNames.get(table.name);
					if (
						table.adopt !== true ||
						physicalName === undefined ||
						adoptionMismatches.has(physicalName)
					)
						return [];
					return [
						{
							kind: 'adopt_table',
							table: physicalName,
							classification: 'non-destructive' as const,
							details: `Adopt existing table "${physicalName}" after live shape match`,
							statements: [],
							adoption: {
								declaration: pgDeclaredAdoptionDeclaration(table),
								shape: table,
								catalogueIdentity: requiredAdoptionIdentity(
									adoptionIdentities,
									physicalName,
								),
							},
						},
					];
				}),
				// The physical declaration has the database names of the sequences.
				...[...physical.model.tables.values()]
					.filter((table) => table.replace === true)
					.map((table) => ({
						kind: 'replace_table',
						table: table.name,
						classification: 'removal' as const,
						details: `Replace table "${table.name}" by reviewed retirement then creation: DROP TABLE then CREATE TABLE from the declaration, keeping nothing the declaration does not hold (grants, undeclared objects)`,
						statements: [],
						replacement: replacementStatements(table, schema),
					})),
			],
		};
		const ordinaryStepSources: Array<{
			step: NormalizedManagedStep;
			change: SchemaDiff['changes'][number];
		}> = [];
		for (const [changeIndex, change] of phaseOrderedChanges.entries()) {
			const generated = ordinaryChanges[changeIndex];
			if (!generated)
				throw new Error(
					'generator planning lost a generated statement bundle during lifecycle expansion',
				);
			const order = ordinaryStepSources.length;
			ordinaryStepSources.push({
				change,
				step: createPgGeneratedManagedStep({
					change,
					database,
					schema,
					stepKey: `generator:${order}`,
					order,
					dependencyOrder: [],
					statements: generated.statements,
				}),
			});
		}
		const ordinarySteps = ordinaryStepSources.map(({ step }) => step);
		const lifecycleSteps: NormalizedManagedStep[] = [];
		for (const change of material.changes.slice(ordinaryChanges.length)) {
			const base = {
				order: ordinarySteps.length + lifecycleSteps.length,
				database,
				schema,
				table: change.table,
			};
			if (change.kind === 'replace_table' && change.replacement) {
				const replacementTable = physical.model.tables.get(change.table);
				const replacementPostcondition = generatedPostconditionForChange({
					change: {
						kind: 'create_table',
						table: change.table,
						destructive: false,
						details: `Create replacement table "${change.table}"`,
						meta: { table: replacementTable },
					},
					schema,
				});
				if (replacementPostcondition === undefined)
					throw new Error(
						`generator planning refuses replacement ${change.table}: missing table postcondition`,
					);
				const selector = {
					kind: 'replacement' as const,
					selector: `table:${change.table}`,
				};
				const rowSecurityOff =
					replacementTable && pgRowSecurityOffDeclaration(replacementTable);
				lifecycleSteps.push(
					lifecycleStep({
						...base,
						...(rowSecurityOff && { expectedDeclaration: rowSecurityOff }),
						stepKey: `generator:${base.order}:replacement-retire`,
						classification: 'removal',
						statements: change.replacement.retireStatements,
						selection: selector,
					}),
				);
				lifecycleSteps.push(
					lifecycleStep({
						...base,
						order: base.order + 1,
						stepKey: `generator:${base.order}:replacement-create`,
						classification: 'non-destructive',
						statements: change.replacement.createStatements,
						selection: selector,
						requiresVacancy: true,
						expectedDeclaration: replacementPostcondition,
					}),
				);
				continue;
			}
			if (change.kind === 'adopt_table' && change.adoption) {
				const adoptionStep = createPgDeclaredAdoptionStep({
					address: {
						scope: 'schema',
						engine: 'postgresql',
						database,
						schema,
						kind: 'table',
						name: change.table,
					},
					table: change.adoption.shape,
					stepKey: `generator:${base.order}:adoption`,
					order: base.order,
					catalogueIdentity: change.adoption.catalogueIdentity,
				});
				lifecycleSteps.push({
					...adoptionStep,
					selection: {
						kind: 'adoption',
						selector: `table:${change.table}`,
					},
				});
				continue;
			}
			lifecycleSteps.push(
				lifecycleStep({
					...base,
					stepKey: `generator:${base.order}`,
					classification: change.classification,
					...(change.kind === 'adoption_refused'
						? { lifecycle: { kind: 'adoption-refused' as const } }
						: {}),
				}),
			);
		}
		for (const { step, change } of ordinaryStepSources) {
			if (step.address?.kind !== 'table') continue;
			if (change?.kind !== 'readdress_table' || !change.meta?.readdress)
				continue;
			Object.assign(step as object, {
				claimKind: 'readdress-intent',
				selection: {
					kind: 'readdress',
					selector: `table:${step.address.name}`,
				},
				lifecycle: {
					kind: 'readdress',
					declaration: change.meta.readdress as TableReaddressDeclaration,
				},
			});
		}
		const isAdoption = (step: NormalizedManagedStep) =>
			step.lifecycle?.kind === 'adoption' ||
			step.lifecycle?.kind === 'adoption-refused';
		const steps = withPgCreationDigests(
			linearizeGeneratedManagedStepDependencies(
				[
					...lifecycleSteps.filter(isAdoption),
					...ordinarySteps,
					...lifecycleSteps.filter((step) => !isAdoption(step)),
				].map((step, order) => ({ ...step, order })),
			),
		);
		// Steps added after the change filter (a replacement, an adoption) are held to the same rule.
		const readdressStep = steps.find(
			(step) => step.lifecycle?.kind === 'readdress',
		);
		if (readdressStep !== undefined && steps.length > 1) {
			const others = steps
				.filter((step) => step !== readdressStep)
				.map(
					(step) =>
						`${step.lifecycle?.kind ?? step.classification} ${step.address?.kind ?? 'object'} "${step.address?.name ?? step.stepKey}"`,
				);
			throw new Error(
				`generator planning refuses the re-address of table "${readdressStep.address?.name}": a run that re-addresses a table holds nothing else (${others.join('; ')}); apply the re-address alone, then remove the directive and run the other changes after; no re-address manifest was created`,
			);
		}
		const plan = asDurableGeneratorPlan(material, steps);
		const planDigest = transitionPlanDigest(
			plan as unknown as InProcessProvenPlan,
		);
		const run: TransitionRunMetadata = {
			runId: `dbsp-generator-${randomUUID()}`,
			planDigest,
			targetContextDigest: canonicalJsonDigest({
				database: await databaseId(pool),
				schema,
			}),
			databaseId: await databaseId(pool),
			coreVersion: 'schema-differ-generator-v1',
			startedAt: new Date().toISOString(),
			replayability: material.changes.some(
				(change) => change.classification === 'removal',
			)
				? 'non-replayable-generator-removal'
				: 'replayable',
		};
		if (!input.dryRun) {
			const lease = await acquireTransitionLease(
				createPgTransitionLessor(pool),
			);
			try {
				await createPgTransitionRunPersister(lease.session).persist(
					run,
					plan as unknown as InProcessProvenPlan,
				);
			} finally {
				await lease.release();
			}
		}
		return {
			compareKind: 'transitions',
			proveKind: 'proven',
			assessment: assessment(),
			persisted: !input.dryRun,
			runId: input.dryRun ? null : run.runId,
			planDigest,
			plan: plan as unknown as InProcessProvenPlan,
			sql: render({ steps }, planDigest),
			...warnings,
			...(readdresses.length === 0
				? {}
				: { readdressedTables: readdresses.map((change) => change.table) }),
		};
	} finally {
		await pool.end();
	}
}

export function refuseAdoptionCombination(operation: string): PlanResult {
	return {
		compareKind: 'unsupported',
		proveKind: 'blocked',
		assessment: {
			...assessment(),
			decision: 'blocked',
			assurance: 'unproven',
			reasons: [
				{
					code: 'unsupported-transition',
					detail: `Cannot combine pending explicit adoption with ${operation}: apply the adoption and the transition separately to retain the transition approval and execution contract`,
					scope: [],
					changes: [],
				},
			],
		},
		persisted: false,
		runId: null,
		planDigest: null,
	};
}
