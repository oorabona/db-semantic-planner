/**
 * @module compiler/expression-utils
 * Pure expression utility functions for the NQL compiler.
 * No shared state — all functions are stateless.
 */

import {
	type ComparisonOperator,
	type FieldRef,
	NQL_SELECT_AGGREGATE_FUNCTIONS,
	type NqlBindingVirtualRelation,
	type ParamIntent,
	type WhereFieldRow,
} from '@dbsp/types';
import {
	CAPTURED_ARRAY_SOURCE,
	explainUnsupportedNqlBindingIncludeHop,
	FIELD_REF_INTENT_IDENTITY,
	issueValue,
	namedRow,
	PARAM_INTENT_IDENTITY,
	type PredicateScope,
} from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/types.js';
import {
	boundNumber,
	type LoweredNumber,
	lowerNumber,
	numberText,
} from '../number-literal.js';
import type {
	NqlBinaryExpression,
	NqlExpression,
	NqlLimitCount,
	NqlNamedParamExpr,
	NqlPathExpression,
	NqlRangeLiteral,
	NqlUnaryExpression,
} from '../parser/ast.js';
import {
	relationCardinality,
	scalarRelationJoinColumns,
} from './binding-relation-utils.js';
import type {
	ColumnValidatorRelation,
	CompilerContext,
	ConditionRow,
} from './types.js';

const FORBIDDEN_PARAM_NAMES = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

function isReservedAutoParamName(name: string): boolean {
	return name.startsWith('__p');
}

function assertParamNameAllowed(
	name: string,
	ctx?: Pick<CompilerContext, 'allowInternalParams'>,
): void {
	if (FORBIDDEN_PARAM_NAMES.has(name)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${name} is reserved and cannot be bound`,
		);
	}
	if (!ctx?.allowInternalParams && isReservedAutoParamName(name)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${name} uses the reserved __p namespace`,
		);
	}
}

function validateScalarParamValue(name: string, value: unknown): void {
	if (value === undefined) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${name} must not be undefined; use null to bind SQL NULL`,
		);
	}
	if (typeof value === 'number' && !Number.isFinite(value)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${name} must be a finite number`,
		);
	}
}

function captureParamValue(
	name: string,
	value: unknown,
	snapshots: WeakMap<unknown[], unknown[]>,
	enclosing: readonly unknown[][] = [],
): unknown {
	validateScalarParamValue(name, value);
	if (!Array.isArray(value)) return value;
	if (enclosing.includes(value)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${name} contains a cycle`,
		);
	}
	const snapshot = snapshots.get(value);
	if (snapshot !== undefined) return snapshot;
	const path = [...enclosing, value];
	const captured: unknown[] = [];
	for (let index = 0; index < value.length; index++) {
		const indexName = `${name}[${index}]`;
		let element: unknown;
		try {
			element = value[index];
		} catch (cause) {
			const error = new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Named parameter :${indexName} could not be read`,
			);
			error.cause = cause;
			throw error;
		}
		captured.push(captureParamValue(indexName, element, snapshots, path));
	}
	snapshots.set(value, captured);
	return issueValue(captured, CAPTURED_ARRAY_SOURCE, value);
}

/**
 * Check parameter names and visible scalar values before compilation.
 */
export function validateParamsMap(
	params: Readonly<Record<string, unknown>>,
	ctx?: Pick<CompilerContext, 'allowInternalParams'>,
): void {
	for (const key of Object.getOwnPropertyNames(params)) {
		assertParamNameAllowed(key, ctx);
		const descriptor = Object.getOwnPropertyDescriptor(params, key);
		if (descriptor && 'value' in descriptor)
			validateScalarParamValue(key, descriptor.value);
	}
}

export function captureParamsMap(
	params: Readonly<Record<string, unknown>>,
	ctx: Pick<CompilerContext, 'allowInternalParams'>,
): Readonly<Record<string, unknown>> {
	const captured: Record<string, unknown> = Object.create(null);
	const snapshots = new WeakMap<unknown[], unknown[]>();
	for (const key of Object.getOwnPropertyNames(params)) {
		assertParamNameAllowed(key, ctx);
		captured[key] = captureParamValue(key, params[key], snapshots);
	}
	return captured;
}

/**
 * Resolve one NQL `:name` bound parameter from the compiler context.
 */
