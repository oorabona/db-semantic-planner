// @ts-nocheck — Chevrotain CST visitor: ctx.rule properties guaranteed present
/* biome-ignore-all lint/style/noNonNullAssertion: Chevrotain CST access requires non-null assertions on ctx.rule[0] patterns */
/**
 * @module semantic/visit-expression
 * Boolean expressions, arithmetic, primary, case, scalar subquery, relation filters.
 */

import type { CstNode, IToken } from 'chevrotain';
import { NqlErrorCodes, NqlSemanticException } from '../errors/index.js';
import type { NqlWarning } from '../errors/types.js';
import {
	Ascendant,
	Child,
	Descendant,
	Identifier,
	NqlLexer,
	Parent,
} from '../lexer/tokens.js';
import { numberText } from '../number-literal.js';
import type {
	NqlAnyExpression,
	NqlBetweenExpression,
	NqlCaseExpression,
	NqlExistsExpression,
	NqlExpression,
	NqlInExpression,
	NqlIsNullExpression,
	NqlJsonAccessExpression,
	NqlJsonComparisonExpression,
	NqlLiteral,
	NqlNamedParamExpr,
	NqlPathExpression,
	NqlRangeLiteral,
	NqlRangeOpExpression,
	NqlRelationFilterExpression,
	NqlSubquery,
} from '../parser/ast.js';
import type { CstContext, VisitFn } from './helpers.js';
import {
	asCstNode,
	getImage,
	readWholeCount,
	requireFirst,
	unreachable,
} from './helpers.js';

// ============================================================
// BOOLEAN EXPRESSIONS
// ============================================================

export function visitBooleanExpr(
	ctx: CstContext,
	visit: VisitFn,
): NqlExpression {
	requireFirst(ctx, 'orExpr', 'Boolean expr missing orExpr');
	return visit(asCstNode(ctx.orExpr[0]!));
}

export function visitOrExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'andExpr', 'Or expr missing andExpr');
	let left = visit(asCstNode(ctx.andExpr[0]!));
	if (ctx.andExpr.length > 1) {
		for (let i = 1; i < ctx.andExpr.length; i++) {
			const right = visit(asCstNode(ctx.andExpr[i]!));
			left = { type: 'binary', operator: 'or', left, right };
		}
	}
	return left;
}

export function visitAndExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'notExpr', 'And expr missing notExpr');
	let left = visit(asCstNode(ctx.notExpr[0]!));
	if (ctx.notExpr.length > 1) {
		for (let i = 1; i < ctx.notExpr.length; i++) {
			const right = visit(asCstNode(ctx.notExpr[i]!));
			left = { type: 'binary', operator: 'and', left, right };
		}
	}
	return left;
}

export function visitNotExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'primaryCond', 'Not expr missing primaryCond');
	const expr = visit(asCstNode(ctx.primaryCond[0]!));
	if (ctx.Not) {
		return { type: 'unary', operator: 'not', operand: expr };
	}
	return expr;
}

/** The tokens a path accepts as a name without quotes. */
const UNQUOTED = new Set([Identifier, Parent, Child, Ascendant, Descendant]);

/** A name as a query writes it, quoted when a path needs the quotes. */
const writtenName = (name: string): string => {
	const { tokens, errors } = NqlLexer.tokenize(name);
	return errors.length === 0 &&
		tokens.length === 1 &&
		UNQUOTED.has(tokens[0]!.tokenType) &&
		tokens[0]!.image === name
		? name
		: `"${name.replaceAll('"', '""')}"`;
};

/**
 * Refuse a depth written in a condition (`descendant[3].name = 'A'`): a
 * condition reads every level of a recursive relation, one level of another.
 * A subquery is not searched: its own conditions are visited on their own.
 */
