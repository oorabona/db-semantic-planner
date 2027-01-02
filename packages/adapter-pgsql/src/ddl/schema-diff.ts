/**
 * Schema Comparison Engine (DDL-PROV Block 1)
 *
 * Compares two ModelIRs (schema definition vs database state)
 * and produces a structured diff of changes needed.
 *
 * @module schema-diff
 */

import {
	assertDeclaredEnumMapIdentity,
	readForeignKeyName,
	recordForeignKeyName,
	validateSchemaIndexOptions,
} from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ColumnIR,
	DbCasing,
	DialectCapabilities,
	EnumIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import type {
	ColumnDefaultFact,
	PartitionIR,
	TableCatalogIR,
} from '@dbsp/types/internal';
import { assertNoCheckConstraintNameCollisions } from '../check-constraint-name.js';
import { splitCheckConstraintState } from '../check-expression.js';
import {
	columnDbTypesDiffer,
	dbTypesEqual,
	emitsLiveBuiltInType,
	enumReferenceKind,
	pgBuiltInTypeFamily,
	renderColumnDbType,
	spellingAdvice,
} from '../db-type.js';
import { identityNaming, type NamingPlugin } from '../naming-plugin.js';
import {
	isPgAutomaticIndexName,
	isPlainFkLookup,
	observedPgIndexes,
	type PgAutomaticIndex,
	type PgIndexFact,
	type PgIndexInventory,
	pgIndexAddressKey,
} from '../physical-model/automatic-indexes.js';
import {
	assertPgComputedNamesAreFree,
	logicalIndexSources,
	type PgPhysicalModel,
	pgForeignKeyName,
	pgIndexName,
	pgPrimaryKeyName,
	pgUniqueConstraintName,
	resolvePgAutomaticIndexes,
} from '../physical-model/index.js';
import {
	declaredPgUniqueConstraints,
	observedPgCheckColumns,
	observedPgColumnUnique,
	observedPgConstraints,
	observedPgKeyOptions,
	type PgObservedCheckColumns,
	type PgObservedKeyOptions,
	type PgObservedUniqueConstraint,
} from '../physical-model/observed-constraints.js';
import { rowSecurityChanges } from '../row-security.js';
import {
	defaultFactsOf,
	isLiveGeneratedDefault,
	sameDefaultByFact,
	sequenceOfDefault,
} from '../schema-binding.js';
import {
	LegacySequenceNameError,
	physicalizeDeclaredSequences,
} from '../sequence-name.js';
import { escapeDiagnosticText, validateIdentifier } from '../validate.js';
import { canGenerateCreateIndex } from './ddl-generator.js';
import { servesFkLookup } from './fk-index-coverage.js';
import {
	foreignKeyDifference,
	foreignKeyLabel,
} from './foreign-key-definition.js';
import {
	normalizeOptionalBoolean,
	normalizeSequenceInteger,
} from './generated-source-normalizers.js';
import {
	canonicalColumnSet,
	isQualifyingUniqueIndex,
	sameColumnSet,
} from './key-column-set.js';
import {
	addUniqueConstraintChange,
	compareUniqueConstraints,
	declaredCopyMismatch,
	desiredUniqueConstraints,
	uniqueConstraintAddress,
	uniqueConstraintCopies,
	uniqueConstraintForChange,
	uniqueIndexHolds,
	uniqueIndexMismatch,
} from './unique-constraint.js';

// ============================================================================
// Types
// ============================================================================

export type ChangeKind =
	// Tables
	| 'create_table'
	| 'drop_table'
	| 'readdress_table'
	// Diagnostic-only: needs a data migration, refuses to render
	| 'partition_change'
	// Diagnostic-only: left in place, renders no SQL
	| 'undeclared_partition'
	// Columns
	| 'add_column'
	| 'drop_column'
	| 'alter_column_type'
	| 'alter_column_nullable'
	| 'alter_column_default'
	| 'alter_column_unique'
	| 'alter_column_auto_increment'
	// Constraints
	| 'add_primary_key'
	| 'drop_primary_key'
	| 'add_foreign_key'
	| 'drop_foreign_key'
	| 'alter_foreign_key'
	| 'validate_constraint'
	// Diagnostic-only: they render no SQL. A managed run refuses the first and
	// ignores the second.
	| 'foreign_key_not_enforced'
	| 'foreign_key_name_mismatch'
	// Diagnostic-only: the name of the key to add is not free
	| 'foreign_key_name_taken'
	// Diagnostic-only: several keys that differ could be the declared one
	| 'foreign_key_ambiguous'
	// Diagnostic-only: a live temporal key, which a schema cannot declare
	| 'undeclared_temporal_foreign_key'
	// Indexes
	| 'create_index'
	| 'drop_index'
	// CHECK constraints
	| 'add_check_constraint'
	| 'drop_check_constraint'
	// UNIQUE constraints over several columns; the mismatch is diagnostic-only
	| 'add_unique_constraint'
	| 'drop_unique_constraint'
	| 'unique_constraint_mismatch'
	// Diagnostic-only: a primary key, or a UNIQUE constraint on one column, has
	// options that a schema cannot declare. A managed run ignores it.
	| 'key_option_mismatch'
	// ENUM types
	| 'create_enum'
	| 'alter_enum_add_value'
	| 'drop_enum'
	// Diagnostic-only: need a data migration, refuse to render
	| 'enum_value_removal'
	| 'enum_value_order'
	// Column enhancements
	| 'alter_column_collation'
	| 'alter_column_identity'
	// Comments
	| 'add_comment'
	| 'drop_comment'
	// Extensions
	| 'create_extension'
	| 'drop_extension'
	// Diagnostic only: installed in another schema than the declared one
	| 'extension_schema_mismatch'
	// Sequences
	| 'create_sequence'
	| 'alter_sequence'
	| 'drop_sequence'
	// Row-Level Security
	| 'enable_rls'
	| 'disable_rls'
	| 'create_policy'
	| 'drop_policy'
	// Diagnostic-only: the live policy is limited to roles that the schema does not declare
	| 'policy_roles_undeclared';

export interface SchemaChange {
	readonly kind: ChangeKind;
	readonly table: string;
	readonly column?: string;
	readonly destructive: boolean;
	readonly details: string;
	/** Additional metadata for SQL generation */
	readonly meta?: Readonly<Record<string, unknown>>;
}

export interface DiffSummary {
	readonly tables: { readonly added: number; readonly dropped: number };
	readonly columns: {
		readonly added: number;
		readonly dropped: number;
		readonly altered: number;
	};
	readonly indexes: { readonly added: number; readonly dropped: number };
	readonly constraints: {
		readonly added: number;
		readonly dropped: number;
		readonly altered: number;
	};
}

export interface SchemaDiff {
	readonly changes: readonly SchemaChange[];
	readonly hasDestructive: boolean;
	readonly summary: DiffSummary;
	/**
	 * What the comparison consumed: the live foreign key and index each declaration matched. A pair carries the live
	 * foreign key's catalogue facts (`liveFacts`) only in a live comparison. A live comparison's index pairs feed
	 * converge's refusal of a declared index whose live index is not valid; a hand-built diff carries none.
	 */
	readonly matches?: SchemaDiffMatches;
}

export interface SchemaDiffMatches {
	readonly foreignKeys: readonly {
		readonly table: string;
		readonly declared: ForeignKeyIR;
		readonly live: ForeignKeyIR;
		readonly liveFacts?: LiveForeignKeyFact;
	}[];
	readonly indexes: readonly {
		readonly table: string;
		readonly declared: IndexIR;
		readonly live: IndexIR;
	}[];
}

// ============================================================================
// Options
// ============================================================================

/** Catalogue facts of a live foreign key, read beside the introspected IR. */
export interface LiveForeignKeyFact {
	readonly table: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly references: {
		readonly schema?: string;
		readonly table: string;
		readonly columns: readonly string[];
	};
	readonly notValid: boolean;
	readonly notEnforced: boolean;
	/**
	 * Whether the key is temporal (`PERIOD`). Introspection always states this
	 * field and the ones below. Without one of them, a removal cannot be reversed.
	 */
	readonly period?: boolean;
	readonly deferrable?: boolean;
	readonly initiallyDeferred?: boolean;
	readonly matchFull?: boolean;
	readonly deleteColumnList?: boolean;
}

/** The catalogue state of the foreign key a change drops, alters or validates, kept in `meta.live`. */
export interface LiveForeignKeyState {
	/** The constraint name in the catalogue. */
	readonly name: string;
	readonly period: boolean;
	/** The live definition; absent when dbsp cannot restore the constraint. */
	readonly restore?: ForeignKeyIR;
}

export interface CompareSchemataOptions {
	readonly physicalIndexModel?: PgPhysicalModel;
	readonly observedIndexInventory?: PgIndexInventory;
	readonly skipExistingFkIndexCreates?: boolean;
	readonly tolerateAdoptedLookups?: ReadonlySet<string>;
	readonly withdrawnIndexNames?: ReadonlySet<string>;
	readonly retiredLookupAuthorship?: ReadonlySet<string>;
	readonly managedIndexNames?: ReadonlySet<string>;
	/**
	 * Address keys of the live indexes that PostgreSQL showed to have the
	 * definition of the declared index of the same name, whatever its spelling.
	 */
	readonly provenIndexNames?: ReadonlySet<string>;
	/** Internal compatibility metadata; public physical-model comparison owns schema. */
	readonly schema?: string;
	/**
	 * Facts of the live foreign keys, from the introspection's catalogue read. Present makes the comparison live:
	 * every live foreign key it examines must then have its fact.
	 */
	readonly liveForeignKeyFacts?: readonly LiveForeignKeyFact[];
	/**
	 * The live UNIQUE constraints over several columns, when `db` is a copy that lost those of its introspection.
	 */
	readonly liveUniqueConstraints?: readonly PgObservedUniqueConstraint[];
	/** The same for `schema`, when it is a copy of an introspected model. */
	readonly desiredUniqueConstraints?: readonly PgObservedUniqueConstraint[];
	/** The options of the live keys, when `db` is a copy that lost those of its introspection. */
	readonly liveKeyOptions?: readonly PgObservedKeyOptions[];
	/** The same for `schema`, when it is a copy of an introspected model. */
	readonly desiredKeyOptions?: readonly PgObservedKeyOptions[];
	/** The columns of the live CHECK constraints, when `db` is a copy that lost those of its introspection. */
	readonly liveCheckColumns?: readonly PgObservedCheckColumns[];
	/** The live UNIQUE constraints on one column, for the same reason. */
	readonly liveColumnUnique?: readonly PgObservedUniqueConstraint[];
	/** Internal callers must already pass physical names; this value is ignored. */
	dbCasing?: DbCasing;
	/** Authored standalone-sequence names retained by the physical-model boundary. */
	readonly declaredSequenceNames?: ReadonlyMap<string, string>;
	/** Dialect capabilities — comparisons for unsupported features will be skipped */
	readonly dialectCapabilities?: DialectCapabilities;
	/**
	 * When extension comparison is enabled, defaults to `true` and preserves
	 * installed extensions absent from the model. Pass `false` to emit destructive
	 * `drop_extension` changes for those extensions. Missing declared extensions
	 * still produce `create_extension` changes. PostgreSQL introspection and
	 * physical models exclude the implicit `plpgsql` extension.
	 */
	readonly ignoreUnmanagedExtensions?: boolean;
	/**
	 * Strict compile-only mode for callers that require convergence guarantees.
	 *
	 * `compareSchemata()` is intentionally pure and cannot ask PostgreSQL to
	 * canonicalise raw-SQL expression surfaces. By default it keeps the historic
	 * best-effort verbatim comparison for column defaults, CHECK expressions,
	 * partial-index predicates, and index expressions. Set this flag to throw when either model
	 * contains one of those surfaces so a caller cannot accidentally rely on a
	 * compile-only diff for a convergence-sensitive check.
	 *
	 * Live PostgreSQL callers should use `comparePgDatabaseSchema()`, which
	 * canonicalises CHECK constraint expressions, column defaults, and partial-index predicates before calling this function.
	 * Under that live mode, each side is canonicalised independently; rejected
	 * predicates refuse the migration and infrastructure fallback uses both raw
	 * models. This does not prove
	 * that the resulting migration is executable.
	 * Index expressions are not canonicalised by the live helper and are rejected
	 * there when this strict flag is set.
	 */
	readonly requireExpressionCanonicalization?: boolean;
}

export class ExpressionCanonicalizationUnavailableError extends Error {
	constructor(public readonly surfaces: readonly string[]) {
		super(
			`Strict expression canonicalization was requested, but ${surfaces.length} raw SQL ` +
				'expression surfaces could not all be canonicalized. compareSchemata() is ' +
				'compile-only and cannot ask PostgreSQL to canonicalise CHECK constraints or ' +
				'column defaults, and partial-index predicates. comparePgDatabaseSchema() canonicalises those surfaces ' +
				'live; under a live diff, this error means PostgreSQL could not canonicalise at least one ' +
				'listed surface. Index expressions are not covered by the ' +
				'live canonicalizer. Omit ' +
				'requireExpressionCanonicalization for best-effort raw string comparison. ' +
				`Surfaces: ${surfaces.map(escapeDiagnosticText).join(', ')}.`,
		);
		this.name = 'ExpressionCanonicalizationUnavailableError';
	}
}

export type ReferencedKeyKind =
	| 'unique_index'
	| 'primary_key'
	| 'column_unique'
	| 'unique_constraint';

export interface ReferencedKeyRemovalConflict {
	readonly keyKind: ReferencedKeyKind;
	readonly table: string;
	readonly keyColumns: readonly string[];
	readonly keyName?: string;
	readonly referencingTable: string;
	readonly foreignKeyColumns: readonly string[];
	/** The foreign key is not in the database: the same diff adds it. */
	readonly foreignKeyAdded?: true;
}

/**
 * Refusal raised when executable UP SQL would remove a key a foreign key may
 * depend on. Only foreign keys visible in the compared model are detected, so
 * a single-schema comparison cannot see a foreign key whose source table is in
 * another schema. A hand-built `SchemaDiff` without the comparison annotation
 * is not covered.
 */
export class ReferencedKeyRemovalError extends Error {
	constructor(
		public readonly conflicts: readonly ReferencedKeyRemovalConflict[],
	) {
		super(conflicts.map(formatReferencedKeyRemovalConflict).join('\n'));
		this.name = 'ReferencedKeyRemovalError';
	}
}

/** Whether a change can only be made by a data migration the caller writes. */
/** Labels as PostgreSQL writes literals, so that each label keeps its boundaries. */
function labelList(labels: readonly string[]): string {
	return labels.map((label) => `'${label.replaceAll("'", "''")}'`).join(', ');
}

export function needsDataMigration({ kind }: SchemaChange): boolean {
	return (
		kind === 'partition_change' ||
		kind === 'enum_value_removal' ||
		kind === 'enum_value_order'
	);
}

/**
 * Refusal raised when UP or DOWN SQL is rendered from a diff with a change that
 * only a hand-written data migration can make.
 */
export class DataMigrationRequiredError extends Error {
	constructor(public readonly changes: readonly SchemaChange[]) {
		super(
			`${changes.map(({ details }) => details).join('\n')}\nWrite this data migration by hand, or pass includeDestructive: false to render the rest of the diff without its removals.`,
		);
		this.name = 'DataMigrationRequiredError';
	}
}

/**
 * Refusal raised when UP or DOWN SQL is rendered from a diff where a live policy
 * is limited to roles and the schema declares none for it.
 */
export class PolicyRolesUndeclaredError extends Error {
	constructor(public readonly changes: readonly SchemaChange[]) {
		super(
			`${changes.map(({ details }) => details).join('\n')}\nOr pass includeDestructive: false to leave the policy as it is.`,
		);
		this.name = 'PolicyRolesUndeclaredError';
	}
}

/** What a removed enum's rendering does to a declared column that uses it. */
export interface EnumColumnTransition {
	readonly table: string;
	/** The declared column. */
	readonly column: ColumnIR;
	readonly hasLiveDefault: boolean;
	/** Declared partitions whose column PostgreSQL converts with this one. */
	readonly partitions: readonly string[];
}

export class PgNamedForeignKeyPlanRefusal extends Error {
	constructor(
		readonly changes: readonly SchemaChange[],
		message: string,
	) {
		super(message);
		this.name = 'PgNamedForeignKeyPlanRefusal';
	}
}

// ============================================================================
// Comparison Engine
// ============================================================================

/**
 * Compare two ModelIRs and produce a structured diff.
 *
 * @param schema - The desired schema (from definition)
 * @param db - The current database state (from introspection)
 * @param options - Optional comparison settings (e.g. dbCasing)
 * @returns SchemaDiff for the objects managed by the comparison policy
 */
/**
 * A view or a foreign table that inherits from nothing: dbsp has nothing to say
 * about it unless declared. One that inherits stays compared, as before.
 */
function outsideTheDeclaration(table: TableIR | undefined): boolean {
	const catalog = table?.catalog;
	return (
		catalog?.relation !== undefined &&
		catalog.relation !== 'table' &&
		catalog.ancestors.length === 0 &&
		catalog.inherits === false
	);
}

