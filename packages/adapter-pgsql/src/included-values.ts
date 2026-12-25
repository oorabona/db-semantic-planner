import type { ColumnIR, ColumnType, IncludePayloadShape } from '@dbsp/types';
import { convertDeclaredNumericReadValue } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import type { FieldDef } from 'pg';
import {
	coalesceExpr,
	funcCall,
	nullConstNode,
	typeCast,
} from './ast-helpers.js';
import { canonicalDbTypeParts } from './db-type.js';
import { type ResultSlot, slotRead } from './result-projection.js';

type PayloadColumn = IncludePayloadShape['columns'][number];
type ReadColumn = (
	cell: unknown,
	column: PayloadColumn,
	shape: IncludePayloadShape,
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

/** Whether a column stores `json`, whose values `jsonb` can alter or refuse. */
export function storesJson(column: ColumnIR | undefined): boolean {
	return (
		column?.originalDbType !== undefined &&
		canonicalDbTypeParts(column.originalDbType).base === 'json'
	);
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
function typedCellNode(value: Node): Node {
	const type = funcCall('pg_typeof', [coalesceExpr([value, nullConstNode()])]);
	return typeCast(
		{
			RowExpr: {
				args: [typeCast(type, 'oid'), value],
				row_format: 'COERCE_EXPLICIT_CALL',
			},
		},
		'text',
	);
}

function malformed(column: PayloadColumn, shape: IncludePayloadShape): Error {
	return new Error(
		`Include '${shape.path}' returned column '${column.publicKey}' in an unexpected form.`,
	);
}

function splitTypedCell(
	cell: unknown,
	column: PayloadColumn,
	shape: IncludePayloadShape,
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

/** The includes whose rows travel as JSON and hold values to read. */
export function includedValueShapes(
	shapes: readonly IncludePayloadShape[] | undefined,
): readonly IncludePayloadShape[] | undefined {
	const read = shapes?.filter(
		(shape) =>
			(shape.strategy === 'json_agg' || shape.strategy === 'cte') &&
			hasReads(shape),
	);
	return read?.length ? read : undefined;
}

/**
 * Give each value of the included rows the value that a direct select returns.
 * `payloadOf` returns the parsed JSON of a position that is still unparsed.
 */
export function readIncludedValues(
	rows: readonly unknown[][],
	fields: readonly FieldDef[],
	shapes: readonly IncludePayloadShape[],
	parserOf: TextParserOf,
	payloadOf: (cell: unknown, position: number) => unknown = (cell) => cell,
): readonly number[] {
	const readers = new Map<
		PayloadColumn,
		Map<number, (text: string) => unknown>
	>();
	const readerOf = (
		column: PayloadColumn,
		shape: IncludePayloadShape,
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
							`The parser of type ${typeOid} failed on column '${column.publicKey}' of include '${shape.path}'.`,
							{ cause },
						);
					}
				}
				return conversion === undefined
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
	for (const shape of shapes) {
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
	return positions;
}

/**
 * Replace each typed value of the included rows by its text, for a tool that
 * runs the compiled SQL on its own connection and shows the rows.
 */
export function showIncludedValues(
	rows: readonly Record<string, unknown>[],
	shapes: readonly IncludePayloadShape[] | undefined,
): void {
	const read: ReadColumn = (cell, column, shape) =>
		column.typedCell === undefined
			? cell
			: splitTypedCell(cell, column, shape).text;
	for (const shape of includedValueShapes(shapes) ?? [])
		for (const row of rows)
			if (Object.hasOwn(row, shape.outputLabel))
				row[shape.outputLabel] = readPayload(
					row[shape.outputLabel],
					shape,
					read,
				);
}