function refuseConditionDepth(node: unknown): void {
	if (node === null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const item of node) refuseConditionDepth(item);
		return;
	}
	const expr = node as Partial<NqlPathExpression> & { type?: string };
	if (expr.type === 'subquery') return;
	if (expr.type === 'path') {
		if (expr.depthHint === undefined) return;
		const [first, ...rest] = expr.segments!.map(writtenName);
		const path = [first, ...rest].join('.');
		const written = [`${first}[${expr.depthHint}]`, ...rest].join('.');
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`A depth is not supported in a condition: write '${path}' instead of '${written}'. A condition on a recursive relation reads every level.`,
		);
	}
	for (const child of Object.values(node)) refuseConditionDepth(child);
}

export function visitPrimaryCond(
	ctx: CstContext,
	visit: VisitFn,
): NqlExpression {
	if (ctx.booleanExpr) {
		return visit(asCstNode(ctx.booleanExpr[0]!));
	}
	if (ctx.existsCheck) {
		return visit(asCstNode(ctx.existsCheck[0]!));
	}
	if (ctx.quantifiedRelationFilter) {
		return visit(asCstNode(ctx.quantifiedRelationFilter[0]!));
	}
	if (ctx.allRelationFilter) {
		return visit(asCstNode(ctx.allRelationFilter[0]!));
	}

	const leaf = visitLeafCondition(ctx, visit);
	refuseConditionDepth(leaf);
	return leaf;
}

function visitLeafCondition(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'expression', 'PrimaryCond missing expression');
	const left = visit(asCstNode(ctx.expression[0]!));

	if (ctx.comparisonSuffix) {
		return buildComparison(left, asCstNode(ctx.comparisonSuffix[0]!), visit);
	}
	if (ctx.betweenSuffix) {
		return buildBetween(left, asCstNode(ctx.betweenSuffix[0]!), visit);
	}
	if (ctx.anySuffix) {
		return buildAny(left, asCstNode(ctx.anySuffix[0]!));
	}
	if (ctx.inSuffix) {
		return buildIn(left, asCstNode(ctx.inSuffix[0]!), visit);
	}
	if (ctx.isNullSuffix) {
		return buildIsNull(left, asCstNode(ctx.isNullSuffix[0]!));
	}
	if (ctx.rangeOpSuffix) {
		return buildRangeOp(left, asCstNode(ctx.rangeOpSuffix[0]!), visit);
	}
	if (ctx.jsonComparisonSuffix) {
		return buildJsonComparison(
			left,
			asCstNode(ctx.jsonComparisonSuffix[0]!),
			visit,
		);
	}

	return left;
}

function buildComparison(
	left: NqlExpression,
	suffixNode: CstNode,
	visit: VisitFn,
): NqlExpression {
	const suffixCtx = suffixNode.children as CstContext;
	/* v8 ignore start — defensive: parser guarantees compOp + expression in comparisonSuffix -- @preserve */
	if (!suffixCtx.compOp || !suffixCtx.expression) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Comparison suffix missing operator or expression',
		);
	}
	/* v8 ignore stop -- @preserve */
	const operator = visit(asCstNode(suffixCtx.compOp[0]!)) as
		| '='
		| '!='
		| '<'
		| '>'
		| '<='
		| '>='
		| 'like';
	const right = visit(asCstNode(suffixCtx.expression[0]!));
	return { type: 'comparison', operator, left, right };
}

function buildBetween(
	left: NqlExpression,
	suffixNode: CstNode,
	visit: VisitFn,
): NqlBetweenExpression {
	const suffixCtx = suffixNode.children as CstContext;
	/* v8 ignore start — defensive: parser guarantees two expressions in betweenSuffix -- @preserve */
	if (!suffixCtx.expression || suffixCtx.expression.length < 2) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Between suffix missing expressions',
		);
	}
	/* v8 ignore stop -- @preserve */
	return {
		type: 'between',
		expression: left,
		low: visit(asCstNode(suffixCtx.expression[0]!)),
		high: visit(asCstNode(suffixCtx.expression[1]!)),
	};
}

