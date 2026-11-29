/**
 * JavaScript arrays written to json/jsonb columns (#1135, #1130).
 *
 * The driver sends a JavaScript array as a PostgreSQL array literal, which a
 * json column stores as `{}` (empty array) or rejects. A value the json
 * predicate accepts is therefore bound as the text `JSON.stringify` produces.
 */

import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import { splitQualifiedIdentifier } from './db-type.js';

/** What a JavaScript array written to a column becomes. */
export type JsonArrayDisposition =
	| { readonly kind: 'serialise' }
	| { readonly kind: 'keep' }
	| { readonly kind: 'refuse'; readonly declared: string };

const SERIALISE: JsonArrayDisposition = { kind: 'serialise' };
const KEEP: JsonArrayDisposition = { kind: 'keep' };

/** One identifier part as PostgreSQL reads it: unquoted folded, quoted exact. */
function identifierPart(part: string): string {
	const trimmed = part.trim();
	return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
		? trimmed.slice(1, -1).replaceAll('""', '"')
		: trimmed.toLowerCase();
}

/** A declared type name split on its unquoted `.`, each part normalised. */
function typeIdentity(declared: string): {
	readonly schema: string | undefined;
	readonly name: string;
} {
	const split = splitQualifiedIdentifier(declared);
	return split === null
		? { schema: undefined, name: identifierPart(declared) }
		: {
				schema: identifierPart(split.schema),
				name: identifierPart(split.name),
			};
}

const isCatalogSchema = (schema: string | undefined): boolean =>
	schema === undefined || schema === 'pg_catalog';

/**
 * Whether a type name names the catalog json or jsonb type: `json`/`jsonb`
 * with no schema or in `pg_catalog`, each part read as PostgreSQL reads an
 * identifier. `batchValues()` uses it for its declared column types.
 */
export function isCatalogJsonTypeName(declared: string): boolean {
	const identity = typeIdentity(declared.trim());
	return (
		(identity.name === 'json' || identity.name === 'jsonb') &&
		isCatalogSchema(identity.schema)
	);
}

/**
 * The json predicate of a mutation column, on the model's fields only: a
 * column whose logical type is not json/jsonb keeps the array; an array type
 * (`[]` suffix, or a name starting with `_`) keeps it; the catalog
 * json/jsonb serialises it; any other declared type (a domain, a type in
 * another schema, a quoted name) refuses it, since the model does not say
 * whether that type stores JSON.
 */
export function jsonArrayDisposition(column: ColumnIR): JsonArrayDisposition {
	if (column.type !== 'json' && column.type !== 'jsonb') return KEEP;
	const declared = column.originalDbType?.trim() ?? '';
	const structural = column.originalDbTypeSchema || undefined;
	if (declared.endsWith('[]')) return KEEP;
	const identity = declared === '' ? undefined : typeIdentity(declared);
	if (identity?.name.startsWith('_')) return KEEP;
	if (
		isCatalogSchema(structural) &&
		(identity === undefined ||
			((identity.name === 'json' || identity.name === 'jsonb') &&
				isCatalogSchema(identity.schema)))
	)
		return SERIALISE;
	const shown = declared === '' ? column.type : declared;
	return {
		kind: 'refuse',
		declared:
			structural !== undefined && structural !== 'pg_catalog'
				? `${structural}.${shown}`
				: shown,
	};
}

/** The reason a serialiser threw, readable whatever was thrown. */
function thrownReason(thrown: unknown): string {
	try {
		return thrown instanceof Error ? String(thrown.message) : String(thrown);
	} catch {
		return 'a value that cannot be shown';
	}
}

/**
 * `JSON.stringify(array)` for a json column, refused by name when it throws
 * or does not return text.
 */
export function serialiseJsonArray(
	array: readonly unknown[],
	column: string,
	operation: string,
): string {
	const refuse = (reason: string): never => {
		throw new InvalidOperationError(
			operation,
			`column '${column}': the array cannot be serialised as JSON (${reason}); pass JSON text`,
		);
	};
	let text: unknown;
	try {
		text = JSON.stringify(array);
	} catch (thrown) {
		return refuse(thrownReason(thrown));
	}
	if (typeof text !== 'string')
		return refuse('JSON.stringify did not return text');
	return text;
}

/** The refusal of a JavaScript array in a json column of another declared type. */
export function refuseJsonArray(
	column: string,
	declared: string,
	operation: string,
): never {
	throw new InvalidOperationError(
		operation,
		`column '${column}': a JavaScript array is bound as JSON only in a column of type json or jsonb, and this column's declared type is '${declared}'; pass JSON text`,
	);
}
