import type { Operation } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import { funcCall } from './ast-helpers.js';

const named = (name: string, arg: Node): Node =>
	({ NamedArgExpr: { name, arg, argnumber: -1 } }) as unknown as Node;

/**
 * The PostgreSQL expression of an operation whose operands are compiled. Text
 * search and its score are ParadeDB's.
 */
export function compileOperation(
	operation: Operation<Node, Node>,
	literal: (value: string | number) => Node,
): Node {
	switch (operation.name) {
		case 'textScore':
			return funcCall(['paradedb', 'score'], [operation.keyField]);
		case 'range':
			return funcCall(operation.rangeType.split('.'), [
				operation.lower,
				operation.upper,
			]);
		case 'textSearch': {
			const elements = operation.fields.map(({ name, boost, words }) =>
				funcCall(
					['paradedb', 'boost'],
					[
						literal(boost),
						funcCall(
							['paradedb', 'parse'],
							[named('field', literal(name)), named('query_string', words)],
						),
					],
				),
			);
			return {
				A_Expr: {
					kind: 'AEXPR_OP',
					name: [{ String: { sval: '@@@' } }],
					lexpr: operation.row,
					rexpr: funcCall(
						['paradedb', 'boolean'],
						[named('should', { A_ArrayExpr: { elements } })],
					),
				},
			};
		}
	}
}
