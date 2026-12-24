/**
 * The refusals of a reference that names no range of a query, or several. Core
 * resolves the references of a condition and the adapter those of the other
 * positions: both take their words from here. A refusal gives the names to
 * write; the call that takes them depends on the position (see the joins guide).
 */

/** `'a', 'b'`, in one order whatever the order of the joins. */
function quotedNames(names: readonly string[]): string {
	return [...names]
		.sort()
		.map((name) => `'${name}'`)
		.join(', ');
}

/** `subject` is `Qualifier`, or the position and the word: `WHERE qualifier`. */
export function ambiguousQualifierMessage(
	subject: string,
	qualifier: string,
	aliases: readonly string[],
	where = '',
): string {
	return `${subject} '${qualifier}' is ambiguous between ${quotedNames(aliases)}${where}.`;
}

/** With `aliases`, the message lists the ranges of the query. */
export function invisibleQualifierMessage(
	subject: string,
	qualifier: string,
	aliases?: readonly string[],
): string {
	const refusal = `${subject} '${qualifier}' is not visible in this query.`;
	if (aliases === undefined) return refusal;
	return aliases.length === 0
		? `${refusal} The query reads no range.`
		: `${refusal} The query reads ${quotedNames(aliases)}.`;
}

/** Several includes join the relation: its bare name does not say which. */
export function severalBranchesMessage(
	subject: string,
	relation: string,
	paths: readonly string[],
	/** The aliases of those joins, for a position that reads them. */
	aliases: readonly string[] = [],
): string {
	const joined =
		aliases.length === 0 ? '' : ` Their aliases are ${quotedNames(aliases)}.`;
	return `${subject} '${relation}' is joined by several includes. Write the path of one: ${quotedNames(paths)}.${joined}`;
}

/** Added in a CASE test, where the path as a string has another meaning. */
export const PATH_IN_CASE_TEST =
	' Written as a string there, a path asks whether such a row exists.';

/** A typed path whose relation no include and no join follows. */
export function unjoinedPathMessage(
	position: string,
	/** With its column: `department.name`. */
	path: string,
	table: string,
	relation: string,
	/** The root of the query has the name of the relation. */
	namesRoot: boolean,
): string {
	const root = namesRoot
		? ` To read the root of the query, write '${path}' as a string.`
		: '';
	return `${position} path '${path}' starts at table '${table}', from which this query joins no '${relation}'. Include '${relation}' to read it.${root}`;
}

/** Added to the refusal of a column that the root of the query lacks. */
export function elsewhereMessage(names: readonly string[]): string {
	return ` The query reads it as ${quotedNames(names)}.`;
}
