import type { ColumnIR, ColumnType, IncludePayloadShape } from '@dbsp/types';
import { convertDeclaredNumericReadValue } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import type { FieldDef } from 'pg';
import {
	coalesceExpr,
	funcCall,
	nullConstNode,
	stringConstNode,
	typeCast,
} from './ast-helpers.js';
import { canonicalDbTypeParts } from './db-type.js';
import {
	type ListRead,
	type ResultSlot,
	slotRead,
} from './result-projection.js';

type PayloadColumn = Pick<
	IncludePayloadShape['columns'][number],
	'publicKey' | 'typedCell' | 'readHandling'
>;
type ReadColumn = (
	cell: unknown,
	column: PayloadColumn,
	shape?: IncludePayloadShape,
) => unknown;

/** The text parser that a client applies to a type. */
export type TextParserOf = (typeOid: number) => (value: string) => unknown;

/** Declared types whose JSON value is the one a direct select returns. */
const SAME_IN_JSON: ReadonlyMap<ColumnType, readonly string[]> = new Map([
	['string', ['varchar', 'text']],
	['text', ['varchar', 'text']],
	['uuid', ['uuid']],
	['integer', ['integer']],
	['boolean', ['boolean']],
	['jsonb', ['jsonb']],
	// A `json` declaration without a database type creates a jsonb column.
	['json', ['jsonb']],
]);

export function keepsValueInJson(column: ColumnIR): boolean {
	const storages = SAME_IN_JSON.get(column.type);
	if (storages === undefined) return false;
	if (column.originalDbType === undefined) return true;
	if (column.originalDbTypeSchema !== undefined) return false;
	const { base, isArray } = canonicalDbTypeParts(column.originalDbType);
	return !isArray && storages.includes(base);
}

/** The SQL of one value of an included row. */
export function includedValueNode(value: Node, column: PayloadColumn): Node {
	if (column.typedCell !== undefined) return typedCellNode(value);
	return column.readHandling === undefined ? value : typeCast(value, 'text');
}

/**
 * `(type,value)`: the type PostgreSQL reports, and the text the driver receives.
 * COALESCE gives a domain its base type, as the description of a result does.
 */
function typedCellNode(value: Node, mark?: Node): Node {
	const type = funcCall('pg_typeof', [coalesceExpr([value, nullConstNode()])]);
	return rowTextNode([
		...(mark === undefined ? [] : [mark]),
		typeCast(type, 'oid'),
		value,
	]);
}

function rowTextNode(args: Node[]): Node {
	return typeCast(
		{ RowExpr: { args, row_format: 'COERCE_EXPLICIT_CALL' } },
		'text',
	);
}

/**
 * A value of a relation list: the text of a row that names the entry of `reads`
 * that reads it. Every value is marked, so no text of a user passes for a mark.
 */
export function listValueNode(
	value: Node,
	source: { readonly slot: ResultSlot; readonly column?: ColumnIR } | undefined,
	reads: ListRead[],
): Node {
	const inJson =
		source?.column !== undefined &&
		source.slot.requestedRead === undefined &&
		keepsValueInJson(source.column);
	const read: ListRead = {
		...(!inJson && { slot: source?.slot ?? {} }),
		...(source?.column === undefined && { lists: true }),
	};
	const mark = stringConstNode(`dbsp:${reads.push(read) - 1}`);
	return inJson
		? rowTextNode([mark, funcCall('to_json', [value])])
		: typedCellNode(value, mark);
}

function placeOf(shape: IncludePayloadShape | undefined): string {
	return shape === undefined ? 'A relation list' : `Include '${shape.path}'`;
}

function malformed(column: PayloadColumn, shape?: IncludePayloadShape): Error {
	return new Error(
		`${placeOf(shape)} returned column '${column.publicKey}' in an unexpected form.`,
	);
}

