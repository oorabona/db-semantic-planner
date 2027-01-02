/**
 * Custom Expression Handler
 *
 * Handles generic expression intents: customOp, customFn, ref, param, cast, literal, unary.
 * Core function: compileExpressionIntent — recursive dispatcher used by SELECT, WHERE, ORDER BY.
 */

import { assertNoOperandReadType, validateTypeName } from '@dbsp/core/internal';
import type {
	AggOrderByArg,
	AggregateExpressionIntent,
	ArrayExpressionIntent,
	CastExpressionIntent,
	CustomFnExpressionIntent,
	CustomOpExpressionIntent,
	ExpressionIntent,
	LiteralExpressionIntent,
	NamedArgExpressionIntent,
	ParamExpressionIntent,
	RefExpressionIntent,
	UnaryExpressionIntent,
} from '@dbsp/types';
import {
	mapOperation,
	type SubqueryExpressionIntent,
} from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import {
	booleanConstNode,
	funcCall,
	nullConstNode,
	sortBy,
	stringConstNode,
	typeCast,
} from '../../ast-helpers.js';
import {
	commonKnownArrayType,
	guardArrayFamilyExpression,
	guardInferredArrayValue,
	guardTypedArrayValue,
	isKnownNativeArrayType,
} from '../../column-array-null-guard.js';
import { arrayAssignmentBaseType } from '../../db-type.js';
import { bindJsonCastDocument } from '../../json-array-cells.js';
import { compileOperation } from '../../operations.js';
import { createParamRef } from '../../param-ref.js';
import { escapeDiagnosticText, validateIdentifier } from '../../validate.js';
import type {
	CompilerContext,
	CompilerState,
	Decision,
	ExpressionCompilerContext,
	ExpressionHandler,
} from '../types.js';
import {
	expressionColumnRef,
	expressionHasArrayFamily,
	expressionNamedColumnRef,
	expressionNativeArrayType,
	expressionRelationColumnRef,
	expressionUnqualifiedColumnRef,
	expressionWholeRowRef,
} from '../types.js';
import { buildAggregate } from './aggregate.js';
import { resolveCaseValue } from './case-value.js';
import {
	exactNumberNode,
	isExactNumber,
	numericLiteralNode,
} from './numeric-literal.js';

// ---------------------------------------------------------------------------
// Operator validation helper
// ---------------------------------------------------------------------------

/**
 * Shared defense-in-depth guard for SQL operator tokens.
 *
 * Two independent rules, both must pass:
 *
 * Rule 1 — charset: the operator must match the symbolic-chars-only pattern
 * ([-+* /\/<>=~!@#%^&|?]+) OR be one of opts.allowWords (case-insensitive,
 * e.g. NOT for unary). Rejects letters, spaces, semicolons, parens.
 *
 * Rule 2 — no comment sequences: must not contain --, /*, or star-slash.
 * PostgreSQL forbids these inside operator names (they start comments).
 * Without this rule, '--' would render 'a -- $1' and comment out the right
 * operand plus any following WHERE predicates on the same generated SQL line.
 *
 * @param op - The operator string to validate.
 * @param opts.allowWords - Case-insensitive word operators to accept in
 *   addition to the symbolic charset (e.g. ['NOT'] for unary).
 *
 * @security Defense-in-depth — op() in at-dbsp/core already validates via
 * OPERATOR_PATTERN. This adapter-side guard covers direct intent construction
 * that bypasses the builder API.
 */
