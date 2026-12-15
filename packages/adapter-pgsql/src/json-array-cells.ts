/**
 * JavaScript arrays written to json/jsonb columns (#1135, #1130).
 *
 * The driver sends a JavaScript array as a PostgreSQL array literal, which a
 * json column stores as `{}` (empty array) or rejects. A value the json
 * predicate accepts is therefore bound as the text `JSON.stringify` produces.
 */

import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import { CAPTURED_ARRAY_SOURCE, issuedValueMark } from '@dbsp/types/internal';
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
		text = JSON.stringify(array, (key, value: unknown) => {
			const source = issuedValueMark(value, CAPTURED_ARRAY_SOURCE);
			if (!Array.isArray(source)) return value;
			const serializer = Reflect.get(source, 'toJSON');
			if (typeof serializer !== 'function') return value;
			const result = Reflect.apply(serializer, source, [key]);
			return result === source ? value : result;
		});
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

const ARRAY_SUFFIX = /\[\s*\]\s*$/;

/** PostgreSQL's type OIDs for json, jsonb and their arrays. */
const JSON_TYPE_OIDS = new Set([114, 3802]);
const JSON_ARRAY_TYPE_OIDS = new Set([199, 3807]);

/**
 * How the driver decoded a returned field, from the type OID PostgreSQL
 * reported for it: a json/jsonb value (a domain over one reports its base
 * type), an array of them, or neither.
 */
export function decodedJsonKind(
	dataTypeID: number,
): 'json' | 'jsonArray' | undefined {
	if (JSON_TYPE_OIDS.has(dataTypeID)) return 'json';
	if (JSON_ARRAY_TYPE_OIDS.has(dataTypeID)) return 'jsonArray';
	return undefined;
}

const jsonTexts = (value: unknown): unknown =>
	Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
		? value.map((item) =>
				item === null || item === undefined ? null : JSON.stringify(item),
			)
		: value;

/**
 * The parameter a runtime binding sends for a cell a statement returned
 * (#1171, #1181). The driver decodes a json/jsonb cell into its JSON value and
 * a json[]/jsonb[] cell into an array of JSON values; sent back unchanged, a
 * JavaScript array would travel as a PostgreSQL array literal. So a cell the
 * driver decoded from JSON goes back as its JSON text, and each element of a
 * decoded array of JSON values goes back as its JSON text. This reads the
 * values pg's default json parsers return, and two things are lost once they
 * have decoded a json[]/jsonb[] cell: a JSON `null` element and an SQL NULL
 * element are the same `null` (both go back as NULL), and a two-dimensional
 * array is the same nested JavaScript array as a one-dimensional array of
 * JSON arrays (it goes back as the latter).
 *
 * `decoded` is what the adapter recorded for the statement that returned the
 * cell: it decides alone, whatever the cast type. Without it (an adapter that
 * reports no result metadata) the cast type decides, and it cannot tell a
 * domain over json from another type: there a returned array of such a domain
 * still travels as a PostgreSQL array.
 */
export function rebindReturnedCell(
	decoded: 'json' | 'jsonArray' | undefined | 'unreported',
	pgType: string | undefined,
	value: unknown,
): unknown {
	if (value === null || value === undefined) return value;
	if (decoded !== 'unreported') {
		if (decoded === 'json') return JSON.stringify(value);
		return decoded === 'jsonArray' ? jsonTexts(value) : value;
	}
	if (pgType === undefined) return value;
	if (isCatalogJsonTypeName(pgType)) return JSON.stringify(value);
	return ARRAY_SUFFIX.test(pgType) &&
		isCatalogJsonTypeName(pgType.replace(ARRAY_SUFFIX, ''))
		? jsonTexts(value)
		: value;
}
