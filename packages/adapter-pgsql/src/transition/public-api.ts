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
	allowDropColumns: 'allowDropColumns',
	allowEventTriggers: 'allowEventTriggers',
	requireAdoptionController: 'requireAdoptionController',
	steps: 'steps',
	existingTableIndexes: 'existingTableIndexes',
};
type PublishedOptionKey =
	| keyof ConvergePgOptions
	| keyof ConvergePgCheckOptions;

/** Exported for the test that compares it with the published types. */
export const convergePgOptionKeys: readonly PublishedOptionKey[] =
	Object.values(PUBLISHED_OPTION_KEYS);
const publishedOptionKeys: ReadonlySet<PropertyKey> = new Set(
	convergePgOptionKeys,
);

/** Longest key text, in code points, a refusal quotes. */
const MAX_QUOTED_KEY_LENGTH = 64;

function quotedOptionKey(key: string | symbol): string {
	const codePoints = Array.from(String(key));
	const bounded =
		codePoints.length > MAX_QUOTED_KEY_LENGTH
			? `${codePoints.slice(0, MAX_QUOTED_KEY_LENGTH).join('')}...`
			: codePoints.join('');
	return `"${escapeDiagnosticText(bounded).replaceAll('"', '\\"')}"`;
}

/**
 * Refuses any own key, enumerable or not, string or symbol, outside the
 * published option types, such as `schema`, `dbCasing` or a misspelled key,
 * instead of ignoring it (#1355). The detail names the first such key.
 */
function refuseUnpublishedOptionKeys(options: unknown): void {
	if (
		(typeof options !== 'object' && typeof options !== 'function') ||
		options === null
	)
		return;
	const unknown = Reflect.ownKeys(options).filter(
		(key) => !publishedOptionKeys.has(key),
	);
	const first = unknown[0];
	if (first === undefined) return;
	const more =
		unknown.length > 1 ? ` and ${unknown.length - 1} more unknown` : '';
	throw new PgConvergeRefusalError(
		'invalid-options',
		[],
		`converge refuses unknown option ${quotedOptionKey(first)}${more}; the published options are ${convergePgOptionKeys.join(', ')}, and the target schema and casing come from the physical model`,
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
	options: ConvergePgOptions | ConvergePgCheckOptions,
): Promise<PgConvergeResult | PgConvergeCheckResult>;
// Repeats the check signature last: `Parameters`, `ReturnType` and, under
// `strictBindCallApply`, `call`, `apply` and a `bind` that presets arguments
// read only the final overload, which was the check signature before the
// union overload existed. A `bind` of `this` alone keeps every overload.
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
