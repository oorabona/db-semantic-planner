/**
 * Migration SQL Generator (DDL-PROV Block 1)
 *
 * Generates ordered SQL statements from a SchemaDiff.
 * Statements are topologically sorted: DROP constraints → DROP objects → CREATE objects → ADD constraints.
 *
 * @module migration-sql
 */

import { readForeignKeyName } from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ColumnIR,
	DialectCapabilities,
	EnumIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	PolicyIR,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import type { TableCatalogIR } from '@dbsp/types/internal';
import { renderCheckConstraintClause } from '../check-expression.js';
import {
	isEngineCanonicalCheck,
	isEngineCanonicalIndex,
} from '../expression-provenance.js';
import {
	type PgIndexFact,
	truncatePgIdentifier,
} from '../physical-model/automatic-indexes.js';
import {
	createPgPhysicalModel,
	pgForeignKeyName,
	pgPrimaryKeyName,
	pgUniqueConstraintName,
} from '../physical-model/index.js';
import type { PgObservedKeyOptions } from '../physical-model/observed-constraints.js';
import { getPostgresqlCapabilitiesTargetVersion } from '../postgresql-capabilities.js';
import { sqlStringLiteral } from '../sql-string-literal.js';
import {
	assertString,
	escapeDiagnosticText,
	sanitizeCommentText,
	validateCheckExpression,
	validateDbTypeName,
	validateIdentifier,
	validateSchemaExpression,
} from '../validate.js';
import { assertPartitionStrategy } from './ddl-generator.js';
import {
	foreignKeyClausesSQL,
	foreignKeyDifference,
	foreignKeyLabel,
	foreignKeyTiming,
} from './foreign-key-definition.js';
import {
	assertNonZeroSequenceIncrement,
	normalizeOptionalBoolean,
	normalizeSequenceInteger,
} from './generated-source-normalizers.js';
import { quoteCatalogIdentifier } from './index-operations.js';
import {
	AutoIncrementTransitionUnsupportedError,
	assertCreateIndexesSupported,
	type IndexCapabilityContext,
	type IndexRenderSpec,
	renderCreateIndex,
} from './index-render.js';
import { renderCreateExtension } from './phases/extensions.js';
import {
	formatSqlDefault,
	qualifyEnumType,
	quoteCollation,
	quoteExtensionName,
	quoteIdent,
	quoteRoleName,
	validateEnumLabel,
} from './phases/utils.js';
import { renderPolicyClauses } from './policy-clauses.js';
import { escapeCanonicalSqlLiterals, writableSql } from './rendered-sql.js';
import {
	collectReferencedKeyRemovalConflicts,
	DataMigrationRequiredError,
	type EnumColumnTransition,
	indexComparisonKey,
	isManagedIndex,
	type LiveForeignKeyState,
	needsDataMigration,
	orderPartitionTrees,
	PolicyRolesUndeclaredError,
	ReferencedKeyRemovalError,
	type SchemaChange,
	type SchemaDiff,
} from './schema-diff.js';
import {
	assertSchemaName,
	collectChangeScopeEvidence,
	createSchemaScopeAccumulator,
	MIGRATION_SCHEMA_SCOPE_SUBJECT,
} from './schema-scope.js';
import { impliesNotNull, mapColumnType } from './type-mapping.js';
import {
	addUniqueConstraintSQL,
	dropUniqueConstraintSQL,
	uniqueConstraintForChange,
	uniqueConstraintIndexSpec,
} from './unique-constraint.js';

// ── Helpers ─────────────────────────────────────────────────────

// NOTE: quoteIdent (imported from phases/utils) validates + double-quotes identifiers.
// The former local q() had no validation (bare `"${name}"`). All callers now use quoteIdent.

// =============================================================================
// retro-audit M-5 (SchemaChange.meta discriminated union) — DEFERRED
//
// The ~56 `change.meta?.x as ForeignKeyIR / as IndexIR / as ColumnIR` casts
// below remain untyped by design. A full discriminated union covering all ~25
// ChangeKind values is too large in scope for this PR and was explicitly listed
// as deferrable in the audit brief.
//
// Tracked in TODO.md: "[adapter-pgsql] M-5 SchemaChangeMeta discriminated union".
//
// Until that follow-up lands, every NEW SchemaChange producer MUST verify the
// meta shape at the call site rather than relying on downstream casts.
// =============================================================================

/** Schema-qualify a table name: "schema"."table" or just "table". */
function qualifyTable(table: string, schemaName?: string): string {
	return schemaName
		? `${quoteIdent(schemaName, 'schema')}.${quoteIdent(table, 'table')}`
		: quoteIdent(table, 'table');
}

function buildDoBlock(body: string): string {
	const delimiter = chooseDoBlockDelimiter(body);
	return `DO ${delimiter} ${body} ${delimiter};`;
}

function chooseDoBlockDelimiter(body: string): string {
	if (!body.includes('$$')) return '$$';

	let suffix = 0;
	let delimiter = '$dbsp_check$';
	while (body.includes(delimiter)) {
		suffix++;
		delimiter = `$dbsp_check_${suffix}$`;
	}
	return delimiter;
}

// validateEnumLabel is imported from './phases/utils.js' (shared with enum-types.ts)

function requiredName(
	name: string | undefined,
	subject: string,
	fallback: () => string,
): string {
	void subject;
	return name ?? fallback();
}

