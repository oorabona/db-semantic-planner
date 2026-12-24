/**
 * Window Function Expression Handlers
 *
 * Handles: ROW_NUMBER, RANK, DENSE_RANK, NTILE, LEAD, LAG, FIRST_VALUE, LAST_VALUE
 *
 * Produces FuncCall nodes with WindowDef (OVER clause).
 */

import { assertCompatibleValue } from '@dbsp/core/internal';
import { issuedValueMark, NQL_EXPRESSION_IDENTITY } from '@dbsp/types/internal';
import type { Node, SortBy, WindowDef } from '@pgsql/types';
import {
	guardArrayFamilyResult,
	guardInferredArrayValue,
} from '../../column-array-null-guard.js';
import {
	unwrapIssuedParamIntent,
	unwrapParamIntent,
} from '../../param-intent.js';
import type {
	CompilerState,
	Decision,
	ExpressionCompilerContext,
	ExpressionHandler,
} from '../types.js';
import {
	expressionColumnRef,
	expressionHasArrayFamily,
	expressionNativeArrayType,
	expressionUserQualifiedColumnRef,
} from '../types.js';
import { exactNumberNode, isExactNumber } from './numeric-literal.js';
import { bindParameter } from './param-value.js';

/** The constant for a `lag`/`lead` default that NQL wrote as an exact number. */
function exactDefaultNode(value: unknown): Node | undefined {
	if (issuedValueMark(value, NQL_EXPRESSION_IDENTITY) !== true) return;
	const literal = value as { kind?: unknown; value?: unknown };
	return literal.kind === 'literal' && isExactNumber(literal.value)
		? exactNumberNode(literal.value)
		: undefined;
}

/**
 * Default window frame options for bare OVER() clause.
 * Value: FRAMEOPTION_NONDEFAULT | FRAMEOPTION_RANGE | FRAMEOPTION_BETWEEN |
 *        FRAMEOPTION_START_UNBOUNDED_PRECEDING | FRAMEOPTION_END_CURRENT_ROW
 * See: src/include/nodes/parsenodes.h in PostgreSQL source
 */
const WINDOW_FRAME_DEFAULT = 1034;

/**
 * Compile a window field: `qualifier.column` resolves the qualifier through
 * the scope (root table, join alias or relation join alias); a bare name is
 * qualified by the current binding.
 */
function windowColumnRef(name: string, ctx: ExpressionCompilerContext): Node {
	const dotIdx = name.indexOf('.');
	if (dotIdx === -1) return expressionColumnRef(name, ctx);
	return expressionUserQualifiedColumnRef(
		name.slice(dotIdx + 1),
		name.slice(0, dotIdx),
		ctx,
	);
}

function isWindowOrderBy(
	orderBy: Decision['orderBy'],
): orderBy is readonly { column: string; direction?: 'ASC' | 'DESC' }[] {
	return (
		Array.isArray(orderBy) &&
		orderBy.every(
			(item) =>
				typeof item === 'object' &&
				item !== null &&
				'column' in item &&
				typeof item.column === 'string',
		)
	);
}

/**
 * Build a SortBy node for ORDER BY clause
 */
function buildSortBy(
	column: string,
	direction: 'ASC' | 'DESC' | undefined,
	ctx: ExpressionCompilerContext,
): Node {
	const colRef = windowColumnRef(column, ctx);

	const sortBy: SortBy = {
		node: colRef,
		sortby_dir: direction === 'DESC' ? 'SORTBY_DESC' : 'SORTBY_ASC',
		sortby_nulls: 'SORTBY_NULLS_DEFAULT',
	};

	return { SortBy: sortBy };
}

/**
 * Build a WindowDef (OVER clause)
 */
