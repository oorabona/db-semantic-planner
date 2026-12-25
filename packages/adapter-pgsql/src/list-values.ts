/**
 * The values of a list that PostgreSQL returns as JSON.
 *
 * JSON writes a number as such, and a date in its own form. The compiler
 * records the declared column of the list beside the statement, and the adapter
 * reads each value from the text of the list as a direct select returns it.
 */

import type { ColumnIR } from '@dbsp/types';
import {
	type CompiledColumnMetadata,
	convertDeclaredNumericReadValue,
} from '@dbsp/types/internal';
import type { FieldDef } from 'pg';
import { canonicalDbTypeParts, renderColumnDbType } from './db-type.js';
import type { TextParserOf } from './included-values.js';
import { slotRead } from './result-projection.js';

/** How each value of a list is read. */
export type ListRead = {
	/** The type of a value, or of the elements of an array value. */
	readonly typeOid: number;
	readonly array?: true;
	readonly conversion?: CompiledColumnMetadata;
};

/**
 * PostgreSQL's OIDs of the types whose JSON form differs from their text, or
 * for which the driver has a parser.
 */
const TYPE_OIDS: ReadonlyMap<string, number> = new Map([
	['bigint', 20],
	['smallint', 21],
	['integer', 23],
	['real', 700],
	['double precision', 701],
	['numeric', 1700],
	['date', 1082],
	['time', 1083],
	['timestamp', 1114],
	['timestamptz', 1184],
	['timetz', 1266],
	['interval', 1186],
	['bytea', 17],
	['point', 600],
	['circle', 718],
	['money', 790],
]);
/** The types that JSON writes as numbers. */
const NUMBER_OIDS: ReadonlySet<number> = new Set([20, 21, 23, 700, 701, 1700]);
const TEMPORAL_OIDS: ReadonlySet<number> = new Set([1114, 1184]);

/** How a list of this column's values is read, unless its JSON is the value. */
export function columnListRead(
	column: ColumnIR,
	conversion: CompiledColumnMetadata | undefined,
): ListRead | undefined {
	const partsOf = (declared: ColumnIR) =>
		canonicalDbTypeParts(renderColumnDbType(declared));
	const { base, isArray } = partsOf(column);
	// The type under a domain is unknown here: the logical type stands for it.
	const typeOid =
		TYPE_OIDS.get(base.toLowerCase()) ??
		TYPE_OIDS.get(
			partsOf({ type: column.type } as ColumnIR).base.toLowerCase(),
		);
	if (typeOid === undefined) return undefined;
	return {
		typeOid,
		...(isArray && { array: true as const }),
		...(!isArray && conversion !== undefined && { conversion }),
	};
}

/** One read for the lists of every branch, when they have the same type. */
export function commonListRead(
	reads: readonly (ListRead | undefined)[],
): ListRead | undefined {
	const [first, ...others] = reads;
	if (
		first === undefined ||
		others.some(
			(other) =>
				other?.typeOid !== first.typeOid || other.array !== first.array,
		)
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

/** The text of a JSON output, kept until its position is known. */
export class UnreadJson {
	constructor(
		readonly text: string,
		private readonly parser: () => unknown,
	) {}

	parse(): unknown {
		return this.parser();
	}
}

/** Write each number of a JSON text as a string, which keeps all its digits. */
function numbersAsText(json: string): string {
	return json.replace(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*/g, (token) =>
		token.startsWith('"') ? token : `"${token}"`,
	);
}

/** `2026-01-02T03:04:05+00:00` as PostgreSQL writes it outside JSON. */
function temporalText(json: string): string {
	return json
		.replace(/(\d)T(\d)/, '$1 $2')
		.replace(/([+-]\d\d):00(?=$| BC$)/, '$1');
}

/** Read the list `json`; anything else than a list is returned as JSON. */
export function readList(
	json: string,
	list: ListRead,
	outputKey: string,
	parserOf: TextParserOf,
): unknown {
	const { conversion, numeric } = slotRead(
		{ ...(list.conversion && { conversion: list.conversion }) },
		{ name: outputKey, dataTypeID: list.typeOid } as FieldDef,
	);
	const parse = numeric ? undefined : parserOf(list.typeOid);
	const readValue = (value: unknown): unknown => {
		if (list.array && Array.isArray(value)) return value.map(readValue);
		if (typeof value !== 'string') return value;
		const text = TEMPORAL_OIDS.has(list.typeOid) ? temporalText(value) : value;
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
	const isDocument = (value: unknown): boolean =>
		Array.isArray(value)
			? !list.array || value.some(isDocument)
			: typeof value === 'object' && value !== null;
	const values: unknown = JSON.parse(
		NUMBER_OIDS.has(list.typeOid) ? numbersAsText(json) : json,
	);
	if (!Array.isArray(values)) return JSON.parse(json);
	// A value of another shape than the declared type keeps its JSON.
	const documents = values.some(isDocument)
		? (JSON.parse(json) as unknown[])
		: undefined;
	return values.map((value, index) =>
		documents !== undefined && isDocument(value)
			? documents[index]
			: readValue(value),
	);
}
