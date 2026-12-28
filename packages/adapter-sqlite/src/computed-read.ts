import {
	binaryExpr,
	type CompilerDialect,
	queryLocal,
	sqlColumnRef,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ExpressionIntent, ResolvedRhs } from '@dbsp/types';
import {
	type ColumnLookup,
	outputName,
	referenceFields,
} from './aggregate-read.js';
import { classifySqliteColumn } from './values/column-type.js';
import { isWellFormedText } from './values/json.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type ScalarType = 'integer' | 'text' | 'boolean' | 'null';
type Scalar = { readonly node: SqlNode; readonly type: ScalarType };

export function isInt32CountCast(expression: ExpressionIntent): boolean {
	if (expression.kind !== 'cast' || expression.typeName !== 'int') return false;
	const argument = expression.expr;
	return (
		(argument.kind === 'aggregate' && argument.function === 'count') ||
		(argument.kind === 'customFn' && argument.name === 'count')
	);
}

export function isComputedReadIntent(expression: ExpressionIntent): boolean {
	switch (expression.kind) {
		case 'case':
			return true;
		case 'customOp':
		case 'arithmetic':
			return expression.operator === '+' || expression.operator === '-';
		case 'customFn':
			return expression.name === 'mod';
		case 'cast':
			return isInt32CountCast(expression);
		default:
			return false;
	}
}

export function hasResolvedComputedValue(
	expression: ResolvedRhs | undefined,
): boolean {
	if (expression?.kind === 'case') return true;
	if (expression?.kind === 'call') return expression.name === 'mod';
	return (
		expression?.kind === 'operator' &&
		(expression.operator === '+' ||
			expression.operator === '-' ||
			expression.operands.some(hasResolvedComputedValue))
	);
}

function refuse(reason: string): never {
	throw new InvalidOperationError('SQLite computed read', reason);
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
		outputName(typeName.names[0]) === 'int'
	);
}

function operator(node: SqlNode): string | undefined {
	return 'A_Expr' in node && node.A_Expr.name?.length === 1
		? outputName(node.A_Expr.name[0])
		: undefined;
}

function hasComputedNode(node: SqlNode | undefined): boolean {
	if (!node) return false;
	if ('CaseExpr' in node || callName(node) === 'mod' || countCast(node))
		return true;
	return (
		'A_Expr' in node &&
		(operator(node) === '+' ||
			operator(node) === '-' ||
			hasComputedNode(node.A_Expr.lexpr) ||
			hasComputedNode(node.A_Expr.rexpr))
	);
}

function int32(value: unknown): value is number | bigint {
	if (typeof value === 'number' && !Number.isInteger(value)) return false;
	return (
		(typeof value === 'number' || typeof value === 'bigint') &&
		value >= -2147483648 &&
		value <= 2147483647
	);
}

