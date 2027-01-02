/* biome-ignore-all lint/style/noNonNullAssertion: NQL AST node access requires non-null assertions on validated parse tree */
/**
 * @module compiler/compile-select
 * Compiles NQL SELECT clauses to SelectIntent and ExpressionIntent.
 */

import {
	type AggregateFunction,
	type AggregateWindowIntent,
	EXPRESSION_BRAND,
	type ExpressionIntent,
	isNqlSelectWindowFunctionAllowed,
	isParamIntent,
	isRankingWindowFunction,
	type LiteralExpressionIntent,
	NQL_SELECT_AGGREGATE_FUNCTIONS,
	NQL_SELECT_JSON_FUNCTIONS,
	NQL_SELECT_SCALAR_FUNCTIONS,
	type OffsetWindowIntent,
	type ParamIntent,
	type PseudoColumnTraversal,
	type RankingWindowIntent,
	type SelectIntent,
	type WindowFunction,
} from '@dbsp/types';
import {
	issueValue,
	markNqlTrustedRelationFilter,
	NQL_EXPRESSION_IDENTITY,
} from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/types.js';
import {
	constantNumber,
	type LoweredNumber,
	lowerNumber,
	wholeCount,
} from '../number-literal.js';
import type {
	NqlBooleanLiteral,
	NqlCaseExpression,
	NqlComparisonExpression,
	NqlExpression,
	NqlNumberLiteral,
	NqlPathExpression,
	NqlSelectClause,
	NqlSelectExpression,
	NqlSelectItem,
	NqlStringLiteral,
	NqlUnaryExpression,
	NqlWindowExpression,
} from '../parser/ast.js';
import { compileSubquery } from './compile-query.js';
import {
	assertDepthHint,
	assertNoBindingRelationConstruct,
	assertNoBindingRelationPath,
	coerceToStringKey,
	expressionToField,
	expressionToValue,
	isAggregateFunction,
	isBindingTable,
	negatedNumberLiteral,
	refuseExpressionIn,
	refuseValueExpression,
	resolveBindingRecursiveRelationColumn,
	resolveBindingRelationColumn,
	resolveIntegerCount,
	type ValuePosition,
	validateColumnForTable,
} from './expression-utils.js';
import type { CompilerContext, CompilerFns } from './types.js';

function paramExpressionIntent(
	param: ParamIntent,
	alias?: string,
): ExpressionIntent {
	const intent: Record<string, unknown> = { ...param };
	if (alias !== undefined) intent.as = alias;
	return intent as unknown as ExpressionIntent;
}

function literalExpressionIntent(
	value: LiteralExpressionIntent['value'],
	alias?: string,
): ExpressionIntent {
	const intent: Record<string, unknown> = {
		kind: 'literal',
		value,
	};
	if (alias !== undefined) intent.as = alias;
	return intent as unknown as ExpressionIntent;
}

/** The value of a literal expression: a number is lowered from its digits. */
function literalValue(
	expr: NqlStringLiteral | NqlNumberLiteral | NqlBooleanLiteral,
): LiteralExpressionIntent['value'] {
	return expr.type === 'number' ? constantNumber(expr.value) : expr.value;
}

function resolveLagLeadOffset(
	expr: NqlExpression,
	ctx: CompilerContext,
): number {
	if (expr.type === 'number') {
		const offset = wholeCount(expr.value);
		if (offset !== undefined) return offset;
	}
	if (expr.type === 'namedParam') {
		const resolved = resolveIntegerCount(expr, ctx, 'lag/lead offset');
		return isParamIntent(resolved) ? resolved.value : resolved;
	}
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		'lag/lead offset must resolve to a non-negative safe integer',
	);
}

function throwUnsupportedSelectFunction(fn: string): never {
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Unsupported function in SELECT context: ${fn}()`,
	);
}

const SELECT_SCALAR_FUNCTION_NAMES: ReadonlySet<string> = new Set([
	...NQL_SELECT_AGGREGATE_FUNCTIONS,
	...NQL_SELECT_JSON_FUNCTIONS,
	...NQL_SELECT_SCALAR_FUNCTIONS,
]);

function resolveBindingRelationInclude(
	ctx: CompilerContext,
	bindingName: string | undefined,
	relationPath: readonly string[],
): boolean {
	if (!isBindingTable(ctx, bindingName)) return false;
	if (!bindingName || !ctx.validator) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Query '${bindingName ?? '<unknown>'}' reads from an NQL binding and cannot use relation include '${relationPath.join('.')}' (ref-#192): model metadata is not available.`,
		);
	}
	ctx.validator.resolveVirtualBindingScalarRelationForInclude(
		bindingName,
		relationPath,
	);
	return true;
}

