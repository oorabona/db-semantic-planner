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
	typeCast,
} from './ast-helpers.js';
import {
	capturedGuardArray,
	hasCustomPostgresSerializer,
} from './compiled-parameter-capture.js';
import {
	arrayAssignmentBaseType,
	canonicalDbTypeParts,
	normalizeIdentifierForComparison,
	splitDbType,
	splitQualifiedIdentifier,
} from './db-type.js';
import { escapeCanonicalSqlLiterals } from './ddl/rendered-sql.js';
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

export type NullPositions =
	| { coordinates: number[][] }
	| { bitmap: string; rank: number };

export function nullPositions(
	values: readonly unknown[],
): NullPositions | undefined {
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
			// INTERVAL also accepts a field range without parentheses.
			if (type.modifier !== undefined || type.base.startsWith('interval ')) {
				return arg;
			}
		}
	}
	return cast;
}

function corruptedBitmapCell(array: Node, mask: string, rank: number): Node {
	const cells: Node = {
		RangeSubselect: {
			subquery: selectStmt({
				targetList: [
					sqlResTarget(funcCall(['pg_catalog', 'unnest'], [array]), value),
					sqlResTarget(
						rank === 1
							? funcCall(
									['pg_catalog', 'generate_subscripts'],
									[array, integerNode(1)],
								)
							: funcCall(
									['pg_catalog', 'generate_series'],
									[
										integerNode(1),
										funcCall(['pg_catalog', 'cardinality'], [array]),
									],
								),
						position,
					),
				],
			}),
			alias: { aliasname: 'bound_cells' },
		},
	};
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

/** Validate an already typed array argument at its original evaluation point. */
export function guardDescribedArrayArgument(
	parameter: number,
	positions: NullPositions,
	name: string,
): string {
	const array: Node = { ParamRef: { number: parameter } };
	const corrupted =
		'bitmap' in positions
			? corruptedBitmapCell(array, positions.bitmap, positions.rank)
			: positions.coordinates.length === 1
				? corruptedSubscript(array, positions.coordinates[0]!)
				: corruptedSparseCell(array, positions.coordinates);
	// A scalar subquery checks the bind on first use and reuses the result.
	// Keep the diagnostic's cast behind materialization so that planning a
	// constant, corrupt bind cannot fail an unused CASE branch or LIMIT 0.
	const check = deparse(corrupted);
	const message = deparse(
		stringConstNode(
			`${name}: SQL NULL cells were bound as text; array_nulls must be on`,
		),
	);
	return `CASE WHEN NOT (SELECT ${check}) THEN $${parameter} WHEN (WITH dbsp_array_error AS MATERIALIZED (SELECT ${message}::pg_catalog.text AS message) SELECT CAST(message AS pg_catalog.int8) FROM dbsp_array_error) OPERATOR(pg_catalog.=) 0 THEN $${parameter} ELSE NULL END`;
}

/** Preserve the bound domain type and evaluate the guard only at the assignment. */
export function guardDescribedArrayAssignment(
	parameter: number,
	positions: NullPositions,
	column: string,
): string {
	const bind: Node = { ParamRef: { number: parameter } };
	const check = escapeCanonicalSqlLiterals(
		deparse(guardArray(bind, positions, `column '${column}'`)),
	);
	return `CASE WHEN ${check} THEN $${parameter} ELSE $${parameter} END`;
}

export function guardColumnArrayNulls(
	arrays: readonly (readonly unknown[])[],
	casts: readonly Node[],
	describe: () => string,
): Node | undefined {
	const guards: Node[] = [];
	let label: string | undefined;
	for (const [index, values] of arrays.entries()) {
		if (hasCustomPostgresSerializer(values as object)) continue;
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

/** A sibling gives a bind type only when every known array type agrees. */
export function commonKnownArrayType(
	types: readonly (string | undefined)[],
): string | undefined {
	const known = types.filter(
		(type): type is string =>
			type !== undefined && isKnownNativeArrayType(type),
	);
	const first = known[0];
	return first !== undefined && known.every((type) => type === first)
		? first
		: undefined;
}

/** Keep the existing typed value while checking its bound null leaves. */
export function guardTypedArrayValue(
	value: unknown,
	cast: Node,
	label: string,
): Node {
	if (!Array.isArray(value)) return cast;
	let checkCast = cast;
	if ('TypeCast' in cast) {
		const { typeName, arg } = cast.TypeCast;
		const name = typeName?.names?.[0];
		if (arg && name && 'String' in name && name.String.sval !== undefined) {
			const baseType = arrayAssignmentBaseType(name.String.sval);
			if (baseType !== name.String.sval) checkCast = typeCast(arg, baseType);
		}
	}
	const check = guardColumnArrayNulls([value], [checkCast], () => label);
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
	if (!Array.isArray(value) || hasCustomPostgresSerializer(value)) return param;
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

/** Check a bound fallback only when its CASE arm is selected. */
export function guardArrayFamilyBranchValue(
	value: unknown,
	param: Node,
	witness: Node,
	label: string,
): Node {
	if (!Array.isArray(value) || hasCustomPostgresSerializer(value)) return param;
	const check = guardColumnArrayNulls([value], [param], () => label);
	if (check === undefined) return param;
	const typedWitness = {
		CoalesceExpr: { args: [witness, param] },
	} as Node;
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: orExpr(
							{
								NullTest: { arg: typedWitness, nulltesttype: 'IS_NULL' },
							},
							check,
						),
						result: param,
					},
				},
			],
			defresult: nullConstNode(),
		},
	};
}

/**
 * Check a bound array in PostgreSQL's own expression type. The witness assigns
 * the parameter's type before its subscript is parsed; no branch type is cast.
 * The check wraps the result, so a preceding non-null COALESCE arm cannot skip it.
 */
export function guardArrayFamilyResult(
	value: unknown,
	param: Node,
	witness: Node,
	result: Node,
	label: string,
): Node {
	if (!Array.isArray(value) || hasCustomPostgresSerializer(value))
		return result;
	const check = guardColumnArrayNulls([value], [param], () => label);
	if (check === undefined) return result;
	const typedWitness = {
		CoalesceExpr: { args: [witness, param] },
	} as Node;
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: orExpr(
							{ NullTest: { arg: typedWitness, nulltesttype: 'IS_NULL' } },
							check,
						),
						result,
					},
				},
			],
			defresult: nullConstNode(),
		},
	};
}

/** Let the complete expression resolve a local array parameter before inspecting its cells. */
export function guardArrayFamilyExpression(
	value: unknown,
	param: Node,
	result: Node,
	label: string,
): Node {
	if (!Array.isArray(value) || hasCustomPostgresSerializer(value))
		return result;
	const check = guardColumnArrayNulls([value], [param], () => label);
	if (check === undefined) return result;
	const resultAlias = queryLocal('__dbsp_array_result');
	const resultColumn = queryLocal('value');
	return {
		SubLink: {
			subLinkType: 'EXPR_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(sqlColumnRef(resultColumn, resultAlias))],
				from: [
					{
						RangeSubselect: {
							subquery: selectStmt({
								targetList: [sqlResTarget(result, resultColumn)],
							}),
							alias: { aliasname: resultAlias },
						},
					},
				],
				where: check,
			}),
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
