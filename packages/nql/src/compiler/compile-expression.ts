/* biome-ignore-all lint/style/noNonNullAssertion: NQL AST node access requires non-null assertions on validated parse tree */
/**
 * @module compiler/compile-expression
 * Compiles NQL boolean expressions to WhereIntent (WHERE/HAVING clauses).
 */

import type {
	ExpressionIntent,
	ParamIntent,
	QueryIntent,
	SelectFieldsIntent,
	WhereAnyIntent,
	WhereComparisonIntent,
	WhereExpressionIntent,
	WhereInIntent,
	WhereIntent,
	WhereJsonContainsIntent,
	WhereJsonExistsIntent,
	WhereLikeIntent,
	WhereRangeIntent,
	WhereRelationFilterIntent,
} from '@dbsp/types';
import { isFieldRef, markNqlTrustedRelationFilter } from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/types.js';
import type {
	NqlAnyExpression,
	NqlBetweenExpression,
	NqlBinaryExpression,
	NqlComparisonExpression,
	NqlExpression,
	NqlFunctionCall,
	NqlInExpression,
	NqlIsNullExpression,
	NqlJsonAccessExpression,
	NqlJsonComparisonExpression,
	NqlRangeOpExpression,
	NqlRelationFilterExpression,
	NqlUnaryExpression,
} from '../parser/ast.js';
import { compileSubquery } from './compile-query.js';
import { expressionToOperand } from './compile-select.js';
import { expandDateRange, isDateRangePattern } from './date-range-patterns.js';
import {
	coerceToStringKey,
	expressionToRangeValue,
	type FilterField,
	filterField,
	isAggregateFunction,
	mapComparisonOperator,
	namedQueryInList,
	RELATION_FILTER_VALUE_POSITION,
	resolveBindingRelationFilter,
	resolveFilterValue,
	resolveNamedParam,
	type ValuePosition,
	writtenRow,
} from './expression-utils.js';
import type { CompilerContext, CompilerFns } from './types.js';

function paramValue(value: unknown): unknown {
	return value !== null &&
		typeof value === 'object' &&
		(value as Record<string, unknown>).kind === 'param'
		? (value as ParamIntent).value
		: value;
}

// ---------------------------------------------------------------------------
// Handler functions (extracted from switch cases)
// ---------------------------------------------------------------------------

/** Maximum number of items allowed in an ANY(:param) array to prevent memory pressure. */
export const MAX_ANY_ITEMS = 10000;

function compileLogical(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): WhereIntent {
	if (expr.type === 'binary') {
		const binary = expr as NqlBinaryExpression;
		if (binary.operator === 'and') {
			return {
				kind: 'and',
				conditions: [
					compileExpression(binary.left, ctx, fns),
					compileExpression(binary.right, ctx, fns),
				],
			};
		}
		if (binary.operator === 'or') {
			return {
				kind: 'or',
				conditions: [
					compileExpression(binary.left, ctx, fns),
					compileExpression(binary.right, ctx, fns),
				],
			};
		}
		/* v8 ignore start — defensive: only and/or reach here; arithmetic is in SELECT context -- @preserve */
		// Arithmetic binary → comparison context shouldn't reach here
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Unsupported binary operator in WHERE: ${binary.operator}`,
		);
		/* v8 ignore stop -- @preserve */
	}

	// unary
	const unary = expr as NqlUnaryExpression;
	if (unary.operator === 'not') {
		return {
			kind: 'not',
			condition: compileExpression(unary.operand, ctx, fns),
		};
	}
	/* v8 ignore next — defensive: only 'not' unary reaches WHERE context -- @preserve */
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Unsupported unary operator: ${unary.operator}`,
	);
}

/**
 * The output columns of a bound query (#1138), each named or `undefined` when
 * unnamed: `select id` exposes `id`, `select id as key` and
 * `select lower(title) as t` expose `key` and `t`. Undefined when the select
 * form does not list its columns.
 */