function physicalizeNameTable(table: TableIR): ModelIR {
	const tables = new Map([[table.name, table]]);
	return {
		tables,
		relations: new Map(),
		getTable: (name) => tables.get(name),
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

function requiredPhysicalIndexName(
	idx: IndexIR,
	table: string,
	schemaName: string | undefined,
): string {
	if (idx.name !== undefined) return idx.name;
	const physical = createPgPhysicalModel({
		mode: 'logical',
		schema: schemaName ?? 'public',
		model: physicalizeNameTable({
			name: table,
			columns: idx.columns.map((name) => ({
				name,
				type: 'string',
				nullable: true,
			})),
			foreignKeys: [],
			indexes: [idx],
		}),
	});
	const name = physical.model.getTable(table)?.indexes[0]?.name;
	if (name === undefined)
		throw new Error(`physical index name is missing for ${table}`);
	return name;
}

/** Build a CREATE POLICY SQL statement from a PolicyIR. */
function buildPolicySQL(
	tableName: string,
	policy: PolicyIR,
	schemaName?: string,
): string {
	const policyName = quoteIdent(policy.name, 'alias');
	const qt = qualifyTable(tableName, schemaName);
	const ALLOWED_RLS_COMMANDS = [
		'ALL',
		'SELECT',
		'INSERT',
		'UPDATE',
		'DELETE',
	] as const;
	// Snapshot-once: read command ONCE before typeof guard + toUpperCase so a
	// getter-backed forged value cannot switch between the guard and the render.
	const rawCommand = policy.command;
	if (
		rawCommand !== undefined &&
		rawCommand !== null &&
		typeof rawCommand !== 'string'
	) {
		throw new Error(
			`RLS policy command must be a string, got ${typeof rawCommand}.`,
		);
	}
	const rlsCommand = rawCommand ? rawCommand.toUpperCase() : 'ALL';
	if (
		!ALLOWED_RLS_COMMANDS.includes(
			rlsCommand as (typeof ALLOWED_RLS_COMMANDS)[number],
		)
	) {
		throw new Error(
			`Invalid RLS policy command "${rawCommand}". ` +
				`Must be one of: ${ALLOWED_RLS_COMMANDS.join(', ')}.`,
		);
	}
	const forClause = rlsCommand !== 'ALL' ? ` FOR ${rlsCommand}` : ' FOR ALL';
	const asClause =
		policy.permissive === false ? ' AS RESTRICTIVE' : ' AS PERMISSIVE';
	// M-4: role names use quoteRoleName() (allows spaces, blocks injection vectors)
	// rather than quoteIdent() (which only allows \w$ characters).
	const toClause =
		policy.roles && policy.roles.length > 0
			? ` TO ${policy.roles.map((r) => quoteRoleName(r)).join(', ')}`
			: '';
	// Snapshot-once: read each field EXACTLY ONCE into a local const, validate and render
	// only that local. A getter-backed forged object could return a safe value on the
	// first read (validation) and a malicious value on the second read (render).
	const usingExpr = policy.using;
	if (usingExpr !== undefined && usingExpr !== null && usingExpr !== '') {
		if (typeof usingExpr !== 'string') {
			throw new Error(
				`RLS policy USING: expression must be a plain string, got ${typeof usingExpr}.`,
			);
		}
		validateSchemaExpression(usingExpr, 'USING expression');
	}
	const withCheckExpr = policy.withCheck;
	if (
		withCheckExpr !== undefined &&
		withCheckExpr !== null &&
		withCheckExpr !== ''
	) {
		if (typeof withCheckExpr !== 'string') {
			throw new Error(
				`RLS policy WITH CHECK: expression must be a plain string, got ${typeof withCheckExpr}.`,
			);
		}
		validateSchemaExpression(withCheckExpr, 'WITH CHECK expression');
	}
	const usingClause = usingExpr ? ` USING (${usingExpr})` : '';
	const withCheckClause = withCheckExpr ? ` WITH CHECK (${withCheckExpr})` : '';
	return `CREATE POLICY ${policyName} ON ${qt}${renderPolicyClauses(asClause, forClause, toClause, usingClause, withCheckClause)};`;
}

/**
 * Build a sequence options clause (shared by CREATE SEQUENCE, ALTER SEQUENCE, and their reverses).
 *
 * @param verb - SQL verb: `'CREATE SEQUENCE'` or `'ALTER SEQUENCE'`
 * @param seqName - Already-quoted and schema-qualified sequence name
 * @param seq - Sequence properties to emit
 * @param includeCycleNoCycle - When true, emits `NO CYCLE` for `seq.cycle === false`
 *   (needed by ALTER SEQUENCE; CREATE SEQUENCE omits the clause when cycle is false)
 * @returns Full SQL statement ending with `;`
 */
/**
 * Build a sequence options clause shared by CREATE SEQUENCE, ALTER SEQUENCE, and their reverses.
 *
 * @param verb - SQL verb: `'CREATE SEQUENCE'` or `'ALTER SEQUENCE'`
 * @param seqName - Already-quoted and schema-qualified sequence name
 * @param seq - Sequence properties to emit
 * @param includeCycleNoCycle - When true (ALTER SEQUENCE), emits `NO CYCLE` for `seq.cycle === false`.
 *   When false (CREATE SEQUENCE), only emits `CYCLE` when truthy; no `NO CYCLE` clause.
 * @returns Full SQL statement ending with `;`
 */
export function buildSequenceClause(
	verb: 'CREATE SEQUENCE' | 'ALTER SEQUENCE',
	seqName: string,
	seq: Pick<
		SequenceIR,
		'startWith' | 'incrementBy' | 'minValue' | 'maxValue' | 'cycle'
	>,
	includeCycleNoCycle = false,
): string {
	const parts: string[] = [`${verb} ${seqName}`];
	const startWith = normalizeSequenceInteger(
		seq.startWith,
		'sequence START WITH',
	);
	const incrementBy = normalizeSequenceInteger(
		seq.incrementBy,
		'sequence INCREMENT BY',
	);
	assertNonZeroSequenceIncrement(incrementBy, 'sequence INCREMENT BY');
	const minValue = normalizeSequenceInteger(seq.minValue, 'sequence MINVALUE');
	const maxValue = normalizeSequenceInteger(seq.maxValue, 'sequence MAXVALUE');
	const cycle = normalizeOptionalBoolean(seq.cycle, 'sequence CYCLE');
	if (startWith !== undefined) parts.push(`START WITH ${startWith}`);
	if (incrementBy !== undefined) parts.push(`INCREMENT BY ${incrementBy}`);
	if (minValue !== undefined) parts.push(`MINVALUE ${minValue}`);
	if (maxValue !== undefined) parts.push(`MAXVALUE ${maxValue}`);
	if (includeCycleNoCycle) {
		// ALTER SEQUENCE: emit CYCLE or NO CYCLE when the flag is defined
		if (cycle !== undefined) parts.push(cycle ? 'CYCLE' : 'NO CYCLE');
	} else {
		// CREATE SEQUENCE: only emit CYCLE when truthy; silence NO CYCLE
		if (cycle === true) parts.push('CYCLE');
	}
	return `${parts.join(' ')};`;
}

// ============================================================================
// Types
// ============================================================================

export interface MigrationSQLOptions {
	/**
	 * Schema namespace (default: none — unqualified).
	 * Required when emitted migration SQL would otherwise mix non-default
	 * target-scoped custom types/enums with unqualified table SQL.
	 */
	readonly schemaName?: string;
	/** Whether to include destructive changes (drops) */
	readonly includeDestructive?: boolean;
	/** Include materialized automatic FK index changes (default: true). */
	readonly fkAutoIndex?: boolean;
	/**
	 * Declared model whose FK-index coverage controls automatic index emission.
	 * This lets callers mask generated DDL surfaces without changing the
	 * declaration-level decision to emit an automatic FK index.
	 */
	readonly fkAutoIndexCoverage?: ModelIR;
	/**
	 * Render one change for the managed runner, which orders its own steps and
	 * reads its own removal authority before each one.
	 */
	readonly managedStep?: boolean;
	/** Dialect capabilities — unsupported index features throw during migration SQL generation */
	readonly dialectCapabilities?: DialectCapabilities;
}

export interface DownMigrationSQL {
	readonly statements: readonly string[];
	readonly destructive: boolean;
}

interface DownChangeSQL {
	readonly sql: string | undefined;
	readonly destructive: boolean;
}

function failSafeUnknownDownChange(kind: never): DownChangeSQL {
	return {
		sql: `-- WARNING: Cannot reverse unsupported SchemaChange kind "${sanitizeCommentText(kind)}"`,
		destructive: true,
	};
}

// ============================================================================
// Capability Helpers
// ============================================================================

/** Check if a change kind is supported by the dialect capabilities */
type DialectCapabilitiesWithForeignKeys = DialectCapabilities & {
	readonly supportsDDLForeignKeys?: boolean;
};

function isChangeSupported(
	change: SchemaChange,
	caps: DialectCapabilities,
): boolean {
	switch (change.kind) {
		case 'create_enum':
		case 'drop_enum':
		case 'enum_value_removal':
		case 'enum_value_order':
		case 'alter_enum_add_value':
			return caps.supportsDDLEnumTypes === true;
		case 'create_extension':
		case 'drop_extension':
			return caps.supportsDDLExtensions === true;
		case 'create_sequence':
		case 'drop_sequence':
		case 'alter_sequence':
			return caps.supportsDDLSequences === true;
		case 'add_check_constraint':
		case 'drop_check_constraint':
			return caps.supportsDDLCheckConstraints === true;
		case 'validate_constraint':
			return isValidateConstraintSupported(change, caps);
		case 'foreign_key_not_enforced':
		case 'foreign_key_name_mismatch':
		case 'foreign_key_name_taken':
		case 'foreign_key_ambiguous':
		case 'undeclared_temporal_foreign_key':
		case 'unique_constraint_mismatch':
		case 'key_option_mismatch':
		case 'drop_unique_constraint':
			return true;
		case 'extension_schema_mismatch':
			return caps.supportsDDLExtensions === true;
		case 'add_comment':
		case 'drop_comment':
			return caps.supportsDDLComments === true;
		case 'alter_column_collation':
			return caps.supportsDDLCollation === true;
		case 'alter_column_identity':
			return caps.supportsDDLIdentityColumns === true;
		case 'alter_column_auto_increment':
			return false;
		case 'enable_rls':
		case 'disable_rls':
		case 'create_policy':
		case 'drop_policy':
		case 'policy_roles_undeclared':
			return caps.supportsDDLRowLevelSecurity === true;
		default:
			return true;
	}
}

function autoIncrementTransitionDirection(
	change: SchemaChange,
	direction: 'up' | 'down',
): 'enable' | 'disable' | 'retype' | 'unknown' {
	const transition = change.meta?.transition;
	if (transition === 'retype') return transition;
	if (transition === 'enable') return direction === 'up' ? 'enable' : 'disable';
	if (transition === 'disable')
		return direction === 'up' ? 'disable' : 'enable';
	return 'unknown';
}

function assertNoAutoIncrementTransitions(
	diff: SchemaDiff,
	direction: 'up' | 'down',
): void {
	const change = diff.changes.find(
		(candidate) => candidate.kind === 'alter_column_auto_increment',
	);
	if (!change) return;
	throw new AutoIncrementTransitionUnsupportedError(
		change.table,
		change.column ?? '<unknown column>',
		autoIncrementTransitionDirection(change, direction),
	);
}

function isValidateConstraintSupported(
	change: SchemaChange,
	caps: DialectCapabilities,
): boolean {
	if (change.meta?.check !== undefined) {
		return caps.supportsDDLCheckConstraints === true;
	}
	if (change.meta?.fk !== undefined) {
		return (
			(caps as DialectCapabilitiesWithForeignKeys).supportsDDLForeignKeys !==
			false
		);
	}
	return true;
}

/** Match a dependent removal to the same creation regardless of phase ordering. */
export function indexReplacementPairs(
	changes: readonly SchemaChange[],
): Map<SchemaChange, SchemaChange[]> {
	const keyOf = (table: string, index: IndexIR) =>
		JSON.stringify([table, index.name, indexComparisonKey(index)]);
	const creates = new Map<string, SchemaChange>();
	for (const change of changes) {
		const index = change.meta?.index as IndexIR | undefined;
		if (change.kind === 'create_index' && index !== undefined)
			creates.set(keyOf(change.table, index), change);
	}
	const pairs = new Map<SchemaChange, SchemaChange[]>();
	for (const change of changes) {
		const replacement = change.meta?.lookupReplacement as IndexIR | undefined;
		if (change.kind !== 'drop_index' || !replacement) continue;
		const create = creates.get(keyOf(change.table, replacement));
		if (!create) continue;
		const drops = pairs.get(create) ?? [];
		drops.push(change);
		pairs.set(create, drops);
	}
	return pairs;
}

function checkedIndexSchema(
	change: SchemaChange,
	rendered: string | undefined,
): string | undefined {
	const fact = change.meta?.observedIndex as PgIndexFact | undefined;
	const index = change.meta?.index as IndexIR | undefined;
	const name = index?.name ?? change.table;
	if (
		change.meta?.protectedIndexRemoval === true &&
		(!fact?.restorable ||
			index === undefined ||
			fact.table !== change.table ||
			fact.name !== index.name ||
			!isManagedIndex(change.table, index) ||
			(index.where !== undefined &&
				(!isEngineCanonicalIndex(index) || index.where !== fact.predicate)))
	)
		throw new Error(
			`Cannot remove index ${escapeDiagnosticText(name)}: its live definition and dependencies must prove that it can be restored`,
		);
	const observed =
		fact?.schema ?? (change.meta?.indexSchema as string | undefined);
	if (observed !== undefined && rendered !== undefined && observed !== rendered)
		throw new Error(
			`Cannot render index ${escapeDiagnosticText(name)} in a schema different from its observation`,
		);
	return observed ?? rendered;
}

export function formatPgIndexRemovalPrecondition(
	schema: string,
	name: string,
	observation: Pick<
		PgIndexFact,
		'oid' | 'tableOid' | 'definition' | 'tablespace'
	>,
): string {
	const address = `${quoteCatalogIdentifier(schema)}.${quoteCatalogIdentifier(name)}`;
	const { oid, tableOid, definition, tablespace } = observation;
	return `-- Before dropping ${escapeDiagnosticText(address)}, verify the reviewed index observation ${JSON.stringify({ oid, tableOid, definition, tablespace })} and that its dependencies still permit removal.`;
}

function replacementSQL(
	create: SchemaChange,
	drops: readonly SchemaChange[],
	schema: string | undefined,
	context: IndexCapabilityContext | undefined,
	direction: 'up' | 'down',
): string {
	const observedSchema = checkedIndexSchema(drops[0]!, schema);
	const ordered = direction === 'up' ? [create, ...drops] : [...drops, create];
	const statements = ordered.map((change) =>
		direction === 'up'
			? changeToUpSQL(change, observedSchema, context)
			: changeToDownSQL(change, observedSchema, context).sql,
	);
	return buildDoBlock(`BEGIN\n${statements.join('\n')}\nEND;`);
}

/** Before every other refusal: the caller has to write this migration by hand. */
function assertNoDataMigration(
	diff: SchemaDiff,
	options?: MigrationSQLOptions,
): void {
	if (options?.includeDestructive === false) return;
	const changes = diff.changes.filter(needsDataMigration);
	if (changes.length > 0) throw new DataMigrationRequiredError(changes);
}

function assertPolicyRolesDeclared(changes: readonly SchemaChange[]): void {
	const undeclared = changes.filter(
		({ kind }) => kind === 'policy_roles_undeclared',
	);
	if (undeclared.length > 0) throw new PolicyRolesUndeclaredError(undeclared);
}

function changesAppliedByUp(
	diff: SchemaDiff,
	options?: MigrationSQLOptions,
): readonly SchemaChange[] {
	for (const change of diff.changes) {
		if (change.kind !== 'alter_foreign_key') continue;
		const live = change.meta?.oldFk as ForeignKeyIR | undefined;
		const desired = change.meta?.fk as ForeignKeyIR | undefined;
		const name =
			live?.period === true
				? (liveForeignKey(change)?.name ?? foreignKeyLabel(live))
				: desired?.period === true
					? foreignKeyLabel(desired)
					: undefined;
		if (name !== undefined)
			throw new Error(
				`Cannot change foreign key ${escapeDiagnosticText(name)} on ${escapeDiagnosticText(change.table)}: it uses PERIOD, which dbsp cannot render`,
			);
	}
	const includeDestructive = options?.includeDestructive ?? true;
	// `disable_rls` is left out together with the policies of the same table.
	const policyRolesUndeclared = new Set(
		diff.changes
			.filter(({ kind }) => kind === 'policy_roles_undeclared')
			.map(({ table }) => table),
	);
	const filteredChanges = includeDestructive
		? diff.changes
		: diff.changes.filter(
				(c) =>
					!c.destructive &&
					c.meta?.followsDestructiveChange !== true &&
					c.kind !== 'policy_roles_undeclared' &&
					!(c.kind === 'disable_rls' && policyRolesUndeclared.has(c.table)),
			);

	const caps = options?.dialectCapabilities;
	const supportedChanges = (
		caps
			? filteredChanges.filter((c) => isChangeSupported(c, caps))
			: filteredChanges
	).filter(
		(change) =>
			options?.fkAutoIndex !== false ||
			change.meta?.automaticForeignKeyIndex !== true,
	);
	if (!includeDestructive)
		assertNoRetainedLookupAddressReuse(
			diff.changes,
			supportedChanges,
			options?.schemaName,
		);
	const implicitRemoval = supportedChanges.find(
		(change) => typeof change.meta?.lookupDependentColumnRemoval === 'string',
	);
	if (implicitRemoval)
		throw new Error(
			`Cannot drop column ${escapeDiagnosticText(implicitRemoval.column!)} while replacing index ${escapeDiagnosticText(implicitRemoval.meta!.lookupDependentColumnRemoval as string)}; apply the index change first`,
		);
	const partition = supportedChanges.find(
		(change) => change.meta?.unsafePartitionIndexCreation === true,
	);
	if (partition)
		throw new Error(
			`Cannot create automatic index on existing partitioned table ${escapeDiagnosticText(partition.table)}: it could attach a pre-existing partition index`,
		);
	const nameConflict = supportedChanges.find(
		(change) => change.meta?.lookupReplacementNameConflict === true,
	);
	if (nameConflict) {
		const index = nameConflict.meta!.index as IndexIR;
		throw new Error(
			`Cannot replace index ${escapeDiagnosticText(requiredPhysicalIndexName(index, nameConflict.table, options?.schemaName))} at its existing address while changing lookup coverage; apply the distinct lookup first`,
		);
	}
	const conflict = supportedChanges.find(
		(change) => change.meta?.indexNameInUse === true,
	);
	if (conflict) {
		const index = conflict.meta?.index as IndexIR;
		const name = requiredPhysicalIndexName(
			index,
			conflict.table,
			options?.schemaName,
		);
		throw new Error(
			`Cannot add partial index ${escapeDiagnosticText(name)} on ${escapeDiagnosticText(conflict.table)}: an index of that name already exists; give the new partial index a distinct name`,
		);
	}
	for (const { details, meta } of supportedChanges) {
		const key = (
			(meta?.namedKeys ?? []) as readonly {
				name: string;
				table: string;
				removed: boolean;
			}[]
		).find(({ removed }) => !(removed && includeDestructive));
		if (key === undefined) continue;
		throw new Error(
			`${escapeDiagnosticText(details)}: the primary key of table ${escapeDiagnosticText(key.table)} has the name ${escapeDiagnosticText(key.name)} in the database. ${key.removed ? 'Its removal is destructive and is left out of this SQL: include the destructive changes, or give one of the two another name.' : 'A comparison does not rename a key: rename its constraint in the database first, then compare again.'}`,
		);
	}

	if (options?.managedStep) return supportedChanges;
	const pairedDrops = new Set(
		[...indexReplacementPairs(supportedChanges).values()].flat(),
	);
	return supportedChanges.filter(
		(change) =>
			change.meta?.lookupReplacement === undefined || pairedDrops.has(change),
	);
}

function assertNoRetainedLookupAddressReuse(
	allChanges: readonly SchemaChange[],
	projected: readonly SchemaChange[],
	schemaName: string | undefined,
): void {
	const retained = new Map<string, string>();
	for (const change of allChanges) {
		if (change.kind === 'drop_unique_constraint') {
			const constraint = uniqueConstraintForChange(change);
			if (constraint)
				retained.set(
					constraint.name,
					`the UNIQUE constraint of ${escapeDiagnosticText(change.table)} that it leaves in place holds it. Remove the constraint first, or render the destructive changes too.`,
				);
			continue;
		}
		const lookup = change.meta?.retiredAutomaticLookup as
			| { readonly schema?: string }
			| undefined;
		if (!lookup) continue;
		const index = change.meta?.index as IndexIR | undefined;
		if (
			index?.name &&
			(schemaName === undefined ||
				lookup.schema === undefined ||
				lookup.schema === schemaName)
		)
			retained.set(
				index.name,
				'a retained foreign-key lookup holds it. Submit the foreign-key retirement and name reuse separately.',
			);
	}
	if (retained.size === 0) return;
	for (const change of projected) {
		const name = claimedRelationNames(change, schemaName)
			.map((claim) => truncatePgIdentifier(claim))
			.find((claim) => retained.has(claim));
		if (name !== undefined)
			throw new Error(
				`Cannot reuse relation name ${escapeDiagnosticText(name)} in a non-destructive migration while ${retained.get(name)}`,
			);
	}
}

/** Names fixed by the emitted SQL. PostgreSQL allocates names for inline UNIQUE and identity columns. */
function claimedRelationNames(
	change: SchemaChange,
	schemaName: string | undefined,
): readonly string[] {
	switch (change.kind) {
		case 'create_table': {
			const table = change.meta?.table as TableIR | undefined;
			if (!table) return [];
			return table.primaryKey === undefined
				? [table.name]
				: [table.name, table.primaryKeyName ?? pgPrimaryKeyName(table.name)];
		}
		case 'create_sequence': {
			const sequence = change.meta?.sequence as SequenceIR | undefined;
			return sequence ? [sequence.name] : [];
		}
		case 'create_index': {
			const index = change.meta?.index as IndexIR | undefined;
			return index
				? [requiredPhysicalIndexName(index, change.table, schemaName)]
				: [];
		}
		case 'add_unique_constraint': {
			const constraint = uniqueConstraintForChange(change);
			return constraint ? [constraint.name] : [];
		}
		case 'add_primary_key':
			return [
				(change.meta?.name as string | undefined) ??
					pgPrimaryKeyName(change.table),
			];
		case 'alter_column_unique':
			return change.meta?.unique === true && change.column !== undefined
				? [
						(change.meta.constraintName as string | undefined) ??
							pgUniqueConstraintName(change.table, change.column),
					]
				: [];
		default:
			return [];
	}
}

function indexContextFromOptions(
	options: MigrationSQLOptions | undefined,
): IndexCapabilityContext | undefined {
	return options?.dialectCapabilities
		? {
				caps: options.dialectCapabilities,
				targetVersion: getPostgresqlCapabilitiesTargetVersion(
					options.dialectCapabilities,
				),
			}
		: undefined;
}

function buildCreateIndexSpec(
	change: SchemaChange,
	schemaName: string | undefined,
): IndexRenderSpec | undefined {
	const idx = change.meta?.index as IndexIR | undefined;
	if (!idx) return undefined;
	return {
		name: requiredPhysicalIndexName(idx, change.table, schemaName),
		table: change.table,
		schema: schemaName,
		unique: idx.unique === true,
		method: idx.method,
		keys: [
			...(idx.expressions ?? []).map((expression) => ({ expression })),
			...idx.columns.map((col) => ({
				column: col,
				opclass: idx.opclass?.[col],
			})),
		],
		include: idx.include,
		nullsNotDistinct: idx.nullsNotDistinct,
		with: idx.with,
		tablespace:
			change.meta?.protectedIndexRemoval === true
				? (change.meta.observedIndex as PgIndexFact | undefined)?.tablespace
				: undefined,
		where: idx.where,
		whereSource: idx,
		// A migration must surface an existing conflicting index instead of
		// silently accepting drift between the model and database.
		ifNotExists: false,
	};
}

// ============================================================================
// SQL Generation
// ============================================================================

/**
 * Generate ordered SQL statements from a SchemaDiff.
 *
 * The order is the one of `getPhase`. Generated SQL has no CASCADE, so each
 * object is removed after what the same diff removes or changes away from it,
 * and PostgreSQL refuses the removal when something else still depends on it.
 */
export function generateMigrationSQL(
	diff: SchemaDiff,
	options?: MigrationSQLOptions,
): readonly string[] {
	assertNoDataMigration(diff, options);
	assertNoAutoIncrementTransitions(diff, 'up');
	const schemaName = options?.schemaName;
	const changes = changesAppliedByUp(diff, options);
	assertPolicyRolesDeclared(changes);
	const referencedKeyConflicts = collectReferencedKeyRemovalConflicts(changes);
	if (referencedKeyConflicts.length > 0)
		throw new ReferencedKeyRemovalError(referencedKeyConflicts);
	const indexContext = indexContextFromOptions(options);
	const createIndexSpecs = changes.flatMap((change) =>
		change.kind === 'create_index'
			? (buildCreateIndexSpec(change, schemaName) ?? [])
			: [],
	);
	const uniqueConstraintSpecs = changes.flatMap((change) => {
		const constraint =
			change.kind === 'add_unique_constraint'
				? uniqueConstraintForChange(change)
				: undefined;
		return constraint ? [uniqueConstraintIndexSpec(constraint)] : [];
	});
	assertCreateIndexesSupported(
		[...createIndexSpecs, ...uniqueConstraintSpecs],
		indexContext,
	);
	const paired = options?.managedStep
		? new Map<SchemaChange, SchemaChange[]>()
		: indexReplacementPairs(changes);
	const pairedDrops = new Set([...paired.values()].flat());

	const phases = groupByPhase(changes);
	const creationPhase = getPhase('create_extension');
	const transitions = enumTransitions(changes);
	const absorbed = changesInTransitions(changes, transitions);

	// Generate SQL in phase order
	const statements: string[] = [];
	const scope = createSchemaScopeAccumulator();
	for (const [number, phase] of phases.entries()) {
		if (number === COLUMN_CHANGE_PHASE)
			for (const transition of transitions)
				statements.push(...enumTransitionSQL(transition, schemaName));
		const grouped = options?.managedStep
			? new Map<SchemaChange, string | undefined>()
			: groupedRemovals(phase, number, schemaName);
		for (const change of phase) {
			if (pairedDrops.has(change) || absorbed.has(change)) continue;
			const drops = paired.get(change);
			const sql = grouped.has(change)
				? grouped.get(change)
				: drops === undefined
					? isPartitionDefaultInTransition(change, transitions)
						? upAlterColumnDefault(change, schemaName, 'ONLY ')
						: changeToUpSQL(change, schemaName, indexContext)
					: replacementSQL(change, drops, schemaName, indexContext, 'up');
			if (sql) {
				const preconditions = options?.managedStep
					? []
					: (drops ?? [change]).flatMap((drop) => {
							if (drop.meta?.protectedIndexRemoval !== true) return [];
							const fact = drop.meta.observedIndex as PgIndexFact | undefined;
							return fact === undefined
								? []
								: [
										formatPgIndexRemovalPrecondition(
											fact.schema,
											fact.name,
											fact,
										),
									];
						});
				const statement = [...preconditions, sql].join('\n');
				statements.push(
					!options?.managedStep &&
						number === creationPhase &&
						canNeedFreedName(change, phases[UNUSED_OBJECT_PHASE]!)
						? withNameReuseHint(statement)
						: statement,
				);
				collectChangeScopeEvidence(change, scope);
			}
		}
	}
	assertSchemaName(scope, schemaName, MIGRATION_SCHEMA_SCOPE_SUBJECT);

	return statements;
}

// ============================================================================
// Phase Mapping (Topological Order)
// ============================================================================

export function getPhase(kind: SchemaChange['kind']): number {
	switch (kind) {
		// What reads the tables, columns and keys removed next
		case 'drop_policy':
		case 'drop_foreign_key':
		case 'drop_check_constraint':
		case 'drop_unique_constraint':
			return 0;
		case 'drop_index':
			return 1;
		case 'drop_table':
			return 2;
		case 'drop_column':
			return 3;
		case 'drop_primary_key':
			return 4;
		case 'create_enum':
		case 'create_extension':
		case 'create_sequence':
			return 5;
		case 'alter_sequence':
		case 'alter_column_type':
		case 'alter_column_nullable':
		case 'alter_column_default':
		case 'alter_column_collation':
		case 'alter_column_identity':
		case 'alter_column_auto_increment':
			return COLUMN_CHANGE_PHASE;
		// After the column changes that stop using them, and before the creations
		// that can take their names
		case 'drop_enum':
		case 'drop_extension':
		case 'drop_sequence':
			return UNUSED_OBJECT_PHASE;
		case 'create_table':
		case 'readdress_table':
			return 8;
		case 'add_column':
			return 9;
		case 'alter_column_unique':
		case 'add_primary_key':
		case 'add_unique_constraint':
			return 10;
		case 'create_index':
			return 11;
		case 'add_foreign_key':
			return 12;
		case 'alter_foreign_key':
			return 13;
		case 'add_check_constraint':
			return 14;
		case 'alter_enum_add_value':
			// After CREATE TABLE: the label cannot be used in the same transaction
			return 15;
		case 'add_comment':
		case 'drop_comment':
			return 16;
		case 'validate_constraint':
			// Runs after add_foreign_key / add_check_constraint so the constraint exists
			return 17;
		case 'foreign_key_not_enforced':
		case 'foreign_key_name_mismatch':
		case 'foreign_key_name_taken':
		case 'foreign_key_ambiguous':
		case 'undeclared_temporal_foreign_key':
		case 'partition_change':
		case 'undeclared_partition':
		case 'enum_value_removal':
		case 'enum_value_order':
		case 'extension_schema_mismatch':
		case 'unique_constraint_mismatch':
		case 'key_option_mismatch':
		case 'policy_roles_undeclared':
			return 17;
		case 'enable_rls':
		case 'disable_rls':
			// After table is created / indexes set up
			return 18;
		case 'create_policy':
			// After RLS is enabled
			return LAST_PHASE;
	}
}

const COLUMN_CHANGE_PHASE = 6;
const UNUSED_OBJECT_PHASE = 7;
const LAST_PHASE = 19;

/**
 * Whether a new object can need a name that one of these later removals frees.
 * The plan does not list the names that an extension owns: any can collide.
 */
function canNeedFreedName(
	created: SchemaChange,
	removals: readonly SchemaChange[],
): boolean {
	const name = ({ meta }: SchemaChange) =>
		((meta?.enum ?? meta?.sequence) as { name: string } | undefined)?.name;
	return removals.some(
		(removal) =>
			removal.kind.startsWith('drop_') &&
			(created.kind === 'create_extension' ||
				removal.kind === 'drop_extension' ||
				name(removal) === name(created)),
	);
}

/** PostgreSQL's refusal says what to do. */
function withNameReuseHint(sql: string): string {
	return buildDoBlock(`BEGIN
  ${sql}
EXCEPTION WHEN duplicate_object OR duplicate_table OR duplicate_function THEN
  RAISE EXCEPTION USING
    ERRCODE = SQLSTATE,
    MESSAGE = SQLERRM,
    HINT = 'If this migration also removes the object that has this name, use two migrations: the first frees the name, the second creates the new object and what uses it.';
END`);
}

function groupByPhase(changes: readonly SchemaChange[]): SchemaChange[][] {
	const phases = Array.from(
		{ length: LAST_PHASE + 1 },
		(): SchemaChange[] => [],
	);
	const removedExtensions = new Set(
		changes.flatMap((change) =>
			change.kind === 'drop_extension' ? [change.meta?.extension] : [],
		),
	);
	for (const change of changes) {
		// A table that belongs to a removed extension goes with it.
		const extension =
			change.kind === 'drop_table'
				? tableCatalog(change)?.extension
				: undefined;
		let phase = getPhase(change.kind);
		if (extension !== undefined && removedExtensions.has(extension))
			phase = UNUSED_OBJECT_PHASE;
		if (change.meta?.followsParentKey === true)
			phase = getPhase('alter_foreign_key') + 1;
		phases[phase]!.push(change);
	}
	// Only a column change can still need the old object beside the new one.
	// Without any, the removals free their names before the creations.
	if (
		phases[COLUMN_CHANGE_PHASE]!.every(
			({ kind }) => kind === 'alter_sequence',
		) &&
		enumTransitions(changes).length === 0
	) {
		const creations = getPhase('create_extension');
		// A changed sequence can belong to a removed extension: it changes before the
		// removal, and DOWN restores it after the extension.
		[
			phases[creations],
			phases[COLUMN_CHANGE_PHASE],
			phases[UNUSED_OBJECT_PHASE],
		] = [
			phases[COLUMN_CHANGE_PHASE]!,
			phases[UNUSED_OBJECT_PHASE]!,
			phases[creations]!,
		];
	}
	return phases;
}

function tableCatalog(change: SchemaChange): TableCatalogIR | undefined {
	return change.meta?.catalog as TableCatalogIR | undefined;
}

// ============================================================================
// Grouped removals
// ============================================================================

/**
 * One statement for all the tables, and one for all the extensions, of a phase:
 * PostgreSQL then accepts the dependencies between them. The first change of a
 * group carries the statement, the others render nothing.
 */
function groupedRemovals(
	phase: readonly SchemaChange[],
	number: number,
	schemaName: string | undefined,
): Map<SchemaChange, string | undefined> {
	const grouped = new Map<SchemaChange, string | undefined>();
	const tables = phase.filter(({ kind }) => kind === 'drop_table');
	for (const change of tables) grouped.set(change, undefined);
	// In a later phase, the tables are members that a removed extension takes.
	if (number === getPhase('drop_table') && tables[0])
		grouped.set(
			tables[0],
			dropTablesSQL(
				tables.map(({ table }) => qualifyTable(table, schemaName)),
				tables.every((change) => {
					const catalog = tableCatalog(change);
					return (
						catalog?.partitioned === false && catalog.ancestors.length === 0
					);
				}),
			),
		);
	const extensions = phase.filter(({ kind }) => kind === 'drop_extension');
	for (const change of extensions) grouped.set(change, undefined);
	if (extensions[0])
		grouped.set(
			extensions[0],
			`DROP EXTENSION ${extensions.map(({ meta }) => quoteExtensionName(meta?.extension as string)).join(', ')};`,
		);
	return grouped;
}

/** The DOWN counterpart: one statement for all the tables, one for all the extensions. */
function groupedCreations(
	phase: readonly SchemaChange[],
	schemaName: string | undefined,
): Map<SchemaChange, string | undefined> {
	const grouped = new Map<SchemaChange, string | undefined>();
	const tables = phase.filter(({ kind }) => kind === 'create_table');
	for (const change of tables) grouped.set(change, undefined);
	if (tables[0])
		grouped.set(
			tables[0],
			dropTablesSQL(
				tables.map(({ table }) => qualifyTable(table, schemaName)),
				false,
			),
		);
	const extensions = phase.filter(({ kind }) => kind === 'create_extension');
	for (const change of extensions) grouped.set(change, undefined);
	if (extensions[0])
		grouped.set(
			extensions[0],
			`DROP EXTENSION IF EXISTS ${extensions.map(({ meta }) => quoteExtensionName(meta?.extension as string)).join(', ')};`,
		);
	return grouped;
}

/**
 * Drop tables, and never a partition the caller did not name. PostgreSQL drops
 * the partitions of a table with it, and the rows of a partition disappear from
 * its parent, both without CASCADE. Unless every table is known as ordinary, the
 * statement locks the tables, reads their partitions and ancestors, and refuses
 * when one is not named. A missing table is ignored there.
 *
 * The partition functions and `pg_identify_object` read the current catalogue,
 * where a SELECT on it would use the snapshot of a REPEATABLE READ transaction.
 * The names are resolved once: a cast in the query would run for each partition.
 */
function dropTablesSQL(tables: readonly string[], ordinary: boolean): string {
	if (ordinary) return `DROP TABLE ${tables.join(', ')};`;
	return buildDoBlock(`DECLARE
  present pg_catalog.text[];
  planned pg_catalog.regclass[];
  others pg_catalog.text;
BEGIN
  SELECT pg_catalog.array_agg(name ORDER BY position) INTO present
    FROM pg_catalog.unnest(ARRAY[${tables.map(sqlStringLiteral).join(', ')}]::pg_catalog.text[]) WITH ORDINALITY AS wanted(name, position)
   WHERE pg_catalog.to_regclass(name) IS NOT NULL;
  IF present IS NULL THEN RETURN; END IF;
  EXECUTE pg_catalog.format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', pg_catalog.array_to_string(present, ', '));
  planned := present;
  SELECT pg_catalog.string_agg(object.identity, ', ' ORDER BY object.identity) INTO others
    FROM (
      SELECT tree.relid FROM pg_catalog.unnest(planned) AS named(relid), pg_catalog.pg_partition_tree(named.relid) AS tree
      UNION
      SELECT ancestor.relid FROM pg_catalog.unnest(planned) AS named(relid), pg_catalog.pg_partition_ancestors(named.relid) AS ancestor(relid)
    ) AS related, pg_catalog.pg_identify_object('pg_catalog.pg_class'::pg_catalog.regclass, related.relid, 0) AS object
   WHERE related.relid OPERATOR(pg_catalog.<>) ALL (planned);
  IF others IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '2BP01',
      MESSAGE = pg_catalog.format('cannot drop %s: this migration does not remove %s', pg_catalog.array_to_string(present, ', '), others),
      HINT = 'Use ALTER TABLE ... DETACH PARTITION to keep a partition without its parent.';
  END IF;
  EXECUTE pg_catalog.format('DROP TABLE %s', pg_catalog.array_to_string(present, ', '));
END`);
}

// ============================================================================
// Column transitions of a removed enum
// ============================================================================

function enumTransitions(
	changes: readonly SchemaChange[],
): readonly EnumColumnTransition[] {
	return changes.flatMap((change) =>
		change.kind === 'drop_enum'
			? ((change.meta?.columnTransitions as
					| readonly EnumColumnTransition[]
					| undefined) ?? [])
			: [],
	);
}

/** The column's own changes that its transition already makes. */
/** Its own partitions keep their default, as those of the converted parent do. */
function isPartitionDefaultInTransition(
	{ kind, table, column }: SchemaChange,
	transitions: readonly EnumColumnTransition[],
): boolean {
	return (
		kind === 'alter_column_default' &&
		transitions.some(
			(transition) =>
				transition.column.name === column &&
				transition.partitions.includes(table),
		)
	);
}

function changesInTransitions(
	changes: readonly SchemaChange[],
	transitions: readonly EnumColumnTransition[],
): ReadonlySet<SchemaChange> {
	return new Set(
		changes.filter(
			({ kind, table, column }) =>
				(kind === 'alter_column_type' ||
					kind === 'alter_column_collation' ||
					kind === 'alter_column_default') &&
				transitions.some(
					(transition) =>
						transition.column.name === column &&
						(transition.table === table ||
							(kind !== 'alter_column_default' &&
								transition.partitions.includes(table))),
				),
		),
	);
}

/**
 * Convert the column once, without its default: the live default still uses the
 * enum. ONLY leaves the defaults of partitions alone; the type reaches them.
 */
function enumTransitionSQL(
	{ table, column, hasLiveDefault }: EnumColumnTransition,
	schemaName: string | undefined,
): string[] {
	const target = qualifyTable(table, schemaName);
	const name = quoteIdent(column.name, 'alias');
	const collation = column.collation
		? ` COLLATE ${quoteCollation(column.collation)}`
		: '';
	return [
		...(hasLiveDefault
			? [`ALTER TABLE ONLY ${target} ALTER COLUMN ${name} DROP DEFAULT;`]
			: []),
		`ALTER TABLE ${target} ALTER COLUMN ${name} TYPE ${mapColumnType(column, schemaName)}${collation};`,
		...(column.default === undefined || column.default === null
			? []
			: [
					`ALTER TABLE ONLY ${target} ALTER COLUMN ${name} SET DEFAULT ${formatDefault(column.default, schemaName)};`,
				]),
	];
}

// ============================================================================
// SQL Generators per ChangeKind
// ============================================================================

// ============================================================================
// UP SQL Handlers (one function per change kind)
// ============================================================================

function upAddColumn(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const col = change.meta?.column as ColumnIR | undefined;
	if (!col) return undefined;
	const typeName = mapColumnType(col, schemaName);
	const notNull = !col.nullable && !impliesNotNull(typeName) ? ' NOT NULL' : '';
	const def =
		col.default !== undefined
			? ` DEFAULT ${formatDefault(col.default, schemaName)}`
			: '';
	const unique = col.unique ? ' UNIQUE' : '';
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} ADD COLUMN ${quoteIdent(col.name, 'alias')} ${typeName}${notNull}${def}${unique};`;
}

function upAlterColumnType(change: SchemaChange, schemaName?: string): string {
	const col = change.meta?.column as ColumnIR | undefined;
	const toType = col
		? mapColumnType(col, schemaName)
		: validateDbTypeName(change.meta?.toType as string);
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} TYPE ${toType};`;
}

function upAlterColumnNullable(
	change: SchemaChange,
	schemaName?: string,
): string {
	const nullable = change.meta?.nullable as boolean;
	const action = nullable ? 'DROP NOT NULL' : 'SET NOT NULL';
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} ${action};`;
}

function onlyWithoutPartitions({ meta }: SchemaChange): 'ONLY ' | '' {
	return meta?.withoutPartitions === true ? 'ONLY ' : '';
}

function upAlterColumnDefault(
	change: SchemaChange,
	schemaName?: string,
	only: 'ONLY ' | '' = '',
): string {
	const def = change.meta?.default;
	if (def === undefined || def === null) {
		return `ALTER TABLE ${only}${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} DROP DEFAULT;`;
	}
	return `ALTER TABLE ${only}${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} SET DEFAULT ${formatDefault(def, schemaName)};`;
}

/**
 * The definition of a key, with the NULLS NOT DISTINCT, WITHOUT OVERLAPS, INCLUDE and
 * DEFERRABLE that a removed one had in the database.
 */
function keyClause(
	kind: 'PRIMARY KEY' | 'UNIQUE',
	columns: readonly string[],
	live?: PgObservedKeyOptions,
): string {
	const options = new Set(live?.options.split(', '));
	const nulls = options.delete('NULLS NOT DISTINCT')
		? ' NULLS NOT DISTINCT'
		: '';
	const overlaps = options.delete('WITHOUT OVERLAPS')
		? ' WITHOUT OVERLAPS'
		: '';
	const include = options.delete('INCLUDE')
		? ` INCLUDE (${(live?.include ?? []).map(quoteCatalogIdentifier).join(', ')})`
		: '';
	// What is left is the deferrability, which PostgreSQL reads last.
	const rest = [...options]
		.map((option) => {
			if (!/^DEFERRABLE( INITIALLY DEFERRED)?$/.test(option))
				throw new Error(`Unknown option of a removed key: ${option}`);
			return ` ${option}`;
		})
		.join('');
	return `${kind}${nulls} (${columns.map((column) => quoteIdent(column, 'alias')).join(', ')}${overlaps})${include}${rest}`;
}

function removedKeyOptions(
	change: SchemaChange,
): PgObservedKeyOptions | undefined {
	return change.meta?.keyOptions as PgObservedKeyOptions | undefined;
}

/** A key cannot be added back once the migration also removes a column of its INCLUDE. */
function irreversibleKey(change: SchemaChange): DownChangeSQL | undefined {
	const lost = change.meta?.droppedColumns;
	if (!Array.isArray(lost)) return undefined;
	return {
		sql: `-- WARNING: Cannot reverse ${change.kind} "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(removedKeyOptions(change)?.name)}" -- this migration also removes ${lost.map((column) => `"${sanitizeCommentText(String(column))}"`).join(', ')}`,
		destructive: true,
	};
}

function addColumnUniqueSQL(
	table: string,
	column: string,
	schemaName?: string,
	constraintName?: string,
	live?: PgObservedKeyOptions,
): string {
	const name = requiredName(
		constraintName,
		`UNIQUE constraint for ${table}.${column}`,
		() => pgUniqueConstraintName(table, column),
	);
	validateIdentifier(name, 'alias');
	const quotedConstraintName = quoteIdent(name, 'alias');
	return `ALTER TABLE ${qualifyTable(table, schemaName)} ADD CONSTRAINT ${quotedConstraintName} ${keyClause('UNIQUE', [column], live)};`;
}

function dropColumnUniqueSQL(
	table: string,
	column: string,
	schemaName?: string,
	constraintName?: string,
): string {
	const name = requiredName(
		constraintName,
		`UNIQUE constraint for ${table}.${column}`,
		() => pgUniqueConstraintName(table, column),
	);
	validateIdentifier(name, 'alias');
	const quotedConstraintName = quoteIdent(name, 'alias');
	// An UP parent drop removes partition UNIQUE constraints before their child
	// drops. In DOWN, the forward UNIQUE addition may never have run.
	return `ALTER TABLE ${qualifyTable(table, schemaName)} DROP CONSTRAINT IF EXISTS ${quotedConstraintName};`;
}

function upAlterColumnUnique(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const unique = change.meta?.unique as boolean | undefined;
	if (unique === undefined || !change.column) return undefined;
	const constraintName = change.meta?.constraintName as string | undefined;
	return unique
		? addColumnUniqueSQL(
				change.table,
				change.column,
				schemaName,
				constraintName,
			)
		: dropColumnUniqueSQL(
				change.table,
				change.column,
				schemaName,
				constraintName,
			);
}

/** The name can come from the catalogue, so it is quoted as PostgreSQL holds it. */
function primaryKeyConstraint(table: string, name: string | undefined): string {
	return quoteCatalogIdentifier(name ?? pgPrimaryKeyName(table));
}

function upAddPrimaryKey(change: SchemaChange, schemaName?: string): string {
	const columns = change.meta?.columns as string[];
	const pkCols = columns.map((n) => quoteIdent(n, 'alias')).join(', ');
	const name = primaryKeyConstraint(
		change.table,
		change.meta?.name as string | undefined,
	);
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} ADD CONSTRAINT ${name} PRIMARY KEY (${pkCols});`;
}

