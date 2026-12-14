import type { Pool } from 'pg';
import type { PgPhysicalModel } from '../physical-model/index.js';
import { escapeDiagnosticText, validateIdentifier } from '../validate.js';
import {
	convergePgPhysical,
	type ConvergePgOptions as InternalConvergePgOptions,
	type PgConvergeCheckResult,
	PgConvergeRefusalError,
	type PgConvergeResult,
	physicalConvergeOptions,
} from './converge.js';

export interface ConvergePgBaseOptions
	extends Omit<
		InternalConvergePgOptions,
		'schema' | 'dbCasing' | 'mode' | 'declaredSequenceNames' | 'fkAutoIndex'
	> {}
export interface ConvergePgOptions extends ConvergePgBaseOptions {
	readonly mode?: 'apply';
}

export interface ConvergePgCheckOptions extends ConvergePgBaseOptions {
	readonly mode: 'check';
}

/**
 * Converges a database to a physical model. The call is refused
 * `unsupported-change` when the live index of a declared name is valid, is not
 * owned by an assert, sits on a table that is managed or being adopted by the
 * call, and differs from its declaration only in a key collation, an operator
 * class of the same name, or operator-class parameters: in check and apply mode
 * for an index with no ledger event at its address, and in apply mode only for
 * a stale record (see the converge guide, "Concurrent reindex").
 *
 * Index records that went stale after `REINDEX … CONCURRENTLY` are reported in
 * `ledgerMaintenance`; the rule is in the converge guide, "Concurrent reindex".
 */
export function convergePg(
	pool: Pool,
	physical: PgPhysicalModel,
	options?: ConvergePgOptions,
): Promise<PgConvergeResult>;
export function convergePg(
	pool: Pool,
	physical: PgPhysicalModel,
	options: ConvergePgCheckOptions,
): Promise<PgConvergeCheckResult>;
export function convergePg(
	pool: Pool,
	physical: PgPhysicalModel,
	options: ConvergePgOptions | ConvergePgCheckOptions = {},
): Promise<PgConvergeResult | PgConvergeCheckResult> {
	try {
		validateIdentifier(physical.schema, 'schema');
	} catch (error) {
		throw new PgConvergeRefusalError(
			'invalid-options',
			[],
			`converge refuses physical schema ${escapeDiagnosticText(String(physical.schema))}: ${escapeDiagnosticText(error instanceof Error ? error.message : String(error))}`,
		);
	}
	// The target schema is the physical model's; an untyped `schema` option that
	// names another one is refused rather than ignored (#1355).
	const optionSchema = (options as { readonly schema?: unknown }).schema;
	if (optionSchema !== undefined && optionSchema !== physical.schema)
		throw new PgConvergeRefusalError(
			'invalid-options',
			[],
			`converge refuses options.schema ${escapeDiagnosticText(String(optionSchema))}: the physical model targets schema ${escapeDiagnosticText(physical.schema)}`,
		);
	return convergePgPhysical(
		pool,
		physical,
		physicalConvergeOptions(physical, options),
	);
}
