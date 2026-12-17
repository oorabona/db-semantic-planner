import type { Node } from '@pgsql/types';
import {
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
	serializedArrays: Uint8Array | undefined,
): { generatedMask?: string } | undefined {
	const isAuthored = (cell: unknown, index: number) =>
		typeof cell === 'string' &&
		((serializedArrays?.[index >>> 3] ?? 0) & (0x80 >>> (index & 7))) === 0;
	if (!values.some(isAuthored)) return undefined;
	let mask: Buffer | undefined;
	for (const [index, cell] of values.entries()) {
		if (cell == null || isAuthored(cell, index)) continue;
		mask ??= Buffer.alloc(Math.ceil(values.length / 8));
		const offset = index >>> 3;
		mask[offset] = mask[offset]! | (0x80 >>> (index & 7));
	}
	return mask === undefined
		? {}
		: { generatedMask: `x${mask.toString('hex')}` };
}

function reserveOpaqueIdentifiers(sql: string, used: Set<string>): void {
	for (const [word] of sql.toLowerCase().matchAll(/[a-z_][a-z0-9_]*/g))
		used.add(word);
	for (const opener of sql.matchAll(/\bU&"/gi)) {
		// Inspect each opener independently so a marker in a literal or comment
		// cannot consume the opening quote of a later identifier. Allow up to
		// eight characters per identifier byte, plus the closing quote.
		const start = opener.index + opener[0].length;
		const prefix = /^((?:""|[^"])*)"/.exec(
			sql.slice(start, start + 63 * 8 + 1),
		)?.[1];
		if (prefix === undefined) continue;
		const delimiters = new Set(
			Array.from(
				prefix.matchAll(
					/([^0-9a-fA-F\s'"+])(?=\1|\+[0-9a-fA-F]{6}|[0-9a-fA-F]{4})/g,
				),
				([, delimiter]) => delimiter!,
			),
		);
		for (const delimiter of delimiters) {
			const escaped = delimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const pattern = new RegExp(
				`${escaped}(?:(${escaped})|\\+([0-9a-fA-F]{6})|([0-9a-fA-F]{4}))`,
				'g',
			);
			used.add(
				prefix.replace(
					pattern,
					(
						match,
						doubled: string | undefined,
						long: string | undefined,
						short: string | undefined,
					) => {
						if (doubled !== undefined) return doubled;
						const code = Number.parseInt(long ?? short!, 16);
						return code > 0x7f ? match : String.fromCharCode(code);
					},
				),
			);
		}
	}
}

function ifElse(condition: Node, result: Node, otherwise: Node): Node {
	return choose([[condition, result]], otherwise);
}

function choose(
	arms: readonly (readonly [Node, Node])[],
	otherwise: Node,
): Node {
	return {
		CaseExpr: {
			args: arms.map(([expr, result]) => ({ CaseWhen: { expr, result } })),
			defresult: otherwise,
		},
	};
}

function targetRow(table: SqlIdentifier, schema: string | undefined): Node {
	// Quote type identifiers even when DML can leave the same names bare.
	const rowType = (schema ? [schema, table] : [table])
		.map((part) => `"${part.replace(/"/g, '""')}"`)
		.join('.');
	return typeCast(nullConstNode(), rowType);
}

function fieldOf(row: Node, column: SqlIdentifier): Node {
	return { A_Indirection: { arg: row, indirection: [stringNode(column)] } };
}

function pgType(name: string): Node {
	return typeCast(stringConstNode(name), 'pg_catalog.regtype');
}

function pgEqual(left: Node, right: Node): Node {
	return binaryExpr(['pg_catalog', '='], left, right);
}

function hasType(value: Node, type: 'json' | 'jsonb' | 'text'): Node {
	return pgEqual(
		funcCall(['pg_catalog', 'pg_typeof'], [value]),
		pgType(`pg_catalog.${type}`),
	);
}

function nativeJsonb(text: Node): Node {
	return typeCast(text, 'pg_catalog.jsonb');
}

function authoredPosition(mask: string, position: Node): Node {
	return pgEqual(
		funcCall(
			['pg_catalog', 'get_bit'],
			[
				typeCast(stringConstNode(mask), 'pg_catalog.varbit'),
				binaryExpr(['pg_catalog', '-'], position, integerNode(1)),
			],
		),
		integerNode(0),
	);
}

export function inferJsonArrayType(
	parameter: number,
	table: SqlIdentifier,
	column: SqlIdentifier,
	schema: string | undefined,
	state: CompilerState,
): Node {
	state.requiresUnnamedExecution = true;
	return ifElse(
		booleanConstNode(false),
		{ A_ArrayExpr: { elements: [fieldOf(targetRow(table, schema), column)] } },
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
	table: SqlIdentifier,
	schema: string | undefined,
): Node {
	if (!columns.some(({ json }) => json !== undefined)) {
		return selectStmt({
			targetList: columns.map(({ name, array }) =>
				sqlResTarget(funcCall(['pg_catalog', 'unnest'], [array]), name),
			),
			...(where && { where }),
		});
	}
	const source = jsonArraySource(columns, where, table, schema, []);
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
	table: SqlIdentifier,
	schema: string | undefined,
	reservedNames: readonly string[],
	expressions: readonly Node[] = [],
): {
	range: Node;
	typedValue: (index: number) => Node;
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
			reserveOpaqueIdentifiers(node.RawSQL.sql, used);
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
		typedValue(index) {
			const raw = value(index);
			if (columns[index]!.json === undefined) return raw;
			// Polymorphic conversion returns native JSONB without rendering an
			// existing JSONB value or requiring an application reverse cast.
			return typeCast(
				ifElse(
					hasType(raw, 'text'),
					nativeJsonb(typeCast(raw, 'pg_catalog.text')),
					funcCall(['pg_catalog', 'to_jsonb'], [raw]),
				),
				'jsonb',
			);
		},
		assignment(index) {
			const column = columns[index]!;
			if (column.json === undefined) return value(index);
			const raw = value(index);
			const { generatedMask } = column.json;
			const text = typeCast(raw, 'pg_catalog.text');
			const normalized = nativeJsonb(text);
			const isNull: Node = { NullTest: { arg: raw, nulltesttype: 'IS_NULL' } };
			const row = targetRow(table, schema);
			const key = stringConstNode(column.name);
			const populate = (format: 'json' | 'jsonb', object: Node) =>
				fieldOf(
					funcCall(['pg_catalog', `${format}_populate_record`], [row, object]),
					column.name,
				);
			// An array is invalid input to record population. Reject inferred
			// application types before any assignment cast can change the value.
			const refusal = populate('jsonb', nativeJsonb(stringConstNode('[]')));
			const jsonAssignment =
				generatedMask === undefined
					? raw
					: choose(
							[
								[
									orExpr(
										isNull,
										authoredPosition(
											generatedMask,
											sqlColumnRef(ordinal, input),
										),
									),
									raw,
								],
								[pgEqual(text, stringConstNode('null')), raw],
							],
							populate(
								'jsonb',
								funcCall(
									['pg_catalog', 'jsonb_build_object'],
									[key, normalized],
								),
							),
						);
			return choose(
				[
					[
						binaryExpr(
							['pg_catalog', '<>'],
							pgType('jsonb'),
							pgType('pg_catalog.jsonb'),
						),
						refusal,
					],
					[hasType(raw, 'jsonb'), raw],
					[hasType(raw, 'json'), jsonAssignment],
					[
						hasType(raw, 'text'),
						ifElse(
							isNull,
							raw,
							populate(
								'json',
								funcCall(
									['pg_catalog', 'json_build_object'],
									[key, typeCast(normalized, 'pg_catalog.text')],
								),
							),
						),
					],
				],
				refusal,
			);
		},
	};
}