function validateSelectPathExpression(
	expr: NqlPathExpression,
	ctx: CompilerContext,
): void {
	if (!ctx.currentFromTable) return;

	const { segments } = expr;
	if (segments.length === 1) {
		validateColumnForTable(ctx, ctx.currentFromTable, segments[0]!);
		return;
	}

	const firstSegmentLower = segments[0]!.toLowerCase();
	if (ctx.pseudoColumnKeywords.has(firstSegmentLower)) {
		assertNoBindingRelationConstruct(
			ctx,
			ctx.currentFromTable,
			'use pseudo-column traversals',
			segments[0]!,
		);
		let i = 1;
		while (
			i < segments.length &&
			ctx.pseudoColumnKeywords.has(segments[i]!.toLowerCase())
		) {
			i++;
		}
		if (i < segments.length) {
			validateColumnForTable(ctx, ctx.currentFromTable, segments[i]!);
		}
		return;
	}

	assertNoBindingRelationPath(ctx, ctx.currentFromTable, segments.join('.'));
	if (!ctx.validator) return;
	const targetTable = ctx.validator.resolveRelationPathTarget(
		ctx.currentFromTable,
		segments.slice(0, -1),
		`'${segments.join('.')}'`,
	);
	if (targetTable && !ctx.validator.isKnownCteTable(targetTable)) {
		ctx.validator.validateColumn(targetTable, segments[segments.length - 1]!);
	}
}

function expressionToValidatedField(
	expr: NqlExpression,
	ctx: CompilerContext,
): string | null {
	const field = expressionToField(expr);
	if (field && expr.type === 'path') {
		validateSelectPathExpression(expr, ctx);
	}
	return field;
}

/**
 * Compile a SELECT clause to a SelectIntent.
 */
export function compileSelectClause(
	clause: NqlSelectClause,
	ctx: CompilerContext,
	fns: CompilerFns,
): SelectIntent {
	if (clause.items.length === 1 && clause.items[0]?.type === 'star') {
		return { type: 'all' };
	}

	// Check if all items are simple field references
	const simpleFields: string[] = [];
	const expressions: ExpressionIntent[] = [];
	let hasExpressions = false;

	for (const item of clause.items) {
		if (item.type === 'star') {
			// Star in multi-item select → use column with special '*' marker
			hasExpressions = true;
			expressions.push({ kind: 'column', column: '*' });
		} else if (item.type === 'relationStar') {
			// relation.* → use relationColumn with '*' as column
			hasExpressions = true;
			const relation = item.relation.join('.');
			if (
				!resolveBindingRelationInclude(ctx, ctx.currentFromTable, item.relation)
			) {
				assertNoBindingRelationConstruct(
					ctx,
					ctx.currentFromTable,
					'select relation columns',
					relation,
				);
			}
			expressions.push({
				kind: 'relationColumn',
				relationColumnLabelOrigin: 'nql',
				relation,
				column: '*',
				as: `${relation}.*`,
			});
		} else if (item.type === 'expression') {
			const expr = item.expression;
			if (expr.type === 'path' && expr.segments.length === 1 && !item.alias) {
				// Simple field reference
				validateSelectPathExpression(expr, ctx);
				simpleFields.push(expr.segments[0]!);
			} else {
				hasExpressions = true;
			}
			expressions.push(compileSelectExpression(item, ctx, fns));
		}
	}

	if (!hasExpressions) {
		return { type: 'fields', fields: simpleFields };
	}

	return { type: 'expressions', columns: expressions };
}

/**
 * Lower an NQL expression used as a SELECT expression operand.
 *
 * Simple path references stay as field strings for compatibility with existing
 * select-expression handlers. Compound expressions are recursively lowered to
 * ExpressionIntent objects so they can be reconstructed by the adapter instead
 * of being bound as opaque values.
 */
function expressionToSelectValue(
	valueExpr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): unknown {
	const field = expressionToValidatedField(valueExpr, ctx);
	if (field) return field;
	if (valueExpr.type === 'namedParam') {
		return expressionToValue(valueExpr, ctx);
	}
	if (valueExpr.type === 'number') {
		const value = lowerNumber(valueExpr.value);
		return typeof value === 'number' ? value : numberOperand(value);
	}
	if (valueExpr.type === 'string' || valueExpr.type === 'boolean') {
		return valueExpr.value;
	}
	if (valueExpr.type === 'null') {
		return null;
	}
	if (valueExpr.type === 'rangeLiteral' || valueExpr.type === 'dateRange') {
		return valueExpr.value;
	}
	return issueValue(
		compileExpressionToIntent(valueExpr, ctx, fns),
		NQL_EXPRESSION_IDENTITY,
	);
}

/**
 * A number where an expression goes: a constant, never a parameter.
 * PostgreSQL gives a parameter the type of its neighbours, and a constant the
 * type its digits have.
 */
