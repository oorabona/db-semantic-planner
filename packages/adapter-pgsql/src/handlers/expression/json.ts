/**
 * @module handlers/expression/json
 * Expression handlers for JSONB extraction in SELECT.
 */

import type { Node } from '@pgsql/types';
import { NO_JSON_OPERATORS } from '../../compiler-dialect.js';
import { markJsonDocument } from '../../json-array-cells.js';
import { unwrapParamIntent } from '../../param-intent.js';
import type {
	CompilerState,
	Decision,
	ExpressionCompilerContext,
	ExpressionHandler,
} from '../types.js';
import { expressionColumnRef } from '../types.js';
import { compileValue } from '../where/utils.js';

/**
 * JSON extract: col->'key' or col->>'key' chains
 * Produces: "col"->'a'->'b'->>'c'
 */
export const jsonExtractHandler: ExpressionHandler = {
	types: ['jsonExtract'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const column = decision.column;
		if (!column) {
			throw new Error('JSON extract handler requires a column');
		}

		const path = (decision.args ?? []) as readonly unknown[];
		const mode = decision.jsonMode ?? 'text';
		const jsonDialect = ctx.compilerDialect?.compileJsonOperator;
		if (jsonDialect && !path.length) throw new Error(NO_JSON_OPERATORS);

		let node: Node = expressionColumnRef(column, ctx);

		for (let i = 0; i < path.length; i++) {
			const isLast = i === path.length - 1;
			const op = isLast && mode === 'text' ? '->>' : '->';
			const keyNode = compileValue(path[i]!, state);
			const lowered = jsonDialect?.(op, node, keyNode, state.parameters);
			if (lowered) {
				node = lowered;
				continue;
			}
			if (jsonDialect) throw new Error(NO_JSON_OPERATORS);
			node = {
				A_Expr: {
					kind: 'AEXPR_OP',
					name: [{ String: { sval: op } }],
					lexpr: node,
					rexpr: keyNode,
				},
			};
		}

		return mode === 'text' ? node : markJsonDocument(node);
	},
};

/**
 * JSON path extract: col#>ARRAY['a','b'] or col#>>ARRAY['a','b}'
 * Produces: "col" #> $1 or "col" #>> $1
 */
function normalizeJsonPathArgs(args: readonly unknown[] | undefined): unknown {
	if (!args || args.length === 0) return [];
	if (args.length === 1) {
		const first = args[0];
		const unwrappedFirst = unwrapParamIntent(first);
		if (first !== unwrappedFirst) {
			return unwrappedFirst;
		}
		if (Array.isArray(first)) {
			return first.map(unwrapParamIntent);
		}
		if (
			typeof first === 'string' &&
			first.startsWith('{') &&
			first.endsWith('}')
		) {
			const inner = first.slice(1, -1);
			return inner.length === 0 ? [] : inner.split(',');
		}
	}
	return args.map(unwrapParamIntent);
}

export const jsonPathExtractHandler: ExpressionHandler = {
	types: ['jsonPathExtract'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		if (ctx.compilerDialect?.compileJsonOperator)
			throw new Error(NO_JSON_OPERATORS);
		const column = decision.column;
		if (!column) {
			throw new Error('JSON path extract handler requires a column');
		}

		const mode = decision.jsonMode ?? 'text';
		const path = normalizeJsonPathArgs(decision.args);

		const left: Node = expressionColumnRef(column, ctx);
		const right = compileValue(path, state);
		const op = mode === 'text' ? '#>>' : '#>';

		const node: Node = {
			A_Expr: {
				kind: 'AEXPR_OP',
				name: [{ String: { sval: op } }],
				lexpr: left,
				rexpr: right,
			},
		};
		return mode === 'text' ? node : markJsonDocument(node);
	},
};