function buildWindowDef(
	decision: Decision,
	ctx: ExpressionCompilerContext,
): WindowDef {
	const partition = decision.partition;
	const orderBy = isWindowOrderBy(decision.orderBy)
		? decision.orderBy
		: undefined;
	const frame = decision.frame;

	// frameOptions: WINDOW_FRAME_DEFAULT is the default implicit frame (NONDEFAULT
	// bit not set → no frame clause emitted by deparser). Required for the OVER()
	// clause to be emitted correctly even when there are no PARTITION BY or ORDER BY.
	const windowDef: WindowDef = { frameOptions: WINDOW_FRAME_DEFAULT };

	// PARTITION BY
	if (partition && partition.length > 0) {
		windowDef.partitionClause = partition.map((col) =>
			windowColumnRef(col, ctx),
		);
	}

	// ORDER BY
	if (orderBy && orderBy.length > 0) {
		windowDef.orderClause = orderBy.map((item) =>
			buildSortBy(item.column, item.direction, ctx),
		);
	}

	// Frame clause (ROWS/RANGE BETWEEN ... AND ...): skipped for now,
	// PostgreSQL uses defaults when frame is not explicitly set.
	if (frame) {
		// Future: parse and emit frame clause
		void frame;
	}

	return windowDef;
}

/**
 * Build a window function call
 */
function buildWindowFunction(
	funcName: string,
	args: Node[],
	decision: Decision,
	ctx: ExpressionCompilerContext,
): Node {
	const windowDef = buildWindowDef(decision, ctx);

	return {
		FuncCall: {
			funcname: [{ String: { sval: funcName.toLowerCase() } }],
			...(args.length > 0 && { args }),
			over: windowDef,
		},
	};
}

/**
 * Factory for no-argument window function handlers (ROW_NUMBER, RANK, DENSE_RANK, etc.).
 * Produces: FUNC() OVER (PARTITION BY ... ORDER BY ...)
 */
function createNoArgWindowHandler(
	funcName: string,
	types: string[],
): ExpressionHandler {
	return {
		types,
		compile(
			decision: Decision,
			ctx: ExpressionCompilerContext,
			_state: CompilerState,
		): Node {
			return buildWindowFunction(funcName, [], decision, ctx);
		},
	};
}

/** ROW_NUMBER() OVER (...) handler */
export const rowNumberHandler = createNoArgWindowHandler('row_number', [
	'rowNumber',
	'ROW_NUMBER',
	'row_number',
]);

/** RANK() OVER (...) handler */
export const rankHandler = createNoArgWindowHandler('rank', ['rank', 'RANK']);

/** DENSE_RANK() OVER (...) handler */
export const denseRankHandler = createNoArgWindowHandler('dense_rank', [
	'denseRank',
	'DENSE_RANK',
	'dense_rank',
]);

/**
 * NTILE(n) handler
 */
export const ntileHandler: ExpressionHandler = {
	types: ['ntile', 'NTILE'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const n = decision.value ?? decision.args?.[0] ?? 4;
		const nRef = bindParameter(unwrapParamIntent(n), state);

		return buildWindowFunction('ntile', [nRef], decision, ctx);
	},
};

/**
 * Factory for LAG/LEAD-style window handlers: FUNC(column, offset, default) OVER (...).
 */
function createLagLeadHandler(
	funcName: string,
	types: string[],
): ExpressionHandler {
	const upperName = funcName.toUpperCase();
	return {
		types,
		compile(
			decision: Decision,
			ctx: ExpressionCompilerContext,
			state: CompilerState,
		): Node {
			const column = decision.column;
			if (!column) {
				throw new Error(`${upperName} requires a column`);
			}

			const colRef = windowColumnRef(column, ctx);

			const args: Node[] = [colRef];

			// Optional offset (default 1)
			const offset = decision.args?.[0] ?? 1;
			args.push(bindParameter(unwrapParamIntent(offset), state));

			let familyDefault: { value: unknown; param: Node } | undefined;
			// Optional default value
			const exactDefault = exactDefaultNode(decision.value);
			if (exactDefault !== undefined) {
				args.push(exactDefault);
			} else if (decision.value !== undefined) {
				assertCompatibleValue(decision.value, funcName);
				const bound = unwrapIssuedParamIntent(decision.value);
				const node = bindParameter(bound, state);
				const type = expressionNativeArrayType(column, ctx);
				if (type === undefined && expressionHasArrayFamily(column, ctx))
					familyDefault = { value: bound, param: node };
				args.push(
					type === undefined
						? node
						: guardInferredArrayValue(bound, node, type, funcName),
				);
			}

			const result = buildWindowFunction(funcName, args, decision, ctx);
			return familyDefault === undefined
				? result
				: guardArrayFamilyResult(
						familyDefault.value,
						familyDefault.param,
						colRef,
						result,
						funcName,
					);
		},
	};
}

