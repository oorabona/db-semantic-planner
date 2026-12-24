/**
 * DDL Phase: Extensions
 *
 * Generates CREATE EXTENSION IF NOT EXISTS … WITH SCHEMA … statements.
 * Must run first (before tables and sequences).
 *
 * @module ddl/phases/extensions
 */

import { quoteCatalogIdentifier } from '../index-operations.js';
import { type PhaseContext, sup } from './types.js';
import { quoteExtensionName } from './utils.js';

/**
 * Render the creation of an extension in its schema, written as a delimited
 * identifier. A caller-built input can lack the schema: it is refused.
 */
export function renderCreateExtension(name: string, schema: unknown): string {
	const extension = quoteExtensionName(name);
	let target: string;
	try {
		target = quoteCatalogIdentifier(schema as string);
	} catch {
		throw new Error(
			`Cannot write CREATE EXTENSION ${extension}: it needs the schema that holds the extension, a non-empty name of at most 63 bytes without a NUL character. Declare { name, schema } and compare the database again`,
		);
	}
	return `CREATE EXTENSION IF NOT EXISTS ${extension} WITH SCHEMA ${target};`;
}

/**
 * Generate CREATE EXTENSION statements for all extensions in the schema.
 *
 * @param ctx - Phase context with schema and capabilities
 * @returns Array of DDL statements, or empty if extensions are unsupported / absent
 */
export function generateExtensionsPhase(ctx: PhaseContext): string[] {
	const { schema, caps } = ctx;
	if (!schema.extensions || !sup(caps, caps?.supportsDDLExtensions)) {
		return [];
	}
	return schema.extensions.map((ext) =>
		renderCreateExtension(ext.name, ext.schema),
	);
}
