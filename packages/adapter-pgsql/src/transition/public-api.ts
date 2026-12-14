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
 * Every key of the published option types; a missing or extra entry is a type
 * error, so this list cannot drift from `ConvergePgOptions` and
 * `ConvergePgCheckOptions`.
 */
const PUBLISHED_OPTION_KEYS: {
	readonly [K in keyof ConvergePgOptions | keyof ConvergePgCheckOptions]-?: K;
} = {
	mode: 'mode',
	initialize: 'initialize',
	externalIndexes: 'externalIndexes',
	steps: 'steps',
	existingTableIndexes: 'existingTableIndexes',
};
/** Exported for the test that compares it with the published types. */
export const convergePgOptionKeys: readonly string[] = Object.values(
	PUBLISHED_OPTION_KEYS,
);
const publishedOptionKeys: ReadonlySet<PropertyKey> = new Set(
	convergePgOptionKeys,
);

/**
 * Refuses an option the published types do not declare, such as `schema`,
 * `dbCasing` or a misspelled key, instead of ignoring it (#1355).
 */
function refuseUnpublishedOptionKeys(options: unknown): void {
	if (typeof options !== 'object' || options === null) return;
	const unknown = Reflect.ownKeys(options).filter(
		(key) => !publishedOptionKeys.has(key),
	);
	if (unknown.length > 0)
		throw new PgConvergeRefusalError(
			'invalid-options',
			[],
			`converge refuses unknown option ${unknown.map((key) => escapeDiagnosticText(String(key))).join(', ')}; the published options are ${convergePgOptionKeys.join(', ')}, and the target schema and casing come from the physical model`,
		);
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
	refuseUnpublishedOptionKeys(options);
	return convergePgPhysical(
		pool,
		physical,
		physicalConvergeOptions(physical, options),
	);
}