export function resolveNamedParam(
	ctx: CompilerContext,
	name: string,
): ParamIntent {
	assertParamNameAllowed(name, ctx);
	if (!Object.hasOwn(ctx.params, name)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${name} is not bound`,
		);
	}
	return issueValue(
		{ kind: 'param', value: ctx.params[name] },
		PARAM_INTENT_IDENTITY,
	);
}

function resolveNamedParamValue(ctx: CompilerContext, name: string): unknown {
	return resolveNamedParam(ctx, name).value;
}

/**
 * Resolve `ANY(:name)` and validate it as an array after the shared value checks.
 */
export function resolveNamedParamArray(
	ctx: CompilerContext,
	name: string,
): readonly unknown[] {
	const value = resolveNamedParamValue(ctx, name);
	if (!Array.isArray(value)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`ANY(:${name}) requires an array argument`,
		);
	}
	return value;
}

function assertIntegerCount(
	value: unknown,
	label: string,
): asserts value is number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`${label} must resolve to a non-negative safe integer`,
		);
	}
}

export function resolveIntegerCount(
	count: NqlLimitCount,
	ctx: CompilerContext,
	label: string,
): number | (ParamIntent & { readonly value: number }) {
	if (typeof count === 'number') {
		assertIntegerCount(count, label);
		return count;
	}
	const param = resolveNamedParam(ctx, count.name);
	const { value } = param;
	assertIntegerCount(value, label);
	return { ...param, value };
}

/**
 * Extract a field name from an expression, or null if not a simple field reference.
 */
export function expressionToField(expr: NqlExpression): string | null {
	return expr.type === 'path' ? expr.segments.join('.') : null;
}

export function isBindingTable(
	ctx: CompilerContext,
	table: string | undefined,
): boolean {
	if (table === undefined) return false;
	return (
		ctx.bindingOutputColumns.has(table) ||
		ctx.validator?.isVirtualBindingTable?.(table) === true
	);
}

function bindingColumns(
	ctx: CompilerContext,
	table: string | undefined,
): readonly string[] | undefined {
	if (table === undefined) return undefined;
	if (ctx.bindingOutputColumns.has(table)) {
		return ctx.bindingOutputColumns.get(table);
	}
	return ctx.validator?.getVirtualBindingColumns?.(table);
}

export function getKnownBindingColumns(
	ctx: CompilerContext,
	table: string | undefined,
): readonly string[] | undefined {
	return bindingColumns(ctx, table);
}

export function assertNoBindingRelationConstruct(
	ctx: CompilerContext,
	bindingName: string | undefined,
	construct: string,
	detail: string,
): void {
	if (!isBindingTable(ctx, bindingName)) return;
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Query '${bindingName}' reads from an NQL binding and cannot ${construct} (${detail}). Relation constructs require a physical model table, not a CTE binding.`,
	);
}

function throwBindingRelationFilter182(
	bindingName: string,
	relationName: string,
	reason: string,
): never {
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Query '${bindingName}' reads from an NQL binding and cannot use relation filters (${relationName}) under A-lite (ref-#182): ${reason}.`,
	);
}

function throwBindingRelationColumn182(
	bindingName: string,
	relationName: string,
	reason: string,
): never {
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Query '${bindingName}' reads from an NQL binding and cannot select relation column '${relationName}' under A-full (ref-#182): ${reason}.`,
	);
}

function bindingRelationColumnUnsupportedReason(
	relationName: string,
	relation: ColumnValidatorRelation,
): string | undefined {
	const unsupportedReason = explainUnsupportedNqlBindingIncludeHop(
		relationName,
		relation,
	);
	if (unsupportedReason) return unsupportedReason;
	if (relationCardinality(relation) !== 'one') {
		return `relation '${relationName}' is '${relation.type ?? 'unknown'}'; scalar binding relation columns require every hop to be to-one (belongsTo/hasOne) (ref-#192)`;
	}
	return undefined;
}

