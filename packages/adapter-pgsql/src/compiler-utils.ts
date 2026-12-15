/**
 * Shared compiler utilities for unnest-based batch operations.
 *
 * Used by batch INSERT, batch UPDATE, batch UPSERT, and the CTE unnest builder.
 */

import { InvalidOperationError } from '@dbsp/core';
import type { Node } from '@pgsql/types';
import { validateDbType } from './db-type.js';
import { parseExpression } from './raw-expression-parser.js';

export class MissingParameterTypeError extends Error {
	override readonly name = 'MissingParameterTypeError';

	constructor(
		readonly operation: string,
		readonly column: string,
	) {
		super(`${operation}: declare a PostgreSQL type for column '${column}'.`);
	}
}

/** Read the declared type once and normalize it before validation or SQL use. */
export function requireParameterType(
	operation: string,
	column: string,
	declaration: string | undefined,
): string {
	const type = declaration?.trim();
	if (!type) throw new MissingParameterTypeError(operation, column);
	return type;
}

/** Resolve an array cast exclusively from the addressed column declaration. */
export function inferPgArrayType(
	columnName: string,
	columnTypes?: Record<
		string,
		| string
		| {
				readonly databaseType: string;
				readonly physicalName?: string;
				readonly logicalTable?: string;
				readonly logicalColumn?: string;
				readonly arrayBase?: string;
		  }
	>,
	operation = 'batch mutation',
): string {
	const metadata =
		columnTypes && Object.hasOwn(columnTypes, columnName)
			? columnTypes[columnName]
			: undefined;
	if (
		typeof metadata === 'object' &&
		metadata.physicalName !== undefined &&
		metadata.physicalName !== columnName
	) {
		throw new Error(
			`Mutation column metadata for '${metadata.logicalTable}.${metadata.logicalColumn}' does not match physical '${columnName}'.`,
		);
	}
	const declaration =
		typeof metadata === 'string'
			? metadata
			: (metadata?.arrayBase ?? metadata?.databaseType);
	const type = validateDbType(
		requireParameterType(operation, columnName, declaration),
	);
	return `${stripArraySuffix(type).trimEnd()}[]`;
}

// ============================================================================
// Array Suffix Helpers
// ============================================================================

/**
 * Strip the trailing `[]` suffix from a PostgreSQL array type string.
 *
 * @example
 * stripArraySuffix('int4[]')  // → 'int4'
 * stripArraySuffix('text[]')  // → 'text'
 * stripArraySuffix('text')    // → 'text'  (no-op if no suffix)
 */
export function stripArraySuffix(pgArrayType: string): string {
	return pgArrayType.endsWith('[]') ? pgArrayType.slice(0, -2) : pgArrayType;
}

// ============================================================================
// Array Transposition
// ============================================================================

/**
 * Transpose row-major values to column-major arrays for unnest.
 *
 * Input (rows):   [[1, 'a'], [2, 'b']]
 * Output (cols):  [[1, 2], ['a', 'b']]
 */
export function transposeToColumnArrays(
	columns: string[],
	values: unknown[][],
): unknown[][] {
	return columns.map((_, colIdx) => values.map((row) => row[colIdx]));
}

// ============================================================================
// Validation
// ============================================================================

/**
 * Validate that all rows have the same number of values as columns.
 * Throws InvalidOperationError on mismatch (INV-02 / ERR-02).
 *
 * PostgreSQL's unnest silently NULL-pads shorter arrays — we must prevent this.
 */
export function validateBatchCardinality(
	columns: string[],
	values: unknown[][],
): void {
	for (let i = 0; i < values.length; i++) {
		const row = values[i];
		if (row === undefined || row.length !== columns.length) {
			throw new InvalidOperationError(
				'insert',
				`Array length mismatch at row ${i}: expected ${columns.length} columns, got ${row?.length ?? 0}`,
			);
		}
	}
}

// ============================================================================
// Raw SQL Expression Parsing
// ============================================================================

/**
 * Parse a raw SQL fragment into a pg AST expression node.
 *
 * Wraps the fragment in `SELECT <fragment>` to obtain a valid statement,
 * then extracts the expression from the first target-list entry.
 * Used by mutation compilers to inject raw SQL into SET clauses.
 *
 * @throws Error if the fragment cannot be parsed as a valid SQL expression.
 * @internal
 */
export function parseRawExpression(sqlFragment: string): Node {
	try {
		return parseExpression(sqlFragment);
	} catch {
		throw new Error(
			`sql(): cannot parse raw SQL fragment as expression: ${sqlFragment}`,
		);
	}
}
