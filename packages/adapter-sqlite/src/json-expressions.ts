import type { CompilerDialect } from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type {
	ExpressionIntent,
	ResolvedColumnOperand,
	ResolvedCondition,
	ResolvedExpression,
	ResolvedRhs,
} from '@dbsp/types';
import {
	sqliteJsonbKey,
	sqliteJsonbOperand,
	sqliteJsonbTextKey,
} from './dialect.js';
import { isSqliteListOperator } from './json-predicates.js';
import { deferredRead } from './refusals.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';

type JsonExpression = ExpressionIntent | ResolvedExpression;
type JsonResult = 'jsonb' | 'text' | 'boolean';
type Node = Parameters<CompilerDialect['render']>[0];
const extractedInputs = new WeakMap<Node, 'jsonb' | 'text'>();

/** Record an extraction of a declared document that a calculation can read. */
export function recordExtractedInput(node: Node, operator: '->' | '->>'): void {
	extractedInputs.set(node, operator === '->' ? 'jsonb' : 'text');
}

export function extractedInput(node: Node): 'jsonb' | 'text' | undefined {
	return extractedInputs.get(node);
}

type DeclaredType = (
	operand: ResolvedColumnOperand,
) => SqliteColumnType | undefined;

export const textListColumn = {
	name: 'keys',
	type: 'text',
	originalDbType: 'text[]',
	nullable: true,
} as const;

export function jsonbKeyOperator(name: string): '?' | '?|' | '?&' | undefined {
	switch (name.toLowerCase().replace(/^pg_catalog\./, '')) {
		case 'jsonb_exists':
			return '?';
		case 'jsonb_exists_any':
			return '?|';
		case 'jsonb_exists_all':
			return '?&';
	}
}

export function listCast(typeName: string): SqliteColumnType | undefined {
	if (!/\[\s*\]$/.test(typeName)) return;
	try {
		return classifySqliteColumn({
			...textListColumn,
			originalDbType: typeName,
		});
	} catch {
		return;
	}
}

export function matchingLists(
	left: SqliteColumnType | undefined,
	right: SqliteColumnType | undefined,
): boolean {
	return (
		left?.kind === 'list' &&
		right?.kind === 'list' &&
		left.element.kind === right.element.kind &&
		(left.element.kind !== 'integer' ||
			(right.element.kind === 'integer' &&
				left.element.bits === right.element.bits))
	);
}

function referencedType(value: ResolvedRhs, typeOf: DeclaredType) {
	if (value.kind === 'ref') return typeOf(value.operand);
	if (value.kind === 'column' || value.kind === 'outerRef')
		return typeOf(value);
}

function boundCastType(value: ResolvedRhs) {
	if (value.kind === 'cast' && value.expression.kind === 'parameter')
		return value.typeName.toLowerCase().replace(/^pg_catalog\./, '');
}

export function jsonOperandType(value: ResolvedRhs, typeOf: DeclaredType) {
	const reference = referencedType(value, typeOf);
	if (reference?.kind === 'json' || reference?.kind === 'jsonb')
		return reference.kind;
	if (boundCastType(value) === 'jsonb') return 'jsonb';
	return value.kind === 'operator'
		? jsonExpressionType(value, typeOf)
		: undefined;
}

function checkKeyCall(
	expression: Extract<ResolvedExpression, { kind: 'call' }>,
	typeOf: DeclaredType,
) {
	const operator = jsonbKeyOperator(expression.name);
	if (!operator) return false;
	const [document, keys] = expression.args;
	if (
		expression.args.length !== 2 ||
		!document ||
		!keys ||
		expression.distinct ||
		expression.filter ||
		expression.orderBy?.length
	)
		refuse('Supply one JSONB document and one text key argument.');
	if (jsonOperandType(document, typeOf) !== 'jsonb')
		refuse('Use a declared JSONB document for key existence.');
	const reference = referencedType(keys, typeOf);
	if (keys.kind === 'parameter' || keys.kind === 'literal') {
		if (operator === '?') sqliteJsonbTextKey(keys.value);
		else if (keys.value != null && !Array.isArray(keys.value))
			refuse('Use a text list for multiple JSONB keys.');
		return true;
	}
	if (
		operator === '?'
			? reference?.kind === 'text'
			: reference?.kind === 'list' && reference.element.kind === 'text'
	)
		return true;
	return refuse(
		'Use a matching declared text column or text list for JSONB keys.',
	);
}

