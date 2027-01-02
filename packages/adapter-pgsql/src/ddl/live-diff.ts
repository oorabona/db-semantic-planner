import { createHash } from 'node:crypto';
import { emitWarning } from '@dbsp/core';
import {
	assertDeclaredEnumMapIdentity,
	defaultIndexName,
	readForeignKeyName,
	recordForeignKeyName,
	requireServerBoolean,
} from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	DbCasing,
	EnumIR,
	IndexIR,
	ModelIR,
	TableIR,
} from '@dbsp/types';
import type { Pool, PoolClient } from 'pg';
import { getCheckConstraintDatabaseName } from '../check-constraint-name.js';
import {
	type CanonicalizeExpressionSurfacesOptions,
	type CheckConstraintCanonicalizationWarning,
	canonicalizeExpressionSurfaces,
	type ExpressionCanonicalizationWarning,
	errorMessage,
	fallbackToRawExpressionComparison,
	isExpressionCanonicalizationInfrastructureUnavailableError,
	namedOnTable,
	PlannedSchemaStagingError,
	quotedInText,
} from '../expression-canonicalizer.js';
import { groupsAreOff } from '../expression-groups.js';
import { isEngineCanonicalIndex } from '../expression-provenance.js';
import type {
	IntrospectedModelIR,
	IntrospectionOptions,
	SchemaScopeOptions,
} from '../introspection.js';
import { pgLiveForeignKeyFacts } from '../introspection.js';
import { createPgAdapter, type PgAdapter } from '../pgsql-adapter.js';
import {
	observedPgIndexes,
	type PgIndexFact,
	pgIndexAddressKey,
	pgIndexInventory,
} from '../physical-model/automatic-indexes.js';
import {
	createPgPhysicalModel,
	type PgPhysicalModel,
	PgPhysicalModelInputError,
	recordedIndexSpellings,
} from '../physical-model/index.js';
import {
	observedPgCheckColumns,
	observedPgColumnUnique,
	observedPgConstraints,
	observedPgKeyOptions,
} from '../physical-model/observed-constraints.js';
import { withProvenPolicies } from '../policy-proof.js';
import { assertModelTarget } from '../schema-binding.js';
import {
	declaredSequenceNamesFromInventory,
	LegacySequenceNameError,
} from '../sequence-name.js';
import { pgLedgerEventTable } from '../transition/chain-reader.js';
import { escapeDiagnosticText } from '../validate.js';
import { pgIndexHasDefinitionInRolledBackScope } from './index-definition-proof.js';
import { generateDownSQL, generateMigrationSQL } from './migration-sql.js';
import {
	annotatePartialIndexNameConflicts,
	type CompareSchemataOptions,
	collectExpressionSurfaces,
	compareSchemata,
	type EnumColumnTransition,
	ExpressionCanonicalizationUnavailableError,
	indexComparisonKey,
	indexReplacementKey,
	managedSchemaDiff,
	misplacedExtensionDetails,
	needsDataMigration,
	type PartialIndexNameOccupant,
	partialIndexAdditionNames,
	type SchemaChange,
	type SchemaDiff,
} from './schema-diff.js';

export interface ComparePgDatabaseSchemaOptions
	extends CompareSchemataOptions,
		SchemaScopeOptions {
	/** Catalog schema to compare. */
	readonly schema: string;
	/** Include durable index authorship when planning managed execution. */
	readonly respectIndexLedger?: boolean;
	/**
	 * Whether to canonicalise PostgreSQL CHECK constraint expressions, column defaults, and predicates on column-keyed
	 * partial indexes before comparing. Defaults to `true`. Expression-keyed
	 * partial-index predicates are reported as unavailable. Set to `false` only for compatibility with
	 * legacy raw-string live diffs.
	 *
	 * Live canonicalisation creates temporary scratch tables inside an adapter
	 * scratch scope whose successful cleanup is rollback. The database role needs
	 * permission to create temporary tables and use the scratch column types. If
	 * PostgreSQL refuses that scratch DDL, non-strict mode warns and falls back to
	 * best-effort raw string comparison for the affected expression surfaces.
	 */
	readonly canonicalizeExpressions?: boolean;
	/**
	 * Receives live expression canonicalisation warnings. Defaults to the core logger.
	 */
	readonly onWarning?: (message: string) => void;
	/** Receives the identity-bearing canonicalisation warning before its string form. */
	readonly onExpressionCanonicalizationWarning?: (
		warning: ExpressionCanonicalizationWarning,
	) => void;
	/**
	 * Diff that the caller just applied before this live re-diff. Used only when
	 * expression surfaces are compared by raw text to fail loudly if the exact same
	 * expression-surface drift appears again after re-introspection.
	 */
	readonly previouslyAppliedDiff?: SchemaDiff;
	/** Internal physical-to-authored sequence provenance for legacy-name refusal. */
	readonly declaredSequenceNames?: ReadonlyMap<string, string>;
}

/**
 * Compare the declared shape of an adopted table against its live PostgreSQL
 * counterpart. The supplied model is deliberately declaration-scoped: the whole
 * schema is introspected, so an adopted table's foreign keys to any table are
 * seen, and the comparison then keeps only the declared physical tables (with
 * the relations between them), so drift on other tables is not reported.
 */
export interface ComparePgDeclaredAdoptionSchemaInput {
	readonly executor: PgAdoptionComparisonExecutor;
	readonly model: ModelIR;
	readonly schema: string;
	readonly dbCasing: DbCasing;
	/**
	 * Already-physicalized naming authority for `model`. Callers that own a
	 * snapshot pass it here so comparison never re-applies logical naming.
	 */
	readonly physical?: PgPhysicalModel;
	/** Physical [table, index] JSON keys whose drop drift is unmanaged. */
	readonly externalIndexMask?: ReadonlySet<string>;
	/** Physical [table, surface] JSON keys maintained by application assertions. */
	readonly ownershipMask?: PgsqlDeclaredAdoptionOwnershipMask;
	/** Internal physical-to-authored sequence provenance for legacy-name refusal. */
	readonly declaredSequenceNames?: ReadonlyMap<string, string>;
	readonly tolerateAdoptedLookups?: ReadonlySet<string>;
	readonly withdrawnIndexNames?: ReadonlySet<string>;
	/** Shares one catalogue read with the other comparisons given this object. */
	readonly catalogRead?: PgAdoptionCatalogRead;
}

/**
 * The catalogue read of one pass over several declared tables. The first
 * comparison fills it. Use a new one per pass, for one schema and one executor,
 * and only while nothing in the pass changes the schema.
 */
export interface PgAdoptionCatalogRead {
	introspected?: Promise<IntrospectedModelIR>;
}

/** Internal converge-only declaration mask; public database comparison is unchanged. */
export interface PgsqlDeclaredAdoptionOwnershipMask {
	readonly checks: ReadonlySet<string>;
	readonly columnTypes: ReadonlySet<string>;
	readonly indexes: ReadonlySet<string>;
}

