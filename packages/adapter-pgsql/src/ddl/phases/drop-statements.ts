/**
 * DDL Phase: Drop Statements
 *
 * Generates one DROP TABLE IF EXISTS for all the tables of the schema.
 * Only emitted when includeDropStatements=true.
 *
 * @module ddl/phases/drop-statements
 */

import { generateDropTables } from '../ddl-generator.js';
import type { PhaseContext } from './types.js';

/**
 * Generate the DROP TABLE statement for all tables.
 *
 * @param ctx - Phase context
 * @returns Array of DDL statements (empty if includeDropStatements is false)
 */
export function generateDropStatementsPhase(ctx: PhaseContext): string[] {
	const { tables, schemaName, includeDropStatements } = ctx;
	if (!includeDropStatements || tables.length === 0) {
		return [];
	}
	return [
		generateDropTables(tables.map(({ name }) => name).reverse(), schemaName),
		'', // Empty line separator
	];
}
