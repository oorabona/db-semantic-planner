import {
	binaryExpr,
	type CompilerDialect,
	funcCall,
	integerNode,
	queryLocal,
	sqlColumnRef,
	stringConstNode,
	typeCast,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR, ExpressionIntent, ResolvedRhs } from '@dbsp/types';
import {
	type ColumnLookup,
	outputName,
	referenceFields,
	sqliteAggregate,
} from './aggregate-read.js';
import { compareSqliteDecimals } from './decimal-read.js';
import { sqliteInt32Result } from './dialect.js';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeDecimal } from './values/decimal.js';
import { encodeInteger } from './values/encode.js';
import { isWellFormedText } from './values/json.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type ScalarFamily = 'integer' | 'text' | 'boolean';
type IntegerBits = Parameters<typeof encodeInteger>[1];
type Scalar = {
	readonly node: SqlNode;
	readonly type: ScalarFamily | 'null';
	/** Integer width established in SQL, independent of bound values. */
	readonly integerBits?: IntegerBits;
};

const comparisons = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const arithmetic = new Set(['+', '-', '*']);
const computedFunctions = new Set([
	'mod',
	'coalesce',
	'nullif',
	'lower',
	'upper',
]);

export function checkedInt32Arithmetic(
	operator: string,
	left: SqlNode,
	right: SqlNode,
): SqlNode {
	return funcCall(sqliteInt32Result, [binaryExpr(operator, left, right)]);
}

export function isComputedReadFunction(name: string | undefined): boolean {
	return name !== undefined && computedFunctions.has(name);
}

export function isInt32CountCast(expression: ExpressionIntent): boolean {
	if (
		expression.kind !== 'cast' ||
		expression.typeName.trim().toLowerCase() !== 'int'
	)
		return false;
	const argument = expression.expr;
	return (
		(argument.kind === 'aggregate' && argument.function === 'count') ||
		(argument.kind === 'customFn' && argument.name === 'count')
	);
}

export function isComputedReadIntent(expression: ExpressionIntent): boolean {
	switch (expression.kind) {
		case 'case':
		case 'coalesce':
			return true;
		case 'customOp':
		case 'arithmetic':
			return arithmetic.has(expression.operator);
		case 'customFn':
			return isComputedReadFunction(expression.name);
		case 'cast':
			return isInt32CountCast(expression);
		default:
			return false;
	}
}

export function hasResolvedComputedValue(
	expression: ResolvedRhs | undefined,
	isInt32Reference: (value: ResolvedRhs) => boolean,
): boolean {
	if (expression?.kind === 'case') return true;
	if (expression?.kind === 'call')
		return isComputedReadFunction(expression.name);
	return (
		expression?.kind === 'operator' &&
		(arithmetic.has(expression.operator) ||
			(comparisons.has(expression.operator) &&
				expression.operands.some(
					(operand) =>
						(operand.kind === 'literal' && int32(operand.value)) ||
						isInt32Reference(operand),
				) &&
				expression.operands.every(
					(operand) =>
						operand.kind === 'literal' ||
						operand.kind === 'parameter' ||
						isInt32Reference(operand),
				)) ||
			expression.operands.some((operand) =>
				hasResolvedComputedValue(operand, isInt32Reference),
			))
	);
}

function refuse(reason: string): never {
	throw new InvalidOperationError('SQLite computed read', reason);
}

function commonFamily(
	values: readonly Scalar[],
	message: string,
): ScalarFamily | undefined {
	const type = values.find((value) => value.type !== 'null')?.type;
	if (type === undefined || type === 'null') return;
	if (
		values.some(
			(value) =>
				(value.type !== 'null' && value.type !== type) ||
				(value.integerBits !== undefined && value.integerBits !== 32),
		)
	)
		return refuse(message);
	return type;
}

function hasTypedBoolean(values: readonly Scalar[]): boolean {
	return values.some(
		({ node, type }) => type === 'boolean' && !('ParamRef' in node),
	);
}

function callName(node: SqlNode): string | undefined {
	if (!('FuncCall' in node) || node.FuncCall.funcname?.length !== 1) return;
	return outputName(node.FuncCall.funcname[0]);
}