/** Minimal pool surface retained so callers can keep their executor opaque. */
export interface PgAdoptionComparisonExecutor {
	query(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

/** Builds the declaration-scoped model used by every adoption shape check. */
export function modelForDeclaredAdoption(table: TableIR): ModelIR {
	const tables = new Map([[table.name, table]]);
	const relations = new Map();
	const externalTables = new Set(
		table.foreignKeys
			.map((foreignKey) => foreignKey.references.table)
			.filter((referencedTable) => referencedTable !== table.name),
	);
	return {
		tables,
		relations,
		...(externalTables.size > 0 ? { externalTables } : {}),
		getTable: (name) => tables.get(name),
		getRelation: (name) => relations.get(name),
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

/**
 * The same model for a plan that is recorded, then read back as JSON. JSON keeps the name
 * of a foreign key but not that it was declared, so both comparisons take it as recorded.
 */
export function modelForRecordedAdoption(table: TableIR): ModelIR {
	return modelForDeclaredAdoption({
		...table,
		foreignKeys: table.foreignKeys.map((fk) =>
			fk.name === undefined || readForeignKeyName(fk) !== undefined
				? fk
				: recordForeignKeyName({ ...fk }, { name: fk.name, source: 'catalog' }),
		),
	});
}

function isPoolClient(
	executor: PgAdoptionComparisonExecutor,
): executor is PoolClient {
	return 'release' in executor && typeof executor.release === 'function';
}

function isPool(executor: PgAdoptionComparisonExecutor): executor is Pool {
	return (
		'connect' in executor &&
		typeof executor.connect === 'function' &&
		'totalCount' in executor &&
		typeof executor.totalCount === 'number' &&
		!isPoolClient(executor)
	);
}

function indexNameForChange(change: SchemaChange): string | undefined {
	if (change.kind !== 'drop_index') return undefined;
	const index = change.meta?.index;
	if (!index || typeof index !== 'object' || Array.isArray(index))
		return undefined;
	return 'name' in index && typeof index.name === 'string'
		? index.name
		: undefined;
}

/** Stable physical [table, name] key shared by converge's index masks. */
export function pgsqlSurfaceKey(table: string, name: string): string {
	return pgIndexAddressKey(table, name);
}

/**
 * The declared model a comparison actually compared, after PostgreSQL
 * canonicalised its expressions. Converge reads index keys from it so a
 * declared index and a live index are keyed from the same canonical inputs.
 */
const canonicalDesiredModels = new WeakMap<object, ModelIR>();

/** The canonicalised declared model behind a comparison result, when known. */
export function canonicalDesiredModelOf(diff: SchemaDiff): ModelIR | undefined {
	return canonicalDesiredModels.get(diff);
}

/** Resolve a declared index to the exact name PostgreSQL will receive. */
export function resolvePgsqlDeclaredIndexName(
	table: TableIR,
	index: IndexIR,
): string {
	return defaultIndexName(table.name, index);
}

function modelWithOwnedSurfacesRemoved(
	model: ModelIR,
	mask: PgsqlDeclaredAdoptionOwnershipMask | undefined,
): ModelIR {
	if (!mask) return model;
	const tables = new Map(
		[...model.tables.values()].map((table) => {
			const physicalTable = table.name;
			return [
				table.name,
				{
					...table,
					checkConstraints: (table.checkConstraints ?? []).filter(
						(check) =>
							!mask.checks.has(
								pgsqlSurfaceKey(
									physicalTable,
									getCheckConstraintDatabaseName(check),
								),
							),
					),
					indexes: table.indexes.filter(
						(index) =>
							!mask.indexes.has(
								pgsqlSurfaceKey(
									physicalTable,
									resolvePgsqlDeclaredIndexName(table, index),
								),
							),
					),
				},
			] as const;
		}),
	);
	return {
		...model,
		tables,
		getTable: (name) => tables.get(name),
	};
}

function maskOwnedLiveSurfaces(
	model: ModelIR,
	mask: PgsqlDeclaredAdoptionOwnershipMask | undefined,
): ModelIR {
	if (!mask) return model;
	return {
		...model,
		tables: new Map(
			[...model.tables].map(
				([name, table]) =>
					[
						name,
						{
							...table,
							checkConstraints: (table.checkConstraints ?? []).filter(
								(check) => !mask.checks.has(pgsqlSurfaceKey(name, check.name)),
							),
							indexes: table.indexes.filter(
								(index) =>
									index.name === undefined ||
									!mask.indexes.has(pgsqlSurfaceKey(name, index.name)),
							),
						},
					] as const,
			),
		),
	};
}

function applyOwnedColumnTypeMask(
	desired: ModelIR,
	live: ModelIR,
	mask: PgsqlDeclaredAdoptionOwnershipMask | undefined,
): void {
	if (!mask) return;
	for (const [physicalTable, table] of desired.tables) {
		const liveTable = live.tables.get(physicalTable);
		if (!liveTable) continue;
		const columns = table.columns.map((column) => {
			const physicalColumn = column.name;
			if (!mask.columnTypes.has(pgsqlSurfaceKey(physicalTable, physicalColumn)))
				return column;
			const liveColumn = liveTable.columns.find(
				(candidate) => candidate.name === physicalColumn,
			);
			if (!liveColumn) return column;
			const {
				type: _type,
				originalDbType: _originalDbType,
				originalDbTypeSchema: _originalDbTypeSchema,
				originalDbTypeSchemaScope: _originalDbTypeSchemaScope,
				...other
			} = column;
			return {
				...other,
				type: liveColumn.type,
				...(liveColumn.originalDbType === undefined
					? {}
					: { originalDbType: liveColumn.originalDbType }),
				...(liveColumn.originalDbTypeSchema === undefined
					? {}
					: { originalDbTypeSchema: liveColumn.originalDbTypeSchema }),
				...(liveColumn.originalDbTypeSchemaScope === undefined
					? {}
					: {
							originalDbTypeSchemaScope: liveColumn.originalDbTypeSchemaScope,
						}),
			};
		});
		(desired.tables as Map<string, TableIR>).set(physicalTable, {
			...table,
			columns,
		});
	}
}

export async function lookupIndexHistory(
	executor: PgAdoptionComparisonExecutor,
	schema: string,
	model: ModelIR | undefined,
	retiringLookupTables: readonly string[] = [],
) {
	const managed = new Set<string>();
	const authored = new Set<string>();
	const activeAutomatic = new Set<string>();
	const tables = new Set(retiringLookupTables);
	for (const table of model?.tables.values() ?? []) {
		if (table.foreignKeys.some((fk) => fk.columns.length === 1))
			tables.add(table.name);
	}
	if (tables.size === 0) return { managed, authored };
	const ledger = pgLedgerEventTable({ scope: 'schema', schema });
	const present = await executor.query(
		`SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present,
		        pg_catalog.has_table_privilege(pg_catalog.to_regclass($1), 'SELECT') AS readable`,
		[ledger],
	);
	if (
		!requireServerBoolean(present.rows[0]?.present, 'reading the index ledger')
	)
		return { managed, authored };
	const readable = requireServerBoolean(
		present.rows[0]?.readable,
		'reading the index ledger',
	);
	if (model === undefined && !readable) return { managed, authored };
	const history = await executor.query(
		`WITH successful AS (
		  SELECT claim.*
		  FROM ${ledger} claim
		  WHERE claim.address_engine = 'postgresql'
		    AND claim.address_database = pg_catalog.current_database()
		    AND claim.address_schema = $1
		    AND claim.event_kind IN ('intent', 'adopt-intent')
		    AND ((claim.address_kind = 'index' AND claim.address_parent ->> 'name' = ANY($2::text[]))
		      OR (claim.address_kind = 'table' AND claim.event_kind = 'adopt-intent' AND claim.address_name = ANY($2::text[])))
		    AND EXISTS (
		      SELECT FROM ${ledger} recorded
		      WHERE recorded.root_claim_id = claim.event_id
		        AND recorded.address_engine = claim.address_engine AND recorded.address_database = claim.address_database
		        AND recorded.address_schema = claim.address_schema AND recorded.address_kind = claim.address_kind
		        AND recorded.address_name = claim.address_name
		        AND recorded.address_parent IS NOT DISTINCT FROM claim.address_parent
		        AND recorded.event_kind IN ('observed', 'adopt', 'resolved')
		    )
		), active_automatic AS (
		  SELECT claim.event_id
		  FROM successful claim
		  JOIN ${ledger} recorded ON recorded.root_claim_id = claim.event_id
		    AND recorded.address_engine = claim.address_engine AND recorded.address_database = claim.address_database
		    AND recorded.address_schema = claim.address_schema AND recorded.address_kind = claim.address_kind
		    AND recorded.address_name = claim.address_name AND recorded.address_parent IS NOT DISTINCT FROM claim.address_parent
		  JOIN pg_catalog.pg_namespace ns ON ns.nspname = claim.address_schema
		  JOIN pg_catalog.pg_class live_index ON live_index.relnamespace = ns.oid AND live_index.relname = claim.address_name
		  JOIN pg_catalog.pg_index index_info ON index_info.indexrelid = live_index.oid
		  JOIN pg_catalog.pg_class owning_table ON owning_table.oid = index_info.indrelid
		    AND owning_table.relnamespace = ns.oid AND owning_table.relname = claim.address_parent ->> 'name'
		  WHERE claim.address_kind = 'index'
		    AND claim.declared #> '{declaration,automaticForeignKeyIndex}' = 'true'::jsonb
		    AND recorded.event_kind IN ('observed', 'resolved')
		    AND recorded.catalogue_identity ->> 'engine' = 'postgresql'
		    AND recorded.catalogue_identity ->> 'format' = '1'
		    AND recorded.catalogue_identity #>> '{value,oid}' = live_index.oid::text
		    AND NOT EXISTS (SELECT FROM ${ledger} successor WHERE successor.predecessor = recorded.event_id)
		)
		SELECT address_parent ->> 'name' AS table_name, address_name AS index_name,
		       bool_or(event_kind = 'adopt-intent' OR
		               declared #> '{declaration,automaticForeignKeyIndex}' IS DISTINCT FROM 'true'::jsonb) AS authored,
		       bool_or(event_id IN (SELECT event_id FROM active_automatic)) AS active_automatic,
		       NULL::jsonb AS adopted_shape
		FROM successful WHERE address_kind = 'index'
		GROUP BY address_parent ->> 'name', address_name
		UNION ALL
		SELECT address_name, NULL::text, true, false, declared -> 'shape'
		FROM successful WHERE address_kind = 'table'`,
		[schema, [...tables]],
	);
	for (const row of history.rows) {
		if (typeof row.table_name !== 'string') continue;
		if (row.index_name === null) {
			const shape = row.adopted_shape as TableIR | undefined;
			if (typeof shape?.name !== 'string' || !Array.isArray(shape.indexes))
				continue;
			for (const index of shape.indexes) {
				if (!Array.isArray(index?.columns)) continue;
				for (const { name } of recordedIndexSpellings(
					shape.name,
					row.table_name,
					index,
					true,
				))
					authored.add(pgIndexAddressKey(row.table_name, name));
			}
			continue;
		}
		if (typeof row.index_name !== 'string') continue;
		const key = pgIndexAddressKey(row.table_name, row.index_name);
		managed.add(key);
		if (requireServerBoolean(row.authored, 'reading the index ledger'))
			authored.add(key);
		if (requireServerBoolean(row.active_automatic, 'reading the index ledger'))
			activeAutomatic.add(key);
	}
	for (const key of activeAutomatic) authored.delete(key);
	return { managed, authored };
}

/**
 * PostgreSQL-aware comparison for declared adoption. A borrowed adapter keeps
 * the comparison on the executor holding the adoption locks.
 */
export function comparePgDeclaredAdoptionSchema(
	input: ComparePgDeclaredAdoptionSchemaInput,
): Promise<SchemaDiff> {
	return compareDeclaredAdoptionSchema(input, false);
}

/**
 * The same comparison before any step has started: the expressions of all
 * tables are sent to PostgreSQL together.
 */
export function planPgDeclaredAdoptionSchema(
	input: ComparePgDeclaredAdoptionSchemaInput,
): Promise<SchemaDiff> {
	return compareDeclaredAdoptionSchema(input, true);
}

async function compareDeclaredAdoptionSchema(
	input: ComparePgDeclaredAdoptionSchemaInput,
	groupExpressions: boolean,
): Promise<SchemaDiff> {
	const adapter = isPoolClient(input.executor)
		? createPgAdapter(input.executor, {
				borrowedClient: true,
				managedTransactions: true,
				dbCasing: input.dbCasing,
			})
		: isPool(input.executor)
			? createPgAdapter(input.executor, {
					dbCasing: input.dbCasing,
				})
			: (() => {
					throw new Error(
						'comparePgDeclaredAdoptionSchema() requires a pg Pool or checked-out PoolClient executor',
					);
				})();
	const ownershipMask =
		input.ownershipMask !== undefined &&
		(input.ownershipMask.checks.size > 0 ||
			input.ownershipMask.columnTypes.size > 0 ||
			input.ownershipMask.indexes.size > 0)
			? input.ownershipMask
			: undefined;
	const physicalDesired =
		input.physical ??
		createPgPhysicalModel({
			mode: 'logical',
			model: input.model,
			schema: input.schema,
			dbCasing: input.dbCasing,
		});
	const desired = modelWithOwnedSurfacesRemoved(
		input.physical === undefined ? physicalDesired.model : input.model,
		ownershipMask,
	);
	const declaredSequenceNames =
		input.declaredSequenceNames ??
		declaredSequenceNamesFromInventory(physicalDesired.inventory);
	const declaredTables = new Set(desired.tables.keys());
	const tolerateAdoptedLookups = input.tolerateAdoptedLookups ?? declaredTables;
	const history = await lookupIndexHistory(
		input.executor,
		input.schema,
		desired,
	);
	const declaredSequences = new Set(desired.sequences?.keys() ?? []);
	const legacyRawSequencePhysicalNames = new Map(
		[...declaredSequenceNames].flatMap(([physicalName, authoredName]) =>
			physicalName === authoredName
				? []
				: ([[authoredName, physicalName]] as const),
		),
	);
	assertDeclaredEnumMapIdentity(input.model.enums);
	const declaredEnums = new Set(input.model.enums?.keys() ?? []);
	const readCatalog = (
		options?: IntrospectionOptions,
	): Promise<IntrospectedModelIR> => {
		const shared = input.catalogRead;
		if (shared === undefined)
			return adapter.introspect({ ...options, allColumns: true });
		shared.introspected ??= adapter.introspect({
			...options,
			allColumns: true,
		});
		return shared.introspected;
	};
	const declarationScopedAdapter = new Proxy(adapter, {
		get(target, property, receiver) {
			if (property === 'introspect')
				return (
					introspectionOptions?: Parameters<typeof target.introspect>[0],
				) =>
					readCatalog(introspectionOptions).then((introspected) => {
						const tables = new Map(
							[...introspected.tables].filter(([name]) =>
								declaredTables.has(name),
							),
						);
						const externalTables = new Set(
							[...(introspected.externalTables ?? [])].filter(
								(name) => !tables.has(name),
							),
						);
						for (const table of tables.values()) {
							for (const foreignKey of table.foreignKeys) {
								if (!tables.has(foreignKey.references.table)) {
									externalTables.add(foreignKey.references.table);
								}
							}
						}
						const scoped = {
							...introspected,
							tables,
							relations: new Map(
								[...introspected.relations].filter(
									([, relation]) =>
										tables.has(relation.source) && tables.has(relation.target),
								),
							),
							externalTables,
							sequences: new Map(
								[...(introspected.sequences ?? [])].filter(
									([name]) =>
										declaredSequences.has(name) ||
										(legacyRawSequencePhysicalNames.has(name) &&
											!introspected.sequences?.has(
												legacyRawSequencePhysicalNames.get(name)!,
											)),
								),
							),
							enums: new Map(
								[...(introspected.enums ?? [])].filter(([name]) =>
									declaredEnums.has(name),
								),
							),
						};
						const masked = maskOwnedLiveSurfaces(scoped, ownershipMask);
						applyOwnedColumnTypeMask(desired, masked, ownershipMask);
						return masked;
					});
			return Reflect.get(target, property, receiver);
		},
	});
	const compared = await comparePgDatabaseSchemaGrouped(
		declarationScopedAdapter,
		desired,
		{
			schema: input.schema,
			ignoreUnmanagedExtensions: true,
			declaredSequenceNames,
			physicalIndexModel: physicalDesired,
			skipExistingFkIndexCreates: true,
			tolerateAdoptedLookups,
			withdrawnIndexNames: new Set([
				...history.authored,
				...(input.withdrawnIndexNames ?? []),
			]),
			managedIndexNames: history.managed,
		},
		groupExpressions,
	);
	const masked: SchemaDiff = {
		...compared,
		changes: managedSchemaDiff(compared).changes.filter((change) => {
			const indexName = indexNameForChange(change);
			return (
				indexName === undefined ||
				!input.externalIndexMask?.has(pgsqlSurfaceKey(change.table, indexName))
			);
		}),
	};
	const canonical = canonicalDesiredModels.get(compared);
	if (canonical !== undefined) canonicalDesiredModels.set(masked, canonical);
	return masked;
}

export type NonConvergentSchemaDiffSurface =
	| {
			readonly kind: 'check_constraint';
			readonly table: string;
			readonly constraint: string;
	  }
	| {
			readonly kind: 'column_default';
			readonly table: string;
			readonly column: string;
	  };

export class NonConvergentSchemaDiffError extends Error {
	constructor(
		public readonly surface: NonConvergentSchemaDiffSurface,
		public readonly desiredExpressionHash: string,
		public readonly databaseExpressionHash: string,
	) {
		const named =
			surface.kind === 'column_default'
				? namedOnTable('the default of column', surface.column, surface.table)
				: namedOnTable('CHECK constraint', surface.constraint, surface.table);
		super(
			`Non-convergent diff for ${named}: the same expression drift was reported after applying the previous diff. ` +
				`Desired expression SHA-256: ${desiredExpressionHash}. ` +
				`Database expression SHA-256: ${databaseExpressionHash}.`,
		);
		this.name = 'NonConvergentSchemaDiffError';
	}
}

/** An enum value this diff adds, reported as a candidate cause — never asserted. */
export interface AddedEnumValue {
	readonly enumName: string;
	readonly value: string;
}

function namedEnumValues(values: readonly AddedEnumValue[]): string {
	return values
		.map(
			({ enumName, value }) =>
				`${quotedInText(value)} of enum ${quotedInText(enumName)}`,
		)
		.join(', ');
}

export class CheckConstraintNewEnumValueError extends Error {
	constructor(
		public readonly table: string,
		public readonly constraint: string,
		public readonly addedEnumValues: readonly AddedEnumValue[],
	) {
		super(
			`PostgreSQL could not canonicalise ${namedOnTable('CHECK constraint', constraint, table)}, ` +
				`and this migration also adds enum values: ${namedEnumValues(addedEnumValues)}. PostgreSQL ` +
				'cannot use an enum value in the transaction that adds it, and dbsp applies ' +
				'each migration in one transaction, so this schema change cannot be proven ' +
				'applicable. Apply the enum change on its own first, then apply the ' +
				'dependent schema change.',
		);
		this.name = 'CheckConstraintNewEnumValueError';
	}
}

/** A raw partial-index predicate and added enum values cannot share one migration. */
export class PartialIndexPredicateNewEnumValueError extends Error {
	constructor(public readonly addedEnumValues: readonly AddedEnumValue[]) {
		super(
			'PostgreSQL could not canonicalise at least one partial-index predicate, ' +
				`and this migration also adds enum values: ${namedEnumValues(addedEnumValues)}. PostgreSQL ` +
				'cannot use an enum value in the transaction that adds it, and dbsp applies ' +
				'each migration in one transaction, so this schema change cannot be proven ' +
				'applicable. Apply the enum change on its own first, then apply the ' +
				'dependent index migration.',
		);
		this.name = 'PartialIndexPredicateNewEnumValueError';
	}
}

function namedPredicate(predicate: {
	readonly side: 'desired' | 'database';
	readonly table: string;
	readonly index: string;
}): string {
	return namedOnTable(
		`the ${predicate.side === 'desired' ? 'declared' : 'live'} predicate of index`,
		predicate.index,
		predicate.table,
	);
}

/** #454: Predicate canonicalization is not implemented for indexes with expression keys. */
export class ExpressionKeyedIndexPredicateCanonicalizationUnsupportedError extends Error {
	constructor(
		public readonly predicates: readonly {
			readonly side: 'desired' | 'database';
			readonly table: string;
			readonly index: string;
		}[],
	) {
		super(
			'Partial-index predicates on indexes with expression keys cannot be canonicalized: ' +
				`${predicates.map(namedPredicate).join(', ')}. Use a column-keyed partial index instead.`,
		);
		this.name = 'ExpressionKeyedIndexPredicateCanonicalizationUnsupportedError';
	}
}

/**
 * A raw partial-index predicate cannot be proven to converge after PostgreSQL
 * deparses it, so emitting its CREATE statement is unsafe.
 */
export class RawIndexPredicateFallbackError extends Error {
	constructor(cause?: unknown) {
		const stagingFailure =
			cause instanceof PlannedSchemaStagingError ? cause : undefined;
		super(
			stagingFailure === undefined
				? 'PostgreSQL could not create a temporary scratch relation while canonicalising at least one partial-index predicate. ' +
						`Grant TEMP so PostgreSQL can canonicalise the predicate. PostgreSQL reported: ${errorMessage(cause)}. ` +
						'This migration emits a partial-index CREATE in UP or DOWN SQL, so dbsp refuses it because it cannot prove the index will converge. Apply the index in a migration of its own if needed.'
				: `PostgreSQL could not stage ${stagingFailure.statement} while canonicalising at least one partial-index predicate. ` +
						`${stagingFailure.statement} requires CREATE on the target schema, not TEMP. PostgreSQL reported: ${errorMessage(stagingFailure.cause)}. ` +
						'This migration emits a partial-index CREATE in UP or DOWN SQL, so dbsp refuses it because it cannot prove the index will converge.',
		);
		this.name = 'RawIndexPredicateFallbackError';
	}
}

export class IndexPredicateCanonicalizationError extends Error {
	constructor(
		public readonly rejectedPredicates: readonly {
			readonly side: 'desired' | 'database';
			readonly table: string;
			readonly index: string;
			readonly reason?: unknown;
		}[],
		/**
		 * Enum values added by this migration are diagnostic candidates only. They
		 * are collected from the schema diff, never matched to a rejected index.
		 */
		public readonly addedEnumValues: readonly AddedEnumValue[] = [],
	) {
		// The predicate of a live index is not read once a declared one is refused.
		const refused = rejectedPredicates.filter(({ side }) => side === 'desired');
		super(
			`PostgreSQL rejected ${refused.length} partial-index predicate(s); ` +
				'no migration was emitted. If the predicate uses a function from an extension added by this migration, add that extension in a separate migration before the predicate. ' +
				`Rejected: ${refused
					.map(
						(rejected) =>
							namedPredicate(rejected) +
							(rejected.reason === undefined
								? ''
								: ` (${errorMessage(rejected.reason)})`),
					)
					.join(', ')}.` +
				(addedEnumValues.length === 0
					? ''
					: ` This migration also adds enum values: ${namedEnumValues(addedEnumValues)}.`),
		);
		this.name = 'IndexPredicateCanonicalizationError';
	}
}

/**
 * Live PostgreSQL schema diff: introspect, canonicalise desired CHECK
 * constraint expressions, column defaults, and predicates on column-keyed
 * partial indexes through PostgreSQL, then call the pure synchronous
 * schema comparator.
 *
 * If CHECK canonicalisation falls back while the same diff adds a plausibly
 * referenced enum value, the diff is refused. dbsp currently applies each
 * migration in one transaction, and PostgreSQL forbids using a newly added enum
 * value in that same transaction; emitting the CHECK would produce a migration
 * that cannot run. Apply the enum addition by itself first, then add or update
 * the CHECK constraint in a later migration.
 *
 * A policy that differs only in the text of its conditions is compared by
 * PostgreSQL, and shows no change when PostgreSQL proves that it is the live one.
 *
 * Index expressions are intentionally not canonicalised here; partial-index
 * predicates on expression-keyed indexes are reported as unavailable and are
 * therefore rejected by strict mode. They need their own key-shape substrate.
 */
export async function comparePgDatabaseSchema(
	adapter: PgAdapter,
	desired: ModelIR,
	options: ComparePgDatabaseSchemaOptions,
): Promise<SchemaDiff> {
	return comparePgDatabaseSchemaGrouped(adapter, desired, options, true);
}

async function comparePgDatabaseSchemaGrouped(
	adapter: PgAdapter,
	desired: ModelIR,
	options: ComparePgDatabaseSchemaOptions,
	groupExpressions: boolean,
): Promise<SchemaDiff> {
	let live: ModelIR | undefined;
	try {
		return await compareLiveSchema(
			adapter,
			desired,
			options,
			(model) => {
				live = model;
			},
			groupExpressions && !groupsAreOff(),
		);
	} catch (error) {
		// No diff carries the misplaced extensions now, so the error lists them:
		// an expression that names the declared schema of one is a possible cause.
		if (live !== undefined && error instanceof Error) {
			const misplaced = misplacedExtensionDetails(desired, live);
			if (misplaced.length > 0) {
				error.message += `\nThis comparison also found extensions outside their declared schema. SQL that names the schema of an extension must name the one it is installed in.`;
				for (const details of misplaced)
					error.message += `\n${escapeDiagnosticText(details)}`;
			}
		}
		throw error;
	}
}

async function compareLiveSchema(
	adapter: PgAdapter,
	desired: ModelIR,
	options: ComparePgDatabaseSchemaOptions,
	onIntrospected: (model: ModelIR) => void,
	groupExpressions: boolean,
): Promise<SchemaDiff> {
	if (typeof options?.schema !== 'string' || options.schema.length === 0)
		throw new PgPhysicalModelInputError('schema');
	assertModelTarget(desired, options.schema);
	const physicalDesired =
		options?.physicalIndexModel ??
		(options?.dbCasing === undefined
			? undefined
			: createPgPhysicalModel({
					mode: 'logical',
					model: desired,
					schema: options.schema,
					dbCasing: options.dbCasing,
				}));
	const desiredModel =
		options?.physicalIndexModel === undefined
			? (physicalDesired?.model ?? desired)
			: desired;
	const declaredSequenceNames =
		options?.declaredSequenceNames ??
		(physicalDesired === undefined
			? undefined
			: declaredSequenceNamesFromInventory(physicalDesired.inventory));
	const rawDatabaseModel = await adapter.introspect(
		toIntrospectionOptions(options),
	);
	onIntrospected(rawDatabaseModel);
	const observedIndexInventory = observedPgIndexes(rawDatabaseModel);
	const observedLookupKeys = new Set<string>();
	for (const fact of observedIndexInventory?.indexes.values() ?? []) {
		if (fact.automatic && fact.keyColumn !== null)
			observedLookupKeys.add(pgIndexAddressKey(fact.table, fact.keyColumn));
	}
	const retiringLookupTables: string[] = [];
	for (const [name, observed] of rawDatabaseModel.tables) {
		const desiredTable = desiredModel.tables.get(name);
		if (!desiredTable || observed.foreignKeys.length === 0) continue;
		const desiredFkColumns = new Set(
			desiredTable.foreignKeys.flatMap((fk) =>
				fk.columns.length === 1 ? fk.columns : [],
			),
		);
		if (
			observed.foreignKeys.some(
				(fk) =>
					fk.columns.length === 1 &&
					!desiredFkColumns.has(fk.columns[0]!) &&
					observedLookupKeys.has(pgIndexAddressKey(name, fk.columns[0]!)),
			)
		)
			retiringLookupTables.push(name);
	}
	const indexHistory = await lookupIndexHistory(
		{
			query: async (sql, parameters) => ({
				rows: await adapter.executeRaw<Record<string, unknown>>(
					sql,
					parameters,
				),
			}),
		},
		options.schema,
		options?.respectIndexLedger ? desiredModel : undefined,
		retiringLookupTables,
	);
	const managedIndexNames = options?.respectIndexLedger
		? new Set([...indexHistory.managed, ...(options.managedIndexNames ?? [])])
		: options?.managedIndexNames;
	for (const [physicalName, authoredName] of declaredSequenceNames ?? []) {
		if (
			physicalName !== authoredName &&
			rawDatabaseModel.sequences?.has(authoredName) === true &&
			rawDatabaseModel.sequences?.has(physicalName) !== true
		)
			throw new LegacySequenceNameError(
				authoredName,
				physicalName,
				options.schema,
			);
	}
	// Introspection is already in PostgreSQL spelling.  Route it through the
	// physical authority to claim its names without applying a naming plugin.
	const dbModel =
		options?.dbCasing === undefined
			? rawDatabaseModel
			: createPgPhysicalModel({
					mode: 'physical',
					model: rawDatabaseModel,
					schema: options.schema,
				}).model;
	const compareCheckConstraints = supportsDDLCheckConstraints(options);
	const useCanonicalizer = options?.canonicalizeExpressions ?? true;
	const rawExpressionSurfaces = new Set<string>();
	let hasRawIndexPredicateFallback = false;
	let rawIndexPredicateFallbackCause: unknown;
	const physicalOptions: ComparePgDatabaseSchemaOptions | undefined =
		physicalDesired === undefined
			? options
			: (() => {
					const { dbCasing: _dbCasing, ...remaining } = options ?? {};
					return remaining;
				})();
	const desiredIndexObservation = observedPgIndexes(desiredModel);
	const canonicalModels = useCanonicalizer
		? await canonicalizeLiveExpressions(
				adapter,
				desiredModel,
				dbModel,
				physicalOptions,
				rawExpressionSurfaces,
				(rawFallback, cause) => {
					hasRawIndexPredicateFallback = rawFallback;
					rawIndexPredicateFallbackCause = cause;
				},
				groupExpressions,
			)
		: {
				desired: desiredModel,
				database: dbModel,
				defaultOutcomes: [],
				indexPredicateOutcomes: [],
			};
	const desiredForCompare = canonicalModels.desired;
	if (desiredIndexObservation && desiredForCompare !== desiredModel) {
		Object.assign(desiredForCompare, {
			[pgIndexInventory]: desiredIndexObservation,
		});
	}
	const dbModelForCompare = canonicalModels.database;
	if (options?.requireExpressionCanonicalization) {
		if (useCanonicalizer) {
			assertStrictDefaultCanonicalization(
				canonicalModels.defaultOutcomes ?? [],
			);
			assertStrictIndexPredicateCanonicalization(
				canonicalModels.indexPredicateOutcomes ?? [],
			);
			assertNoUncanonicalizedLiveExpressionSurfaces(
				desiredForCompare,
				dbModelForCompare,
				compareCheckConstraints,
			);
		} else {
			assertNoRawLiveExpressionSurfaces(
				desiredForCompare,
				dbModelForCompare,
				compareCheckConstraints,
			);
		}
	}
	const provenIndexNames = useCanonicalizer
		? await proveRespelledIndexes(
				adapter,
				desiredForCompare,
				dbModelForCompare,
				options.schema,
			)
		: undefined;
	const comparedLive = useCanonicalizer
		? await withProvenPolicies(
				adapter,
				desiredForCompare,
				dbModelForCompare,
				options.schema,
			)
		: dbModelForCompare;
	let diff: SchemaDiff;
	try {
		// A live comparison: every live foreign key it examines needs its catalogue facts.
		const liveForeignKeyFacts = pgLiveForeignKeyFacts(rawDatabaseModel) ?? [];
		diff = compareSchemata(desiredForCompare, comparedLive, {
			...toCompareOptions(physicalOptions, {
				delegateExpressionCanonicalization:
					options?.requireExpressionCanonicalization === true &&
					!useCanonicalizer &&
					compareCheckConstraints,
			}),
			liveForeignKeyFacts,
			liveUniqueConstraints:
				observedPgConstraints(rawDatabaseModel)?.unique ?? [],
			desiredUniqueConstraints:
				observedPgConstraints(desiredModel)?.unique ?? [],
			liveKeyOptions: observedPgKeyOptions(rawDatabaseModel),
			desiredKeyOptions: observedPgKeyOptions(desiredModel),
			liveCheckColumns: observedPgCheckColumns(rawDatabaseModel),
			liveColumnUnique: observedPgColumnUnique(rawDatabaseModel),
			...(options?.skipExistingFkIndexCreates === undefined
				? {}
				: { skipExistingFkIndexCreates: options.skipExistingFkIndexCreates }),
			...(options?.tolerateAdoptedLookups === undefined
				? {}
				: { tolerateAdoptedLookups: options.tolerateAdoptedLookups }),
			...(options?.respectIndexLedger
				? {
						withdrawnIndexNames: new Set([
							...indexHistory.authored,
							...(options?.withdrawnIndexNames ?? []),
						]),
					}
				: {
						...(options?.withdrawnIndexNames === undefined
							? {}
							: { withdrawnIndexNames: options.withdrawnIndexNames }),
						retiredLookupAuthorship: indexHistory.authored,
					}),
			...(managedIndexNames === undefined ? {} : { managedIndexNames }),
			...(provenIndexNames === undefined ? {} : { provenIndexNames }),
			...(physicalDesired === undefined
				? {}
				: { physicalIndexModel: physicalDesired }),
			...(observedIndexInventory === undefined
				? {}
				: { observedIndexInventory }),
		});
	} catch (error) {
		if (
			error instanceof LegacySequenceNameError &&
			error.schema === undefined
		) {
			throw new LegacySequenceNameError(
				error.authoredName,
				error.databaseName,
				options.schema,
			);
		}
		throw error;
	}
	diff = withDeclaredTransitionDefaults(diff, desiredModel);
	assertNoRejectedIndexPredicates(
		canonicalModels.indexPredicateOutcomes ?? [],
		diff,
		options?.requireExpressionCanonicalization === true,
	);

	if (useCanonicalizer) {
		assertNoExpressionKeyedIndexPredicateExclusionWithCreate(diff, options);
	}

	if (
		useCanonicalizer &&
		(rawExpressionSurfaces.size > 0 || hasRawIndexPredicateFallback)
	) {
		assertNoFallbackUsesAddedEnumValue(
			diff,
			rawExpressionSurfaces,
			hasRawIndexPredicateFallback,
			options,
		);
	}

	if (useCanonicalizer && hasRawIndexPredicateFallback) {
		assertNoRawIndexPredicateFallbackWithCreate(
			diff,
			options,
			rawIndexPredicateFallbackCause,
		);
	}

	const partialAdditions = partialIndexAdditionNames(diff.changes);
	if (partialAdditions.size !== 0) {
		// A constraint or parent index can prevent a direct DROP INDEX. Read
		// only the live occupants of the names requested by this diff.
		const indexes = await adapter.executeRaw<PartialIndexNameOccupant>(
			`SELECT index_relation.relname AS name, owner.relname AS "table",
			        (EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
			                  WHERE c.conindid = index_relation.oid AND c.contype IN ('p', 'u', 'x'))
			         OR EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
			                     WHERE i.inhrelid = index_relation.oid)) AS "blocksDropIndex",
			        ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
			               WHERE a.attrelid = owner.oid AND a.attnum = ANY(index_meta.indkey)) AS columns
			   FROM pg_catalog.pg_class index_relation
			   JOIN pg_catalog.pg_namespace ns ON ns.oid = index_relation.relnamespace
			   JOIN pg_catalog.pg_index index_meta ON index_meta.indexrelid = index_relation.oid
			   JOIN pg_catalog.pg_class owner ON owner.oid = index_meta.indrelid
			  WHERE ns.nspname = $1 AND index_relation.relname = ANY($2::text[])`,
			[options.schema, [...new Set(partialAdditions.values())]],
		);
		for (const { blocksDropIndex } of indexes)
			requireServerBoolean(blocksDropIndex, 'comparing partial indexes');
		const changes = annotatePartialIndexNameConflicts(
			diff.changes,
			dbModelForCompare.tables,
			indexes,
		);
		diff = {
			...diff,
			changes,
			hasDestructive: changes.some((change) => change.destructive),
		};
	}
	diff = await verifyProtectedIndexPredicates(adapter, diff);
	canonicalDesiredModels.set(diff, desiredForCompare);

	if (options?.previouslyAppliedDiff !== undefined) {
		if (!useCanonicalizer) {
			assertNoRepeatedExpressionSurfaceDrift(
				options.previouslyAppliedDiff,
				diff,
			);
		} else if (rawExpressionSurfaces.size > 0) {
			assertNoRepeatedExpressionSurfaceDrift(
				options.previouslyAppliedDiff,
				diff,
				rawExpressionSurfaces,
			);
		}
	}

	return diff;
}

/** Prove that canonical deparsing used the same stored predicate as the inventory. */
async function verifyProtectedIndexPredicates(
	adapter: PgAdapter,
	diff: SchemaDiff,
): Promise<SchemaDiff> {
	const candidates = new Map<
		SchemaChange,
		{ fact: PgIndexFact; where: string }
	>();
	for (const change of diff.changes) {
		if (change.meta?.protectedIndexRemoval !== true) continue;
		const fact = change.meta.observedIndex as PgIndexFact | undefined;
		const index = change.meta.index as IndexIR | undefined;
		if (
			fact?.restorable &&
			fact.predicateTree !== undefined &&
			isEngineCanonicalIndex(index) &&
			index.where !== fact.predicate
		) {
			candidates.set(change, { fact, where: index.where });
		}
	}
	if (candidates.size === 0) return diff;
	const oids = [...candidates.values()].map(({ fact }) => fact.oid);
	const observations = await adapter.withScratchScope(async (scratch) => {
		await scratch.executeRaw('SET LOCAL search_path TO pg_catalog');
		return scratch.executeRaw<{
			oid: string;
			tableOid: string;
			predicateTree: string;
			predicate: string;
		}>(
			`SELECT indexrelid::text AS oid, indrelid::text AS "tableOid",
			        indpred::text AS "predicateTree", pg_get_expr(indpred, indrelid, false) AS predicate
			   FROM pg_catalog.pg_index
			  WHERE indexrelid = ANY($1::oid[]) AND indpred IS NOT NULL`,
			[oids],
		);
	});
	const byOid = new Map(
		observations.map((observation) => [observation.oid, observation]),
	);
	return {
		...diff,
		changes: diff.changes.map((change) => {
			const candidate = candidates.get(change);
			if (candidate === undefined) return change;
			const { fact, where } = candidate;
			const observed = byOid.get(fact.oid);
			if (
				observed?.tableOid !== fact.tableOid ||
				observed.predicateTree !== fact.predicateTree ||
				observed.predicate !== where
			)
				return change;
			return {
				...change,
				meta: { ...change.meta, observedIndex: { ...fact, predicate: where } },
			};
		}),
	};
}

function assertStrictDefaultCanonicalization(
	outcomes: readonly {
		readonly side: 'desired' | 'database';
		readonly table: string;
		readonly column: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
		readonly reason?: unknown;
	}[],
): void {
	const unavailable = outcomes.filter(
		(outcome) => outcome.status === 'unavailable',
	);
	if (unavailable.length > 0) {
		throw new ExpressionCanonicalizationUnavailableError(
			unavailable.map(
				(outcome) =>
					`${outcome.side}.${outcome.table}.${outcome.column}.DEFAULT`,
			),
		);
	}
	const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
	if (rejected !== undefined) {
		throw rejected.reason;
	}
}

function assertStrictIndexPredicateCanonicalization(
	outcomes: readonly {
		readonly side: 'desired' | 'database';
		readonly table: string;
		readonly index: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
		readonly reason?: unknown;
	}[],
): void {
	const unavailable = outcomes.filter(
		(outcome) => outcome.status === 'unavailable',
	);
	if (unavailable.length > 0) {
		throw new ExpressionCanonicalizationUnavailableError(
			unavailable.map(
				(outcome) =>
					`${outcome.side}.${outcome.table}.INDEX(${outcome.index}).WHERE`,
			),
		);
	}
}

/**
 * Address keys of the live indexes that have the definition of the declared
 * index of the same name, though the two are written differently: PostgreSQL
 * stores an expression with its casts and its own spacing, and leaves out a
 * default operator class. PostgreSQL builds the declared index on a temporary
 * copy of the table and the two definitions are compared. An index it cannot
 * build there, or that differs, is left to the comparison.
 */
async function proveRespelledIndexes(
	adapter: PgAdapter,
	desired: ModelIR,
	database: ModelIR,
	schema: string,
): Promise<ReadonlySet<string>> {
	const candidates = [...desired.tables].flatMap(([table, declared]) => {
		const live = new Map(
			database.tables.get(table)?.indexes.map((index) => [index.name, index]),
		);
		return declared.indexes.flatMap((expected) => {
			if (
				!expected.expressions?.length &&
				Object.keys(expected.opclass ?? {}).length === 0
			)
				return [];
			const name = indexReplacementKey(table, expected);
			const found = live.get(name);
			return found === undefined ||
				indexComparisonKey(found) === indexComparisonKey(expected)
				? []
				: [{ table, name, expected }];
		});
	});
	const proven = new Set<string>();
	if (candidates.length === 0) return proven;
	await adapter.withScratchScope(async (scratch) => {
		// Neither a read-only transaction nor a standby accepts a temporary table.
		const [session] = await scratch.executeRaw<{ temporary: boolean }>(
			"SELECT pg_catalog.has_database_privilege(pg_catalog.current_database(), 'TEMP') AND pg_catalog.current_setting('transaction_read_only') = 'off' AS temporary",
		);
		if (session?.temporary !== true) return;
		for (const { table, name, expected } of candidates)
			try {
				const same = await scratch.withScratchScope(async (scope) => {
					const refused: unknown[] = [];
					const answer = await pgIndexHasDefinitionInRolledBackScope(
						{
							query: async (sql, parameters) => {
								try {
									return {
										rows: await scope.executeRaw<Record<string, unknown>>(
											sql,
											parameters,
										),
									};
								} catch (error) {
									refused.push(error);
									throw error;
								}
							},
						},
						{ schema, table, name, expected },
					);
					// A scope that PostgreSQL left failed ends with the error that did it.
					if (refused.length > 0) throw refused[0];
					return answer;
				});
				if (same) proven.add(pgIndexAddressKey(table, name));
			} catch (error) {
				// PostgreSQL refused the definition or the copy of the table: nothing
				// is proven. Any other failure says nothing about the index.
				const code = (error as { readonly code?: unknown } | null)?.code;
				if (typeof code !== 'string' || !/^(?:0A|22|42)/.test(code))
					throw error;
			}
	});
	return proven;
}

async function canonicalizeLiveExpressions(
	adapter: PgAdapter,
	desired: ModelIR,
	dbModel: ModelIR,
	options: ComparePgDatabaseSchemaOptions | undefined,
	rawExpressionSurfaces: Set<string>,
	recordRawIndexPredicateFallback: (
		rawFallback: boolean,
		cause?: unknown,
	) => void,
	groupExpressions: boolean,
): Promise<{
	readonly desired: ModelIR;
	readonly database: ModelIR;
	readonly defaultOutcomes: readonly {
		readonly side: 'desired' | 'database';
		readonly table: string;
		readonly column: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
		readonly reason?: unknown;
	}[];
	readonly indexPredicateOutcomes: readonly {
		readonly side: 'desired' | 'database';
		readonly table: string;
		readonly index: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
		readonly reason?: unknown;
		readonly unavailableCause?: 'infrastructure' | 'expression-keyed';
	}[];
}> {
	const canonicalizerOptions = toCanonicalizerOptions(
		options,
		rawExpressionSurfaces,
	);
	try {
		const canonicalModels = await adapter.withScratchScope((scratch) =>
			canonicalizeExpressionSurfaces(
				scratch,
				desired,
				dbModel,
				canonicalizerOptions,
				groupExpressions,
			),
		);
		recordRawDefaultExpressionSurfaces(
			rawExpressionSurfaces,
			canonicalModels.defaultOutcomes ?? [],
		);
		const rawFallback = rawIndexPredicateFallbackOutcome(
			canonicalModels.indexPredicateOutcomes ?? [],
		);
		recordRawIndexPredicateFallback(
			rawFallback !== undefined,
			rawFallback?.reason,
		);
		return canonicalModels;
	} catch (error) {
		if (
			options?.requireExpressionCanonicalization === true ||
			!isExpressionCanonicalizationInfrastructureUnavailableError(error)
		) {
			throw error;
		}
		const fallback = fallbackToRawExpressionComparison(
			desired,
			dbModel,
			error,
			canonicalizerOptions,
		);
		recordRawDefaultExpressionSurfaces(
			rawExpressionSurfaces,
			fallback.defaultOutcomes ?? [],
		);
		const rawFallback = rawIndexPredicateFallbackOutcome(
			fallback.indexPredicateOutcomes ?? [],
		);
		recordRawIndexPredicateFallback(
			rawFallback !== undefined,
			rawFallback?.reason,
		);
		return fallback;
	}
}

function assertNoUncanonicalizedLiveExpressionSurfaces(
	desired: ModelIR,
	dbModel: ModelIR,
	includeCheckConstraints: boolean,
): void {
	const surfaces = [
		...collectExpressionSurfaces('schema', desired, {
			includeColumnDefaults: false,
			includeCheckConstraints: false,
			includeIndexPredicates: false,
		}),
		...collectExpressionSurfaces('database', dbModel, {
			includeColumnDefaults: false,
			includeCheckConstraints: false,
			includeIndexPredicates: false,
		}),
		...collectDatabaseOnlyExpressionSurfaces(
			desired,
			dbModel,
			includeCheckConstraints,
		),
	];
	if (surfaces.length > 0) {
		throw new ExpressionCanonicalizationUnavailableError(surfaces);
	}
}

function collectDatabaseOnlyExpressionSurfaces(
	desired: ModelIR,
	dbModel: ModelIR,
	includeCheckConstraints: boolean,
): string[] {
	const desiredTables = new Map(
		[...desired.tables.values()].map((table) => [table.name, table]),
	);
	const surfaces: string[] = [];

	for (const dbTable of dbModel.tables.values()) {
		const desiredTable = desiredTables.get(dbTable.name);
		if (!includeCheckConstraints) continue;
		const desiredChecks = new Set(
			(desiredTable?.checkConstraints ?? []).map((check) =>
				getCheckConstraintDatabaseName(check),
			),
		);
		for (const dbCheck of dbTable.checkConstraints ?? []) {
			if (!desiredChecks.has(dbCheck.name)) {
				surfaces.push(`database.${dbTable.name}.CHECK(${dbCheck.name})`);
			}
		}
	}

	return surfaces;
}

function assertNoRawLiveExpressionSurfaces(
	desired: ModelIR,
	dbModel: ModelIR,
	includeCheckConstraints: boolean,
): void {
	const surfaces = [
		...collectExpressionSurfaces('schema', desired, {
			includeCheckConstraints,
		}),
		...collectExpressionSurfaces('database', dbModel, {
			includeCheckConstraints,
		}),
	];
	if (surfaces.length > 0) {
		throw new ExpressionCanonicalizationUnavailableError(surfaces);
	}
}

export function assertNoRepeatedExpressionSurfaceDrift(
	previouslyAppliedDiff: SchemaDiff,
	currentDiff: SchemaDiff,
	rawExpressionSurfaces?: ReadonlySet<string>,
): void {
	const previousDrifts = collectCheckExpressionDrifts(previouslyAppliedDiff);
	if (previousDrifts.size === 0) return;

	for (const [key, current] of collectCheckExpressionDrifts(currentDiff)) {
		if (
			rawExpressionSurfaces !== undefined &&
			!rawExpressionSurfaces.has(key)
		) {
			continue;
		}
		const previous = previousDrifts.get(key);
		if (
			previous !== undefined &&
			previous.desiredExpressionHash === current.desiredExpressionHash &&
			previous.databaseExpressionHash === current.databaseExpressionHash
		) {
			throw new NonConvergentSchemaDiffError(
				current.kind === 'column_default'
					? {
							kind: 'column_default',
							table: current.table,
							column: current.name,
						}
					: {
							kind: 'check_constraint',
							table: current.table,
							constraint: current.name,
						},
				current.desiredExpressionHash,
				current.databaseExpressionHash,
			);
		}
	}
}

interface ExpressionSurfaceDrift {
	readonly kind: 'check_constraint' | 'column_default';
	readonly table: string;
	readonly name: string;
	readonly desiredExpressionHash: string;
	readonly databaseExpressionHash: string;
}

function collectCheckExpressionDrifts(
	diff: SchemaDiff,
): Map<string, ExpressionSurfaceDrift> {
	const dropped = new Map<string, string>();
	const drifts = new Map<string, ExpressionSurfaceDrift>();

	for (const change of diff.changes) {
		if (change.kind === 'drop_check_constraint') {
			const check = checkFromChange(change);
			if (check === undefined) continue;
			dropped.set(
				driftKey('check_constraint', change.table, check.name),
				check.expression,
			);
			continue;
		}

		if (change.kind === 'add_check_constraint') {
			const check = checkFromChange(change);
			if (check === undefined) continue;
			const key = driftKey('check_constraint', change.table, check.name);
			const databaseExpression = dropped.get(key);
			if (databaseExpression === undefined) continue;
			drifts.set(key, {
				kind: 'check_constraint',
				table: change.table,
				name: check.name,
				desiredExpressionHash: hashExpression(check.expression),
				databaseExpressionHash: hashExpression(databaseExpression),
			});
		}

		if (change.kind === 'alter_column_default' && change.column !== undefined) {
			const key = driftKey('column_default', change.table, change.column);
			drifts.set(key, {
				kind: 'column_default',
				table: change.table,
				name: change.column,
				desiredExpressionHash: hashExpression(
					defaultFromChange(change.meta?.default),
				),
				databaseExpressionHash: hashExpression(
					defaultFromChange(change.meta?.oldDefault),
				),
			});
		}
	}

	return drifts;
}

function checkFromChange(change: SchemaChange): CheckConstraintIR | undefined {
	const check = change.meta?.check as CheckConstraintIR | undefined;
	if (
		check === undefined ||
		typeof check.name !== 'string' ||
		typeof check.expression !== 'string'
	) {
		return undefined;
	}
	return check;
}

function defaultFromChange(value: unknown): unknown {
	return value;
}

function hashExpression(expression: unknown): string {
	const representation =
		typeof expression === 'object' &&
		expression !== null &&
		'sql' in expression &&
		typeof (expression as Record<string, unknown>).sql === 'string'
			? {
					kind: 'sql_fragment',
					sql: (expression as Record<string, string>).sql,
				}
			: { kind: 'scalar', type: typeof expression, value: expression };
	return createHash('sha256')
		.update(JSON.stringify(representation))
		.digest('hex');
}

function driftKey(
	kind: 'check_constraint' | 'column_default',
	table: string,
	name: string,
): string {
	return JSON.stringify([kind, table, name]);
}

/**
 * A rejected predicate is terminal. Added enum values are reported only as
 * candidates: labels are display diagnostics, never a desired-to-database key
 * or evidence inferred by parsing predicate SQL.
 */
function assertNoRejectedIndexPredicates(
	outcomes: readonly {
		readonly side: 'desired' | 'database';
		readonly table: string;
		readonly index: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
		readonly reason?: unknown;
	}[],
	diff: SchemaDiff,
	strict: boolean,
): void {
	const rejected = outcomes.filter(
		(outcome) =>
			outcome.status === 'rejected' &&
			(strict ||
				!(
					outcome.side === 'database' &&
					diff.changes.some(
						(change) =>
							change.kind === 'drop_index' &&
							change.table === outcome.table &&
							change.meta?.protectedIndexRemoval === true &&
							(change.meta.index as IndexIR).name === outcome.index,
					)
				)),
	);
	if (rejected.length === 0) return;

	throw new IndexPredicateCanonicalizationError(
		rejected,
		collectAddedEnumValues(diff),
	);
}

function assertNoFallbackUsesAddedEnumValue(
	diff: SchemaDiff,
	rawExpressionSurfaces: ReadonlySet<string>,
	hasRawIndexPredicateFallback: boolean,
	options: ComparePgDatabaseSchemaOptions | undefined,
): void {
	const addedEnumValues = collectAddedEnumValues(diff);
	if (addedEnumValues.length === 0) return;

	for (const change of diff.changes) {
		if (change.kind === 'add_check_constraint') {
			const check = checkFromChange(change);
			if (check === undefined) continue;
			if (
				rawExpressionSurfaces.has(
					driftKey('check_constraint', change.table, check.name),
				)
			) {
				throw new CheckConstraintNewEnumValueError(
					change.table,
					check.name,
					addedEnumValues,
				);
			}
		}
	}

	if (
		hasRawIndexPredicateFallback &&
		hasEmittedPredicateBearingCreateIndex(diff, options)
	) {
		throw new PartialIndexPredicateNewEnumValueError(addedEnumValues);
	}
}

function assertNoExpressionKeyedIndexPredicateExclusionWithCreate(
	diff: SchemaDiff,
	options: ComparePgDatabaseSchemaOptions | undefined,
): void {
	const changes = diff.changes.filter((change) => {
		if (change.kind !== 'create_index' && change.kind !== 'drop_index') {
			return false;
		}
		const index = change.meta?.index as IndexIR | undefined;
		return (
			index !== undefined &&
			index.where !== undefined &&
			(index.expressions?.length ?? 0) > 0
		);
	});
	if (changes.length === 0) return;
	if (!hasEmittedPredicateBearingCreateIndex({ ...diff, changes }, options)) {
		return;
	}
	throw new ExpressionKeyedIndexPredicateCanonicalizationUnsupportedError(
		changes.map((change) => {
			const index = change.meta?.index as IndexIR;
			return {
				side: change.kind === 'create_index' ? 'desired' : 'database',
				table: change.table,
				index: index.name ?? `<unnamed:${index.columns.join(',')}>`,
			};
		}),
	);
}

/**
 * A canonical default is written for the live column type. A column that leaves
 * an enum takes its declared default instead, or it would still use the enum.
 */
function withDeclaredTransitionDefaults(
	diff: SchemaDiff,
	declared: ModelIR,
): SchemaDiff {
	return {
		...diff,
		changes: diff.changes.map((change) => {
			const transitions = change.meta?.columnTransitions as
				| readonly EnumColumnTransition[]
				| undefined;
			if (change.kind !== 'drop_enum' || !transitions?.length) return change;
			return {
				...change,
				meta: {
					...change.meta,
					columnTransitions: transitions.map((transition) => ({
						...transition,
						column:
							declared.tables
								.get(transition.table)
								?.columns.find(({ name }) => name === transition.column.name) ??
							transition.column,
					})),
				},
			};
		}),
	};
}

function assertNoRawIndexPredicateFallbackWithCreate(
	diff: SchemaDiff,
	options: ComparePgDatabaseSchemaOptions | undefined,
	cause: unknown,
): void {
	if (hasEmittedPredicateBearingCreateIndex(diff, options)) {
		throw new RawIndexPredicateFallbackError(cause);
	}
}

/** True when UP or DOWN SQL emits a partial-index CREATE statement. */
function hasEmittedPredicateBearingCreateIndex(
	diff: SchemaDiff,
	options: ComparePgDatabaseSchemaOptions | undefined,
): boolean {
	const migrationOptions = {
		...(options?.schema === undefined ? {} : { schemaName: options.schema }),
		...(options?.dialectCapabilities === undefined
			? {}
			: { dialectCapabilities: options.dialectCapabilities }),
	};
	const inspected = {
		...diff,
		changes: diff.changes.filter(
			(change) =>
				// They emit no index, and rendering a PERIOD one is refused.
				change.kind !== 'alter_foreign_key' &&
				change.kind !== 'add_foreign_key' &&
				!needsDataMigration(change) &&
				change.kind !== 'policy_roles_undeclared' &&
				change.meta?.protectedIndexRemoval !== true &&
				change.meta?.unsafePartitionIndexCreation !== true &&
				change.meta?.lookupDependentColumnRemoval === undefined &&
				change.meta?.lookupReplacementNameConflict !== true,
		),
	};
	const render = (changes: readonly SchemaChange[]) => [
		...generateMigrationSQL({ ...inspected, changes }, migrationOptions),
		...generateDownSQL({ ...inspected, changes }, migrationOptions),
	];
	// The whole diff keeps its rendering refusals. Only index changes are read:
	// another statement can carry the same words inside a name.
	render(inspected.changes);
	return render(
		inspected.changes.filter(
			({ kind }) => kind === 'create_index' || kind === 'drop_index',
		),
	).some((statement) =>
		/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[\s\S]*\bWHERE\b/iu.test(statement),
	);
}

function collectAddedEnumValues(diff: SchemaDiff): AddedEnumValue[] {
	const added: AddedEnumValue[] = [];
	for (const change of diff.changes) {
		if (change.kind !== 'alter_enum_add_value') continue;
		const enumDef = change.meta?.enum as EnumIR | undefined;
		const value = change.meta?.value;
		if (enumDef === undefined || typeof value !== 'string') continue;
		added.push({ enumName: formatEnumName(enumDef), value });
	}
	return added;
}

function formatEnumName(enumDef: EnumIR): string {
	return enumDef.schema !== undefined
		? `${enumDef.schema}.${enumDef.name}`
		: enumDef.name;
}

function toIntrospectionOptions(
	options: ComparePgDatabaseSchemaOptions,
): IntrospectionOptions {
	return { schema: options.schema, allColumns: true };
}

function supportsDDLCheckConstraints(
	options: ComparePgDatabaseSchemaOptions | undefined,
): boolean {
	const caps = options?.dialectCapabilities;
	return caps === undefined || caps.supportsDDLCheckConstraints === true;
}

function toCanonicalizerOptions(
	options: ComparePgDatabaseSchemaOptions | undefined,
	rawExpressionSurfaces: Set<string>,
): CanonicalizeExpressionSurfacesOptions {
	return {
		...(options?.schema !== undefined ? { schemaName: options.schema } : {}),
		...(options?.requireExpressionCanonicalization !== undefined
			? { requireCanonicalization: options.requireExpressionCanonicalization }
			: {}),
		...(options?.dialectCapabilities !== undefined
			? { dialectCapabilities: options.dialectCapabilities }
			: {}),
		canonicalizeCheckConstraints: supportsDDLCheckConstraints(options),
		onWarning: (warning) => {
			if (warning.kind === 'check_constraint') {
				recordRawCheckExpressionSurface(rawExpressionSurfaces, warning);
			}
			const onStructuredWarning = options?.onExpressionCanonicalizationWarning;
			onStructuredWarning?.(warning);
			if (options?.onWarning !== undefined) {
				options.onWarning(warning.message);
			} else if (onStructuredWarning === undefined) {
				emitWarning(`Warning: ${warning.message}`);
			}
		},
	};
}

function recordRawDefaultExpressionSurfaces(
	rawExpressionSurfaces: Set<string>,
	outcomes: readonly {
		readonly side: 'desired' | 'database';
		readonly table: string;
		readonly column: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
	}[],
): void {
	for (const outcome of outcomes) {
		if (outcome.status !== 'canonicalised') {
			rawExpressionSurfaces.add(
				driftKey('column_default', outcome.table, outcome.column),
			);
		}
	}
}

function rawIndexPredicateFallbackOutcome(
	outcomes: readonly {
		readonly table: string;
		readonly index: string;
		readonly status: 'canonicalised' | 'unavailable' | 'rejected';
		readonly unavailableCause?: 'infrastructure' | 'expression-keyed';
		readonly reason?: unknown;
	}[],
):
	| {
			readonly table: string;
			readonly index: string;
			readonly status: 'canonicalised' | 'unavailable' | 'rejected';
			readonly unavailableCause?: 'infrastructure' | 'expression-keyed';
			readonly reason?: unknown;
	  }
	| undefined {
	return outcomes.find(
		(outcome) =>
			outcome.status === 'unavailable' &&
			outcome.unavailableCause !== 'expression-keyed',
	);
}

function recordRawCheckExpressionSurface(
	rawExpressionSurfaces: Set<string>,
	warning: CheckConstraintCanonicalizationWarning,
): void {
	rawExpressionSurfaces.add(
		driftKey(warning.kind, warning.table, warning.name),
	);
}

function toCompareOptions(
	options: ComparePgDatabaseSchemaOptions | undefined,
	strictness: {
		readonly delegateExpressionCanonicalization: boolean;
	},
): CompareSchemataOptions {
	return {
		...(options?.schema !== undefined ? { schema: options.schema } : {}),
		...(options?.dialectCapabilities !== undefined
			? { dialectCapabilities: options.dialectCapabilities }
			: {}),
		...(options?.ignoreUnmanagedExtensions !== undefined
			? { ignoreUnmanagedExtensions: options.ignoreUnmanagedExtensions }
			: {}),
		...(strictness.delegateExpressionCanonicalization
			? {
					requireExpressionCanonicalization: true,
				}
			: {}),
	};
}