export function compareSchemata(
	schema: ModelIR,
	db: ModelIR,
	options?: CompareSchemataOptions,
): SchemaDiff {
	const caps = options?.dialectCapabilities;
	// Helper: feature is supported if no caps provided (backward compat) OR flag is true
	/**
	 * Check whether a DDL feature is supported.
	 *
	 * - `undefined`: capability flag not set → feature is on by default (no caps = all features).
	 * - `false`: capability explicitly disabled → feature is skipped.
	 * - `true`: capability explicitly enabled → feature is included.
	 */
	const sup = (flag: boolean | undefined) => !caps || flag === true;
	const supportsCheckConstraints = sup(caps?.supportsDDLCheckConstraints);
	const fkMatches: {
		table: string;
		declared: ForeignKeyIR;
		live: ForeignKeyIR;
		liveFacts?: LiveForeignKeyFact;
	}[] = [];
	const indexMatches: { table: string; declared: IndexIR; live: IndexIR }[] =
		[];

	if (options?.requireExpressionCanonicalization) {
		assertNoExpressionSurfaces(schema, db, {
			includeCheckConstraints: supportsCheckConstraints,
		});
	}

	const changes: SchemaChange[] = [];

	const schemaNaming = identityNaming;
	if (supportsCheckConstraints) {
		for (const table of schema.tables.values()) {
			assertNoCheckConstraintNameCollisions(table);
		}
	}
	const namespace = options?.observedIndexInventory ?? observedPgIndexes(db);
	const logicalSources = logicalIndexSources(options?.physicalIndexModel);
	const automaticByTable = groupFacts(
		resolvePgAutomaticIndexes(schema, db, options, logicalSources),
		(index) => index.table,
	);
	const schemaTables = new Map(schema.tables);
	const dbTables = new Map(db.tables);
	const namedLogicalPlan =
		options?.physicalIndexModel?.mode !== 'physical' &&
		[...schemaTables.values()].some((table) =>
			table.foreignKeys.some(
				(fk) => readForeignKeyName(fk)?.source === 'declaration',
			),
		);
	const declaredReaddresses = new Map(
		[...schema.tables]
			.filter(([, table]) => table.readdress !== undefined)
			.map(
				([, table]) =>
					[
						schemaNaming.toDatabase(table.name),
						{
							from: {
								...table.readdress!.from,
								name: schemaNaming.toDatabase(table.readdress!.from.name),
							},
							to: {
								...table.readdress!.to,
								name: schemaNaming.toDatabase(table.readdress!.to.name),
							},
						},
					] as const,
			),
	);
	const readdressSources = new Set(
		[...declaredReaddresses.values()].map(
			(declaration) => declaration.from.name,
		),
	);
	const externalTables = new Set([...(schema.externalTables ?? [])]);
	// 0. Compare ENUM types (schema-level, before tables)
	if (sup(caps?.supportsDDLEnumTypes)) {
		assertDeclaredEnumMapIdentity(schema.enums);
		compareEnums(schema, db, schemaTables, dbTables, changes);
	}

	// 0a. Compare extensions (schema-level)
	if (sup(caps?.supportsDDLExtensions)) {
		compareExtensions(schema, db, changes, {
			ignoreUnmanaged: options?.ignoreUnmanagedExtensions ?? true,
		});
	}

	// 0b. Compare sequences (schema-level, before tables)
	if (sup(caps?.supportsDDLSequences)) {
		compareSequences(
			schema,
			db,
			changes,
			schemaNaming,
			options?.declaredSequenceNames,
			options?.schema,
		);
	}

	// One key per declared foreign key, whether its table is created or compared.
	for (const schemaTable of schemaTables.values())
		declaredForeignKeysByKey(schemaTable, options?.schema);
	// Each table reads its own facts, grouped once.
	const liveFactsByTable =
		options?.liveForeignKeyFacts === undefined
			? undefined
			: groupFacts(options.liveForeignKeyFacts, (fact) => fact.table);

	// An introspected model holds its constraints beside its tables; a hand-built one declares them.
	const liveUniqueByTable = groupFacts(
		options?.liveUniqueConstraints ??
			observedPgConstraints(db)?.unique ??
			[...db.tables.values()].flatMap(declaredPgUniqueConstraints),
		(constraint) => constraint.table,
	);

	const desiredUniqueByTable = groupFacts(
		desiredUniqueConstraints(
			schema.tables.values(),
			options?.desiredUniqueConstraints ??
				observedPgConstraints(schema)?.unique,
			(table) => dbTables.has(table),
		),
		(constraint) => constraint.table,
	);
	const liveKeyOptions = groupFacts(
		options?.liveKeyOptions ?? observedPgKeyOptions(db),
		(key) => key.table,
	);
	const liveColumnUnique = groupFacts(
		options?.liveColumnUnique ?? observedPgColumnUnique(db),
		(constraint) => constraint.table,
	);
	const keysAddedAgain: SchemaChange[] = [];
	const desiredKeyOptions = groupFacts(
		options?.desiredKeyOptions ?? observedPgKeyOptions(schema),
		(key) => key.table,
	);
	const copiesOf = uniqueConstraintCopies(
		[...liveUniqueByTable.values()].flat(),
	);

	// 1. Tables that exist in schema but not in DB → create_table
	for (const [name, schemaTable] of schemaTables) {
		const readdress = declaredReaddresses.get(name);
		const sourcePresent = readdress && dbTables.has(readdress.from.name);
		const targetPresent = dbTables.has(name);
		if (readdress) {
			if (sourcePresent && !targetPresent) {
				changes.push({
					kind: 'readdress_table',
					table: name,
					destructive: false,
					details: `Re-address table "${readdress.from.name}" to "${name}"`,
					meta: {
						readdress,
						table: schemaTable,
						readdressAssessment: 'source-only',
						sourcePresent: true,
						targetPresent: false,
					},
				});
				continue;
			}
			if (sourcePresent && targetPresent) {
				// Do not declare success or silently suppress the source deletion when
				// both names are occupied. This remains a planning refusal, not a ledger
				// event: no executable readdress material exists for it.
				changes.push({
					kind: 'readdress_table',
					table: name,
					destructive: false,
					details: `Refuse re-address table "${readdress.from.name}" to "${name}": target is occupied`,
					meta: {
						readdress,
						table: schemaTable,
						readdressAssessment: 'target-occupied',
						sourcePresent: true,
						targetPresent: true,
					},
				});
				continue;
			}
			if (!sourcePresent && targetPresent) {
				// The physical target may be the completed side of a prior paired
				// readdress. Keep the declaration visible so the pair ledger is
				// validated by the readdress executor; never degrade to comparison.
				changes.push({
					kind: 'readdress_table',
					table: name,
					destructive: false,
					details: `Validate completed re-address table "${readdress.from.name}" to "${name}"`,
					meta: {
						readdress,
						table: schemaTable,
						readdressAssessment: 'target-only',
						sourcePresent: false,
						targetPresent: true,
					},
				});
				continue;
			}
			// A declaration is not permission to turn a missing source into a
			// fresh table. Keep the diagnostic visible to planning, which refuses
			// it before any manifest can be built.
			changes.push({
				kind: 'readdress_table',
				table: name,
				destructive: false,
				details: `Refuse re-address table "${readdress.from.name}" to "${name}": source is absent`,
				meta: {
					readdress,
					table: schemaTable,
					readdressAssessment: 'source-missing',
					sourcePresent: false,
					targetPresent: false,
				},
			});
			continue;
		}
		if (!dbTables.has(name)) {
			changes.push({
				kind: 'create_table',
				table: name,
				destructive: false,
				details: `Create table "${name}" with ${schemaTable.columns.length} columns`,
				meta: { table: schemaTable },
			});
			// Emit FK constraints for new table (phase 9, after CREATE TABLE phase 5)
			for (const fk of schemaTable.foreignKeys) {
				changes.push({
					kind: 'add_foreign_key',
					table: name,
					destructive: false,
					details: `Add FK (${fk.columns.join(', ')}) → ${fk.references.table}(${fk.references.columns.join(', ')})`,
					meta: { fk },
				});
			}
			changes.push(
				...(desiredUniqueByTable.get(name) ?? []).map(
					addUniqueConstraintChange,
				),
			);
			// Emit indexes for new table (phase 11, after FK phase 9)
			for (const idx of schemaTable.indexes) {
				changes.push({
					kind: 'create_index',
					table: name,
					destructive: false,
					details: `Create ${idx.unique ? 'unique ' : ''}index on (${idx.columns.join(', ')})`,
					meta: { index: idx },
				});
			}
			for (const item of automaticByTable.get(name) ?? [])
				changes.push(createAutomaticIndexChange(item));
			// Emit CHECK constraints for new table (phase 12, after indexes)
			if (supportsCheckConstraints) {
				for (const check of schemaTable.checkConstraints ?? []) {
					changes.push({
						kind: 'add_check_constraint',
						table: name,
						destructive: false,
						details: `Add CHECK constraint "${check.name}" ${check.expression}`,
						meta: { check },
					});
				}
			}
			changes.push(...rowSecurityChanges(schemaTable, undefined));
			// Reuse the ordinary comment diff against a comment-free version of the
			// newly-created table. Keep only the comments that CREATE TABLE would
			// emit: a new table has no existing comment for a falsy value to drop.
			// Retaining its columns lets compareComments emit COMMENT ON COLUMN
			// changes as well as the table-level comment.
			if (sup(caps?.supportsDDLComments)) {
				const tableWithCreatableComments = withoutFalsyComments(schemaTable);
				compareComments(
					tableWithCreatableComments,
					withoutComments(tableWithCreatableComments),
					changes,
				);
			}
			continue;
		}

		// Table exists in both → compare columns, constraints, indexes
		const dbTable = dbTables.get(name)!;
		const firstChange = changes.length;
		compareColumns(schemaTable, dbTable, changes, {
			schema: defaultFactsOf(schema)?.get(name),
			db: defaultFactsOf(db)?.get(name),
		});
		const removedColumns = new Set<string>();
		for (const { kind, column } of changes.slice(firstChange))
			if (kind === 'drop_column') removedColumns.add(column!);
		comparePrimaryKeys(schemaTable, dbTable, changes);
		const keysLost = keysLostWithColumns(
			schemaTable,
			dbTable,
			liveKeyOptions.get(name) ?? [],
			liveColumnUnique.get(name) ?? [],
			removedColumns,
		);
		keysAddedAgain.push(...keysLost.values());
		compareKeyOptions(
			schemaTable,
			dbTable,
			desiredKeyOptions.get(name) ?? [],
			liveKeyOptions.get(name) ?? [],
			changes,
			keysLost,
		);
		compareForeignKeys(
			schemaTable,
			dbTable,
			changes,
			options?.schema,
			fkMatches,
			liveFactsByTable === undefined
				? undefined
				: (liveFactsByTable.get(name) ?? []),
		);
		const liveUnique = liveUniqueByTable.get(name) ?? [];
		const uniqueConstraints = compareUniqueConstraints(
			desiredUniqueByTable.get(name) ?? [],
			liveUnique,
		);
		changes.push(
			...uniqueConstraints.mismatches.map((mismatch) => {
				const declared = mismatch.meta.uniqueConstraint;
				const namesake = liveUnique.find(({ name }) => name === declared.name);
				const lost = [
					...(namesake?.columns ?? []),
					...(namesake?.include ?? []),
				].filter((column) => removedColumns.has(column));
				if (lost.length === 0) return mismatch;
				keysAddedAgain.push(constraintAddedAgain(declared, lost));
				return declaredAgain(mismatch, lost, dbTable);
			}),
			...uniqueConstraints.undeclared.map((removal) => {
				const { uniqueConstraint } = removal.meta;
				return (
					declaredCopyMismatch(
						uniqueConstraint,
						copiesOf(uniqueConstraint),
						(table) => desiredUniqueByTable.get(table) ?? [],
					) ?? removal
				);
			}),
		);
		compareIndexes(
			schemaTable,
			dbTable,
			changes,
			indexMatches,
			uniqueConstraints.missing,
			automaticByTable.get(name) ?? [],
			namespace,
			options?.tolerateAdoptedLookups?.has(name) ?? false,
			options?.withdrawnIndexNames,
			options?.managedIndexNames,
			logicalSources.get(name),
			options?.retiredLookupAuthorship,
			// The proof holds for the columns as they are, not for changed ones.
			changes.some(
				(change) =>
					change.table === name &&
					(change.kind === 'alter_column_type' ||
						change.kind === 'alter_column_collation'),
			)
				? undefined
				: options?.provenIndexNames,
			removedColumns,
			keysAddedAgain,
		);
		if (supportsCheckConstraints) {
			compareCheckConstraints(schemaTable, dbTable, changes);
		}
		if (sup(caps?.supportsDDLComments)) {
			compareComments(schemaTable, dbTable, changes);
		}
		comparePartitions(schemaTable, dbTable, changes);
		changes.push(...rowSecurityChanges(schemaTable, dbTable));
	}

	// 2. Tables that exist in DB but not in schema → drop_table, unless the table
	// is a partition of one that stays: dropping it would remove that table's rows.
	// A view or a foreign table the schema does not declare is not a difference,
	// unless it inherits: some changes to its parent reach it.
	const undeclaredTables = new Set(
		[...dbTables.keys()].filter(
			(name) =>
				!schemaTables.has(name) &&
				!externalTables.has(name) &&
				!readdressSources.has(name) &&
				!outsideTheDeclaration(dbTables.get(name)),
		),
	);
	for (const name of undeclaredTables) {
		const catalog = dbTables.get(name)?.catalog;
		const kept = catalog?.ancestors.find(
			(ancestor) =>
				ancestor.schema !== catalog.schema ||
				!undeclaredTables.has(ancestor.name),
		);
		if (kept !== undefined) {
			changes.push({
				kind: 'undeclared_partition',
				table: name,
				destructive: false,
				details: `Leave undeclared table "${name}" in place: it is a partition of "${kept.schema}"."${kept.name}", which this diff does not remove`,
				meta: { ancestor: kept },
			});
			continue;
		}
		changes.push({
			kind: 'drop_table',
			table: name,
			destructive: true,
			details: `Drop table "${name}"`,
			...(catalog === undefined ? {} : { meta: { catalog } }),
		});
	}

	const plannedChanges = attachKeysAddedAgain(
		planPartitionTrees(changes, schema, dbTables, options?.schema),
		keysAddedAgain,
		dbTables,
	);

	if (options?.physicalIndexModel?.computedNameCollisions.length)
		assertComputedNamesOfPlanAreFree(
			options.physicalIndexModel,
			plannedChanges,
		);
	if (namedLogicalPlan) assertNamedForeignKeyPlan(plannedChanges);

	// Partial creations can contend with a retained lookup on another table.
	const partialAdditions = new Set(
		partialIndexAdditionNames(plannedChanges).values(),
	);
	const selectedChanges = plannedChanges.filter((change) => {
		if (
			change.kind !== 'drop_index' ||
			change.meta?.protectsAutomaticIndexAddress !== true
		)
			return true;
		const name = indexForChange(change)?.name;
		return name === undefined || !partialAdditions.has(name);
	});
	// `destructive` is a compatibility projection for legacy renderers. It is
	// deliberately not an authority input: generator orchestration classifies
	// every mutation independently through its total classifier.
	const classifiedChanges = selectedChanges.map((change) => ({
		...change,
		destructive: change.destructive,
	}));
	const uniqueOf = (kind: ChangeKind) =>
		classifiedChanges.flatMap((change) => {
			const constraint =
				change.kind === kind ? uniqueConstraintForChange(change) : undefined;
			return constraint ? [constraint] : [];
		});
	const added = uniqueOf('add_unique_constraint');
	const dropped = new Set(
		uniqueOf('drop_unique_constraint')
			.flatMap((constraint) => [constraint, ...copiesOf(constraint)])
			.map(uniqueConstraintAddress),
	);
	// The constraints of a table once the changes ran: a mismatch changes nothing.
	const uniqueAfter = (table: string) => [
		...(liveUniqueByTable.get(table) ?? []).filter(
			(constraint) => !dropped.has(uniqueConstraintAddress(constraint)),
		),
		...added.filter((constraint) => constraint.table === table),
	];
	const annotatedChanges = annotateLookupDependentColumnRemovals(
		annotateReferencedKeyRemovals(
			annotateLostNeeds(
				annotateKeyOptionRemovals(
					annotateUniqueConstraintRemovals(classifiedChanges),
					liveKeyOptions,
				),
				changes,
				options?.schema,
				namespace,
				options?.liveCheckColumns ?? observedPgCheckColumns(db),
			),
			db,
			options?.schema,
			copiesOf,
			(table, columns) =>
				uniqueAfter(table).some(
					(constraint) =>
						!constraint.deferrable &&
						sameColumnSet(constraint.columns, columns),
				) || hasKeyOn(schemaTables.get(table), columns),
		),
	);
	return {
		changes: annotateKeyNames(
			annotatePartialIndexNameConflicts(annotatedChanges, dbTables),
			dbTables,
		),
		hasDestructive: annotatedChanges.some((c) => c.destructive),
		summary: buildSummary(annotatedChanges),
		matches: { foreignKeys: fkMatches, indexes: indexMatches },
	};
}

function annotateLookupDependentColumnRemovals(
	changes: readonly SchemaChange[],
): readonly SchemaChange[] {
	const dependsOn = new Map<string, string>();
	// An index name occupies the PostgreSQL schema namespace across tables.
	const delayedIndexNames = new Set<string>();
	for (const change of changes) {
		if (
			change.kind !== 'drop_index' ||
			change.meta?.lookupReplacement === undefined
		)
			continue;
		const observed = change.meta.observedIndex as PgIndexFact | undefined;
		const index = indexForChange(change);
		if (index) delayedIndexNames.add(indexReplacementKey(change.table, index));
		if (!observed) continue;
		for (const column of observed.dependencyColumns)
			dependsOn.set(pgIndexAddressKey(observed.table, column), observed.name);
	}
	return changes.map((change) => {
		if (change.kind === 'create_index') {
			const index = indexForChange(change);
			if (
				index &&
				delayedIndexNames.has(indexReplacementKey(change.table, index))
			)
				return {
					...change,
					meta: { ...change.meta, lookupReplacementNameConflict: true },
				};
		}
		if (change.kind !== 'drop_column' || change.column === undefined)
			return change;
		const lookup = dependsOn.get(
			pgIndexAddressKey(change.table, change.column),
		);
		return lookup === undefined
			? change
			: {
					...change,
					meta: { ...change.meta, lookupDependentColumnRemoval: lookup },
				};
	});
}

export function partialIndexAdditionNames(
	changes: readonly SchemaChange[],
): Map<SchemaChange, string> {
	const additions = new Map<SchemaChange, string>();
	for (const change of changes) {
		if (change.kind !== 'create_index') continue;
		const index = indexForChange(change);
		if (index?.where !== undefined) {
			additions.set(change, indexReplacementKey(change.table, index));
		}
	}
	return additions;
}

/** The names that a change creates: `relation` ones are unique in the schema. */
function createdNames({ kind, table, column, meta }: SchemaChange): {
	readonly relation: readonly (string | undefined)[];
	readonly constraint?: string | undefined;
} {
	switch (kind) {
		case 'add_check_constraint':
			return {
				relation: [],
				constraint: (meta?.check as CheckConstraintIR | undefined)?.name,
			};
		case 'add_unique_constraint':
			return {
				relation: [
					(meta?.uniqueConstraint as PgObservedUniqueConstraint | undefined)
						?.name,
				],
			};
		case 'alter_column_unique':
			return {
				relation:
					meta?.unique === true && column !== undefined
						? [
								(meta.constraintName as string | undefined) ??
									pgUniqueConstraintName(table, column),
							]
						: [],
			};
		case 'add_foreign_key':
			return {
				relation: [],
				constraint: (meta?.fk as ForeignKeyIR | undefined)?.name,
			};
		case 'create_index':
			return { relation: [(meta?.index as IndexIR | undefined)?.name] };
		case 'create_sequence':
			return { relation: [(meta?.sequence as SequenceIR | undefined)?.name] };
		case 'create_table':
			return {
				relation: [table, (meta?.table as TableIR | undefined)?.primaryKeyName],
			};
		case 'add_primary_key':
			return { relation: [meta?.name as string | undefined] };
		default:
			return { relation: [] };
	}
}

/**
 * Marks the additions that need the name of a primary key of the database. A key that
 * stays keeps that name when the schema declares another one, so the names of the
 * schema can be distinct and still collide there. `removed`: the diff removes the key.
 */
function annotateKeyNames(
	changes: readonly SchemaChange[],
	dbTables: ReadonlyMap<string, TableIR>,
): readonly SchemaChange[] {
	const removed = new Set(
		changes.flatMap(({ kind, table }) =>
			kind === 'drop_primary_key' || kind === 'drop_table' ? [table] : [],
		),
	);
	const keys = new Map<string, string>();
	for (const [name, { primaryKeyName }] of dbTables)
		if (primaryKeyName !== undefined) keys.set(primaryKeyName, name);
	return changes.map((change) => {
		const { relation, constraint } = createdNames(change);
		const namedKeys = [
			...relation,
			keys.get(constraint ?? '') === change.table ? constraint : undefined,
		].flatMap((name) => {
			const table = name === undefined ? undefined : keys.get(name);
			return table === undefined
				? []
				: [{ name, table, removed: removed.has(table) }];
		});
		return namedKeys.length === 0
			? change
			: { ...change, meta: { ...change.meta, namedKeys } };
	});
}

export interface PartialIndexNameOccupant {
	readonly name: string;
	readonly table: string;
	readonly blocksDropIndex?: boolean;
	readonly columns?: readonly string[];
}

