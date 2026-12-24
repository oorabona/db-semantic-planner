/**
 * A boolean that dbsp reads from the database for a decision of its own.
 *
 * The driver parses it, and a caller can replace that parser. Another value
 * is refused: taking it for false would answer the question wrongly.
 */
export function requireServerBoolean(value: unknown, subject: string): boolean {
	if (typeof value === 'boolean') return value;
	throw new Error(
		`${subject}: the database returned a boolean and the driver gave a value of type ${value === null ? 'null' : typeof value}, so its boolean parser was replaced. Give dbsp a connection that keeps the driver's standard boolean parser.`,
	);
}