export function resolveBindingRelationFilter(
	ctx: CompilerContext,
	bindingName: string | undefined,
	relationPath: readonly string[],
): NqlBindingVirtualRelation | undefined {
	if (!isBindingTable(ctx, bindingName)) return undefined;
	const actualBindingName = bindingName as string;
	const relationName = relationPath.join('.');
	if (relationPath.length !== 1) {
		throwBindingRelationFilter182(
			actualBindingName,
			relationName,
			'multi-hop binding relation filters are not supported; the relation path must be a single source-table relation',
		);
	}
	const relation = relationPath[0];
	if (!relation) {
		throwBindingRelationFilter182(
			actualBindingName,
			relationName,
			'the relation path must name a source-table relation',
		);
	}
	const virtualRelation = ctx.validator?.getVirtualBindingRelation(
		actualBindingName,
		relation,
	);
	if (virtualRelation) return virtualRelation;
	const reason =
		ctx.validator?.explainVirtualBindingRelationRejection(
			actualBindingName,
			relation,
		) ?? 'model metadata is not available';
	throwBindingRelationFilter182(actualBindingName, relation, reason);
}

/** Refuse a depth `[n]` outside 1 to 100. */
export function assertDepthHint(depthHint: number): void {
	if (!Number.isInteger(depthHint) || depthHint < 1 || depthHint > 100) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Invalid depth hint [${depthHint}]: must be an integer between 1 and 100.`,
		);
	}
}

function withMaxDepth(
	relation: NqlBindingVirtualRelation,
	maxDepth: number | undefined,
): NqlBindingVirtualRelation {
	if (maxDepth === undefined || !relation.recursive) return relation;
	assertDepthHint(maxDepth);
	return { ...relation, recursive: { ...relation.recursive, maxDepth } };
}

export function resolveBindingRelationColumn(
	ctx: CompilerContext,
	bindingName: string | undefined,
	relationPath: readonly string[],
	selectedColumn: string,
	maxDepth?: number,
): NqlBindingVirtualRelation | undefined {
	if (!isBindingTable(ctx, bindingName)) return undefined;
	const actualBindingName = bindingName as string;
	const relationName = relationPath.join('.');
	const relation = relationPath[0];
	if (!relation) {
		throwBindingRelationColumn182(
			actualBindingName,
			relationName,
			'the relation path must name a source-table relation',
		);
	}
	if (!ctx.validator) {
		throwBindingRelationColumn182(
			actualBindingName,
			relationName,
			'model metadata is not available',
		);
	}
	const virtualRelation = ctx.validator?.getVirtualBindingScalarRelation(
		actualBindingName,
		relation,
	);
	if (!virtualRelation) {
		const reason =
			ctx.validator?.explainVirtualBindingScalarRelationRejection(
				actualBindingName,
				relation,
			) ?? 'model metadata is not available';
		throwBindingRelationColumn182(actualBindingName, relationName, reason);
	}
	if (relationPath.length === 1) {
		ctx.validator.validateColumn(virtualRelation.targetTable, selectedColumn);
		return withMaxDepth(virtualRelation, maxDepth);
	}
	const firstHop = ctx.validator.getRelation(
		virtualRelation.sourceTable,
		relation,
	);
	if (!firstHop) {
		throwBindingRelationColumn182(
			actualBindingName,
			relationName,
			`relation '${relation}' is not declared on source table '${virtualRelation.sourceTable}'`,
		);
	}
	const firstHopReason = bindingRelationColumnUnsupportedReason(
		relation,
		firstHop,
	);
	if (firstHopReason) {
		throwBindingRelationColumn182(
			actualBindingName,
			relationName,
			firstHopReason,
		);
	}
	const tailPath = ctx.validator.resolveDeclaredPath(
		virtualRelation.targetTable,
		relationPath.slice(1),
	);
	if (!tailPath.ok) {
		throwBindingRelationColumn182(
			actualBindingName,
			relationName,
			tailPath.segment
				? `tail relation '${tailPath.segment}' is not declared on table '${tailPath.sourceTable}' (ref-#192)`
				: `relation path segment ${tailPath.segmentIndex + 2} is empty (ref-#192)`,
		);
	}

	let sourceTable = virtualRelation.targetTable;
	const hops: NqlBindingVirtualRelation['hops'][number][] = [];
	for (let i = 1; i < relationPath.length; i++) {
		const tailRelation = relationPath[i];
		if (!tailRelation) {
			throwBindingRelationColumn182(
				actualBindingName,
				relationName,
				`relation path segment ${i + 1} is empty (ref-#192)`,
			);
		}
		const resolvedTail = tailPath.relations[i - 1];
		if (!resolvedTail) {
			throwBindingRelationColumn182(
				actualBindingName,
				relationName,
				`tail relation '${tailRelation}' is not declared on table '${sourceTable}' (ref-#192)`,
			);
		}
		const tailReason = bindingRelationColumnUnsupportedReason(
			tailRelation,
			resolvedTail,
		);
		if (tailReason) {
			throwBindingRelationColumn182(
				actualBindingName,
				relationName,
				`tail ${tailReason}`,
			);
		}
		const joinColumns = scalarRelationJoinColumns(resolvedTail);
		if (!joinColumns) {
			throwBindingRelationColumn182(
				actualBindingName,
				relationName,
				`tail relation '${tailRelation}' cannot be resolved to a scalar join (ref-#192)`,
			);
		}
		if (
			joinColumns.sourceJoinColumn.length !==
			joinColumns.targetJoinColumn.length
		) {
			throwBindingRelationColumn182(
				actualBindingName,
				relationName,
				`tail relation '${tailRelation}' has mismatched join column counts (${joinColumns.sourceJoinColumn.length} source, ${joinColumns.targetJoinColumn.length} target) (ref-#179)`,
			);
		}
		hops.push({
			target: resolvedTail.target,
			fkColumn: joinColumns.sourceJoinColumn,
			joinColumn: joinColumns.targetJoinColumn,
		});
		sourceTable = resolvedTail.target;
	}
	ctx.validator.validateColumn(sourceTable, selectedColumn);
	return {
		...virtualRelation,
		relation: relationName,
		hops,
	};
}