function refuse(message: string): never {
	throw new InvalidOperationError('SQLite JSONB read', message);
}

export function refuseListPredicate(): never {
	throw new InvalidOperationError(
		'SQLite list predicate',
		'Use a related table for predicates on stored lists.',
	);
}

export function refuseJsonDocumentComparison(): never {
	return deferredRead(
		'JSONB document comparison',
		'Use ->> on a declared JSONB value to extract and compare a scalar field.',
	);
}

function refuseJsonEquality(
	left: ResolvedRhs,
	leftType: string | undefined,
	right: ResolvedRhs,
	rightType: string | undefined,
): never {
	if (
		leftType === 'json' ||
		rightType === 'json' ||
		boundCastType(left) === 'json' ||
		boundCastType(right) === 'json'
	)
		return refuse('Plain JSON has no document equality operator.');
	if (
		(leftType === 'jsonb' && right.kind === 'parameter') ||
		(rightType === 'jsonb' && left.kind === 'parameter')
	)
		return refuse(
			"Cast a bound document to JSONB with cast(param(value), 'jsonb').",
		);
	return refuseJsonDocumentComparison();
}

function requireDocument(
	expression: JsonExpression,
	declaredType?: DeclaredType,
): void {
	if (
		expression.kind === 'ref' &&
		(!('operand' in expression) ||
			!declaredType ||
			declaredType(expression.operand)?.kind === 'jsonb')
	)
		return;
	if (jsonExpressionType(expression, declaredType) === 'jsonb') return;
	refuse('Use a declared JSONB column or a -> extraction.');
}

export function admitJsonbLiteralKey(value: unknown): boolean {
	if (typeof value === 'string' || value === null) {
		sqliteJsonbKey(value);
		return true;
	}
	return (
		typeof value === 'number' &&
		Number.isInteger(value) &&
		value >= -2147483648 &&
		value <= 2147483647
	);
}

function checkKey(expression: JsonExpression): void {
	if (expression.kind === 'param' || expression.kind === 'parameter') {
		sqliteJsonbKey(expression.value);
		return;
	}
	if (expression.kind === 'literal' && admitJsonbLiteralKey(expression.value))
		return;
	refuse('Use a text key or a signed integer literal as the JSONB selector.');
}

function checkContainmentOperand(expression: JsonExpression): void {
	if (
		expression.kind === 'cast' &&
		expression.typeName.toLowerCase() === 'jsonb'
	) {
		const bound =
			'expr' in expression ? expression.expr : expression.expression;
		if (bound.kind === 'param' || bound.kind === 'parameter') {
			sqliteJsonbOperand(bound.value);
			return;
		}
	}
	refuse(
		"Use cast(param(value), 'jsonb') as the right operand of JSONB containment.",
	);
}

export function jsonExpressionType(
	expression: JsonExpression,
	declaredType?: DeclaredType,
): JsonResult | undefined {
	if (expression.kind !== 'customOp' && expression.kind !== 'operator') return;
	const { operator } = expression;
	if (operator === '<@') {
		refuse(
			'Put the JSONB column on the left of @> and bind the document on the right.',
		);
	}
	if (operator !== '->' && operator !== '->>' && operator !== '@>') return;
	const [left, right] =
		expression.kind === 'customOp'
			? [expression.left, expression.right]
			: expression.operands;
	if (!left || !right) return refuse('Give the JSONB operator two operands.');
	requireDocument(left, declaredType);
	if (operator === '@>') {
		checkContainmentOperand(right);
		return 'boolean';
	}
	checkKey(right);
	return operator === '->>' ? 'text' : 'jsonb';
}

