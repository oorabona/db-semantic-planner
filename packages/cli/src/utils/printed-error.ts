import {
	escapeDiagnosticText,
	PgSchemaBindingError,
} from '@dbsp/adapter-pgsql';

/**
 * The message of an error for a terminal. The list of a schema that still uses
 * its source has a line per item, and its names are escaped already.
 */
export function printedError(error: unknown): string {
	if (error instanceof PgSchemaBindingError) return error.message;
	return escapeDiagnosticText(
		error instanceof Error ? error.message : String(error),
	);
}