function numberOperand(value: LoweredNumber): unknown {
	return issueValue(literalExpressionIntent(value), NQL_EXPRESSION_IDENTITY);
}

/**
 * Lower an operand of an arithmetic intent. The intent reads a plain string
 * operand as a column and binds a plain number, so both literals are passed as
 * literal intents: in `salary + 'bonus'`, `'bonus'` is text, never the column
 * `bonus`, and in `salary * 1.1`, `1.1` is a numeric constant.
 */
function arithmeticOperand(
	operand: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): unknown {
	const field = expressionToValidatedField(operand, ctx);
	if (field) return field;
	const number = negatedNumberLiteral(operand, constantNumber);
	if (number !== undefined) return numberOperand(number);
	if (operand.type === 'string') {
		return issueValue(
			literalExpressionIntent(operand.value),
			NQL_EXPRESSION_IDENTITY,
		);
	}
	return expressionToSelectValue(operand, ctx, fns);
}

/**
 * Lower an NQL expression used as a SELECT function argument.
 *
 * This is intentionally recursive. It is the NQL-side half of the adapter's
 * nested SELECT-expression reconstruction path.
 */
function expressionToFunctionArg(
	valueExpr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): unknown {
	const field = expressionToValidatedField(valueExpr, ctx);
	if (field) return field;
	if (valueExpr.type === 'namedParam') {
		return expressionToValue(valueExpr, ctx);
	}
	if (
		valueExpr.type === 'string' ||
		valueExpr.type === 'number' ||
		valueExpr.type === 'boolean'
	) {
		return issueValue(
			literalExpressionIntent(literalValue(valueExpr)),
			NQL_EXPRESSION_IDENTITY,
		);
	}
	if (valueExpr.type === 'null') {
		return issueValue(literalExpressionIntent(null), NQL_EXPRESSION_IDENTITY);
	}
	if (valueExpr.type === 'rangeLiteral' || valueExpr.type === 'dateRange') {
		return issueValue(
			literalExpressionIntent(valueExpr.value),
			NQL_EXPRESSION_IDENTITY,
		);
	}
	return issueValue(
		compileExpressionToIntent(valueExpr, ctx, fns),
		NQL_EXPRESSION_IDENTITY,
	);
}

/**
 * Compile a single SELECT item to an ExpressionIntent.
 */