/** LAG(column, offset, default) OVER (...) handler */
export const lagHandler = createLagLeadHandler('lag', ['lag', 'LAG']);

/** LEAD(column, offset, default) OVER (...) handler */
export const leadHandler = createLagLeadHandler('lead', ['lead', 'LEAD']);

/**
 * Factory for single-column window value handlers (FIRST_VALUE, LAST_VALUE).
 * Produces: FUNC(column) OVER (...)
 */
function createColumnWindowHandler(
	funcName: string,
	types: string[],
): ExpressionHandler {
	const upperName = funcName.toUpperCase();
	return {
		types,
		compile(
			decision: Decision,
			ctx: ExpressionCompilerContext,
			_state: CompilerState,
		): Node {
			const column = decision.column;
			if (!column) {
				throw new Error(`${upperName} requires a column`);
			}

			const colRef = windowColumnRef(column, ctx);

			return buildWindowFunction(funcName, [colRef], decision, ctx);
		},
	};
}

/** FIRST_VALUE(column) OVER (...) handler */
export const firstValueHandler = createColumnWindowHandler('first_value', [
	'firstValue',
	'FIRST_VALUE',
	'first_value',
]);

/** LAST_VALUE(column) OVER (...) handler */
export const lastValueHandler = createColumnWindowHandler('last_value', [
	'lastValue',
	'LAST_VALUE',
	'last_value',
]);

/**
 * Generic window function handler
 */
export const genericWindowHandler: ExpressionHandler = {
	types: ['window', 'windowFunc'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const funcName = decision.function;
		if (!funcName) {
			throw new Error('Window function requires function name');
		}

		// count() without a column → count(*) using agg_star
		const isCountStar =
			funcName.toLowerCase() === 'count' &&
			!decision.column &&
			(!decision.args || decision.args.length === 0);

		if (isCountStar) {
			const windowDef = buildWindowDef(decision, ctx);
			return {
				FuncCall: {
					funcname: [{ String: { sval: 'count' } }],
					agg_star: true,
					over: windowDef,
				},
			};
		}

		const args: Node[] = [];

		// Add column if specified
		if (decision.column) {
			args.push(windowColumnRef(decision.column, ctx));
		}

		// Add other args (e.g., offset for lag/lead)
		if (decision.args && Array.isArray(decision.args)) {
			for (const arg of decision.args) {
				args.push(bindParameter(unwrapParamIntent(arg), state));
			}
		}

		let familyDefault: { value: unknown; param: Node } | undefined;
		// Add default value for lag/lead
		const exactDefault = exactDefaultNode(decision.value);
		if (exactDefault !== undefined) {
			args.push(exactDefault);
		} else if (decision.value !== undefined) {
			assertCompatibleValue(decision.value, funcName);
			const bound = unwrapIssuedParamIntent(decision.value);
			const node = bindParameter(bound, state);
			const type =
				(funcName.toLowerCase() === 'lag' ||
					funcName.toLowerCase() === 'lead') &&
				decision.column
					? expressionNativeArrayType(decision.column, ctx)
					: undefined;
			if (
				type === undefined &&
				decision.column &&
				(funcName.toLowerCase() === 'lag' ||
					funcName.toLowerCase() === 'lead') &&
				expressionHasArrayFamily(decision.column, ctx)
			)
				familyDefault = { value: bound, param: node };
			args.push(
				type === undefined
					? node
					: guardInferredArrayValue(bound, node, type, funcName.toLowerCase()),
			);
		}

		const result = buildWindowFunction(funcName, args, decision, ctx);
		return familyDefault === undefined
			? result
			: guardArrayFamilyResult(
					familyDefault.value,
					familyDefault.param,
					args[0]!,
					result,
					funcName.toLowerCase(),
				);
	},
};