function buildIn(
	left: NqlExpression,
	suffixNode: CstNode,
	visit: VisitFn,
): NqlInExpression {
	const suffixCtx = suffixNode.children as CstContext;
	const negated = !!suffixCtx.Not;

	if (suffixCtx.StringLiteral) {
		const raw = getImage(suffixCtx.StringLiteral[0]!);
		const value = raw.slice(1, -1).replace(/''/g, "'");
		return {
			type: 'in',
			negated,
			expression: left,
			values: { type: 'dateRange', value },
		};
	}

	if (suffixCtx.scalarSubquery) {
		return {
			type: 'in',
			negated,
			expression: left,
			values: visit(asCstNode(suffixCtx.scalarSubquery[0]!)),
		};
	}

	const values: NqlExpression[] = [];
	if (suffixCtx.valueList) {
		const listValues = visit(
			asCstNode(suffixCtx.valueList[0]!),
		) as NqlExpression[];
		values.push(...listValues);
	}

	return { type: 'in', negated, expression: left, values };
}

/**
 * BATCH-001: Build NqlAnyExpression from an anySuffix CST node.
 * Handles: left = ANY(:paramName)
 */
function buildAny(left: NqlExpression, suffixNode: CstNode): NqlAnyExpression {
	const suffixCtx = suffixNode.children as CstContext;
	// NamedParam token image is ':paramName' — strip the leading ':'
	const paramToken = suffixCtx.NamedParam?.[0];
	const raw = paramToken ? getImage(paramToken) : ':unknown';
	const paramName = raw.slice(1); // remove leading ':'
	return {
		type: 'any',
		column: left,
		paramName,
	};
}

function buildIsNull(
	left: NqlExpression,
	suffixNode: CstNode,
): NqlIsNullExpression {
	const suffixCtx = suffixNode.children as CstContext;
	return {
		type: 'isNull',
		expression: left,
		negated: !!suffixCtx.Not,
	};
}

function buildRangeOp(
	left: NqlExpression,
	suffixNode: CstNode,
	visit: VisitFn,
): NqlRangeOpExpression {
	const suffixCtx = suffixNode.children as CstContext;
	/* v8 ignore start — defensive: parser guarantees rangeOp in rangeOpSuffix -- @preserve */
	if (!suffixCtx.rangeOp) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'Range op suffix missing operator',
		);
	}
	/* v8 ignore stop -- @preserve */
	const operator = visit(asCstNode(suffixCtx.rangeOp[0]!)) as
		| 'overlaps'
		| 'contains'
		| 'containedBy';

	if (suffixCtx.rangeLiteral) {
		const range = visit(
			asCstNode(suffixCtx.rangeLiteral[0]!),
		) as NqlRangeLiteral;
		return { type: 'rangeOp', operator, left, range };
	}
	if (suffixCtx.literal) {
		const scalar = visit(asCstNode(suffixCtx.literal[0]!)) as NqlLiteral;
		return { type: 'rangeOp', operator, left, scalar };
	}
	if (suffixCtx.namedParamExpr) {
		const scalar = visit(
			asCstNode(suffixCtx.namedParamExpr[0]!),
		) as NqlNamedParamExpr;
		return { type: 'rangeOp', operator, left, scalar };
	}

	/* v8 ignore start — defensive: parser guarantees rangeLiteral or literal in rangeOpSuffix -- @preserve */
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		'Range op suffix missing range literal or scalar value',
	);
	/* v8 ignore stop -- @preserve */
}

function buildJsonComparison(
	left: NqlExpression,
	suffixNode: CstNode,
	visit: VisitFn,
): NqlJsonComparisonExpression {
	const suffixCtx = suffixNode.children as CstContext;
	let operator: '@>' | '<@' | '?';
	if (suffixCtx.JsonContainsOp) operator = '@>';
	else if (suffixCtx.JsonContainedByOp) operator = '<@';
	else if (suffixCtx.JsonExistsOp) operator = '?';
	/* v8 ignore start — defensive: parser guarantees one of the three JSON ops -- @preserve */ else {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'JSON comparison suffix missing operator',
		);
	}
	/* v8 ignore stop -- @preserve */
	requireFirst(
		suffixCtx,
		'expression',
		'JSON comparison missing right operand',
	);
	const right = visit(asCstNode(suffixCtx.expression[0]!));
	return { type: 'jsonComparison', left, operator, right };
}

