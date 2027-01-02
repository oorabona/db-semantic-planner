/**
 * DDL Phase: Row Level Security (RLS)
 *
 * Generates:
 * 1. ALTER TABLE ... ENABLE ROW LEVEL SECURITY, unless the entry of the table says `enabled: false`
 * 2. CREATE POLICY statements for each policy on the table
 *
 * @module ddl/phases/rls
 */

import { rowSecurityOf } from '../../row-security.js';
import { generateCreatePolicy } from '../ddl-generator.js';
import type { PhaseContext } from './types.js';
import { qualifyTableIdent as qualifyTable } from './utils.js';

/**
 * Generate ENABLE ROW LEVEL SECURITY and CREATE POLICY statements.
 *
 * @param ctx - Phase context
 * @returns Array of DDL statements
 */
export function generateRlsPhase(ctx: PhaseContext): string[] {
	const { tables, schemaName } = ctx;
	const statements: string[] = [];
	for (const table of tables) {
		const entry = rowSecurityOf(table);
		if (entry === undefined) continue;
		if (entry.enabled !== false) {
			const qualifiedTable = qualifyTable(table.name, schemaName);
			statements.push(
				`ALTER TABLE ${qualifiedTable} ENABLE ROW LEVEL SECURITY;`,
			);
		}
		for (const policy of entry.policies) {
			statements.push(generateCreatePolicy(table.name, policy, schemaName));
		}
	}
	return statements;
}