function liveForeignKey(change: SchemaChange): LiveForeignKeyState | undefined {
	return change.meta?.live as LiveForeignKeyState | undefined;
}

/** The quoted constraint a change addresses: the catalogue's, else the declared or derived name. */
function foreignKeyAddress(change: SchemaChange, fk: ForeignKeyIR): string {
	const live = liveForeignKey(change);
	return live === undefined
		? declaredForeignKeyAddress(change.table, fk)
		: quoteCatalogIdentifier(live.name);
}

/** One statement, so that a definition PostgreSQL refuses leaves the old key in place. */
function replaceForeignKeySQL(
	table: string,
	fk: ForeignKeyIR,
	name: string,
	schemaName: string | undefined,
): string {
	return `ALTER TABLE ${qualifyTable(table, schemaName)} DROP CONSTRAINT ${name}, ${addForeignKeyClause(table, fk, schemaName, name)};`;
}

/** Changes the timing and the enforcement in place, keeping the rest of the constraint. */
function alterForeignKeySQL(
	table: string,
	name: string,
	schemaName: string | undefined,
	clauses: readonly (string | false)[],
): string {
	return `ALTER TABLE ${qualifyTable(table, schemaName)} ALTER CONSTRAINT ${name} ${clauses.filter(Boolean).join(' ')};`;
}