export function resolveBindingRecursiveRelationColumn(
	ctx: CompilerContext,
	bindingName: string | undefined,
	traversal: string,
	selectedColumn: string,
	maxDepth?: number,
): NqlBindingVirtualRelation | undefined {
	if (!isBindingTable(ctx, bindingName)) return undefined;
	const traversalName = traversal.toLowerCase();
	const isRecursiveTraversal =
		ctx.recursiveKeywords.has(traversalName) ||
		traversalName === 'ascendant' ||
		traversalName === 'descendant';
	const actualBindingName = bindingName as string;
	if (!ctx.validator) {
		if (!isRecursiveTraversal) return undefined;
		throwBindingRelationColumn182(
			actualBindingName,
			traversalName,
			'model metadata is not available',
		);
	}
	// A declared name keeps its direction, even when the binding lacks its column:
	// only an undeclared one is read as the generic keyword.
	const virtualRelation = ctx.validator.getVirtualBindingScalarRelation(
		actualBindingName,
		ctx.validator.bindingSourceDeclaresRelation(actualBindingName, traversal)
			? traversal
			: traversalName,
	);
	if (!isRecursiveTraversal && !virtualRelation?.recursive) {
		return undefined;
	}
	if (!virtualRelation?.recursive) {
		const reason = ctx.validator.explainVirtualBindingScalarRelationRejection(
			actualBindingName,
			traversal,
		);
		throwBindingRelationColumn182(actualBindingName, traversal, reason);
	}
	ctx.validator.validateColumn(virtualRelation.targetTable, selectedColumn);
	return withMaxDepth(virtualRelation, maxDepth);
}

