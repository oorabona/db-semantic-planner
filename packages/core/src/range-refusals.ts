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

export function invisibleQualifierMessage(
	subject: string,
	qualifier: string,
	aliases: readonly string[],
): string {
	const ranges =
		aliases.length === 0
			? 'The query reads no range.'
			: `The query reads ${quotedNames(aliases)}.`;
	return `${subject} '${qualifier}' is not visible in this query. ${ranges}`;
}

/** Several includes join the relation: its bare name does not say which. */
export function severalBranchesMessage(
	subject: string,
	relation: string,
	paths: readonly string[],
): string {
	return `${subject} '${relation}' is joined by several includes. Write the path of one: ${quotedNames(paths)}.`;
}

/** Added to the refusal of a column that the root of the query lacks. */
export function elsewhereMessage(names: readonly string[]): string {
	return ` The query reads it as ${quotedNames(names)}.`;
}