function literalValue(node: SqlNode | undefined): unknown {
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

export function sqliteComputedRead(
	column: ColumnLookup,
	rootQualifier: string,
	parameters: unknown[],
	checkGrouped?: (name: string, qualifier?: string) => void,
) {
	const encoded = new Map<number, bigint>();

	function lowerPredicate(node: SqlNode): SqlNode {
		if ('BoolExpr' in node && node.BoolExpr.args)
			return {
				BoolExpr: {
					...node.BoolExpr,
					args: node.BoolExpr.args.map(lowerPredicate),
				},
			};
		if (
			'NullTest' in node &&
			node.NullTest.arg &&
			hasComputedNode(node.NullTest.arg)
		)
			return {
				NullTest: { ...node.NullTest, arg: lower(node.NullTest.arg).node },
			};
		return hasComputedNode(node) ? lower(node).node : node;
	}

	function lower(node: SqlNode): Scalar {
		const fields = referenceFields(node);
		const name = outputName(fields?.at(-1));
		if (name !== undefined) {
			const qualifier = outputName(fields?.at(-2));
			checkGrouped?.(name, qualifier);
			const declaration = column(name, qualifier).column;
			const type = classifySqliteColumn(declaration);
			const reference = sqlColumnRef(
				queryLocal(declaration.name),
				queryLocal(qualifier ?? rootQualifier),
			);
			if (type.kind === 'integer' && type.bits === 32)
				return { node: reference, type: 'integer' };
			if (type.kind === 'text' || type.kind === 'boolean')
				return { node: reference, type: type.kind };
			return refuse('Use a declared int32 or text column in this expression.');
		}
		if ('Integer' in node || 'A_Const' in node || 'ParamRef' in node) {
			const number = 'ParamRef' in node ? node.ParamRef.number : undefined;
			const value =
				number === undefined ? literalValue(node) : parameters[number - 1];
			if (int32(value)) {
				if (number !== undefined) encoded.set(number - 1, BigInt(value));
				return { node, type: 'integer' };
			}
			if (typeof value === 'boolean') {
				if (number !== undefined) encoded.set(number - 1, value ? 1n : 0n);
				return { node, type: 'boolean' };
			}
			if (value === null) return { node, type: 'null' };
			if (typeof value === 'string' && isWellFormedText(value))
				return { node, type: 'text' };
			return refuse(
				'Use an exact signed 32-bit integer, text or NULL in this expression.',
			);
		}
		if ('CaseExpr' in node) {
			let family: 'integer' | 'text' | undefined;
			const branch = (value: SqlNode) => {
				const result = lower(value);
				if (result.type === 'null') return result.node;
				if (result.type === 'boolean' || (family && result.type !== family))
					return refuse(
						'Use one result type, int32 or text, across all CASE branches.',
					);
				family = result.type;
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
			if (!family)
				return refuse(
					'Give at least one CASE branch a non-NULL int32 or text result.',
				);
			return {
				node: {
					CaseExpr: { ...node.CaseExpr, args, ...(defresult && { defresult }) },
				},
				type: family,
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
			if (argument.type !== 'integer')
				return refuse('Use an int32 operand with mod().');
			return { node: binaryExpr('%', argument.node, divisor), type: 'integer' };
		}
		if ('A_Expr' in node && node.A_Expr.lexpr && node.A_Expr.rexpr) {
			const { kind } = node.A_Expr;
			const name = operator(node);
			if (kind !== 'AEXPR_OP' && kind !== 'AEXPR_DISTINCT')
				return refuse('Use a scalar comparison, addition or subtraction.');
			const left = lower(node.A_Expr.lexpr);
			const right = lower(node.A_Expr.rexpr);
			const type = left.type === 'null' ? right.type : left.type;
			if (name === '+' || name === '-') {
				if (
					type !== 'integer' ||
					(right.type !== 'integer' && right.type !== 'null')
				)
					return refuse('Use int32 operands with addition and subtraction.');
				return {
					node: binaryExpr(name, left.node, right.node),
					type: 'integer',
				};
			}
			if (
				name === undefined ||
				!['=', '<>', '!=', '<', '>', '<=', '>='].includes(name) ||
				(left.type !== 'null' &&
					right.type !== 'null' &&
					left.type !== right.type)
			)
				return refuse(
					'Compare an int32 expression with an int32 value, or a text expression with text.',
				);
			return {
				node: {
					A_Expr: { ...node.A_Expr, lexpr: left.node, rexpr: right.node },
				},
				type: 'boolean',
			};
		}
		return refuse(
			'Read the input columns and compute this expression in your application.',
		);
	}

	function output(
		node: SqlNode | undefined,
		projected = true,
	): { node: SqlNode; type: 'integer' | 'text'; name: string } | undefined {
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
		if (result.type !== 'integer' && result.type !== 'text')
			return refuse('Select a computed int32 or text value.');
		return {
			node: result.node,
			type: result.type,
			name: 'CaseExpr' in node ? 'case' : (callName(node) ?? '?column?'),
		};
	}

	return {
		output,
		predicate: lowerPredicate,
		bind() {
			for (const [index, value] of encoded) parameters[index] = value;
		},
	};
}
