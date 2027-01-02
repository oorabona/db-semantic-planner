/**
 * Schema Verifier — Drift Detection via Comparison Engine
 *
 * Compares schema definition against real database using the
 * adapter's compareSchemata engine for full drift detection.
 *
 * Detects: tables, columns, types, nullable, defaults, FKs, indexes, PKs.
 */

import {
	type ChangeKind,
	escapeDiagnosticText,
	type SchemaChange,
	type SchemaDiff,
} from '@dbsp/adapter-pgsql';
import { foreignKeyDifference } from '@dbsp/adapter-pgsql/internal';
import type { ColumnIR, ForeignKeyIR } from '@dbsp/types';

// ============================================================================
// Types
// ============================================================================

export type DriftSeverity = 'error' | 'warning' | 'info';

/** The observed occupancy state of a declared paired table re-address. */
export type ReaddressDriftState =
	| 'source-only'
	| 'target-only'
	| 'target-occupied'
	| 'source-missing'
	| 'unknown';

export type DriftType =
	// Tables
	| 'missing_table_in_db'
	| 'missing_table_in_schema'
	| 'partition_mismatch'
	| 'undeclared_partition'
	| 'readdress_table'
	// Columns
	| 'missing_column_in_db'
	| 'missing_column_in_schema'
	| 'type_mismatch'
	| 'nullable_mismatch'
	| 'default_mismatch'
	| 'unique_mismatch'
	// Constraints
	| 'primary_key_mismatch'
	| 'missing_fk_in_db'
	| 'missing_fk_in_schema'
	| 'fk_on_delete_mismatch'
	| 'fk_definition_mismatch'
	// Indexes
	| 'missing_index_in_db'
	| 'missing_index_in_schema'
	// CHECK constraints
	| 'missing_check_in_db'
	| 'missing_check_in_schema'
	// UNIQUE constraints over several columns
	| 'missing_unique_constraint'
	| 'unique_constraint_mismatch'
	| 'key_option_mismatch'
	| 'missing_unique_in_schema'
	// ENUM types
	| 'missing_enum_in_db'
	| 'missing_enum_in_schema'
	| 'enum_value_mismatch'
	// Column enhancements
	| 'collation_mismatch'
	| 'identity_mismatch'
	| 'auto_increment_mismatch'
	// Comments
	| 'comment_mismatch'
	// Extensions & Sequences
	| 'missing_extension'
	| 'extension_schema_mismatch'
	| 'missing_sequence'
	| 'sequence_mismatch'
	// Constraints
	| 'constraint_validation_mismatch'
	| 'fk_not_enforced'
	| 'fk_name_mismatch'
	| 'fk_name_taken'
	| 'fk_ambiguous'
	| 'fk_temporal_undeclared'
	// Row-Level Security
	| 'rls_enabled_mismatch'
	| 'missing_policy_in_db'
	| 'missing_policy_in_schema'
	| 'policy_roles_undeclared';

export interface DriftIssue {
	/** Issue severity */
	severity: DriftSeverity;
	/** Human-readable message */
	message: string;
	/** Table affected (if any) */
	table?: string;
	/** Column affected (if any) */
	column?: string;
	/** Issue type for programmatic handling */
	type: DriftType;
	/** Present for a declared re-address; describes its executable/refused state. */
	readdress?: {
		readonly state: ReaddressDriftState;
		readonly sourcePresent?: boolean;
		readonly targetPresent?: boolean;
	};
}

export interface VerifyResult {
	/** Whether no issue is an error: warnings and infos leave it true */
	valid: boolean;
	/** List of drift issues found */
	issues: DriftIssue[];
	/** Tables in schema */
	schemaTables: string[];
	/** Tables in database */
	dbTables: string[];
	/** Structured diff (for programmatic consumers) */
	diff: SchemaDiff;
}

// ============================================================================
// Change → Drift Mapping
// ============================================================================

const CHANGE_TO_DRIFT: Record<
	ChangeKind,
	{ type: DriftType; severity: DriftSeverity }
