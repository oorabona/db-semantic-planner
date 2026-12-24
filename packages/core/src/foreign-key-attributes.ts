import type { ForeignKeyIR } from './model-ir.js';

const FLAGS = [
	'deferrable',
	'deferred',
	'notEnforced',
	'notValid',
	'period',
] as const;

/** What a foreign key states besides its columns, its reference, its actions and its name. */
export type ForeignKeyAttributes = Pick<
	ForeignKeyIR,
	'match' | 'onDeleteColumns' | (typeof FLAGS)[number]
>;

/** Why one attribute cannot be read, whatever the key it belongs to. */
export function foreignKeyAttributeTypeProblem(
	attributes: ForeignKeyAttributes,
): string | undefined {
	for (const flag of FLAGS)
		if (attributes[flag] !== undefined && typeof attributes[flag] !== 'boolean')
			return `Foreign key '${flag}' must be a boolean.`;
	if (attributes.match !== undefined && attributes.match !== 'FULL')
		return "Foreign key 'match' must be 'FULL'; leave it out for MATCH SIMPLE.";
	const list: unknown = attributes.onDeleteColumns;
	if (
		list !== undefined &&
		!(
			Array.isArray(list) &&
			[...list].every((column) => typeof column === 'string')
		)
	)
		return "Foreign key 'onDeleteColumns' must be a list of column names.";
	return undefined;
}

/** Why PostgreSQL has no foreign key with these attributes together. */
export function foreignKeyAttributeProblem(
	fk: ForeignKeyIR,
): string | undefined {
	const typeProblem = foreignKeyAttributeTypeProblem(fk);
	if (typeProblem !== undefined) return typeProblem;
	if (fk.deferred === true && fk.deferrable === false)
		return "'deferred: true' needs a deferrable key; remove 'deferrable: false'.";
	if (fk.notEnforced === true && fk.notValid === true)
		return "'notEnforced' and 'notValid' cannot both be true; keep 'notEnforced' alone, because PostgreSQL never validates such a key.";
	const list = fk.onDeleteColumns;
	if (list === undefined) return undefined;
	if (list.length === 0)
		return "'onDeleteColumns' is empty; name the columns to change, or leave it out to change every column of the key.";
	const repeated = list.find((column, index) => list.indexOf(column) !== index);
	if (repeated !== undefined)
		return `'onDeleteColumns' repeats ${JSON.stringify(repeated)}; name it once.`;
	const outside = list.find((column) => !fk.columns.includes(column));
	if (outside !== undefined)
		return `'onDeleteColumns' names ${JSON.stringify(outside)}, which is not a column of the key; use only its columns.`;
	if (fk.onDelete !== 'SET NULL' && fk.onDelete !== 'SET DEFAULT')
		return "'onDeleteColumns' needs onDelete: 'SET NULL' or onDelete: 'SET DEFAULT'.";
	return undefined;
}

/** The problem of a key, with the table and the columns it is on. */
export function describeForeignKeyProblem(
	table: string,
	fk: ForeignKeyIR,
	problem: string,
): string {
	return `Foreign key (${fk.columns.join(', ')}) on table ${JSON.stringify(table)}: ${problem}`;
}

/** The declarable attributes that differ from their default, in the form `ref()` and `ForeignKeyIR` share. */
export function statedForeignKeyAttributes(
	attributes: ForeignKeyAttributes,
): Omit<ForeignKeyAttributes, 'period'> {
	return {
		...(attributes.match === undefined ? {} : { match: attributes.match }),
		...(attributes.onDeleteColumns === undefined
			? {}
			: { onDeleteColumns: [...attributes.onDeleteColumns] }),
		...(attributes.deferrable ? { deferrable: true } : {}),
		...(attributes.deferred ? { deferred: true } : {}),
		...(attributes.notEnforced ? { notEnforced: true } : {}),
		...(attributes.notValid ? { notValid: true } : {}),
	};
}