function bindingOutputColumns(
	query: QueryIntent,
): readonly (string | undefined)[] | undefined {
	const select = query.select;
	if (select && 'fields' in select)
		return (select as SelectFieldsIntent).fields;
	if (select?.type !== 'expressions') return undefined;
	return select.columns.map((column) => {
		const named = column as {
			alias?: unknown;
			as?: unknown;
			defaultRelationColumnLabel?: unknown;
		};
		// A relation column's default label (`posts.id`) reads as a relation path.
		if (named.defaultRelationColumnLabel === true) return undefined;
		if (typeof named.alias === 'string') return named.alias;
		if (typeof named.as === 'string') return named.as;
		return column.kind === 'column' ? column.column : undefined;
	});
}

/** `in (name)` reads the one column of the query of that name. */
function readNamedQuery(
	name: string,
	field: string,
	ctx: CompilerContext,
): QueryIntent {
	const columns = bindingOutputColumns(
		ctx.namedQueries.get(name) as QueryIntent,
	);
	if (columns === undefined) return { type: 'select', from: name };
	if (columns.length !== 1)
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`where ${field} in (${name}) needs a binding that exposes exactly one column; '${name}' exposes ${columns.length} (${columns.map((column) => column ?? 'an unnamed expression').join(', ')})`,
		);
	const [column] = columns;
	if (column === undefined)
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`where ${field} in (${name}) needs the binding's column to have a name; alias it in the binding (select … as name)`,
		);
	return {
		type: 'select',
		from: name,
		select: { type: 'fields', fields: [column] },
	};
}

/**
 * The right side of a comparison: a name is a column of a row the condition
 * can read, and an expression compiles into the predicate (#1815). Inside a relation filter, or
 * against a column reached through a relation, the table an expression's
 * columns would be read from is not settled, so an expression is refused.
 */
function inRelationScope(ctx: CompilerContext, field: string): boolean {
	return ctx.quantifiers !== undefined || field.includes('.');
}

function filterOperand(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
	field: string,
): unknown {
	return expr.type === 'path' || inRelationScope(ctx, field)
		? resolveFilterValue(expr, ctx, RELATION_FILTER_VALUE_POSITION)
		: expressionToOperand(expr, ctx, fns);
}

function compileComparison(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): WhereIntent {
	const comp = expr as NqlComparisonExpression;

	// JSON access on LHS: data->'key' = 'val'
	if (comp.left.type === 'jsonAccess') {
		const jsonLeft = comp.left as NqlJsonAccessExpression;
		const base = filterField(jsonLeft.base, ctx);
		/* v8 ignore start — defensive: jsonAccess base is always a path expression -- @preserve */
		if (!base) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				'JSON access base must be a field reference',
			);
		}
		/* v8 ignore stop -- @preserve */
		if (comp.operator === 'like')
			return jsonLike(comp, base, jsonLeft.path, jsonLeft.mode, '->', ctx);
		const operator = mapComparisonOperator(comp.operator);
		const value = filterOperand(comp.right, ctx, fns, base.field);
		const intent = {
			kind: 'comparison',
			...base,
			operator,
			value,
			jsonPath: jsonLeft.path,
			jsonMode: jsonLeft.mode,
		} satisfies WhereComparisonIntent;
		return intent;
	}

	// JSON function on LHS: json_extract_text(data, 'key') = 'val'
	if (comp.left.type === 'function') {
		const fn = comp.left.name.toLowerCase();
		if (fn === 'json_extract' || fn === 'json_extract_text') {
			/* v8 ignore start — defensive: parser guarantees at least 2 args for json_extract -- @preserve */
			if (comp.left.args.length < 2) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`${fn}() requires at least 2 arguments`,
				);
			}
			/* v8 ignore stop -- @preserve */
			const base = filterField(comp.left.args[0]!, ctx);
			/* v8 ignore start — defensive: first arg is always a field reference -- @preserve */
			if (!base) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`${fn}() first argument must be a field reference`,
				);
			}
			/* v8 ignore stop -- @preserve */
			// Each path argument after the first is a JSON key: must be a string literal
			// or a single identifier. String(resolveFilterValue(...)) would silently emit
			// '[object Object]' for path expressions — use coerceToStringKey instead.
			const keys = comp.left.args
				.slice(1)
				.map((a) => coerceToStringKey(a, `${fn}() path argument`, ctx));
			if (comp.operator === 'like')
				return jsonLike(
					comp,
					base,
					keys,
					fn === 'json_extract' ? 'json' : 'text',
					'json_extract()',
					ctx,
				);
			const operator = mapComparisonOperator(comp.operator);
			const value = filterOperand(comp.right, ctx, fns, base.field);
			const intent = {
				kind: 'comparison',
				...base,
				operator,
				value,
				jsonPath: keys,
				jsonMode: fn === 'json_extract' ? 'json' : 'text',
			} satisfies WhereComparisonIntent;
			return intent;
		}
	}

	const havingAggregateComparison = compileHavingAggregateComparison(
		comp,
		ctx,
		fns,
	);
	if (havingAggregateComparison) return havingAggregateComparison;
	if (ctx.quantifiers !== undefined && comp.left.type === 'function') {
		const fn = comp.left.name.toLowerCase();
		if (isAggregateFunction(fn))
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`${fn}() is an aggregate, and the condition of a relation quantifier tests one related row at a time. Compare a column of that row instead.`,
			);
	}

	const target = filterField(comp.left, ctx);
	/* v8 ignore start — defensive: parser guarantees LHS is a path expression -- @preserve */
	if (!target) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Left side of comparison must be a field reference',
		);
	}
	/* v8 ignore stop -- @preserve */

	// Handle LIKE specially: RHS must be a string literal or single-segment identifier path.
	// Dotted paths and expression nodes are rejected by coerceToStringKey().
	// String(resolveFilterValue(...)) would silently yield '[object Object]' for path refs.
	if (comp.operator === 'like') {
		const pattern = coerceToStringKey(comp.right, 'LIKE pattern', ctx);
		return {
			kind: 'like',
			...target,
			pattern,
		};
	}

	const operator = mapComparisonOperator(comp.operator);
	const value = filterOperand(comp.right, ctx, fns, target.field);

	const intent: WhereComparisonIntent = {
		kind: 'comparison',
		...target,
		operator,
		value,
	};
	return intent;
}

