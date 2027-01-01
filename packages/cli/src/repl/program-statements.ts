/** What the SQL of a program that writes cannot show before the run. */
export const SEQUENCE_NOTE =
	'The rows of a write, and of a bind kept from before a write, are not known before the run: the SQL shown reads them from an empty list.';

/** The place of a statement in its program, and the name of its bind. */
export function describeStep(
	sequence: readonly { readonly bindName?: string }[],
	index: number,
): string {
	const bindName = sequence[index]?.bindName;
	return `Statement ${index + 1} of ${sequence.length}${bindName === undefined ? '' : `, bind ${bindName}`}`;
}