function compileSelectExpression(
	item: NqlSelectItem,
	ctx: CompilerContext,
	fns: CompilerFns,
): ExpressionIntent {
	/* v8 ignore start — defensive: star items are handled in compileSelectClause before reaching here -- @preserve */
	if (item.type === 'star') {
		return { kind: 'column', column: '*' };
	}
	/* v8 ignore stop -- @preserve */

	/* v8 ignore next — defensive: relationStar items are handled in compileSelectClause -- @preserve */
	if (item.type === 'relationStar') {
		const relation = item.relation.join('.');
		return {
			kind: 'relationColumn',
			relationColumnLabelOrigin: 'nql',
			relation,
			column: '*',
			as: `${relation}.*`,
		};
	}

	// From here item.type === 'expression', alias is available
	const exprItem = item as NqlSelectExpression;
	const expr = exprItem.expression;

	// Check for functions (aggregate or regular)
	if (expr.type === 'function') {
		const fn = expr.name.toLowerCase();
		if (isAggregateFunction(fn)) {
			let field: string | undefined;
			let firstArgAsExtraArg: unknown[] | undefined;
			if (expr.args.length === 0) {
				if (fn === 'count') {
					field = '*';
				} /* v8 ignore start — defensive: the visitor checks the arguments of a program -- @preserve */ else {
					throw new Error(
						`Aggregate function ${fn}() requires at least one argument`,
					);
				}
				/* v8 ignore stop -- @preserve */
			} else {
				const firstArg = expr.args[0]!;
				const firstField = expressionToValidatedField(firstArg, ctx);
				if (firstField) {
					field = firstField;
				} else if (firstArg.type === 'namedParam') {
					firstArgAsExtraArg = [expressionToValue(firstArg, ctx)];
				} else {
					// An expression argument: the aggregate is a function of it (#2009).
					if (expr.distinct)
						refuseExpressionIn(`${fn}(distinct ...)`, firstArg);
					return {
						kind: 'function',
						name: fn,
						args: expr.args.map((a) => expressionToFunctionArg(a, ctx, fns)),
						...(exprItem.alias !== undefined && { as: exprItem.alias }),
					};
				}
			}
			const extraArgs =
				expr.args.length > 1
					? expr.args
							.slice(1)
							.map(
								(a) =>
									expressionToValidatedField(a, ctx) ??
									expressionToSelectValue(a, ctx, fns),
							)
					: undefined;
			const aggregateArgs = firstArgAsExtraArg
				? [...firstArgAsExtraArg, ...(extraArgs ?? [])]
				: extraArgs;
			const aggregateIntent: Record<string, unknown> = {
				kind: 'aggregate',
				function: fn as AggregateFunction,
				...(field !== undefined && { field }),
				...(exprItem.alias !== undefined && { as: exprItem.alias }),
				...(expr.distinct && { distinct: true }),
				...(aggregateArgs && { extraArgs: aggregateArgs }),
			};
			return aggregateIntent as unknown as ExpressionIntent;
		}
		// JSON function notation → same intent as operator notation
		const jsonIntent = compileJsonFunction(fn, expr.args, exprItem.alias, ctx);
		if (jsonIntent) return jsonIntent;

		// Non-aggregate function (e.g., now(), upper(), coalesce())
		if (!SELECT_SCALAR_FUNCTION_NAMES.has(fn)) {
			throwUnsupportedSelectFunction(fn);
		}
		return {
			kind: 'function',
			name: fn,
			args: expr.args.map((a) => expressionToFunctionArg(a, ctx, fns)),
			...(exprItem.alias !== undefined && { as: exprItem.alias }),
		};
	}

	// Window expression
	if (expr.type === 'window') {
		const windowExpr = expr as NqlWindowExpression;
		const fn = windowExpr.function.toLowerCase();
		if (!isNqlSelectWindowFunctionAllowed(fn)) {
			throwUnsupportedSelectFunction(fn);
		}
		const windowFn = fn as WindowFunction;

		let field: string | undefined;
		if (windowExpr.args.length > 0) {
			field =
				expressionToValidatedField(windowExpr.args[0]!, ctx) ??
				refuseExpressionIn(
					`The argument of ${fn}() over (...)`,
					windowExpr.args[0]!,
				);
		}

		// Extract offset and defaultValue for lag/lead (args[1] and args[2])
		let offset: number | undefined;
		let defaultValue: unknown;
		if (windowFn === 'lag' || windowFn === 'lead') {
			if (windowExpr.args.length > 1) {
				offset = resolveLagLeadOffset(windowExpr.args[1]!, ctx);
			}
			if (windowExpr.args.length > 2) {
				const written = windowExpr.args[2]!;
				const number = negatedNumberLiteral(written, constantNumber);
				defaultValue =
					number !== undefined
						? numberOperand(number)
						: expressionToValue(written, ctx);
			}
		}

		const partitionBy =
			windowExpr.partitionBy.length > 0
				? windowExpr.partitionBy.map((e) => {
						const f =
							expressionToValidatedField(e, ctx) ??
							refuseExpressionIn('partition by of a window', e);
						if (ctx.currentFromTable && !f.includes('.') && !f.includes('(')) {
							validateColumnForTable(ctx, ctx.currentFromTable, f);
						}
						return f;
					})
				: undefined;

		const orderBy =
			windowExpr.orderBy.length > 0
				? windowExpr.orderBy.map((o) => {
						const f =
							expressionToValidatedField(o.expression, ctx) ??
							refuseExpressionIn('order by of a window', o.expression);
						if (ctx.currentFromTable && !f.includes('.') && !f.includes('(')) {
							validateColumnForTable(ctx, ctx.currentFromTable, f);
						}
						return { field: f, direction: o.direction };
					})
				: undefined;

		const over = {
			...(partitionBy && { partitionBy }),
			...(orderBy && { orderBy }),
		} as const;
		const alias = exprItem.alias ?? windowFn;

		if (isRankingWindowFunction(windowFn)) {
			return {
				kind: 'window',
				function: windowFn,
				alias,
				over,
			} satisfies RankingWindowIntent;
		}

		if (windowFn === 'lag' || windowFn === 'lead') {
			return {
				kind: 'window',
				function: windowFn,
				field: field ?? '',
				alias,
				...(offset !== undefined && { offset }),
				...(defaultValue !== undefined && { defaultValue }),
				over,
			} satisfies OffsetWindowIntent;
		}

		// aggregate branch: sum / avg / count / min / max
		// COUNT(*) omits field (undefined); others always have a field from the parser
		return {
			kind: 'window',
			function: windowFn,
			...(field !== undefined && { field }),
			alias,
			over,
		} satisfies AggregateWindowIntent;
	}

	// Subquery in SELECT (scalar subquery)
	if (expr.type === 'subquery') {
		return {
			kind: 'subquery',
			query: compileSubquery(expr.query, ctx, fns),
			...(exprItem.alias !== undefined && { as: exprItem.alias }),
		};
	}

	// Simple path expression (single segment, e.g., "name")
	if (expr.type === 'path' && expr.segments.length === 1) {
		const column = expr.segments[0]!;
		validateSelectPathExpression(expr, ctx);
		if (exprItem.alias) {
			return { kind: 'columnAlias', column, alias: exprItem.alias };
		}
		return { kind: 'column', column };
	}

	// Path expression with multiple segments
	if (expr.type === 'path' && expr.segments.length > 1) {
		return compileMultiSegmentPath(expr, exprItem, ctx);
	}

	// Top-level named parameter projection, e.g. `select :p as x`.
	if (expr.type === 'namedParam') {
		return paramExpressionIntent(
			expressionToValue(expr, ctx) as ParamIntent,
			exprItem.alias,
		);
	}

	// Binary arithmetic expression
	if (
		expr.type === 'binary' &&
		['+', '-', '*', '/', '%'].includes(expr.operator)
	) {
		return {
			kind: 'arithmetic',
			left: arithmeticOperand(expr.left, ctx, fns),
			operator: expr.operator as '+' | '-' | '*' | '/' | '%',
			right: arithmeticOperand(expr.right, ctx, fns),
			...(exprItem.alias !== undefined && { as: exprItem.alias }),
		};
	}

	// Unary minus expression
	if (expr.type === 'unary') {
		const unary = expr as NqlUnaryExpression;
		if (unary.operator === '-') {
			const number = negatedNumberLiteral(unary, constantNumber);
			if (number !== undefined) {
				return literalExpressionIntent(number, exprItem.alias);
			}
			return {
				kind: 'arithmetic',
				left: -1,
				operator: '*',
				right: arithmeticOperand(unary.operand, ctx, fns),
				...(exprItem.alias !== undefined && { as: exprItem.alias }),
			};
		}
		throw new Error(`Unsupported unary operator in SELECT: ${unary.operator}`);
	}

	// CASE expression
	if (expr.type === 'case') {
		return compileCaseExpression(expr as NqlCaseExpression, exprItem, ctx, fns);
	}

	// JSON access expression: data->'key'->>'nested' as alias
	if (expr.type === 'jsonAccess') {
		const baseField = expressionToValidatedField(expr.base, ctx);
		/* v8 ignore start — defensive: jsonAccess base is always a path expression -- @preserve */
		if (!baseField) {
			throw new Error('JSON access base must be a field reference');
		}
		/* v8 ignore stop -- @preserve */
		return {
			kind: 'jsonExtract',
			field: baseField,
			path: expr.path,
			mode: expr.mode,
			...(exprItem.alias !== undefined && { as: exprItem.alias }),
		};
	}

	// Literal SELECT projection, e.g. `select 1 as one`.
	if (
		expr.type === 'string' ||
		expr.type === 'number' ||
		expr.type === 'boolean' ||
		expr.type === 'null' ||
		expr.type === 'rangeLiteral' ||
		expr.type === 'dateRange'
	) {
		if (expr.type === 'null') {
			return literalExpressionIntent(null, exprItem.alias);
		}
		if (expr.type === 'rangeLiteral' || expr.type === 'dateRange') {
			return literalExpressionIntent(expr.value, exprItem.alias);
		}
		return literalExpressionIntent(literalValue(expr), exprItem.alias);
	}

	/* v8 ignore start — defensive: all parser-produced SELECT expression types are handled above -- @preserve */
	throw new Error(
		`Unsupported expression type in SELECT: ${expr.type}. ` +
			`This expression cannot be compiled to IntentAST. ` +
			`Consider extending the grammar or using a supported expression.`,
	);
	/* v8 ignore stop -- @preserve */
}