/** `like` on the text of a JSON value: `data->>'x' like 'a%'`. */
function jsonLike(
	comp: NqlComparisonExpression,
	base: NonNullable<ReturnType<typeof filterField>>,
	jsonPath: readonly (string | ParamIntent)[],
	mode: 'json' | 'text',
	written: string,
	ctx: CompilerContext,
): WhereLikeIntent {
	if (mode === 'json')
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`like matches text, and ${written} gives a JSON value. Extract the text with ->> or json_extract_text().`,
		);
	return {
		kind: 'like',
		...base,
		pattern: coerceToStringKey(comp.right, 'LIKE pattern', ctx),
		jsonPath,
	};
}

function compileHavingAggregateComparison(
	comp: NqlComparisonExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): WhereExpressionIntent | null {
	if (ctx.currentHavingAliases === undefined || comp.left.type !== 'function') {
		return null;
	}

	const fn = (comp.left as NqlFunctionCall).name.toLowerCase();
	if (fn !== 'count' || (comp.left as NqlFunctionCall).args.length !== 0) {
		return null;
	}

	const exprIntent: ExpressionIntent = {
		kind: 'aggregate',
		function: 'count',
		field: '*',
	};
	return {
		kind: 'expression',
		expr: exprIntent,
		operator: mapComparisonOperator(comp.operator),
		value: expressionToOperand(comp.right, ctx, fns),
	};
}

function compileRange(
	expr: NqlExpression,
	ctx: CompilerContext,
	_fns: CompilerFns,
): WhereIntent {
	const rangeExpr = expr as NqlRangeOpExpression;
	const target = filterField(rangeExpr.left, ctx);
	/* v8 ignore start — defensive: parser guarantees LHS is a path expression -- @preserve */
	if (!target) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Left side of range operator must be a field reference',
		);
	}
	/* v8 ignore stop -- @preserve */
	// Handle both range literals and scalar values
	let rangeValue: string | unknown;
	if (rangeExpr.range) {
		rangeValue = expressionToRangeValue(rangeExpr.range);
	} else if (rangeExpr.scalar) {
		// Scalar value for "contains" operator (e.g., contains 25)
		rangeValue = resolveFilterValue(rangeExpr.scalar, ctx);
		assertNoColumn(rangeValue, `the value of '${rangeExpr.operator}'`);
	} /* v8 ignore start — defensive: parser guarantees range or scalar -- @preserve */ else {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Range operator requires either a range literal or scalar value',
		);
	}
	/* v8 ignore stop -- @preserve */
	const result: WhereRangeIntent = {
		kind: 'range',
		...target,
		operator: rangeExpr.operator,
		operandRole: rangeExpr.range
			? 'range'
			: Array.isArray(paramValue(rangeValue))
				? 'array'
				: rangeExpr.operator === 'contains'
					? 'element'
					: 'range',
		value: rangeValue as WhereRangeIntent['value'],
	};
	return result;
}

