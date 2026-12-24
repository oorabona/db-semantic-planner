import type { ExpressionIntent, QueryIntent } from '@dbsp/types';
import type { ColumnJsReadType } from '../model-ir.js';
import { InvalidOperationError } from './errors.js';

/**
 * How dbsp returns the value of a selected expression.
 *
 * `js` applies to an output PostgreSQL reports as `bigint` or `numeric`.
 * Without it, a `bigint` output is a JavaScript `bigint` and a `numeric`
 * output is the exact text PostgreSQL sends.
 */
export type ExpressionReadOptions = {
	readonly js?: ColumnJsReadType;
};

/** The intent fields that name an output; naming it again replaces both. */
export function outputNameFields(
	method: 'as' | 'asExpr',
	alias: string,
	options: ExpressionReadOptions | undefined,
): { readonly as: string; readonly js?: ColumnJsReadType } {
	if (options === undefined) return { as: alias };
	if (typeof options !== 'object' || options === null)
		throw new InvalidOperationError(
			method,
			`the options of output '${alias}' must be an object such as { js: 'number' }`,
		);
	const js: unknown = options.js;
	if (js === undefined) return { as: alias };
	if (js !== 'bigint' && js !== 'number' && js !== 'string')
		throw new InvalidOperationError(
			method,
			`output '${alias}' has an invalid \`js\` value '${String(js)}'; expected 'bigint' | 'number' | 'string'`,
		);
	return { as: alias, js };
}

/** `intent` under the name and read type of its last `.as()`. */
export function namedExpression<T extends ExpressionIntent>(
	intent: T,
	alias: string,
	options: ExpressionReadOptions | undefined,
): T {
	const { js: _previous, ...rest } = intent as T & {
		readonly js?: ColumnJsReadType;
	};
	return { ...rest, ...outputNameFields('as', alias, options) } as unknown as T;
}

function readTypeOf(expression: unknown): string | undefined {
	const { js, as, alias } = expression as {
		readonly js?: unknown;
		readonly as?: unknown;
		readonly alias?: unknown;
	};
	return js === undefined ? undefined : `'${String(as ?? alias)}'`;
}

/**
 * An operand, a filter or a sort key returns nothing to the caller, so a read
 * type set on it would be ignored.
 */
export function assertNoOperandReadType(expression: ExpressionIntent): void {
	const name = readTypeOf(expression);
	if (name !== undefined)
		throw new InvalidOperationError(
			'js option',
			`${name} is used inside another expression, a filter or an ordering, where it is not an output; set \`js\` on the expression that is selected`,
		);
}

/** The body of a subquery returns its value through the enclosing query. */
export function assertNoBodyReadType(query: QueryIntent): void {
	if (query.select?.type !== 'expressions') return;
	for (const column of query.select.columns) {
		const name = readTypeOf(column);
		if (name !== undefined)
			throw new InvalidOperationError(
				'js option',
				`${name} is selected inside a subquery, where it is not an output; set \`js\` on the asExpr() that exposes the value`,
			);
	}
}