/**
 * Compile a multi-segment path expression in SELECT context.
 */
function compileMultiSegmentPath(
	expr: NqlPathExpression,
	item: NqlSelectExpression,
	ctx: CompilerContext,
): ExpressionIntent {
	const segments = expr.segments;
	const firstSegmentLower = (segments[0] as string).toLowerCase();

	// After a binding, the relation read decides: a keyword that another table
	// declares takes neither its depth nor the name of its column.
	const hierarchyColumn = segments[1]!;
	const bindingHierarchy =
		segments.length === 2
			? resolveBindingRecursiveRelationColumn(
					ctx,
					ctx.currentFromTable,
					segments[0]!,
					hierarchyColumn,
					expr.depthHint,
				)
			: undefined;
	if (bindingHierarchy) {
		const relationColumnIntent: ExpressionIntent = {
			kind: 'relationColumn',
			relationColumnLabelOrigin: 'nql',
			relation: bindingHierarchy.relation,
			column: hierarchyColumn,
			as: item.alias ?? `${bindingHierarchy.relation}.${hierarchyColumn}`,
			...(item.alias === undefined && { defaultRelationColumnLabel: true }),
		};
		return markNqlTrustedRelationFilter(relationColumnIntent, {
			relation: bindingHierarchy.relation,
			targetTable: bindingHierarchy.targetTable,
			sourceColumn: bindingHierarchy.sourceColumn,
			targetColumn: bindingHierarchy.targetColumn,
			hops: bindingHierarchy.hops,
			selectedColumn: hierarchyColumn,
			...(bindingHierarchy.cardinality !== undefined && {
				cardinality: bindingHierarchy.cardinality,
			}),
			...(bindingHierarchy.relationType !== undefined && {
				relationType: bindingHierarchy.relationType,
			}),
			...(bindingHierarchy.recursive !== undefined && {
				recursive: bindingHierarchy.recursive,
			}),
		});
	}

	// Check for pseudo-column traversal
	if (ctx.pseudoColumnKeywords.has(firstSegmentLower)) {
		const firstSegment: string = firstSegmentLower;
		const depthHint = expr.depthHint;

		if (depthHint !== undefined) {
			if (!ctx.recursiveKeywords.has(firstSegment)) {
				throw new Error(
					`Scoped depth [${depthHint}] is not supported on '${firstSegment}'. ` +
						`Only recursive traversals support depth hints.`,
				);
			}
			assertDepthHint(depthHint);
		}

		const traversals: string[] = [firstSegment];
		let i = 1;
		while (
			i < segments.length &&
			ctx.pseudoColumnKeywords.has((segments[i] as string).toLowerCase())
		) {
			traversals.push((segments[i] as string).toLowerCase());
			i++;
		}

		/* v8 ignore start — defensive: parser always produces at least one column segment after traversals -- @preserve */
		if (i >= segments.length) {
			throw new Error(
				`Pseudo-column path must end with a column name: ${segments.join('.')}`,
			);
		}
		/* v8 ignore stop -- @preserve */
		const targetColumn = segments[i]!;
		assertNoBindingRelationConstruct(
			ctx,
			ctx.currentFromTable,
			'use pseudo-column traversals',
			segments[0]!,
		);
		if (ctx.currentFromTable) {
			validateColumnForTable(ctx, ctx.currentFromTable, targetColumn);
		}
		const defaultAlias = segments.map((s) => s.toLowerCase()).join('.');

		if (traversals.length === 1) {
			return {
				kind: 'pseudoColumn',
				traversal: firstSegment as PseudoColumnTraversal,
				targetColumn,
				as: item.alias ?? defaultAlias,
				...(depthHint !== undefined && { depth: depthHint }),
			};
		}

		return {
			kind: 'pseudoColumn',
			traversal: traversals[0]! as PseudoColumnTraversal,
			traversals: traversals as PseudoColumnTraversal[],
			targetColumn,
			as: item.alias ?? defaultAlias,
		};
	}

	// Regular relation path (e.g., customer.name)
	const column = segments[segments.length - 1]!;
	const relation = segments.slice(0, -1).join('.');
	const bindingRelation = resolveBindingRelationColumn(
		ctx,
		ctx.currentFromTable,
		segments.slice(0, -1),
		column,
		expr.depthHint,
	);
	if (!bindingRelation) {
		assertNoBindingRelationConstruct(
			ctx,
			ctx.currentFromTable,
			'select relation columns',
			relation,
		);
	}
	if (ctx.currentFromTable && ctx.validator) {
		const lastBindingHop =
			bindingRelation?.hops[bindingRelation.hops.length - 1];
		const targetTable =
			lastBindingHop?.target ??
			bindingRelation?.targetTable ??
			ctx.validator.resolveRelationPathTarget(
				ctx.currentFromTable,
				segments.slice(0, -1),
				`'${segments.join('.')}'`,
			);
		if (targetTable && !ctx.validator.isKnownCteTable(targetTable)) {
			ctx.validator.validateColumn(targetTable, column);
		}
	}
	const relationColumnIntent: ExpressionIntent = {
		kind: 'relationColumn',
		relationColumnLabelOrigin: 'nql',
		relation,
		column,
		as: item.alias ?? `${relation}.${column}`,
		...(item.alias === undefined && { defaultRelationColumnLabel: true }),
	};
	return bindingRelation
		? markNqlTrustedRelationFilter(relationColumnIntent, {
				relation: bindingRelation.relation,
				targetTable: bindingRelation.targetTable,
				sourceColumn: bindingRelation.sourceColumn,
				targetColumn: bindingRelation.targetColumn,
				hops: bindingRelation.hops,
				...(bindingRelation.through !== undefined && {
					through: bindingRelation.through,
				}),
				...(bindingRelation.throughSourceColumn !== undefined && {
					throughSourceColumn: bindingRelation.throughSourceColumn,
				}),
				...(bindingRelation.throughTargetColumn !== undefined && {
					throughTargetColumn: bindingRelation.throughTargetColumn,
				}),
				selectedColumn: column,
				...(bindingRelation.cardinality !== undefined && {
					cardinality: bindingRelation.cardinality,
				}),
				...(bindingRelation.relationType !== undefined && {
					relationType: bindingRelation.relationType,
				}),
				...(bindingRelation.recursive !== undefined && {
					recursive: bindingRelation.recursive,
				}),
			})
		: relationColumnIntent;
}