// ============================================================
// JSON ACCESS EXPRESSION
// ============================================================

/**
 * Visit json_access_expr: base { ("->" | "->>") key } ...
 * Returns the base expression if no JSON operators, otherwise wraps in NqlJsonAccessExpression.
 */
export function visitJsonAccessExpr(
	ctx: CstContext,
	visit: VisitFn,
	warnings?: NqlWarning[],
): NqlExpression {
	requireFirst(ctx, 'primaryExpr', 'jsonAccessExpr missing primaryExpr');
	const base = visit(asCstNode(ctx.primaryExpr[0]!));

	// Collect JSON access operators and keys
	const hasArrow = ctx.JsonArrow as IToken[] | undefined;
	const hasArrowText = ctx.JsonArrowText as IToken[] | undefined;

	if (!hasArrow && !hasArrowText) {
		return base; // No JSON access — pass through
	}

	// Gather all operators sorted by offset to determine order
	const ops: Array<{ mode: 'json' | 'text'; offset: number }> = [];
	if (hasArrow) {
		for (const tok of hasArrow) {
			ops.push({ mode: 'json', offset: tok.startOffset });
		}
	}
	if (hasArrowText) {
		for (const tok of hasArrowText) {
			ops.push({ mode: 'text', offset: tok.startOffset });
		}
	}
	ops.sort((a, b) => a.offset - b.offset);

	// Keys: each operator is followed by a literal
	const literals = ctx.literal as CstNode[];
	const path: string[] = [];
	for (let i = 0; i < literals.length; i++) {
		const lit = visit(asCstNode(literals[i]!));
		if (lit?.type === 'number') {
			path.push(numberText(lit.value));
		} else if (lit && typeof lit === 'object' && 'value' in lit) {
			path.push(String(lit.value));
		} else {
			path.push(String(lit));
		}
	}

	// Warn if intermediate ->> is used (only the last operator determines mode)
	if (warnings && ops.length > 1) {
		for (let i = 0; i < ops.length - 1; i++) {
			if (ops[i]?.mode === 'text') {
				warnings.push({
					code: 'WARN-JSON-001',
					message:
						'Intermediate ->> operator has no effect; only the last operator determines json/text mode',
					suggestion:
						'Use -> for intermediate steps, ->> only for the final extraction',
				});
				break; // one warning per chain is enough
			}
		}
	}

	// Last operator determines mode
	const lastMode = ops[ops.length - 1]!.mode;

	return {
		type: 'jsonAccess',
		base,
		path,
		mode: lastMode,
	} satisfies NqlJsonAccessExpression;
}

// ============================================================
// STUB VISITORS (required by Chevrotain but handled elsewhere)
// ============================================================

export function visitComparisonSuffix(): NqlExpression {
	unreachable('comparisonSuffix should not be visited directly');
}

export function visitBetweenSuffix(): NqlExpression {
	unreachable('betweenSuffix should not be visited directly');
}

export function visitRangeOpSuffix(): NqlExpression {
	unreachable('rangeOpSuffix should not be visited directly');
}

export function visitJsonComparisonSuffix(): NqlExpression {
	unreachable('jsonComparisonSuffix should not be visited directly');
}

export function visitInSuffix(): NqlExpression {
	unreachable('inSuffix should not be visited directly');
}

export function visitIsNullSuffix(): NqlExpression {
	unreachable('isNullSuffix should not be visited directly');
}

export function visitCompOp(ctx: CstContext): string {
	if (ctx.Equals) return '=';
	if (ctx.NotEquals) return '!=';
	if (ctx.LessThan) return '<';
	if (ctx.GreaterThan) return '>';
	if (ctx.LessThanOrEqual) return '<=';
	if (ctx.GreaterThanOrEqual) return '>=';
	if (ctx.Like) return 'like';
	unreachable('Unknown comparison operator');
}

