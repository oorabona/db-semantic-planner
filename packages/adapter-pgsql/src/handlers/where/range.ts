/**
 * Range Operators Handler
 *
 * Handles: contains (@>), containedBy (<@), overlaps (&&)
 */

import type { Node } from '@pgsql/types';
import { guardInferredArrayValue } from '../../column-array-null-guard.js';
import { createParamRef, createTypeCastParamRef } from '../../param-ref.js';
import type { CompilerState } from '../types.js';

/** Parameter emission after the caller has resolved range/element cast policy. */
export function compileRangeParameter(
	columnNode: Node,
	pgOp: string,
	value: unknown,
	state: CompilerState,
	castType?: string,
	arrayType?: string,
): Node {
	const paramIdx = ++state.paramIndex;
	state.parameters.push(value);
	let rexpr = castType
		? createTypeCastParamRef(paramIdx, castType)
		: createParamRef(paramIdx);
	if (arrayType !== undefined)
		rexpr = guardInferredArrayValue(value, rexpr, arrayType, 'range');

	return {
		A_Expr: {
			kind: 'AEXPR_OP',
			name: [{ String: { sval: pgOp } }],
			lexpr: columnNode,
			rexpr,
		},
	};
}
