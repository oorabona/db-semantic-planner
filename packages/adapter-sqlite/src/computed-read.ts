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
	sqliteAggregateName,
	sqliteKeyValue,
} from './aggregate-read.js';
import {
	sqliteDecimalArithmetic,
	sqliteDecimalCompare,
	sqliteDecimalNullif,
	sqliteFloatArithmetic,
	sqliteFloatValue,
	sqliteInt32Result,
	sqliteIntegerArithmetic,
	sqliteTextCast,
} from './dialect.js';
import {
	extractedInput,
	refuseJsonDocumentComparison,
} from './json-expressions.js';
import { deferredRead } from './refusals.js';
import { unsupportedCollation } from './schema/feature-admission.js';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeDecimal } from './values/decimal.js';
import {
	encodeInteger,
	encodeSqliteOperand,
	type SqliteTextCast,
	type SqliteValue,
} from './values/encode.js';
import { isWellFormedText } from './values/json.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];

/** What a computed value of each type declares to the row decoder. */
const resultColumns = {
	int16: { type: 'integer', originalDbType: 'smallint' },
	int32: { type: 'integer' },
	int64: { type: 'bigint' },
	decimal: { type: 'decimal' },
	float: { type: 'number', originalDbType: 'double precision' },
	text: { type: 'text' },
	boolean: { type: 'boolean' },
	uuid: { type: 'uuid' },
	date: { type: 'date' },
	time: { type: 'time' },
	timestamp: { type: 'timestamp', originalDbType: 'timestamp' },
	timestamptz: { type: 'timestamp', originalDbType: 'timestamptz' },
	jsonb: { type: 'jsonb' },
} satisfies Record<string, Pick<ColumnIR, 'type' | 'originalDbType'>>;
type ScalarType = keyof typeof resultColumns;
// PostgreSQL takes the widest of two numeric types, in this order.
const numericTypes: readonly ScalarType[] = [
	'float',
	'decimal',
	'int64',
	'int32',
	'int16',
];
const integerBits: Partial<Record<string, 16 | 32 | 64>> = {
	int16: 16,
	int32: 32,
	int64: 64,
};

/** The types that PostgreSQL reads from a text with a cast, and that are read here too. */
const textCasts: Partial<Record<string, SqliteTextCast>> = {
	int16: 'smallint',
	int32: 'integer',
	int64: 'bigint',
	decimal: 'numeric',
	boolean: 'boolean',
};

type Scalar = {
	readonly node: SqlNode;
	/** PostgreSQL types a parameter or a quoted literal from its context. */
	readonly type: ScalarType | 'unknown' | 'null';
};

const comparisons = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const arithmetic = new Set(['+', '-', '*', '/', '%']);
const computedFunctions = new Set([
	'mod',
	'coalesce',
	'nullif',
	'lower',
	'upper',
]);

/** The computed type of a declared column, or nothing for plain JSON, a list or an enum. */
function scalarType(column: ColumnIR): ScalarType | undefined {
	const type = classifySqliteColumn(column);
	if (type.kind === 'integer') return `int${type.bits}`;
	return type.kind in resultColumns ? (type.kind as ScalarType) : undefined;
}

