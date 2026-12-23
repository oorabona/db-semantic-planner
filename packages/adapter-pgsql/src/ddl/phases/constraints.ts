/**
 * DDL Phase: Constraints
 *
 * Generates ALTER TABLE ADD CONSTRAINT statements for:
 * 1. Multi-column UNIQUE constraints of an introspected snapshot
 * 2. Foreign keys (always included — no capability flag, FKs are core SQL)
 * 3. Check constraints (guarded by supportsDDLCheckConstraints)
 *
 * Runs after CREATE TABLE to handle circular FK dependencies.
 *
 * @module ddl/phases/constraints
 */

import {
	assertNoCheckConstraintNameCollisions,
	getCheckConstraintDatabaseName,
} from '../../check-constraint-name.js';
import { renderCheckConstraintClause } from '../../check-expression.js';
import { isEngineCanonicalCheck } from '../../expression-provenance.js';
import { validateCheckExpression } from '../../validate.js';
import { generateAlterTableAddFK } from '../ddl-generator.js';
import { quoteCatalogIdentifier } from '../index-operations.js';
import { escapeCanonicalSqlLiterals } from '../rendered-sql.js';
import { type PhaseContext, sup } from './types.js';
import {
	qualifyTableIdent as qualifyTable,
	quoteIdent as quoteId,
} from './utils.js';

/**
 * Generate ALTER TABLE ADD CONSTRAINT statements for UNIQUE, foreign key and check constraints.
 *
 * @param ctx - Phase context
 * @returns Array of DDL statements
 */
export function generateConstraintsPhase(ctx: PhaseContext): string[] {
	const { tables, schemaName, caps } = ctx;
	const statements: string[] = [];

	// A foreign key can reference one of these keys, so they come first.
	for (const constraint of ctx.uniqueConstraints ?? []) {
		const columns = (names: readonly string[]) =>
			names.map((name) => quoteId(name)).join(', ');
		statements.push(
			`ALTER TABLE ${qualifyTable(constraint.table, schemaName)} ADD CONSTRAINT ${quoteCatalogIdentifier(constraint.name)} UNIQUE${constraint.nullsNotDistinct ? ' NULLS NOT DISTINCT' : ''} (${columns(constraint.columns)})${constraint.include.length > 0 ? ` INCLUDE (${columns(constraint.include)})` : ''}${constraint.deferrable ? ' DEFERRABLE' : ''}${constraint.initiallyDeferred ? ' INITIALLY DEFERRED' : ''};`,
		);
	}

	// FK constraints (two-pass approach: tables first, then FKs to handle circularity)
	for (const table of tables) {
		for (const fk of table.foreignKeys) {
			statements.push(generateAlterTableAddFK(table.name, fk, schemaName));
		}
	}

	// Check constraints
	if (sup(caps, caps?.supportsDDLCheckConstraints)) {
		for (const table of tables) {
			assertNoCheckConstraintNameCollisions(table);
			for (const check of table.checkConstraints ?? []) {
				const qualifiedTable = qualifyTable(table.name, schemaName);
				const constraintName = quoteId(getCheckConstraintDatabaseName(check));
				const canonicalCheck = isEngineCanonicalCheck(check);
				const expression = renderCheckConstraintClause(check);
				if (!canonicalCheck) {
					validateCheckExpression(expression, 'check constraint expression');
				}
				statements.push(
					`ALTER TABLE ${qualifiedTable} ADD CONSTRAINT ${constraintName} ${canonicalCheck ? escapeCanonicalSqlLiterals(expression) : expression};`,
				);
			}
		}
	}

	return statements;
}