/**
 * Compile a CASE expression in SELECT context.
 */
function compileCaseExpression(
	caseExpr: NqlCaseExpression,
	item: NqlSelectExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): ExpressionIntent {
	if (caseExpr.subject) {
		// Simple CASE: normalize to searched CASE
		const subjectField = expressionToValidatedField(caseExpr.subject, ctx);
		/* v8 ignore start — defensive: simple CASE subject is always a path expression -- @preserve */
		if (!subjectField) {
			throw new Error('Simple CASE subject must be a column reference');
		}
		/* v8 ignore stop -- @preserve */
		const when = caseExpr.whenClauses.map((wc) => {
			const condition = {
				kind: 'comparison' as const,
				field: subjectField,
				operator: 'eq' as const,
				value: expressionToOperand(wc.condition, ctx, fns),
			};
			return {
				condition,
				result: compileExpressionToIntent(wc.result, ctx, fns),
			};
		});
		return {
			kind: 'case' as const,
			when,
			...(caseExpr.elseClause && {
				else: compileExpressionToIntent(caseExpr.elseClause, ctx, fns),
			}),
			...(item.alias !== undefined && { as: item.alias }),
		};
	}

	// Searched CASE: CASE WHEN boolExpr THEN expr ...
	return {
		kind: 'case' as const,
		when: caseExpr.whenClauses.map((wc) => ({
			condition: fns.compileExpression(wc.condition, ctx, fns),
			result: compileExpressionToIntent(wc.result, ctx, fns),
		})),
		...(caseExpr.elseClause && {
			else: compileExpressionToIntent(caseExpr.elseClause, ctx, fns),
		}),
		...(item.alias !== undefined && { as: item.alias }),
	};
}