export function annotatePartialIndexNameConflicts(
	changes: readonly SchemaChange[],
	dbTables: ReadonlyMap<string, TableIR>,
	catalogueIndexes: readonly PartialIndexNameOccupant[] = [],
): readonly SchemaChange[] {
	const additions = partialIndexAdditionNames(changes);
	if (additions.size === 0) return changes;
	const liveNames = new Map<string, PartialIndexNameOccupant>();
	for (const table of dbTables.values()) {
		const record = (name: string) => {
			liveNames.set(name, { name, table: table.name });
		};
		if (table.primaryKeyName !== undefined) record(table.primaryKeyName);
		for (const column of table.columns) {
			if (column.uniqueConstraintName !== undefined)
				record(column.uniqueConstraintName);
		}
		for (const index of table.indexes) {
			if (index.name !== undefined) record(index.name);
		}
	}
	for (const index of catalogueIndexes) liveNames.set(index.name, index);
	const releases = new Map<string, SchemaChange>();
	const droppedTables = new Map<string, SchemaChange>();
	const droppedColumns = new Map<string, SchemaChange>();
	for (const change of changes) {
		if (change.kind === 'drop_table') {
			droppedTables.set(change.table, change);
		} else if (change.kind === 'drop_column' && change.column !== undefined) {
			droppedColumns.set(`${change.table}\0${change.column}`, change);
		} else if (change.kind === 'drop_index') {
			const index = indexForChange(change);
			if (index) {
				const name = indexReplacementKey(change.table, index);
				if (
					!liveNames.get(name)?.blocksDropIndex &&
					change.meta?.protectsAutomaticIndexAddress !== true
				)
					releases.set(name, change);
			}
		} else if (change.kind === 'drop_primary_key') {
			const name =
				typeof change.meta?.name === 'string'
					? change.meta.name
					: pgPrimaryKeyName(change.table);
			releases.set(name, change);
		} else if (
			change.kind === 'alter_column_unique' &&
			change.meta?.unique === false &&
			typeof change.meta.constraintName === 'string'
		) {
			releases.set(change.meta.constraintName, change);
		} else if (change.kind === 'drop_unique_constraint') {
			const constraint = uniqueConstraintForChange(change);
			if (constraint) releases.set(constraint.name, change);
		}
	}
	return changes.map((change) => {
		const name = additions.get(change);
		const owner = name === undefined ? undefined : liveNames.get(name);
		if (name === undefined || owner === undefined) return change;
		const explicitRelease = releases.get(name);
		const release =
			(explicitRelease?.table === owner.table ? explicitRelease : undefined) ??
			droppedTables.get(owner.table) ??
			owner.columns
				?.map((column) => droppedColumns.get(`${owner.table}\0${column}`))
				.find((drop) => drop !== undefined);
		if (release)
			return release.destructive ? { ...change, destructive: true } : change;
		return { ...change, meta: { ...change.meta, indexNameInUse: true } };
	});
}

/** Whether the table has a primary key or a unique index that a foreign key can reference. */
function hasKeyOn(
	table: TableIR | undefined,
	columns: readonly string[],
): boolean {
	if (table === undefined) return false;
	const { primaryKey } = table;
	return (
		(primaryKey !== undefined &&
			sameColumnSet(
				typeof primaryKey === 'string' ? [primaryKey] : primaryKey,
				columns,
			)) ||
		table.indexes.some((index) => isQualifyingUniqueIndex(index, columns))
	);
}

/** A creation that takes the name of a removed UNIQUE constraint exists only if the removal runs. */
function annotateUniqueConstraintRemovals(
	changes: readonly SchemaChange[],
): readonly SchemaChange[] {
	const released = new Set<string>();
	for (const change of changes) {
		if (change.kind === 'drop_unique_constraint') {
			const constraint = uniqueConstraintForChange(change);
			if (constraint) released.add(constraint.name);
		}
	}
	if (released.size === 0) return changes;
	return changes.map((change) => {
		const index =
			change.kind === 'create_index' ? indexForChange(change) : undefined;
		const name =
			index === undefined
				? change.kind === 'add_unique_constraint'
					? uniqueConstraintForChange(change)?.name
					: undefined
				: indexReplacementKey(change.table, index);
		return name !== undefined && released.has(name)
			? { ...change, destructive: true }
			: change;
	});
}

/** The options that a removed key has in the database, without which the DOWN would add another key. */
function annotateKeyOptionRemovals(
	changes: readonly SchemaChange[],
	liveKeyOptions: ReadonlyMap<string, readonly PgObservedKeyOptions[]>,
): readonly SchemaChange[] {
	if (liveKeyOptions.size === 0) return changes;
	return changes.map((change) => {
		const removesUnique =
			change.kind === 'alter_column_unique' && change.meta?.unique === false;
		if (!removesUnique && change.kind !== 'drop_primary_key') return change;
		const keyOptions = liveKeyOptions
			.get(change.table)
			?.find(
				(key) =>
					key.column === (removesUnique ? change.column : undefined) &&
					(!removesUnique || key.name === change.meta?.constraintName),
			);
		return keyOptions === undefined
			? change
			: { ...change, meta: { ...change.meta, keyOptions } };
	});
}

/** A column that an object needs, or a table that a foreign key refers to. */
export interface NeededColumn {
	readonly table: string;
	readonly column?: string;
}

/**
 * The columns without which the object that a change removes cannot be added back.
 * A policy is not one of them: DOWN has to stop at it, because a table whose
 * policy is left out can show more rows than before the migration.
 */
function neededColumns(
	change: SchemaChange,
	comparedSchema: string | undefined,
	indexes: PgIndexInventory | undefined,
	checks: ReadonlyMap<string, readonly string[]>,
): readonly NeededColumn[] {
	const { kind, table, meta } = change;
	const own = (columns: readonly string[] | undefined) =>
		(columns ?? []).map((column) => ({ table, column }));
	const keyInclude = (meta?.keyOptions as PgObservedKeyOptions | undefined)
		?.include;
	switch (kind) {
		case 'drop_primary_key':
			return [
				...own(meta?.columns as readonly string[] | undefined),
				...own(keyInclude),
			];
		case 'alter_column_unique':
			return own(keyInclude);
		case 'drop_unique_constraint': {
			const constraint = uniqueConstraintForChange(change);
			return [...own(constraint?.columns), ...own(constraint?.include)];
		}
		case 'drop_foreign_key': {
			const fk = meta?.fk as ForeignKeyIR | undefined;
			if (fk === undefined) return [];
			const { references } = fk;
			return [
				...own(fk.columns),
				...(isLocalReference(references, comparedSchema)
					? references.columns.map((column) => ({
							table: references.table,
							column,
						}))
					: []),
			];
		}
		case 'drop_index': {
			const index = indexForChange(change);
			return own(index && indexColumns(table, index, indexes));
		}
		case 'drop_check_constraint': {
			const name = (meta?.check as CheckConstraintIR | undefined)?.name;
			return own(checks.get(JSON.stringify([table, name])));
		}
		default:
			return [];
	}
}

/** The columns that an index needs: those of the catalogue, else the ones that the model shows. */
function indexColumns(
	table: string,
	index: IndexIR,
	indexes: PgIndexInventory | undefined,
): readonly string[] {
	const observed = indexes?.indexes.get(index.name ?? '');
	return observed?.table === table
		? observed.dependencyColumns
		: [...index.columns, ...(index.include ?? [])];
}

/** Marks the removals that DOWN cannot reverse, because UP also removes what the object needs. */
function annotateLostNeeds(
	changes: readonly SchemaChange[],
	/** Before a partition leaves the removal of a column to its parent. */
	perTable: readonly SchemaChange[],
	comparedSchema: string | undefined,
	indexes: PgIndexInventory | undefined,
	checks: readonly PgObservedCheckColumns[],
): readonly SchemaChange[] {
	const columnKey = (table: string, column?: string) =>
		JSON.stringify([table, column]);
	const columns = new Set<string>();
	const tables = new Set<string>();
	for (const { kind, table, column } of perTable) {
		if (kind === 'drop_table') tables.add(table);
		if (kind === 'drop_column') columns.add(columnKey(table, column));
	}
	if (columns.size === 0 && tables.size === 0) return changes;
	const checkColumns = new Map(
		checks.map(({ table, name, columns }) => [
			JSON.stringify([table, name]),
			columns,
		]),
	);
	return changes.map((change) => {
		const lost = new Map<string, NeededColumn>();
		for (const needed of neededColumns(
			change,
			comparedSchema,
			indexes,
			checkColumns,
		)) {
			const { table, column } = needed;
			if (tables.has(table)) lost.set(table, { table });
			else if (columns.has(columnKey(table, column)))
				lost.set(columnKey(table, column), needed);
		}
		return lost.size === 0
			? change
			: { ...change, meta: { ...change.meta, lostNeeds: [...lost.values()] } };
	});
}

/**
 * The addition of a key that PostgreSQL removes with a column, for the change that
 * removes this column: the key is not a difference, so it is not in the list of changes.
 */
function keyAddition(
	addition: Pick<SchemaChange, 'kind' | 'table' | 'details'>,
	meta: Record<string, unknown>,
	lost: readonly string[],
): SchemaChange {
	return {
		...addition,
		destructive: true,
		meta: {
			...meta,
			lostNeeds: lost.map(
				(column): NeededColumn => ({ table: addition.table, column }),
			),
			addedAgain: true,
		},
	};
}

function constraintAddedAgain(
	constraint: PgObservedUniqueConstraint,
	lost: readonly string[],
	/** The index that stood for a constraint that the database did not have. */
	formerIndex?: string,
): SchemaChange {
	return keyAddition(
		{
			kind: 'add_unique_constraint',
			table: constraint.table,
			details: `Add UNIQUE constraint ${quoteAny(constraint.name)} again`,
		},
		{ uniqueConstraint: constraint, formerIndex },
		lost,
	);
}

/** What the migration does for a key that goes with a column, for the details of a change. */
const keyOutcome = (db: TableIR, done: string) =>
	db.catalog?.ancestors.length
		? 'the key of the parent gives it back, or the SQL of the migration has the statement to run'
		: `the migration ${done}`;

const quotedList = (columns: readonly string[]) =>
	columns.map(quoteAny).join(', ');

/** Says that the constraint goes with the columns, and what the migration does. */
function declaredAgain(
	mismatch: SchemaChange,
	lost: readonly string[],
	db: TableIR,
): SchemaChange {
	return {
		...mismatch,
		details: `${mismatch.details}. The removal of ${quotedList(lost)} removes it too: ${keyOutcome(db, 'adds the declared constraint')}`,
	};
}

/**
 * The keys that both sides have and that go with a column of their `INCLUDE`, by name,
 * each with the change that adds it again without this column. A UNIQUE constraint is
 * left out when another one of the same column stays and gives the same guarantee.
 */
function keysLostWithColumns(
	schema: TableIR,
	db: TableIR,
	keys: readonly PgObservedKeyOptions[],
	unique: readonly PgObservedUniqueConstraint[],
	removed: ReadonlySet<string>,
): ReadonlyMap<string, SchemaChange> {
	const again = new Map<string, SchemaChange>();
	if (removed.size === 0) return again;
	const lostOf = (include: readonly string[]) =>
		include.filter((column) => removed.has(column));
	const keptOf = (include: readonly string[]) =>
		include.filter((column) => !removed.has(column));
	for (const constraint of unique) {
		const lost = lostOf(constraint.include);
		const [column] = constraint.columns;
		if (
			lost.length === 0 ||
			!hasUniqueColumn(schema, column!) ||
			unique.some(
				(other) =>
					other.columns[0] === column &&
					other.nullsNotDistinct === constraint.nullsNotDistinct &&
					other.deferrable === constraint.deferrable &&
					other.initiallyDeferred === constraint.initiallyDeferred &&
					lostOf(other.include).length === 0,
			)
		)
			continue;
		again.set(
			constraint.name,
			constraintAddedAgain(
				{ ...constraint, include: keptOf(constraint.include) },
				lost,
			),
		);
	}
	const primary = keys.find(({ column }) => column === undefined);
	const lost = lostOf(primary?.include ?? []);
	if (primary !== undefined && lost.length > 0 && samePrimaryKey(schema, db)) {
		const include = keptOf(primary.include);
		const options = primary.options
			.split(', ')
			.filter((option) => option !== 'INCLUDE' || include.length > 0)
			.join(', ');
		again.set(
			primary.name,
			keyAddition(
				{
					kind: 'add_primary_key',
					table: schema.name,
					details: `Add primary key ${quoteAny(primary.name)} again`,
				},
				{
					columns: normalizePK(db.primaryKey),
					name: primary.name,
					...(options !== '' && {
						keyOptions: { ...primary, include, options },
					}),
				},
				lost,
			),
		);
	}
	return again;
}

/** What a key guarantees, whatever its name and its `INCLUDE` are. */
function guaranteeOf({ meta }: SchemaChange): string {
	const unique = meta?.uniqueConstraint as
		| PgObservedUniqueConstraint
		| undefined;
	const options = (meta?.keyOptions as PgObservedKeyOptions | undefined)
		?.options;
	return JSON.stringify(
		unique === undefined
			? [meta?.columns, options?.replace(/^INCLUDE(, )?/, '') ?? '']
			: [
					unique.columns,
					unique.nullsNotDistinct,
					unique.deferrable,
					unique.initiallyDeferred,
				],
	);
}

/**
 * Gives each key to the planned change that removes the last of its lost columns: the
 * one of its table, or of the parent that a partition left it to. PostgreSQL makes the
 * copies of a parent's key. Any other key of a partition is left to the user: the order
 * between the keys of the two tables decides which of them PostgreSQL ties together.
 */
function attachKeysAddedAgain(
	changes: readonly SchemaChange[],
	keys: readonly SchemaChange[],
	dbTables: ReadonlyMap<string, TableIR>,
): readonly SchemaChange[] {
	if (keys.length === 0) return changes;
	const removals = new Map<string, SchemaChange>();
	for (const change of changes)
		if (change.kind === 'drop_column')
			removals.set(JSON.stringify([change.table, change.column]), change);
	const given = new Set(
		keys.map((key) => JSON.stringify([key.table, guaranteeOf(key)])),
	);
	const keysOf = new Map<SchemaChange, SchemaChange[]>();
	for (const key of keys) {
		const catalog = dbTables.get(key.table)?.catalog;
		const parents = (catalog?.ancestors ?? [])
			.filter(({ schema }) => schema === catalog?.schema)
			.map(({ name }) => name);
		const guarantee = guaranteeOf(key);
		if (parents.some((name) => given.has(JSON.stringify([name, guarantee]))))
			continue;
		const lost = key.meta?.lostNeeds as readonly NeededColumn[];
		const removal = [key.table, ...parents]
			.map((table) =>
				removals.get(JSON.stringify([table, lost.at(-1)?.column])),
			)
			.find((change) => change !== undefined);
		if (removal === undefined) continue;
		const planned = keysOf.get(removal) ?? [];
		planned.push(
			catalog?.ancestors.length
				? { ...key, meta: { ...key.meta, leftToUser: true } }
				: key,
		);
		keysOf.set(removal, planned);
	}
	return changes.map((change) => {
		const keysAddedAgain = keysOf.get(change);
		return keysAddedAgain === undefined
			? change
			: { ...change, meta: { ...change.meta, keysAddedAgain } };
	});
}

function annotateReferencedKeyRemovals(
	changes: readonly SchemaChange[],
	db: ModelIR,
	comparedSchema: string | undefined,
	copiesOf: ReturnType<typeof uniqueConstraintCopies>,
	keepsKey: (table: string, columns: readonly string[]) => boolean,
): readonly SchemaChange[] {
	const addedForeignKeys = changes.flatMap((change) => {
		const fk = change.meta?.fk as ForeignKeyIR | undefined;
		return fk !== undefined &&
			(change.kind === 'add_foreign_key' || change.kind === 'alter_foreign_key')
			? [{ change, table: change.table, fk }]
			: [];
	});
	const afterRemoval = new Set<SchemaChange>();
	const annotated = changes.map((change) => {
		const removal = referencedKeyRemovalForChange(change);
		if (removal === undefined) return change;

		const conflicts: ReferencedKeyRemovalConflict[] = [];
		const constraint =
			change.kind === 'drop_unique_constraint'
				? uniqueConstraintForChange(change)
				: undefined;
		const removals = [
			removal,
			...(constraint === undefined ? [] : copiesOf(constraint)).map((copy) => ({
				...removal,
				table: copy.table,
				keyName: copy.name,
			})),
		];
		const removedKeyOf = (foreignKey: ForeignKeyIR) =>
			isLocalReference(foreignKey.references, comparedSchema)
				? removals.find(
						({ table, keyColumns }) =>
							foreignKey.references.table === table &&
							sameColumnSet(foreignKey.references.columns, keyColumns),
					)
				: undefined;
		for (const referencingTable of db.tables.values()) {
			for (const foreignKey of referencingTable.foreignKeys) {
				const removed = removedKeyOf(foreignKey);
				if (removed === undefined) continue;
				conflicts.push({
					...removed,
					referencingTable: referencingTable.name,
					foreignKeyColumns: foreignKey.columns,
				});
			}
		}
		// A foreign key this diff adds needs the key too, unless another one stays.
		const referenced = conflicts.length > 0;
		if (constraint !== undefined)
			for (const { change: addition, table, fk } of addedForeignKeys) {
				const removed = removedKeyOf(fk);
				if (removed === undefined) continue;
				afterRemoval.add(addition);
				if (referenced || keepsKey(removed.table, fk.references.columns))
					continue;
				conflicts.push({
					...removed,
					referencingTable: table,
					foreignKeyColumns: fk.columns,
					foreignKeyAdded: true,
				});
			}
		if (conflicts.length === 0) return change;
		return {
			...change,
			meta: { ...change.meta, referencedBy: conflicts },
		};
	});
	// Added before the removal, such a foreign key could use the removed key.
	return afterRemoval.size === 0
		? annotated
		: annotated.map((change) =>
				afterRemoval.has(change) ? { ...change, destructive: true } : change,
			);
}

type ReferencedKeyRemoval = Omit<
	ReferencedKeyRemovalConflict,
	'referencingTable' | 'foreignKeyColumns'
>;

function referencedKeyRemovalForChange(
	change: SchemaChange,
): ReferencedKeyRemoval | undefined {
	if (change.kind === 'drop_index') {
		const index = indexForChange(change);
		if (index === undefined || !isQualifyingUniqueIndex(index, index.columns))
			return undefined;
		const keyColumns = canonicalColumnSet(index.columns);
		return keyColumns === undefined
			? undefined
			: {
					keyKind: 'unique_index',
					table: change.table,
					keyColumns: index.columns,
					...(index.name === undefined ? {} : { keyName: index.name }),
				};
	}

	if (change.kind === 'drop_primary_key') {
		const columns = change.meta?.columns;
		if (
			!Array.isArray(columns) ||
			!columns.every((column) => typeof column === 'string')
		)
			return undefined;
		return canonicalColumnSet(columns) === undefined
			? undefined
			: { keyKind: 'primary_key', table: change.table, keyColumns: columns };
	}

	if (change.kind === 'alter_column_unique' && change.meta?.unique === false) {
		return change.column === undefined
			? undefined
			: {
					keyKind: 'column_unique',
					table: change.table,
					keyColumns: [change.column],
					...(typeof change.meta.constraintName === 'string'
						? { keyName: change.meta.constraintName }
						: {}),
				};
	}

	if (change.kind === 'drop_unique_constraint') {
		const constraint = uniqueConstraintForChange(change);
		return constraint === undefined
			? undefined
			: {
					keyKind: 'unique_constraint',
					table: change.table,
					keyColumns: constraint.columns,
					keyName: constraint.name,
				};
	}

	return undefined;
}

