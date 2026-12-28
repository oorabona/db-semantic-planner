/**
 * DDL Phase: Enum Types
 *
 * Generates CREATE TYPE ... AS ENUM statements.
 * Must run before CREATE TABLE (enum types are referenced by column definitions).
 *
 * @module ddl/phases/enum-types
 */

import { assertDeclaredEnumMapIdentity } from '@dbsp/core/internal';
import type { EnumIR } from '@dbsp/types';
import { sqlStringLiteral } from '../../sql-string-literal.js';
import { type PhaseContext, sup } from './types.js';
import { qualifyEnumType, validateEnumLabel } from './utils.js';

/**
 * Generate CREATE TYPE ... AS ENUM statements for all enum types in the schema.
 *
 * @param ctx - Phase context with schema, schemaName, and capabilities
 * @returns Array of DDL statements, or empty if enum types are unsupported / absent
 */
export function generateEnumTypesPhase(ctx: PhaseContext): string[] {
	const { schema, schemaName, caps } = ctx;
	if (!sup(caps, caps?.supportsDDLEnumTypes)) {
		return [];
	}
	if (!schema.enums) {
		return [];
	}
	assertDeclaredEnumMapIdentity(schema.enums);
	const statements: string[] = [];
	for (const [, enumDef] of schema.enums) {
		statements.push(createEnumSQL(enumDef, schemaName));
	}
	return statements;
}

export function createEnumSQL(enumDef: EnumIR, schemaName?: string): string {
	const enumName = qualifyEnumType(enumDef, schemaName);
	// Validate each enum value against NUL/control-char injection before emission
	const values = enumDef.values
		.map((v) => {
			validateEnumLabel(v, 'enum value');
			return sqlStringLiteral(v);
		})
		.join(', ');
	return `CREATE TYPE ${enumName} AS ENUM (${values});`;
}