function compileMembership(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): WhereIntent {
	if (expr.type === 'any') {
		const anyExpr = expr as NqlAnyExpression;
		const target = filterField(anyExpr.column, ctx);
		/* v8 ignore start — defensive: parser guarantees ANY LHS is a path expression -- @preserve */
		if (!target) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				'ANY expression must reference a field',
			);
		}
		/* v8 ignore stop -- @preserve */
		const valuesParam = resolveNamedParam(ctx, anyExpr.paramName);
		const rawValues = valuesParam.value;
		if (!Array.isArray(rawValues)) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`ANY(:${anyExpr.paramName}) requires an array argument`,
			);
		}
		if (rawValues.length > ctx.maxAnyItems) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`ANY(:${anyExpr.paramName}) array length ${rawValues.length} exceeds maximum of ${ctx.maxAnyItems}`,
			);
		}
		const result = {
			kind: 'any',
			...target,
			values: valuesParam,
		} satisfies WhereAnyIntent;
		return result;
	}

	// in
	const inExpr = expr as NqlInExpression;
	const target = filterField(inExpr.expression, ctx);
	/* v8 ignore start — defensive: parser guarantees IN LHS is a path expression -- @preserve */
	if (!target) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'IN expression must reference a field',
		);
	}
	/* v8 ignore stop -- @preserve */

	let values: unknown[];
	if (Array.isArray(inExpr.values)) {
		const named = namedQueryInList(inExpr.values, ctx);
		if (named !== undefined) {
			const result: WhereInIntent = {
				kind: 'in',
				...target,
				subquery: readNamedQuery(named, target.field, ctx),
			};
			return inExpr.negated ? { kind: 'not', condition: result } : result;
		}
		// Inside a relation filter, a comparison of a column with an
		// expression is refused too, so the list gets the relation message
		// rather than advice to write such comparisons.
		const position: ValuePosition = inRelationScope(ctx, target.field)
			? RELATION_FILTER_VALUE_POSITION
			: {
					where: 'in an IN list',
					reason: 'the list is bound as data',
					instead: (text) => {
						const comparison = `${target.field} = ${text ?? '<expression>'} or ...`;
						return `Write the comparisons instead (${inExpr.negated ? `not (${comparison})` : comparison}), or use literals and named parameters in the list.`;
					},
				};
		values = inExpr.values.map((v) => resolveFilterValue(v, ctx, position));

		// Amendment 11: detect if ALL values are date range patterns → expand to OR of ANDs
		const dateRangeValues = values.filter(
			(v): v is string => typeof v === 'string' && isDateRangePattern(v),
		);
		if (dateRangeValues.length > 0) {
			if (dateRangeValues.length !== values.length) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					'Cannot mix date range patterns with regular values in IN list. ' +
						'Use all date ranges or all literals.',
				);
			}
			return expandDateRangeList(target, dateRangeValues, inExpr.negated);
		}
	} else if ('type' in inExpr.values && inExpr.values.type === 'subquery') {
		// Subquery is a full QueryIntent — contextual validation at adapter level
		// Subqueries in IN clauses are always simple queries, never set operations.
		const subquery = compileSubquery(inExpr.values.query, ctx, fns);

		// Subquery branch: omit `values` per XOR constraint on WhereInIntent
		const result: WhereInIntent = {
			kind: 'in',
			...target,
			subquery,
		};

		if (inExpr.negated) {
			return { kind: 'not', condition: result };
		}

		return result;
	} else if ('type' in inExpr.values && inExpr.values.type === 'dateRange') {
		// Single date range: 'YYYY-Q1' → >= start AND < end (half-open)
		return expandDateRangeList(target, [inExpr.values.value], inExpr.negated);
	} else {
		values = [];
	}

	// A list is bound as one array of data: a column in it is compared on its own.
	const columns = values.filter(isFieldRef);
	const data = values.filter((value) => !isFieldRef(value));
	// Values branch: omit `subquery` per XOR constraint on WhereInIntent
	const list: WhereInIntent = { kind: 'in', ...target, values: data };
	const result: WhereIntent =
		columns.length === 0
			? list
			: {
					kind: 'or',
					conditions: [
						...(data.length > 0 ? [list] : []),
						...columns.map(
							(value): WhereComparisonIntent => ({
								kind: 'comparison',
								...target,
								operator: 'eq',
								value,
							}),
						),
					],
				};

	if (inExpr.negated) {
		return { kind: 'not', condition: result };
	}

	return result;
}

