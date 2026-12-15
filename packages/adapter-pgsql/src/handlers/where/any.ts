import type { Node } from '@pgsql/types';
import { recordTemplateParameter } from '../../compiler-template.js';
import type { CompilerState } from '../types.js';
import {
	type ComparisonParameterType,
	comparisonParameter,
} from './comparison.js';
import { checkedArrayOperand } from './in.js';

export function anyOperand(
	column: Node,
	values: unknown[],
	number: number,
	type?: ComparisonParameterType,
): Node {
	const param = comparisonParameter(column, number, type, true);
	return checkedArrayOperand(column, values, param, '=', 'AEXPR_OP_ANY', 'any');
}

/** Use PostgreSQL inference unless the compiler supplies an exact element type. */
export function compileAny(
	column: Node,
	values: unknown[],
	state: CompilerState,
	type?: ComparisonParameterType,
): Node {
	recordTemplateParameter(values, state.parameters.length);
	state.parameters.push(values);
	return {
		A_Expr: {
			kind: 'AEXPR_OP_ANY',
			name: [{ String: { sval: '=' } }],
			lexpr: column,
			rexpr: anyOperand(column, values, ++state.paramIndex, type),
		},
	};
}
