/**
 * The values of a list that PostgreSQL returns as JSON.
 *
 * JSON writes a number as such, and a date in its own form. The compiler
 * records the declared column of the list beside the statement, and the adapter
 * reads each value from the text of the list, as a direct select in the ISO
 * `DateStyle` returns it.
 */

import type { ColumnIR } from '@dbsp/types';
import {
	type CompiledColumnMetadata,
	convertDeclaredNumericReadValue,
} from '@dbsp/types/internal';
import type { FieldDef } from 'pg';
import {
	canonicalDbTypeParts,
	isDeclaredEnumType,
	isIntervalTypeName,
	isPgBuiltInTypeName,
	renderColumnDbType,
} from './db-type.js';
import type { TextParserOf } from './included-values.js';
import { slotRead } from './result-projection.js';

/** How each value of a list is read. */
export type ListRead = {
	/** The type of a value. */
	readonly typeOid: number;
	/** The value is itself an array. */
	readonly array?: true;
	readonly conversion?: CompiledColumnMetadata;
};

/**
 * PostgreSQL's types whose JSON form differs from their text, or that the
 * driver parses: each name, its catalog name, its OID and that of its array.
 */
const TYPES: readonly (readonly [string, string, number, number])[] = [
	['bigint', 'int8', 20, 1016],
	['real', 'float4', 700, 1021],
	['double precision', 'float8', 701, 1022],
	['numeric', 'numeric', 1700, 1231],
	['date', 'date', 1082, 1182],
	['time', 'time', 1083, 1183],
	['timestamp', 'timestamp', 1114, 1115],
	['timestamptz', 'timestamptz', 1184, 1185],
	['timetz', 'timetz', 1266, 1270],
	['interval', 'interval', 1186, 1187],
	['bytea', 'bytea', 17, 1001],
	['point', 'point', 600, 1017],
	['circle', 'circle', 718, 719],
	['money', 'money', 790, 791],
	['oid', 'oid', 26, 1028],
];
/** The types that JSON writes as numbers, and their arrays. */
const NUMBER_OIDS: ReadonlySet<number> = new Set([
	20, 1016, 700, 1021, 701, 1022, 1700, 1231,
]);
/** The types that JSON writes with a `T` or with all of a time zone. */
const TEMPORAL_OIDS: ReadonlySet<number> = new Set([
	1114, 1115, 1184, 1185, 1266, 1270,
]);
/** The logical types that name one PostgreSQL type, for a domain over it. */
const EXACT_LOGICAL_TYPES: ReadonlySet<string> = new Set([
	'bigint',
	'decimal',
	'date',
]);

/** A declared type, as PostgreSQL's catalog or its grammar names it. */
function namedType(declaration: string): {
	readonly name: string;
	readonly isArray: boolean;
	readonly quoted: boolean;
} {
	// PostgreSQL has one array type, whatever the spelling and the dimensions.
	const { base, isArray } = canonicalDbTypeParts(
		declaration
			.trimEnd()
			.replace(
				/(?:(?<=[\s)])array(?:\s*\[\s*\w+\s*\])?|\[\s*\w*\s*\](?:\s*\[\s*\w*\s*\])*)$/i,
				'[]',
			),
	);
	const plain = base.replace(/^pg_catalog\./, '');
	const quoted = /^"([^"]+)"$/.exec(plain)?.[1];
	return {
		name: isIntervalTypeName(plain)
			? 'interval'
			: (quoted ?? plain.toLowerCase()),
		isArray,
		quoted: quoted !== undefined,
	};
}

function knownType(
	declaration: string,
): { readonly typeOid: number; readonly array: boolean } | undefined {
	const { name, isArray, quoted } = namedType(declaration);
	// PostgreSQL names the array of `int8` `_int8`.
	const element = name.startsWith('_') ? name.slice(1) : undefined;
	for (const [spelling, catalogName, typeOid, arrayOid] of TYPES) {
		if (element === catalogName) return { typeOid: arrayOid, array: true };
		if (name === catalogName || (!quoted && name === spelling))
			return { typeOid: isArray ? arrayOid : typeOid, array: isArray };
	}
	return undefined;
}

/**
 * The declaration names a type of PostgreSQL, so the column is no domain. A
 * domain can have a quoted name such as `"bigint"`.
 */
function isPostgresType(declaration: string): boolean {
	const { name, quoted } = namedType(declaration);
	return !quoted && isPgBuiltInTypeName(name);
}

/** How a list of this column's values is read, unless its JSON is the value. */
export function columnListRead(
	column: ColumnIR,
	conversion: CompiledColumnMetadata | undefined,
): ListRead | undefined {
	// An enum can have the name of a type of PostgreSQL.
	if (isDeclaredEnumType(column)) return undefined;
	const declaration = renderColumnDbType(column);
	const type =
		knownType(declaration) ??
		(EXACT_LOGICAL_TYPES.has(column.type) && !isPostgresType(declaration)
			? knownType(renderColumnDbType({ type: column.type } as ColumnIR))
			: undefined);
	if (type === undefined) return undefined;
	return {
		typeOid: type.typeOid,
		...(type.array && { array: true as const }),
		...(!type.array && conversion !== undefined && { conversion }),
	};
}