function countCast(node: SqlNode): boolean {
	if (!('TypeCast' in node)) return false;
	const { arg, typeName } = node.TypeCast;
	return (
		arg !== undefined &&
		callName(arg) === 'count' &&
		typeName?.names?.length === 1 &&
		outputName(typeName.names[0])?.toLowerCase() === 'int'
	);
}

function operator(node: SqlNode): string | undefined {
	return 'A_Expr' in node && node.A_Expr.name?.length === 1
		? outputName(node.A_Expr.name[0])
		: undefined;
}

function hasComputedNode(node: SqlNode | undefined): boolean {
	if (!node) return false;
	if (
		'CaseExpr' in node ||
		'CoalesceExpr' in node ||
		isComputedReadFunction(callName(node)) ||
		countCast(node)
	)
		return true;
	const name = operator(node);
	return (
		'A_Expr' in node &&
		((name !== undefined && arithmetic.has(name)) ||
			hasComputedNode(node.A_Expr.lexpr) ||
			hasComputedNode(node.A_Expr.rexpr))
	);
}

function int32(value: unknown): value is number | bigint {
	return (
		(typeof value === 'number' || typeof value === 'bigint') &&
		encodeInteger(value, 32) !== undefined
	);
}

export function literalValue(node: SqlNode | undefined): unknown {
	if (!node) return undefined;
	if ('Integer' in node) return node.Integer.ival ?? 0;
	if (!('A_Const' in node)) return undefined;
	const value = node.A_Const;
	if (value.isnull) return null;
	if (value.ival) return value.ival.ival ?? 0;
	if (value.sval) return value.sval.sval ?? '';
	if (value.boolval) return value.boolval.boolval ?? false;
	return undefined;
}

export function sqliteProjectedLiteral(node: SqlNode | undefined):
	| {
			readonly node: SqlNode;
			readonly type: ScalarFamily | 'bigint' | 'decimal' | 'null';
	  }
	| undefined {
	if (!node) return;
	const value = literalValue(node);
	if (value === null) return { node, type: 'null' };
	if (typeof value === 'boolean') return { node, type: 'boolean' };
	if (typeof value === 'string') {
		if (!isWellFormedText(value))
			return refuse(
				'Use a projected text literal without NUL or unpaired surrogates.',
			);
		return { node, type: 'text' };
	}
	const digits =
		'Float' in node
			? node.Float.fval
			: 'A_Const' in node && node.A_Const.fval
				? node.A_Const.fval.fval
				: typeof value === 'number'
					? String(value)
					: undefined;
	if (digits === undefined) return;
	// Classify the digits emitted by the shared compiler, including for fluent
	// numbers. Converting the original JavaScript number to bigint can change them.
	const integer = encodeInteger(digits, 64);
	if (integer !== undefined) {
		if (int32(integer))
			return { node: integerNode(Number(integer)), type: 'integer' };
		return { node: { Float: { fval: String(integer) } }, type: 'bigint' };
	}
	const decimal = encodeDecimal(digits, undefined, undefined);
	if (decimal === undefined)
		return refuse(
			'Use a projected numeric literal in the PostgreSQL numeric domain.',
		);
	return { node: stringConstNode(decimal), type: 'decimal' };
}

/** PostgreSQL gives integer literals their own type, independent of the other operand. */
function comparisonLiteralBits(value: unknown): IntegerBits | undefined {
	if (int32(value)) return 32;
	if (
		(typeof value === 'number' || typeof value === 'bigint') &&
		encodeInteger(value, 64) !== undefined
	)
		return 64;
}

