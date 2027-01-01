import { canonicalJsonDigest } from '@dbsp/core/internal';
import type {
	LedgerPayload,
	ManagedStepCreationDigest,
	NormalizedManagedStep,
} from '@dbsp/types';

/**
 * The format of {@link pgCreationDigest}, by kind of object: a CHECK has its
 * own, every other creation has the other one. Change it in the same commit as
 * any change to the statements or the declaration produced for one intent, and
 * for the kinds of that change only: the others then stay comparable. Two
 * digests are compared only when the stored step and the ledger record carry
 * the same format: a step and a record of different formats are decided by
 * their catalogue checks alone, and named as unverified when those let the
 * step skip.
 */
export const PG_CREATION_DIGEST_FORMAT = 1;
export const PG_CHECK_CREATION_DIGEST_FORMAT = 2;

function creationDigestFormat(step: NormalizedManagedStep): number {
	const expected = step.expectedDeclaration?.value as
		| { declaration?: { kind?: unknown } }
		| null
		| undefined;
	return expected?.declaration?.kind === 'check'
		? PG_CHECK_CREATION_DIGEST_FORMAT
		: PG_CREATION_DIGEST_FORMAT;
}

/**
 * A standalone automatic foreign key index step: it records no creation digest,
 * and its replay is decided by its catalogue check alone.
 */
export function isStandaloneAutomaticForeignKeyIndex(
	step: NormalizedManagedStep,
): boolean {
	return (
		step.address?.kind === 'index' &&
		(
			step.expectedDeclaration?.value as
				| { declaration?: { automaticForeignKeyIndex?: unknown } }
				| undefined
		)?.declaration?.automaticForeignKeyIndex === true
	);
}

/**
 * The digest of a creation step's intent: its address without the database,
 * its statements in order, and its expected declaration. Undefined for a step
 * that creates nothing at a vacant address, and for a standalone automatic
 * foreign key index, whose replay its catalogue check decides.
 */
export function pgCreationDigest(
	step: NormalizedManagedStep,
): ManagedStepCreationDigest | undefined {
	const address = step.address;
	if (
		!step.requiresVacancy ||
		address === undefined ||
		isStandaloneAutomaticForeignKeyIndex(step)
	)
		return undefined;
	const format = creationDigestFormat(step);
	return {
		format,
		digest: canonicalJsonDigest({
			format,
			kind: address.kind,
			schema: address.schema ?? null,
			parent:
				address.parent === undefined
					? null
					: { kind: address.parent.kind, name: address.parent.name },
			name: address.name,
			statements: step.statementBundle.statements.map(
				(statement) => statement.sql,
			),
			declaration: step.expectedDeclaration?.value ?? null,
		}),
	};
}

/** Adds the creation digest to each creation step of a generated plan. */
export function withPgCreationDigests(
	steps: readonly NormalizedManagedStep[],
): NormalizedManagedStep[] {
	return steps.map((step) => {
		const creationDigest = pgCreationDigest(step);
		return creationDigest === undefined ? step : { ...step, creationDigest };
	});
}

/**
 * The creation digest a ledger payload records, when the payload is exactly
 * the one a creation claim writes: `{ creationDigestFormat, creationDigest }`,
 * with the values a stored step may hold (a positive integer format and 64
 * lowercase hex characters).
 */
export function recordedPgCreationDigest(
	payload: LedgerPayload | undefined,
): ManagedStepCreationDigest | undefined {
	const value = payload?.value;
	if (!value || typeof value !== 'object' || Array.isArray(value))
		return undefined;
	const record = value as Record<string, unknown>;
	if (
		Object.keys(record).length !== 2 ||
		!Number.isSafeInteger(record.creationDigestFormat) ||
		(record.creationDigestFormat as number) < 1 ||
		typeof record.creationDigest !== 'string' ||
		!/^[0-9a-f]{64}$/.test(record.creationDigest)
	)
		return undefined;
	return {
		format: record.creationDigestFormat as number,
		digest: record.creationDigest,
	};
}

/** The ledger payload of a creation claim: the digest of its intent, nothing else. */
export function pgCreationRecord(
	creationDigest: ManagedStepCreationDigest,
): LedgerPayload {
	const value = {
		creationDigestFormat: creationDigest.format,
		creationDigest: creationDigest.digest,
	};
	return { value, digest: canonicalJsonDigest(value) };
}