export function assertNoBindingRelationPath(
	ctx: CompilerContext,
	bindingName: string | undefined,
	path: string,
): void {
	if (!isBindingTable(ctx, bindingName)) return;
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Query '${bindingName}' reads from an NQL binding and cannot reference relation path '${path}'. Relation paths require a physical model table, not a CTE binding.`,
	);
}

export function validateColumnForTable(
	ctx: CompilerContext,
	table: string | undefined,
	column: string,
): void {
	if (table === undefined || column === '*') return;
	if (!writtenRow(ctx, table) && isBindingTable(ctx, table)) {
		const columns = bindingColumns(ctx, table);
		if (columns === undefined) return;
		if (!columns.some((c) => c === column)) {
			const available = columns.join(', ') || '(none)';
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_UNKNOWN_COLUMN,
				`Column '${column}' is not projected by NQL binding '${table}'. Available columns: ${available}`,
			);
		}
		return;
	}
	if (writtenRow(ctx, table))
		ctx.validator?.validatePhysicalColumn(table, column);
	else ctx.validator?.validateColumn(table, column);
}

/**
 * Where a refused value expression was written, and what to write instead.
 * `where` completes "cannot be used as a value …"; `reason` says why the
 * position cannot carry an expression.
 */
export interface ValuePosition {
	readonly where: string;
	readonly reason: string;
	/** What to write instead; given the refused expression's text, if any. */
	readonly instead: string | ((text: string | undefined) => string);
}

const UNCOMPILED_VALUE_POSITION: ValuePosition = {
	where: 'here',
	reason: 'this position binds its value as data',
	instead: 'Use a literal or a named parameter.',
};

function describeValueExpression(expr: NqlExpression): string {
	switch (expr.type) {
		case 'binary':
			return ['and', 'or'].includes(expr.operator)
				? 'logical expression'
				: 'arithmetic expression';
		case 'unary':
			return 'unary expression';
		case 'function':
			return 'function call';
		case 'case':
			return 'CASE expression';
		case 'jsonAccess':
			return 'JSON access expression';
		case 'path':
			return 'column';
		default:
			return `${expr.type} expression`;
	}
}

function valueExpressionText(expr: NqlExpression): string | undefined {
	try {
		const text = expressionToSql(expr);
		return expr.type === 'binary' && text.startsWith('(') && text.endsWith(')')
			? text.slice(1, -1)
			: text;
	} catch {
		return undefined;
	}
}

/**
 * Refuse an expression written where NQL binds a value. Before #1815 such an
 * expression was turned into an internal object and sent as a bound
 * parameter, which PostgreSQL either rejected or stored (a `jsonb` or `text`
 * column accepts it).
 */
export function refuseValueExpression(
	expr: NqlExpression,
	position: ValuePosition = UNCOMPILED_VALUE_POSITION,
): never {
	const text = valueExpressionText(expr);
	const instead =
		typeof position.instead === 'string'
			? position.instead
			: position.instead(text);
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`The ${describeValueExpression(expr)}${text === undefined ? '' : ` '${text}'`} cannot be used as a value ${position.where}: ${position.reason}. ${instead}`,
	);
}

/**
 * The number a chain of unary minus signs over a number literal stands for
 * (`-5`, `-(-2)`), or undefined when the chain ends on anything else.
 */
export function negatedNumberLiteral(
	expr: NqlExpression,
	lower: typeof lowerNumber = lowerNumber,
): LoweredNumber | undefined {
	let negative = false;
	let operand = expr;
	while (operand.type === 'unary' && operand.operator === '-') {
		negative = !negative;
		operand = operand.operand;
	}
	return operand.type === 'number' ? lower(operand.value, negative) : undefined;
}

/**
 * Convert an expression to a plain value for use in intents: a literal, a
 * resolved named parameter or a range literal. Every
 * other expression is refused — this function never builds an object that
 * the adapter would bind as data. Positions that compile an expression into
 * SQL lower it first (`expressionToOperand` in compile-select.ts).
 */
export function expressionToValue(
	expr: NqlExpression,
	ctx?: CompilerContext,
	position?: ValuePosition,
): unknown {
	switch (expr.type) {
		case 'namedParam':
			if (!ctx) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_UNREACHABLE,
					`Cannot resolve named parameter :${(expr as NqlNamedParamExpr).name} without compiler context`,
				);
			}
			return resolveNamedParam(ctx, (expr as NqlNamedParamExpr).name);
		case 'string':
			return expr.value;
		case 'number':
			return boundNumber(lowerNumber(expr.value));
		case 'boolean':
			return expr.value;
		case 'null':
			return null;
		case 'unary': {
			// A negative number literal (-5) is a value; any other unary is an
			// expression.
			const negated = negatedNumberLiteral(expr);
			if (negated !== undefined) return boundNumber(negated);
			return refuseValueExpression(expr, position);
		}
		case 'rangeLiteral': {
			const range = expr as NqlRangeLiteral;
			const lb = range.lowerInclusive ? '[' : '(';
			const ub = range.upperInclusive ? ']' : ')';
			return `${lb}${range.lower},${range.upper}${ub}`;
		}
		case 'path':
		case 'dateRange':
		case 'function':
		case 'binary':
		case 'case':
		case 'jsonAccess':
		case 'window':
		case 'comparison':
		case 'rangeOp':
		case 'in':
		case 'any':
		case 'between':
		case 'isNull':
		case 'exists':
		case 'relationFilter':
		case 'jsonComparison':
		case 'subquery':
		case 'variable':
			return refuseValueExpression(expr, position);
		default: {
			// A new expression kind must be classed here, as a value or as an
			// expression; it cannot fall through into a bound parameter.
			const unclassified: never = expr;
			return refuseValueExpression(unclassified, position);
		}
	}
}

/**
 * Convert an expression to a SQL-like string representation.
 */
/**
 * Refuse an expression where the intent holds a column name only, naming the
 * expression and the place (#2009).
 */
export function refuseExpressionIn(
	place: string,
	expr: NqlExpression,
	takes = 'a column',
): never {
	const text = valueExpressionText(expr);
	const kind = ['string', 'number', 'boolean', 'null'].includes(expr.type)
		? 'constant'
		: describeValueExpression(expr);
	const written = `${/^(?!un(?:ary|i))[aeiou]/i.test(kind) ? 'an' : 'a'} ${kind}`;
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`${place} takes ${takes}, and ${text === undefined ? `this is ${written}` : `'${text}' is ${written}`}. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.`,
	);
}

export function expressionToSql(expr: NqlExpression): string {
	switch (expr.type) {
		case 'namedParam':
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Named parameter :${(expr as NqlNamedParamExpr).name} cannot be used as SQL structure; use nqlRaw() for trusted dynamic structure`,
			);
		case 'path':
			return expr.segments.join('.');
		case 'string':
			return `'${expr.value.replace(/'/g, "''")}'`;
		case 'number':
			return numberText(expr.value);
		case 'boolean':
			return expr.value ? 'true' : 'false';
		case 'null':
			return 'NULL';
		case 'function':
			return `${expr.name}(${expr.args.map((a) => expressionToSql(a)).join(', ')})`;
		case 'binary': {
			const binary = expr as NqlBinaryExpression;
			return `(${expressionToSql(binary.left)} ${binary.operator} ${expressionToSql(binary.right)})`;
		}
		case 'unary': {
			const unary = expr as NqlUnaryExpression;
			return `${unary.operator} ${expressionToSql(unary.operand)}`;
		}
		// L-7: the old default was `return String(expr)` which silently emitted
		// '[object Object]' for any unrecognised expression type. This is a
		// programming error (unreachable code path) — SEM_UNREACHABLE is the
		// correct code because a new expression type was added without a handler,
		// not because the user provided invalid NQL syntax.
		default:
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_UNREACHABLE,
				`Cannot convert expression type '${(expr as { type?: unknown }).type ?? 'unknown'}' to SQL fragment`,
			);
	}
}