export function assertSafeOperator(
	op: string,
	opts?: { readonly allowWords?: readonly string[] },
): void {
	// Reject non-strings FIRST to prevent validate-coerce / render-original confusion:
	// a forged object whose toString() returns a safe token but whose valueOf() or
	// a second property read returns a different SQL fragment would bypass regex
	// validation and inject at the render site. After this guard, `op` is a
	// guaranteed primitive string for all subsequent checks and the render call.
	if (typeof op !== 'string') {
		throw new Error(
			`Invalid operator: expected a string, got ${typeof op}. ` +
				'Operator must be a plain string value.',
		);
	}
	if (!op) {
		throw new Error(
			`Invalid operator "${escapeDiagnosticText(op)}". Operator must not be empty.`,
		);
	}
	const SYMBOLIC_RE = /^[-+*/<>=~!@#%^&|?]+$/;
	const isSymbolic = SYMBOLIC_RE.test(op);
	const isAllowedWord =
		opts?.allowWords?.some((w) => w.toLowerCase() === op.toLowerCase()) ??
		false;
	if (!isSymbolic && !isAllowedWord) {
		throw new Error(
			`Invalid operator "${escapeDiagnosticText(op)}". ` +
				`Operator must consist only of symbolic characters (e.g. <=>, <->, @@, @>, <@, &&, ||, ~)` +
				(opts?.allowWords?.length
					? ` or one of the allowed words: ${opts.allowWords.join(', ')}.`
					: '.'),
		);
	}
	// Rule 2: reject SQL comment sequences regardless of charset match.
	// PostgreSQL forbids these inside operator names (they start comments).
	if (op.includes('--') || op.includes('/*') || op.includes('*/')) {
		throw new Error(
			`Invalid operator "${escapeDiagnosticText(op)}" — must not contain SQL comment sequences (-- /* */).`,
		);
	}
}

/**
 * Compile a column name as `ref()` and `aggOrderBy()` spell it: a name without
 * a dot stays bare.
 */
function writtenColumnRef(name: string, ctx: ExpressionCompilerContext): Node {
	return name.includes('.')
		? expressionNamedColumnRef(name, ctx)
		: expressionUnqualifiedColumnRef(name, ctx);
}

/**
 * Recursively compile an ExpressionIntent into a PostgreSQL AST Node.
 *
 * Handles all custom expression kinds: customOp, customFn, operation, ref, param, cast, literal, unary.
 * This function is shared by SELECT operands, WHERE, and ORDER BY compilation
 * paths. None of them is an output, so a read type there is refused.
 */
export function compileExpressionIntent(
	intent: ExpressionIntent,
	ctx: ExpressionCompilerContext,
	state: CompilerState,
): Node {
	assertNoOperandReadType(intent);
	return compileSelectedExpression(intent, ctx, state);
}

/** Compile an expression whose value is an output: its `js` read type applies. */
export function compileSelectedExpression(
	intent: ExpressionIntent,
	ctx: ExpressionCompilerContext,
	state: CompilerState,
): Node {
	const kind = intent.kind;

	switch (kind) {
		case 'customOp': {
			const i = intent as CustomOpExpressionIntent;
			// Snapshot-once: read operator EXACTLY ONCE into a local const, validate and render
			// only that local. A getter-backed forged object could return a safe value on the
			// first read (assertSafeOperator) and a malicious value on the second read (render).
			const operator = i.operator;
			assertSafeOperator(operator);
			assertNoOperandReadType(i.left);
			// ParadeDB's `relation @@@ query` takes a whole-row relation reference
			// on its left: a bare range name or `qualifier.*`. A qualified
			// column stays a column.
			const leftColumn =
				operator === '@@@' && i.left.kind === 'ref'
					? (i.left as RefExpressionIntent).column
					: undefined;
			const leftNode =
				leftColumn !== undefined && !leftColumn.includes('.')
					? expressionWholeRowRef(leftColumn, ctx)
					: leftColumn?.endsWith('.*')
						? expressionWholeRowRef(leftColumn.slice(0, -2), ctx, true)
						: compileExpressionIntent(i.left, ctx, state);
			const rightNode = compileExpressionIntent(i.right, ctx, state);
			const json = ctx.compilerDialect?.compileJsonOperator?.(
				operator,
				leftNode,
				rightNode,
				state.parameters,
			);
			if (json) return json;
			const wholeRow =
				leftColumn !== undefined &&
				(!leftColumn.includes('.') || leftColumn.endsWith('.*'));
			const operandType = (operand: ExpressionIntent) =>
				operand.kind === 'ref'
					? expressionNativeArrayType(operand.column, ctx)
					: operand.kind === 'cast' && isKnownNativeArrayType(operand.typeName)
						? arrayAssignmentBaseType(operand.typeName)
						: undefined;
			const nativeType = commonKnownArrayType([
				wholeRow ? undefined : operandType(i.left),
				operandType(i.right),
			]);
			const guardOperand = (node: Node): Node =>
				nativeType !== undefined && 'ParamRef' in node
					? guardInferredArrayValue(
							state.parameters[node.ParamRef.number! - 1],
							node,
							nativeType,
							'operator',
						)
					: node;
			return {
				A_Expr: {
					kind: 'AEXPR_OP',
					name: [{ String: { sval: operator } }],
					lexpr: guardOperand(leftNode),
					rexpr: guardOperand(rightNode),
				},
			};
		}

		case 'operation':
			return compileOperation(
				mapOperation(
					intent,
					(row) => {
						assertNoOperandReadType(row);
						return expressionWholeRowRef(
							row.column.replace(/\.\*$/, ''),
							ctx,
							true,
						);
					},
					(operand) => compileExpressionIntent(operand, ctx, state),
				),
				(value) =>
					compileExpressionIntent({ kind: 'literal', value }, ctx, state),
			);

		case 'customFn': {
			const i = intent as CustomFnExpressionIntent;
			// Fail loud BEFORE compiling any args (which would mutate state.parameters):
			// a FILTER must never be silently dropped in a context lacking the hook.
			if (i.filter && !ctx.compileCustomFnFilter) {
				throw new Error(
					'fn().filter() (FILTER (WHERE ...)) is not supported in this compilation context.',
				);
			}
			// Schema-qualified: 'schema.func' → [String(schema), String(func)]
			const nameParts = i.name.split('.');
			const argNodes = i.args.map((arg) =>
				compileExpressionIntent(arg, ctx, state),
			);
			// Compile aggOrderBy entries into SortBy nodes for agg_order.
			const orderByNodes =
				i.aggOrderBy && i.aggOrderBy.length > 0
					? i.aggOrderBy.map((ob: AggOrderByArg) => {
							const colNode = writtenColumnRef(ob.field, ctx);
							return sortBy(colNode, ob.direction === 'desc' ? 'DESC' : 'ASC');
						})
					: undefined;
			// FILTER (WHERE ...) is supplied by the compiler through this hook to avoid
			// importing WHERE-dispatcher machinery into expression handlers (the
			// no-hook case already failed loud above, before any args were compiled).
			const filterNode = i.filter
				? ctx.compileCustomFnFilter?.(i.filter, ctx as CompilerContext, state)
				: undefined;
			// The hook's return type permits undefined; a hook that returns undefined
			// for a present filter must NOT silently drop it to an unfiltered aggregate.
			if (i.filter && filterNode === undefined) {
				throw new Error(
					'fn().filter(): the FILTER (WHERE ...) compiler produced no filter node; ' +
						'the filter would be silently dropped.',
				);
			}
			return funcCall(nameParts, argNodes, {
				distinct: i.distinct === true,
				...(orderByNodes ? { orderBy: orderByNodes } : {}),
				...(filterNode ? { filter: filterNode } : {}),
			});
		}

		case 'aggregate': {
			// An aggregate expression used as an operand (orderBy(), cast(), an
			// argument of another expression): the same rendering as in the
			// select list.
			const i = intent as AggregateExpressionIntent;
			// The renderer takes one field: an extra argument would be dropped.
			if (i.extraArgs !== undefined && i.extraArgs.length > 0) {
				throw new Error(
					`${escapeDiagnosticText(i.function)}() with extra arguments is not supported as an operand; its arguments would be dropped.`,
				);
			}
			if (i.filter && !ctx.compileCustomFnFilter) {
				throw new Error(
					`${escapeDiagnosticText(i.function)}().filter() (FILTER (WHERE ...)) is not supported in this compilation context.`,
				);
			}
			const filterNode = i.filter
				? ctx.compileCustomFnFilter?.(i.filter, ctx as CompilerContext, state)
				: undefined;
			if (i.filter && filterNode === undefined) {
				throw new Error(
					`${escapeDiagnosticText(i.function)}().filter(): the FILTER (WHERE ...) compiler produced no filter node; ` +
						'the filter would be silently dropped.',
				);
			}
			return buildAggregate(
				i.function,
				i.field,
				i.distinct === true,
				ctx,
				filterNode,
			);
		}

		case 'ref': {
			const i = intent as RefExpressionIntent;
			return writtenColumnRef(i.column, ctx);
		}

		case 'param': {
			const i = intent as ParamExpressionIntent;
			const idx = ++state.paramIndex;
			state.parameters.push(i.value);
			return createParamRef(idx);
		}

		case 'cast': {
			const i = intent as CastExpressionIntent;
			// Snapshot-once: read typeName EXACTLY ONCE into a local const, validate and render
			// only that local. See customOp case above for rationale.
			const typeName = i.typeName;
			if (typeof typeName !== 'string') {
				throw new Error(
					`cast(): typeName must be a plain string, got ${typeof typeName}.`,
				);
			}
			// Use validateTypeName (from @dbsp/core) rather than validateDbTypeName so that
			// schema-qualified types (e.g. 'audit.status_enum') and multi-word base types
			// (e.g. 'timestamp without time zone') are accepted. validateTypeName's typmod
			// grammar is digits-only, so word-typmods like PostGIS 'geometry(Point,4326)'
			// are not yet supported and will be rejected.
			validateTypeName(typeName);
			const argNode = compileExpressionIntent(i.expr, ctx, state);
			bindJsonCastDocument(argNode, typeName, state.parameters);
			const cast = typeCast(argNode, typeName);
			return 'ParamRef' in argNode && isKnownNativeArrayType(typeName)
				? guardTypedArrayValue(
						state.parameters[argNode.ParamRef.number! - 1],
						cast,
						'array cast',
					)
				: cast;
		}

		case 'literal': {
			// Literal values are emitted as escaped SQL constants — string values
			// are quoted by sqlStringLiteral() in the deparser,
			// integers/booleans as typed constants — NOT bound $N parameters.
			// They are therefore safe for developer-controlled literal constants;
			// callers MUST use the 'param' case for any user-supplied data.
			//
			// Non-primitive types (objects, arrays, etc.) are rejected to prevent
			// accidental exposure via String() coercion (e.g. "[object Object]").
			const i = intent as LiteralExpressionIntent;
			if (i.value === null || i.value === undefined) {
				return nullConstNode();
			}
			if (typeof i.value === 'boolean') {
				return booleanConstNode(i.value);
			}
			if (typeof i.value === 'number') {
				return numericLiteralNode(i.value);
			}
			if (typeof i.value === 'string') {
				return stringConstNode(i.value);
			}
			if (isExactNumber(i.value)) return exactNumberNode(i.value);
			// Reject all other types (objects, arrays, bigint, Symbol, etc.) —
			// String() coercion is not safe for SQL emission.
			throw new Error(
				`literal(): unsupported value type "${typeof i.value}". ` +
					'Only null, boolean, number, and string are allowed. ' +
					'Use param() to bind computed or user-supplied values.',
			);
		}

		case 'unary': {
			const i = intent as UnaryExpressionIntent;
			// Snapshot-once: read operator EXACTLY ONCE into a local const, validate and render
			// only that local. See customOp case above for rationale.
			const operator = i.operator;
			assertSafeOperator(operator, { allowWords: ['NOT'] });
			const operandNode = compileExpressionIntent(i.operand, ctx, state);
			return {
				A_Expr: {
					kind: 'AEXPR_OP',
					name: [{ String: { sval: operator } }],
					rexpr: operandNode,
				},
			};
		}

		case 'namedArg': {
			const nae = intent as NamedArgExpressionIntent;
			// Snapshot-once: read name EXACTLY ONCE into a local const, validate and render
			// only that local. See customOp case above for rationale.
			const name = nae.name;
			if (typeof name !== 'string') {
				throw new Error(
					`namedArg(): name must be a plain string, got ${typeof name}.`,
				);
			}
			validateIdentifier(name, 'alias');
			const argNode = compileExpressionIntent(nae.value, ctx, state);
			// NamedArgExpr is a valid PostgreSQL AST node but not included in @pgsql/types Node union.
			// The internal deparser handles it correctly. Cast through unknown is safe here.
			return {
				NamedArgExpr: {
					arg: argNode,
					name: name,
					argnumber: -1,
				},
			} as unknown as Node;
		}

		case 'star':
			// ColumnRef with A_Star field — deparseColumnRef renders it as *
			// When passed to fn(), funcCall() puts it in args → count(*) etc.
			return {
				ColumnRef: { fields: [{ A_Star: {} }] },
			} as unknown as Node;

		case 'array': {
			const ae = intent as ArrayExpressionIntent;
			const elements = ae.elements.map((el) =>
				compileExpressionIntent(el, ctx, state),
			);
			const nativeType = commonKnownArrayType(
				ae.elements.map((element) =>
					element.kind === 'cast' && isKnownNativeArrayType(element.typeName)
						? element.typeName
						: undefined,
				),
			);
			if (nativeType !== undefined) {
				for (let index = 0; index < elements.length; index++) {
					const node = elements[index]!;
					if (!('ParamRef' in node)) continue;
					elements[index] = guardInferredArrayValue(
						state.parameters[node.ParamRef.number! - 1],
						node,
						nativeType,
						'array constructor',
					);
				}
			}
			return { A_ArrayExpr: { elements } } as unknown as Node;
		}

		case 'subquery': {
			const sq = intent as SubqueryExpressionIntent;
			if (!ctx.compileSubquery) {
				throw new Error(
					"compileExpressionIntent: 'subquery' expression kind requires ctx.compileSubquery to be set. " +
						'Use asExpr() in .columns(), .orderBy(), HAVING, CASE values or conditions, and FILTER conditions with a query compilation context.',
				);
			}
			const { ast: innerAst, parameters: innerParams } = ctx.compileSubquery(
				sq.query,
				state.paramIndex,
				ctx,
				intent,
			);
			// Append inner parameters to outer state (shared array, appended in order)
			for (const p of innerParams) {
				state.parameters.push(p);
			}
			state.paramIndex += innerParams.length;
			// Wrap the inner SelectStmt in a SubLink (scalar subquery expression)
			return {
				SubLink: {
					subLinkType: 'EXPR_SUBLINK',
					subselect: innerAst,
				},
			} as unknown as Node;
		}

		case 'relationColumn': {
			// Produced by relationColumn(relation, column, as) — ORDER BY a joined relation's column.
			const rc = intent as unknown as {
				relation: string;
				column: string;
				as: string;
			};
			return expressionRelationColumnRef(rc.relation, rc.column, ctx);
		}

		case 'case': {
			// CaseExpressionIntent: CASE WHEN condition THEN result [...] [ELSE default] END
			// The compiler supplies the resolved CASE WHEN compiler through the context.
			const compileCaseCondition = ctx.compileCaseCondition;
			if (!compileCaseCondition)
				throw new Error(
					"CASE WHEN condition reached the adapter without core's resolution.",
				);

			const caseIntent = intent as import('@dbsp/types').CaseExpressionIntent;

			if (!caseIntent.when || caseIntent.when.length === 0) {
				throw new Error('CASE expression requires at least one WHEN clause');
			}
			const branchValues = [
				...caseIntent.when.map((branch) => branch.result),
				caseIntent.else,
			];
			const branchColumn = (value: unknown): string | undefined => {
				if (
					!value ||
					typeof value !== 'object' ||
					!('kind' in value) ||
					value.kind !== 'column' ||
					!('column' in value) ||
					typeof value.column !== 'string'
				)
					return undefined;
				return value.column;
			};
			const family = branchValues.some((value) => {
				const column = branchColumn(value);
				return column !== undefined && expressionHasArrayFamily(column, ctx);
			});
			const nativeType = family
				? undefined
				: (commonKnownArrayType(
						branchValues.map((value) => {
							const column = branchColumn(value);
							return column === undefined
								? undefined
								: expressionNativeArrayType(column, ctx);
						}),
					) ?? referencedArrayType(branchValues, ctx));
			const pending: { node: Node; value: unknown }[] = [];
			const guardedBranch = (node: Node): Node => {
				if (family && 'ParamRef' in node)
					pending.push({
						node,
						value: state.parameters[node.ParamRef.number! - 1],
					});
				return nativeType !== undefined && 'ParamRef' in node
					? guardInferredArrayValue(
							state.parameters[node.ParamRef.number! - 1],
							node,
							nativeType,
							'case',
						)
					: node;
			};

			const resolveBranch = (value: unknown): Node =>
				resolveCaseValue(
					value,
					ctx.currentAlias ?? ctx.rootTable,
					undefined,
					(column) => expressionColumnRef(column, ctx),
					state,
					(expr) =>
						compileExpressionIntent(
							expr as unknown as ExpressionIntent,
							ctx,
							state,
						),
					(expr) =>
						compileExpressionIntent(
							expr as unknown as ExpressionIntent,
							ctx,
							state,
						),
				);

			const caseArgs: Node[] = caseIntent.when.map((branch) => {
				const whenNode = compileCaseCondition(branch.condition, ctx, state);
				const thenNode = guardedBranch(resolveBranch(branch.result));
				return {
					CaseWhen: { expr: whenNode, result: thenNode },
				} as unknown as Node;
			});

			let defresult: Node | undefined;
			if (caseIntent.else !== undefined) {
				defresult = guardedBranch(resolveBranch(caseIntent.else));
			}

			let result: Node = {
				CaseExpr: {
					args: caseArgs,
					...(defresult !== undefined ? { defresult } : {}),
				},
			} as unknown as Node;
			for (const { node, value } of pending)
				result = guardArrayFamilyExpression(value, node, result, 'case');
			return result;
		}

		default: {
			throw new Error(
				`compileExpressionIntent: unsupported expression kind '${escapeDiagnosticText(kind)}'`,
			);
		}
	}
}

/**
 * The one array type of the branches written with exprRef(). A branch whose
 * type is unknown may widen the CASE, so it leaves the parameter to PostgreSQL.
 */
function referencedArrayType(
	branches: readonly unknown[],
	ctx: ExpressionCompilerContext,
): string | undefined {
	const types = new Set<string | undefined>();
	for (const branch of branches as readonly (ExpressionIntent | undefined)[]) {
		if (
			branch === undefined ||
			branch.kind === 'param' ||
			(branch.kind === 'literal' && branch.value === null)
		)
			continue;
		types.add(
			branch.kind === 'ref'
				? expressionNativeArrayType(branch.column, ctx)
				: undefined,
		);
	}
	return types.size === 1 ? [...types][0] : undefined;
}

/**
 * Expression handler for custom expression intents in SELECT.
 * Dispatches customOp, customFn, operation, ref, param, cast, unary to compileExpressionIntent.
 */

export const customExpressionHandler: ExpressionHandler = {
	types: [
		'customOp',
		'customFn',
		'operation',
		'ref',
		'param',
		'cast',
		'unary',
		'customExpression',
	],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const expressionIntent = decision.expressionIntent as ExpressionIntent;
		return compileExpressionIntent(expressionIntent, ctx, state);
	},
};
