/**
 * Write a string as a SQL constant.
 *
 * An ordinary quoted constant reads its backslashes as escapes when
 * `standard_conforming_strings` is off, so one holding a backslash is written
 * as `E'…'`, which reads the same under both settings.
 */
export function sqlStringLiteral(value: string): string {
	const quoted = value.replaceAll("'", "''");
	return value.includes('\\')
		? `E'${quoted.replaceAll('\\', '\\\\')}'`
		: `'${quoted}'`;
}