/** One read for the lists of every branch, when they have the same type. */
export function commonListRead(
	reads: readonly (ListRead | undefined)[],
): ListRead | undefined {
	const [first, ...others] = reads;
	if (
		first === undefined ||
		others.some((other) => other?.typeOid !== first.typeOid)
	)
		return undefined;
	const { conversion, ...type } = first;
	return others.every(
		(other) =>
			other?.conversion?.js === conversion?.js &&
			other?.conversion?.readFamily === conversion?.readFamily,
	)
		? first
		: type;
}

export function isListRead(value: unknown): value is ListRead {
	return (
		typeof value === 'object' &&
		value !== null &&
		Number.isInteger((value as ListRead).typeOid) &&
		((value as ListRead).array === undefined ||
			(value as ListRead).array === true)
	);
}

/** What the client's own JSON parser threw. */
export class JsonParserFailure {
	constructor(readonly thrown: unknown) {}
}

/** The text of a JSON output, kept until its position is known. */
export class UnreadJson {
	readonly text: string;

	constructor(
		value: string | Buffer,
		private readonly parser: () => unknown,
	) {
		this.text = jsonText(value);
	}

	parse(): unknown {
		try {
			return this.parser();
		} catch (thrown) {
			throw new JsonParserFailure(thrown);
		}
	}
}

/** The text of a JSON cell; a binary `jsonb` starts with its version. */
export function jsonText(value: string | Uint8Array): string {
	const text =
		typeof value === 'string' ? value : Buffer.from(value).toString('utf8');
	return text.startsWith('\u0001') ? text.slice(1) : text;
}

/** Keep each number of a JSON text as PostgreSQL wrote it, with all its digits. */
function numberAsText(
	_key: string,
	value: unknown,
	context?: { readonly source?: string },
): unknown {
	return typeof value === 'number' ? (context?.source ?? value) : value;
}

/** `2026-01-02T03:04:05+00:00` as the ISO `DateStyle` writes it outside JSON. */
function temporalText(json: string): string {
	return json
		.replace(/(\d)T(\d)/, '$1 $2')
		.replace(/([+-]\d\d):00(?=$| BC$)/, '$1');
}

/** A JSON array as the text that PostgreSQL gives for an array value. */
function arrayText(
	values: readonly unknown[],
	elementText: (value: string) => string,
): string {
	const elements = values.map((value) => {
		if (value === null) return 'NULL';
		if (Array.isArray(value)) return arrayText(value, elementText);
		const text = elementText(String(value));
		return /^$|^null$|[{}",\\\s]/i.test(text)
			? `"${text.replace(/["\\]/g, '\\$&')}"`
			: text;
	});
	return `{${elements.join(',')}}`;
}

/** Read the list `json`; anything else than a list is returned as JSON. */
export function readList(
	json: string,
	list: ListRead,
	outputKey: string,
	parserOf: TextParserOf,
): unknown {
	const values: unknown = JSON.parse(
		json,
		NUMBER_OIDS.has(list.typeOid) ? numberAsText : undefined,
	);
	if (!Array.isArray(values)) return JSON.parse(json);
	const { conversion, numeric } = slotRead(
		{ ...(list.conversion && { conversion: list.conversion }) },
		{ name: outputKey, dataTypeID: list.typeOid } as FieldDef,
	);
	const parse = numeric ? undefined : parserOf(list.typeOid);
	const elementText = TEMPORAL_OIDS.has(list.typeOid)
		? temporalText
		: (value: string) => value;
	const readValue = (text: string): unknown => {
		let read: unknown = text;
		if (parse !== undefined)
			try {
				read = parse(text);
			} catch (cause) {
				throw new Error(
					`The parser of type ${list.typeOid} failed on the list '${outputKey}'.`,
					{ cause },
				);
			}
		return conversion === undefined
			? read
			: convertDeclaredNumericReadValue(read, conversion, {
					...(conversion.table !== undefined && { table: conversion.table }),
					...(conversion.column !== undefined && {
						column: conversion.column,
					}),
					outputKey,
				});
	};
	// A value of another shape than the declared type keeps its JSON.
	let plain: unknown[] | undefined;
	return values.map((value, index) => {
		if (value === null) return null;
		if (list.array && Array.isArray(value))
			return readValue(arrayText(value, elementText));
		if (!list.array && typeof value === 'string')
			return readValue(elementText(value));
		plain ??= JSON.parse(json) as unknown[];
		return plain[index];
	});
}
