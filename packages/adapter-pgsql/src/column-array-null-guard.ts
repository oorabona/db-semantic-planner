import type { FuncCall, Node } from '@pgsql/types';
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
	captureNativeArrayParameter,
	hasCustomPostgresSerializer,
} from './compiled-parameter-capture.js';
import {
	arrayAssignmentBaseType,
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

const nativeCallSlots = new Map<string, readonly number[]>([
	['array_cat', [0, 1]],
	['array_append', [0]],
	['array_prepend', [1]],
]);

function nativeCallArguments(call: FuncCall):
	| {
			name: string;
			arguments: Node[];
	  }
	| undefined {
	const parts = call.funcname?.map((node) =>
		'String' in node ? node.String.sval : undefined,
	);
	if (
		parts?.length !== 1 &&
		!(parts?.length === 2 && parts[0] === 'pg_catalog')
	)
		return undefined;
	const name = parts.at(-1);
	const slots = name === undefined ? undefined : nativeCallSlots.get(name);
	if (name === undefined || slots === undefined || call.args?.length !== 2)
		return undefined;
	if (call.args.some((arg) => 'NamedArgExpr' in arg)) return undefined;
	return { name, arguments: slots.map((slot) => call.args![slot]!) };
}

function nativeArrayParameter(param: Node): Node {
	const type = funcCall(['pg_catalog', 'pg_typeof'], [param]);
	const pgType = queryLocal('pg_type');
	return {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(integerNode(1))],
				from: [sqlRangeVar(pgType, undefined, queryLocal('pg_catalog'))],
				where: andExpr(
					binaryExpr(
						['pg_catalog', '='],
						sqlColumnRef(queryLocal('oid'), pgType),
						type,
					),
					binaryExpr(
						['pg_catalog', '='],
						sqlColumnRef(queryLocal('typsubscript'), pgType),
						typeCast(
							stringConstNode('pg_catalog.array_subscript_handler'),
							'pg_catalog.regproc',
						),
					),
				),
			}),
		},
	};
}

function corruptedNativeCallInput(param: Node, positions: NullPositions): Node {
	const json = funcCall(['pg_catalog', 'to_jsonb'], [param]);
	const jsonNull = typeCast(stringConstNode('null'), 'pg_catalog.jsonb');
	const notJsonNull = (cell: Node): Node => ({
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: binaryExpr(['pg_catalog', '='], cell, jsonNull),
						result: booleanConstNode(false),
					},
				},
			],
			defresult: booleanConstNode(true),
		},
	});
	if ('coordinates' in positions) {
		return orExpr(
			...positions.coordinates.map((coordinate) =>
				notJsonNull(
					funcCall(
						['pg_catalog', 'jsonb_extract_path'],
						[
							json,
							...coordinate.map((index) => stringConstNode(String(index - 1))),
						],
					),
				),
			),
		);
	}

	const flat =
		positions.rank === 1
			? json
			: funcCall(
					['pg_catalog', 'jsonb_path_query_array'],
					[
						json,
						typeCast(
							stringConstNode(`strict $${'[*]'.repeat(positions.rank)}`),
							'pg_catalog.jsonpath',
						),
					],
				);
	const cells: Node = {
		RangeSubselect: {
			subquery: selectStmt({
				targetList: [
					sqlResTarget(
						funcCall(['pg_catalog', 'jsonb_array_elements'], [flat]),
						value,
					),
					sqlResTarget(
						funcCall(
							['pg_catalog', 'generate_series'],
							[
								integerNode(0),
								binaryExpr(
									['pg_catalog', '-'],
									funcCall(['pg_catalog', 'jsonb_array_length'], [flat]),
									integerNode(1),
								),
							],
						),
						position,
					),
				],
			}),
			alias: { aliasname: 'bound_cells' },
		},
	};
	return {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(integerNode(1))],
				from: [cells],
				where: andExpr(
					binaryExpr(
						['pg_catalog', '='],
						funcCall(
							['pg_catalog', 'get_bit'],
							[
								typeCast(
									stringConstNode(`x${positions.bitmap}`),
									'pg_catalog.varbit',
								),
								sqlColumnRef(position),
							],
						),
						integerNode(1),
					),
					notJsonNull(sqlColumnRef(value)),
				),
			}),
		},
	};
}

function checkedNativeCall(
	param: Node,
	positions: NullPositions,
	name: string,
): Node {
	// SQL may plan an OFFSET expression before execution. Keep the error arm
	// execution-only so a check in a CASE branch stays lazy even in a custom plan.
	const fail = typeCast(
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(
					`${name}: SQL NULL cells were bound as text; array_nulls must be on`,
				),
				funcCall(
					['pg_catalog', 'left'],
					[
						typeCast(
							funcCall(['pg_catalog', 'clock_timestamp'], []),
							'pg_catalog.text',
						),
						integerNode(0),
					],
				),
			],
		),
		'pg_catalog.int8',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: notExpr(nativeArrayParameter(param)),
						result: integerNode(0),
					},
				},
				{
					CaseWhen: {
						expr: notExpr(corruptedNativeCallInput(param, positions)),
						result: integerNode(0),
					},
				},
			],
			defresult: fail,
		},
	};
}