export function visitRangeOp(
	ctx: CstContext,
): 'overlaps' | 'contains' | 'containedBy' {
	if (ctx.Overlaps) return 'overlaps';
	if (ctx.Contains) return 'contains';
	if (ctx.ContainedBy) return 'containedBy';
	unreachable('Unknown range operator');
}

// ============================================================
// ARITHMETIC EXPRESSIONS
// ============================================================

export function visitExpression(
	ctx: CstContext,
	visit: VisitFn,
): NqlExpression {
	requireFirst(ctx, 'addExpr', 'Expression missing addExpr');
	return visit(asCstNode(ctx.addExpr[0]!));
}

export function visitAddExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'mulExpr', 'AddExpr missing mulExpr');
	let left = visit(asCstNode(ctx.mulExpr[0]!));

	if (ctx.mulExpr.length > 1) {
		const ops: { op: '+' | '-'; offset: number }[] = [];
		if (ctx.Plus) {
			for (const tok of ctx.Plus as IToken[]) {
				ops.push({ op: '+', offset: tok.startOffset });
			}
		}
		if (ctx.Minus) {
			for (const tok of ctx.Minus as IToken[]) {
				ops.push({ op: '-', offset: tok.startOffset });
			}
		}
		ops.sort((a, b) => a.offset - b.offset);

		for (let i = 1; i < ctx.mulExpr.length; i++) {
			const right = visit(asCstNode(ctx.mulExpr[i]!));
			/* v8 ignore next — defensive: ops always has i-1 entries for i-1 operators -- @preserve */
			const op = ops[i - 1]?.op || '+';
			left = { type: 'binary', operator: op, left, right };
		}
	}

	return left;
}

export function visitMulExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'unaryExpr', 'MulExpr missing unaryExpr');
	let left = visit(asCstNode(ctx.unaryExpr[0]!));

	if (ctx.unaryExpr.length > 1) {
		const ops: { op: '*' | '/' | '%'; offset: number }[] = [];
		if (ctx.Star) {
			for (const tok of ctx.Star as IToken[]) {
				ops.push({ op: '*', offset: tok.startOffset });
			}
		}
		if (ctx.Slash) {
			for (const tok of ctx.Slash as IToken[]) {
				ops.push({ op: '/', offset: tok.startOffset });
			}
		}
		if (ctx.Percent) {
			for (const tok of ctx.Percent as IToken[]) {
				ops.push({ op: '%', offset: tok.startOffset });
			}
		}
		ops.sort((a, b) => a.offset - b.offset);

		for (let i = 1; i < ctx.unaryExpr.length; i++) {
			const right = visit(asCstNode(ctx.unaryExpr[i]!));
			/* v8 ignore next — defensive: ops always has i-1 entries for i-1 operators -- @preserve */
			const op = ops[i - 1]?.op || '*';
			left = { type: 'binary', operator: op, left, right };
		}
	}

	return left;
}

export function visitUnaryExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	requireFirst(ctx, 'jsonAccessExpr', 'UnaryExpr missing jsonAccessExpr');
	const expr = visit(asCstNode(ctx.jsonAccessExpr[0]!));
	if (ctx.Minus) {
		return { type: 'unary', operator: '-', operand: expr };
	}
	return expr;
}

export function visitPrimaryExpr(
	ctx: CstContext,
	visit: VisitFn,
): NqlExpression {
	if (ctx.namedParamExpr) return visit(asCstNode(ctx.namedParamExpr[0]!));
	if (ctx.rangeLiteral) return visit(asCstNode(ctx.rangeLiteral[0]!));
	if (ctx.literal) return visit(asCstNode(ctx.literal[0]!));
	if (ctx.caseExpr) return visit(asCstNode(ctx.caseExpr[0]!));
	if (ctx.funcCall) return visit(asCstNode(ctx.funcCall[0]!));
	if (ctx.pathExpr) return visit(asCstNode(ctx.pathExpr[0]!));
	if (ctx.LParen && ctx.expression) {
		return visit(asCstNode(ctx.expression[0]!));
	}
	if (ctx.scalarSubquery) return visit(asCstNode(ctx.scalarSubquery[0]!));
	/* v8 ignore start — defensive: parser guarantees one of the primaryExpr alternatives -- @preserve */
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		'Invalid primary expression',
	);
	/* v8 ignore stop -- @preserve */
}