/**
 * Extract range value from expression (for range operators).
 * Returns either the raw range literal string or a scalar value.
 */
export function expressionToRangeValue(expr: NqlExpression): string {
	if (expr.type === 'rangeLiteral') {
		const range = expr as NqlRangeLiteral;
		return range.value;
	}
	// For scalar values (e.g., `contains 25`), convert to string
	if (expr.type === 'number') {
		return numberText(expr.value);
	}
	if (expr.type === 'string') {
		return expr.value;
	}
	if (expr.type === 'namedParam') {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_UNREACHABLE,
			`Named parameter :${(expr as NqlNamedParamExpr).name} must be resolved by the caller`,
		);
	}
	throw new Error(
		`Range operator requires a range literal or scalar value, got ${expr.type}`,
	);
}

/**
 * Resolve a value a condition compares with: a name is a column of a row the
 * condition can read, anything else is data.
 */
export function resolveFilterValue(
	expr: NqlExpression,
	ctx: CompilerContext,
	position?: ValuePosition,
): unknown {
	if (expr.type === 'path') {
		const named = validateNamedField(ctx, nameInCondition(expr.segments, ctx));
		return issueValue(
			{
				kind: 'fieldRef',
				column: named.name,
				scope: named.row === 0 ? 'inner' : 'outer',
				...rowFields(named),
			} satisfies FieldRef,
			FIELD_REF_INTENT_IDENTITY,
		);
	}
	// Without an alias, a value is data (literals, branded refs, etc.)
	if (!insideAlias(ctx)) return expressionToValue(expr, ctx, position);

	// Non-path expressions (literals, functions, etc.) → standard value
	return expressionToValue(
		expr,
		ctx,
		position ?? RELATION_FILTER_VALUE_POSITION,
	);
}

