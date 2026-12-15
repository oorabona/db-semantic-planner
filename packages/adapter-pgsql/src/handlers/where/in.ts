/**
 * Collection Operators Handler
 *
 * Handles: in, notIn
 */

import type { Node } from '@pgsql/types';
import {
	booleanConstNode,
	coalesceExpr,
	nullConstNode,
	selectStmt,
	sqlResTarget,
} from '../../ast-helpers.js';
import {
	guardColumnArrayNulls,
	guardInferredArrayValue,
	isKnownNativeArrayType,
} from '../../column-array-null-guard.js';
import { createParamRef, createTypeCastParamRef } from '../../param-ref.js';
import { commonTableExpression } from '../../statement-ast.js';
import type { CompilerState } from '../types.js';

export function checkedArrayOperand(
	columnNode: Node,
	values: unknown[],
	paramNode: Node,
	operator: '=' | '<>',
	kind: 'AEXPR_OP_ANY' | 'AEXPR_OP_ALL',
	operation = 'inArray',
): Node {
	const guard = guardColumnArrayNulls([values], [paramNode], () => operation);
	if (guard === undefined) return paramNode;
	const paramRef =
		'TypeCast' in paramNode ? (paramNode.TypeCast.arg ?? paramNode) : paramNode;
	const typeWitness =
		'TypeCast' in paramNode
			? undefined
			: commonTableExpression(
					'bound_array_type',
					selectStmt({
						targetList: [
							sqlResTarget({
								A_Expr: {
									kind,
									name: [{ String: { sval: operator } }],
									lexpr: columnNode,
									rexpr: paramRef,
								},
							}),
						],
					}),
				);
	const subquery: Node = {
		SubLink: {
			subLinkType: 'EXPR_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(paramNode)],
				where: guard,
				...(typeWitness !== undefined && {
					withClause: { ctes: [typeWitness] },
				}),
			}),
		},
	};
	return 'TypeCast' in paramNode && paramNode.TypeCast.typeName !== undefined
		? {
				TypeCast: {
					arg: subquery,
					typeName: paramNode.TypeCast.typeName,
				},
			}
		: coalesceExpr([subquery, nullConstNode()]);
}

/**
 * Create portable IN/NOT IN expression using one parameter per list item.
 * Used when the target dialect does not support native array parameters.
 */
function createLiteralInListExpr(
	columnNode: Node,
	state: CompilerState,
	values: unknown[],
	negated: boolean,
	columnType: string | undefined,
): Node {
	const paramRefs = values.map((value) => {
		state.paramIndex++;
		state.parameters.push(value);
		const param = createParamRef(state.paramIndex);
		return columnType !== undefined && isKnownNativeArrayType(columnType)
			? guardInferredArrayValue(value, param, columnType, 'in list')
			: param;
	});
	return {
		A_Expr: {
			kind: 'AEXPR_IN',
			name: [{ String: { sval: negated ? '<>' : '=' } }],
			lexpr: columnNode,
			rexpr: { List: { items: paramRefs } },
		},
	};
}

/** Typed collection primitive after legacy value validation and unwrapping. */
export function compileInValues(
	column: Node,
	state: CompilerState,
	values: unknown[],
	negated: boolean,
	columnType: string | undefined,
	supportsArrays: boolean,
	declaredType?: string,
): Node {
	if (!values.length) return booleanConstNode(negated);
	if (!supportsArrays)
		return createLiteralInListExpr(column, state, values, negated, columnType);
	const index = ++state.paramIndex;
	state.parameters.push(values);
	const param = declaredType
		? createTypeCastParamRef(index, declaredType, true)
		: createParamRef(index);
	const operator = negated ? '<>' : '=';
	const kind = negated ? 'AEXPR_OP_ALL' : 'AEXPR_OP_ANY';
	return {
		A_Expr: {
			kind,
			name: [{ String: { sval: operator } }],
			lexpr: column,
			rexpr: checkedArrayOperand(column, values, param, operator, kind),
		},
	};
}
