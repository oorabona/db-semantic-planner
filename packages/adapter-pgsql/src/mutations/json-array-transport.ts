import type { Node } from '@pgsql/types';
import {
	andExpr,
	binaryExpr,
	booleanConstNode,
	funcCall,
	integerNode,
	nullConstNode,
	orExpr,
	selectStmt,
	sqlColumnRef,
	sqlResTarget,
	stringConstNode,
	stringNode,
	typeCast,
} from '../ast-helpers.js';
import type { CompilerState } from '../handlers/types.js';
import { createParamRef } from '../param-ref.js';
import { queryLocal, type SqlIdentifier } from '../sql-identifier.js';

/** Use destination inference only when a column contains authored JSON text. */
export function authoredJsonPositions(
	values: readonly unknown[],
	serializedArrays: ReadonlySet<number> | undefined,
): { generatedMask?: string } | undefined {
	let hasAuthored = false;
	let mask: Buffer | undefined;
	for (const [index, cell] of values.entries()) {
		if (cell == null) continue;
		if (typeof cell === 'string' && !serializedArrays?.has(index)) {
			hasAuthored = true;
			continue;
		}
		mask ??= Buffer.alloc(Math.ceil(values.length / 8));
		const offset = index >>> 3;
		mask[offset] = mask[offset]! | (0x80 >>> (index & 7));
	}
	if (!hasAuthored) return undefined;
	return mask === undefined
		? {}
		: { generatedMask: `x${mask.toString('hex')}` };
}

function ifElse(condition: Node, result: Node, otherwise: Node): Node {
	return {
		CaseExpr: {
			args: [{ CaseWhen: { expr: condition, result } }],
			defresult: otherwise,
		},
	};
}

export function inferJsonArrayType(
	parameter: number,
	table: SqlIdentifier,
	column: SqlIdentifier,
	schema: string | undefined,
	state: CompilerState,
): Node {
	state.requiresUnnamedExecution = true;
	// This is a declared relation name in type position. Quoting even simple
	// spellings prevents type keywords such as integer from becoming built-ins.
	const rowType = (schema ? [schema, table] : [table])
		.map((part) => `"${part.replace(/"/g, '""')}"`)
		.join('.');
	const field: Node = {
		A_Indirection: {
			arg: typeCast(nullConstNode(), rowType),
			indirection: [stringNode(column)],
		},
	};
	return ifElse(
		booleanConstNode(false),
		{ A_ArrayExpr: { elements: [field] } },
		createParamRef(parameter),
	);
}

export type JsonInputColumn = {
	readonly name: SqlIdentifier;
	readonly array: Node;
	readonly json?: { readonly generatedMask?: string };
};

export function arrayInsertionSelect(
	columns: readonly JsonInputColumn[],
	where: Node | undefined,
): Node {
	if (!columns.some(({ json }) => json !== undefined)) {
		return selectStmt({
			targetList: columns.map(({ name, array }) =>
				sqlResTarget(funcCall('unnest', [array]), name),
			),
			...(where && { where }),
		});
	}
	const source = jsonArraySource(columns, where, []);
	return selectStmt({
		targetList: columns.map(({ name }, index) =>
			sqlResTarget(source.assignment(index), name),
		),
		from: [source.range],
	});
}

/** Build a private range and read lexical assignment values from it. */
export function jsonArraySource(
	columns: readonly JsonInputColumn[],
	where: Node | undefined,
	reservedNames: readonly string[],
	expressions: readonly Node[] = [],
): {
	range: Node;
	value: (index: number) => Node;
	assignment: (index: number) => Node;
} {
	const used = new Set(reservedNames);
	const visit = (node: unknown): void => {
		if (!node || typeof node !== 'object') return;
		if ('sval' in node && typeof node.sval === 'string') used.add(node.sval);
		if (
			'RawSQL' in node &&
			node.RawSQL &&
			typeof node.RawSQL === 'object' &&
			'sql' in node.RawSQL &&
			typeof node.RawSQL.sql === 'string'
		) {
			// An opaque fragment may reference a column absent from the model.
			// Conservatively reserve its identifier spellings even inside literals.
			for (const [word] of node.RawSQL.sql
				.toLowerCase()
				.matchAll(/[a-z_][a-z0-9_]*/g))
				used.add(word);
		}
		for (const child of Object.values(node)) visit(child);
	};
	for (const expression of expressions) visit(expression);
	const name = (base: string): SqlIdentifier => {
		let candidate = base;
		for (let index = 1; used.has(candidate); index++)
			candidate = `${base}_${index}`;
		used.add(candidate);
		return queryLocal(candidate);
	};
	const input = name('dbsp_array');
	const names = columns.map((_, index) => name(`dbsp_value${index}`));
	const targets = columns.map(({ array }, index) =>
		sqlResTarget(funcCall(['pg_catalog', 'unnest'], [array]), names[index]),
	);
	const ordinalColumn = columns.find(
		({ json }) => json?.generatedMask !== undefined,
	);
	const ordinal = name('dbsp_position');
	if (ordinalColumn !== undefined) {
		// All columns are transposed from the same rows. The subscript SRF
		// therefore advances in lockstep with the unnested values.
		targets.push(
			sqlResTarget(
				funcCall(
					['pg_catalog', 'generate_subscripts'],
					[ordinalColumn.array, integerNode(1)],
				),
				ordinal,
			),
		);
	}
	const range: Node = {
		RangeSubselect: {
			subquery: selectStmt({ targetList: targets, ...(where && { where }) }),
			alias: { aliasname: input },
		},
	};
	const value = (index: number) => sqlColumnRef(names[index]!, input);
	return {
		range,
		value,
		assignment(index) {
			const column = columns[index]!;
			if (column.json === undefined) return value(index);
			const raw = value(index);
			const physicalType = funcCall(['pg_catalog', 'pg_typeof'], [raw]);
			const typeIs = (type: 'json' | 'jsonb') =>
				binaryExpr(
					['pg_catalog', '='],
					physicalType,
					typeCast(stringConstNode(`pg_catalog.${type}`), 'pg_catalog.regtype'),
				);
			const { generatedMask } = column.json;
			const authored =
				generatedMask === undefined
					? typeIs('json')
					: andExpr(
							typeIs('json'),
							binaryExpr(
								['pg_catalog', '='],
								funcCall(
									['pg_catalog', 'get_bit'],
									[
										typeCast(
											stringConstNode(generatedMask),
											'pg_catalog.varbit',
										),
										binaryExpr(
											['pg_catalog', '-'],
											sqlColumnRef(ordinal, input),
											integerNode(1),
										),
									],
								),
								integerNode(0),
							),
						);
			const text = typeCast(raw, 'pg_catalog.text');
			// JSONB values are already canonical after Bind. Other destinations
			// and generated cells retain the historical JSONB normalization.
			return ifElse(
				orExpr(typeIs('jsonb'), authored),
				funcCall(['pg_catalog', 'to_json'], [raw]),
				funcCall(
					['pg_catalog', 'to_json'],
					[typeCast(text, 'pg_catalog.jsonb')],
				),
			);
		},
	};
}
