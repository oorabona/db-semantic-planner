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
} from '@dbsp/types';
import {
	CAPTURED_ARRAY_SOURCE,
	createNqlBindingRef,
	explainUnsupportedNqlBindingIncludeHop,
	FIELD_REF_INTENT_IDENTITY,
	issueValue,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/types.js';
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
import type { ColumnValidatorRelation, CompilerContext } from './types.js';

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

function arrayIndexDescriptor(
	array: unknown[],
	index: number,
): PropertyDescriptor | null | undefined {
	const own = Object.getOwnPropertyDescriptor(array, index);
	if (own !== undefined) return own;

	const visited = new Set<object>([array]);
	for (
		let prototype: object | null = Object.getPrototypeOf(array);
		prototype !== null;
		prototype = Object.getPrototypeOf(prototype)
	) {
		// A cyclic prototype reported by a Proxy is inconclusive at construction.
		if (visited.has(prototype)) return null;
		visited.add(prototype);
		const descriptor = Object.getOwnPropertyDescriptor(prototype, index);
		if (descriptor !== undefined) return descriptor;
	}
	return undefined;
}

function captureParamValue(
	name: string,
	value: unknown,
	readAccessors: boolean,
	enclosing: readonly unknown[][] = [],
	snapshots?: WeakMap<unknown[], unknown[]>,
): unknown {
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
	if (Array.isArray(value)) {
		if (enclosing.includes(value)) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Named parameter :${name} contains a cycle`,
			);
		}
		const snapshot = snapshots?.get(value);
		if (snapshot !== undefined) return snapshot;
		const path = [...enclosing, value];
		const length = readAccessors
			? value.length
			: (Object.getOwnPropertyDescriptor(value, 'length')?.value as number);
		const captured = readAccessors ? new Array<unknown>(length) : value;
		for (let i = 0; i < length; i++) {
			const indexName = `${name}[${i}]`;
			if (readAccessors) {
				captured[i] = captureParamValue(
					indexName,
					value[i],
					true,
					path,
					snapshots,
				);
			} else {
				const descriptor = arrayIndexDescriptor(value, i);
				if (descriptor === undefined) {
					// An index with no descriptor can still be supplied by has or get.
					if (!(i in value) && value[i] === undefined)
						captureParamValue(indexName, undefined, false, path);
				} else if (descriptor !== null && 'value' in descriptor) {
					captureParamValue(indexName, descriptor.value, false, path);
				}
			}
		}
		if (!readAccessors) return value;
		snapshots?.set(value, captured);
		return issueValue(captured, CAPTURED_ARRAY_SOURCE, value);
	}
	return value;
}

/**
 * Validate all caller-supplied params keys before compilation.
 */
export function validateParamsMap(
	params: Readonly<Record<string, unknown>>,
	ctx?: Pick<CompilerContext, 'allowInternalParams'>,
): void {
	for (const key of Object.getOwnPropertyNames(params)) {
		assertParamNameAllowed(key, ctx);
		const descriptor = Object.getOwnPropertyDescriptor(params, key);
		if (descriptor && 'value' in descriptor)
			captureParamValue(key, descriptor.value, false);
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
		captured[key] = captureParamValue(key, params[key], true, [], snapshots);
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
export function expressionToField(
	expr: NqlExpression,
	aliasContext?: string,
): string | null {
	if (expr.type === 'path') {
		const segments = expr.segments;
		// Strip relation filter alias prefix (e.g., "o.status" → "status" when alias is "o")
		if (aliasContext && segments.length > 1 && segments[0] === aliasContext) {
			return segments.slice(1).join('.');
		}
		return segments.join('.');
	}
	return null;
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

export function resolveBindingRelationColumn(
	ctx: CompilerContext,
	bindingName: string | undefined,
	relationPath: readonly string[],
	selectedColumn: string,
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
		return virtualRelation;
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
	const virtualRelation = ctx.validator.getVirtualBindingScalarRelation(
		actualBindingName,
		traversalName,
	);
	if (!isRecursiveTraversal && !virtualRelation?.recursive) {
		return undefined;
	}
	if (!virtualRelation?.recursive) {
		const reason = ctx.validator.explainVirtualBindingScalarRelationRejection(
			actualBindingName,
			traversalName,
		);
		throwBindingRelationColumn182(actualBindingName, traversalName, reason);
	}
	ctx.validator.validateColumn(virtualRelation.targetTable, selectedColumn);
	if (maxDepth === undefined) return virtualRelation;
	return {
		...virtualRelation,
		recursive: {
			...virtualRelation.recursive,
			maxDepth,
		},
	};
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
	if (isBindingTable(ctx, table)) {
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
	ctx.validator?.validateColumn(table, column);
}

/**
 * Convert an expression to a plain value for use in intents.
 */
export function expressionToValue(
	expr: NqlExpression,
	ctx?: CompilerContext,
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
			return expr.value;
		case 'boolean':
			return expr.value;
		case 'null':
			return null;
		case 'path':
			// Path in value context -> internal field reference for computed columns.
			if (ctx) {
				const field = expr.segments.join('.');
				const isBindingReference =
					expr.segments.length === 1 && isBindingTable(ctx, field);
				if (isBindingReference) {
					return createNqlBindingRef(field);
				}
				const sourceTable = ctx.currentFromTable;
				const isVirtualBindingSource =
					sourceTable !== undefined && isBindingTable(ctx, sourceTable);
				if (isVirtualBindingSource) {
					if (field.includes('.')) {
						assertNoBindingRelationPath(ctx, sourceTable, field);
					} else {
						validateColumnForTable(ctx, sourceTable, field);
					}
				}
			}
			return createNqlBindingRef(expr.segments.join('.'));
		case 'function': {
			// Function call in value context → special value
			return {
				$fn: expr.name,
				$args: expr.args.map((a) => expressionToValue(a, ctx)),
			};
		}
		case 'binary': {
			// Arithmetic expression → special value
			const binary = expr as NqlBinaryExpression;
			return {
				$op: binary.operator,
				$left: expressionToValue(binary.left, ctx),
				$right: expressionToValue(binary.right, ctx),
			};
		}
		case 'unary': {
			// Unary expression (e.g., -price, -5)
			const unary = expr as NqlUnaryExpression;
			if (unary.operator === '-') {
				const operand = expressionToValue(unary.operand, ctx);
				// Optimize: if operand is a number, negate it directly
				if (typeof operand === 'number') {
					return -operand;
				}
				// Otherwise, represent as multiplication by -1
				return {
					$op: '*',
					$left: -1,
					$right: operand,
				};
			}
			// 'not' operator shouldn't reach here (handled in compileExpression)
			throw new Error(
				`Unsupported unary operator in value context: ${unary.operator}`,
			);
		}
		case 'rangeLiteral': {
			const range = expr as NqlRangeLiteral;
			const lb = range.lowerInclusive ? '[' : '(';
			const ub = range.upperInclusive ? ']' : ')';
			return `${lb}${range.lower},${range.upper}${ub}`;
		}
		default:
			throw new Error(`Cannot convert ${expr.type} to value`);
	}
}

/**
 * Convert an expression to a SQL-like string representation.
 */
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
			return String(expr.value);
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
		return String(expr.value);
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
 * Resolve a filter RHS value, producing FieldRef when inside an aliased relation filter.
 * Outside alias context, delegates to expressionToValue().
 */
export function resolveFilterValue(
	expr: NqlExpression,
	ctx: CompilerContext,
	aliasContext?: string,
	outerAliases?: string[],
): unknown {
	// No alias context -> standard value resolution (literals, branded refs, etc.)
	if (!aliasContext) return expressionToValue(expr, ctx);

	// Only path expressions can produce FieldRef
	if (expr.type === 'path') {
		const segments = (expr as NqlPathExpression).segments;
		// alias-prefixed: e.g., "r.col" when aliasContext = "r"
		if (segments.length > 1 && segments[0] === aliasContext) {
			const column = segments.slice(1).join('.');
			// Validate inner scope column against relation's target table
			if (ctx.currentRelationTarget && !column.includes('.')) {
				ctx.validator?.validateColumn(ctx.currentRelationTarget, column);
			}
			return issueValue(
				{
					kind: 'fieldRef',
					column,
					scope: 'inner',
				} satisfies FieldRef,
				FIELD_REF_INTENT_IDENTITY,
			);
		}
		// outer alias-prefixed: e.g., "x.col" when outerAliases includes "x"
		const firstSegment = segments[0];
		if (
			outerAliases &&
			firstSegment &&
			segments.length > 1 &&
			outerAliases.includes(firstSegment)
		) {
			const column = segments.slice(1).join('.');
			// Outer alias → validate against root table
			if (ctx.currentFromTable && !column.includes('.')) {
				ctx.validator?.validateColumn(ctx.currentFromTable, column);
			}
			return issueValue(
				{
					kind: 'fieldRef',
					column,
					scope: 'outer',
					alias: firstSegment,
				} satisfies FieldRef,
				FIELD_REF_INTENT_IDENTITY,
			);
		}
		// bare column in aliased context → outer scope reference to root table
		const bareColumn = segments.join('.');
		if (ctx.currentFromTable && !bareColumn.includes('.')) {
			ctx.validator?.validateColumn(ctx.currentFromTable, bareColumn);
		}
		return issueValue(
			{
				kind: 'fieldRef',
				column: bareColumn,
				scope: 'outer',
			} satisfies FieldRef,
			FIELD_REF_INTENT_IDENTITY,
		);
	}

	// Non-path expressions (literals, functions, etc.) → standard value
	return expressionToValue(expr, ctx);
}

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

/**
 * Validate a WHERE field reference against the current table context.
 * Handles dotted paths (relation.column) and aliased context (relation filters).
 */
export function validateWhereField(
	ctx: CompilerContext,
	field: string,
	aliasContext?: string,
	originalExpr?: NqlExpression,
): void {
	if (
		!aliasContext &&
		!field.includes('.') &&
		ctx.currentHavingAliases?.has(field)
	) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`HAVING cannot reference SELECT alias '${field}'. PostgreSQL does not allow SELECT aliases in HAVING; repeat the aggregate expression or filter the result in an outer query.`,
		);
	}
	// Inside dot-syntax relation filters, bare fields belong to the related table.
	// This must run before the binding-source check so safe binding-final
	// relation filters validate their inner predicate against the real target.
	if (!aliasContext && ctx.currentRelationTarget && !field.includes('.')) {
		ctx.validator?.validateColumn(ctx.currentRelationTarget, field);
		return;
	}
	if (
		!aliasContext &&
		ctx.currentFromTable &&
		isBindingTable(ctx, ctx.currentFromTable)
	) {
		if (field.includes('.')) {
			assertNoBindingRelationPath(ctx, ctx.currentFromTable, field);
		} else {
			validateColumnForTable(ctx, ctx.currentFromTable, field);
		}
		return;
	}
	if (!ctx.validator) return;
	if (aliasContext) {
		// Inside relation filter — determine if field is inner or outer scope
		const isInnerScope =
			originalExpr?.type === 'path' &&
			(originalExpr as NqlPathExpression).segments.length > 1 &&
			(originalExpr as NqlPathExpression).segments[0] === aliasContext;
		if (isInnerScope) {
			// Inner scope → validate against relation's target table
			if (ctx.currentRelationTarget && !field.includes('.')) {
				ctx.validator.validateColumn(ctx.currentRelationTarget, field);
			}
		} else {
			// Outer scope (bare column or non-alias-prefixed) → validate against root table
			if (ctx.currentFromTable && !field.includes('.')) {
				ctx.validator.validateColumn(ctx.currentFromTable, field);
			}
		}
		return;
	}
	// Simple column on root table
	if (ctx.currentFromTable && field.includes('.')) {
		if (isBindingTable(ctx, ctx.currentFromTable)) {
			assertNoBindingRelationPath(ctx, ctx.currentFromTable, field);
		}
		return;
	}
	if (ctx.currentFromTable && !field.includes('.')) {
		validateColumnForTable(ctx, ctx.currentFromTable, field);
	}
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
