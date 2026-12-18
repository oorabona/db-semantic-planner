/**
 * JavaScript arrays written to json/jsonb columns (#1135, #1130).
 *
 * The driver sends a JavaScript array as a PostgreSQL array literal, which a
 * json column stores as `{}` (empty array) or rejects. A value the json
 * predicate accepts is therefore bound as the text `JSON.stringify` produces.
 */

import { isProxy } from 'node:util/types';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import { CAPTURED_ARRAY_SOURCE, issuedValueMark } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import {
	andExpr,
	binaryExpr,
	distinctExpr,
	funcCall,
	integerNode,
	nullConstNode,
	orExpr,
	selectStmt,
	sqlColumnRef,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from './ast-helpers.js';
import {
	isPgKeywordType,
	splitDbType,
	splitQualifiedIdentifier,
} from './db-type.js';
import { hasCatalogArrayTypeName } from './mutations/catalog-array-type-names.js';
import { queryLocal } from './sql-identifier.js';

/** What a JavaScript array written to a column becomes. */
export type JsonArrayDisposition = 'serialise' | 'keep' | 'describe';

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
 * Known native JSON columns can encode arrays offline. An explicit custom
 * scalar declaration leaves classification of the bind to PostgreSQL.
 */
export function jsonArrayDisposition(column: ColumnIR): JsonArrayDisposition {
	const logicalJson = column.type === 'json' || column.type === 'jsonb';
	const declared = column.originalDbType?.trim() ?? '';
	const structural = column.originalDbTypeSchema || undefined;
	if (declared === '') return logicalJson ? 'serialise' : 'keep';
	const parts = splitDbType(declared);
	if (parts.isArray) return 'keep';
	const identity = typeIdentity(parts.base);
	const schema = structural ?? identity.schema;
	if (logicalJson && isCatalogSchema(schema) && isCatalogJsonTypeName(declared))
		return 'serialise';
	if (schema === undefined && isPgKeywordType(parts.base)) return 'keep';
	// An unqualified override of a logical JSON type can still resolve to a domain.
	if (
		(schema === 'pg_catalog' || (schema === undefined && !logicalJson)) &&
		(hasCatalogArrayTypeName(identity.name) ||
			hasCatalogArrayTypeName(`_${identity.name}`))
	)
		return 'keep';
	return 'describe';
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

const collectionProbe = {};
const unsupportedWeakCollection =
	'Pass the original data as a plain JSON value.';
const collections = [
	['Set', Set.prototype.has, 'Pass [...value] as JSON data.'],
	[
		'Map',
		Map.prototype.has,
		'Pass Object.fromEntries(value) or [...value] as JSON data.',
	],
	['WeakSet', WeakSet.prototype.has, unsupportedWeakCollection],
	['WeakMap', WeakMap.prototype.has, unsupportedWeakCollection],
] as const;
const canDetectProxy = Function.prototype.toString
	.call(isProxy)
	.includes('[native code]');

/** Use the intrinsic collection brand even when the value has no prototype. */
export function validateJsonCollection(
	value: unknown,
	column: string,
	operation: string,
): void {
	if (
		!canDetectProxy ||
		typeof value !== 'object' ||
		value === null ||
		Array.isArray(value)
	)
		return;
	for (const [brand, has, advice] of collections) {
		try {
			has.call(value, collectionProbe);
		} catch {
			continue;
		}
		const ancestors: object[] = [];
		for (
			let owner: object | null = value;
			owner !== null;
			owner = Object.getPrototypeOf(owner)
		) {
			if (isProxy(owner)) return;
			ancestors.push(owner);
		}
		for (const key of ['toJSON', 'toPostgres']) {
			for (const owner of ancestors) {
				const descriptor = Object.getOwnPropertyDescriptor(owner, key);
				if (descriptor === undefined) continue;
				if (
					typeof descriptor.value === 'function' ||
					typeof descriptor.get === 'function'
				)
					return;
				break;
			}
		}
		throw new InvalidOperationError(
			operation,
			`column '${column}' requires JSON data. ${brand} has no JSON representation. ${advice}`,
		);
	}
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
 * The fallback for a runtime binding receiving a driver's decoded cell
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

export type ReturnedArrayCell = {
	readonly textBase64: string | null;
	readonly typeOid: number;
};

function utf8ArrayText(array: Node): Node {
	// format uses the type's output function, independently of application casts.
	const nativeText: Node = {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: distinctExpr(array, nullConstNode()),
						result: funcCall(
							['pg_catalog', 'format'],
							[stringConstNode('%s'), array],
						),
					},
				},
			],
		},
	};
	return funcCall(
		['pg_catalog', 'convert_to'],
		[nativeText, stringConstNode('UTF8')],
	);
}

/** Send the same PostgreSQL text through any ASCII-compatible client encoding. */
export function encodeReturnedArrayText(array: Node): Node {
	return funcCall(
		['pg_catalog', 'encode'],
		[utf8ArrayText(array), stringConstNode('base64')],
	);
}

/** Return the checked array. A second cast could see a different array_nulls setting. */
export function verifyReturnedArrayText(
	replayed: Node,
	textBase64: Node,
	producerOid: number,
	label: string,
): Node {
	const originalBytes = funcCall(
		['pg_catalog', 'decode'],
		[textBase64, stringConstNode('base64')],
	);
	const type = queryLocal('array_type');
	const element = queryLocal('element_type');
	const oid = queryLocal('oid');
	const isNativeArray: Node = {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(integerNode(1))],
				from: [
					sqlRangeVar(queryLocal('pg_type'), type, queryLocal('pg_catalog')),
					sqlRangeVar(queryLocal('pg_type'), element, queryLocal('pg_catalog')),
				],
				where: andExpr(
					binaryExpr(
						['pg_catalog', '='],
						sqlColumnRef(oid, type),
						typeCast(stringConstNode(String(producerOid)), 'pg_catalog.oid'),
					),
					binaryExpr(
						['pg_catalog', '='],
						sqlColumnRef(queryLocal('typelem'), type),
						sqlColumnRef(oid, element),
					),
					binaryExpr(
						['pg_catalog', '='],
						sqlColumnRef(queryLocal('typarray'), element),
						sqlColumnRef(oid, type),
					),
				),
			}),
		},
	};
	const failure = typeCast(
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(
					`${label}: PostgreSQL did not replay the returned native array; array_nulls=`,
				),
				funcCall(
					['pg_catalog', 'current_setting'],
					[stringConstNode('array_nulls')],
				),
				stringConstNode('; bytes='),
				funcCall(['pg_catalog', 'octet_length'], [originalBytes]),
			],
		),
		'pg_catalog.int4',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: andExpr(
							isNativeArray,
							orExpr(
								andExpr(
									{ NullTest: { arg: textBase64, nulltesttype: 'IS_NULL' } },
									{ NullTest: { arg: replayed, nulltesttype: 'IS_NULL' } },
								),
								binaryExpr(
									['pg_catalog', '='],
									utf8ArrayText(replayed),
									originalBytes,
								),
							),
						),
						result: replayed,
					},
				},
				{
					CaseWhen: {
						expr: binaryExpr(['pg_catalog', '='], failure, integerNode(0)),
						result: replayed,
					},
				},
			],
		},
	};
}