export function visitNamedParamExpr(ctx: CstContext): NqlNamedParamExpr {
	const token = ctx.NamedParam?.[0];
	const raw = token ? getImage(token) : ':unknown';
	return {
		type: 'namedParam',
		name: raw.slice(1),
	};
}

// ============================================================
// CASE / SUBQUERY / PATH
// ============================================================

export function visitCaseExpr(
	ctx: CstContext,
	visit: VisitFn,
): NqlCaseExpression {
	const whenClauses: Array<{
		condition: NqlExpression;
		result: NqlExpression;
	}> = [];
	let subject: NqlExpression | undefined;
	const hasElse = ctx.Else !== undefined;

	if (ctx.searchedCaseBody) {
		const bodyCtx = asCstNode(ctx.searchedCaseBody[0]!).children;
		/* v8 ignore start — defensive: parser guarantees at least one WHEN clause in CASE body -- @preserve */
		const conditions = bodyCtx.booleanExpr ?? [];
		const results = bodyCtx.expression ?? [];
		const whenCount = bodyCtx.When?.length ?? 0;
		/* v8 ignore stop -- @preserve */
		for (let i = 0; i < whenCount; i++) {
			whenClauses.push({
				condition: visit(asCstNode(conditions[i]!)),
				result: visit(asCstNode(results[i]!)),
			});
		}
	} else if (ctx.simpleCaseBody) {
		const bodyCtx = asCstNode(ctx.simpleCaseBody[0]!).children;
		/* v8 ignore next — defensive: parser guarantees expressions and WHEN in simpleCaseBody -- @preserve */
		const expressions = bodyCtx.expression ?? [];
		const whenCount = bodyCtx.When?.length ?? 0;
		subject = visit(asCstNode(expressions[0]!));
		refuseConditionDepth(subject);
		for (let i = 0; i < whenCount; i++) {
			const condition = visit(asCstNode(expressions[1 + i * 2]!));
			refuseConditionDepth(condition);
			whenClauses.push({
				condition,
				result: visit(asCstNode(expressions[2 + i * 2]!)),
			});
		}
	}

	const elseExpressions = ctx.expression ?? [];
	if (hasElse && elseExpressions.length > 0) {
		return {
			type: 'case',
			...(subject && { subject }),
			whenClauses,
			elseClause: visit(
				asCstNode(elseExpressions[elseExpressions.length - 1]!),
			),
		};
	}

	return {
		type: 'case',
		...(subject && { subject }),
		whenClauses,
	};
}

export function visitSearchedCaseBody(): void {
	/* Handled by caseExpr */
}

export function visitSimpleCaseBody(): void {
	/* Handled by caseExpr */
}

export function visitScalarSubquery(
	ctx: CstContext,
	visit: VisitFn,
): NqlSubquery {
	requireFirst(ctx, 'query', 'Scalar subquery missing query');
	return {
		type: 'subquery',
		query: visit(asCstNode(ctx.query[0]!)),
	};
}

export function visitPathExpr(ctx: CstContext, visit: VisitFn): NqlExpression {
	const segments: string[] = [];
	if (ctx.identSegment) {
		for (const segCtx of ctx.identSegment) {
			segments.push(visit(asCstNode(segCtx)));
		}
	}
	let depthHint: number | undefined;
	if (ctx.NumberLiteral) {
		depthHint = readWholeCount(ctx.NumberLiteral[0]!, 'a depth');
	}
	return depthHint !== undefined
		? { type: 'path', segments, depthHint }
		: { type: 'path', segments };
}

export function visitExprList(
	ctx: CstContext,
	visit: VisitFn,
): NqlExpression[] {
	const expressions: NqlExpression[] = [];
	if (ctx.expression) {
		for (const exprCtx of ctx.expression) {
			expressions.push(visit(asCstNode(exprCtx)));
		}
	}
	return expressions;
}