function irreversibleForeignKey(
	change: SchemaChange,
	live: LiveForeignKeyState,
): DownChangeSQL {
	return {
		sql: `-- WARNING: Cannot reverse ${change.kind} "${escapeDiagnosticText(live.name)}" on "${escapeDiagnosticText(change.table)}" -- dbsp cannot restore its live definition`,
		destructive: true,
	};
}

function upDropForeignKey(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const fk = change.meta?.fk as ForeignKeyIR;
	if (!fk) return undefined;
	const constraintName = foreignKeyAddress(change, fk);
	// Without a live name, the derived one can name an absent constraint.
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP CONSTRAINT IF EXISTS ${constraintName};`;
}

function upAlterForeignKey(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const fk = change.meta?.fk as ForeignKeyIR;
	if (!fk) return undefined;
	const name = foreignKeyAddress(change, fk);
	const oldFk = change.meta?.oldFk as ForeignKeyIR | undefined;
	const difference = oldFk && foreignKeyDifference(oldFk, fk);
	if (
		difference &&
		!difference.replaces &&
		(difference.timing || difference.stopsEnforcing)
	)
		return alterForeignKeySQL(change.table, name, schemaName, [
			difference.timing && foreignKeyTiming(fk),
			difference.stopsEnforcing && 'NOT ENFORCED',
		]);
	return replaceForeignKeySQL(change.table, fk, name, schemaName);
}

function upCreateIndex(
	change: SchemaChange,
	schemaName?: string,
	context?: IndexCapabilityContext,
): string | undefined {
	const idx = change.meta?.index as IndexIR | undefined;
	const spec = buildCreateIndexSpec(
		change,
		checkedIndexSchema(change, schemaName),
	);
	return idx && spec ? `${renderCreateIndex(spec, context)};` : undefined;
}

function upDropIndex(
	change: SchemaChange,
	schemaName?: string,
	context?: IndexCapabilityContext,
): string | undefined {
	const idx = change.meta?.index as IndexIR;
	if (!idx) return undefined;
	schemaName = checkedIndexSchema(change, schemaName);
	if (change.meta?.protectedIndexRemoval === true) {
		const inverse = buildCreateIndexSpec(change, schemaName);
		if (inverse !== undefined) renderCreateIndex(inverse, context);
	}
	const indexName = quoteCatalogIdentifier(
		requiredPhysicalIndexName(idx, change.table, schemaName),
	);
	const schemaPrefix = schemaName ? `${quoteIdent(schemaName, 'alias')}.` : '';
	// An earlier drop of a partitioned index can already remove this attached index.
	return `DROP INDEX IF EXISTS ${schemaPrefix}${indexName};`;
}

function upAddCheckConstraint(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const check = change.meta?.check as CheckConstraintIR;
	if (!check) return undefined;
	const canonicalCheck = isEngineCanonicalCheck(check);
	const expression = renderCheckConstraintClause(check);
	if (!canonicalCheck) {
		validateCheckExpression(
			expression,
			'migration check constraint expression',
		);
	}
	return addCheckConstraintSQL(
		qualifyTable(change.table, schemaName),
		check.name,
		canonicalCheck ? escapeCanonicalSqlLiterals(expression) : expression,
	);
}

/** Can run again. The name of a constraint that is not a CHECK stays an error: the CHECK would be missing. */
function addCheckConstraintSQL(
	table: string,
	name: string,
	clause: string,
): string {
	const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
	return buildDoBlock(
		`BEGIN ALTER TABLE ${table} ADD CONSTRAINT ${quoteIdent(name, 'alias')} ${clause}; ` +
			'EXCEPTION WHEN duplicate_object THEN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint ' +
			`WHERE conrelid = ${literal(table)}::pg_catalog.regclass AND conname = ${literal(name)} AND contype = 'c') ` +
			'THEN RAISE; END IF; END',
	);
}

function upValidateConstraint(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const fk = change.meta?.fk as ForeignKeyIR | undefined;
	const check = change.meta?.check as CheckConstraintIR | undefined;
	const constraintName = fk
		? foreignKeyAddress(change, fk)
		: check
			? quoteIdent(check.name, 'alias')
			: undefined;
	if (!constraintName) return undefined;
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} VALIDATE CONSTRAINT ${constraintName};`;
}