> = {
	create_table: { type: 'missing_table_in_db', severity: 'error' },
	drop_table: { type: 'missing_table_in_schema', severity: 'warning' },
	readdress_table: { type: 'readdress_table', severity: 'error' },
	partition_change: { type: 'partition_mismatch', severity: 'warning' },
	undeclared_partition: { type: 'undeclared_partition', severity: 'info' },
	add_column: { type: 'missing_column_in_db', severity: 'error' },
	drop_column: { type: 'missing_column_in_schema', severity: 'info' },
	alter_column_type: { type: 'type_mismatch', severity: 'error' },
	alter_column_nullable: { type: 'nullable_mismatch', severity: 'warning' },
	alter_column_default: { type: 'default_mismatch', severity: 'warning' },
	alter_column_unique: { type: 'unique_mismatch', severity: 'warning' },
	add_primary_key: { type: 'primary_key_mismatch', severity: 'error' },
	drop_primary_key: { type: 'primary_key_mismatch', severity: 'error' },
	add_foreign_key: { type: 'missing_fk_in_db', severity: 'error' },
	drop_foreign_key: { type: 'missing_fk_in_schema', severity: 'warning' },
	alter_foreign_key: { type: 'fk_definition_mismatch', severity: 'warning' },
	create_index: { type: 'missing_index_in_db', severity: 'warning' },
	drop_index: { type: 'missing_index_in_schema', severity: 'info' },
	// CHECK constraints
	add_check_constraint: { type: 'missing_check_in_db', severity: 'warning' },
	drop_check_constraint: { type: 'missing_check_in_schema', severity: 'info' },
	// UNIQUE constraints over several columns
	add_unique_constraint: {
		type: 'missing_unique_constraint',
		severity: 'error',
	},
	drop_unique_constraint: {
		type: 'missing_unique_in_schema',
		severity: 'info',
	},
	unique_constraint_mismatch: {
		type: 'unique_constraint_mismatch',
		severity: 'error',
	},
	key_option_mismatch: { type: 'key_option_mismatch', severity: 'warning' },
	// ENUM types
	create_enum: { type: 'missing_enum_in_db', severity: 'error' },
	alter_enum_add_value: { type: 'enum_value_mismatch', severity: 'warning' },
	enum_value_removal: { type: 'enum_value_mismatch', severity: 'warning' },
	enum_value_order: { type: 'enum_value_mismatch', severity: 'warning' },
	drop_enum: { type: 'missing_enum_in_schema', severity: 'warning' },
	// Column enhancements
	alter_column_collation: { type: 'collation_mismatch', severity: 'warning' },
	alter_column_identity: { type: 'identity_mismatch', severity: 'warning' },
	alter_column_auto_increment: {
		type: 'auto_increment_mismatch',
		severity: 'error',
	},
	// Comments
	add_comment: { type: 'comment_mismatch', severity: 'info' },
	drop_comment: { type: 'comment_mismatch', severity: 'info' },
	// Extensions & Sequences
	create_extension: { type: 'missing_extension', severity: 'error' },
	drop_extension: { type: 'missing_extension', severity: 'info' },
	extension_schema_mismatch: {
		type: 'extension_schema_mismatch',
		severity: 'error',
	},
	create_sequence: { type: 'missing_sequence', severity: 'warning' },
	alter_sequence: { type: 'sequence_mismatch', severity: 'warning' },
	drop_sequence: { type: 'missing_sequence', severity: 'info' },
	// Constraints
	validate_constraint: {
		type: 'constraint_validation_mismatch',
		severity: 'warning',
	},
	foreign_key_not_enforced: { type: 'fk_not_enforced', severity: 'error' },
	foreign_key_name_mismatch: { type: 'fk_name_mismatch', severity: 'error' },
	foreign_key_name_taken: { type: 'fk_name_taken', severity: 'error' },
	foreign_key_ambiguous: { type: 'fk_ambiguous', severity: 'error' },
	undeclared_temporal_foreign_key: {
		type: 'fk_temporal_undeclared',
		severity: 'warning',
	},
	// Row-Level Security
	enable_rls: { type: 'rls_enabled_mismatch', severity: 'warning' },
	disable_rls: { type: 'rls_enabled_mismatch', severity: 'warning' },
	create_policy: { type: 'missing_policy_in_db', severity: 'warning' },
	drop_policy: { type: 'missing_policy_in_schema', severity: 'warning' },
	policy_roles_undeclared: {
		type: 'policy_roles_undeclared',
		severity: 'error',
	},
};

function changesForeignKeyDeletion(change: SchemaChange): boolean {
	const oldFk = change.meta?.oldFk as ForeignKeyIR | undefined;
	const fk = change.meta?.fk as ForeignKeyIR | undefined;
	return (
		oldFk !== undefined &&
		fk !== undefined &&
		foreignKeyDifference(oldFk, fk).deletion
	);
}

/** `schema()` cannot declare an identity, so its absence does not ask to remove the live one. */
export function isUndeclaredIdentity(change: SchemaChange): boolean {
	return (
		change.kind === 'alter_column_identity' &&
		(change.meta?.column as ColumnIR | undefined)?.identity === undefined
	);
}