export function computedColumn(
	type: Scalar['type'],
): Pick<ColumnIR, 'type' | 'originalDbType'> {
	return resultColumns[type === 'null' || type === 'unknown' ? 'text' : type];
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

/** Whether a projected expression calculates from aggregates, such as a ratio of two sums. */
export function calculatesFromAggregates(
	expression: ExpressionIntent,
): boolean {
	const operands = (): readonly ExpressionIntent[] => {
		switch (expression.kind) {
			case 'customOp':
			case 'arithmetic':
				return [expression.left, expression.right] as ExpressionIntent[];
			case 'customFn':
			case 'function':
				return isComputedReadFunction(expression.name)
					? (expression.args as ExpressionIntent[])
					: [];
			case 'case':
				return [
					...expression.when.map(({ result }) => result as ExpressionIntent),
					...(expression.else ? [expression.else as ExpressionIntent] : []),
				];
			default:
				return [];
		}
	};
	return (
		operands().some(
			(operand) =>
				isAggregateIntent(operand) || calculatesFromAggregates(operand),
		) ||
		(expression.kind === 'case' &&
			expression.when.some(({ condition }) => readsAggregate(condition)))
	);
}

/** Whether a condition reads an aggregate of this query, not of a subquery. */
function readsAggregate(node: unknown): boolean {
	if (Array.isArray(node)) return node.some(readsAggregate);
	if (node === null || typeof node !== 'object') return false;
	if ('type' in node && node.type === 'select') return false;
	if ('kind' in node) {
		if (node.kind === 'param' || node.kind === 'window') return false;
		if (isAggregateIntent(node as ExpressionIntent)) return true;
	}
	return Object.values(node).some(readsAggregate);
}

export function isAggregateIntent(expression: ExpressionIntent): boolean {
	return (
		expression.kind === 'aggregate' ||
		((expression.kind === 'customFn' || expression.kind === 'function') &&
			sqliteAggregateName(expression.name) !== undefined)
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
		case 'function':
			return isComputedReadFunction(expression.name);
		case 'cast':
		case 'param':
			return true;
		default:
			return false;
	}
}

/** The scalar type that a cast names, or nothing for another type or a length. */
function castType(node: SqlNode): ScalarType | undefined {
	if (!('TypeCast' in node)) return;
	const type = node.TypeCast.typeName;
	const names = type?.names?.map(outputName);
	if (!names || type?.typmods?.length || type?.arrayBounds?.length) return;
	try {
		return scalarType({
			name: 'cast',
			type: 'string',
			originalDbType: names.join('.'),
			nullable: true,
		});
	} catch {
		return;
	}
}

export function hasResolvedComputedValue(
	expression: ResolvedRhs | undefined,
	isInt32Reference: (value: ResolvedRhs) => boolean,
): boolean {
	if (expression?.kind === 'case') return true;
	if (expression?.kind === 'call')
		return isComputedReadFunction(expression.name);
	if (expression?.kind === 'cast')
		return !['parameter', 'literal'].includes(expression.expression.kind);
	return (
		expression?.kind === 'operator' &&
		(expression.operator === '->>' ||
			arithmetic.has(expression.operator) ||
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

/** A document is no group key here, so its fields have no value of their group. */
export function refuseGroupedExtraction(): never {
	return deferredRead(
		'JSONB extraction outside an aggregate of a grouped projection',
		'Extract the field in a named read, then group that read by its name.',
	);
}

function refuse(reason: string): never {
	throw new InvalidOperationError('SQLite computed read', reason);
}

function compareDecimals(
	operator: string,
	left: SqlNode,
	right: SqlNode,
): SqlNode {
	return binaryExpr(
		operator,
		funcCall(sqliteDecimalCompare, [left, right]),
		integerNode(0),
	);
}

/** Write a number as the wider type in which PostgreSQL compares or calculates it. */
function widen(node: SqlNode, from: ScalarType, to: ScalarType): SqlNode {
	if (from === to) return node;
	if (to === 'decimal') return typeCast(node, 'text');
	return to === 'float' ? funcCall(sqliteFloatValue, [node]) : node;
}

/** The two types of a comparison between numbers that SQLite stores differently. */
function mixedNumbers(
	left: ColumnIR,
	right: ColumnIR,
): { left: ScalarType; right: ScalarType; common: ScalarType } | undefined {
	const a = scalarType(left);
	const b = scalarType(right);
	if (!a || !b || a === b || (integerBits[a] && integerBits[b])) return;
	if (!numericTypes.includes(a) || !numericTypes.includes(b)) return;
	const common = numericTypes.find((type) => type === a || type === b);
	return common && { left: a, right: b, common };
}

export function hasMixedNumbers(left: ColumnIR, right: ColumnIR): boolean {
	return mixedNumbers(left, right) !== undefined;
}

export function compareMixedNumbers({
	operator,
	left,
	right,
	leftColumn,
	rightColumn,
}: {
	readonly operator: string;
	readonly left: SqlNode;
	readonly right: SqlNode;
	readonly leftColumn?: ColumnIR | undefined;
	readonly rightColumn?: ColumnIR | undefined;
}): SqlNode | undefined {
	const types =
		leftColumn && rightColumn && mixedNumbers(leftColumn, rightColumn);
	if (!types) return;
	const operands = [
		widen(left, types.left, types.common),
		widen(right, types.right, types.common),
	] as const;
	return types.common === 'decimal'
		? compareDecimals(operator, ...operands)
		: binaryExpr(operator, ...operands);
}

/** One type for these values, or nothing when PostgreSQL would need a cast. */
function commonType(values: readonly Scalar[]): ScalarType | undefined {
	const types = new Set(
		values.flatMap(({ type }) =>
			type === 'unknown' || type === 'null' ? [] : [type],
		),
	);
	if (types.size === 1) return [...types][0];
	return [...types].every((type) => numericTypes.includes(type))
		? numericTypes.find((type) => types.has(type))
		: undefined;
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

/** A bound value or a literal takes its type without a calculation. */
function castsValue(node: SqlNode): boolean {
	const value = 'TypeCast' in node ? node.TypeCast.arg : undefined;
	return (
		value !== undefined &&
		!('ParamRef' in value) &&
		literalValue(value) === undefined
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
		countCast(node) ||
		castsValue(node)
	)
		return true;
	// An aggregate needs these types when its own input is calculated.
	if ('FuncCall' in node && sqliteAggregateName(callName(node)))
		return (
			node.FuncCall.args?.some(
				(arg) => extractedInput(arg) !== undefined || hasComputedNode(arg),
			) === true
		);
	const name = operator(node);
	return (
		'A_Expr' in node &&
		((name !== undefined && arithmetic.has(name)) ||
			[node.A_Expr.lexpr, node.A_Expr.rexpr].some(
				(operand) =>
					operand &&
					(extractedInput(operand) === 'text' || hasComputedNode(operand)),
			))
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

/** A literal with the type PostgreSQL gives it. Alone in a projection, a string is text. */
export function sqliteProjectedLiteral(
	node: SqlNode | undefined,
): Scalar | undefined {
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
			return { node: integerNode(Number(integer)), type: 'int32' };
		return { node: { Float: { fval: String(integer) } }, type: 'int64' };
	}
	const decimal = encodeDecimal(digits, undefined, undefined);
	if (decimal === undefined)
		return refuse(
			'Use a projected numeric literal in the PostgreSQL numeric domain.',
		);
	return { node: stringConstNode(decimal), type: 'decimal' };
}

export function sqliteComputedRead(
	column: ColumnLookup,
	rootQualifier: string,
	parameters: unknown[],
	checkGrouped?: (name: string, qualifier?: string) => void,
	options: {
		readonly allowAggregateOperands?: boolean;
		readonly localPredicate?: boolean;
	} = {},
) {
	const encoded = new Map<number, SqliteValue>();
	let insideAggregate = false;

	/** An aggregate reads rows, so its input can use columns outside the groups. */
	function calculate(input: SqlNode) {
		const outer = insideAggregate;
		insideAggregate = true;
		try {
			return output(input);
		} finally {
			insideAggregate = outer;
		}
	}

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

	/** Give a parameter or a quoted literal the type that its context sets. */
	function typed(value: Scalar, type: ScalarType): SqlNode {
		const { node } = value;
		const raw = parameterOrLiteral(node);
		const bits = integerBits[type];
		const describe = bits
			? `signed ${bits}-bit integer`
			: type === 'float'
				? 'double precision'
				: type;
		let operand: SqliteValue;
		try {
			operand = encodeSqliteOperand(
				{ name: 'value', nullable: true, ...resultColumns[type] },
				raw,
			);
		} catch {
			return refuse(`Use a valid ${describe} value in this expression.`);
		}
		const number = 'ParamRef' in node ? node.ParamRef.number : undefined;
		if (number !== undefined) {
			encoded.set(number - 1, operand);
			return node;
		}
		if (typeof operand === 'string') return stringConstNode(operand);
		if (typeof operand === 'bigint')
			return { Float: { fval: String(operand) } };
		return refuse(`Use a ${describe} literal without quotes.`);
	}

	function convert(value: Scalar, type: ScalarType): SqlNode {
		if (value.type === 'null') return value.node;
		if (value.type === 'unknown') return typed(value, type);
		return widen(value.node, value.type, type);
	}

	/** Values without a type are text when they are all strings, as in PostgreSQL. */
	function resultType(
		values: readonly Scalar[],
		construct: string,
	): ScalarType | undefined {
		const unknown = values.filter(({ type }) => type === 'unknown');
		if (values.every(({ type }) => type === 'unknown' || type === 'null')) {
			const raw = unknown
				.map(({ node }) => parameterOrLiteral(node))
				.find((value) => typeof value !== 'string');
			if (raw !== undefined)
				return refuse(
					`Use a column or a SQL literal in ${construct} to type its ${typeof raw === 'boolean' ? 'Boolean' : 'numeric'} values.`,
				);
			return unknown.length ? 'text' : undefined;
		}
		return (
			commonType(values) ??
			refuse(
				`Use values of one type in ${construct}. Integer, decimal and double precision values can be mixed.`,
			)
		);
	}

	function arithmeticResult(name: string, left: Scalar, right: Scalar): Scalar {
		const type = commonType([left, right]);
		if (!type || !numericTypes.includes(type))
			return refuse(
				left.type === 'unknown' || right.type === 'unknown'
					? 'Use a numeric column or literal when calculating with bound values.'
					: 'Use numeric operands in a calculation.',
			);
		const bits = integerBits[type];
		if (type === 'float') {
			if (name === '%')
				return refuse('Use integer or decimal operands to get a remainder.');
			const operand = (value: Scalar) =>
				value.type === 'unknown' ? typed(value, type) : value.node;
			return {
				node: funcCall(sqliteFloatArithmetic, [
					operand(left),
					stringConstNode(name),
					operand(right),
				]),
				type,
			};
		}
		const operands = [convert(left, type), convert(right, type)] as const;
		if (bits === 32 && name !== '/' && name !== '%')
			return {
				node: funcCall(sqliteInt32Result, [binaryExpr(name, ...operands)]),
				type,
			};
		return {
			node: funcCall(bits ? sqliteIntegerArithmetic : sqliteDecimalArithmetic, [
				operands[0],
				stringConstNode(name),
				operands[1],
				...(bits ? [integerNode(bits)] : []),
			]),
			type,
		};
	}

	function lowerPredicate(node: SqlNode): SqlNode {
		if ('BoolExpr' in node && node.BoolExpr.args)
			return {
				BoolExpr: {
					...node.BoolExpr,
					args: node.BoolExpr.args.map((arg) => lowerPredicate(arg)),
				},
			};
		if ('BooleanTest' in node && node.BooleanTest.arg)
			return {
				BooleanTest: {
					...node.BooleanTest,
					arg: lowerPredicate(node.BooleanTest.arg),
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

	function lower(node: SqlNode): Scalar {
		const extracted = extractedInput(node);
		if (extracted) {
			if (checkGrouped && !insideAggregate) refuseGroupedExtraction();
			return { node, type: extracted };
		}
		const source = readReference(node);
		if (source) {
			const { name, qualifier, declaration } = source;
			if (!insideAggregate) checkGrouped?.(name, qualifier);
			const type = scalarType(declaration);
			if (!type)
				return refuse(
					'Use a declared number, text, Boolean, UUID, date, time or JSONB column in this expression.',
				);
			if (type === 'decimal' && unsupportedCollation(declaration.collation))
				return refuse('Declare a binary collation for exact decimals.');
			return {
				node: sqliteKeyValue(
					sqlColumnRef(
						queryLocal(declaration.name),
						queryLocal(qualifier ?? rootQualifier),
					),
					declaration,
				),
				type,
			};
		}
		if (
			'Integer' in node ||
			'Float' in node ||
			'A_Const' in node ||
			'ParamRef' in node
		) {
			const value = parameterOrLiteral(node);
			if (value === null) return { node, type: 'null' };
			if ('ParamRef' in node || typeof value === 'string') {
				if (typeof value === 'string' && !isWellFormedText(value))
					return refuse('Use text without NUL or unpaired surrogates.');
				return { node, type: 'unknown' };
			}
			return (
				sqliteProjectedLiteral(node) ??
				refuse('Use a number, text, Boolean or NULL value.')
			);
		}
		if ('TypeCast' in node && node.TypeCast.arg && !countCast(node)) {
			const value = lower(node.TypeCast.arg);
			const type = castType(node);
			const text = value.type === 'unknown' && parameterOrLiteral(value.node);
			if (
				type === 'timestamptz' &&
				typeof text === 'string' &&
				!/(?:z|[+-]\d{2}(?::?\d{2}){0,2})$/i.test(text)
			)
				return refuse(
					'Write the offset of a timestamp with a time zone, such as 2024-01-31T12:34:56Z or 2024-01-31T12:34:56+02:00.',
				);
			if (value.type === 'text' && type && textCasts[type])
				return {
					node: funcCall(sqliteTextCast, [
						value.node,
						stringConstNode(textCasts[type]),
					]),
					type,
				};
			const keepsValue =
				type &&
				(value.type === 'unknown' ||
					value.type === 'null' ||
					commonType([value, { node, type }]) === type);
			return keepsValue
				? { node: convert(value, type), type }
				: refuse(
						type === 'text'
							? 'Select the typed value and format it in the application. Use a separate revision for an exact temporal version.'
							: 'Cast a value to its own type, a number to a wider one, or a text to a number or a Boolean. Use a number, text, Boolean, UUID, date or time type without a length.',
					);
		}
		if ('CaseExpr' in node) {
			const branches = (node.CaseExpr.args ?? []).map((parameter) => {
				if (
					!('CaseWhen' in parameter) ||
					!parameter.CaseWhen.expr ||
					!parameter.CaseWhen.result
				)
					return refuse('Use a condition and result in each CASE branch.');
				return {
					when: parameter.CaseWhen,
					expr: lowerPredicate(parameter.CaseWhen.expr),
					result: lower(parameter.CaseWhen.result),
				};
			});
			const fallback =
				node.CaseExpr.defresult && lower(node.CaseExpr.defresult);
			const type =
				resultType(
					[
						...branches.map(({ result }) => result),
						...(fallback ? [fallback] : []),
					],
					'CASE',
				) ?? 'text';
			return {
				node: {
					CaseExpr: {
						...node.CaseExpr,
						args: branches.map(({ when, expr, result }) => ({
							CaseWhen: { ...when, expr, result: convert(result, type) },
						})),
						...(fallback && { defresult: convert(fallback, type) }),
					},
				},
				type,
			};
		}
		if ('FuncCall' in node && callName(node) === 'mod') {
			const [value, divisor] = node.FuncCall.args ?? [];
			if (
				!value ||
				!divisor ||
				node.FuncCall.args?.length !== 2 ||
				node.FuncCall.agg_distinct ||
				node.FuncCall.agg_filter ||
				node.FuncCall.agg_order?.length ||
				node.FuncCall.over
			)
				return refuse('Use mod(value, divisor) with two numbers.');
			const left = lower(value);
			const division = literalValue(divisor);
			// A known nonzero divisor leaves nothing to check.
			return left.type === 'int32' && int32(division) && division !== 0
				? { node: binaryExpr('%', left.node, divisor), type: 'int32' }
				: arithmeticResult('%', left, lower(divisor));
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
				if (
					value.type !== 'text' &&
					value.type !== 'null' &&
					value.type !== 'unknown'
				)
					return refuse(`Use one text argument with ${name}().`);
				return { node: funcCall(name, [convert(value, 'text')]), type: 'text' };
			}
			if (name === 'coalesce' ? args.length === 0 : args.length !== 2)
				return refuse(
					name === 'coalesce'
						? 'Give coalesce() at least one argument.'
						: 'Give nullif() exactly two arguments.',
				);
			const values = args.map((arg) => lower(arg));
			const type = resultType(values, `${name}()`) ?? 'text';
			if (name === 'nullif' && type === 'jsonb') refuseJsonDocumentComparison();
			const nodes = values.map((value) => convert(value, type));
			const [first, second] = nodes;
			if (name === 'nullif' && first && second) {
				const written = values[0]?.type;
				return {
					node: funcCall(
						type === 'decimal' ? sqliteDecimalNullif : name,
						nodes,
					),
					// Integers of two widths compare as they are, so the first keeps its type.
					type:
						written && integerBits[written] && integerBits[type]
							? (written as ScalarType)
							: type,
				};
			}
			return {
				node: first && nodes.length === 1 ? first : funcCall(name, nodes),
				type,
			};
		}
		if (options.allowAggregateOperands) {
			const aggregate = sqliteAggregate(node, column, calculate);
			const type = aggregate && scalarType(aggregate.result);
			if (aggregate && insideAggregate)
				return refuse('Give an aggregate a calculation without an aggregate.');
			if (aggregate && type) return { node: aggregate.node, type };
		}
		if ('A_Expr' in node && node.A_Expr.lexpr && node.A_Expr.rexpr) {
			const { kind, lexpr, rexpr } = node.A_Expr;
			const name = operator(node);
			if (
				(kind !== 'AEXPR_OP' && kind !== 'AEXPR_DISTINCT') ||
				name === undefined
			)
				return refuse('Use a scalar comparison or a calculation.');
			const left = lower(lexpr);
			const right = lower(rexpr);
			if (arithmetic.has(name)) return arithmeticResult(name, left, right);
			if (!comparisons.has(name))
				return refuse('Use a scalar comparison or a calculation.');
			const type = resultType([left, right], 'a comparison') ?? 'text';
			if (type === 'jsonb') refuseJsonDocumentComparison();
			const operands = [convert(left, type), convert(right, type)] as const;
			if (type === 'decimal') {
				if (kind === 'AEXPR_DISTINCT')
					return refuse('Compare decimals with =, <>, <, <=, > or >=.');
				return { node: compareDecimals(name, ...operands), type: 'boolean' };
			}
			return {
				node: {
					A_Expr: { ...node.A_Expr, lexpr: operands[0], rexpr: operands[1] },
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
	):
		| {
				node: SqlNode;
				column: ReturnType<typeof computedColumn>;
				/** Absent when PostgreSQL would name the output after its input or its type. */
				name: string | undefined;
		  }
		| undefined {
		if (!node) return;
		if ('ParamRef' in node) {
			const value = parameterOrLiteral(node);
			if (value !== null && typeof value !== 'string')
				return refuse(
					'Cast a bound value to its type to select it. Only text needs no cast.',
				);
			return {
				node: convert(lower(node), 'text'),
				column: computedColumn('text'),
				name: '?column?',
			};
		}
		if (
			!hasComputedNode(node) &&
			!('TypeCast' in node) &&
			!extractedInput(node)
		)
			return;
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
			return { node, column: resultColumns.int32, name: 'count' };
		}
		const result = lower(node);
		if (
			result.type === 'null' ||
			result.type === 'unknown' ||
			(result.type === 'boolean' && 'A_Expr' in node)
		)
			return refuse(
				'Select a computed value. Use CASE to give a comparison a Boolean output.',
			);
		return {
			node: result.node,
			column: computedColumn(result.type),
			name:
				'TypeCast' in node
					? undefined
					: 'CaseExpr' in node
						? 'case'
						: 'CoalesceExpr' in node
							? 'coalesce'
							: (callName(node) ?? '?column?'),
		};
	}

	return {
		output,
		/** The value for a column of this type, or nothing when it needs a cast. */
		assignment(node: SqlNode, column: ColumnIR): SqlNode | undefined {
			const type = scalarType(column);
			const value = lower(node);
			if (!type || type === 'boolean') return;
			const assignable =
				value.type === type ||
				value.type === 'unknown' ||
				value.type === 'null' ||
				(integerBits[value.type] !== undefined &&
					(integerBits[type] !== undefined || type === 'decimal')) ||
				(type === 'float' && numericTypes.some((name) => name === value.type));
			return assignable ? convert(value, type) : undefined;
		},
		predicate: lowerPredicate,
		calculate,
		bind() {
			for (const [index, value] of encoded) parameters[index] = value;
		},
	};
}
