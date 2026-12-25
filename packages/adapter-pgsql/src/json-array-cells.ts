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
	isDeclaredEnumType,
	isPgKeywordType,
	quoteTypeSchemaIdentifier,
	splitDbType,
	splitQualifiedIdentifier,
} from './db-type.js';
import { hasCatalogArrayTypeName } from './mutations/catalog-array-type-names.js';
import { identifierText, queryLocal } from './sql-identifier.js';
import {
	commonTableExpression,
	setOperationStatement,
} from './statement-ast.js';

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
	if (isDeclaredEnumType(column)) return 'describe';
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

const jsonDocumentNodes = new WeakSet<Node>();

/** Record that an emitted node reads a JSON document out of another one. */
export function markJsonDocument(node: Node): Node {
	jsonDocumentNodes.add(node);
	return node;
}

/** Whether an emitted node is a cast to JSON or a marked JSON extraction. */
export function emitsJsonDocument(node: Node | undefined): boolean {
	if (node === undefined) return false;
	if (jsonDocumentNodes.has(node)) return true;
	if (!('TypeCast' in node)) return false;
	const type = node.TypeCast.typeName;
	if (type === undefined || type.arrayBounds?.length) return false;
	const names = type.names?.map((part) =>
		'String' in part ? part.String.sval : undefined,
	);
	return (
		names?.every((name) => name !== undefined) === true &&
		isCatalogJsonTypeName(names.join('.'))
	);
}

/**
 * Bind an array in a cast to JSON as one document. The cast names the type, so
 * no column is needed to know it.
 */
