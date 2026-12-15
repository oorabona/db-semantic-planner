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
	let rexpr = createParamRef(paramIdx);
	if (arrayType !== undefined)
		rexpr = guardInferredArrayValue(value, rexpr, arrayType, 'range');
	else if (element) {
		// The unreachable branch supplies the actual range subtype at parse time
		// without evaluating the range again or replacing a NULL parameter.
		rexpr = {
			CaseExpr: {
				args: [
					{
						CaseWhen: {
							expr: booleanConstNode(false),
							result: funcCall(['pg_catalog', 'lower'], [columnNode]),
						},
					},
				],
				defresult: rexpr,
			},
		};
	}

	return {
		A_Expr: {
			kind: 'AEXPR_OP',
			name: [{ String: { sval: pgOp } }],
			lexpr: columnNode,
			rexpr,
		},
	};
}