/** Collect comparison annotations from the changes an executable path selected. */
export function collectReferencedKeyRemovalConflicts(
	changes: readonly SchemaChange[],
): readonly ReferencedKeyRemovalConflict[] {
	return changes.flatMap((change) => {
		const referencedBy = change.meta?.referencedBy;
		return Array.isArray(referencedBy)
			? (referencedBy as readonly ReferencedKeyRemovalConflict[])
			: [];
	});
}

function indexForChange(change: SchemaChange): IndexIR | undefined {
	const index = change.meta?.index;
	return index && typeof index === 'object' && !Array.isArray(index)
		? (index as IndexIR)
		: undefined;
}

function formatReferencedKeyRemovalConflict(
	conflict: ReferencedKeyRemovalConflict,
): string {
	const key = {
		unique_index: 'unique index',
		primary_key: 'primary key',
		column_unique: 'unique constraint',
		unique_constraint: 'unique constraint',
	}[conflict.keyKind];
	const namedKey =
		conflict.keyName === undefined
			? key
			: `${key} ${formatDiagnosticIdentifier(conflict.keyName)}`;
	if (conflict.foreignKeyAdded)
		return (
			`Refusing to remove ${namedKey} on ${formatDiagnosticIdentifier(conflict.table)} ` +
			`${formatDiagnosticColumns(conflict.keyColumns)}: the new foreign key ` +
			`${formatDiagnosticIdentifier(conflict.referencingTable)}${formatDiagnosticColumns(conflict.foreignKeyColumns)} ` +
			'references these columns, and the schema gives them no other key that a foreign key can use. ' +
			`Declare a primary key, or a unique index or constraint that is not deferrable, on these columns of ${formatDiagnosticIdentifier(conflict.table)}, or remove the foreign key from the schema.`
		);
	return (
		`Refusing to remove or replace ${namedKey} on ${formatDiagnosticIdentifier(conflict.table)} ` +
		`${formatDiagnosticColumns(conflict.keyColumns)}: foreign key ` +
		`${formatDiagnosticIdentifier(conflict.referencingTable)}${formatDiagnosticColumns(conflict.foreignKeyColumns)} ` +
		'may depend on it. dbsp cannot tell because the key that backs that foreign key is not modeled (#1869). ' +
		'Keep the key unchanged, or run a reviewed manual migration that drops the foreign key, changes the key and recreates the foreign key, then plan again. ' +
		'Do not retry with CASCADE.'
	);
}

function formatDiagnosticIdentifier(identifier: string): string {
	return `"${escapeDiagnosticText(identifier)}"`;
}

function formatDiagnosticColumns(columns: readonly string[]): string {
	return `(${columns.map(formatDiagnosticIdentifier).join(', ')})`;
}

// ============================================================================
// Name Normalization (camelCase → DB format)
// ============================================================================

function assertNoExpressionSurfaces(
	schema: ModelIR,
	db: ModelIR,
	options?: CollectExpressionSurfaceOptions,
): void {
	const surfaces = [
		...collectExpressionSurfaces('schema', schema, options),
		...collectExpressionSurfaces('database', db, options),
	];
	if (surfaces.length > 0) {
		throw new ExpressionCanonicalizationUnavailableError(surfaces);
	}
}

export interface CollectExpressionSurfaceOptions {
	readonly includeColumnDefaults?: boolean;
	readonly includeCheckConstraints?: boolean;
	readonly includeIndexPredicates?: boolean;
	readonly includeIndexExpressions?: boolean;
}

export function collectExpressionSurfaces(
	label: string,
	model: ModelIR,
	options?: CollectExpressionSurfaceOptions,
): string[] {
	const includeColumnDefaults = options?.includeColumnDefaults ?? true;
	const includeCheckConstraints = options?.includeCheckConstraints ?? true;
	const includeIndexPredicates = options?.includeIndexPredicates ?? true;
	const includeIndexExpressions = options?.includeIndexExpressions ?? true;
	const surfaces: string[] = [];
	for (const table of model.tables.values()) {
		if (includeColumnDefaults) {
			for (const column of table.columns) {
				if (column.default !== undefined && column.default !== null) {
					surfaces.push(`${label}.${table.name}.${column.name}.DEFAULT`);
				}
			}
		}
		if (includeCheckConstraints) {
			for (const check of table.checkConstraints ?? []) {
				surfaces.push(
					`${label}.${table.name}.CHECK(${formatConstraintName(check)})`,
				);
			}
		}
		for (const index of table.indexes) {
			const indexName = index.name ?? `<unnamed:${index.columns.join(',')}>`;
			if (includeIndexPredicates && index.where !== undefined) {
				surfaces.push(`${label}.${table.name}.INDEX(${indexName}).WHERE`);
			}
			if (includeIndexExpressions) {
				for (let i = 0; i < (index.expressions?.length ?? 0); i++) {
					surfaces.push(
						`${label}.${table.name}.INDEX(${indexName}).EXPRESSION[${i}]`,
					);
				}
			}
		}
	}
	return surfaces;
}

function formatConstraintName(check: CheckConstraintIR): string {
	return check.name || '<unnamed>';
}

// ============================================================================
// Column Comparison
// ============================================================================

/** Whether two foreign keys do the same, apart from their name and validation. */
function sameForeignKey(
	left: ForeignKeyIR,
	right: ForeignKeyIR,
	comparedSchema: string | undefined,
): boolean {
	const difference = foreignKeyDifference(left, right);
	return (
		fkKey(left, comparedSchema) === fkKey(right, comparedSchema) &&
		!difference.replaces &&
		!difference.timing &&
		!difference.stopsEnforcing &&
		!difference.startsEnforcing
	);
}

/**
 * Whether PostgreSQL takes the key of a partition for the one its parent gets. It
 * compares neither the columns that ON DELETE changes, so it attaches two keys that
 * differ, nor the enforcement, on which it then refuses the parent's.
 */
function isTakenForSame(
	left: ForeignKeyIR,
	right: ForeignKeyIR,
	comparedSchema: string | undefined,
): boolean {
	const compared = ({
		onDeleteColumns: _columns,
		notEnforced: _notEnforced,
		...rest
	}: ForeignKeyIR): ForeignKeyIR => rest;
	return sameForeignKey(compared(left), compared(right), comparedSchema);
}

/**
 * Whether the change of a parent already makes this one on the partition. Only a
 * change that a partition can never have on its own counts: PostgreSQL refuses to
 * run it on the partition.
 */
function repeatsParentChange(
	change: SchemaChange,
	parent: SchemaChange,
	targetSchema: string | undefined,
): boolean {
	if (change.kind !== parent.kind || change.column !== parent.column)
		return false;
	if (change.kind === 'drop_column') return true;
	const column = change.meta?.column as ColumnIR | undefined;
	const parentColumn = parent.meta?.column as ColumnIR | undefined;
	if (column === undefined || parentColumn === undefined) return false;
	const sameType =
		(dbTypesEqual(
			renderColumnDbType(column, targetSchema),
			renderColumnDbType(parentColumn, targetSchema),
		) ||
			(column.originalDbType !== undefined &&
				parentColumn.originalDbType !== undefined &&
				!columnDbTypesDiffer(
					{ ...column, originalDbType: column.originalDbType },
					{ ...parentColumn, originalDbType: parentColumn.originalDbType },
				))) &&
		column.collation === parentColumn.collation;
	if (change.kind !== 'add_column') return sameType;
	const rest = ({
		nullable,
		default: value,
		identity,
		unique,
		autoIncrement,
	}: ColumnIR) =>
		JSON.stringify([
			nullable,
			normalizeDefault(value) ?? null,
			identity ?? null,
			unique === true,
			autoIncrement === true,
		]);
	return sameType && rest(column) === rest(parentColumn);
}

const PARENT_ONLY_KINDS: ReadonlySet<SchemaChange['kind']> = new Set([
	'add_column',
	'drop_column',
	'alter_column_type',
	'alter_column_collation',
]);

/**
 * The changes that a declared foreign key still needs on a partition: none when the
 * partition already has it through an ancestor under the declared name. The ancestor's
 * own change can take it away.
 */
function withInheritedForeignKey(
	change: SchemaChange,
	catalog: TableCatalogIR | undefined,
	changesOf: (table: string) => readonly SchemaChange[],
	comparedSchema: string | undefined,
): readonly SchemaChange[] {
	const fk = change.meta?.fk as ForeignKeyIR;
	if (catalog === undefined) return [change];
	const declaredName =
		change.kind === 'add_foreign_key' ? declaredForeignKeyName(fk) : undefined;
	const declaredNameIsTaken =
		declaredName !== undefined &&
		catalog.constraintNames?.includes(declaredName) === true;
	const addition = () =>
		declaredNameIsTaken
			? foreignKeyNameTaken(change.table, fk, declaredName)
			: change;
	if (catalog.ancestors.length === 0) return [addition()];
	const isDeclared = (candidate: ForeignKeyIR) =>
		sameForeignKey(candidate, fk, comparedSchema);
	const ancestorChanges = catalog.ancestors
		.filter((ancestor) => ancestor.schema === catalog.schema)
		.flatMap((ancestor) => changesOf(ancestor.name));
	if (change.kind === 'alter_foreign_key')
		return ancestorChanges.some(({ kind, meta }) => {
			if (kind !== 'add_foreign_key' && kind !== 'alter_foreign_key')
				return false;
			const given = meta?.fk as ForeignKeyIR;
			return !isDeclared(given) && isTakenForSame(given, fk, comparedSchema);
		})
			? [{ ...change, meta: { ...change.meta, followsParentKey: true } }]
			: [change];
	if (change.kind !== 'add_foreign_key') return [change];
	const allInherited = catalog.inheritedForeignKeys ?? [];
	const hasDeclaredName = ({ name }: ForeignKeyIR) =>
		declaredName !== undefined && name === declaredName;
	const ofDeclaredName = allInherited.filter(
		(copy) => isDeclared(copy) && hasDeclaredName(copy),
	);
	const inherited = allInherited.filter(isDeclared);
	const addedName = fk.name ?? pgForeignKeyName(change.table, fk.columns);
	const namesake = allInherited.find(({ name }) => name === addedName);
	/** The diagnostic for a key that the partition has under other names than the declared one. */
	const otherName = (copies: readonly ForeignKeyIR[]) =>
		declaredName === undefined ||
		copies.length === 0 ||
		copies.some(hasDeclaredName)
			? []
			: [
					foreignKeyNameMismatch(
						change.table,
						fk,
						{ live: copies[0]!.name!, declared: declaredName },
						catalog.constraintNames,
						comparedSchema,
					),
				];
	let nameIsFreed = false;
	let parentHasName = false;
	let followsDestructiveChange = false;
	let followsParentKey = false;
	let losesOneOfSeveral = false;
	for (const { kind, meta, destructive } of ancestorChanges) {
		// A key that the partition already has when the parent gets another one can
		// be attached to it, or refuse it. DOWN then removes the partition's first.
		if (kind === 'add_foreign_key' || kind === 'alter_foreign_key') {
			const given = meta?.fk as ForeignKeyIR;
			followsParentKey ||=
				fkKey(given, comparedSchema) === fkKey(fk, comparedSchema) &&
				!isDeclared(given);
			const givenName =
				kind === 'add_foreign_key'
					? given.name
					: foreignKeyDifference(meta?.oldFk as ForeignKeyIR, given).replaces
						? (meta?.live as LiveForeignKeyState | undefined)?.name
						: undefined;
			parentHasName ||= givenName === addedName && !isDeclared(given);
		}
		if (kind !== 'drop_foreign_key' && kind !== 'alter_foreign_key') continue;
		const removed = (
			kind === 'drop_foreign_key' ? meta?.fk : meta?.oldFk
		) as ForeignKeyIR;
		if (inherited.length > 0 && isDeclared(removed)) {
			losesOneOfSeveral ||= inherited.length > 1;
			inherited.pop();
			followsDestructiveChange ||= destructive;
		}
		const replacement =
			kind === 'alter_foreign_key' ? (meta?.fk as ForeignKeyIR) : undefined;
		if (
			namesake !== undefined &&
			// Two copies of one definition can come from two ancestors.
			allInherited.filter((copy) =>
				isTakenForSame(copy, removed, comparedSchema),
			).length === 1 &&
			isTakenForSame(namesake, removed, comparedSchema) &&
			(replacement === undefined ||
				foreignKeyDifference(removed, replacement).replaces)
		) {
			nameIsFreed = true;
			followsDestructiveChange ||= destructive;
		}
		// The replacement has no name to validate yet.
		if (replacement !== undefined) {
			// The partition still has a foreign key of that name from its parent.
			followsParentKey ||= namesake !== undefined;
			if (
				ofDeclaredName.length === 0 &&
				isDeclared(replacement) &&
				(fk.notValid === true || replacement.notValid !== true)
			)
				// A replaced key gets its name again: the next comparison reads it.
				return foreignKeyDifference(removed, replacement).replaces
					? []
					: otherName(
							allInherited.filter((copy) =>
								isTakenForSame(copy, removed, comparedSchema),
							),
						);
		}
	}
	if (inherited.length === 0) {
		if (declaredNameIsTaken) return [addition()];
		if (namesake !== undefined && !nameIsFreed)
			return [foreignKeyNameTaken(change.table, fk, addedName)];
		// Added first, the key keeps the name and PostgreSQL gives the parent's another one.
		if (parentHasName && followsParentKey)
			return [foreignKeyNameTaken(change.table, fk, addedName, true)];
		return [
			{
				...change,
				meta: {
					...change.meta,
					...(followsDestructiveChange ? { followsDestructiveChange } : {}),
					...(followsParentKey ? { followsParentKey } : {}),
				},
			},
		];
	}
	// Which copy stays is not known: the next comparison reads it.
	if (losesOneOfSeveral) return [];
	const kept =
		ofDeclaredName[0] ??
		inherited.find(({ notValid }) => notValid !== true) ??
		inherited[0]!;
	if (fk.notValid === true || kept.notValid !== true) return otherName([kept]);
	return [
		...otherName([kept]),
		{
			kind: 'validate_constraint',
			table: change.table,
			destructive: false,
			details: `Validate FK constraint on (${fk.columns.join(', ')})`,
			meta: {
				fk,
				live: {
					name: kept.name!,
					period: false,
				} satisfies LiveForeignKeyState,
			},
		},
	];
}

/**
 * Whether a partition declared without a primary key keeps the one it has through an
 * ancestor, which PostgreSQL refuses to remove from the partition. The ancestor that owns
 * the key must be declared in the compared schema and keep it. When it loses its key, the
 * partition's goes with it and the removal records its name.
 */
function keepsInheritedPrimaryKey(
	table: string,
	schema: ModelIR,
	dbTables: ReadonlyMap<string, TableIR>,
	changesOf: (table: string) => readonly SchemaChange[],
): boolean {
	const catalog = dbTables.get(table)?.catalog;
	const owner = catalog?.primaryKeyOwner;
	const has = (name: string, kind: ChangeKind) =>
		changesOf(name).some((change) => change.kind === kind);
	return (
		owner !== undefined &&
		owner.schema === catalog?.schema &&
		schema.tables.has(owner.name) &&
		!has(owner.name, 'drop_primary_key') &&
		!has(table, 'add_primary_key')
	);
}

/**
 * Plan the changes of a declared partitioned table and its declared partitions
 * together. A partition has the columns of its parent, so their structure changes
 * on the parent only. Any other change stays on both, in the order that
 * `orderPartitionTrees` gives.
 */
function planPartitionTrees(
	changes: readonly SchemaChange[],
	schema: ModelIR,
	dbTables: ReadonlyMap<string, TableIR>,
	comparedSchema: string | undefined,
): readonly SchemaChange[] {
	const ancestorsOf = new Map<string, readonly string[]>();
	const parents = new Set<string>();
	for (const name of schema.tables.keys()) {
		const catalog = dbTables.get(name)?.catalog;
		if (catalog === undefined || catalog.ancestors.length === 0) continue;
		const declared = catalog.ancestors.flatMap((ancestor) =>
			ancestor.schema === catalog.schema && schema.tables.has(ancestor.name)
				? [ancestor.name]
				: [],
		);
		if (declared.length === 0) continue;
		ancestorsOf.set(name, declared);
		for (const ancestor of declared) parents.add(ancestor);
	}
	const byTable = new Map<string, SchemaChange[]>();
	for (const change of changes) {
		const others = byTable.get(change.table);
		if (others === undefined) byTable.set(change.table, [change]);
		else others.push(change);
	}
	const changesOf = (table: string) => byTable.get(table) ?? [];

	// A partition reads what its ancestors still need, not what they first asked for.
	const neededFor = new Map<SchemaChange, readonly SchemaChange[]>();
	const neededOf = (declared: SchemaChange): readonly SchemaChange[] => {
		const known = neededFor.get(declared);
		if (known !== undefined) return known;
		const needed = withInheritedForeignKey(
			declared,
			dbTables.get(declared.table)?.catalog,
			(ancestor) => changesOf(ancestor).flatMap(neededOf),
			comparedSchema,
		);
		neededFor.set(declared, needed);
		return needed;
	};
	const needed = changes.flatMap(neededOf);
	const planned = needed.flatMap((change) => {
		const catalog = dbTables.get(change.table)?.catalog;
		if (
			change.kind === 'drop_primary_key' &&
			keepsInheritedPrimaryKey(change.table, schema, dbTables, changesOf)
		)
			return [];
		const ancestors = ancestorsOf.get(change.table);
		if (ancestors === undefined && !parents.has(change.table)) return [change];
		if (
			PARENT_ONLY_KINDS.has(change.kind) &&
			ancestors?.some((name) =>
				changesOf(name).some((parent) =>
					repeatsParentChange(change, parent, catalog?.schema),
				),
			)
		)
			return [];
		return [
			{
				...change,
				meta: {
					...change.meta,
					partitionDepth: catalog?.ancestors.length ?? 0,
					// The default of a column belongs to each table: PostgreSQL would
					// overwrite the one that a declared partition has of its own.
					...(change.kind === 'alter_column_default' &&
					parents.has(change.table)
						? { withoutPartitions: true }
						: {}),
				},
			},
		];
	});
	return orderPartitionTrees(planned, 'up');
}

/** Whether the change adds or removes an object that a parent shares with its partitions. */
function partitionedObjectEffect({
	kind,
	meta,
}: SchemaChange): 'add' | 'remove' | undefined {
	switch (kind) {
		case 'create_index':
		case 'add_primary_key':
		case 'add_check_constraint':
		case 'add_foreign_key':
		case 'add_unique_constraint':
			return 'add';
		case 'drop_index':
		case 'drop_primary_key':
		case 'drop_check_constraint':
		case 'drop_foreign_key':
		case 'drop_unique_constraint':
			return 'remove';
		case 'alter_column_nullable':
			return meta?.nullable === true ? 'remove' : 'add';
		case 'alter_column_unique':
			return meta?.unique === true ? 'add' : 'remove';
		default:
			return undefined;
	}
}

/**
 * Order the statements of partition trees, without moving any other change.
 * PostgreSQL attaches what a partition already has when the parent gets it, and
 * refuses to remove from a partition what it has from its parent. So an object is
 * added from the partitions up, and removed from the parent down.
 */