function splitTypedCell(
	cell: unknown,
	column: PayloadColumn,
	shape?: IncludePayloadShape,
): { readonly typeOid: number; readonly text: string | null } {
	const head = typeof cell === 'string' ? /^\((\d+),/.exec(cell) : null;
	if (head === null || !(cell as string).endsWith(')'))
		throw malformed(column, shape);
	const typeOid = Number(head[1]);
	const field = (cell as string).slice(head[0].length, -1);
	if (field === '') return { typeOid, text: null };
	if (!field.startsWith('"')) {
		// PostgreSQL quotes ASCII white space, and no other.
		if (/["\\(), \t-\r]/.test(field)) throw malformed(column, shape);
		return { typeOid, text: field };
	}
	if (field.length < 2 || !field.endsWith('"')) throw malformed(column, shape);
	const body = field.slice(1, -1);
	if (!/["\\]/.test(body)) return { typeOid, text: body };
	// The text of a row doubles each quote and each backslash.
	const text = body.replace(/(["\\])([\s\S]?)/g, (_pair, first, second) => {
		if (first !== second) throw malformed(column, shape);
		return first;
	});
	return { typeOid, text };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasReads(shape: IncludePayloadShape): boolean {
	return (
		shape.columns.some(
			(column) =>
				column.typedCell !== undefined || column.readHandling !== undefined,
		) || shape.children.some(hasReads)
	);
}

/** The parser of a client can keep or freeze what it returns: copy it. */
function readItem(
	item: unknown,
	shape: IncludePayloadShape,
	read: ReadColumn,
): unknown {
	// An open row travels as [row, overlay]; the overlay holds the known columns.
	if (
		Array.isArray(item) &&
		item.length === 2 &&
		isRecord(item[0]) &&
		isRecord(item[1])
	)
		return [item[0], readItem(item[1], shape, read)];
	if (!isRecord(item)) return item;
	const row = { ...item };
	for (const column of shape.columns)
		if (Object.hasOwn(row, column.publicKey))
			row[column.publicKey] = read(row[column.publicKey], column, shape);
	for (const child of shape.children)
		if (hasReads(child) && Object.hasOwn(row, child.publicKey))
			row[child.publicKey] = readPayload(row[child.publicKey], child, read);
	return row;
}

function readPayload(
	payload: unknown,
	shape: IncludePayloadShape,
	read: ReadColumn,
): unknown {
	let value = payload;
	if (typeof payload === 'string') {
		try {
			value = JSON.parse(payload);
		} catch {
			// Hydration names the include whose payload is not JSON.
			return payload;
		}
	}
	return Array.isArray(value)
		? value.map((item) => readItem(item, shape, read))
		: readItem(value, shape, read);
}

/** The values that travel as JSON and that the adapter reads itself. */
export type JsonValues = {
	readonly includes: readonly IncludePayloadShape[];
	readonly listReads: readonly ListRead[];
};

export function includedValueShapes(
	shapes: readonly IncludePayloadShape[] | undefined,
	listReads: readonly ListRead[] = [],
): JsonValues | undefined {
	const includes = (shapes ?? []).filter(
		(shape) =>
			(shape.strategy === 'json_agg' || shape.strategy === 'cte') &&
			hasReads(shape),
	);
	return includes.length > 0 || listReads.length > 0
		? { includes, listReads }
		: undefined;
}

const JSON_OID = 114;
const JSON_TYPES: readonly number[] = [JSON_OID, 3802];

type MarkedValue = { readonly read: ListRead; readonly column: PayloadColumn };

function markedValues(reads: readonly ListRead[]): readonly MarkedValue[] {
	return reads.map((read) => ({
		read,
		column: {
			publicKey: read.slot?.key ?? '',
			typedCell: read.slot ?? {},
		},
	}));
}

/**
 * Read the marked values of the lists in `payload`. A payload without one is a
 * JSON value of the caller and is returned as received.
 */
function readLists(
	payload: unknown,
	marks: readonly MarkedValue[],
	read: ReadColumn,
): unknown {
	let value = payload;
	if (typeof payload === 'string') {
		try {
			value = JSON.parse(payload);
		} catch {
			return payload;
		}
	}
	if (!Array.isArray(value)) return payload;
	if (value.length === 0) return value;
	let marked = false;
	const items = value.map((item) => {
		const head = typeof item === 'string' ? /^\(dbsp:(\d+),/.exec(item) : null;
		const mark = head === null ? undefined : marks[Number(head[1])];
		if (head === null || mark === undefined) return item;
		marked = true;
		const rest = (item as string).slice(head[0].length);
		if (mark.read.slot === undefined) {
			const { text } = splitTypedCell(`(${JSON_OID},${rest}`, mark.column);
			return text === null ? null : JSON.parse(text);
		}
		const cell = `(${rest}`;
		if (mark.read.lists) {
			const { typeOid, text } = splitTypedCell(cell, mark.column);
			if (text === null) return null;
			if (typeOid === JSON_OID) {
				const inner = readLists(text, marks, read);
				if (inner !== text) return inner;
			}
		}
		return read(cell, mark.column);
	});
	return marked ? items : payload;
}

/**
 * Give each value of the included rows the value that a direct select returns.
 * `payloadOf` returns the parsed JSON of a position that is still unparsed.
 */
export function readIncludedValues(
	rows: readonly unknown[][],
	fields: readonly FieldDef[],
	{ includes, listReads }: JsonValues,
	parserOf: TextParserOf,
	payloadOf: (cell: unknown, position: number) => unknown = (cell) => cell,
): readonly number[] {
	const readers = new Map<
		PayloadColumn,
		Map<number, (text: string) => unknown>
	>();
	const readerOf = (
		column: PayloadColumn,
		shape: IncludePayloadShape | undefined,
		typeOid: number,
	): ((text: string) => unknown) => {
		let byType = readers.get(column);
		if (byType === undefined) {
			byType = new Map();
			readers.set(column, byType);
		}
		let reader = byType.get(typeOid);
		if (reader === undefined) {
			const { conversion, numeric } = slotRead(
				column.typedCell as ResultSlot,
				{ name: column.publicKey, dataTypeID: typeOid } as FieldDef,
			);
			const parse = numeric ? undefined : parserOf(typeOid);
			reader = (text) => {
				let value: unknown = text;
				if (parse !== undefined) {
					try {
						value = parse(text);
					} catch (cause) {
						throw new Error(
							`The parser of type ${typeOid} failed on column '${column.publicKey}' of ${shape === undefined ? 'a relation list' : `include '${shape.path}'`}.`,
							{ cause },
						);
					}
				}
				return conversion === undefined ||
					(shape === undefined && JSON_TYPES.includes(typeOid))
					? value
					: convertDeclaredNumericReadValue(value, conversion, {
							...(conversion.table !== undefined && {
								table: conversion.table,
							}),
							...(conversion.column !== undefined && {
								column: conversion.column,
							}),
							outputKey: column.publicKey,
						});
			};
			byType.set(typeOid, reader);
		}
		return reader;
	};
	const read: ReadColumn = (cell, column, shape) => {
		if (column.typedCell !== undefined) {
			const { typeOid, text } = splitTypedCell(cell, column, shape);
			return text === null ? null : readerOf(column, shape, typeOid)(text);
		}
		const handling = column.readHandling;
		return handling === undefined
			? cell
			: convertDeclaredNumericReadValue(cell, handling, {
					table: handling.table,
					column: handling.column,
					outputKey: column.publicKey,
				});
	};
	const positions: number[] = [];
	for (const shape of includes) {
		const position = fields.findIndex(({ name }) => name === shape.outputLabel);
		if (position < 0) continue;
		positions.push(position);
		for (const row of rows)
			row[position] = readPayload(
				payloadOf(row[position], position),
				shape,
				read,
			);
	}
	if (listReads.length === 0) return positions;
	const marks = markedValues(listReads);
	for (const [position, { dataTypeID }] of fields.entries()) {
		if (dataTypeID !== JSON_OID || positions.includes(position)) continue;
		positions.push(position);
		for (const row of rows)
			row[position] = readLists(
				payloadOf(row[position], position),
				marks,
				read,
			);
	}
	return positions;
}

/**
 * Replace each typed value of the included rows by its text, for a tool that
 * runs the compiled SQL on its own connection and shows the rows.
 */
export function showIncludedValues(
	rows: readonly Record<string, unknown>[],
	shapes: readonly IncludePayloadShape[] | undefined,
	listReads?: readonly ListRead[],
): void {
	const read: ReadColumn = (cell, column, shape) =>
		column.typedCell === undefined
			? cell
			: splitTypedCell(cell, column, shape).text;
	const values = includedValueShapes(shapes, listReads);
	if (values === undefined) return;
	for (const shape of values.includes)
		for (const row of rows)
			if (Object.hasOwn(row, shape.outputLabel))
				row[shape.outputLabel] = readPayload(
					row[shape.outputLabel],
					shape,
					read,
				);
	if (values.listReads.length === 0) return;
	const marks = markedValues(values.listReads);
	for (const row of rows)
		for (const [key, value] of Object.entries(row))
			row[key] = readLists(value, marks, read);
}