export function checkJsonTextOperand(value: unknown): void {
	if (value === null || value === undefined || typeof value === 'string') {
		sqliteJsonbKey(value);
		return;
	}
	refuse('Compare the extracted JSONB text with a text value.');
}

export function isJsonSqlNullTest(
	operator: string,
	right: ResolvedRhs,
): boolean {
	return (
		right.kind === 'parameter' &&
		'bound' in right &&
		right.bound === false &&
		(right.value === null || right.value === undefined) &&
		(operator === 'eq' || operator === 'neq' || operator === 'isDistinctFrom')
	);
}

export function checkJsonExpressionCondition(
	condition: Extract<ResolvedCondition, { kind: 'expression' }>,
	columnType: DeclaredType,
	typedPredicates = true,
): boolean {
	const { comparison, expression } = condition;
	if (
		typedPredicates &&
		!comparison &&
		expression.kind === 'call' &&
		checkKeyCall(expression, columnType)
	)
		return true;
	const isList = (value: ResolvedRhs) =>
		referencedType(value, columnType)?.kind === 'list';
	if (
		typedPredicates &&
		!comparison &&
		expression.kind === 'operator' &&
		isSqliteListOperator(expression.operator)
	) {
		const [left, right] = expression.operands;
		if (left && right && (isList(left) || isList(right))) {
			const rightType =
				right.kind === 'cast' && right.expression.kind === 'parameter'
					? listCast(right.typeName)
					: referencedType(right, columnType);
			if (matchingLists(referencedType(left, columnType), rightType))
				return true;
			return refuseListPredicate();
		}
	}
	if (
		(expression.kind === 'operator' && expression.operands.some(isList)) ||
		(comparison &&
			(isList(expression) || isList(comparison.right)) &&
			!isJsonSqlNullTest(comparison.operator, comparison.right))
	)
		return refuseListPredicate();
	const typeOf = (value: ResolvedRhs) => jsonOperandType(value, columnType);
	const document = (type: string | undefined) =>
		type === 'json' || type === 'jsonb';
	const result = typeOf(expression);
	if (comparison) {
		const { right, operator } = comparison;
		const rightType = typeOf(right);
		if (document(result) || document(rightType)) {
			if (isJsonSqlNullTest(operator, right)) return true;
			if (typedPredicates && (operator === 'eq' || operator === 'neq')) {
				if (result === 'jsonb' && rightType === 'jsonb') return true;
				return refuseJsonEquality(expression, result, right, rightType);
			}
			return refuseJsonDocumentComparison();
		}
		if (
			result === 'text' &&
			(right.kind === 'parameter' || right.kind === 'literal')
		) {
			checkJsonTextOperand(right.value);
			return true;
		}
		return false;
	}
	if (result === 'boolean') return true;
	if (
		comparison ||
		expression.kind !== 'operator' ||
		!['=', '<>', '!=', '<', '>', '<=', '>='].includes(expression.operator)
	)
		return false;
	const [left, right] = expression.operands;
	if (!left || !right) return false;
	const leftType = typeOf(left);
	const rightType = typeOf(right);
	if (document(leftType) || document(rightType)) {
		if (typedPredicates && ['=', '<>', '!='].includes(expression.operator)) {
			if (leftType === 'jsonb' && rightType === 'jsonb') return true;
			return refuseJsonEquality(left, leftType, right, rightType);
		}
		return refuseJsonDocumentComparison();
	}
	if (
		leftType !== 'text' ||
		(right.kind !== 'parameter' && right.kind !== 'literal')
	)
		return false;
	checkJsonTextOperand(right.value);
	return true;
}