export function orderPartitionTrees(
	changes: readonly SchemaChange[],
	direction: 'up' | 'down',
): readonly SchemaChange[] {
	const depthOf = ({ meta }: SchemaChange) =>
		meta?.partitionDepth as number | undefined;
	const slots = new Map<string, number[]>();
	for (const [position, change] of changes.entries()) {
		const effect = partitionedObjectEffect(change);
		if (effect === undefined || depthOf(change) === undefined) continue;
		const key = `${change.kind} ${effect}`;
		const positions = slots.get(key);
		if (positions === undefined) slots.set(key, [position]);
		else positions.push(position);
	}
	const ordered = [...changes];
	for (const [key, positions] of slots) {
		const adds = key.endsWith(' add') === (direction === 'up');
		const sorted = positions
			.map((position) => changes[position]!)
			.sort((left, right) =>
				adds
					? depthOf(right)! - depthOf(left)!
					: depthOf(left)! - depthOf(right)!,
			);
		for (const [index, position] of positions.entries())
			ordered[position] = sorted[index]!;
	}
	return ordered;
}

function compareColumns(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
	facts: {
		readonly schema: ReadonlyMap<string, ColumnDefaultFact> | undefined;
		readonly db: ReadonlyMap<string, ColumnDefaultFact> | undefined;
	},
): void {
	const schemaColMap = new Map(schema.columns.map((c) => [c.name, c]));
	const dbColMap = new Map(db.columns.map((c) => [c.name, c]));

	// Columns in schema but not in DB → add_column
	for (const [name, schemaCol] of schemaColMap) {
		if (!dbColMap.has(name)) {
			changes.push({
				kind: 'add_column',
				table: schema.name,
				column: name,
				destructive: false,
				details: `Add column "${name}" (${schemaCol.type}${schemaCol.nullable ? '' : ' NOT NULL'})`,
				meta: { column: schemaCol },
			});
			continue;
		}

		// Column exists in both → compare type, nullable, default
		const dbCol = dbColMap.get(name)!;
		compareColumnDetails(
			schema.name,
			schemaCol,
			dbCol,
			changes,
			sameDefaultByFact(
				{ column: schemaCol, fact: facts.schema?.get(name) },
				{ column: dbCol, fact: facts.db?.get(name) },
			),
			isLiveGeneratedDefault(schemaCol, {
				column: dbCol,
				fact: facts.db?.get(name),
			}),
		);
	}

	// Columns in DB but not in schema → drop_column
	for (const [name] of dbColMap) {
		if (!schemaColMap.has(name)) {
			changes.push({
				kind: 'drop_column',
				table: schema.name,
				column: name,
				destructive: true,
				details: `Drop column "${name}"`,
			});
		}
	}
}

const MISSING_SEQUENCE =
	': the column has no sequence of its own in the database. Write an integer type without autoIncrement and without a serial word, or create a sequence owned by the column and make it the default';

function compareColumnDetails(
	tableName: string,
	schema: ColumnIR,
	db: ColumnIR,
	changes: SchemaChange[],
	sameDefault: boolean | undefined,
	liveGeneratedDefault: boolean,
): void {
	const changeStart = changes.length;
	const liveGeneratedSequence = db.autoIncrement === true;
	const declaredGeneratedSequence =
		schema.default === undefined && schema.autoIncrement === true;
	const generatedSequenceChanged =
		declaredGeneratedSequence !== liveGeneratedSequence &&
		!liveGeneratedDefault;
	if (generatedSequenceChanged) {
		const direction = declaredGeneratedSequence ? 'Enable' : 'Disable';
		changes.push({
			kind: 'alter_column_auto_increment',
			table: tableName,
			column: schema.name,
			destructive: true,
			details: `${direction} generated auto-increment for "${schema.name}"${declaredGeneratedSequence ? MISSING_SEQUENCE : ''}`,
			meta: {
				column: schema,
				fromColumn: db,
				autoIncrement: declaredGeneratedSequence,
				previousAutoIncrement: liveGeneratedSequence,
				transition: declaredGeneratedSequence ? 'enable' : 'disable',
			},
		});
	}

	// Type change — prefer originalDbType when both sides carry it (e.g. vector(768) → vector(1024)).
	// Compare via dbTypesEqual so equivalent spellings (varchar ≡ character varying,
	// timestamptz ≡ timestamp with time zone, int4 ≡ integer) do NOT false-diff, while
	// real modifier changes (timestamptz(3) → timestamptz(6)) still do.
	// Compare the BARE type spelling for equality (so `public.status` ≡ a bare
	// `status` carrying an equal schema identity) and let the schema IDENTITY carry
	// any schema difference — avoids double-counting the schema and false-diffing a
	// qualified string against an equivalent bare+field column.
	const carriedOriginalDbType = (column: ColumnIR): string | undefined => {
		const originalDbType = column.originalDbType;
		return originalDbType?.trim() ? originalDbType : undefined;
	};
	const schemaOriginalDbType = carriedOriginalDbType(schema);
	const dbOriginalDbType = carriedOriginalDbType(db);
	const bothCarryOriginalDbType =
		schemaOriginalDbType !== undefined && dbOriginalDbType !== undefined;
	const physicalTypesDiffer =
		bothCarryOriginalDbType &&
		columnDbTypesDiffer(
			{ ...schema, originalDbType: schemaOriginalDbType },
			{ ...db, originalDbType: dbOriginalDbType },
		);
	const emittedTypeMatchesLiveOriginalDbType = emitsLiveBuiltInType(schema, db);
	// SMALLSERIAL, SERIAL and BIGSERIAL: the width that the DDL writes decides.
	const integerWidths =
		liveGeneratedSequence &&
		(declaredGeneratedSequence ||
			(liveGeneratedDefault && bothCarryOriginalDbType))
			? [schema, db].map((column) =>
					pgBuiltInTypeFamily(renderColumnDbType(column)),
				)
			: [];
	const typeChanged =
		integerWidths[0] !== undefined && integerWidths[1] !== undefined
			? integerWidths[0] !== integerWidths[1]
			: bothCarryOriginalDbType
				? physicalTypesDiffer
				: !areTypesEquivalent(schema.type, db.type) &&
					!emittedTypeMatchesLiveOriginalDbType;

	if (typeChanged && bothCarryOriginalDbType) {
		// Both have originalDbType and they differ → precision/type change.
		changes.push({
			kind: 'alter_column_type',
			table: tableName,
			column: schema.name,
			destructive: true,
			// Render with the schema so a schema-only change reads e.g.
			// `"tenant_1".status` to `"public".status`, not `status` to `status`.
			details: `Change type of "${schema.name}" from ${renderColumnDbType(db)} to ${renderColumnDbType(schema)}${spellingAdvice(schema.originalDbType)}`,
			meta: {
				fromType: db.originalDbType,
				toType: schema.originalDbType,
				column: schema,
				fromColumn: db,
			},
		});
	} else if (typeChanged) {
		// Fall back to base type comparison (original behavior)
		changes.push({
			kind: 'alter_column_type',
			table: tableName,
			column: schema.name,
			destructive: true,
			details: `Change type of "${schema.name}" from ${integerWidths[1] ?? db.type} to ${integerWidths[0] ?? schema.type}`,
			meta: {
				fromType: integerWidths[1] ?? db.type,
				toType: integerWidths[0] ?? schema.type,
				column: schema,
			},
		});
	}

	if (
		(declaredGeneratedSequence || liveGeneratedDefault) &&
		liveGeneratedSequence &&
		typeChanged
	) {
		changes.splice(changeStart, 0, {
			kind: 'alter_column_auto_increment',
			table: tableName,
			column: schema.name,
			destructive: true,
			details: `Retype generated auto-increment for "${schema.name}"`,
			meta: {
				column: schema,
				fromColumn: db,
				autoIncrement: true,
				previousAutoIncrement: true,
				transition: 'retype',
			},
		});
	}

	// Nullable change
	if (schema.nullable !== db.nullable) {
		changes.push({
			kind: 'alter_column_nullable',
			table: tableName,
			column: schema.name,
			destructive: false,
			details: `Change nullable of "${schema.name}" from ${db.nullable} to ${schema.nullable}`,
			meta: { nullable: schema.nullable, oldNullable: db.nullable },
		});
	}

	// Default change — a label or a sequence, else normalized string representations
	const schemaDefault = normalizeDefault(schema.default);
	const dbDefault = normalizeDefault(db.default);
	const ignoreGeneratedSequenceDefault =
		generatedSequenceChanged ||
		liveGeneratedDefault ||
		(declaredGeneratedSequence &&
			liveGeneratedSequence &&
			schema.default === undefined &&
			(db.default === undefined || isGeneratedSequenceDefault(db.default)));
	if (
		!ignoreGeneratedSequenceDefault &&
		!(sameDefault ?? schemaDefault === dbDefault)
	) {
		changes.push({
			kind: 'alter_column_default',
			table: tableName,
			column: schema.name,
			destructive: false,
			details: `Change default of "${schema.name}" from ${dbDefault ?? 'none'} to ${schemaDefault ?? 'none'}`,
			meta: { default: schema.default, oldDefault: db.default },
		});
	}

	// Unique change — missing unique is equivalent to false
	const schemaUnique = schema.unique === true;
	const dbUnique = db.unique === true;
	if (schemaUnique !== dbUnique) {
		changes.push({
			kind: 'alter_column_unique',
			table: tableName,
			column: schema.name,
			destructive: schemaUnique === false,
			details: `Change unique of "${schema.name}" from ${dbUnique} to ${schemaUnique}`,
			meta: {
				unique: schemaUnique,
				...((schemaUnique
					? schema.uniqueConstraintName
					: db.uniqueConstraintName) !== undefined
					? {
							constraintName: schemaUnique
								? schema.uniqueConstraintName
								: db.uniqueConstraintName,
						}
					: {}),
			},
		});
	}

	// Collation change
	if ((schema.collation ?? null) !== (db.collation ?? null)) {
		changes.push({
			kind: 'alter_column_collation',
			table: tableName,
			column: schema.name,
			destructive: false,
			details: `Change collation of "${schema.name}" to ${schema.collation ?? 'default'}`,
			meta: { column: schema },
		});
	}

	// Identity change
	if ((schema.identity ?? null) !== (db.identity ?? null)) {
		changes.push({
			kind: 'alter_column_identity',
			table: tableName,
			column: schema.name,
			destructive: false,
			details: `Change identity of "${schema.name}" to ${schema.identity ?? 'none'}`,
			meta: { column: schema, previousIdentity: db.identity },
		});
	}
}

// ============================================================================
// Type Equivalence
// ============================================================================

/**
 * Type equivalence classes — groups of ColumnTypes that map to the same
 * PostgreSQL data type and should not trigger alter_column_type.
 *
 * - timestamp/datetime → both are TIMESTAMPTZ
 *
 * Note: number/integer are NOT equivalent because `number` can represent
 * NUMERIC(precision,scale) via originalDbType, which differs from INTEGER.
 */
const TYPE_EQUIVALENCE: ReadonlyMap<string, string> = new Map([
	['timestamp', 'timestamptz'],
	['datetime', 'timestamptz'],
]);

function areTypesEquivalent(a: string, b: string): boolean {
	if (a === b) return true;
	const canonA = TYPE_EQUIVALENCE.get(a);
	const canonB = TYPE_EQUIVALENCE.get(b);
	return canonA !== undefined && canonA === canonB;
}

// ============================================================================
// Default Normalization
// ============================================================================

/**
 * Return a default's comparable representation without interpreting SQL.
 *
 * The pure comparator unwraps `{ sql }` and stringifies scalar values, then
 * compares the resulting strings verbatim. It no longer strips PostgreSQL
 * casts or attempts to recognise PostgreSQL's deparser output: live PostgreSQL
 * diffs canonicalise both sides through PostgreSQL first. A developer-authored
 * `{ sql }` default has the same meaning as an introspected `{ sql }` default
 * on this pure path.
 */
function normalizeDefault(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;

	if (typeof value === 'object' && value !== null && 'sql' in value) {
		const rawSql = (value as Record<string, unknown>).sql;
		if (typeof rawSql !== 'string') {
			throw new Error(
				`normalizeDefault({ sql }): expected string, got ${typeof rawSql}`,
			);
		}
		return rawSql;
	}
	const sequence = sequenceOfDefault(value);
	if (sequence !== undefined)
		return `the next value of sequence ${JSON.stringify(sequence)}`;

	return String(value);
}

function isGeneratedSequenceDefault(value: unknown): boolean {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false;
	const sql = (value as Record<string, unknown>).sql;
	return (
		typeof sql === 'string' && /^nextval\('([^']|'')*'::regclass\)$/.test(sql)
	);
}

// ============================================================================
// Primary Key Comparison
// ============================================================================

/** The options of the keys that both sides have. A key to add or to remove has its own change. */
function compareKeyOptions(
	schema: TableIR,
	db: TableIR,
	desired: readonly PgObservedKeyOptions[],
	live: readonly PgObservedKeyOptions[],
	changes: SchemaChange[],
	lost: ReadonlyMap<string, SchemaChange>,
): void {
	const inBoth = ({ column }: PgObservedKeyOptions) =>
		column === undefined
			? normalizePK(db.primaryKey).length > 0 && samePrimaryKey(schema, db)
			: hasUniqueColumn(schema, column) && hasUniqueColumn(db, column);
	const optionsOf = ({ options, include }: PgObservedKeyOptions) =>
		options.replace(
			'INCLUDE',
			() => `INCLUDE (${include.map(quoteAny).join(', ')})`,
		);
	const report = (
		keys: readonly PgObservedKeyOptions[],
		others: readonly PgObservedKeyOptions[],
		sentence: (key: string, fact: PgObservedKeyOptions) => string,
	) => {
		// The options of a column compare as a set, one key for one key. The name only
		// decides which of several equal keys is left.
		const free = new Set(others);
		const take = (key: PgObservedKeyOptions, sameName: boolean) => {
			for (const other of free) {
				if (
					other.column === key.column &&
					(!sameName || other.name === key.name) &&
					optionsOf(other) === optionsOf(key)
				)
					return free.delete(other);
			}
			return false;
		};
		const different = keys
			.filter(inBoth)
			.filter((key) => !take(key, true))
			.filter((key) => !take(key, false));
		for (const key of different) {
			changes.push({
				kind: 'key_option_mismatch',
				table: key.table,
				destructive: false,
				details: sentence(
					`${optionsOf(key)} on the ${key.column === undefined ? 'primary key' : 'UNIQUE constraint'} ${quoteAny(key.name)} of ${quoteAny(key.table)}`,
					key,
				),
				meta: { keyOptions: key },
			});
		}
	};
	report(live, desired, (key, { name }) => {
		const text = `The database has ${key}, which the schema does not declare`;
		const columns = (
			lost.get(name)?.meta?.lostNeeds as readonly NeededColumn[] | undefined
		)?.map(({ column }) => column!);
		return columns === undefined
			? text
			: `${text}. The removal of ${quotedList(columns)} removes the key too: ${keyOutcome(db, `adds it again without ${quotedList(columns)}`)}`;
	});
	report(
		desired,
		live,
		(key) => `The schema has ${key}, which the database does not have`,
	);
}

function hasUniqueColumn(table: TableIR, name: string): boolean {
	return table.columns.some((column) => column.name === name && column.unique);
}

function samePrimaryKey(left: TableIR, right: TableIR): boolean {
	const columns = normalizePK(left.primaryKey);
	const others = normalizePK(right.primaryKey);
	return (
		columns.length === others.length &&
		columns.every((column, index) => column === others[index])
	);
}

function comparePrimaryKeys(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
): void {
	if (samePrimaryKey(schema, db)) return;
	const schemaPK = normalizePK(schema.primaryKey);
	const dbPK = normalizePK(db.primaryKey);

	// PK in schema but not in DB → add
	if (schemaPK.length > 0 && dbPK.length === 0) {
		changes.push({
			kind: 'add_primary_key',
			table: schema.name,
			destructive: false,
			details: `Add primary key (${schemaPK.join(', ')})`,
			meta: { columns: schemaPK, name: schema.primaryKeyName },
		});
		return;
	}

	// PK in DB but not in schema → drop
	if (schemaPK.length === 0 && dbPK.length > 0) {
		changes.push({
			kind: 'drop_primary_key',
			table: schema.name,
			destructive: true,
			details: `Drop primary key (${dbPK.join(', ')})`,
			meta: { columns: dbPK, name: db.primaryKeyName },
		});
		return;
	}

	// PK differs → drop + add. Like same-name index replacements, both halves
	// must be all-or-nothing when destructive changes are excluded.
	changes.push({
		kind: 'drop_primary_key',
		table: schema.name,
		destructive: true,
		details: `Drop primary key (${dbPK.join(', ')})`,
		meta: { columns: dbPK, name: db.primaryKeyName },
	});
	changes.push({
		kind: 'add_primary_key',
		table: schema.name,
		destructive: true,
		details: `Add primary key (${schemaPK.join(', ')})`,
		meta: { columns: schemaPK, name: schema.primaryKeyName },
	});
}

function normalizePK(pk: string | readonly string[] | undefined): string[] {
	if (!pk) return [];
	if (typeof pk === 'string') return [pk];
	return Array.from(pk);
}

function assertComputedNamesOfPlanAreFree(
	physical: PgPhysicalModel,
	changes: readonly SchemaChange[],
): void {
	const key = (...parts: readonly (string | undefined)[]) => parts.join('\0');
	const creations = new Set<string>();
	for (const { kind, table, column, meta } of changes) {
		if (kind === 'create_table' || kind === 'add_primary_key')
			creations.add(key(kind, table));
		// For a new column PostgreSQL chooses a free name itself.
		else if (kind === 'alter_column_unique' && meta?.unique === true)
			creations.add(key(kind, table, column));
	}
	assertPgComputedNamesAreFree(
		physical,
		({ table, column }) =>
			creations.has(key('create_table', table)) ||
			creations.has(
				column === undefined
					? key('add_primary_key', table)
					: key('alter_column_unique', table, column),
			),
	);
}

// ============================================================================
// Foreign Key Comparison
// ============================================================================

function assertNamedForeignKeyPlan(changes: readonly SchemaChange[]): void {
	// A schema snapshot cannot see every inbound FK, so this path does not plan
	// the removal of a table or a column another one may reference.
	const rejected = changes.filter(
		({ kind, meta }) =>
			kind === 'drop_foreign_key' ||
			// Introspection recorded the name of a live key it read.
			(kind === 'alter_foreign_key' &&
				catalogueForeignKeyName(meta?.oldFk as ForeignKeyIR) === undefined) ||
			kind === 'drop_table' ||
			kind === 'drop_column',
	);
	const first = rejected[0];
	if (!first) return;
	const table = escapeDiagnosticText(first.table);
	const fk = (first.meta?.oldFk ?? first.meta?.fk) as ForeignKeyIR | undefined;
	if (fk) {
		const operation =
			first.kind === 'alter_foreign_key' ? 'replacement' : 'removal';
		throw new PgNamedForeignKeyPlanRefusal(
			rejected,
			`Named foreign key ${operation} is not supported on ${table}: ${JSON.stringify(foreignKeyLabel(fk))}`,
		);
	}
	const object =
		first.column === undefined
			? `table ${table}`
			: `column ${table}.${escapeDiagnosticText(first.column)}`;
	throw new PgNamedForeignKeyPlanRefusal(
		rejected,
		`Named foreign key plan cannot remove ${object}`,
	);
}