function upCreateEnum(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const enumDef = change.meta?.enum as EnumIR;
	if (!enumDef) return undefined;
	const enumName = qualifyEnumType(enumDef, schemaName);
	// Validate each enum value against NUL/control-char injection before emission
	const values = enumDef.values
		.map((v) => {
			validateEnumLabel(v, 'enum value');
			return sqlStringLiteral(v);
		})
		.join(', ');
	return `CREATE TYPE ${enumName} AS ENUM (${values});`;
}

function upAlterEnumAddValue(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const enumDef = change.meta?.enum as EnumIR;
	const value = change.meta?.value as string;
	const after = change.meta?.after as string | undefined;
	const before = change.meta?.before as string | undefined;
	if (!enumDef || value === undefined) return undefined;
	// Enum identifiers are safely quoted; enum labels are validated against control-char injection
	const enumName = qualifyEnumType(enumDef, schemaName);
	validateEnumLabel(value, 'enum value');
	if (after !== undefined) validateEnumLabel(after, 'enum AFTER position');
	if (before !== undefined) validateEnumLabel(before, 'enum BEFORE position');
	const position =
		after !== undefined
			? ` AFTER ${sqlStringLiteral(after)}`
			: before !== undefined
				? ` BEFORE ${sqlStringLiteral(before)}`
				: '';
	return `ALTER TYPE ${enumName} ADD VALUE IF NOT EXISTS ${sqlStringLiteral(value)}${position};`;
}

function upDropEnum(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const enumDef = change.meta?.enum as EnumIR;
	if (!enumDef) return undefined;
	return `DROP TYPE ${qualifyEnumType(enumDef, schemaName)};`;
}

function upAlterColumnCollation(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const col = change.meta?.column as ColumnIR;
	if (!col) return undefined;
	// S-2: validate collation name before quoting — uses quoteCollation which
	// accepts locale strings like `en_US.utf8`, `en-US-x-icu`, `C.UTF-8`
	// that contain dots/hyphens rejected by the standard identifier validator.
	const collation = col.collation
		? ` COLLATE ${quoteCollation(col.collation)}`
		: '';
	const typeName = mapColumnType(col, schemaName);
	return `ALTER TABLE ${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} TYPE ${typeName}${collation};`;
}

function upAlterColumnIdentity(
	change: SchemaChange,
	schemaName?: string,
): string | undefined {
	const col = change.meta?.column as ColumnIR;
	const prevIdentity = change.meta?.previousIdentity as string | undefined;
	if (!col) return undefined;
	const table = qualifyTable(change.table, schemaName);
	const column = quoteIdent(change.column!, 'alias');
	if (!col.identity && prevIdentity) {
		return `ALTER TABLE ${table} ALTER COLUMN ${column} DROP IDENTITY;`;
	}
	if (col.identity && !prevIdentity) {
		const gen = col.identity === 'always' ? 'ALWAYS' : 'BY DEFAULT';
		return `ALTER TABLE ${table} ALTER COLUMN ${column} ADD GENERATED ${gen} AS IDENTITY;`;
	}
	// Change from one identity type to another
	const gen = col.identity === 'always' ? 'ALWAYS' : 'BY DEFAULT';
	return `ALTER TABLE ${table} ALTER COLUMN ${column} SET GENERATED ${gen};`;
}