/**
 * Compile an NqlExpression to ExpressionIntent for use in CASE results and in
 * the expression of an ORDER BY.
 */
export function compileExpressionToIntent(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): ExpressionIntent {
	// Handle comparison expressions
	if (expr.type === 'comparison') {
		const cmp = expr as NqlComparisonExpression;
		/* v8 ignore start — defensive: CASE conditions always have path on LHS from parser -- @preserve */
		if (cmp.left.type !== 'path') {
			throw new Error(
				`CASE WHEN condition left side must be a column path, got ${cmp.left.type}`,
			);
		}
		/* v8 ignore stop -- @preserve */
		validateSelectPathExpression(cmp.left as NqlPathExpression, ctx);
		if (cmp.right.type === 'path') {
			validateSelectPathExpression(cmp.right, ctx);
		}
		const column = (cmp.left as NqlPathExpression).segments.join('.');
		const value = expressionToOperand(cmp.right, ctx, fns);
		const intent = {
			kind: 'comparison' as const,
			column,
			operator: cmp.operator,
			value,
		};
		return intent;
	}

	// Handle literal values
	if (
		expr.type === 'string' ||
		expr.type === 'number' ||
		expr.type === 'boolean' ||
		expr.type === 'null' ||
		expr.type === 'namedParam'
	) {
		if (expr.type === 'namedParam') {
			return expressionToValue(expr, ctx) as ExpressionIntent;
		}
		if (expr.type === 'null') {
			return literalExpressionIntent(null);
		}
		return literalExpressionIntent(literalValue(expr));
	}

	// For other expressions, wrap and use compileSelectExpression
	const selectItem: NqlSelectItem = {
		type: 'expression',
		expression: expr,
	};
	return compileSelectExpression(selectItem, ctx, fns);
}

/**
 * Lower an NQL expression written where a value goes, in a position whose
 * value core compiles as an expression: a comparison's right side, a CASE
 * condition value, a mutation assignment (#1815).
 *
 * A column, arithmetic, a function call, a unary minus over a non-literal and
 * a CASE are lowered to the ExpressionIntent a SELECT item compiles to, wrapped
 * as an expression value; everything else goes through `expressionToValue`,
 * which returns a literal or a parameter and refuses the rest.
 * A JSON extraction anywhere inside the expression is refused: value
 * positions do not resolve it.
 */