function compileBetween(
	expr: NqlExpression,
	ctx: CompilerContext,
	_fns: CompilerFns,
): WhereIntent {
	const between = expr as NqlBetweenExpression;
	const target = filterField(between.expression, ctx);
	/* v8 ignore start — defensive: parser guarantees BETWEEN LHS is a path -- @preserve */
	if (!target) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'BETWEEN expression must reference a field',
		);
	}
	/* v8 ignore stop -- @preserve */

	const lower = resolveFilterValue(between.low, ctx);
	const upper = resolveFilterValue(between.high, ctx);
	for (const bound of [lower, upper]) assertNoColumn(bound, 'a BETWEEN bound');
	const lowerValue = paramValue(lower);
	const upperValue = paramValue(upper);

	assertBetweenBoundValueAllowed('lower', between.low, lowerValue);
	assertBetweenBoundValueAllowed('upper', between.high, upperValue);

	const value = { lower, upper };
	return {
		kind: 'range',
		...target,
		operator: 'between',
		value,
	};
}

/** A position whose value is bound as data cannot read a column. */
function assertNoColumn(value: unknown, position: string): void {
	if (!isFieldRef(value)) return;
	const name = value.alias ? `${value.alias}.${value.column}` : value.column;
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Column '${name}' cannot be ${position}, which is bound as data. Use a literal or a named parameter.`,
	);
}

function assertBetweenBoundValueAllowed(
	position: 'lower' | 'upper',
	expr: NqlExpression,
	value: unknown,
): void {
	if (
		value === null ||
		typeof value === 'number' ||
		typeof value === 'string' ||
		typeof value === 'bigint' ||
		value instanceof Date
	) {
		return;
	}

	const paramSuffix = expr.type === 'namedParam' ? `; param :${expr.name}` : '';
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`BETWEEN ${position} bound must be a literal number, string, or date, or a bigint param; got type ${typeof value}${paramSuffix}.`,
	);
}

function compileNull(expr: NqlExpression, ctx: CompilerContext): WhereIntent {
	const isNull = expr as NqlIsNullExpression;
	const target = filterField(isNull.expression, ctx);
	/* v8 ignore start — defensive: parser guarantees IS NULL LHS is a path -- @preserve */
	if (!target) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'IS NULL expression must reference a field',
		);
	}
	/* v8 ignore stop -- @preserve */

	return {
		kind: 'null',
		...target,
		operator: isNull.negated ? 'isNotNull' : 'isNull',
	};
}

function compileJson(
	expr: NqlExpression,
	ctx: CompilerContext,
	_fns: CompilerFns,
): WhereIntent {
	if (expr.type === 'function') {
		// JSON function notation in WHERE context
		const fn = expr.name.toLowerCase();
		if (fn === 'json_contains' || fn === 'json_contained_by') {
			/* v8 ignore start — defensive: parser guarantees at least 2 args -- @preserve */
			if (expr.args.length < 2) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`${fn}() requires 2 arguments: field and value`,
				);
			}
			/* v8 ignore stop -- @preserve */
			const target = filterField(expr.args[0]!, ctx);
			/* v8 ignore start — defensive: first arg is always a field reference -- @preserve */
			if (!target) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`${fn}() first argument must be a field reference`,
				);
			}
			/* v8 ignore stop -- @preserve */
			const jsonValue = resolveFilterValue(expr.args[1]!, ctx);
			assertNoColumn(jsonValue, `the value of ${fn}()`);
			const intent = {
				kind: 'jsonContains',
				...target,
				value: jsonValue,
				reversed: fn === 'json_contained_by',
			} satisfies WhereJsonContainsIntent;
			return intent;
		}
		if (fn === 'json_exists') {
			/* v8 ignore start — defensive: parser guarantees at least 2 args -- @preserve */
			if (expr.args.length < 2) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`${fn}() requires 2 arguments: field and key`,
				);
			}
			/* v8 ignore stop -- @preserve */
			const target = filterField(expr.args[0]!, ctx);
			/* v8 ignore start — defensive: first arg is always a field reference -- @preserve */
			if (!target) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`${fn}() first argument must be a field reference`,
				);
			}
			/* v8 ignore stop -- @preserve */
			// Route through coerceToStringKey: handles single-segment path identifiers
			// (e.g. json_exists(data, email) → key='email') and rejects dotted paths
			// and non-string values that would silently yield '[object Object]'.
			const key = coerceToStringKey(expr.args[1]!, `${fn}() key`, ctx);
			return {
				kind: 'jsonExists',
				...target,
				key,
			} satisfies WhereJsonExistsIntent;
		}
		/* v8 ignore next — defensive: only json_* functions reach WHERE context -- @preserve */
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Unsupported function in WHERE context: ${fn}()`,
		);
	}

	// jsonComparison
	const jsonComp = expr as NqlJsonComparisonExpression;
	const target = filterField(jsonComp.left, ctx);
	/* v8 ignore start — defensive: parser guarantees LHS is a path expression -- @preserve */
	if (!target) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Left side of JSON comparison must be a field reference',
		);
	}
	/* v8 ignore stop -- @preserve */

	if (jsonComp.operator === '?') {
		// S-3: String(resolveFilterValue(...)) would silently yield '[object Object]'
		// for path expressions — use coerceToStringKey to reject non-string RHS.
		const key = coerceToStringKey(jsonComp.right, '? operator key', ctx);
		return {
			kind: 'jsonExists',
			...target,
			key,
		} satisfies WhereJsonExistsIntent;
	}

	// @> or <@
	const jsonValue = resolveFilterValue(jsonComp.right, ctx);
	assertNoColumn(jsonValue, `the value of '${jsonComp.operator}'`);
	const intent = {
		kind: 'jsonContains',
		...target,
		value: jsonValue,
		reversed: jsonComp.operator === '<@',
	} satisfies WhereJsonContainsIntent;
	return intent;
}