// ============================================================
// RELATION FILTER EXPRESSIONS (SPEC-002)
// ============================================================

export function visitExistsCheck(
	ctx: CstContext,
	visit: VisitFn,
): NqlExistsExpression {
	requireFirst(ctx, 'scalarSubquery', 'Exists missing subquery');
	return {
		type: 'exists',
		negated: !!ctx.Not,
		subquery: visit(asCstNode(ctx.scalarSubquery[0]!)),
	};
}

export function visitQuantifiedRelationFilter(
	ctx: CstContext,
	visit: VisitFn,
): NqlRelationFilterExpression {
	let mode: 'some' | 'none' | 'every';
	if (ctx.Some) mode = 'some';
	else if (ctx.None) mode = 'none';
	else if (ctx.Every) mode = 'every';
	/* v8 ignore start — defensive: parser guarantees Some/None/Every token -- @preserve */ else {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			'quantifiedRelationFilter missing quantifier',
		);
	}
	/* v8 ignore stop -- @preserve */

	requireFirst(ctx, 'pathExpr', 'quantifiedRelationFilter missing pathExpr');
	const pathExpr = visit(asCstNode(ctx.pathExpr[0]!)) as NqlPathExpression;
	refuseConditionDepth(pathExpr);
	const relation = pathExpr.segments;

	if (ctx.booleanExpr) {
		const alias =
			ctx.As && ctx.identSegment
				? visit(asCstNode(ctx.identSegment[0]!))
				: undefined;
		const condition = visit(asCstNode(ctx.booleanExpr[0]!));
		return { type: 'relationFilter', relation, condition, mode, alias };
	}

	requireFirst(ctx, 'identSegment', 'quantifiedRelationFilter missing column');
	const column = visit(asCstNode(ctx.identSegment[0]!)) as string;
	requireFirst(ctx, 'compOp', 'quantifiedRelationFilter missing compOp');
	const operator = visit(asCstNode(ctx.compOp[0]!)) as string;
	requireFirst(
		ctx,
		'expression',
		'quantifiedRelationFilter missing expression',
	);
	const right = visit(asCstNode(ctx.expression[0]!));
	refuseConditionDepth(right);

	const condition = {
		type: 'comparison' as const,
		operator: operator as '=' | '!=' | '<' | '>' | '<=' | '>=' | 'like',
		left: { type: 'path' as const, segments: [column] as string[] },
		right,
	};

	return { type: 'relationFilter', relation, condition, mode };
}

export function visitAllRelationFilter(
	ctx: CstContext,
	visit: VisitFn,
): NqlRelationFilterExpression {
	requireFirst(ctx, 'pathExpr', 'allRelationFilter missing pathExpr');
	const pathExpr = visit(asCstNode(ctx.pathExpr[0]!)) as NqlPathExpression;
	refuseConditionDepth(pathExpr);
	const segments = pathExpr.segments;

	/* v8 ignore start — defensive: grammar requires relation.column path (at least 2 segments) -- @preserve */
	if (segments.length < 2) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`allRelationFilter requires at least relation.column (got: ${segments.join('.')})`,
		);
	}
	/* v8 ignore stop -- @preserve */

	const relation = segments.slice(0, -1);
	const column = segments[segments.length - 1];

	requireFirst(ctx, 'compOp', 'allRelationFilter missing compOp');
	const operator = visit(asCstNode(ctx.compOp[0]!)) as string;
	requireFirst(ctx, 'expression', 'allRelationFilter missing expression');
	const right = visit(asCstNode(ctx.expression[0]!));
	refuseConditionDepth(right);

	const condition = {
		type: 'comparison' as const,
		operator: operator as '=' | '!=' | '<' | '>' | '<=' | '>=' | 'like',
		left: { type: 'path' as const, segments: [column] as string[] },
		right,
	};

	return { type: 'relationFilter', relation, condition, mode: 'every' };
}