export function bindJsonCastDocument(
	argument: Node,
	typeName: string,
	parameters: unknown[],
): void {
	if (!('ParamRef' in argument) || !isCatalogJsonTypeName(typeName)) return;
	const index = argument.ParamRef.number! - 1;
	const value = parameters[index];
	if (Array.isArray(value))
		parameters[index] = serialiseJsonArray(value, typeName, 'cast', 'type');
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
	target: string,
	operation: string,
	targetKind: 'column' | 'type' = 'column',
): string {
	const refuse = (reason: string): never => {
		throw new InvalidOperationError(
			operation,
			`${targetKind} '${target}': the array cannot be serialised as JSON (${reason}); pass JSON text`,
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
	target: string,
	operation: string,
	targetKind: 'column' | 'type' = 'column',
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
			`${targetKind} '${target}' requires JSON data. ${brand} has no JSON representation. ${advice}`,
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

/** A JSON null the driver decoded to null or undefined. */
class JsonNullCell {
	constructor(
		readonly text: string,
		readonly value: null | undefined,
	) {}
}

/**
 * Wrap the parser of a json/jsonb field. pg parses only a cell that is not
 * SQL NULL, so a JSON null is known here and nowhere after.
 */
export function markJsonNullCells<TWire>(
	parser: (wire: TWire) => unknown,
	textOf: (wire: TWire) => string,
): (wire: TWire) => unknown {
	return (wire) => {
		const value = parser(wire);
		if (value !== null && value !== undefined) return value;
		const text = textOf(wire);
		return text.trim() === 'null' ? new JsonNullCell(text, value) : value;
	};
}

/** Give marked cells back as decoded and return their JSON text by column. */
export function takeJsonNullCells(
	row: unknown[],
	jsonFields: readonly { readonly index: number; readonly key: string }[],
): ReadonlyMap<string, string> | undefined {
	let texts: Map<string, string> | undefined;
	for (const { index, key } of jsonFields) {
		const cell = row[index];
		if (!(cell instanceof JsonNullCell)) continue;
		row[index] = cell.value;
		texts ??= new Map();
		texts.set(key, cell.text);
	}
	return texts;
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
 *
 * `jsonNull` is the text of a json/jsonb cell that held a JSON null.
 */
export function rebindReturnedCell(
	decoded: 'json' | 'jsonArray' | undefined | 'unreported',
	pgType: string | undefined,
	value: unknown,
	jsonNull?: string,
): unknown {
	if (jsonNull !== undefined) return jsonNull;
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

type ArrayReplayWidening = {
	readonly replayOid: number;
	readonly sourceSchema: string;
	readonly sourceType: string;
};

export type ReturnedArrayEvidence = {
	readonly textBase64: string | null;
	readonly binaryBase64: string;
	readonly encoding: string;
	readonly widening?: ArrayReplayWidening;
};

export type ReturnedArrayCell = ReturnedArrayEvidence & {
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
function encodeReturnedArrayText(array: Node): Node {
	return funcCall(
		['pg_catalog', 'encode'],
		[utf8ArrayText(array), stringConstNode('base64')],
	);
}

function arrayBinaryRecord(cell: Node): Node {
	return funcCall(
		['pg_catalog', 'record_send'],
		[{ RowExpr: { args: [cell] } }],
	);
}

function clientEncoding(): Node {
	return funcCall(
		['pg_catalog', 'current_setting'],
		[stringConstNode('client_encoding')],
	);
}

function typeOid(value: Node): Node {
	return typeCast(
		funcCall(['pg_catalog', 'pg_typeof'], [value]),
		'pg_catalog.oid',
	);
}

function jsonArray(...items: Node[]): Node {
	return funcCall(['pg_catalog', 'jsonb_build_array'], items);
}

const arrayCatalog = queryLocal('nql_binding_types');
const catalogEntries = queryLocal('entries');

function arrayEvidencePath(value: Node, index: number): Node {
	return funcCall(
		['pg_catalog', 'jsonb_extract_path_text'],
		[value, stringConstNode(String(index))],
	);
}

function equal(left: Node, right: Node): Node {
	return binaryExpr(['pg_catalog', '='], left, right);
}

function arrayCatalogType(oid: Node): Node {
	return funcCall(
		['pg_catalog', 'jsonb_extract_path'],
		[
			sqlColumnRef(catalogEntries, arrayCatalog),
			typeCast(oid, 'pg_catalog.text'),
		],
	);
}

/** Read one catalog for all array cells in this producer's statement. */
export function nqlArrayTypeCatalog(): Node {
	const catalog = queryLocal('pg_catalog');
	const typeTable = queryLocal('pg_type');
	const type = queryLocal('array_type');
	const element = queryLocal('element_type');
	const chain = queryLocal('element_base');
	const namespace = queryLocal('type_namespace');
	const oid = queryLocal('oid');
	const arrayOid = queryLocal('array_oid');
	const base = queryLocal('typbasetype');
	const sender = queryLocal('typsend');
	const typeSchema = queryLocal('type_schema');
	const typeName = queryLocal('type_name');
	const typeNamespaceOid = queryLocal('type_namespace_oid');
	const zeroOid = typeCast(integerNode(0), 'pg_catalog.oid');
	const elementColumns = [
		sqlResTarget(sqlColumnRef(oid, element)),
		sqlResTarget(sqlColumnRef(base, element)),
		sqlResTarget(sqlColumnRef(sender, element)),
	];
	const baseTypes = setOperationStatement(
		'union',
		true,
		selectStmt({
			targetList: [
				...elementColumns,
				sqlResTarget(sqlColumnRef(oid, type), arrayOid),
				sqlResTarget(
					sqlColumnRef(queryLocal('nspname'), namespace),
					typeSchema,
				),
				sqlResTarget(sqlColumnRef(queryLocal('typname'), type), typeName),
				sqlResTarget(sqlColumnRef(oid, namespace), typeNamespaceOid),
			],
			from: [
				sqlRangeVar(typeTable, type, catalog),
				sqlRangeVar(typeTable, element, catalog),
				sqlRangeVar(queryLocal('pg_namespace'), namespace, catalog),
			],
			where: andExpr(
				equal(
					sqlColumnRef(oid, element),
					sqlColumnRef(queryLocal('typelem'), type),
				),
				equal(
					sqlColumnRef(queryLocal('typarray'), element),
					sqlColumnRef(oid, type),
				),
				equal(
					sqlColumnRef(oid, namespace),
					sqlColumnRef(queryLocal('typnamespace'), type),
				),
			),
		}),
		selectStmt({
			targetList: [
				...elementColumns,
				sqlResTarget(sqlColumnRef(arrayOid, chain)),
				sqlResTarget(sqlColumnRef(typeSchema, chain)),
				sqlResTarget(sqlColumnRef(typeName, chain)),
				sqlResTarget(sqlColumnRef(typeNamespaceOid, chain)),
			],
			from: [sqlRangeVar(typeTable, element, catalog), sqlRangeVar(chain)],
			where: equal(sqlColumnRef(oid, element), sqlColumnRef(base, chain)),
		}),
	);
	const query = selectStmt({
		targetList: [
			sqlResTarget(
				funcCall(
					['pg_catalog', 'jsonb_object_agg'],
					[
						typeCast(sqlColumnRef(arrayOid, chain), 'pg_catalog.text'),
						jsonArray(
							orExpr(
								...['date', 'timestamp', 'timestamptz'].map((name) =>
									equal(
										sqlColumnRef(oid, chain),
										typeOid(typeCast(nullConstNode(), `pg_catalog.${name}`)),
									),
								),
							),
							equal(
								typeCast(sqlColumnRef(sender, chain), 'pg_catalog.oid'),
								zeroOid,
							),
							sqlColumnRef(typeSchema, chain),
							sqlColumnRef(typeName, chain),
							sqlColumnRef(typeNamespaceOid, chain),
						),
					],
				),
				catalogEntries,
			),
		],
		from: [sqlRangeVar(chain)],
		where: equal(sqlColumnRef(base, chain), zeroOid),
		withClause: {
			recursive: true,
			ctes: [commonTableExpression(identifierText(chain), baseTypes)],
		},
	});
	return {
		RangeSubselect: {
			subquery: query,
			alias: { aliasname: identifierText(arrayCatalog) },
		},
	};
}

/** Classify the actual output and serialize proof from that same value. */
export function encodeReturnedArrayEvidence(
	cell: Node,
	admittedTypes?: { readonly declared: string; readonly replay: string },
): Node {
	const cellType = typeOid(cell);
	const catalogType = arrayCatalogType(cellType);
	const catalogNamespace = typeCast(
		typeCast(stringConstNode('pg_catalog'), 'pg_catalog.regnamespace'),
		'pg_catalog.oid',
	);
	const isBuiltIn = (type: Node) =>
		equal(
			typeCast(arrayEvidencePath(type, 4), 'pg_catalog.oid'),
			catalogNamespace,
		);
	const widening: Node =
		admittedTypes === undefined
			? nullConstNode()
			: {
					CaseExpr: {
						args: [
							{
								CaseWhen: {
									expr: andExpr(
										equal(
											typeOid(
												typeCast(nullConstNode(), admittedTypes.declared),
											),
											cellType,
										),
										isBuiltIn(catalogType),
										isBuiltIn(
											arrayCatalogType(
												typeOid(
													typeCast(nullConstNode(), admittedTypes.replay),
												),
											),
										),
										binaryExpr(
											['pg_catalog', '<>'],
											typeOid(typeCast(nullConstNode(), admittedTypes.replay)),
											cellType,
										),
									),
									result: jsonArray(
										typeCast(
											typeOid(typeCast(nullConstNode(), admittedTypes.replay)),
											'pg_catalog.int8',
										),
										arrayEvidencePath(catalogType, 2),
										arrayEvidencePath(catalogType, 3),
									),
								},
							},
						],
					},
				};
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: { NullTest: { arg: catalogType, nulltesttype: 'IS_NULL' } },
						result: jsonArray(stringConstNode('scalar')),
					},
				},
				{
					CaseWhen: {
						expr: andExpr(
							{ NullTest: { arg: cell, nulltesttype: 'IS_NOT_NULL' } },
							typeCast(arrayEvidencePath(catalogType, 0), 'pg_catalog.bool'),
						),
						result: jsonArray(stringConstNode('temporal')),
					},
				},
				{
					CaseWhen: {
						expr: typeCast(
							arrayEvidencePath(catalogType, 1),
							'pg_catalog.bool',
						),
						result: jsonArray(stringConstNode('missingSender')),
					},
				},
			],
			defresult: jsonArray(
				stringConstNode('array'),
				encodeReturnedArrayText(cell),
				funcCall(
					['pg_catalog', 'encode'],
					[arrayBinaryRecord(cell), stringConstNode('base64')],
				),
				widening,
				clientEncoding(),
			),
		},
	};
}

/** Return the checked replay. Its native input runs only once. */
export function verifyReturnedArray(
	replayed: Node,
	proof: Node,
	evidence: {
		readonly typeOid: number;
		readonly widening?: ArrayReplayWidening;
	},
	label: string,
): Node {
	const producerText = arrayEvidencePath(proof, 0);
	const originalBytes = funcCall(
		['pg_catalog', 'decode'],
		[
			funcCall(
				['pg_catalog', 'jsonb_extract_path_text'],
				[proof, stringConstNode('1')],
			),
			stringConstNode('base64'),
		],
	);
	const { widening } = evidence;
	const comparable =
		widening === undefined
			? replayed
			: typeCast(
					replayed,
					`${quoteTypeSchemaIdentifier(widening.sourceSchema)}.${quoteTypeSchemaIdentifier(widening.sourceType)}`,
				);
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
				funcCall(
					['pg_catalog', 'octet_length'],
					[
						funcCall(
							['pg_catalog', 'decode'],
							[producerText, stringConstNode('base64')],
						),
					],
				),
			],
		),
		'pg_catalog.int4',
	);
	const replayCheck: Node = {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: andExpr(
							binaryExpr(
								['pg_catalog', '='],
								typeOid(replayed),
								typeCast(
									stringConstNode(
										String(widening?.replayOid ?? evidence.typeOid),
									),
									'pg_catalog.oid',
								),
							),
							binaryExpr(
								['pg_catalog', '='],
								arrayBinaryRecord(comparable),
								originalBytes,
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
	const producerEncoding = funcCall(
		['pg_catalog', 'jsonb_extract_path_text'],
		[proof, stringConstNode('2')],
	);
	const encodingFailure = typeCast(
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(
					`${label}: PostgreSQL client encoding differs from the producer; producer=`,
				),
				producerEncoding,
				stringConstNode(', consumer='),
				clientEncoding(),
			],
		),
		'pg_catalog.int4',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: orExpr(
							andExpr(
								{ NullTest: { arg: producerText, nulltesttype: 'IS_NULL' } },
								{ NullTest: { arg: replayed, nulltesttype: 'IS_NULL' } },
							),
							binaryExpr(
								['pg_catalog', '='],
								clientEncoding(),
								producerEncoding,
							),
						),
						result: replayCheck,
					},
				},
				{
					CaseWhen: {
						expr: binaryExpr(
							['pg_catalog', '='],
							encodingFailure,
							integerNode(0),
						),
						result: replayed,
					},
				},
			],
		},
	};
}
