import type { Node } from '@pgsql/types';
import {
	andExpr,
	binaryExpr,
	booleanConstNode,
	distinctExpr,
	funcCall,
	integerNode,
	notExpr,
	nullConstNode,
	orExpr,
	selectStmt,
	sqlColumnRef,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	stringNode,
	typeCast,
} from './ast-helpers.js';
import { capturedGuardArray } from './compiled-parameter-capture.js';
import {
	batchTransportType,
	canonicalDbTypeParts,
	normalizeIdentifierForComparison,
	splitDbType,
	splitQualifiedIdentifier,
} from './db-type.js';
import { deparse } from './pgsql-deparser.js';
import { queryLocal, type SqlIdentifier } from './sql-identifier.js';

const position = queryLocal('position');
const value = queryLocal('value');
const boundArray = queryLocal('bound_array');
const cells = queryLocal('cells');

function setNullBit(mask: Buffer, index: number): void {
	const byte = Math.floor(index / 8);
	mask[byte] = mask[byte]! | (0x80 >> (index % 8));
}

type NullPositions =
	| { coordinates: number[][] }
	| { bitmap: string; rank: number };

function nullPositions(values: readonly unknown[]): NullPositions | undefined {
	const shape: number[] = [];
	const coordinates: number[][] = [];
	let ordinal = 0;
	let leafDepth: number | undefined;
	let invalid = false;
	function visit(cells: readonly unknown[], path: number[]): void {
		const depth = path.length;
		if (shape[depth] === undefined) shape[depth] = cells.length;
		else if (shape[depth] !== cells.length) invalid = true;
		for (let index = 0; index < cells.length; index++) {
			const cell = cells[index];
			path.push(index + 1);
			if (Array.isArray(cell)) {
				visit(cell, path);
				path.pop();
				continue;
			}
			if (leafDepth === undefined) leafDepth = path.length;
			else if (leafDepth !== path.length) invalid = true;
			if (cell === null || cell === undefined) {
				coordinates.push([...path]);
			}
			ordinal++;
			path.pop();
		}
	}
	visit(values, []);
	if (
		invalid ||
		leafDepth !== shape.length ||
		shape.length > 6 ||
		coordinates.length === 0
	)
		return undefined;
	const maxSubscripts = ordinal >= 32_768 ? 128 : 1;
	if (coordinates.length <= maxSubscripts) return { coordinates };
	const mask = Buffer.alloc(Math.ceil(ordinal / 8));
	let flatIndex = 0;
	function mark(cells: readonly unknown[]): void {
		for (const cell of cells) {
			if (Array.isArray(cell)) mark(cell);
			else {
				if (cell === null || cell === undefined) setNullBit(mask, flatIndex);
				flatIndex++;
			}
		}
	}
	mark(values);
	return {
		bitmap: mask
			.toString('hex')
			.slice(0, Math.ceil(ordinal / 4))
			.toUpperCase(),
		rank: shape.length,
	};
}

function decodedArray(cast: Node): Node {
	if ('TypeCast' in cast) {
		const { typeName, arg } = cast.TypeCast;
		// createTypeCastParamRef carries the validated spelling in one name node.
		// The projection establishes the array type and applies the modifier later.
		const name = typeName?.names?.[0];
		if (arg && name && 'String' in name && name.String.sval !== undefined) {
			const type = canonicalDbTypeParts(name.String.sval, 'cast');
			// Decode through the unbounded base type before the projection cast
			// applies a width modifier to the result.
			if (type.modifier !== undefined || type.base.startsWith('interval ')) {
				const transport = batchTransportType(name.String.sval);
				return transport === name.String.sval ? cast : typeCast(arg, transport);
			}
		}
	}
	return cast;
}

function corruptedBitmapCell(array: Node, mask: string, rank: number): Node {
	const from: Node = {
		RangeFunction: {
			functions: [
				{ List: { items: [funcCall(['pg_catalog', 'unnest'], [array])] } },
			],
			ordinality: true,
			alias: {
				aliasname: 'bound_cells',
				colnames: [stringNode(value), stringNode(position)],
			},
		},
	};
	const cells: Node =
		rank === 1
			? {
					RangeSubselect: {
						subquery: selectStmt({
							targetList: [
								sqlResTarget(
									funcCall(['pg_catalog', 'unnest'], [array]),
									value,
								),
								sqlResTarget(
									funcCall(
										['pg_catalog', 'generate_subscripts'],
										[array, integerNode(1)],
									),
									position,
								),
							],
						}),
						alias: { aliasname: 'bound_cells' },
					},
				}
			: from;
	const intended = funcCall(
		['pg_catalog', 'get_bit'],
		[
			typeCast(stringConstNode(`x${mask}`), 'pg_catalog.varbit'),
			binaryExpr(
				['pg_catalog', '-'],
				rank === 1
					? sqlColumnRef(position)
					: typeCast(sqlColumnRef(position), 'pg_catalog.int4'),
				integerNode(1),
			),
		],
	);
	return {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(integerNode(1))],
				from: [cells],
				where: andExpr(
					binaryExpr(['pg_catalog', '='], intended, integerNode(1)),
					distinctExpr(sqlColumnRef(value), nullConstNode()),
				),
			}),
		},
	};
}