function changeToDriftIssue(change: SchemaChange): DriftIssue {
	const mapping = CHANGE_TO_DRIFT[change.kind] ?? {
		type: 'type_mismatch' as DriftType,
		severity: 'warning' as DriftSeverity,
	};
	if (change.kind === 'readdress_table') {
		const assessment = change.meta?.readdressAssessment;
		const state: ReaddressDriftState =
			assessment === 'source-only' ||
			assessment === 'target-only' ||
			assessment === 'target-occupied' ||
			assessment === 'source-missing'
				? assessment
				: 'unknown';
		const sourcePresent = change.meta?.sourcePresent;
		const targetPresent = change.meta?.targetPresent;
		return {
			severity:
				state === 'source-only' || state === 'target-only'
					? 'warning'
					: mapping.severity,
			type: mapping.type,
			table: change.table,
			message: change.details,
			readdress: {
				state,
				...(typeof sourcePresent === 'boolean' ? { sourcePresent } : {}),
				...(typeof targetPresent === 'boolean' ? { targetPresent } : {}),
			},
		};
	}
	return {
		severity: mapping.severity,
		type:
			change.kind === 'alter_foreign_key' && changesForeignKeyDeletion(change)
				? 'fk_on_delete_mismatch'
				: mapping.type,
		table: change.table,
		...(change.column !== undefined ? { column: change.column } : {}),
		message: isUndeclaredIdentity(change)
			? `Column "${change.table}"."${change.column}" is an identity column, which a schema file cannot declare`
			: change.details,
	};
}

// ============================================================================
// Verification (from SchemaDiff)
// ============================================================================

/**
 * Convert a SchemaDiff into a VerifyResult.
 *
 * @param diff - Structured diff from compareSchemata()
 * @param schemaTables - Table names in schema (for backward compat)
 * @param dbTables - Table names in database (for backward compat)
 */
export function verifyFromDiff(
	diff: SchemaDiff,
	schemaTables: string[],
	dbTables: string[],
): VerifyResult {
	const issues = diff.changes.map(changeToDriftIssue);

	// Sort by severity (error > warning > info)
	const severityOrder: Record<DriftSeverity, number> = {
		error: 0,
		warning: 1,
		info: 2,
	};
	issues.sort(
		(a: DriftIssue, b: DriftIssue) =>
			severityOrder[a.severity] - severityOrder[b.severity],
	);

	const hasErrors = issues.some((i: DriftIssue) => i.severity === 'error');

	return {
		valid: !hasErrors,
		issues,
		schemaTables,
		dbTables,
		diff,
	};
}

// ============================================================================
// Format
// ============================================================================

/**
 * Format verification result for CLI output.
 */
/** These diagnostics carry raw catalogue names or enum labels: their text form is escaped. */
const RAW_CATALOGUE_TEXT: ReadonlySet<DriftIssue['type']> = new Set([
	'fk_not_enforced',
	'fk_name_mismatch',
	'fk_name_taken',
	'fk_ambiguous',
	'fk_temporal_undeclared',
	'extension_schema_mismatch',
	'missing_unique_constraint',
	'unique_constraint_mismatch',
	'key_option_mismatch',
	'missing_unique_in_schema',
	'enum_value_mismatch',
	'partition_mismatch',
	'undeclared_partition',
	'missing_policy_in_db',
	'missing_policy_in_schema',
	'policy_roles_undeclared',
]);

function issueText(issue: DriftIssue): string {
	return RAW_CATALOGUE_TEXT.has(issue.type)
		? escapeDiagnosticText(issue.message)
		: issue.message;
}

export function formatVerifyResult(
	result: VerifyResult,
	formatIssue = issueText,
): string {
	const errors = result.issues.filter((i) => i.severity === 'error');
	const warnings = result.issues.filter((i) => i.severity === 'warning');
	const infos = result.issues.filter((i) => i.severity === 'info');
	const lines: string[] = [];

	if (errors.length > 0) {
		lines.push('❌ Schema drift detected');
	} else if (warnings.length > 0) {
		lines.push('⚠️  Schema drift detected (no errors)');
	} else if (infos.length > 0) {
		lines.push('ℹ️  Schema drift detected (info only)');
	} else {
		lines.push('✅ Schema matches database');
	}

	lines.push('');
	lines.push(`Tables in schema: ${result.schemaTables.length}`);
	lines.push(`Tables in database: ${result.dbTables.length}`);
	lines.push('');

	if (result.issues.length === 0) {
		lines.push('No issues found.');
	} else {
		if (errors.length > 0) {
			lines.push(`❌ ${errors.length} error(s):`);
			for (const issue of errors) {
				lines.push(`   ${formatIssue(issue)}`);
			}
			lines.push('');
		}

		if (warnings.length > 0) {
			lines.push(`⚠️  ${warnings.length} warning(s):`);
			for (const issue of warnings) {
				lines.push(`   ${formatIssue(issue)}`);
			}
			lines.push('');
		}

		if (infos.length > 0) {
			lines.push(`ℹ️  ${infos.length} info:`);
			for (const issue of infos) {
				lines.push(`   ${formatIssue(issue)}`);
			}
			lines.push('');
		}
	}

	return lines.join('\n');
}