export const RELATION_FILTER_VALUE_POSITION: ValuePosition = {
	where: 'inside a relation filter or against a relation column',
	reason:
		'the table its columns would be read from is not settled there, so its values are bound as data',
	instead: 'Compare with a literal or a named parameter.',
};

/**
 * Map a comparison operator string to a ComparisonOperator enum value.
 */
export function mapComparisonOperator(
	op: '=' | '!=' | '<' | '>' | '<=' | '>=' | 'like',
): ComparisonOperator {
	switch (op) {
		case '=':
			return 'eq';
		case '!=':
			return 'neq';
		case '<':
			return 'lt';
		case '>':
			return 'gt';
		case '<=':
			return 'lte';
		case '>=':
			return 'gte';
		default:
			throw new Error(`Cannot map operator ${op} to ComparisonOperator`);
	}
}

/**
 * Check if a function name is an aggregate function.
 */
export function isAggregateFunction(name: string): boolean {
	return (NQL_SELECT_AGGREGATE_FUNCTIONS as readonly string[]).includes(
		name.toLowerCase(),
	);
}

/** The nearest quantifier around the condition has an alias. */
function insideAlias(ctx: CompilerContext): boolean {
	return ctx.quantifiers?.at(-1)?.alias !== undefined;
}

/**
 * The query a list reads: its only member is the name of one. In a quantifier
 * with an alias, a name is a column.
 */
export function namedQueryInList(
	values: readonly NqlExpression[],
	ctx: CompilerContext,
): string | undefined {
	const only = values[0];
	if (values.length !== 1 || only?.type !== 'path' || insideAlias(ctx))
		return undefined;
	const name = only.segments.join('.');
	return ctx.namedQueries.has(name) ? name : undefined;
}

/** A name in a condition, without its alias, and the row it starts from. */
interface ConditionName {
	readonly name: string;
	readonly row: number;
	/** The row is settled: the rest holds only relations and a column. */
	readonly settled: boolean;
}

/**
 * The row a name starts from, on either side of a condition. An alias as first
 * word chooses the row its quantifier reached, the nearest quantifier first.
 * Any other name starts from the row the condition tests, or, where the
 * quantifier around it has an alias, from the row that quantifier starts from.
 */
function nameInCondition(
	segments: readonly string[],
	ctx: CompilerContext,
): ConditionName {
	if (segments.length > 1) {
		const row = conditionRows(ctx).findIndex(
			({ alias }) => alias === segments[0],
		);
		if (row >= 0)
			return { name: segments.slice(1).join('.'), row, settled: true };
	}
	const row = insideAlias(ctx) ? 1 : 0;
	return { name: segments.join('.'), row, settled: false };
}

/** What an intent carries of the row: nothing for a column of the tested one. */
function rowFields({ name, row, settled }: ConditionName): WhereFieldRow {
	if (settled) return row > 0 || name.includes('.') ? { row } : {};
	return {
		...(row > 0 && { row }),
		...(name.includes('.') && { rowByName: true }),
	};
}

/**
 * The rows a condition can read, the tested one first: those its quantifiers
 * reach, the row of its query, then the rows around that query.
 */
export function conditionRows(ctx: CompilerContext): readonly ConditionRow[] {
	const quantifiers = ctx.quantifiers ?? [];
	return [
		...quantifiers
			.map(({ target, alias }) => ({ table: target, alias }))
			.reverse(),
		{ table: quantifiers[0]?.source ?? ctx.currentFromTable, ofQuery: true },
		...(ctx.enclosingRows ?? []),
	];
}

/**
 * Validate a name on the row it reads. Where the tables of the rows are known,
 * the name of a table is settled here, and the intent carries the row it reads.
 */
function validateNamedField(
	ctx: CompilerContext,
	named: ConditionName,
): ConditionName {
	if (!ctx.quantifiers && named.row === 0) {
		validateWhereField(ctx, named.name);
		return named;
	}
	const rows = conditionRows(ctx);
	if (rows.some(({ table }) => table === undefined)) return named;
	const { row, names, byTable } = namedRow(
		named.name,
		rowFields(named),
		rows as readonly PredicateScope[],
		(table, name) => ctx.validator?.getRelation(table, name) !== undefined,
	);
	const { table, ofQuery } = rows[row] as ConditionRow & PredicateScope;
	const field = names.join('.');
	if (names.length === 1) validateColumnForTable(ctx, table, field);
	// A binding that a relation reaches keeps its paths: core checks their keys.
	else if (ofQuery && isBindingTable(ctx, table))
		assertNoBindingRelationPath(ctx, table, field);
	return byTable ? { name: field, row, settled: true } : named;
}