/**
 * Give Parse the authored call as a type witness before inspecting the bind.
 * PostgreSQL drops the unreachable arm before planning aggregate and window
 * evaluation. The live call and its guard therefore stay in the original
 * query and both run only if the caller selects this CASE branch.
 */
function guardedNativeArgument(call: Node, param: Node, check: Node): Node {
	const typeWitness: Node = {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: { NullTest: { arg: call, nulltesttype: 'IS_NULL' } },
						result: param,
					},
				},
			],
			defresult: param,
		},
	};
	return {
		CaseExpr: {
			args: [
				{ CaseWhen: { expr: booleanConstNode(false), result: typeWitness } },
				{
					CaseWhen: {
						expr: binaryExpr(['pg_catalog', '='], check, integerNode(0)),
						result: param,
					},
				},
			],
			defresult: nullConstNode(),
		},
	};
}

/**
 * Validate the parameters of compiler-supported native calls after PostgreSQL
 * has parsed the original expression. An OFFSET check is evaluated once per
 * SELECT. CASE branches instead validate at their own point of execution.
 */
export function guardNativeArrayCalls(ast: Node, parameters: unknown[]): Node {
	if (!('SelectStmt' in ast) || !parameters.some(Array.isArray)) return ast;
	const masks = new Map<number, NullPositions | undefined>();
	const offsets = new Map<number, Node>();
	function guardFor(param: Node, name: string): Node | undefined {
		if (!('ParamRef' in param) || param.ParamRef.number === undefined)
			return undefined;
		const slot = param.ParamRef.number - 1;
		if (!masks.has(slot)) {
			const input = parameters[slot];
			if (!Array.isArray(input)) return undefined;
			const captured = captureNativeArrayParameter(input);
			parameters[slot] = captured;
			masks.set(slot, nullPositions(captured));
		}
		const positions = masks.get(slot);
		return positions === undefined
			? undefined
			: checkedNativeCall(param, positions, name);
	}
	function addOffsets(
		offset: Node | undefined,
		additions: Iterable<Node>,
	): Node | undefined {
		for (const addition of additions) {
			offset =
				offset === undefined
					? addition
					: binaryExpr(
							['pg_catalog', '+'],
							{ CoalesceExpr: { args: [offset, integerNode(0)] } },
							addition,
						);
		}
		return offset;
	}
	function visit(value: unknown, conditional: boolean): unknown {
		if (Array.isArray(value)) {
			const children = value.map((child) => visit(child, conditional));
			return children.every((child, index) => child === value[index])
				? value
				: children;
		}
		if (value === null || typeof value !== 'object' || 'SelectStmt' in value)
			return value;
		let children: Record<string, unknown> | undefined;
		for (const [key, child] of Object.entries(value)) {
			const visited = visit(child, conditional || key === 'CaseExpr');
			if (visited !== child) {
				children ??= { ...value };
				children[key] = visited;
			}
		}
		const result = children ?? value;
		if (!('FuncCall' in value)) return result;
		const call = nativeCallArguments(value.FuncCall as FuncCall);
		if (call === undefined) return result;
		const checks = new Map<number, Node>();
		for (const param of call.arguments) {
			if (!('ParamRef' in param) || param.ParamRef.number === undefined)
				continue;
			const slot = param.ParamRef.number;
			if (!conditional && offsets.has(slot)) continue;
			const check = guardFor(param, call.name);
			if (check === undefined) continue;
			if (conditional) checks.set(slot, check);
			else offsets.set(slot, check);
		}
		if (checks.size === 0) return result;
		const func = (result as { FuncCall: FuncCall }).FuncCall;
		return {
			FuncCall: {
				...func,
				args: func.args!.map((param) => {
					const slot = 'ParamRef' in param ? param.ParamRef.number : undefined;
					const check = slot === undefined ? undefined : checks.get(slot);
					return check === undefined
						? param
						: guardedNativeArgument(value as Node, param, check);
				}),
			},
		};
	}
	const stmt = visit(ast.SelectStmt, false) as typeof ast.SelectStmt;
	if (stmt === ast.SelectStmt && offsets.size === 0) return ast;
	const offset = addOffsets(stmt.limitOffset, offsets.values());
	return {
		SelectStmt: {
			...stmt,
			...(offset === undefined ? {} : { limitOffset: offset }),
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
