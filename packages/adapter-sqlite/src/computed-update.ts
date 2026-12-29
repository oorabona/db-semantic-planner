import {
	type CompilerDialect,
	funcCall,
	integerNode,
	stringConstNode,
	typeCast,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import {
	type ColumnLookup,
	outputName,
	referenceFields,
} from './aggregate-read.js';
import { assignSqliteColumn } from './batch-write.js';
import {
	checkedInt32Arithmetic,
	literalValue,
	sqliteComputedRead,
} from './computed-read.js';
import { sqliteBatchAssignment, sqliteDecimalArithmetic } from './dialect.js';
import {
	classifySqliteColumn,
	sqliteColumnDeclaration,
} from './values/column-type.js';
import { encodeDecimal } from './values/decimal.js';
import { encodeInteger } from './values/encode.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type NumericType = 'int16' | 'int32' | 'int64' | 'decimal';
type NumericValue = {
	node: SqlNode;
	type: NumericType | 'unknown' | 'null';
};

function invalidAssignment(column: ColumnIR, message: string): never {
	throw new InvalidOperationError(
		'SQLite assignment',
		`${column.name}: ${message}`,
	);
}

export function lowerSqliteUpdateAssignment(
	column: ColumnIR,
	expression: SqlNode,
	lookup: ColumnLookup,
	root: string,
	parameters: unknown[],
): SqlNode {
	const fields = referenceFields(expression);
	const source = outputName(fields?.at(-1));
	if (source !== undefined) {
		return assignSqliteColumn(
			column,
			lookup(source, outputName(fields?.at(-2))).column,
			expression,
			'update',
		);
	}
	const destination = classifySqliteColumn(column).kind;
	if (
		destination !== 'integer' &&
		destination !== 'text' &&
		destination !== 'decimal'
	)
		return invalidAssignment(
			column,
			'Use an integer, text or decimal assignment expression.',
		);

	const computed = sqliteComputedRead(lookup, root, parameters);
	const numericError = () =>
		invalidAssignment(
			column,
			'Use exact decimal or integer operands with addition, subtraction or multiplication.',
		);

	function contextual(
		value: NumericValue,
		type: 'int32' | 'decimal',
	): NumericValue {
		if (value.type !== 'unknown') return value;
		const node = value.node;
		const index =
			'ParamRef' in node && node.ParamRef.number !== undefined
				? node.ParamRef.number - 1
				: undefined;
		const raw = index === undefined ? literalValue(node) : parameters[index];
		if (raw === null) return { node, type: 'null' };
		const encoded =
			type === 'decimal'
				? encodeDecimal(raw, undefined, undefined)
				: encodeInteger(raw, 32);
		if (encoded === undefined) return numericError();
		if (index !== undefined) {
			parameters[index] = encoded;
			return { node, type };
		}
		return {
			node:
				typeof encoded === 'string'
					? stringConstNode(encoded)
					: integerNode(Number(encoded)),
			type,
		};
	}

	function lowerNumeric(node: SqlNode): NumericValue {
		const fields = referenceFields(node);
		const name = outputName(fields?.at(-1));
		if (name !== undefined) {
			const source = classifySqliteColumn(
				lookup(name, outputName(fields?.at(-2))).column,
			);
			if (source.kind === 'decimal') return { node, type: 'decimal' };
			if (source.kind === 'integer') return { node, type: `int${source.bits}` };
			return numericError();
		}
		if ('A_Expr' in node) {
			const { lexpr, rexpr, kind, name: operatorName } = node.A_Expr;
			const operator = outputName(operatorName?.[0]);
			if (
				kind !== 'AEXPR_OP' ||
				!lexpr ||
				!rexpr ||
				(operator !== '+' && operator !== '-' && operator !== '*')
			)
				return numericError();
			const leftOperand = lowerNumeric(lexpr);
			const rightOperand = lowerNumeric(rexpr);
			// An outer decimal calculation cannot promote a nested integer operation.
			const types = [leftOperand.type, rightOperand.type];
			const type = types.includes('decimal') ? 'decimal' : 'int32';
			if (
				type === 'int32' &&
				(types.includes('int16') ||
					types.includes('int64') ||
					!types.includes('int32'))
			)
				return numericError();
			const left = contextual(leftOperand, type);
			const right = contextual(rightOperand, type);
			if (type === 'int32')
				return {
					node: checkedInt32Arithmetic(operator, left.node, right.node),
					type,
				};
			return {
				node: funcCall(sqliteDecimalArithmetic, [
					decimalOperand(left),
					stringConstNode(operator),
					decimalOperand(right),
				]),
				type,
			};
		}
		const call =
			'CoalesceExpr' in node
				? 'coalesce'
				: 'FuncCall' in node
					? outputName(node.FuncCall.funcname?.at(-1))
					: undefined;
		if (call === 'mod' || call === 'nullif' || call === 'coalesce') {
			const lowered = computed.assignment(node);
			if (lowered.type !== 'integer' || lowered.integerBits !== 32)
				return numericError();
			return { node: lowered.node, type: 'int32' };
		}
		const literal = literalValue(node);
		if (literal === null) return { node, type: 'null' };
		if ('ParamRef' in node || typeof literal === 'string')
			return { node, type: 'unknown' };
		const digits =
			'Float' in node
				? node.Float.fval
				: 'A_Const' in node && node.A_Const.fval
					? node.A_Const.fval.fval
					: typeof literal === 'number'
						? String(literal)
						: undefined;
		if (digits === undefined) return numericError();
		const integer = encodeInteger(digits, 64);
		if (integer !== undefined) {
			const int32 = encodeInteger(integer, 32) !== undefined;
			return {
				node: encodedIntegerNode(integer, int32),
				type: int32 ? 'int32' : 'int64',
			};
		}
		const decimal = encodeDecimal(digits, undefined, undefined);
		if (decimal === undefined) return numericError();
		return { node: stringConstNode(decimal), type: 'decimal' };
	}

	let result: SqlNode;
	if (destination === 'decimal') {
		result = decimalOperand(contextual(lowerNumeric(expression), 'decimal'));
	} else {
		const value = computed.assignment(expression);
		if (value.type !== destination && value.type !== 'null')
			return invalidAssignment(
				column,
				`Use a ${destination} expression for this column.`,
			);
		result = value.node;
	}
	computed.bind();
	return funcCall(sqliteBatchAssignment, [
		result,
		stringConstNode(column.name),
		stringConstNode(sqliteColumnDeclaration(column)),
		stringConstNode(
			column.autoIncrement || column.identity ? 'generated' : 'nullable',
		),
	]);
}

function encodedIntegerNode(value: bigint, int32: boolean): SqlNode {
	return int32
		? integerNode(Number(value))
		: { Float: { fval: String(value) } };
}

function decimalOperand({ node, type }: NumericValue): SqlNode {
	return type === 'int16' || type === 'int32' || type === 'int64'
		? typeCast(node, 'text')
		: node;
}