function upAddComment(change: SchemaChange, schemaName?: string): string {
	const comment = change.meta?.comment as string;
	const target = change.meta?.target as string;
	assertString(comment, 'migration comment');
	const literal = sqlStringLiteral(comment);
	if (target === 'table') {
		return `COMMENT ON TABLE ${qualifyTable(change.table, schemaName)} IS ${literal};`;
	}
	return `COMMENT ON COLUMN ${qualifyTable(change.table, schemaName)}.${quoteIdent(change.column!, 'alias')} IS ${literal};`;
}

function upSequenceName(
	schemaName: string | undefined,
	seq: SequenceIR,
): string {
	return schemaName
		? `${quoteIdent(schemaName, 'alias')}.${quoteIdent(seq.name, 'alias')}`
		: quoteIdent(seq.name, 'alias');
}

// ============================================================================
// SQL Generators per ChangeKind
// ============================================================================

function changeToUpSQL(
	change: SchemaChange,
	schemaName?: string,
	indexContext?: IndexCapabilityContext,
): string | undefined {
	switch (change.kind) {
		case 'create_table': {
			const table = change.meta?.table as TableIR | undefined;
			return table ? generateCreateTableSQL(table, schemaName) : undefined;
		}
		case 'readdress_table':
			// The generator executor owns the paired-ledger protocol and emits the
			// transactional ALTER TABLE itself.  This renderer must not offer a raw
			// statement that could bypass that protocol.
			return undefined;
		case 'drop_table':
			// A managed step: the one of its partitioned parent, or of the extension
			// it belongs to, can already have removed this table.
			return `DROP TABLE IF EXISTS ${qualifyTable(change.table, schemaName)};`;
		case 'partition_change':
		case 'enum_value_removal':
		case 'enum_value_order':
			throw new DataMigrationRequiredError([change]);
		case 'undeclared_partition':
			return undefined;
		case 'add_column':
			return upAddColumn(change, schemaName);
		case 'drop_column':
			return `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP COLUMN ${quoteIdent(change.column!, 'alias')};`;
		case 'alter_column_type':
			return upAlterColumnType(change, schemaName);
		case 'alter_column_nullable':
			return upAlterColumnNullable(change, schemaName);
		case 'alter_column_default':
			return upAlterColumnDefault(
				change,
				schemaName,
				onlyWithoutPartitions(change),
			);
		case 'alter_column_unique':
			return upAlterColumnUnique(change, schemaName);
		case 'add_primary_key':
			return upAddPrimaryKey(change, schemaName);
		case 'drop_primary_key':
			// An earlier DROP COLUMN can remove the constraint through a key column.
			return `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP CONSTRAINT IF EXISTS ${primaryKeyConstraint(change.table, change.meta?.name as string | undefined)};`;
		case 'add_foreign_key': {
			const fk = change.meta?.fk as ForeignKeyIR;
			return fk ? generateAddFKSQL(change.table, fk, schemaName) : undefined;
		}
		case 'drop_foreign_key':
			return upDropForeignKey(change, schemaName);
		case 'alter_foreign_key':
			return upAlterForeignKey(change, schemaName);
		case 'create_index':
			return upCreateIndex(change, schemaName, indexContext);
		case 'drop_index':
			return upDropIndex(change, schemaName, indexContext);
		case 'add_check_constraint':
			return upAddCheckConstraint(change, schemaName);
		case 'add_unique_constraint': {
			const constraint = uniqueConstraintForChange(change);
			return constraint && addUniqueConstraintSQL(constraint, schemaName);
		}
		case 'drop_unique_constraint': {
			const constraint = uniqueConstraintForChange(change);
			return constraint && dropUniqueConstraintSQL(constraint, schemaName);
		}
		case 'validate_constraint':
			return upValidateConstraint(change, schemaName);
		case 'foreign_key_not_enforced':
		case 'foreign_key_name_mismatch':
		case 'foreign_key_name_taken':
		case 'foreign_key_ambiguous':
		case 'undeclared_temporal_foreign_key':
		case 'extension_schema_mismatch':
		case 'unique_constraint_mismatch':
		case 'key_option_mismatch':
			// Diagnostic only: the repair is the operator's, no SQL is rendered.
			return undefined;
		case 'drop_check_constraint': {
			const check = change.meta?.check as CheckConstraintIR;
			// A parent constraint drop can already remove the inherited child check.
			return check
				? `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP CONSTRAINT IF EXISTS ${quoteIdent(check.name, 'alias')};`
				: undefined;
		}
		case 'create_enum':
			return upCreateEnum(change, schemaName);
		case 'alter_enum_add_value':
			return upAlterEnumAddValue(change, schemaName);
		case 'drop_enum':
			return upDropEnum(change, schemaName);
		case 'alter_column_collation':
			return upAlterColumnCollation(change, schemaName);
		case 'alter_column_identity':
			return upAlterColumnIdentity(change, schemaName);
		case 'alter_column_auto_increment':
			throw new AutoIncrementTransitionUnsupportedError(
				change.table,
				change.column ?? '<unknown column>',
				autoIncrementTransitionDirection(change, 'up'),
			);
		case 'add_comment':
			return upAddComment(change, schemaName);
		case 'drop_comment': {
			const target = change.meta?.target as string;
			if (target === 'table') {
				return `COMMENT ON TABLE ${qualifyTable(change.table, schemaName)} IS NULL;`;
			}
			return `COMMENT ON COLUMN ${qualifyTable(change.table, schemaName)}.${quoteIdent(change.column!, 'alias')} IS NULL;`;
		}
		case 'create_extension': {
			const ext = change.meta?.extension as string;
			if (ext == null) return undefined;
			return renderCreateExtension(ext, change.meta?.schema);
		}
		case 'drop_extension': {
			const ext = change.meta?.extension as string;
			if (ext == null) return undefined;
			return `DROP EXTENSION IF EXISTS ${quoteExtensionName(ext)};`;
		}
		case 'create_sequence': {
			const seq = change.meta?.sequence as SequenceIR;
			return seq
				? buildSequenceClause(
						'CREATE SEQUENCE',
						upSequenceName(schemaName, seq),
						seq,
					)
				: undefined;
		}
		case 'alter_sequence': {
			const seq = change.meta?.sequence as SequenceIR;
			return seq
				? buildSequenceClause(
						'ALTER SEQUENCE',
						upSequenceName(schemaName, seq),
						seq,
						true,
					)
				: undefined;
		}
		case 'drop_sequence': {
			const seq = change.meta?.sequence as SequenceIR;
			// An earlier extension drop can already remove its member sequence.
			return seq
				? `DROP SEQUENCE IF EXISTS ${upSequenceName(schemaName, seq)};`
				: undefined;
		}
		case 'enable_rls':
			return `ALTER TABLE ${qualifyTable(change.table, schemaName)} ENABLE ROW LEVEL SECURITY;`;
		case 'disable_rls':
			return `ALTER TABLE ${qualifyTable(change.table, schemaName)} DISABLE ROW LEVEL SECURITY;`;
		case 'create_policy': {
			const policy = change.meta?.policy as PolicyIR;
			return policy
				? buildPolicySQL(change.table, policy, schemaName)
				: undefined;
		}
		case 'drop_policy': {
			const policy = change.meta?.policy as PolicyIR;
			return policy
				? `DROP POLICY IF EXISTS ${quoteIdent(policy.name, 'alias')} ON ${qualifyTable(change.table, schemaName)};`
				: undefined;
		}
		case 'policy_roles_undeclared':
			throw new PolicyRolesUndeclaredError([change]);
	}
}

// ============================================================================
// DOWN SQL Generators per ChangeKind
// ============================================================================