export function sqliteComputedRead(
	column: ColumnLookup,
	rootQualifier: string,
	parameters: unknown[],
	checkGrouped?: (name: string, qualifier?: string) => void,
	options: {
		readonly allowAggregateOperands?: boolean;
		readonly localPredicate?: boolean;
		readonly isJsonText?: (node: SqlNode) => boolean;
	} = {},
) {
	const encoded = new Map<number, bigint>();

	function readReference(node: SqlNode | undefined) {
		const fields = referenceFields(node);
		const name = outputName(fields?.at(-1));
		if (name === undefined) return;
		const qualifier = outputName(fields?.at(-2));
		return { name, qualifier, declaration: column(name, qualifier).column };
	}

	function isInt32Reference(node: SqlNode | undefined): boolean {
		const qualifier = outputName(referenceFields(node)?.at(-2));
		if (
			options.localPredicate &&
			qualifier !== undefined &&
			qualifier !== rootQualifier
		)
			return false;
		const reference = readReference(node);
		if (!reference) return false;
		const type = classifySqliteColumn(reference.declaration);
		return type.kind === 'integer' && type.bits === 32;
	}

	function isDirectInt32Comparison(node: SqlNode | undefined): boolean {
		if (!node || !('A_Expr' in node)) return false;
		const name = operator(node);
		if (!name || !comparisons.has(name)) return false;
		const { lexpr, rexpr } = node.A_Expr;
		const typed = (operand: SqlNode | undefined) =>
			int32(literalValue(operand)) || isInt32Reference(operand);
		const scalar = (operand: SqlNode | undefined) =>
			operand !== undefined &&
			('ParamRef' in operand ||
				'Integer' in operand ||
				'Float' in operand ||
				'A_Const' in operand ||
				isInt32Reference(operand));
		return (typed(lexpr) && scalar(rexpr)) || (typed(rexpr) && scalar(lexpr));
	}

	function needsTypedComparison(node: SqlNode | undefined): boolean {
		if (!node || !('A_Expr' in node)) return false;
		const name = operator(node);
		if (!name || !comparisons.has(name)) return false;
		return (
			isDirectInt32Comparison(node) ||
			needsTypedComparison(node.A_Expr.lexpr) ||
			needsTypedComparison(node.A_Expr.rexpr)
		);
	}

	function needsLowering(node: SqlNode): boolean {
		return hasComputedNode(node) || needsTypedComparison(node);
	}

	function parameterOrLiteral(node: SqlNode): unknown {
		const number = 'ParamRef' in node ? node.ParamRef.number : undefined;
		return number === undefined ? literalValue(node) : parameters[number - 1];
	}

	function bindComparedInteger(
		operand: Scalar,
		bits: IntegerBits | undefined,
	): void {
		if (
			operand.type !== 'integer' ||
			!('ParamRef' in operand.node) ||
			bits === undefined
		)
			return;
		const number = operand.node.ParamRef.number;
		if (number === undefined) return;
		const integer = encodeInteger(parameters[number - 1], bits);
		if (integer === undefined)
			refuse(
				`Use an exact signed ${bits}-bit integer parameter for this comparison.`,
			);
		encoded.set(number - 1, integer);
	}

	function lowerPredicate(
		node: SqlNode,
		checkMixedDecimal?: (column: ColumnIR) => void,
	): SqlNode {
		if ('BoolExpr' in node && node.BoolExpr.args)
			return {
				BoolExpr: {
					...node.BoolExpr,
					args: node.BoolExpr.args.map((arg) =>
						lowerPredicate(arg, checkMixedDecimal),
					),
				},
			};
		if ('BooleanTest' in node && node.BooleanTest.arg)
			return {
				BooleanTest: {
					...node.BooleanTest,
					arg: lowerPredicate(node.BooleanTest.arg, checkMixedDecimal),
				},
			};
		if (
			'NullTest' in node &&
			node.NullTest.arg &&
			needsLowering(node.NullTest.arg)
		)
			return {
				NullTest: { ...node.NullTest, arg: lower(node.NullTest.arg).node },
			};
		if (
			checkMixedDecimal &&
			'A_Expr' in node &&
			node.A_Expr.kind === 'AEXPR_OP'
		) {
			const { lexpr, rexpr } = node.A_Expr;
			const name = operator(node);
			if (
				name !== undefined &&
				comparisons.has(name) &&
				rexpr &&
				hasComputedNode(rexpr)
			) {
				const source = readReference(lexpr);
				if (
					source &&
					classifySqliteColumn(source.declaration).kind === 'decimal'
				) {
					checkMixedDecimal(source.declaration);
					const right = lower(rexpr);
					if (right.type !== 'integer' || right.integerBits !== 32)
						return refuse(
							'Compare a decimal column with an int32 computation.',
						);
					const left = sqlColumnRef(
						queryLocal(source.declaration.name),
						queryLocal(source.qualifier ?? rootQualifier),
					);
					const predicate = compareSqliteDecimals(
						name,
						left,
						typeCast(right.node, 'text'),
					);
					if (!predicate) throw new Error('Missing SQLite decimal comparison.');
					return predicate;
				}
			}
		}
		const lowered = needsLowering(node) ? lower(node).node : node;
		if (
			'A_Expr' in lowered &&
			lowered.A_Expr.kind === 'AEXPR_OP' &&
			operator(lowered) === '='
		) {
			const { lexpr, rexpr } = lowered.A_Expr;
			// Use AND only in predicate position, where its precedence is preserved.
			if (
				lexpr &&
				rexpr &&
				((isDirectInt32Comparison(lexpr) &&
					parameterOrLiteral(rexpr) === true) ||
					(isDirectInt32Comparison(rexpr) &&
						parameterOrLiteral(lexpr) === true))
			)
				return { BoolExpr: { boolop: 'AND_EXPR', args: [lexpr, rexpr] } };
		}
		return lowered;
	}

	function lower(node: SqlNode, comparison = false): Scalar {
		if (options.isJsonText?.(node)) return { node, type: 'text' };
		const source = readReference(node);
		if (source) {
			const { name, qualifier, declaration } = source;
			checkGrouped?.(name, qualifier);
			const type = classifySqliteColumn(declaration);
			const reference = sqlColumnRef(
				queryLocal(declaration.name),
				queryLocal(qualifier ?? rootQualifier),
			);
			if (type.kind === 'integer' && (comparison || type.bits === 32))
				return {
					node: reference,
					type: 'integer',
					integerBits: type.bits,
				};
			if (type.kind === 'text' || type.kind === 'boolean')
				return { node: reference, type: type.kind };
			return refuse(
				'Use a declared int32, text or Boolean column in this expression.',
			);
		}
		if (
			'Integer' in node ||
			'Float' in node ||
			'A_Const' in node ||
			'ParamRef' in node
		) {
			const number = 'ParamRef' in node ? node.ParamRef.number : undefined;
			const value = parameterOrLiteral(node);
			if (comparison) {
				if (
					number !== undefined &&
					(typeof value === 'number' || typeof value === 'bigint')
				)
					return { node, type: 'integer' };
				const integerBits = comparisonLiteralBits(value);
				if (number === undefined && integerBits !== undefined)
					return { node, type: 'integer', integerBits };
			}
			if (int32(value)) {
				if (number !== undefined) encoded.set(number - 1, BigInt(value));
				return {
					node,
					type: 'integer',
					...(number === undefined && { integerBits: 32 }),
				};
			}
			if (typeof value === 'boolean') {
				if (number !== undefined) encoded.set(number - 1, value ? 1n : 0n);
				return { node, type: 'boolean' };
			}
			if (value === null) return { node, type: 'null' };
			if (typeof value === 'string' && isWellFormedText(value))
				return { node, type: 'text' };
			return refuse(
				'Use an exact signed 32-bit integer, text, Boolean or NULL in this expression.',
			);
		}
		if ('CaseExpr' in node) {
			const values: Scalar[] = [];
			const branch = (value: SqlNode) => {
				const result = lower(value);
				values.push(result);
				return result.node;
			};
			const args = (node.CaseExpr.args ?? []).map((parameter) => {
				if (
					!('CaseWhen' in parameter) ||
					!parameter.CaseWhen.expr ||
					!parameter.CaseWhen.result
				)
					return refuse('Use a condition and result in each CASE branch.');
				return {
					CaseWhen: {
						...parameter.CaseWhen,
						expr: lowerPredicate(parameter.CaseWhen.expr),
						result: branch(parameter.CaseWhen.result),
					},
				};
			});
			const defresult =
				node.CaseExpr.defresult && branch(node.CaseExpr.defresult);
			const type = commonFamily(
				values,
				'Use one result type, int32, text or Boolean, across all CASE branches.',
			);
			if (!type)
				return refuse(
					'Give at least one CASE branch a non-NULL int32, text or Boolean result.',
				);
			if (
				type === 'integer' &&
				!values.some(({ integerBits }) => integerBits === 32)
			)
				return refuse(
					'Give a numeric CASE one branch with an int32 column or literal.',
				);
			if (type === 'boolean' && !hasTypedBoolean(values))
				return refuse(
					'Give a Boolean CASE one branch with a Boolean column or SQL literal.',
				);
			return {
				node: {
					CaseExpr: { ...node.CaseExpr, args, ...(defresult && { defresult }) },
				},
				type,
				...(type === 'integer' && { integerBits: 32 }),
			};
		}
		if ('FuncCall' in node && callName(node) === 'mod') {
			const [value, divisor] = node.FuncCall.args ?? [];
			const division = literalValue(divisor);
			if (
				!value ||
				divisor === undefined ||
				node.FuncCall.args?.length !== 2 ||
				node.FuncCall.agg_distinct ||
				node.FuncCall.agg_filter ||
				node.FuncCall.agg_order?.length ||
				node.FuncCall.over ||
				!int32(division) ||
				division === 0
			)
				return refuse(
					'Use mod(value, divisor) with a nonzero signed 32-bit integer literal divisor.',
				);
			const argument = lower(value);
			if (argument.type !== 'integer' || (argument.integerBits ?? 32) !== 32)
				return refuse('Use an int32 operand with mod().');
			return {
				node: binaryExpr('%', argument.node, divisor),
				type: 'integer',
				integerBits: 32,
			};
		}
		const name = 'CoalesceExpr' in node ? 'coalesce' : callName(node);
		if (
			name === 'coalesce' ||
			name === 'nullif' ||
			name === 'lower' ||
			name === 'upper'
		) {
			const call = 'FuncCall' in node ? node.FuncCall : undefined;
			const args =
				('CoalesceExpr' in node ? node.CoalesceExpr.args : call?.args) ?? [];
			if (
				call?.agg_star ||
				call?.agg_distinct ||
				call?.agg_filter ||
				call?.agg_order?.length ||
				call?.over
			)
				return refuse(`Use ${name}() without aggregate or window modifiers.`);
			if (name === 'lower' || name === 'upper') {
				const [argument] = args;
				if (!argument || args.length !== 1)
					return refuse(`Use one text argument with ${name}().`);
				const value = lower(argument);
				if (value.type !== 'text' && value.type !== 'null')
					return refuse(`Use one text argument with ${name}().`);
				return { node: funcCall(name, [value.node]), type: 'text' };
			}
			if (name === 'coalesce' ? args.length === 0 : args.length !== 2)
				return refuse(
					name === 'coalesce'
						? 'Give coalesce() at least one argument.'
						: 'Give nullif() exactly two arguments.',
				);
			const values = args.map((arg) => lower(arg));
			const type =
				commonFamily(
					values,
					`Use one type, int32, text or Boolean, across the arguments to ${name}().`,
				) ?? 'text';
			if (
				type === 'integer' &&
				!values.some(({ integerBits }) => integerBits === 32)
			)
				return refuse(
					`Use an int32 column or literal in ${name}() to type its numeric arguments.`,
				);
			if (type === 'boolean' && !hasTypedBoolean(values))
				return refuse(
					`Use a Boolean column or SQL literal in ${name}() to type its Boolean arguments.`,
				);
			const [first] = values;
			return {
				node:
					first && values.length === 1
						? first.node
						: funcCall(
								name,
								values.map(({ node }) => node),
							),
				type,
				...(type === 'integer' && { integerBits: 32 }),
			};
		}
		if (options.allowAggregateOperands) {
			const aggregate = sqliteAggregate(node, column);
			if (aggregate) {
				const type = classifySqliteColumn(aggregate.result);
				if (type.kind === 'integer')
					return {
						node: aggregate.node,
						type: 'integer',
						integerBits: type.bits,
					};
				if (type.kind === 'text') return { node: aggregate.node, type: 'text' };
				return refuse(
					'Compare a computed value with an aggregate of the same supported type.',
				);
			}
		}
		if ('A_Expr' in node && node.A_Expr.lexpr && node.A_Expr.rexpr) {
			const { kind, lexpr, rexpr } = node.A_Expr;
			const name = operator(node);
			if (kind !== 'AEXPR_OP' && kind !== 'AEXPR_DISTINCT')
				return refuse(
					'Use a scalar comparison, addition, subtraction or multiplication.',
				);
			const comparing = name !== undefined && comparisons.has(name);
			const left = lower(lexpr, comparing);
			const right = lower(rexpr, comparing);
			const type = left.type === 'null' ? right.type : left.type;
			if (name !== undefined && arithmetic.has(name)) {
				if (
					type !== 'integer' ||
					(right.type !== 'integer' && right.type !== 'null') ||
					(left.integerBits ?? 32) !== 32 ||
					(right.integerBits ?? 32) !== 32
				)
					return refuse(
						'Use int32 operands with addition, subtraction or multiplication.',
					);
				if (left.integerBits === undefined && right.integerBits === undefined)
					return refuse(
						'Use an int32 column or literal when adding, subtracting or multiplying bound values.',
					);
				return {
					node: checkedInt32Arithmetic(name, left.node, right.node),
					type: 'integer',
					integerBits: 32,
				};
			}
			if (
				!comparing ||
				(left.type !== 'null' &&
					right.type !== 'null' &&
					left.type !== right.type)
			)
				return refuse(
					'Compare integer values with integers, or text expressions with text.',
				);
			if (
				type === 'integer' &&
				left.integerBits === undefined &&
				right.integerBits === undefined
			)
				return refuse(
					'Use a typed integer expression or literal in a numeric comparison.',
				);
			bindComparedInteger(left, right.integerBits);
			bindComparedInteger(right, left.integerBits);
			return {
				node: {
					A_Expr: { ...node.A_Expr, lexpr: left.node, rexpr: right.node },
				},
				type: 'boolean',
			};
		}
		return refuse(
			'Read the input columns and compute this expression in your application. Apply any resulting filters or sorting before pagination.',
		);
	}

	function output(
		node: SqlNode | undefined,
		projected = true,
	): { node: SqlNode; type: ScalarFamily; name: string } | undefined {
		if (!node || !hasComputedNode(node)) return;
		if ('TypeCast' in node && countCast(node)) {
			if (!projected)
				return refuse('Project the COUNT cast and order by its alias.');
			const argument = node.TypeCast.arg;
			if (!argument || !('FuncCall' in argument)) return;
			const call = argument.FuncCall;
			const [value] = call.args ?? [];
			const fields = referenceFields(value);
			const star =
				fields?.length === 1 &&
				fields[0] !== undefined &&
				'A_Star' in fields[0];
			if (
				call.agg_distinct ||
				call.agg_filter ||
				call.agg_order?.length ||
				call.over ||
				(call.agg_star
					? call.args?.length
					: call.args?.length !== 1 || (!star && literalValue(value) !== 1))
			)
				return refuse('Cast COUNT(*) or COUNT(1) without modifiers to int.');
			return { node, type: 'integer', name: 'count' };
		}
		const result = lower(node);
		if (
			result.type === 'null' ||
			(result.type === 'boolean' && 'A_Expr' in node)
		)
			return refuse(
				'Select a computed int32 or text value, or a typed Boolean CASE or function.',
			);
		return {
			node: result.node,
			type: result.type,
			name:
				'CaseExpr' in node
					? 'case'
					: 'CoalesceExpr' in node
						? 'coalesce'
						: (callName(node) ?? '?column?'),
		};
	}

	return {
		output,
		assignment: lower,
		predicate: lowerPredicate,
		bind() {
			for (const [index, value] of encoded) parameters[index] = value;
		},
	};
}
