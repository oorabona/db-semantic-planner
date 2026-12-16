import type { Pool } from 'pg';
import {
	type PgPhysicalModel,
	resolvePgMigrationSnapshot,
} from '../physical-model/index.js';
import { escapeDiagnosticText, validateIdentifier } from '../validate.js';
import {
	convergePgPhysical,
	type MigratePgInternalBaseOptions,
	type MigratePgInternalCheckOptions,
	type MigratePgInternalOptions,
	type PgMigrateCheckResult,
	PgMigrateRefusalError,
	type PgMigrateResult,
	physicalConvergeOptions,
} from './converge.js';

export interface PgMigrateProgram
	extends Pick<
		MigratePgInternalBaseOptions,
		| 'externalIndexes'
		| 'existingTableIndexes'
		| 'requireAdoptionController'
		| 'steps'
	> {
	readonly physical: PgPhysicalModel;
}

export interface MigratePgOptions
	extends Pick<
		MigratePgInternalBaseOptions,
		'initialize' | 'allowDropColumns' | 'allowEventTriggers'
	> {
	readonly mode?: 'apply' | 'check';
}

const PROGRAM_KEYS = {
	physical: 'physical',
	externalIndexes: 'externalIndexes',
	existingTableIndexes: 'existingTableIndexes',
	requireAdoptionController: 'requireAdoptionController',
	steps: 'steps',
} as const satisfies { [K in keyof PgMigrateProgram]-?: K };

const OPTION_KEYS = {
	mode: 'mode',
	initialize: 'initialize',
	allowDropColumns: 'allowDropColumns',
	allowEventTriggers: 'allowEventTriggers',
} as const satisfies { [K in keyof MigratePgOptions]-?: K };

/** Exported for tests of the two published argument shapes. */
export const migratePgProgramKeys = Object.values(PROGRAM_KEYS);
export const migratePgOptionKeys = Object.values(OPTION_KEYS);

/** Longest key text, in code points, a refusal quotes. */
const MAX_QUOTED_KEY_LENGTH = 64;

function quotedKey(key: string | symbol): string {
	const codePoints = Array.from(String(key));
	const bounded =
		codePoints.length > MAX_QUOTED_KEY_LENGTH
			? `${codePoints.slice(0, MAX_QUOTED_KEY_LENGTH).join('')}...`
			: codePoints.join('');
	return `"${escapeDiagnosticText(bounded).replaceAll('"', '\\"')}"`;
}

function invalidInput(detail: string): PgMigrateRefusalError {
	return new PgMigrateRefusalError('invalid-options', [], detail);
}

function validatePublishedKeys(
	input: unknown,
	argument: 'program' | 'options',
	keys: readonly string[],
): void {
	if (input === null || typeof input !== 'object' || Array.isArray(input))
		throw invalidInput(`migration ${argument} must be an object`);
	const unknown = Reflect.ownKeys(input).filter(
		(key) => typeof key !== 'string' || !keys.includes(key),
	);
	const first = unknown[0];
	if (first === undefined) return;
	const more =
		unknown.length > 1 ? ` and ${unknown.length - 1} more unknown` : '';
	throw invalidInput(
		`migration refuses unknown ${argument} key ${quotedKey(first)}${more}; the published keys are ${keys.join(', ')}`,
	);
}

function admitPhysicalModel(physical: PgPhysicalModel): PgPhysicalModel {
	if (
		physical === null ||
		typeof physical !== 'object' ||
		Array.isArray(physical)
	)
		throw invalidInput('migration program.physical must be a physical model');
	const schema = physical.schema;
	try {
		validateIdentifier(schema, 'schema');
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const display =
			typeof schema === 'string' ? ` ${escapeDiagnosticText(schema)}` : '';
		throw invalidInput(
			`migration refuses physical schema${display}: ${escapeDiagnosticText(detail)}`,
		);
	}
	const snapshot = resolvePgMigrationSnapshot(physical, schema);
	if (!snapshot)
		throw invalidInput(
			'migration program.physical must preserve the snapshot from createPgPhysicalModel in this adapter instance',
		);
	return snapshot;
}

/**
 * Migrate the target of an admitted physical model. Index records made stale
 * by `REINDEX … CONCURRENTLY` are reported in `ledgerMaintenance`. See the
 * migration guide, "Concurrent reindex", for the index admission rules.
 */
export function migratePg(
	pool: Pool,
	program: PgMigrateProgram,
	options?: MigratePgOptions & { readonly mode: 'apply' },
): Promise<PgMigrateResult>;
export function migratePg(
	pool: Pool,
	program: PgMigrateProgram,
	options: MigratePgOptions & { readonly mode: 'check' },
): Promise<PgMigrateCheckResult>;
export function migratePg(
	pool: Pool,
	program: PgMigrateProgram,
	options: MigratePgOptions,
): Promise<PgMigrateResult | PgMigrateCheckResult>;
// The final overload retains precise check results for bind, call and apply.
export function migratePg(
	pool: Pool,
	program: PgMigrateProgram,
	options: MigratePgOptions & { readonly mode: 'check' },
): Promise<PgMigrateCheckResult>;
export async function migratePg(
	pool: Pool,
	program: PgMigrateProgram,
	options: MigratePgOptions = {},
): Promise<PgMigrateResult | PgMigrateCheckResult> {
	validatePublishedKeys(program, 'program', migratePgProgramKeys);
	const physical = admitPhysicalModel(program.physical);
	validatePublishedKeys(options, 'options', migratePgOptionKeys);
	const {
		externalIndexes,
		existingTableIndexes,
		requireAdoptionController,
		steps,
	} = program;
	const { mode, initialize, allowDropColumns, allowEventTriggers } = options;
	const admitted: MigratePgInternalBaseOptions = {
		...(externalIndexes === undefined ? {} : { externalIndexes }),
		...(existingTableIndexes === undefined ? {} : { existingTableIndexes }),
		...(requireAdoptionController === undefined
			? {}
			: { requireAdoptionController }),
		...(steps === undefined ? {} : { steps }),
		...(initialize === undefined ? {} : { initialize }),
		...(allowDropColumns === undefined ? {} : { allowDropColumns }),
		...(allowEventTriggers === undefined ? {} : { allowEventTriggers }),
	};
	const internalOptions:
		| MigratePgInternalOptions
		| MigratePgInternalCheckOptions =
		mode === 'check'
			? { ...admitted, mode }
			: {
					...admitted,
					...(mode === undefined ? {} : { mode }),
				};
	return convergePgPhysical(
		pool,
		physical,
		physicalConvergeOptions(physical, internalOptions),
	);
}