function corruptedSubscript(array: Node, coordinate: readonly number[]): Node {
	return distinctExpr(
		{
			A_Indirection: {
				arg: array,
				indirection: coordinate.map((subscript) => ({
					A_Indices: { uidx: integerNode(subscript) },
				})),
			},
		},
		nullConstNode(),
	);
}

function corruptedSparseCell(
	array: Node,
	coordinates: readonly (readonly number[])[],
): Node {
	const projectedArray: Node = {
		RangeSubselect: {
			subquery: selectStmt({
				targetList: [sqlResTarget(array, cells)],
				offset: integerNode(0),
			}),
			alias: { aliasname: boundArray },
		},
	};
	return {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(integerNode(1))],
				from: [projectedArray],
				where: orExpr(
					...coordinates.map((coordinate) =>
						corruptedSubscript(sqlColumnRef(cells, boundArray), coordinate),
					),
				),
			}),
		},
	};
}

function guardArray(
	array: Node,
	positions: NullPositions,
	label: string,
): Node {
	const corrupted =
		'bitmap' in positions
			? corruptedBitmapCell(array, positions.bitmap, positions.rank)
			: positions.coordinates.length === 1
				? corruptedSubscript(array, positions.coordinates[0]!)
				: corruptedSparseCell(array, positions.coordinates);
	const failure = typeCast(
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(
					`${label}: SQL NULL cells were bound as text; array_nulls must be on; array length `,
				),
				funcCall(['pg_catalog', 'cardinality'], [array]),
			],
		),
		'pg_catalog.int4',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: notExpr(corrupted),
						result: booleanConstNode(true),
					},
				},
			],
			defresult: binaryExpr(['pg_catalog', '='], failure, integerNode(0)),
		},
	};
}

export function guardColumnArrayNulls(
	arrays: readonly (readonly unknown[])[],
	casts: readonly Node[],
	describe: () => string,
): Node | undefined {
	const guards: Node[] = [];
	let label: string | undefined;
	for (const [index, values] of arrays.entries()) {
		const positions = nullPositions(capturedGuardArray(values as unknown[]));
		if (positions === undefined) continue;
		label ??= describe();
		guards.push(guardArray(decodedArray(casts[index]!), positions, label));
	}
	return guards.length > 1 ? andExpr(...guards) : guards[0];
}

/** A declared array shape or an explicitly catalog-qualified array type. */
export function isKnownNativeArrayType(type: string): boolean {
	const parts = splitDbType(type);
	if (parts.isArray) return true;
	const qualified = splitQualifiedIdentifier(parts.base);
	return (
		qualified !== null &&
		normalizeIdentifierForComparison(qualified.schema) === 'pg_catalog' &&
		/^_[a-z][a-z0-9_]*$/.test(normalizeIdentifierForComparison(qualified.name))
	);
}

/** Keep the existing typed value while checking its bound null leaves. */
export function guardTypedArrayValue(
	value: unknown,
	cast: Node,
	label: string,
): Node {
	if (!Array.isArray(value)) return cast;
	const check = guardColumnArrayNulls([value], [cast], () => label);
	if (check === undefined) return cast;
	return {
		CaseExpr: {
			args: [{ CaseWhen: { expr: check, result: cast } }],
			defresult: nullConstNode(),
		},
	};
}

/** Use a known sibling's type without changing an otherwise unguarded bind. */
export function guardInferredArrayValue(
	value: unknown,
	param: Node,
	type: string,
	label: string,
): Node {
	if (!Array.isArray(value)) return param;
	const typed = typeCast(param, type);
	const check = guardColumnArrayNulls([value], [typed], () => label);
	if (check === undefined) return param;
	return {
		CaseExpr: {
			args: [{ CaseWhen: { expr: check, result: param } }],
			defresult: nullConstNode(),
		},
	};
}

export function batchMutationLabel(
	operation: 'insert into' | 'upsert into' | 'update',
	table: SqlIdentifier,
	schema: string | undefined,
): string {
	return `${operation} ${deparse(sqlRangeVar(table, undefined, schema ? queryLocal(schema) : undefined))}`;
}
