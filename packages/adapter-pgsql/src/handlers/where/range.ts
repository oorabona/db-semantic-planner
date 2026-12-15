/**
 * Range Operators Handler
 *
 * Handles: contains (@>), containedBy (<@), overlaps (&&)
 */

import type { Node } from '@pgsql/types';
import { booleanConstNode, funcCall } from '../../ast-helpers.js';
import { guardInferredArrayValue } from '../../column-array-null-guard.js';
import { recordTemplateParameter } from '../../compiler-template.js';
import { createParamRef } from '../../param-ref.js';
import type { CompilerState } from '../types.js';
import { compileNull } from './null.js';

/** Bind a range operand with its authored role and PostgreSQL context. */
export function compileRangeParameter(
	columnNode: Node,
	pgOp: string,
	value: unknown,
	state: CompilerState,
	element: boolean,
	arrayType?: string,
): Node {
	const paramIdx = ++state.paramIndex;
	recordTemplateParameter(value, state.parameters.length);
	state.parameters.push(value);
	const param = createParamRef(paramIdx);
	const predicate: Node = {
		A_Expr: {
			kind: 'AEXPR_OP',
			name: [{ String: { sval: pgOp } }],
			lexpr: columnNode,
			rexpr:
				arrayType === undefined
					? param
					: guardInferredArrayValue(value, param, arrayType, 'range'),
		},
	};
	if (!element || arrayType !== undefined) return predicate;
	// The parser binds the exact range subtype, including domains, in the dead
	// branch. The planner can still use the containment operator as an index condition.
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: booleanConstNode(false),
						result: compileNull(
							funcCall(
								['pg_catalog', 'array_position'],
								[
									{
										A_ArrayExpr: {
											elements: [
												funcCall(['pg_catalog', 'lower'], [columnNode]),
											],
										},
									},
									param,
								],
							),
							true,
						),
					},
				},
			],
			defresult: predicate,
		},
	};
}
