import { InvalidOperationError } from '@dbsp/core';
import type {
	ExpressionIntent,
	ResolvedColumnOperand,
	ResolvedCondition,
	ResolvedExpression,
	ResolvedRhs,
} from '@dbsp/types';
import { sqliteJsonbKey, sqliteJsonbOperand } from './dialect.js';

type JsonExpression = ExpressionIntent | ResolvedExpression;
type JsonResult = 'jsonb' | 'text' | 'boolean';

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
	return refuse(
		'Use ->> to extract and compare a scalar field of the JSON document.',
	);
}

function requireDocument(expression: JsonExpression, root?: string): void {
	if (
		expression.kind === 'ref' &&
		(!('operand' in expression) || expression.operand.range.id === root)
	)
		return;
	if (jsonExpressionType(expression, root) === 'jsonb') return;
	refuse('Use a declared root JSONB column or a -> extraction.');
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
	root?: string,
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
	requireDocument(left, root);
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
	root: string,
	columnKind: (operand: ResolvedColumnOperand) => string | undefined,
): boolean {
	const { comparison, expression } = condition;
	const isList = (value: ResolvedRhs) => {
		if (value.kind === 'ref') return columnKind(value.operand) === 'list';
		return (
			(value.kind === 'column' || value.kind === 'outerRef') &&
			columnKind(value) === 'list'
		);
	};
	if (
		(expression.kind === 'operator' && expression.operands.some(isList)) ||
		(comparison &&
			(isList(expression) || isList(comparison.right)) &&
			!isJsonSqlNullTest(comparison.operator, comparison.right))
	)
		return refuseListPredicate();
	const typeOf = (value: ResolvedExpression) => {
		if (value.kind !== 'ref') return jsonExpressionType(value, root);
		const kind = columnKind(value.operand);
		return kind === 'json' || kind === 'jsonb' ? 'jsonb' : undefined;
	};
	const result = typeOf(expression);
	if (comparison && result) {
		const { right, operator } = comparison;
		if (isJsonSqlNullTest(operator, right)) return true;
		if (result === 'jsonb') return refuseJsonDocumentComparison();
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
	if (leftType === 'jsonb' || typeOf(right) === 'jsonb')
		return refuseJsonDocumentComparison();
	if (
		leftType !== 'text' ||
		(right.kind !== 'parameter' && right.kind !== 'literal')
	)
		return false;
	checkJsonTextOperand(right.value);
	return true;
}