function changeToDownSQL(
	change: SchemaChange,
	schemaName?: string,
	indexContext?: IndexCapabilityContext,
): DownChangeSQL {
	// Fail-safe allowlist: DOWN is destructive unless this switch explicitly
	// proves it only re-adds/restores recorded prior state. Any DROP, DISABLE,
	// removal, warning, missing metadata, or uncertain reversal stays destructive.
	switch (change.kind) {
		case 'create_table':
			// A partial UP may have stopped before creating the table, and nothing
			// proves that this one was created by it.
			return {
				sql: dropTablesSQL([qualifyTable(change.table, schemaName)], false),
				destructive: true,
			};

		case 'partition_change':
		case 'enum_value_removal':
		case 'enum_value_order':
			throw new DataMigrationRequiredError([change]);
		case 'undeclared_partition':
			return { sql: undefined, destructive: false };

		case 'readdress_table':
			return {
				sql: `-- WARNING: Cannot reverse readdress_table "${sanitizeCommentText(change.table)}" without a new declared re-addressing`,
				destructive: true,
			};

		case 'drop_table':
			return {
				sql: `-- WARNING: Cannot reverse drop_table "${sanitizeCommentText(change.table)}" -- table data was lost`,
				destructive: true,
			};

		case 'add_column':
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP COLUMN ${quoteIdent(change.column!, 'alias')};`,
				destructive: true,
			};

		case 'drop_column':
			return {
				sql: `-- WARNING: Cannot reverse drop_column "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- column data was lost`,
				destructive: true,
			};

		case 'alter_column_type': {
			const fromColumn = change.meta?.fromColumn as ColumnIR | undefined;
			if (fromColumn !== undefined) {
				return {
					sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} TYPE ${mapColumnType(fromColumn, schemaName)};`,
					destructive: true,
				};
			}
			const fromType = change.meta?.fromType;
			if (fromType == null) {
				return {
					sql: `-- WARNING: Cannot reverse alter_column_type "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- missing migration metadata`,
					destructive: true,
				};
			}
			const safeFromType = validateDbTypeName(fromType as string);
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} TYPE ${safeFromType};`,
				destructive: true,
			};
		}

		case 'alter_column_nullable': {
			const oldNullable = change.meta?.oldNullable as boolean | undefined;
			if (oldNullable === undefined) {
				return {
					sql: `-- WARNING: Cannot reverse alter_column_nullable "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- missing migration metadata`,
					destructive: true,
				};
			}
			// Reverse: restore old nullable state
			const action = oldNullable ? 'DROP NOT NULL' : 'SET NOT NULL';
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} ${action};`,
				// Allowlisted: restores the recorded prior nullability metadata.
				destructive: false,
			};
		}

		case 'alter_column_default': {
			// The comparison records an absent default as an own `undefined`.
			const oldDefault =
				change.meta !== undefined && 'oldDefault' in change.meta
					? (change.meta.oldDefault ?? null)
					: undefined;
			if (oldDefault === undefined) {
				return {
					sql: `-- WARNING: Cannot reverse alter_column_default "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- missing migration metadata`,
					destructive: true,
				};
			}
			if (oldDefault === null) {
				return {
					sql: `ALTER TABLE ${onlyWithoutPartitions(change)}${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} DROP DEFAULT;`,
					// Allowlisted: restores the recorded prior state of "no default".
					destructive: false,
				};
			}
			return {
				sql: `ALTER TABLE ${onlyWithoutPartitions(change)}${qualifyTable(change.table, schemaName)} ALTER COLUMN ${quoteIdent(change.column!, 'alias')} SET DEFAULT ${formatDefault(oldDefault, schemaName)};`,
				// Allowlisted: restores the recorded prior default value.
				destructive: false,
			};
		}

		case 'alter_column_unique': {
			const unique = change.meta?.unique as boolean | undefined;
			if (unique === undefined || !change.column) {
				return {
					sql: `-- WARNING: Cannot reverse alter_column_unique "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- missing migration metadata`,
					destructive: true,
				};
			}
			const irreversible = irreversibleKey(change);
			if (irreversible) return irreversible;
			const constraintName = change.meta?.constraintName as string | undefined;
			return {
				sql: unique
					? dropColumnUniqueSQL(
							change.table,
							change.column,
							schemaName,
							constraintName,
						)
					: addColumnUniqueSQL(
							change.table,
							change.column,
							schemaName,
							constraintName,
							removedKeyOptions(change),
						),
				destructive: unique === true,
			};
		}

		case 'add_primary_key': {
			// A partial UP may leave the table without the new primary key.
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP CONSTRAINT IF EXISTS ${primaryKeyConstraint(change.table, change.meta?.name as string | undefined)};`,
				destructive: true,
			};
		}

		case 'drop_primary_key': {
			const columns = change.meta?.columns as readonly string[] | undefined;
			if (Array.isArray(columns) && columns.length > 0) {
				const irreversible = irreversibleKey(change);
				if (irreversible) return irreversible;
				return {
					sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} ADD CONSTRAINT ${primaryKeyConstraint(change.table, change.meta?.name as string | undefined)} ${keyClause('PRIMARY KEY', columns, removedKeyOptions(change))};`,
					// Allowlisted: re-adds the dropped primary-key constraint from metadata.
					destructive: false,
				};
			}
			return {
				sql: `-- WARNING: Cannot reverse drop_primary_key "${sanitizeCommentText(change.table)}" -- columns unknown`,
				destructive: true,
			};
		}

		case 'add_foreign_key': {
			const fk = change.meta?.fk as ForeignKeyIR | undefined;
			if (!fk) return { sql: undefined, destructive: true };
			const constraintName = declaredForeignKeyAddress(change.table, fk);
			// UP may have stopped before adding this foreign key to an existing table.
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP CONSTRAINT IF EXISTS ${constraintName};`,
				destructive: true,
			};
		}

		case 'drop_foreign_key': {
			const fk = change.meta?.fk as ForeignKeyIR | undefined;
			if (!fk) {
				return {
					sql: `-- WARNING: Cannot reverse drop_foreign_key "${sanitizeCommentText(change.table)}" -- FK definition was lost`,
					destructive: true,
				};
			}
			const live = liveForeignKey(change);
			if (live !== undefined && live.restore === undefined)
				return irreversibleForeignKey(change, live);
			const restored =
				live?.restore === undefined
					? generateAddFKSQL(change.table, fk, schemaName)
					: generateAddFKSQL(
							change.table,
							live.restore,
							schemaName,
							quoteCatalogIdentifier(live.name),
						);
			return {
				sql: restored,
				// Allowlisted: re-adds the dropped foreign-key constraint from metadata.
				destructive: false,
			};
		}

		case 'alter_foreign_key': {
			const oldFk = change.meta?.oldFk as ForeignKeyIR | undefined;
			const fk = change.meta?.fk as ForeignKeyIR | undefined;
			if (!oldFk || !fk) {
				return {
					sql: `-- WARNING: Cannot reverse alter_foreign_key "${sanitizeCommentText(change.table)}" -- missing migration metadata`,
					destructive: true,
				};
			}
			const live = liveForeignKey(change);
			if (live !== undefined && live.restore === undefined)
				return irreversibleForeignKey(change, live);
			const name = foreignKeyAddress(change, fk);
			const previous = live?.restore ?? oldFk;
			const up = foreignKeyDifference(oldFk, fk);
			const down = foreignKeyDifference(fk, previous);
			const inPlace =
				!up.replaces &&
				(up.timing || up.stopsEnforcing) &&
				// PostgreSQL validates a key when it enforces it again.
				!(up.stopsEnforcing && previous.notValid === true);
			return {
				sql: inPlace
					? alterForeignKeySQL(change.table, name, schemaName, [
							up.timing && foreignKeyTiming(previous),
							up.stopsEnforcing && 'ENFORCED',
						])
					: replaceForeignKeySQL(change.table, previous, name, schemaName),
				// Going back can itself accept rows that the key UP made refuses.
				destructive: down.loosens,
			};
		}

		case 'create_index': {
			schemaName = checkedIndexSchema(change, schemaName);
			const idx = change.meta?.index as IndexIR | undefined;
			if (!idx) return { sql: undefined, destructive: true };
			const indexName = quoteIdent(
				requiredPhysicalIndexName(idx, change.table, schemaName),
				'alias',
			);
			const schemaPrefix = schemaName
				? `${quoteIdent(schemaName, 'alias')}.`
				: '';
			// The forward index creation may never have installed this index.
			return {
				sql: `DROP INDEX IF EXISTS ${schemaPrefix}${indexName};`,
				destructive: true,
			};
		}

		case 'drop_index': {
			const idx = change.meta?.index as IndexIR | undefined;
			if (!idx) {
				return {
					sql: `-- WARNING: Cannot reverse drop_index "${sanitizeCommentText(change.table)}" -- index definition was lost`,
					destructive: true,
				};
			}
			schemaName = checkedIndexSchema(change, schemaName);
			if (!isManagedIndex(change.table, idx)) {
				const indexName =
					typeof idx.name === 'string' ? idx.name : '<unnamed index>';
				return {
					sql: `-- WARNING: Cannot reverse drop_index "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(indexName)}" -- index definition cannot be recreated faithfully`,
					destructive: true,
				};
			}
			return {
				sql: upCreateIndex(change, schemaName, indexContext),
				// Allowlisted: re-creates the dropped index from metadata.
				destructive: false,
			};
		}

		case 'add_check_constraint': {
			const check = change.meta?.check as CheckConstraintIR | undefined;
			if (!check) return { sql: undefined, destructive: true };
			// UP may have stopped before adding this check to an existing table.
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} DROP CONSTRAINT IF EXISTS ${quoteIdent(check.name, 'alias')};`,
				destructive: true,
			};
		}

		case 'add_unique_constraint': {
			const constraint = uniqueConstraintForChange(change);
			return {
				sql: constraint && dropUniqueConstraintSQL(constraint, schemaName),
				destructive: true,
			};
		}
		case 'drop_unique_constraint': {
			const constraint = uniqueConstraintForChange(change);
			const lost = change.meta?.droppedColumns;
			if (constraint && Array.isArray(lost))
				return {
					sql: `-- WARNING: Cannot reverse drop_unique_constraint "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(constraint.name)}" -- this migration also removes ${lost.map((column) => `"${sanitizeCommentText(String(column))}"`).join(', ')}`,
					destructive: true,
				};
			return {
				sql: constraint && addUniqueConstraintSQL(constraint, schemaName),
				// Allowlisted: re-adds the dropped constraint from metadata.
				destructive: false,
			};
		}

		case 'drop_check_constraint': {
			const check = change.meta?.check as CheckConstraintIR | undefined;
			if (!check) return { sql: undefined, destructive: true };
			const expression = writableSql(renderCheckConstraintClause(check));
			if (!isEngineCanonicalCheck(check)) {
				validateCheckExpression(
					expression,
					'migration check constraint (down)',
				);
			}
			return {
				sql: addCheckConstraintSQL(
					qualifyTable(change.table, schemaName),
					check.name,
					expression,
				),
				// Allowlisted: re-adds the dropped CHECK constraint from metadata.
				destructive: false,
			};
		}

		case 'create_enum': {
			const enumDef = change.meta?.enum as EnumIR | undefined;
			if (!enumDef) return { sql: undefined, destructive: true };
			const enumName = qualifyEnumType(enumDef, schemaName);
			// A partial UP may have stopped before creating the enum.
			return {
				sql: `DROP TYPE IF EXISTS ${enumName};`,
				destructive: true,
			};
		}

		case 'drop_enum': {
			// DOWN: recreate the type that was dropped
			const enumDef = change.meta?.enum as EnumIR | undefined;
			if (!enumDef) return { sql: undefined, destructive: true };
			const enumName = qualifyEnumType(enumDef, schemaName);
			const values = enumDef.values
				.map((v) => {
					validateEnumLabel(v, 'enum value');
					return sqlStringLiteral(v);
				})
				.join(', ');
			return {
				sql: `CREATE TYPE ${enumName} AS ENUM (${values});`,
				// Allowlisted: re-creates the dropped enum type from metadata.
				destructive: false,
			};
		}

		case 'alter_enum_add_value':
			// DOWN: ALTER TYPE ADD VALUE cannot be reversed in PostgreSQL
			return {
				sql: `-- ALTER TYPE ADD VALUE cannot be reversed in PostgreSQL`,
				destructive: true,
			};

		case 'alter_column_collation': {
			// DOWN: restore previous collation — stored in db state, not in meta; emit warning
			return {
				sql: `-- WARNING: Cannot reverse alter_column_collation "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- previous collation unknown`,
				destructive: true,
			};
		}

		case 'alter_column_identity': {
			const col = change.meta?.column as ColumnIR | undefined;
			const prevIdentity = change.meta?.previousIdentity as string | undefined;
			if (!col) return { sql: undefined, destructive: true };
			const table = qualifyTable(change.table, schemaName);
			const column = quoteIdent(change.column!, 'alias');
			// Reverse: restore previous identity state
			if (prevIdentity && !col.identity) {
				// Was identity, now not → re-add identity
				const gen = prevIdentity === 'always' ? 'ALWAYS' : 'BY DEFAULT';
				return {
					sql: `ALTER TABLE ${table} ALTER COLUMN ${column} ADD GENERATED ${gen} AS IDENTITY;`,
					// Allowlisted: re-adds the previously recorded identity metadata.
					destructive: false,
				};
			}
			if (!prevIdentity && col.identity) {
				// UP may have left this column without its new identity.
				return {
					sql: `ALTER TABLE ${table} ALTER COLUMN ${column} DROP IDENTITY IF EXISTS;`,
					destructive: true,
				};
			}
			if (!prevIdentity && !col.identity) {
				return {
					sql: `-- WARNING: Cannot reverse alter_column_identity "${sanitizeCommentText(change.table)}"."${sanitizeCommentText(change.column)}" -- missing previous identity metadata`,
					destructive: true,
				};
			}
			// Change between types → restore previous
			const gen = prevIdentity === 'always' ? 'ALWAYS' : 'BY DEFAULT';
			return {
				sql: `ALTER TABLE ${table} ALTER COLUMN ${column} SET GENERATED ${gen};`,
				// Allowlisted: restores the recorded prior identity generation mode.
				destructive: false,
			};
		}

		case 'alter_column_auto_increment':
			throw new AutoIncrementTransitionUnsupportedError(
				change.table,
				change.column ?? '<unknown column>',
				autoIncrementTransitionDirection(change, 'down'),
			);

		case 'add_comment': {
			// DOWN: restore the previous comment if this was a change; otherwise
			// remove the fresh comment that was added.
			const target = change.meta?.target as string;
			const previousComment = change.meta?.previousComment;
			// Restore a non-empty prior comment (this was a change, not a fresh add).
			// An empty string, null, or undefined all roll back to IS NULL: PostgreSQL
			// stores COMMENT ... IS '' identically to IS NULL (obj_description returns
			// NULL) and introspection never yields '', so "empty comment" and "no
			// comment" are the same state — consistent with compareComments treating
			// an empty desired comment as no comment.
			if (previousComment !== undefined && previousComment !== null) {
				assertString(previousComment, 'previous migration comment');
				if (previousComment.length > 0) {
					const literal = sqlStringLiteral(previousComment);
					if (target === 'table') {
						return {
							sql: `COMMENT ON TABLE ${qualifyTable(change.table, schemaName)} IS ${literal};`,
							// Allowlisted: restores the recorded prior table comment.
							destructive: false,
						};
					}
					return {
						sql: `COMMENT ON COLUMN ${qualifyTable(change.table, schemaName)}.${quoteIdent(change.column!, 'alias')} IS ${literal};`,
						// Allowlisted: restores the recorded prior column comment.
						destructive: false,
					};
				}
			}
			if (target === 'table') {
				return {
					sql: `COMMENT ON TABLE ${qualifyTable(change.table, schemaName)} IS NULL;`,
					destructive: true,
				};
			}
			return {
				sql: `COMMENT ON COLUMN ${qualifyTable(change.table, schemaName)}.${quoteIdent(change.column!, 'alias')} IS NULL;`,
				destructive: true,
			};
		}

		case 'drop_comment': {
			const target = change.meta?.target as string | undefined;
			const comment = change.meta?.comment;
			// Treat undefined AND null as "no recorded prior comment": the comparator
			// stores db.comment, which may be null, and a null must fall through to the
			// warning path rather than throwing in assertString.
			if (comment !== undefined && comment !== null) {
				assertString(comment, 'migration comment');
				const literal = sqlStringLiteral(comment);
				if (target === 'table') {
					return {
						sql: `COMMENT ON TABLE ${qualifyTable(change.table, schemaName)} IS ${literal};`,
						// Allowlisted: re-adds the dropped table comment from metadata.
						destructive: false,
					};
				}
				if (target === 'column') {
					return {
						sql: `COMMENT ON COLUMN ${qualifyTable(change.table, schemaName)}.${quoteIdent(change.column!, 'alias')} IS ${literal};`,
						// Allowlisted: re-adds the dropped column comment from metadata.
						destructive: false,
					};
				}
			}
			const columnTarget =
				change.column === undefined
					? ''
					: `."${sanitizeCommentText(change.column)}"`;
			return {
				sql:
					'-- WARNING: Cannot reverse drop_comment "' +
					sanitizeCommentText(change.table) +
					'"' +
					columnTarget +
					' -- comment text was lost',
				destructive: true,
			};
		}

		case 'create_extension': {
			const ext = change.meta?.extension as string;
			if (ext == null) return { sql: undefined, destructive: true };
			// A partial UP may leave the extension absent. Its ownership is
			// independent of this guard (#1586).
			return {
				sql: `DROP EXTENSION IF EXISTS ${quoteExtensionName(ext)};`,
				destructive: true,
			};
		}

		case 'drop_extension': {
			// DOWN: recreate the extension that was dropped
			const ext = change.meta?.extension as string;
			if (ext == null) return { sql: undefined, destructive: true };
			return {
				sql: renderCreateExtension(ext, change.meta?.schema),
				// Allowlisted: re-creates the dropped extension from metadata.
				destructive: false,
			};
		}

		case 'create_sequence': {
			const seq = change.meta?.sequence as SequenceIR;
			if (!seq) return { sql: undefined, destructive: true };
			const seqName = schemaName
				? `${quoteIdent(schemaName, 'alias')}.${quoteIdent(seq.name, 'alias')}`
				: quoteIdent(seq.name, 'alias');
			// A partial UP may have stopped before creating the sequence.
			return {
				sql: `DROP SEQUENCE IF EXISTS ${seqName};`,
				destructive: true,
			};
		}

		case 'alter_sequence': {
			// DOWN: restore previous sequence state
			const prevSeq = change.meta?.previousSequence as SequenceIR | undefined;
			if (!prevSeq) {
				return {
					sql: `-- WARNING: Cannot reverse alter_sequence "${sanitizeCommentText(change.table)}" -- missing migration metadata`,
					destructive: true,
				};
			}
			const seqName = schemaName
				? `${quoteIdent(schemaName, 'alias')}.${quoteIdent(prevSeq.name, 'alias')}`
				: quoteIdent(prevSeq.name, 'alias');
			return {
				sql: buildSequenceClause('ALTER SEQUENCE', seqName, prevSeq, true),
				// Allowlisted: restores the recorded prior sequence metadata.
				destructive: false,
			};
		}

		case 'drop_sequence': {
			// DOWN: recreate the sequence that was dropped
			const seq = change.meta?.sequence as SequenceIR;
			if (!seq) return { sql: undefined, destructive: true };
			const seqName = schemaName
				? `${quoteIdent(schemaName, 'alias')}.${quoteIdent(seq.name, 'alias')}`
				: quoteIdent(seq.name, 'alias');
			return {
				sql: buildSequenceClause('CREATE SEQUENCE', seqName, seq),
				// Allowlisted: re-creates the dropped sequence from metadata.
				destructive: false,
			};
		}

		case 'foreign_key_not_enforced':
		case 'foreign_key_name_mismatch':
		case 'foreign_key_name_taken':
		case 'foreign_key_ambiguous':
		case 'undeclared_temporal_foreign_key':
		case 'extension_schema_mismatch':
		case 'unique_constraint_mismatch':
		case 'key_option_mismatch':
			return { sql: undefined, destructive: false };
		case 'validate_constraint':
			// DOWN: VALIDATE CONSTRAINT cannot be reversed in PostgreSQL
			return {
				sql: `-- VALIDATE CONSTRAINT cannot be reversed in PostgreSQL (table: "${sanitizeCommentText(change.table)}")`,
				destructive: true,
			};

		case 'enable_rls':
			// DOWN: reverse enable → disable
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} DISABLE ROW LEVEL SECURITY;`,
				destructive: true,
			};

		case 'disable_rls':
			// DOWN: reverse disable → enable
			return {
				sql: `ALTER TABLE ${qualifyTable(change.table, schemaName)} ENABLE ROW LEVEL SECURITY;`,
				// Allowlisted: re-enables the previously present RLS security control.
				destructive: false,
			};

		case 'create_policy': {
			const policy = change.meta?.policy as PolicyIR;
			if (!policy) return { sql: undefined, destructive: true };
			// UP may have stopped before installing the new or replacement policy.
			return {
				sql: `DROP POLICY IF EXISTS ${quoteIdent(policy.name, 'alias')} ON ${qualifyTable(change.table, schemaName)};`,
				destructive: true,
			};
		}

		case 'drop_policy': {
			// DOWN: recreate the policy that was dropped
			const policy = change.meta?.policy as PolicyIR;
			if (!policy) return { sql: undefined, destructive: true };
			return {
				sql: buildPolicySQL(change.table, policy, schemaName),
				// Allowlisted: re-creates the dropped RLS policy from metadata.
				destructive: false,
			};
		}
		case 'policy_roles_undeclared':
			throw new PolicyRolesUndeclaredError([change]);

		default:
			return failSafeUnknownDownChange(change.kind);
	}
}

// ============================================================================
// Down Migration SQL Generation
// ============================================================================

/**
 * Generate ordered DOWN SQL statements from a SchemaDiff.
 *
 * Reverses the topological order used in UP migrations:
 * phases run in descending order, so what the UP created goes after what the
 * same UP made use it.
 *
 * Irreversible drops with missing or unmanaged metadata produce SQL WARNING
 * comments instead of reconstructing the dropped object.
 */
export function generateDownSQL(
	diff: SchemaDiff,
	options?: MigrationSQLOptions,
): readonly string[] {
	return generateDownMigrationSQL(diff, options).statements;
}

/**
 * Generate ordered DOWN SQL statements with structural rollback destructiveness.
 *
 * The destructive flag is emitted by changeToDownSQL alongside each DOWN
 * statement, not by regex-scanning SQL text or by a second SchemaChange switch.
 */
export function generateDownMigrationSQL(
	diff: SchemaDiff,
	options?: MigrationSQLOptions,
): DownMigrationSQL {
	assertNoDataMigration(diff, options);
	assertNoAutoIncrementTransitions(diff, 'down');
	const schemaName = options?.schemaName;
	const includeDestructive = options?.includeDestructive ?? true;

	// DOWN mirrors UP's filter first: rollback may only reverse changes the
	// forward migration actually applied. It still applies its own rollback-side
	// destructiveness filter below.
	const changes = orderPartitionTrees(
		changesAppliedByUp(diff, options),
		'down',
	);
	assertPolicyRolesDeclared(changes);
	const indexContext = indexContextFromOptions(options);

	const phases = groupByPhase(changes);

	// Generate SQL in reverse phase order. Within a phase, keep FORWARD change order
	// so dependent restores run in sequence — e.g. a column's type must be restored
	// before its default (a default is validated against the current column type),
	// and compareColumnDetails emits type before default, so forward is correct on
	// the way down too.
	const paired = includeDestructive
		? indexReplacementPairs(changes)
		: new Map<SchemaChange, SchemaChange[]>();
	const pairedDrops = new Set([...paired.values()].flat());
	const statements: string[] = [];
	const scope = createSchemaScopeAccumulator();
	let destructive = false;
	for (let i = phases.length - 1; i >= 0; i--) {
		const grouped = groupedCreations(phases[i]!, schemaName);
		for (const change of phases[i]!) {
			if (pairedDrops.has(change)) continue;
			const drops = paired.get(change);
			const down = grouped.has(change)
				? { sql: grouped.get(change), destructive: true }
				: drops === undefined
					? changeToDownSQL(change, schemaName, indexContext)
					: {
							sql: replacementSQL(
								change,
								drops,
								schemaName,
								indexContext,
								'down',
							),
							destructive: true,
						};
			if (!includeDestructive && down.destructive) continue;
			destructive = down.destructive || destructive;
			if (down.sql) {
				statements.push(down.sql);
				collectChangeScopeEvidence(change, scope);
			}
		}
	}
	assertSchemaName(scope, schemaName, MIGRATION_SCHEMA_SCOPE_SUBJECT);
	return { statements, destructive };
}

function generateCreateTableSQL(table: TableIR, schemaName?: string): string {
	const qualTable = qualifyTable(table.name, schemaName);

	const elements: string[] = [];

	// Columns
	for (const col of table.columns) {
		const typeName = mapColumnType(col, schemaName);
		const parts: string[] = [quoteIdent(col.name, 'alias'), typeName];
		if (!col.nullable && !impliesNotNull(typeName)) parts.push('NOT NULL');
		if (col.default !== undefined)
			parts.push(`DEFAULT ${formatDefault(col.default, schemaName)}`);
		if (col.unique) parts.push('UNIQUE');
		// S-2: validate collation name before quoting — uses quoteCollation which
		// accepts locale strings like `en_US.utf8`, `en-US-x-icu`, `C.UTF-8`
		// that contain dots/hyphens rejected by the standard identifier validator.
		if (col.collation) parts.push(`COLLATE ${quoteCollation(col.collation)}`);
		if (col.identity) {
			const gen = col.identity === 'always' ? 'ALWAYS' : 'BY DEFAULT';
			parts.push(`GENERATED ${gen} AS IDENTITY`);
		}
		elements.push(parts.join(' '));
	}

	// Primary key
	if (table.primaryKey !== undefined) {
		const pkCols = (
			Array.isArray(table.primaryKey) ? table.primaryKey : [table.primaryKey]
		)
			.map((n) => quoteIdent(n, 'alias'))
			.join(', ');
		elements.push(
			`CONSTRAINT ${primaryKeyConstraint(table.name, table.primaryKeyName)} PRIMARY KEY (${pkCols})`,
		);
	}

	const body = elements.map((el) => `  ${el}`).join(',\n');
	let sql = `CREATE TABLE ${qualTable} (\n${body}\n)`;
	if (table.partition) {
		const strategy = assertPartitionStrategy(table.partition.strategy);
		const partCols = table.partition.columns
			.map((n) => quoteIdent(n, 'alias'))
			.join(', ');
		sql += ` PARTITION BY ${strategy} (${partCols})`;
	}
	sql += ';';
	return sql;
}

/** The quoted name a foreign key is added under. */
function declaredForeignKeyAddress(
	tableName: string,
	fk: ForeignKeyIR,
): string {
	const recorded = readForeignKeyName(fk);
	return recorded !== undefined &&
		(recorded.source === 'declaration' || recorded.name === fk.name)
		? quoteCatalogIdentifier(recorded.name)
		: quoteIdent(
				requiredName(fk.name, `foreign key for ${tableName}`, () =>
					pgForeignKeyName(tableName, fk.columns),
				),
				'alias',
			);
}

function generateAddFKSQL(
	tableName: string,
	fk: ForeignKeyIR,
	schemaName?: string,
	/** The quoted catalogue name, in place of the declared or derived one. */
	constraintName?: string,
): string {
	return `ALTER TABLE ${qualifyTable(tableName, schemaName)} ${addForeignKeyClause(tableName, fk, schemaName, constraintName)};`;
}

function addForeignKeyClause(
	tableName: string,
	fk: ForeignKeyIR,
	schemaName: string | undefined,
	constraintName = declaredForeignKeyAddress(tableName, fk),
): string {
	const quoted = (names: readonly string[]) =>
		names.map((name) => quoteIdent(name, 'alias')).join(', ');
	// Referenced table resolves to its declared schema, or the migration schema when absent.
	const refTable = qualifyTable(
		fk.references.table,
		fk.references.schema ?? schemaName,
	);
	const clauses = foreignKeyClausesSQL(tableName, fk, (column) =>
		quoteIdent(column, 'alias'),
	);
	return `ADD CONSTRAINT ${constraintName} FOREIGN KEY (${quoted(fk.columns)}) REFERENCES ${refTable} (${quoted(fk.references.columns)})${clauses}`;
}

// M-6: formatDefault is now a thin alias for the shared formatSqlDefault from phases/utils.
// The duplicate implementations in migration-sql.ts, table-operations.ts, and ddl-generator.ts
// have been consolidated. See formatSqlDefault in packages/adapter-pgsql/src/ddl/phases/utils.ts.
function formatDefault(value: unknown, schema: string | undefined): string {
	return formatSqlDefault(value, 'migration-sql default', schema);
}
