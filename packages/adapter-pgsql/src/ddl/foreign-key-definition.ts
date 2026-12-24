import { readForeignKeyName } from '@dbsp/core/internal';
import type { ForeignKeyIR } from '@dbsp/types';
import { escapeDiagnosticText } from '../validate.js';
import { normalizeOptionalBoolean } from './generated-source-normalizers.js';
import { mapOnDeleteAction } from './type-mapping.js';

/** When PostgreSQL checks the key, written out as `ALTER CONSTRAINT` takes it. */
export function foreignKeyTiming(
	fk: ForeignKeyIR,
):
	| 'NOT DEFERRABLE'
	| 'DEFERRABLE INITIALLY IMMEDIATE'
	| 'DEFERRABLE INITIALLY DEFERRED' {
	if (normalizeOptionalBoolean(fk.deferred, 'foreign key deferred') === true)
		return 'DEFERRABLE INITIALLY DEFERRED';
	return normalizeOptionalBoolean(fk.deferrable, 'foreign key deferrable') ===
		true
		? 'DEFERRABLE INITIALLY IMMEDIATE'
		: 'NOT DEFERRABLE';
}

/** Everything of a key's definition after the columns it references. */
export function foreignKeyClausesSQL(
	tableName: string,
	fk: ForeignKeyIR,
	quoteColumn: (column: string) => string,
): string {
	if (fk.period === true)
		throw new Error(
			`Cannot render foreign key ${escapeDiagnosticText(foreignKeyLabel(fk))} on ${escapeDiagnosticText(tableName)}: it uses PERIOD, which dbsp cannot render`,
		);
	const list = fk.onDeleteColumns?.map(quoteColumn).join(', ');
	const timing = foreignKeyTiming(fk);
	return [
		fk.match === 'FULL' ? ' MATCH FULL' : '',
		fk.onDelete ? ` ON DELETE ${mapOnDeleteAction(fk.onDelete)}` : '',
		list === undefined ? '' : ` (${list})`,
		fk.onUpdate ? ` ON UPDATE ${mapOnDeleteAction(fk.onUpdate)}` : '',
		timing === 'NOT DEFERRABLE'
			? ''
			: timing === 'DEFERRABLE INITIALLY IMMEDIATE'
				? ' DEFERRABLE'
				: ` ${timing}`,
		// PostgreSQL never validates a key it does not enforce.
		normalizeOptionalBoolean(fk.notEnforced, 'foreign key notEnforced') === true
			? ' NOT ENFORCED'
			: normalizeOptionalBoolean(fk.notValid, 'foreign key notValid') === true
				? ' NOT VALID'
				: '',
	].join('');
}

/** The name of a key, else its columns. */
export function foreignKeyLabel(fk: ForeignKeyIR): string {
	return (
		readForeignKeyName(fk)?.name ?? fk.name ?? `(${fk.columns.join(', ')})`
	);
}

/** What `to` changes of `from`, two keys with the same columns and reference. */
export interface ForeignKeyDifference {
	/** Each attribute that differs, with both values. */
	readonly details: readonly string[];
	/** Whether PostgreSQL has no `ALTER CONSTRAINT` for the difference. */
	readonly replaces: boolean;
	/** Whether the `ON DELETE` action or the columns it changes differ. */
	readonly deletion: boolean;
	readonly timing: boolean;
	/** Whether `to` stops enforcing the key. */
	readonly stopsEnforcing: boolean;
	/** Whether `to` enforces a key that is not. */
	readonly startsEnforcing: boolean;
	/** Whether `to` is validated and `from` is not, both enforced. */
	readonly validates: boolean;
	/** Whether the key made from `to` accepts rows that `from` refuses. */
	readonly loosens: boolean;
}

export function foreignKeyDifference(
	from: ForeignKeyIR,
	to: ForeignKeyIR,
): ForeignKeyDifference {
	const details: string[] = [];
	const differs = (before: string, after: string): boolean => {
		if (before !== after) details.push(`${before} → ${after}`);
		return before !== after;
	};
	const deleteDiffers =
		mapOnDeleteAction(from.onDelete) !== mapOnDeleteAction(to.onDelete) ||
		listedColumns(from) !== listedColumns(to);
	if (deleteDiffers)
		details.push(`${deleteActionText(from)} → ${deleteActionText(to)}`);
	const updateDiffers = differs(
		`ON UPDATE ${mapOnDeleteAction(from.onUpdate)}`,
		`ON UPDATE ${mapOnDeleteAction(to.onUpdate)}`,
	);
	const matchDiffers = differs(
		`MATCH ${from.match ?? 'SIMPLE'}`,
		`MATCH ${to.match ?? 'SIMPLE'}`,
	);
	const periodDiffers = (from.period === true) !== (to.period === true);
	if (periodDiffers)
		details.push(from.period ? 'PERIOD → no PERIOD' : 'no PERIOD → PERIOD');
	const timing = differs(foreignKeyTiming(from), foreignKeyTiming(to));
	const stopsEnforcing = from.notEnforced !== true && to.notEnforced === true;
	if (stopsEnforcing) details.push('ENFORCED → NOT ENFORCED');
	const startsEnforcing = from.notEnforced === true && to.notEnforced !== true;
	if (startsEnforcing) details.push('NOT ENFORCED → ENFORCED');
	const bothEnforced = from.notEnforced !== true && to.notEnforced !== true;
	const validates =
		bothEnforced && from.notValid === true && to.notValid !== true;
	const replaces =
		deleteDiffers || updateDiffers || matchDiffers || periodDiffers;
	const invalidates =
		replaces && bothEnforced && from.notValid !== true && to.notValid === true;
	if ((replaces || from.period === true) && validates)
		details.push('NOT VALID → VALID');
	if (invalidates) details.push('VALID → NOT VALID');
	return {
		details,
		replaces,
		deletion: deleteDiffers,
		timing,
		stopsEnforcing,
		startsEnforcing,
		validates,
		loosens:
			(from.match === 'FULL' && to.match !== 'FULL') ||
			stopsEnforcing ||
			invalidates,
	};
}

/** The columns a delete action is limited to, in one order; absent when it changes them all. */
function listedColumns(fk: ForeignKeyIR): string | undefined {
	const listed = new Set(fk.onDeleteColumns);
	return fk.onDeleteColumns === undefined ||
		fk.columns.every((column) => listed.has(column))
		? undefined
		: JSON.stringify([...listed].sort());
}

function deleteActionText(fk: ForeignKeyIR): string {
	const list = fk.onDeleteColumns;
	return `ON DELETE ${mapOnDeleteAction(fk.onDelete)}${list === undefined ? '' : ` (${list.join(', ')})`}`;
}