function compileRelationFilter(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): WhereIntent {
	// SPEC-002: Cross-table relation filters
	const relFilter = expr as NqlRelationFilterExpression;
	// Resolve the final relation target for inner scope validation.
	const prevRelationTarget = ctx.currentRelationTarget;
	// A nested quantifier starts from the table its enclosing quantifier
	// reached; only the outermost one starts from the query's table, which
	// may be a binding (#1828). The row that a write writes is its table's,
	// even when a binding has the table's name (#2045).
	const sourceTable = prevRelationTarget ?? ctx.currentFromTable;
	const bindingRelation =
		prevRelationTarget === undefined &&
		ctx.currentFromTable &&
		!writtenRow(ctx, ctx.currentFromTable) &&
		relFilter.relation[0]
			? resolveBindingRelationFilter(
					ctx,
					ctx.currentFromTable,
					relFilter.relation,
				)
			: undefined;
	const prevQuantifiers = ctx.quantifiers;
	const prevHavingAliases = ctx.currentHavingAliases;
	let where: WhereIntent;
	try {
		if (sourceTable && relFilter.relation[0] && ctx.validator) {
			ctx.currentRelationTarget =
				bindingRelation?.targetTable ??
				ctx.validator.resolveRelationPathTarget(
					sourceTable,
					relFilter.relation,
					`${relFilter.mode}('${relFilter.relation.join('.')}')`,
				);
		}
		ctx.quantifiers = [
			...(prevQuantifiers ?? []),
			{
				source: sourceTable,
				target: ctx.validator ? ctx.currentRelationTarget : undefined,
				alias: relFilter.alias,
			},
		];
		// The body tests rows of a relation: no select alias is in its scope.
		ctx.currentHavingAliases = undefined;
		where = compileExpression(relFilter.condition, ctx, fns);
	} finally {
		// Restored on a refusal too, so a reused compiler starts clean.
		ctx.currentRelationTarget = prevRelationTarget;
		ctx.quantifiers = prevQuantifiers;
		ctx.currentHavingAliases = prevHavingAliases;
	}
	const relationFilterIntent: WhereRelationFilterIntent = {
		kind: 'relationFilter',
		relation: relFilter.relation,
		where,
		mode: relFilter.mode,
		...(relFilter.alias !== undefined && { alias: relFilter.alias }),
		...(bindingRelation !== undefined && {
			targetTable: bindingRelation.targetTable,
			sourceColumn: bindingRelation.sourceColumn,
			targetColumn: bindingRelation.targetColumn,
		}),
	};
	return bindingRelation
		? markNqlTrustedRelationFilter(relationFilterIntent, {
				relation: bindingRelation.relation,
				targetTable: bindingRelation.targetTable,
				sourceColumn: bindingRelation.sourceColumn,
				targetColumn: bindingRelation.targetColumn,
				hops: bindingRelation.hops,
				...(bindingRelation.cardinality !== undefined && {
					cardinality: bindingRelation.cardinality,
				}),
			})
		: relationFilterIntent;
}

