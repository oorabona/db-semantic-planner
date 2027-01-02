/**
 * DDL Phase: Comments
 *
 * Generates COMMENT ON TABLE and COMMENT ON COLUMN statements.
 *
 * @module ddl/phases/comments
 */

import { sqlStringLiteral } from '../../sql-string-literal.js';
import { assertString } from '../../validate.js';
import type { PhaseContext } from './types.js';
import {
	qualifyTableIdent as qualifyTable,
	quoteIdent as quoteId,
} from './utils.js';

/**
 * Generate COMMENT ON TABLE and COMMENT ON COLUMN statements.
 *
 * @param ctx - Phase context
 * @returns Array of DDL statements (empty if the model has no comment)
 */
export function generateCommentsPhase(ctx: PhaseContext): string[] {
	const { tables, schemaName } = ctx;
	const statements: string[] = [];
	for (const table of tables) {
		const tableComment = table.comment;
		if (tableComment) {
			assertString(tableComment, 'table comment');
			const qualifiedTable = qualifyTable(table.name, schemaName);
			statements.push(
				`COMMENT ON TABLE ${qualifiedTable} IS ${sqlStringLiteral(tableComment)};`,
			);
		}
		for (const col of table.columns) {
			const columnComment = col.comment;
			if (columnComment) {
				assertString(columnComment, 'column comment');
				const qualifiedTable = qualifyTable(table.name, schemaName);
				statements.push(
					`COMMENT ON COLUMN ${qualifiedTable}.${quoteId(col.name)} IS ${sqlStringLiteral(columnComment)};`,
				);
			}
		}
	}
	return statements;
}
