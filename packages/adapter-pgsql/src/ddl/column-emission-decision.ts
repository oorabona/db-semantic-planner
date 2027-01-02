import type { ColumnIR } from '@dbsp/types';
import {
	catalogTypeFromDeclaration,
	isPgSerialPseudoType,
	pgBuiltInTypeFamily,
	renderColumnDbType,
	serialTransportType,
} from '../db-type.js';

export type ColumnEmissionDecision =
	| {
			readonly type: 'plain';
			readonly defaultKind?: 'authored';
	  }
	| {
			readonly type: 'smallserial' | 'serial' | 'bigserial';
			readonly defaultKind: 'generated-sequence';
	  };

/** An auto-increment marker cannot create a sequence for this physical type. */
export class AutoIncrementColumnTypeError extends Error {
	constructor(type: string) {
		super(
			`generator planning refuses autoIncrement: ${type} is not a smallint, integer or bigint column type`,
		);
		this.name = 'AutoIncrementColumnTypeError';
	}
}

/** SMALLSERIAL/SERIAL/BIGSERIAL would silently strengthen an explicitly nullable column. */
export class AutoIncrementNullableColumnError extends Error {
	constructor(type: string, column: string) {
		super(
			`generator planning refuses autoIncrement: ${type} emits SMALLSERIAL/SERIAL/BIGSERIAL, which PostgreSQL makes NOT NULL while the column is nullable. Remove nullable: true from the column "${column}", or write its integer type without autoIncrement and without a serial word`,
		);
		this.name = 'AutoIncrementNullableColumnError';
	}
}

export function validatePgSerialDefault(
	column: ColumnIR,
	targetSchema?: string,
): void {
	if (
		column.default !== undefined &&
		column.originalDbType !== undefined &&
		isPgSerialPseudoType(renderColumnDbType(column, targetSchema))
	)
		throw new Error(
			`Column "${column.name}" cannot combine a SERIAL type with an authored default`,
		);
}

/**
 * `SERIAL` is a word of CREATE TABLE, not a type: an integer column that
 * generates its values, which is what `autoIncrement` says. The physical model
 * replaces the word, so that what reads the model sees one way to say it.
 */
export function withoutSerialWord(
	column: ColumnIR,
	targetSchema?: string,
): ColumnIR {
	if (column.originalDbType === undefined) return column;
	const storage = serialTransportType(renderColumnDbType(column, targetSchema));
	if (column.dbTypeInherited && storage !== undefined)
		return { ...column, originalDbType: catalogTypeFromDeclaration(storage) };
	validatePgSerialDefault(column, targetSchema);
	return storage === undefined
		? column
		: {
				...column,
				originalDbType: catalogTypeFromDeclaration(storage),
				autoIncrement: true,
			};
}

/** Refused for the comparison too: it would drop the NOT NULL that SERIAL gives. */
export function refuseNullableSerial(
	column: ColumnIR,
	targetSchema: string,
): void {
	if (!column.nullable || column.default !== undefined) return;
	const generated = withoutSerialWord(column, targetSchema);
	if (generated.autoIncrement)
		throw new AutoIncrementNullableColumnError(
			renderColumnDbType(generated, targetSchema),
			column.name,
		);
}

/**
 * The single source of truth for a column's emitted type/default relationship.
 * The schema DSL rejects autoIncrement with an authored default. ModelIR can
 * also carry an explicit PostgreSQL SERIAL type, which supplies its own default.
 */
export function decideColumnEmission(
	column: ColumnIR,
	targetSchema?: string,
): ColumnEmissionDecision {
	if (column.default !== undefined) {
		validatePgSerialDefault(column, targetSchema);
		return { type: 'plain', defaultKind: 'authored' };
	}
	if (!column.autoIncrement) return { type: 'plain' };

	const databaseType = renderColumnDbType(column, targetSchema);
	const family = pgBuiltInTypeFamily(databaseType);
	if (family !== undefined && column.nullable)
		throw new AutoIncrementNullableColumnError(databaseType, column.name);
	if (family === 'smallint')
		return { type: 'smallserial', defaultKind: 'generated-sequence' };
	if (family === 'integer')
		return { type: 'serial', defaultKind: 'generated-sequence' };
	if (family === 'bigint')
		return { type: 'bigserial', defaultKind: 'generated-sequence' };
	throw new AutoIncrementColumnTypeError(databaseType);
}