function compareForeignKeys(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
	comparedSchema: string | undefined,
	fkMatches: {
		table: string;
		declared: ForeignKeyIR;
		live: ForeignKeyIR;
		liveFacts?: LiveForeignKeyFact;
	}[],
	liveFacts: readonly LiveForeignKeyFact[] | undefined,
): void {
	const dbFKs = db.foreignKeys;

	const schemaFKMap = declaredForeignKeysByKey(schema, comparedSchema);
	// Each live foreign key takes its fact before they are grouped by key.
	const factOf = bindForeignKeyFacts(dbFKs, liveFacts ?? [], comparedSchema);
	const dbFKMap = new Map<
		string,
		{
			readonly fk: ForeignKeyIR;
			readonly facts?: LiveForeignKeyFact;
			readonly live?: LiveForeignKeyState;
		}[]
	>();
	for (const read of dbFKs) {
		const facts = factOf.get(read);
		if (liveFacts !== undefined && facts === undefined)
			throw new Error(
				`live schema comparison has no catalogue facts for foreign key ${read.columns.join(', ')} on ${db.name}`,
			);
		const fk = withForeignKeyFacts(read, facts);
		const live = liveForeignKeyState(read, fk, facts);
		const key = fkKey(fk, comparedSchema);
		const occurrences = dbFKMap.get(key) ?? [];
		occurrences.push({
			fk,
			...(facts === undefined ? {} : { facts }),
			...(live === undefined ? {} : { live }),
		});
		dbFKMap.set(key, occurrences);
	}
	const matched = new Set<ForeignKeyIR>();

	// FKs in schema but not in DB → add
	for (const [key, declaration] of schemaFKMap) {
		const name = readForeignKeyName(declaration);
		const declaredName = declaredForeignKeyName(declaration);
		const fk =
			declaredName === undefined
				? declaration
				: recordForeignKeyName({ ...declaration, name: declaredName }, name);
		// A name that introspection recorded is not declared: an addition to an
		// existing table takes the derived one.
		const addressed =
			name?.source === 'catalog' && name.name === declaration.name
				? {
						...declaration,
						name: pgForeignKeyName(schema.name, declaration.columns),
					}
				: fk;
		const occurrences = dbFKMap.get(key) ?? [];
		const nameOf = (occurrence: (typeof occurrences)[number]) =>
			occurrence.live?.name ?? occurrence.fk.name;
		// The partition has the declared key through its parent, beside another of its own.
		const isInherited =
			declaredName !== undefined &&
			!occurrences.some((occurrence) => nameOf(occurrence) === declaredName) &&
			db.catalog?.inheritedForeignKeys?.some(
				(copy) =>
					copy.name === declaredName && fkKey(copy, comparedSchema) === key,
			) === true;
		if (occurrences.length === 0 || isInherited) {
			changes.push({
				kind: 'add_foreign_key',
				table: schema.name,
				destructive: false,
				details: `Add FK (${fk.columns.join(', ')}) → ${fk.references.table}(${fk.references.columns.join(', ')})`,
				meta: { fk: addressed },
			});
		} else {
			// FK exists in both. An ordinary declaration takes an ordinary key before a temporal one.
			const sameKind = occurrences.filter(
				(occurrence) =>
					(occurrence.fk.period === true) === (fk.period === true),
			);
			const candidates = sameKind.length > 0 ? sameKind : occurrences;
			// A recorded name is no declaration, but it still tells its key from others.
			const ofName =
				name &&
				candidates.find((occurrence) => nameOf(occurrence) === name.name);
			// The renderers refuse a temporal key that only an ordinary declaration matches.
			if (name !== undefined && ofName === undefined && sameKind.length > 0) {
				const ambiguous = foreignKeyAmbiguous(
					schema.name,
					fk,
					name.name,
					candidates.map((occurrence) => ({
						fk: occurrence.fk,
						name: nameOf(occurrence),
					})),
					db.catalog?.constraintNames,
					comparedSchema,
				);
				if (ambiguous !== undefined) {
					for (const candidate of candidates) matched.add(candidate.fk);
					changes.push(ambiguous);
					continue;
				}
			}
			const { fk: dbFK, facts, live } = ofName ?? candidates.at(-1)!;
			matched.add(dbFK);
			fkMatches.push({
				table: schema.name,
				declared: fk,
				live: dbFK,
				...(facts === undefined ? {} : { liveFacts: facts }),
			});
			const difference = foreignKeyDifference(dbFK, fk);
			// No statement changes a key from, to or within PERIOD: both renderers refuse any difference.
			const temporal = dbFK.period === true || fk.period === true;
			const alterNeeded =
				difference.replaces ||
				difference.timing ||
				difference.stopsEnforcing ||
				(temporal && (difference.startsEnforcing || difference.validates));
			const currentName = live?.name ?? dbFK.name;
			const changeMeta =
				live !== undefined
					? { fk: addressed, live }
					: declaredName !== undefined && currentName !== undefined
						? {
								fk: recordForeignKeyName(
									{ ...fk, name: currentName },
									{ name: currentName, source: 'catalog' },
								),
							}
						: { fk: addressed };
			if (
				declaredName !== undefined &&
				currentName !== undefined &&
				currentName !== declaredName
			)
				changes.push(
					foreignKeyNameMismatch(
						schema.name,
						fk,
						{ live: currentName, declared: declaredName },
						db.catalog?.constraintNames,
						comparedSchema,
					),
				);
			// A blocking state is a diagnostic change that renders no SQL and replaces any DDL for the pair.
			if (difference.startsEnforcing && !temporal) {
				const addedName =
					fk.name ??
					catalogueForeignKeyName(fk) ??
					pgForeignKeyName(schema.name, fk.columns);
				const liveName = currentName ?? addedName;
				const repair = `ALTER TABLE ${quoteAny(comparedSchema ?? 'public')}.${quoteAny(schema.name)} ALTER CONSTRAINT ${quoteAny(liveName)} ENFORCED`;
				changes.push({
					kind: 'foreign_key_not_enforced',
					table: schema.name,
					destructive: false,
					details: `foreign key ${liveName} on ${schema.name}: it is NOT ENFORCED; remove the rows that break it, then run ${repair}`,
					meta: { fk, liveName, declaredName: addedName, repair },
				});
				continue;
			}
			if (alterNeeded) {
				changes.push({
					kind: 'alter_foreign_key',
					table: schema.name,
					// Accepting rows the key refused, or a constraint DOWN cannot restore, needs consent.
					destructive:
						difference.loosens ||
						(live !== undefined && live.restore === undefined),
					details: `Alter FK (${fk.columns.join(', ')}) — ${difference.details.join('; ')}`,
					meta: {
						...changeMeta,
						previousOnDelete: dbFK.onDelete ?? 'NO ACTION',
						oldFk: dbFK,
					},
				});
			}
			// A replacement already adds the key validated.
			if (difference.validates && !difference.replaces && !temporal) {
				changes.push({
					kind: 'validate_constraint',
					table: schema.name,
					destructive: false,
					details: `Validate FK constraint on (${fk.columns.join(', ')})${alterNeeded ? ' — NOT VALID → VALID' : ''}`,
					meta: changeMeta,
				});
			}
		}
	}

	// FKs in DB but not in schema → drop
	for (const [key, occurrences] of dbFKMap) {
		for (const { fk, live } of occurrences) {
			if (fk.period === true && !matched.has(fk)) {
				const name = live?.name ?? foreignKeyLabel(fk);
				changes.push({
					kind: 'undeclared_temporal_foreign_key',
					table: schema.name,
					destructive: false,
					details: `foreign key ${name} on ${schema.name}: it is temporal (PERIOD); dbsp cannot declare it and does not plan its removal`,
					meta: { fk, liveName: name },
				});
				continue;
			}
			if (schemaFKMap.has(key)) continue;
			// Without a catalogue name, one derived name addresses every occurrence.
			if (live === undefined && fk !== occurrences.at(-1)!.fk) continue;
			changes.push({
				kind: 'drop_foreign_key',
				table: schema.name,
				destructive: true,
				details: `Drop FK (${fk.columns.join(', ')}) → ${fk.references.table}(${fk.references.columns.join(', ')})`,
				meta: { fk, ...(live === undefined ? {} : { live }) },
			});
		}
	}
}