// ---------------------------------------------------------------------------
// Date range helpers
// ---------------------------------------------------------------------------

/**
 * Expand one or more date range patterns into a WhereIntent.
 *
 * - Single pattern → WhereAndIntent (gte + lt)
 * - Multiple patterns → WhereOrIntent containing N WhereAndIntent children
 * - Negated → wraps in WhereNotIntent
 */
function expandDateRangeList(
	target: FilterField,
	patterns: string[],
	negated: boolean,
): WhereIntent {
	const conditions = patterns.map((pattern) => {
		const { start, end } = expandDateRange(pattern);
		// Both bounds test one value: through a relation, one related row.
		return {
			kind: 'and',
			oneRow: true,
			conditions: [
				{
					kind: 'comparison',
					...target,
					operator: 'gte',
					value: start,
				} satisfies WhereComparisonIntent,
				{
					kind: 'comparison',
					...target,
					operator: 'lt',
					value: end,
				} satisfies WhereComparisonIntent,
			],
		} as WhereIntent;
	});

	const result: WhereIntent =
		conditions.length === 1 ? conditions[0]! : { kind: 'or', conditions };

	if (negated) {
		return { kind: 'not', condition: result };
	}

	return result;
}

// ---------------------------------------------------------------------------
// Main dispatcher (thin switch)
// ---------------------------------------------------------------------------

/**
 * Compile a boolean expression to a WhereIntent tree.
 */
export function compileExpression(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): WhereIntent {
	switch (expr.type) {
		case 'binary':
		case 'unary':
			return compileLogical(expr, ctx, fns);
		case 'comparison':
			return compileComparison(expr, ctx, fns);
		case 'rangeOp':
			return compileRange(expr, ctx, fns);
		case 'in':
		case 'any':
			return compileMembership(expr, ctx, fns);
		case 'between':
			return compileBetween(expr, ctx, fns);
		case 'isNull':
			return compileNull(expr, ctx);
		case 'jsonComparison':
		case 'function':
			return compileJson(expr, ctx, fns);
		case 'relationFilter':
			return compileRelationFilter(expr, ctx, fns);
		case 'case':
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				'CASE in WHERE not supported. ' +
					'Use a computed column in SELECT or a relation filter instead.',
			);
		case 'exists':
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				'EXISTS (subquery) is not supported in NQL. ' +
					'Use relation filters instead:\n' +
					'  orders | with customer | where customer.active = true\n' +
					'  orders | where exists(customer, active = true)\n' +
					'These compile to efficient EXISTS subqueries automatically.',
			);
		/* v8 ignore next — defensive: all parser-produced expression types are handled above -- @preserve */
		default:
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Unsupported expression type in WHERE: ${expr.type}`,
			);
	}
}
