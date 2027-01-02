/**
 * DDL Phase: Sequences
 *
 * Generates CREATE SEQUENCE statements.
 * Must run before CREATE TABLE (tables may reference sequences).
 *
 * @module ddl/phases/sequences
 */

import { buildSequenceClause } from '../migration-sql.js';
import type { PhaseContext } from './types.js';
import { quoteIdent as quoteId } from './utils.js';

/**
 * Generate CREATE SEQUENCE statements for all sequences in the schema.
 *
 * @param ctx - Phase context with schema, schemaName, and capabilities
 * @returns Array of DDL statements, or empty if the model has no sequence
 */
export function generateSequencesPhase(ctx: PhaseContext): string[] {
	const { schema, schemaName } = ctx;
	if (!schema.sequences) {
		return [];
	}
	const statements: string[] = [];
	for (const [, seq] of schema.sequences) {
		const seqName = schemaName
			? `${quoteId(schemaName, 'schema')}.${quoteId(seq.name, 'table')}`
			: quoteId(seq.name, 'table');
		statements.push(buildSequenceClause('CREATE SEQUENCE', seqName, seq));
	}
	return statements;
}