/** The field a condition tests, and the row it starts from. */
export type FilterField = { readonly field: string } & WhereFieldRow;

/**
 * Read and validate the field a condition tests, on the row its name reads.
 * Returns null when the expression names no field.
 */
export function filterField(
	expr: NqlExpression,
	ctx: CompilerContext,
): FilterField | null {
	if (expr.type !== 'path' || expressionToField(expr) === null) return null;
	if (!ctx.quantifiers) {
		const field = expr.segments.join('.');
		validateWhereField(ctx, field);
		return { field };
	}
	const named = validateNamedField(ctx, nameInCondition(expr.segments, ctx));
	return { field: named.name, ...rowFields(named) };
}

/**
 * Validate a field of the row being tested: the row a quantifier reaches, or
 * the row of the query. A relation path is checked where it is resolved.
 */
export function validateWhereField(ctx: CompilerContext, field: string): void {
	const isPath = field.includes('.');
	if (!isPath && ctx.currentHavingAliases?.has(field)) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`HAVING cannot reference SELECT alias '${field}'. PostgreSQL does not allow SELECT aliases in HAVING; repeat the aggregate expression or filter the result in an outer query.`,
		);
	}
	if (ctx.currentRelationTarget) {
		if (!isPath)
			ctx.validator?.validateColumn(ctx.currentRelationTarget, field);
		return;
	}
	const table = ctx.currentFromTable;
	if (table === undefined) return;
	if (!isPath) validateColumnForTable(ctx, table, field);
	else if (!writtenRow(ctx, table) && isBindingTable(ctx, table))
		assertNoBindingRelationPath(ctx, table, field);
}

/** `table` is the row that the current write writes, not a binding of its name. */
/** Whether `table` names the row that the statement writes, not a binding. */
export function writtenRow(ctx: CompilerContext, table: string): boolean {
	return ctx.currentFromWritten === true && ctx.currentFromTable === table;
}

/**
 * Coerce an NQL expression to a string key for use in JSON paths, LIKE patterns,
 * and similar positions that require a string literal.
 *
 * Dispatch rules:
 *   - string literal → use `.value` directly
 *   - named parameter → resolve through the shared param resolver and require a string value
 *   - single-segment path -> treat the identifier name as the key (prevents `String(brandedRef)` -> `'[object Object]'`)
 *   - multi-segment dotted path → throw SEM_INVALID_SYNTAX (ambiguous — caller cannot know which segment to use)
 *   - anything else → throw SEM_INVALID_SYNTAX
 *
 * @param expr - The NQL expression to coerce.
 * @param contextLabel - Human-readable label for the position (e.g. `"LIKE pattern"`, `"json_extract() path argument"`) used in error messages.
 * @param ctx - Compiler context used to resolve named params through the shared resolver.
 */
export function coerceToStringKey(
	expr: NqlExpression,
	contextLabel: string,
	ctx: CompilerContext,
): string | ParamIntent {
	if (expr.type === 'path') {
		const segments = (expr as NqlPathExpression).segments;
		if (segments.length > 1) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`${contextLabel} must be a string literal or a single identifier, not a dotted path`,
			);
		}
		// Single-segment path: treat the identifier as the string key value.
		const key = expressionToField(expr);
		/* v8 ignore next — defensive: single-segment path always resolves to non-null */
		if (!key) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`${contextLabel} must be a string literal or a single identifier`,
			);
		}
		return key;
	}
	if (expr.type === 'string') {
		return (expr as { type: 'string'; value: string }).value;
	}
	if (expr.type === 'namedParam') {
		const param = resolveNamedParam(ctx, expr.name);
		const value = param.value;
		if (typeof value !== 'string') {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`${contextLabel} named parameter :${expr.name} must resolve to a string`,
			);
		}
		return param;
	}
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`${contextLabel} must be a string literal`,
	);
}