/** Quotes any name for a statement that the user runs. */
function quoteAny(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/** The name that `ref({ name })` gives the key. */
function declaredForeignKeyName(fk: ForeignKeyIR): string | undefined {
	const recorded = readForeignKeyName(fk);
	return recorded?.source === 'declaration' ? recorded.name : undefined;
}

/** The key has another name than the declared one. The user runs the statement that renames it. */
function foreignKeyNameMismatch(
	table: string,
	fk: ForeignKeyIR,
	names: { readonly live: string; readonly declared: string },
	constraintNames: readonly string[] | undefined,
	comparedSchema: string | undefined,
): SchemaChange {
	const { live, declared } = names;
	const rename = `ALTER TABLE ${quoteAny(comparedSchema ?? 'public')}.${quoteAny(table)} RENAME CONSTRAINT ${quoteAny(live)} TO ${quoteAny(declared)}`;
	// Names that do not hold the live one were read at another moment.
	const known = constraintNames?.includes(live) ? constraintNames : undefined;
	const taken = known?.includes(declared);
	const advice =
		taken === undefined
			? `; check that no other constraint of the table has that name, then rename it`
			: taken
				? `, and another constraint of the table has that name; rename or remove that one, then compare again`
				: `; rename it with ${rename}`;
	return {
		kind: 'foreign_key_name_mismatch',
		table,
		destructive: false,
		details: `foreign key ${live} on ${table}: it is named ${live}, not ${declared}${advice}`,
		meta: {
			fk,
			liveName: live,
			declaredName: declared,
			...(taken === false ? { repair: rename } : {}),
		},
	};
}

/**
 * Several live keys could be the one of that name, none has it, and they differ: comparing
 * any of them would be a guess. Keys that are alike all give the same answer.
 */
function foreignKeyAmbiguous(
	table: string,
	fk: ForeignKeyIR,
	name: string,
	keys: readonly {
		readonly fk: ForeignKeyIR;
		readonly name: string | undefined;
	}[],
	constraintNames: readonly string[] | undefined,
	comparedSchema: string | undefined,
): SchemaChange | undefined {
	const [first, ...others] = keys;
	const differences = others.flatMap((other) => {
		const { details } = foreignKeyDifference(first!.fk, other.fk);
		const validity = ({ fk: { notValid } }: typeof other) =>
			notValid === true ? 'NOT VALID' : 'VALID';
		const all =
			validity(first!) === validity(other)
				? details
				: [
						...details.filter((detail) => !detail.includes('VALID →')),
						`${validity(first!)} → ${validity(other)}`,
					];
		return all.length === 0
			? []
			: [`${first!.name} → ${other.name}: ${all.join('; ')}`];
	});
	if (differences.length === 0 || keys.some((key) => key.name === undefined))
		return undefined;
	const names = keys.map((key) => key.name!);
	const renames = names.map(
		(live) =>
			`ALTER TABLE ${quoteAny(comparedSchema ?? 'public')}.${quoteAny(table)} RENAME CONSTRAINT ${quoteAny(live)} TO ${quoteAny(name)}`,
	);
	const advice = constraintNames?.includes(name)
		? `another constraint of the table has that name; rename or remove that one, then compare again`
		: names.every((live) => constraintNames?.includes(live))
			? `rename the right one with ${renames.join(' or ')}, then compare again`
			: `check that no other constraint of the table has that name, rename the right one, then compare again`;
	return {
		kind: 'foreign_key_ambiguous',
		table,
		destructive: false,
		details: `foreign key ${name} on ${table}: several foreign keys, ${names.join(', ')}, have its columns and its reference, none has its name, and they differ (${differences.join(', ')}); ${advice}`,
		meta: { fk, liveName: name, declaredName: name },
	};
}

/** Takes the place of the addition of a key whose name another constraint has or gets. */
function foreignKeyNameTaken(
	table: string,
	fk: ForeignKeyIR,
	name: string,
	byParent = false,
): SchemaChange {
	const reason = byParent
		? `the partition gets a foreign key named ${name} from its parent; declare another name for one of them, then compare again`
		: `another constraint of the table is named ${name}; rename or remove that one, then compare again`;
	return {
		kind: 'foreign_key_name_taken',
		table,
		destructive: false,
		details: `foreign key ${name} on ${table}: it cannot be added, because ${reason}`,
		meta: { fk, liveName: name, declaredName: name },
	};
}

/** The difference a managed run acts on: a diagnostic about a key that dbsp leaves alone is no drift. */
export function managedSchemaDiff(diff: SchemaDiff): SchemaDiff {
	return {
		...diff,
		changes: diff.changes.filter(
			({ kind }) =>
				kind !== 'undeclared_temporal_foreign_key' &&
				kind !== 'foreign_key_name_mismatch' &&
				kind !== 'key_option_mismatch',
		),
	};
}

/** The name introspection recorded on a foreign key. */
function catalogueForeignKeyName(fk: ForeignKeyIR): string | undefined {
	const recorded = readForeignKeyName(fk);
	return recorded?.source === 'catalog' ? recorded.name : undefined;
}

/**
 * The fact of each live foreign key: the one of its shape with its recorded name, else with the name its reader gave, else the next unused one.
 */
export function bindForeignKeyFacts(
	foreignKeys: readonly ForeignKeyIR[],
	facts: readonly LiveForeignKeyFact[],
	comparedSchema: string | undefined,
): Map<ForeignKeyIR, LiveForeignKeyFact> {
	const unused = groupFacts(facts, (fact) => fkKey(fact, comparedSchema));
	const bound = new Map<ForeignKeyIR, LiveForeignKeyFact>();
	for (const nameOf of [
		catalogueForeignKeyName,
		(fk: ForeignKeyIR) => fk.name,
		undefined,
	])
		for (const fk of foreignKeys) {
			if (bound.has(fk)) continue;
			const candidates = unused.get(fkKey(fk, comparedSchema)) ?? [];
			const index =
				nameOf === undefined
					? 0
					: candidates.findIndex((fact) => fact.name === nameOf(fk));
			const [fact] = index < 0 ? [] : candidates.splice(index, 1);
			if (fact !== undefined) bound.set(fk, fact);
		}
	return bound;
}

/** A fact that states everything introspection reads; a caller's own fact may not. */
export function isCompleteForeignKeyFact(
	fact: LiveForeignKeyFact,
): fact is Required<LiveForeignKeyFact> {
	return [
		fact.notValid,
		fact.notEnforced,
		fact.period,
		fact.deferrable,
		fact.initiallyDeferred,
		fact.matchFull,
		fact.deleteColumnList,
	].every((value) => typeof value === 'boolean');
}

/** The key with the state its catalogue fact gives, which a caller's model can leave out. */
export function withForeignKeyFacts(
	fk: ForeignKeyIR,
	facts: LiveForeignKeyFact | undefined,
): ForeignKeyIR {
	if (facts === undefined) return fk;
	const {
		deferrable: _deferrable,
		deferred: _deferred,
		notEnforced: _notEnforced,
		notValid: _notValid,
		...definition
	} = fk;
	const deferred = facts.initiallyDeferred ?? fk.deferred;
	const deferrable = facts.deferrable ?? fk.deferrable;
	return recordForeignKeyName(
		{
			...definition,
			...(deferred
				? { deferred: true }
				: deferrable
					? { deferrable: true }
					: {}),
			...(facts.notEnforced
				? { notEnforced: true }
				: facts.notValid
					? { notValid: true }
					: {}),
			...(facts.matchFull === true ? { match: 'FULL' as const } : {}),
			...(facts.period === true ? { period: true } : {}),
		},
		readForeignKeyName(fk),
	);
}

/** Whether the model states everything the fact says about the definition. */
function statesForeignKeyFact(
	fk: ForeignKeyIR,
	facts: LiveForeignKeyFact,
): boolean {
	return (
		isCompleteForeignKeyFact(facts) &&
		(fk.match === 'FULL') === facts.matchFull &&
		(fk.onDeleteColumns !== undefined) === facts.deleteColumnList
	);
}

/** `read` is the key as its model has it, `fk` the same key with its facts. */
function liveForeignKeyState(
	read: ForeignKeyIR,
	fk: ForeignKeyIR,
	facts: LiveForeignKeyFact | undefined,
): LiveForeignKeyState | undefined {
	const name = facts?.name ?? catalogueForeignKeyName(read);
	if (name === undefined) return undefined;
	const restorable =
		fk.period !== true &&
		(facts === undefined || statesForeignKeyFact(read, facts)) &&
		hasRenderableIdentifiers(fk);
	return {
		name,
		period: fk.period === true,
		...(restorable ? { restore: fk } : {}),
	};
}

/** Whether the renderers' identifier rule accepts every identifier of the constraint's definition. */
function hasRenderableIdentifiers(fk: ForeignKeyIR): boolean {
	try {
		for (const column of [
			...fk.columns,
			...fk.references.columns,
			...(fk.onDeleteColumns ?? []),
		])
			validateIdentifier(column, 'alias');
		validateIdentifier(fk.references.table, 'table');
		if (fk.references.schema !== undefined)
			validateIdentifier(fk.references.schema, 'schema');
		return true;
	} catch {
		return false;
	}
}

/** Facts grouped by `key`, each group in catalogue order. */
function groupFacts<Fact>(
	facts: readonly Fact[],
	key: (fact: Fact) => string,
): Map<string, Fact[]> {
	const groups = new Map<string, Fact[]>();
	for (const fact of facts) {
		const group = groups.get(key(fact));
		if (group === undefined) groups.set(key(fact), [fact]);
		else group.push(fact);
	}
	return groups;
}

/** The table's declared foreign keys by key; two declarations of one key refuse, since one would hide the other. */
function declaredForeignKeysByKey(
	table: TableIR,
	comparedSchema: string | undefined,
): Map<string, ForeignKeyIR> {
	const byKey = new Map<string, ForeignKeyIR>();
	for (const fk of table.foreignKeys) {
		const key = fkKey(fk, comparedSchema);
		const earlier = byKey.get(key);
		if (earlier !== undefined)
			throw new Error(
				`schema comparison refuses table ${table.name}: foreign keys ${earlier.name ?? `(${earlier.columns.join(', ')})`} and ${fk.name ?? `(${fk.columns.join(', ')})`} declare the same columns and reference`,
			);
		byKey.set(key, fk);
	}
	return byKey;
}

/** Whether a foreign-key reference targets the compared schema: no schema, or that schema (default `public`). */
export function isLocalReference(
	references: { readonly schema?: string | undefined },
	comparedSchema: string | undefined,
): boolean {
	return (
		references.schema === undefined ||
		references.schema === (comparedSchema ?? 'public')
	);
}

export function fkKey(
	fk: Pick<ForeignKeyIR, 'columns' | 'references'>,
	comparedSchema: string | undefined,
): string {
	// A structured key: column names containing separators cannot collide.
	return JSON.stringify([
		isLocalReference(fk.references, comparedSchema)
			? null
			: fk.references.schema,
		fk.columns,
		fk.references.table,
		fk.references.columns,
	]);
}

// ============================================================================
// Index Comparison
// ============================================================================

function createAutomaticIndexChange(
	item: PgAutomaticIndex,
	schema?: string,
	partitioned = false,
): SchemaChange {
	return {
		kind: 'create_index',
		table: item.table,
		destructive: false,
		details: `Create automatic foreign-key index ${item.index.name} on (${item.column})`,
		meta: {
			index: item.index,
			automaticForeignKeyIndex: true,
			...(schema === undefined ? {} : { indexSchema: schema }),
			...(partitioned ? { unsafePartitionIndexCreation: true } : {}),
		},
	};
}

function compareIndexes(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
	indexMatches: { table: string; declared: IndexIR; live: IndexIR }[],
	missingConstraints: readonly PgObservedUniqueConstraint[],
	automatic: readonly PgAutomaticIndex[],
	namespace: PgIndexInventory | undefined,
	tolerateLookup: boolean,
	withdrawn: ReadonlySet<string> | undefined,
	managed: ReadonlySet<string> | undefined,
	logical: TableIR | undefined,
	retiredLookupAuthorship: ReadonlySet<string> | undefined,
	proven: ReadonlySet<string> | undefined,
	removedColumns: ReadonlySet<string>,
	keysAddedAgain: SchemaChange[],
): void {
	const retained = new Set(
		automatic.filter((item) => item.retained).map((item) => item.index.name),
	);
	const fkColumns = new Set(
		schema.foreignKeys.flatMap((fk) =>
			fk.columns.length === 1 ? fk.columns : [],
		),
	);
	const liveFkColumns = new Set(
		db.foreignKeys.flatMap((fk) => (fk.columns.length === 1 ? fk.columns : [])),
	);
	const logicalColumns = new Map(
		logical === undefined
			? []
			: schema.columns.flatMap((column, ordinal) => {
					const authored = logical.columns[ordinal];
					return authored === undefined
						? []
						: [[column.name, authored.name] as const];
				}),
	);
	const automaticName = (column: string, name: string) =>
		isPgAutomaticIndexName(schema.name, column, name) ||
		(logical !== undefined &&
			isPgAutomaticIndexName(
				logical.name,
				logicalColumns.get(column) ?? column,
				name,
			));
	const unmatchedDbIndexes = db.indexes.map((index) => ({
		index,
		matched: index.name !== undefined && retained.has(index.name),
	}));
	const liveByName = new Map(
		unmatchedDbIndexes
			.filter(({ index, matched }) => index.name !== undefined && !matched)
			.map((entry) => [entry.index.name, entry]),
	);
	const exactMatches = new Map<IndexIR, IndexIR>();
	for (const index of schema.indexes) {
		const name = indexReplacementKey(schema.name, index);
		const live = liveByName.get(name);
		if (
			live &&
			!live.matched &&
			(indexComparisonKey(index) === indexComparisonKey(live.index) ||
				proven?.has(pgIndexAddressKey(schema.name, name)))
		) {
			live.matched = true;
			exactMatches.set(index, live.index);
		}
	}
	const unmatchedDbIndexesByKey = new Map<
		string,
		{
			readonly items: {
				readonly index: IndexIR;
				matched: boolean;
			}[];
			next: number;
		}
	>();
	const observedRetainedLookupsByKey = new Map<string, IndexIR>();
	for (const unmatched of unmatchedDbIndexes) {
		if (unmatched.matched) {
			// A parent index statement can attach or drop a lookup on a partition.
			const name = unmatched.index.name;
			if (
				name !== undefined &&
				retained.has(name) &&
				namespace?.standaloneIndexNames?.has(name)
			) {
				observedRetainedLookupsByKey.set(
					indexComparisonKey(unmatched.index),
					unmatched.index,
				);
			}
			continue;
		}
		const key = indexComparisonKey(unmatched.index);
		const bucket = unmatchedDbIndexesByKey.get(key);
		if (bucket === undefined) {
			unmatchedDbIndexesByKey.set(key, { items: [unmatched], next: 0 });
		} else {
			bucket.items.push(unmatched);
		}
	}
	for (const bucket of unmatchedDbIndexesByKey.values())
		bucket.items.sort(
			(left, right) =>
				Number(isManagedIndex(schema.name, left.index)) -
				Number(isManagedIndex(schema.name, right.index)),
		);
	const pendingCreates: PendingIndexCreate[] = [];

	// Match a declared address first so an equivalent lookup cannot take its place.
	// Match remaining occurrences structurally, consuming one counterpart each.
	for (const idx of schema.indexes) {
		const exact = exactMatches.get(idx);
		if (exact) {
			indexMatches.push({ table: schema.name, declared: idx, live: exact });
			continue;
		}
		const key = indexComparisonKey(idx);
		const bucket = unmatchedDbIndexesByKey.get(key);
		const dbIndex = bucket?.items[bucket.next++];
		if (dbIndex === undefined) {
			const replacementKey = indexReplacementKey(schema.name, idx);
			const lookup = observedRetainedLookupsByKey.get(key);
			if (
				lookup !== undefined &&
				namespace &&
				!namespace.names.has(replacementKey) &&
				!managed?.has(pgIndexAddressKey(schema.name, replacementKey))
			) {
				// Consume one match while keeping the lookup at its live address.
				observedRetainedLookupsByKey.delete(key);
				indexMatches.push({ table: schema.name, declared: idx, live: lookup });
				continue;
			}
			pendingCreates.push({
				index: idx,
				replacementKey,
				details: `Create ${idx.unique ? 'unique ' : ''}index on (${idx.columns.join(', ')})`,
				destructive: false,
			});
		} else {
			dbIndex.matched = true;
			indexMatches.push({
				table: schema.name,
				declared: idx,
				live: dbIndex.index,
			});
		}
	}

	// Auto-unique index keys: col.unique=true generates an implicit UNIQUE index in the DB,
	// but this does not appear in ModelIR's indexes[] array.  These are auto-managed and must
	// never trigger a drop_index diff. Include either side when the column exists on both
	// sides, because compareColumnDetails owns the col.unique toggle.
	const dbColMap = new Map(db.columns.map((col) => [col.name, col]));
	const autoUniqueIndexColumns = new Set(
		schema.columns
			.filter((schemaCol) => {
				const dbCol = dbColMap.get(schemaCol.name);
				return (
					dbCol !== undefined &&
					(schemaCol.unique === true || dbCol.unique === true)
				);
			})
			.map((col) => col.name),
	);

	// A unique index that no declaration uses and that holds a missing constraint's key is
	// reported with that constraint, not dropped.
	const declaredIndexNames = new Set(
		schema.indexes.map((index) => indexReplacementKey(schema.name, index)),
	);
	const keptUniqueIndexes = new Set<IndexIR>();
	for (const constraint of missingConstraints) {
		const holding = unmatchedDbIndexes.flatMap(({ index, matched }) =>
			!matched &&
			!declaredIndexNames.has(indexReplacementKey(schema.name, index)) &&
			uniqueIndexHolds(index, constraint)
				? [index]
				: [],
		);
		for (const index of holding) keptUniqueIndexes.add(index);
		if (holding.length === 0) {
			changes.push(addUniqueConstraintChange(constraint));
			continue;
		}
		// An index that stands for the constraint goes with its columns like a key. A partial,
		// invalid or not ready one does not prove a guarantee for the whole table.
		const standing = holding.filter(
			({ where, valid, ready }) =>
				where === undefined && valid !== false && ready !== false,
		);
		const lostOf = (index: IndexIR) =>
			indexColumns(schema.name, index, namespace).filter((column) =>
				removedColumns.has(column),
			);
		const treatsNull = (index: IndexIR) =>
			(index.nullsNotDistinct === true) === constraint.nullsNotDistinct;
		const gone = standing.filter((index) => lostOf(index).length > 0);
		const former = gone.find(treatsNull) ?? gone[0];
		const mismatch = uniqueIndexMismatch(constraint, holding);
		if (
			former !== undefined &&
			!standing.some(
				(index) =>
					!gone.includes(index) &&
					(treatsNull(index) || !gone.some(treatsNull)),
			)
		) {
			const lost = lostOf(former);
			keysAddedAgain.push(constraintAddedAgain(constraint, lost, former.name));
			changes.push(declaredAgain(mismatch, lost, db));
		} else changes.push(mismatch);
	}

	const pendingDrops: PendingIndexDrop[] = [];
	const allowedLookups = new Set(
		automatic.filter((item) => item.retained).map((item) => item.column),
	);
	for (const { index: idx, matched } of unmatchedDbIndexes) {
		if (
			matched ||
			keptUniqueIndexes.has(idx) ||
			isAutoUniqueIndex(schema.name, idx, autoUniqueIndexColumns)
		)
			continue;
		const fact =
			idx.name === undefined ? undefined : namespace?.indexes.get(idx.name);
		const key = idx.columns[0];
		const keyLookup =
			idx.columns.length === 1 &&
			key !== undefined &&
			fkColumns.has(key) &&
			indexComparisonKey(idx) ===
				indexComparisonKey({ columns: [key], unique: false });
		const column = keyLookup
			? key
			: [...fkColumns].find(
					(candidate) =>
						idx.name !== undefined && automaticName(candidate, idx.name),
				);
		if (
			tolerateLookup &&
			column !== undefined &&
			!allowedLookups.has(column) &&
			idx.name !== undefined &&
			!withdrawn?.has(pgIndexAddressKey(schema.name, idx.name)) &&
			!managed?.has(pgIndexAddressKey(schema.name, idx.name)) &&
			isPlainFkLookup(idx, column) &&
			(!namespace ||
				(fact?.automatic &&
					fact.table === schema.name &&
					fact.keyColumn === column))
		) {
			allowedLookups.add(column);
			continue;
		}
		const name = idx.name;
		const matchesAutomaticLookup =
			key !== undefined &&
			name !== undefined &&
			(column === key || liveFkColumns.has(key)) &&
			automaticName(key, name) &&
			!withdrawn?.has(pgIndexAddressKey(schema.name, name)) &&
			isPlainFkLookup(idx, key) &&
			(!namespace ||
				(fact?.table === schema.name &&
					fact.automatic &&
					fact.keyColumn === key));
		// Keep the lookup when the non-destructive projection keeps its live FK.
		const retiredAutomaticLookup =
			matchesAutomaticLookup &&
			liveFkColumns.has(key) &&
			!fkColumns.has(key) &&
			!retiredLookupAuthorship?.has(pgIndexAddressKey(schema.name, name));
		pendingDrops.push({
			index: idx,
			replacementKey: indexReplacementKey(schema.name, idx),
			protectsAutomaticAddress: matchesAutomaticLookup && column === key,
			retiredAutomaticLookup,
			destructive:
				column !== undefined ||
				retiredAutomaticLookup ||
				idx.unique === true ||
				!isManagedIndex(schema.name, idx),
			details: `Drop index ${idx.name === undefined ? `on (${formatIndexTargets(idx)})` : escapeDiagnosticText(idx.name)}`,
			...(column === undefined ? {} : { lookupColumn: column }),
			...(fact === undefined || fact.table !== schema.name
				? {}
				: { observed: fact }),
		});
	}

	// Same-name replacements must be all-or-nothing: with destructive changes
	// skipped, leaving the old index in place and attempting its replacement
	// would fail instead of honoring the requested non-destructive migration.
	markDestructiveReplacementCreates(pendingCreates, pendingDrops);
	const newCoverage = [
		...automatic.filter((item) => !item.retained).map((item) => item.index),
		...pendingCreates.map((item) => item.index),
	];
	const replacements = new Map(
		pendingDrops.flatMap((drop) => {
			if (drop.lookupColumn === undefined) return [];
			const index = newCoverage.find(
				(item) =>
					indexReplacementKey(schema.name, item) !== drop.replacementKey &&
					servesFkLookup(schema, item, drop.lookupColumn!),
			);
			return index === undefined ? [] : [[drop, index] as const];
		}),
	);
	const replacementIndexes = new Set(replacements.values());

	for (const create of pendingCreates) {
		changes.push({
			kind: 'create_index',
			table: schema.name,
			destructive: create.destructive,
			details: create.details,
			meta: {
				index: create.index,
				...(namespace !== undefined && replacementIndexes.has(create.index)
					? { indexSchema: namespace.schema }
					: {}),
			},
		});
	}
	for (const item of automatic) {
		if (!item.retained)
			changes.push(
				createAutomaticIndexChange(
					item,
					namespace?.schema,
					db.partition !== undefined &&
						(!namespace ||
							namespace.partitionLookupKeys.has(
								pgIndexAddressKey(item.table, item.column),
							)),
				),
			);
	}
	for (const drop of pendingDrops) {
		const replacement = replacements.get(drop);
		changes.push({
			kind: 'drop_index',
			table: schema.name,
			destructive: drop.destructive,
			details: drop.details,
			meta: {
				index: drop.index,
				...(drop.retiredAutomaticLookup
					? { retiredAutomaticLookup: { schema: drop.observed?.schema } }
					: {}),
				...(drop.lookupColumn === undefined
					? {}
					: {
							protectedIndexRemoval: true,
							...(drop.protectsAutomaticAddress
								? { protectsAutomaticIndexAddress: true }
								: {}),
							...(drop.observed === undefined
								? {}
								: { observedIndex: drop.observed }),
							...(replacement === undefined
								? {}
								: {
										lookupReplacement: replacement,
									}),
						}),
			},
		});
	}
}

interface PendingIndexCreate {
	readonly index: IndexIR;
	readonly replacementKey: string;
	readonly details: string;
	destructive: boolean;
}

interface PendingIndexDrop {
	readonly lookupColumn?: string;
	readonly observed?: PgIndexFact;
	readonly protectsAutomaticAddress: boolean;
	readonly retiredAutomaticLookup: boolean;
	readonly index: IndexIR;
	readonly replacementKey: string;
	readonly destructive: boolean;
	readonly details: string;
}

function markDestructiveReplacementCreates(
	creates: PendingIndexCreate[],
	drops: readonly PendingIndexDrop[],
): void {
	const createsByReplacementKey = new Map<string, PendingIndexCreate[]>();
	for (const create of creates) {
		const group = createsByReplacementKey.get(create.replacementKey);
		if (group === undefined) {
			createsByReplacementKey.set(create.replacementKey, [create]);
		} else {
			group.push(create);
		}
	}

	for (const drop of drops) {
		if (!drop.destructive) continue;
		const candidates = createsByReplacementKey.get(drop.replacementKey);
		const replacementCreate = candidates?.find(
			(create) =>
				!create.destructive &&
				(!drop.protectsAutomaticAddress || create.index.where === undefined),
		);
		if (replacementCreate !== undefined) {
			replacementCreate.destructive = true;
		}
	}
}

/**
 * Whether dbsp can faithfully manage an index from its captured IndexIR.
 *
 * This predicate governs both destructive-drop classification and DOWN index
 * recreation, so the two paths cannot disagree about representability.
 */
export function isManagedIndex(tableName: string, idx: IndexIR): boolean {
	return (
		(idx.expressions === undefined || idx.expressions.length === 0) &&
		canGenerateCreateIndex(tableName, idx) &&
		canValidateSchemaIndex(tableName, idx)
	);
}

function canValidateSchemaIndex(tableName: string, idx: IndexIR): boolean {
	try {
		validateSchemaIndexOptions(tableName, idx);
		return true;
	} catch {
		return false;
	}
}

function isAutoUniqueIndex(
	tableName: string,
	idx: IndexIR,
	autoUniqueIndexColumns: ReadonlySet<string>,
): boolean {
	if (idx.columns.length !== 1) return false;
	const column = idx.columns[0];
	if (column === undefined || !autoUniqueIndexColumns.has(column)) return false;
	if (idx.unique !== true) return false;
	if (idx.name !== undefined && idx.name !== `${tableName}_${column}_key`) {
		return false;
	}
	return (
		idx.nullsNotDistinct !== true &&
		(idx.method === undefined || idx.method === 'btree') &&
		idx.where === undefined &&
		(idx.expressions === undefined || idx.expressions.length === 0) &&
		(idx.include === undefined || idx.include.length === 0) &&
		(idx.opclass === undefined || Object.keys(idx.opclass).length === 0) &&
		(idx.with === undefined || Object.keys(idx.with).length === 0)
	);
}

export function indexReplacementKey(tableName: string, idx: IndexIR): string {
	return idx.name ?? pgIndexName(tableName, idx.columns, undefined);
}

function formatIndexTargets(idx: IndexIR): string {
	return [...(idx.expressions ?? []), ...idx.columns].join(', ');
}

function withoutComments(table: TableIR): TableIR {
	const { comment: _tableComment, ...tableWithoutComment } = table;
	return {
		...tableWithoutComment,
		columns: table.columns.map(
			({ comment: _columnComment, ...column }) => column,
		),
	};
}

/**
 * New-table comment changes only create truthy comments. An empty PostgreSQL
 * comment has the same effect as no comment, so it must not become a synthetic
 * drop_comment while bootstrapping a table.
 */
function withoutFalsyComments(table: TableIR): TableIR {
	const { comment, ...tableWithoutComment } = table;
	return {
		...tableWithoutComment,
		...(comment ? { comment } : {}),
		columns: table.columns.map(({ comment: columnComment, ...column }) => ({
			...column,
			...(columnComment ? { comment: columnComment } : {}),
		})),
	};
}

// ============================================================================
// Summary Builder
// ============================================================================

// ============================================================================
// compareCheckConstraints
// ============================================================================
// ============================================================================
// Comments
// ============================================================================

function compareComments(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
): void {
	// Table-level comment
	if ((schema.comment ?? null) !== (db.comment ?? null)) {
		if (schema.comment) {
			changes.push({
				kind: 'add_comment',
				table: schema.name,
				destructive: false,
				details: `Set comment on table "${schema.name}"`,
				meta: {
					comment: schema.comment,
					previousComment: db.comment,
					target: 'table',
				},
			});
		} else {
			changes.push({
				kind: 'drop_comment',
				table: schema.name,
				destructive: false,
				details: `Remove comment from table "${schema.name}"`,
				meta: { comment: db.comment, target: 'table' },
			});
		}
	}

	// Column-level comments
	for (const schemaCol of schema.columns) {
		const dbCol = db.columns.find((c) => c.name === schemaCol.name);
		if (!dbCol) continue;
		if ((schemaCol.comment ?? null) !== (dbCol.comment ?? null)) {
			if (schemaCol.comment) {
				changes.push({
					kind: 'add_comment',
					table: schema.name,
					column: schemaCol.name,
					destructive: false,
					details: `Set comment on "${schema.name}"."${schemaCol.name}"`,
					meta: {
						comment: schemaCol.comment,
						previousComment: dbCol.comment,
						target: 'column',
					},
				});
			} else {
				changes.push({
					kind: 'drop_comment',
					table: schema.name,
					column: schemaCol.name,
					destructive: false,
					details: `Remove comment from "${schema.name}"."${schemaCol.name}"`,
					meta: { comment: dbCol.comment, target: 'column' },
				});
			}
		}
	}
}

// ============================================================================
// Partition Diff
// ============================================================================

/**
 * Compare partition configs between schema and DB.
 * PostgreSQL does not support ALTER TABLE ... SET PARTITION STRATEGY.
 * Any mismatch (add, remove, or change) needs a data migration, so the change
 * is a diagnostic that carries no SQL.
 */
function comparePartitions(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
): void {
	const sp = schema.partition as PartitionIR | undefined;
	const dp = db.partition as PartitionIR | undefined;

	const live = describePartitioning(dp);
	const declared = describePartitioning(sp);
	if (live === declared) return;
	changes.push({
		kind: 'partition_change',
		table: schema.name,
		destructive: true,
		details: `Cannot change the partitioning of "${schema.name}" from ${live} to ${declared}: PostgreSQL cannot do it in place, and the rows would have to be copied to a new table`,
		meta: { from: dp, to: sp },
	});
}

function describePartitioning(partition: PartitionIR | undefined): string {
	return partition === undefined
		? 'none'
		: `${partition.strategy} (${partition.columns.join(', ')})`;
}

function compareCheckConstraints(
	schema: TableIR,
	db: TableIR,
	changes: SchemaChange[],
): void {
	const schemaChecks = schema.checkConstraints ?? [];
	const dbChecks = db.checkConstraints ?? [];

	// Build map by constraint name
	const schemaMap = new Map(
		schemaChecks.map((check) => [check.name, normalizeCheckForDiff(check)]),
	);
	const dbMap = new Map(
		dbChecks.map((check) => [check.name, normalizeCheckForDiff(check)]),
	);

	// In schema but not in DB → add
	for (const [name, checkEntry] of schemaMap) {
		const { check } = checkEntry;
		if (!dbMap.has(name)) {
			changes.push({
				kind: 'add_check_constraint',
				table: schema.name,
				destructive: false,
				details: `Add CHECK constraint "${name}" ${check.expression}`,
				meta: { check },
			});
		} else {
			// Both have it — compare expression and notValid
			const dbCheckEntry = dbMap.get(name)!;
			if (checkEntry.expression !== dbCheckEntry.expression) {
				// Expression changed → drop + re-add
				changes.push({
					kind: 'drop_check_constraint',
					table: schema.name,
					destructive: true,
					details: `Drop CHECK constraint "${name}" (expression changed)`,
					meta: { check: dbCheckEntry.check },
				});
				changes.push({
					kind: 'add_check_constraint',
					table: schema.name,
					destructive: true,
					details: `Add CHECK constraint "${name}" ${check.expression}`,
					meta: { check },
				});
			} else {
				// notValid: true in DB but false/undefined in schema → emit validate_constraint
				const dbNotValid = dbCheckEntry.notValid;
				const schemaNotValid = checkEntry.notValid;
				if (dbNotValid && !schemaNotValid) {
					changes.push({
						kind: 'validate_constraint',
						table: schema.name,
						destructive: false,
						details: `Validate CHECK constraint "${name}"`,
						meta: { check },
					});
				} else if (!dbNotValid && schemaNotValid) {
					changes.push({
						kind: 'drop_check_constraint',
						table: schema.name,
						destructive: true,
						details: `Drop CHECK constraint "${name}" to re-add NOT VALID`,
						meta: { check: dbCheckEntry.check },
					});
					changes.push({
						kind: 'add_check_constraint',
						table: schema.name,
						destructive: true,
						details: `Re-add CHECK constraint "${name}" ${check.expression} NOT VALID`,
						meta: { check },
					});
				}
			}
		}
	}

	// In DB but not in schema → drop
	for (const [name, checkEntry] of dbMap) {
		if (!schemaMap.has(name)) {
			changes.push({
				kind: 'drop_check_constraint',
				table: schema.name,
				destructive: true,
				details: `Drop CHECK constraint "${name}"`,
				meta: { check: checkEntry.check },
			});
		}
	}
}

interface NormalizedCheckForDiff {
	readonly check: CheckConstraintIR;
	readonly expression: string;
	readonly notValid: boolean;
}

function normalizeCheckForDiff(
	check: CheckConstraintIR,
): NormalizedCheckForDiff {
	const state = splitCheckConstraintState(check);
	return {
		check,
		expression: state.expression,
		notValid: state.notValid,
	};
}

// ============================================================================
// ENUM comparison (schema-level, not table-level)
// ============================================================================

function compareEnums(
	schema: ModelIR,
	db: ModelIR,
	schemaTables: ReadonlyMap<string, TableIR>,
	dbTables: ReadonlyMap<string, TableIR>,
	changes: SchemaChange[],
): void {
	const schemaEnums = schema.enums ?? new Map<string, EnumIR>();
	const dbEnums = db.enums ?? new Map<string, EnumIR>();

	// Enum maps are keyed by bare typname for today's single-schema model
	// introspection. Authored enums are schema-unspecified, so strict
	// (schema,name) keying would turn authored-vs-introspected comparisons into
	// spurious drop+create changes. Revisit when multi-schema introspection can
	// produce multiple enum schemas in one ModelIR — see #303.

	// Enums in schema but not in DB → create
	for (const [name, enumDef] of schemaEnums) {
		if (!dbEnums.has(name)) {
			changes.push({
				kind: 'create_enum',
				table: '',
				destructive: false,
				details: `Create enum "${name}" with values (${enumDef.values.join(', ')})`,
				meta: { enum: enumDef },
			});
		} else {
			// Exists in both → check for new values
			const dbEnum = dbEnums.get(name)!;
			const dbLabels = new Set(dbEnum.values);
			const declaredLabels = new Set(enumDef.values);
			// Find values in schema that are not in DB → add. A value goes after the
			// declared one before it, which exists or is added first; the first value
			// goes before the first declared value the database has.
			for (let i = 0; i < enumDef.values.length; i++) {
				const val = enumDef.values[i]!;
				if (!dbLabels.has(val)) {
					const prevVal = i > 0 ? enumDef.values[i - 1] : undefined;
					const nextVal =
						prevVal === undefined
							? enumDef.values.find((value) => dbLabels.has(value))
							: undefined;
					const position =
						prevVal !== undefined
							? { after: prevVal }
							: nextVal !== undefined
								? { before: nextVal }
								: {};
					changes.push({
						kind: 'alter_enum_add_value',
						table: '',
						destructive: false,
						details: `Add value '${val}' to enum "${name}"${prevVal !== undefined ? ` after '${prevVal}'` : nextVal !== undefined ? ` before '${nextVal}'` : ''}`,
						meta: { enum: enumDef, value: val, ...position },
					});
				}
			}
			// PostgreSQL sorts and compares an enum by the order of its labels, and
			// has no statement that moves an existing label.
			const declaredOrder = enumDef.values.filter((value) =>
				dbLabels.has(value),
			);
			const dbOrder = dbEnum.values.filter((value) =>
				declaredLabels.has(value),
			);
			if (declaredOrder.some((value, index) => dbOrder[index] !== value)) {
				changes.push({
					kind: 'enum_value_order',
					table: '',
					destructive: true,
					details: `Cannot reorder enum "${name}": the labels that the database and the schema both hold are in the order (${labelList(dbOrder)}) in the database and (${labelList(declaredOrder)}) in the schema, and PostgreSQL has no statement that moves a label. Write a data migration that replaces the type with one in the declared order; the schema versioning guide shows it for a column with a default and an index`,
					meta: { enum: dbEnum, declaredOrder, dbOrder },
				});
			}
			const removedValues = dbEnum.values.filter(
				(value) => !declaredLabels.has(value),
			);
			if (removedValues.length > 0) {
				changes.push({
					kind: 'enum_value_removal',
					table: '',
					destructive: true,
					details: `Cannot remove ${removedValues.map((value) => `'${value}'`).join(', ')} from enum "${name}": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
					meta: { enum: dbEnum, removedValues },
				});
			}
		}
	}

	// Enums in DB but not in schema → drop
	for (const [name, enumDef] of dbEnums) {
		if (!schemaEnums.has(name)) {
			changes.push({
				kind: 'drop_enum',
				table: '',
				destructive: true,
				details: `Drop enum "${name}"`,
				meta: {
					enum: enumDef,
					columnTransitions: enumColumnTransitions(
						enumDef,
						schemaTables,
						dbTables,
					),
				},
			});
		}
	}
}

/**
 * The declared columns to convert before a removed enum goes. PostgreSQL carries
 * the conversion of a partitioned table to its partitions, so a partition has no
 * transition of its own. A column the plan does not declare, or still declares
 * with the enum, is left for PostgreSQL to refuse.
 */
function enumColumnTransitions(
	enumDef: EnumIR,
	schemaTables: ReadonlyMap<string, TableIR>,
	dbTables: ReadonlyMap<string, TableIR>,
): readonly EnumColumnTransition[] {
	const usesEnum = (column: ColumnIR) =>
		column.originalDbType !== undefined &&
		enumReferenceKind(
			column.originalDbType,
			enumDef.name,
			enumDef.schema,
			column.originalDbTypeSchema,
		) !== null;
	const transitions: EnumColumnTransition[] = [];
	for (const [table, dbTable] of dbTables) {
		const { catalog } = dbTable;
		if ((catalog?.ancestors.length ?? 0) > 0) continue;
		const declaredColumns = schemaTables.get(table)?.columns ?? [];
		for (const live of dbTable.columns) {
			const column = declaredColumns.find(({ name }) => name === live.name);
			// A column still declared with the enum is not converted: PostgreSQL
			// refuses the removal.
			if (!usesEnum(live) || !column || usesEnum(column)) continue;
			// An enum can have the bare name of a built-in type. A column read from
			// the database has the schema of its type, unless the type is built in.
			if (catalog !== undefined && live.originalDbTypeSchema === undefined)
				continue;
			const partitions = [...schemaTables].flatMap(([name, partition]) =>
				dbTables
					.get(name)
					?.catalog?.ancestors.some(
						(ancestor) =>
							ancestor.name === table && ancestor.schema === catalog?.schema,
					) &&
				partition.columns.some(
					(candidate) =>
						candidate.name === column.name &&
						dbTypesEqual(
							renderColumnDbType(candidate),
							renderColumnDbType(column),
						) &&
						candidate.collation === column.collation,
				)
					? [name]
					: [],
			);
			transitions.push({
				table,
				column,
				hasLiveDefault: live.default !== undefined,
				partitions,
			});
		}
	}
	return transitions;
}

// ============================================================================
// Extension Diff
// ============================================================================

/** One detail per declared extension that is installed in another schema. */
export function misplacedExtensionDetails(
	schema: ModelIR,
	db: ModelIR,
): readonly string[] {
	const changes: SchemaChange[] = [];
	compareExtensions(schema, db, changes, { ignoreUnmanaged: true });
	return changes
		.filter(({ kind }) => kind === 'extension_schema_mismatch')
		.map(({ details }) => details);
}

function compareExtensions(
	schema: ModelIR,
	db: ModelIR,
	changes: SchemaChange[],
	opts: { ignoreUnmanaged: boolean },
): void {
	const schemaExts = new Map(
		(schema.extensions ?? []).map((ext) => [ext.name, ext.schema]),
	);
	const dbExts = new Map(
		(db.extensions ?? []).map((ext) => [ext.name, ext.schema]),
	);
	const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

	for (const [ext, declared] of schemaExts) {
		const installed = dbExts.get(ext);
		if (installed === undefined) {
			changes.push({
				kind: 'create_extension',
				table: '',
				destructive: false,
				details: `Create extension "${ext}"`,
				meta: { extension: ext, schema: declared },
			});
		} else if (installed !== declared) {
			changes.push({
				kind: 'extension_schema_mismatch',
				table: '',
				destructive: false,
				details: `extension ${quote(ext)}: it is installed in schema ${quote(installed)}, not ${quote(declared)}; move it with ALTER EXTENSION ${quote(ext)} SET SCHEMA ${quote(declared)}, or declare it in schema ${quote(installed)} (some extensions cannot be moved)`,
				meta: {
					extension: ext,
					schema: declared,
					installedSchema: installed,
				},
			});
		}
	}

	if (!opts.ignoreUnmanaged) {
		for (const [ext, installed] of dbExts) {
			if (!schemaExts.has(ext)) {
				changes.push({
					kind: 'drop_extension',
					table: '',
					destructive: true,
					details: `Drop extension "${ext}"`,
					meta: { extension: ext, schema: installed },
				});
			}
		}
	}
}

// ============================================================================
// Sequence Diff
// ============================================================================

/**
 * PostgreSQL materializes omitted CREATE SEQUENCE options as bigint defaults.
 * Compare those effective values so the DDL generated from a declaration reads
 * back as a fixed point, while a changed catalog value remains observable.
 */
export function effectiveSequenceOptions(
	sequence: SequenceIR,
	validateDeclaredOptions = false,
): {
	readonly startWith: string;
	readonly incrementBy: string;
	readonly minValue: string;
	readonly maxValue: string;
	readonly cycle: boolean;
} {
	const incrementBy =
		normalizeSequenceInteger(sequence.incrementBy, 'sequence INCREMENT BY') ??
		'1';
	const ascending = BigInt(incrementBy) > 0n;
	const minValue =
		normalizeSequenceInteger(sequence.minValue, 'sequence MINVALUE') ??
		(ascending ? '1' : '-9223372036854775808');
	const maxValue =
		normalizeSequenceInteger(sequence.maxValue, 'sequence MAXVALUE') ??
		(ascending ? '9223372036854775807' : '-1');

	const startWith =
		normalizeSequenceInteger(sequence.startWith, 'sequence START WITH') ??
		(ascending ? minValue : maxValue);
	if (validateDeclaredOptions) {
		if (
			BigInt(minValue) < -9223372036854775808n ||
			BigInt(minValue) > 9223372036854775807n
		)
			throw new Error(
				`sequence "${sequence.name}": minValue must be within the bigint range`,
			);
		if (
			BigInt(maxValue) < -9223372036854775808n ||
			BigInt(maxValue) > 9223372036854775807n
		)
			throw new Error(
				`sequence "${sequence.name}": maxValue must be within the bigint range`,
			);
		if (BigInt(minValue) >= BigInt(maxValue))
			throw new Error(
				`sequence "${sequence.name}": minValue must be less than maxValue`,
			);
		if (
			BigInt(startWith) < BigInt(minValue) ||
			BigInt(startWith) > BigInt(maxValue)
		)
			throw new Error(
				`sequence "${sequence.name}": startWith must be within minValue and maxValue`,
			);
	}

	return {
		startWith,
		incrementBy,
		minValue,
		maxValue,
		cycle: normalizeOptionalBoolean(sequence.cycle, 'sequence CYCLE') ?? false,
	};
}

function compareSequences(
	schema: ModelIR,
	db: ModelIR,
	changes: SchemaChange[],
	naming: NamingPlugin,
	declaredSequenceNames?: ReadonlyMap<string, string>,
	schemaName?: string,
): void {
	const schemaSeqs = physicalizeDeclaredSequences(schema.sequences, naming);
	const dbSeqs = db.sequences ?? new Map<string, SequenceIR>();

	for (const [databaseName, authoredName] of declaredSequenceNames ??
		new Map([...schemaSeqs.keys()].map((name) => [name, name]))) {
		if (
			databaseName !== authoredName &&
			dbSeqs.has(authoredName) &&
			!dbSeqs.has(databaseName)
		)
			throw new LegacySequenceNameError(authoredName, databaseName, schemaName);
	}

	// Sequences in schema but not in DB → create
	for (const [name, seq] of schemaSeqs) {
		const effectiveSchemaSeq = effectiveSequenceOptions(seq, true);
		if (!dbSeqs.has(name)) {
			changes.push({
				kind: 'create_sequence',
				table: '',
				destructive: false,
				details: `Create sequence "${name}"`,
				meta: { sequence: seq },
			});
		} else {
			const dbSeq = dbSeqs.get(name)!;
			const effectiveDbSeq = effectiveSequenceOptions(dbSeq);
			// Compare the effective PostgreSQL sequence state exactly. The integer
			// normalizer preserves int64 precision before the BigInt sign check above.
			if (
				effectiveSchemaSeq.startWith !== effectiveDbSeq.startWith ||
				effectiveSchemaSeq.incrementBy !== effectiveDbSeq.incrementBy ||
				effectiveSchemaSeq.minValue !== effectiveDbSeq.minValue ||
				effectiveSchemaSeq.maxValue !== effectiveDbSeq.maxValue ||
				effectiveSchemaSeq.cycle !== effectiveDbSeq.cycle
			) {
				changes.push({
					kind: 'alter_sequence',
					table: '',
					destructive: false,
					details: `Alter sequence "${name}"`,
					meta: { sequence: seq, previousSequence: dbSeq },
				});
			}
		}
	}

	// Sequences in DB but not in schema → drop
	for (const [name, seq] of dbSeqs) {
		if (!schemaSeqs.has(name)) {
			changes.push({
				kind: 'drop_sequence',
				table: '',
				destructive: true,
				details: `Drop sequence "${name}"`,
				meta: { sequence: seq },
			});
		}
	}
}

function buildSummary(changes: readonly SchemaChange[]): DiffSummary {
	const tables = { added: 0, dropped: 0 };
	const columns = { added: 0, dropped: 0, altered: 0 };
	const indexes = { added: 0, dropped: 0 };
	const constraints = { added: 0, dropped: 0, altered: 0 };

	for (const c of changes) {
		switch (c.kind) {
			case 'create_table':
				tables.added++;
				break;
			case 'drop_table':
				tables.dropped++;
				break;
			case 'add_column':
				columns.added++;
				break;
			case 'drop_column':
				columns.dropped++;
				break;
			case 'alter_column_type':
			case 'alter_column_nullable':
			case 'alter_column_default':
			case 'alter_column_unique':
			case 'alter_column_auto_increment':
				columns.altered++;
				break;
			case 'add_primary_key':
			case 'add_foreign_key':
			case 'add_check_constraint':
			case 'add_unique_constraint':
				constraints.added++;
				break;
			case 'drop_primary_key':
			case 'drop_foreign_key':
			case 'drop_check_constraint':
			case 'drop_unique_constraint':
				constraints.dropped++;
				break;
			case 'alter_foreign_key':
			case 'validate_constraint':
				constraints.altered++;
				break;
			case 'create_index':
				indexes.added++;
				break;
			case 'drop_index':
				indexes.dropped++;
				break;
			case 'create_enum':
			case 'alter_enum_add_value':
			case 'drop_enum':
			case 'enum_value_removal':
			case 'enum_value_order':
				// ENUM changes are schema-level; not counted in table/column/index summaries
				break;
			case 'alter_column_collation':
			case 'alter_column_identity':
				columns.altered++;
				break;
			case 'add_comment':
			case 'drop_comment':
			case 'create_extension':
			case 'drop_extension':
			case 'extension_schema_mismatch':
			case 'create_sequence':
			case 'alter_sequence':
			case 'drop_sequence':
			case 'enable_rls':
			case 'disable_rls':
			case 'create_policy':
			case 'drop_policy':
			case 'policy_roles_undeclared':
			case 'partition_change':
			case 'undeclared_partition':
				// Schema-level or metadata changes; not counted in table/column/index/constraint summaries
				break;
		}
	}

	return { tables, columns, indexes, constraints };
}

/** Stable structural index comparison; index names are cosmetic. */
export function indexComparisonKey(index: IndexIR): string {
	return JSON.stringify({
		columns: index.columns,
		unique: index.unique === true,
		nullsNotDistinct: index.unique === true && index.nullsNotDistinct === true,
		method: index.method ?? 'btree',
		// `undefined` is the only absence value. Keep it distinct from a present
		// empty predicate so a caller cannot silently turn a partial unique index
		// into a global unique index.
		where: index.where,
		expressions: index.expressions ?? [],
		include: index.include ?? [],
		opclass: sortedIndexOptionRecord(index.opclass),
		with: sortedIndexOptionRecord(index.with),
	});
}

function sortedIndexOptionRecord(
	record: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
	return Object.fromEntries(
		Object.entries(record ?? {}).sort(([left], [right]) =>
			left < right ? -1 : left > right ? 1 : 0,
		),
	);
}
