/**
 * COALESCE Expression Handler
 *
 * Handles: COALESCE(val1, val2, ...) - returns first non-NULL value
 *
 * Produces CoalesceExpr nodes.
 */

import { issuedValueMark, NQL_EXPRESSION_IDENTITY } from '@dbsp/types/internal';
import type { CoalesceExpr, Node } from '@pgsql/types';
import {
	commonKnownArrayType,
	guardArrayFamilyExpression,
	guardInferredArrayValue,
} from '../../column-array-null-guard.js';
import { unwrapIssuedParamIntent } from '../../param-intent.js';
import type {
	CompilerContext,
	CompilerState,
	Decision,
	ExpressionCompilerContext,
	ExpressionHandler,
} from '../types.js';
import {
	currentExpressionBinding,
	expressionColumnRef,
	expressionHasArrayFamily,
	expressionNativeArrayType,
	namedColumn,
} from '../types.js';
import { bindParameter } from './param-value.js';

/**
 * Build a value node from a decision argument
 */
function buildValueNode(
	value: unknown,
	ctx: ExpressionCompilerContext,
	state: CompilerState,
): Node {
	// If it's a column reference
	if (typeof value === 'string' && !value.includes(' ')) {
		return expressionColumnRef(value, ctx);
	}

	if (typeof value === 'object' && value !== null) {
		if (ctx.compileNqlSelectExpression)
			return ctx.compileNqlSelectExpression(
				value,
				ctx as CompilerContext,
				state,
			);
		if ('type' in value) {
			const decision = value as Decision;
			if (decision.type === 'column' && decision.column)
				return expressionColumnRef(decision.column, ctx);
		}
	}

	// Otherwise, parameterize it
	return bindParameter(unwrapIssuedParamIntent(value), state);
}

/**
 * COALESCE handler
 *
 * Returns the first non-NULL argument.
 * COALESCE(a, b, c) = first non-null of a, b, c
 */
export const coalesceHandler: ExpressionHandler = {
	types: ['coalesce', 'COALESCE', 'ifNull', 'nvl'],
	nqlSafe: true,

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const args = decision.args;
		const column = decision.column;
		const defaultValue = decision.value;

		// Build argument list
		const argNodes: Node[] = [];
		const inputs: unknown[] = [];

		// If column is specified, add it first
		if (column) {
			argNodes.push(expressionColumnRef(column, ctx));
			inputs.push(column);
		}

		// Add args array if present
		if (args && Array.isArray(args)) {
			for (const arg of args) {
				argNodes.push(buildValueNode(arg, ctx, state));
				inputs.push(arg);
			}
		}

		// Add default value if present
		if (defaultValue !== undefined) {
			argNodes.push(buildValueNode(defaultValue, ctx, state));
			inputs.push(defaultValue);
		}
		const columns = inputs.map((value, index) => {
			// A string is a column of the root, dots included, unless it was bound
			// as a value above.
			if (typeof value === 'string')
				return 'ParamRef' in argNodes[index]!
					? undefined
					: {
							name: value,
							at: { binding: currentExpressionBinding(ctx), column: value },
						};
			const name =
				value &&
				typeof value === 'object' &&
				(!ctx.compileNqlSelectExpression ||
					issuedValueMark(value, NQL_EXPRESSION_IDENTITY) === true) &&
				'column' in value &&
				typeof value.column === 'string'
					? value.column
					: undefined;
			if (name === undefined) return undefined;
			return {
				name,
				at: ctx.compileNqlSelectExpression
					? namedColumn(name, ctx)
					: { binding: currentExpressionBinding(ctx), column: name },
			};
		});
		const ofArrayFamily = columns.map(
			(column) =>
				column !== undefined &&
				expressionHasArrayFamily(column.name, ctx, column.at),
		);
		const familyIndex = ofArrayFamily.indexOf(true);
		const nativeTypes = columns.map((column) =>
			column === undefined
				? undefined
				: expressionNativeArrayType(column.name, ctx, column.at),
		);
		const nativeType = ofArrayFamily.some(
			(family, index) => family && nativeTypes[index] === undefined,
		)
			? undefined
			: commonKnownArrayType(nativeTypes);
		if (nativeType !== undefined) {
			for (let index = 0; index < argNodes.length; index++) {
				const node = argNodes[index]!;
				if (!('ParamRef' in node)) continue;
				argNodes[index] = guardInferredArrayValue(
					state.parameters[node.ParamRef.number! - 1],
					node,
					nativeType,
					'coalesce',
				);
			}
		}

		if (argNodes.length === 0) {
			throw new Error('COALESCE requires at least one argument');
		}

		const coalesceExpr: CoalesceExpr = {
			args: argNodes,
		};
		let result: Node = { CoalesceExpr: coalesceExpr };
		if (nativeType === undefined) {
			if (familyIndex >= 0)
				for (const node of argNodes) {
					if (!('ParamRef' in node)) continue;
					result = guardArrayFamilyExpression(
						state.parameters[node.ParamRef.number! - 1],
						node,
						result,
						'coalesce',
					);
				}
		}
		return result;
	},
};

/**
 * NULLIF handler
 *
 * Returns NULL if the two arguments are equal, otherwise returns the first.
 * NULLIF(a, b) = CASE WHEN a = b THEN NULL ELSE a END
 */
export const nullIfHandler: ExpressionHandler = {
	types: ['nullIf', 'NULLIF'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const column = decision.column;
		const value = decision.value;

		if (!column) {
			throw new Error('NULLIF requires a column');
		}

		if (value === undefined) {
			throw new Error('NULLIF requires a comparison value');
		}

		const colRef = expressionColumnRef(column, ctx);

		const valueRef = bindParameter(unwrapIssuedParamIntent(value), state);

		return {
			NullIfExpr: {
				args: [colRef, valueRef],
			},
		};
	},
};

/**
 * GREATEST handler
 *
 * Returns the greatest value from a list.
 */
export const greatestHandler: ExpressionHandler = {
	types: ['greatest', 'GREATEST'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const args = decision.args;

		if (!args || !Array.isArray(args) || args.length === 0) {
			throw new Error('GREATEST requires at least one argument');
		}

		const argNodes: Node[] = args.map((arg) => buildValueNode(arg, ctx, state));

		return {
			MinMaxExpr: {
				op: 'IS_GREATEST',
				args: argNodes,
			},
		};
	},
};

/**
 * LEAST handler
 *
 * Returns the least value from a list.
 */
export const leastHandler: ExpressionHandler = {
	types: ['least', 'LEAST'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const args = decision.args;

		if (!args || !Array.isArray(args) || args.length === 0) {
			throw new Error('LEAST requires at least one argument');
		}

		const argNodes: Node[] = args.map((arg) => buildValueNode(arg, ctx, state));

		return {
			MinMaxExpr: {
				op: 'IS_LEAST',
				args: argNodes,
			},
		};
	},
};