export function expressionToOperand(
	expr: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): unknown {
	const compiles =
		expr.type === 'path' ||
		(expr.type === 'binary' && !['and', 'or'].includes(expr.operator)) ||
		(expr.type === 'unary' &&
			expr.operator === '-' &&
			negatedNumberLiteral(expr) === undefined) ||
		expr.type === 'function' ||
		expr.type === 'case';
	if (
		expr.type === 'jsonAccess' ||
		(compiles && containsJsonExtraction(expr))
	) {
		refuseValueExpression(expr, JSON_VALUE_POSITION);
	}
	if (!compiles) return expressionToValue(expr, ctx);
	return issueValue(
		{ intent: compileExpressionToIntent(expr, ctx, fns) },
		EXPRESSION_BRAND,
	);
}

const JSON_VALUE_POSITION: ValuePosition = {
	where: 'here',
	reason: 'a JSON extraction is not compiled inside a value expression',
	instead:
		'Write the JSON extraction on the left of the comparison, or select it first and bind the result.',
};

function containsJsonExtraction(expr: NqlExpression): boolean {
	switch (expr.type) {
		case 'jsonAccess':
			return true;
		case 'function':
			return (
				JSON_FUNCTION_NAMES.has(expr.name.toLowerCase()) ||
				expr.args.some(containsJsonExtraction)
			);
		case 'binary':
			return (
				containsJsonExtraction(expr.left) || containsJsonExtraction(expr.right)
			);
		case 'unary':
			return containsJsonExtraction(expr.operand);
		case 'comparison':
			return (
				containsJsonExtraction(expr.left) || containsJsonExtraction(expr.right)
			);
		case 'case':
			return (
				(expr.subject !== undefined && containsJsonExtraction(expr.subject)) ||
				expr.whenClauses.some(
					(wc) =>
						containsJsonExtraction(wc.condition) ||
						containsJsonExtraction(wc.result),
				) ||
				(expr.elseClause !== undefined &&
					containsJsonExtraction(expr.elseClause))
			);
		default:
			return false;
	}
}

// ============================================================================
// JSON Function Notation → Same intents as operator notation
// ============================================================================

const JSON_FUNCTION_NAMES: ReadonlySet<string> = new Set(
	NQL_SELECT_JSON_FUNCTIONS,
);

function compileJsonPathArgs(
	fn: string,
	args: NqlExpression[],
	ctx: CompilerContext,
): (string | ParamIntent)[] {
	const keys = args
		.slice(1)
		.map((a) => coerceToStringKey(a, `${fn}() path argument`, ctx));
	const firstArg = args[1];
	const first = keys[0];
	if (
		args.length === 2 &&
		firstArg?.type === 'string' &&
		typeof first === 'string' &&
		first?.startsWith('{') &&
		first.endsWith('}')
	) {
		const inner = first.slice(1, -1);
		return inner.length === 0 ? [] : inner.split(',');
	}
	return keys;
}

/**
 * Compile JSON function notation to the same intent as operator notation.
 * Returns null if the function is not a known JSON function.
 */
function compileJsonFunction(
	fn: string,
	args: NqlExpression[],
	alias: string | undefined,
	ctx: CompilerContext,
): ExpressionIntent | null {
	if (!JSON_FUNCTION_NAMES.has(fn)) return null;

	/* v8 ignore start — defensive: the visitor checks the arguments of a program -- @preserve */
	if (args.length < 2) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`${fn}() requires at least 2 arguments: field and key`,
		);
	}
	/* v8 ignore stop -- @preserve */

	const field = expressionToField(args[0]!);
	/* v8 ignore start — defensive: first arg is always a field reference -- @preserve */
	if (!field) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`${fn}() first argument must be a field reference`,
		);
	}
	/* v8 ignore stop -- @preserve */

	if (fn === 'json_extract' || fn === 'json_extract_text') {
		// json_extract(col, 'key') → JsonExtractIntent
		const keys = args
			.slice(1)
			.map((a) => coerceToStringKey(a, `${fn}() path argument`, ctx));
		return {
			kind: 'jsonExtract',
			field,
			path: keys,
			mode: fn === 'json_extract' ? 'json' : 'text',
			...(alias !== undefined && { as: alias }),
		};
	}

	if (fn === 'json_path' || fn === 'json_path_text') {
		// json_path(col, 'a', 'b') → JsonPathExtractIntent with path ['a', 'b'].
		// Also supports source-literal PostgreSQL array notation:
		// json_path(col, '{a,b}') → ['a', 'b']. Named params are never split.
		// M-1: same coercion fix — reject path expressions and non-string args.
		const path = compileJsonPathArgs(fn, args, ctx);
		return {
			kind: 'jsonPathExtract',
			field,
			path,
			mode: fn === 'json_path' ? 'json' : 'text',
			...(alias !== undefined && { as: alias }),
		};
	}

	return null;
}
