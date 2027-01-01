/**
 * @module coerce
 * The leaf rule shared by the expression constructors and the filter helpers
 * (ADR 0011).
 *
 * A helper first recognises its own grammar (names, operators, cast types,
 * `distinct()` and `aggOrderBy()` markers). Every scalar leaf left over goes
 * through one function per position:
 * - {@link coerceReference} (reference position) turns it into an expression
 *   intent or refuses it by name;
 * - {@link coerceValue} (value position) keeps plain values for binding and
 *   turns the expression objects core cannot read on its own into an
 *   `ExpressionRef`;
 * - {@link coerceListElement} and {@link coerceLikePattern} serve the value
 *   positions that cannot carry an expression yet, and refuse one as not yet
 *   supported;
 * - {@link toSubqueryExpression} turns a select query builder or a
 *   `subquery(table)` builder into a subquery that keeps the builder's filter
 *   policy, and refuses every other builder by name.
 *
 * None of them binds an expression object, a builder, a `ColumnRef`, an
 * `outerRef()` or a `sql()` marker as a parameter value.
 */

import { isProxy } from 'node:util/types';
import { EXPRESSION_BRAND, NotYetSupportedError, REF_BRAND } from '@dbsp/types';
import {
	isIssuedValue,
	issuedValueMark,
	OUTER_REF_BRAND,
	PARAM_EXPRESSION_IDENTITY,
	PARAM_INTENT_IDENTITY,
	SQL_RAW_MARKER,
	SUBQUERY_EXPRESSION_BRAND,
} from '@dbsp/types/internal';
import type {
	ExpressionIntent,
	LiteralExpressionIntent,
	ParamExpressionIntent,
	QueryIntent,
	RefExpressionIntent,
	SubqueryExpressionIntent,
	SubqueryRefIntent,
} from '../intent-ast.js';
import { forEachTypedFunctionArgs } from '../path-ref-scan.js';
import type { CaseBuilder } from './case-when-builder.js';
import { getColumnName, isRelationPathColumn } from './column-utils.js';
import { InvalidOperationError } from './errors.js';
import { assertNoOperandReadType } from './expression-read-options.js';
import { ExpressionRef } from './expressions.js';
import { isSqlRaw } from './filters.js';
import type { QueryBuilder } from './query-builder-types.js';
import type { RefDefinition } from './schema.js';
import {
	hasSubqueryExpressionBrand,
	isSubqueryExpression,
	type SubqueryBuilder,
	SubqueryExpression,
} from './subquery-builder.js';
import {
	BRAND,
	CALLBACK_SCOPE,
	COLUMN_META,
	NON_SUBQUERY_BUILDER_BRAND,
	SELECT_BUILDER_BRAND,
	TABLE_META,
} from './symbols.js';
import { type ColumnRef, isColumnRef } from './table-ref.js';
import type { ExpressionSpec } from './types.js';

/**
 * A scalar argument of an expression constructor (`fn`, `boolFn`, `op`,
 * `unary`, `namedArg`, `array`, `cast`, `arrayAgg`, CASE results).
 *
 * - a string is a column;
 * - a finite number, a boolean, or a `bigint` within the safe-integer range
 *   is an inlined constant;
 * - a non-finite number, a `bigint` outside that range, an array or a `Date`
 *   is a bound parameter;
 * - an expression object (`ExpressionRef`, `ExpressionSpec`, `ColumnRef`,
 *   `SubqueryExpression`, schema `ref()`) is used as is;
 * - a select query builder (`orm.select(...)`) or a `subquery(table)` builder
 *   is a scalar subquery that keeps the builder's filter policy.
 *
 * Use `literal()`, `param()` or `exprRef()` to force a position.
 */
export type ReferenceLeaf =
	| string
	| number
	| boolean
	| bigint
	| Date
	| readonly unknown[]
	| ExpressionRef
	| ExpressionSpec
	| ColumnRef<string, string, unknown>
	| SubqueryExpression
	| RefDefinition
	| QueryBuilder<unknown>
	| SubqueryBuilder;

const EXPRESSION_ARGUMENT = 'expression argument';
const COMPARISON_VALUE = 'comparison value';
const NOT_A_SUBQUERY =
	'this builder is not a subquery; use orm.select(...), subquery(table) or a SubqueryExpression';

/** @internal */
export type ReadProperty = (object: object, key: PropertyKey) => unknown;

function isBrandedExpression(
	leaf: object,
): leaf is { readonly intent: ExpressionIntent } {
	return issuedValueMark(leaf, EXPRESSION_BRAND) === true;
}

const RESERVED_MARKS = [
	[EXPRESSION_BRAND, true],
	[REF_BRAND, 'ref'],
	[OUTER_REF_BRAND, true],
	[BRAND, 'ColumnRef'],
	[SUBQUERY_EXPRESSION_BRAND, true],
	[SELECT_BUILDER_BRAND, true],
	[NON_SUBQUERY_BUILDER_BRAND, true],
	[SQL_RAW_MARKER, true],
] as const;
const canDetectProxy = Function.prototype.toString
	.call(isProxy)
	.includes('[native code]');

/** Detect reserved data descriptors without reading application properties. */
export function hasReservedValueMark(
	leaf: object,
	carrier: 'value' | 'parameter-wrapper' | 'native-scalar' = 'value',
): boolean {
	if (!canDetectProxy) return false;
	// Descriptor checks only diagnose incompatible values. They cannot grant identity.
	for (
		let source: object | null = leaf;
		source !== null;
		source = Object.getPrototypeOf(source)
	) {
		if (isProxy(source)) return false;
		for (const [brand, marker] of RESERVED_MARKS) {
			const descriptor = Object.getOwnPropertyDescriptor(source, brand);
			if (descriptor === undefined) continue;
			const matches = 'value' in descriptor && descriptor.value === marker;
			if (
				carrier === 'parameter-wrapper' &&
				source === leaf &&
				brand === EXPRESSION_BRAND &&
				matches
			)
				continue;
			if (matches || carrier !== 'value') return true;
		}
	}
	return false;
}

export function assertCompatibleValue(leaf: unknown, helper: string): void {
	if (
		leaf !== null &&
		typeof leaf === 'object' &&
		!isIssuedValue(leaf) &&
		hasReservedValueMark(leaf)
	)
		throw new InvalidOperationError(
			helper,
			'value was issued without a compatible DBSP brand; recreate it with this package version',
		);
}

function isOuterRef(leaf: object): boolean {
	return issuedValueMark(leaf, OUTER_REF_BRAND) === true;
}

function isSelectBuilder(
	leaf: object,
): leaf is { buildSubqueryIntent(): QueryIntent } {
	return issuedValueMark(leaf, SELECT_BUILDER_BRAND) === true;
}

function isSubqueryBuilder(leaf: object): leaf is SubqueryBuilder {
	return issuedValueMark(leaf, BRAND) === 'SubqueryBuilder';
}

function isCaseBuilder(leaf: object): leaf is CaseBuilder {
	return issuedValueMark(leaf, BRAND) === 'CaseBuilder';
}

/**
 * Whether a value is a builder that becomes a scalar subquery: a select query
 * builder or a `subquery(table)` builder.
 */
export function isSubqueryLeafBuilder(leaf: unknown): boolean {
	return (
		typeof leaf === 'object' &&
		leaf !== null &&
		(isSubqueryBuilder(leaf) || isSelectBuilder(leaf))
	);
}

/**
 * A library-issued set-operation, CTE, recursive, NQL or mutation builder.
 */
function isNonSubqueryBuilder(leaf: object): boolean {
	return issuedValueMark(leaf, NON_SUBQUERY_BUILDER_BRAND) === true;
}

/**
 * Convert a library-issued subquery argument to a `SubqueryExpression` (ADR 0011):
 * - a `SubqueryExpression` is returned unchanged;
 * - a `subquery(table)` builder is built without a policy of its own, so its
 *   body inherits the filters in force where it is planned; `build` names the
 *   method that builds it, `buildExistsBody` for a body that needs no projection;
 * - a select query builder issues its body with its own policy: its ORM's
 *   default filters, or none for `withoutDefaultFilters()` and for an ORM
 *   without default filters.
 *
 * @returns `undefined` when the value is not a builder or a subquery
 * @throws InvalidOperationError for an issued builder that cannot become a
 *   scalar subquery, or a recognizable mark from an incompatible registry.
 */
export function toSubqueryExpression(
	leaf: unknown,
	helper: string,
	read: ReadProperty = Reflect.get,
	build: 'build' | 'buildExistsBody' = 'build',
): SubqueryExpression | undefined {
	if (typeof leaf !== 'object' || leaf === null) return undefined;
	if (!isIssuedValue(leaf)) {
		assertCompatibleValue(leaf, helper);
		return undefined;
	}
	if (hasSubqueryExpressionBrand(leaf, read)) return leaf;
	if (isSubqueryBuilder(leaf)) {
		const buildBody = read(leaf, build) as () => SubqueryExpression;
		return Reflect.apply(buildBody, leaf, []);
	}
	if (isSelectBuilder(leaf)) {
		const buildIntent = read(
			leaf,
			'buildSubqueryIntent',
		) as typeof leaf.buildSubqueryIntent;
		return new SubqueryExpression(Reflect.apply(buildIntent, leaf, []));
	}
	if (isNonSubqueryBuilder(leaf))
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	return undefined;
}

function refuse(helper: string, kind: string): never {
	throw new InvalidOperationError(
		helper,
		`${kind} is not an expression argument; use literal(null), param(value) or an expression`,
	);
}

function checkDirectColumnRef(
	leaf: ColumnRef<string, string, unknown>,
	position: string,
	read: ReadProperty,
): void {
	if (read(leaf, CALLBACK_SCOPE) !== undefined)
		throw new NotYetSupportedError(
			'a callback-scoped ColumnRef',
			position,
			1052,
		);
	if (isRelationPathColumn(leaf, read))
		throw new NotYetSupportedError(
			'a relation-reached ColumnRef',
			position,
			1052,
		);
}

/** Read the two identifiers of an issued scalar column without building a path. */
export function directColumnReference(
	leaf: unknown,
	helper: string,
): { table: string; column: string } {
	assertCompatibleValue(leaf, helper);
	if (!isColumnRef(leaf))
		throw new InvalidOperationError(helper, 'Use a direct ColumnRef.');
	checkDirectColumnRef(leaf, EXPRESSION_ARGUMENT, Reflect.get);
	return { table: leaf[TABLE_META], column: leaf[COLUMN_META] };
}

/**
 * Coerce one scalar leaf in reference position (ADR 0011).
 *
 * @param leaf - The argument as the caller passed it
 * @param helper - The public helper name, used in refusal messages
 * @param position - The position named in a not-yet refusal
 * @throws InvalidOperationError for `null`, `undefined`, a `sql()` marker, a
 *   builder that is not a subquery (see {@link toSubqueryExpression}) and any
 *   other plain object (a hand-built intent included)
 * @throws NotYetSupportedError for `outerRef()` and a relation-reached or
 *   callback-scoped `ColumnRef`
 */
export function coerceReference(
	leaf: unknown,
	helper: string,
	position: string = EXPRESSION_ARGUMENT,
	read: ReadProperty = Reflect.get,
): ExpressionIntent {
	switch (typeof leaf) {
		case 'string':
			return { kind: 'ref', column: leaf } satisfies RefExpressionIntent;
		case 'number':
			return Number.isFinite(leaf)
				? ({ kind: 'literal', value: leaf } satisfies LiteralExpressionIntent)
				: ({ kind: 'param', value: leaf } satisfies ParamExpressionIntent);
		case 'boolean':
			return { kind: 'literal', value: leaf } satisfies LiteralExpressionIntent;
		case 'bigint':
			return leaf >= BigInt(Number.MIN_SAFE_INTEGER) &&
				leaf <= BigInt(Number.MAX_SAFE_INTEGER)
				? ({
						kind: 'literal',
						value: Number(leaf),
					} satisfies LiteralExpressionIntent)
				: ({ kind: 'param', value: leaf } satisfies ParamExpressionIntent);
		case 'undefined':
			return refuse(helper, 'undefined');
		case 'object':
			break;
		default:
			return refuse(helper, `a ${typeof leaf}`);
	}
	if (leaf === null) return refuse(helper, 'null');
	if (Array.isArray(leaf) || leaf instanceof Date)
		return { kind: 'param', value: leaf } satisfies ParamExpressionIntent;
	if (!isIssuedValue(leaf)) {
		assertCompatibleValue(leaf, helper);
		return refuse(helper, 'a plain object');
	}
	if (isBrandedExpression(leaf))
		return read(leaf, 'intent') as ExpressionIntent;
	if (hasSubqueryExpressionBrand(leaf, read))
		return {
			kind: 'subquery',
			query: read(leaf, 'intent') as QueryIntent,
		} satisfies SubqueryExpressionIntent;
	if (isColumnRef(leaf)) {
		checkDirectColumnRef(leaf, position, read);
		return {
			kind: 'ref',
			column: getColumnName(leaf, read),
		} satisfies RefExpressionIntent;
	}
	if (issuedValueMark(leaf, REF_BRAND) === 'ref')
		return {
			kind: 'ref',
			column: read(leaf, 'target') as string,
		} satisfies RefExpressionIntent;
	if (isOuterRef(leaf))
		throw new NotYetSupportedError('outerRef()', position, 1029);
	const subquery = toSubqueryExpression(leaf, helper, read);
	if (subquery !== undefined)
		return {
			kind: 'subquery',
			query: read(subquery, 'intent') as QueryIntent,
		} satisfies SubqueryExpressionIntent;
	if (isSqlRaw(leaf))
		throw new InvalidOperationError(
			helper,
			'sql() is only accepted in set(), values(), doUpdate() and batchSet().set(); use literal(), param() or an expression here',
		);
	if (isCaseBuilder(leaf))
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
	return refuse(helper, 'a plain object');
}

/**
 * A single `orderBy` leaf (ADR 0011, reference position): a column name, an
 * output-column position, an expression, a `ColumnRef`, a subquery or a schema
 * `ref()`. Arrays, `Date`s, booleans and `bigint`s do not order rows.
 */
export type OrderByLeaf =
	| string
	| number
	| ExpressionRef
	| ExpressionSpec
	| ColumnRef<string, string, unknown>
	| SubqueryExpression
	| RefDefinition
	| QueryBuilder<unknown>
	| SubqueryBuilder;

/**
 * An expression object accepted in a value position (a filter's right
 * operand, an object-filter value): it is compiled as SQL, never bound.
 */
export type ValueExpression =
	| ExpressionRef
	| ExpressionSpec
	| ColumnRef<string, string, unknown>
	| SubqueryExpression
	| RefDefinition
	| SubqueryRefIntent
	| QueryBuilder<unknown>
	| SubqueryBuilder;

const UNFINISHED_CASE =
	'caseWhen() is unfinished; complete it with .else(value) before using it as a value';

function isParamExpression(leaf: object): boolean {
	return issuedValueMark(leaf, PARAM_EXPRESSION_IDENTITY) === true;
}

/**
 * Coerce one scalar leaf in value position (ADR 0011).
 *
 * Plain values (strings, numbers, booleans, `bigint`, arrays, `Date`, plain
 * objects), `null` and `undefined` are returned unchanged: they are bound.
 * Mixed predicate and mutation operands recognize expressions by issued
 * identity. Application objects bind as data, including plain records with
 * expression-like keys. The position's transport checks still apply.
 * `ExpressionRef`s, branded specs, schema `ref()` and `outerRef()` are
 * returned unchanged; core compiles them. A `ColumnRef`, a bare
 * `SubqueryExpression`, a select query builder and a `subquery(table)` builder
 * become an `ExpressionRef` (a builder keeps its filter policy, see
 * {@link toSubqueryExpression}).
 *
 * @param leaf - The value as the caller passed it
 * @param helper - The public helper name, used in refusal messages
 * @param position - The position named in a not-yet refusal
 * @throws InvalidOperationError for a `sql()` marker, an unfinished
 *   `caseWhen()` and a builder that is not a subquery
 * @throws NotYetSupportedError for a relation-reached or callback-scoped
 *   `ColumnRef`
 */
export function coerceValue(
	leaf: unknown,
	helper: string,
	position: string = COMPARISON_VALUE,
	read: ReadProperty = Reflect.get,
): unknown {
	if (typeof leaf !== 'object' || leaf === null) return leaf;
	if (!isIssuedValue(leaf)) {
		assertCompatibleValue(leaf, helper);
		return leaf;
	}
	if (
		isBrandedExpression(leaf) ||
		issuedValueMark(leaf, REF_BRAND) === 'ref' ||
		isOuterRef(leaf)
	)
		return leaf;
	if (isColumnRef(leaf))
		return new ExpressionRef(coerceReference(leaf, helper, position, read));
	const subquery = toSubqueryExpression(leaf, helper, read);
	if (subquery !== undefined)
		return new ExpressionRef({
			kind: 'subquery',
			query: read(subquery, 'intent') as QueryIntent,
		} satisfies SubqueryExpressionIntent);
	if (isSqlRaw(leaf))
		return coerceReference(leaf, helper, EXPRESSION_ARGUMENT, read);
	if (isCaseBuilder(leaf))
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
	return leaf;
}

/** Reject a known builder before hooks without reading any value properties. */
export function assertValidMarkedMutationBuilder(
	leaf: unknown,
	helper: string,
): void {
	if (!leaf || typeof leaf !== 'object') return;
	if (isNonSubqueryBuilder(leaf))
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	if (isCaseBuilder(leaf))
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
}

function expressionKind(leaf: object): string | undefined {
	if (!isIssuedValue(leaf)) return undefined;
	if (isBrandedExpression(leaf)) return 'an expression';
	if (isColumnRef(leaf)) return 'a ColumnRef';
	if (hasSubqueryExpressionBrand(leaf, Reflect.get))
		return 'a SubqueryExpression';
	if (issuedValueMark(leaf, REF_BRAND) === 'ref') return 'ref()';
	if (isOuterRef(leaf)) return 'outerRef()';
	if (
		isSubqueryBuilder(leaf) ||
		isSelectBuilder(leaf) ||
		isNonSubqueryBuilder(leaf)
	)
		return 'a query builder';
	return undefined;
}

/**
 * The kind of a leaf, in the words the refusal messages use (`null`,
 * `a number`, `an expression`, `a ColumnRef`, `a plain object` …).
 */
export function leafKind(leaf: unknown): string {
	if (leaf === null) return 'null';
	if (leaf === undefined) return 'undefined';
	if (typeof leaf !== 'object') return `a ${typeof leaf}`;
	const kind = expressionKind(leaf);
	if (kind !== undefined) return kind;
	if (Array.isArray(leaf)) return 'an array';
	if (canDetectProxy && !isProxy(leaf) && leaf instanceof Date) return 'a Date';
	if (isSqlRaw(leaf)) return 'a sql() marker';
	if (isCaseBuilder(leaf)) return 'an unfinished caseWhen()';
	return 'a plain object';
}

const TYPED_FUNCTION = 'typed function';
const TYPED_FUNCTION_GUIDANCE = 'build the call with fn(name, ...args)';

/**
 * The kind of a DX object passed as an argument of a `{ kind: 'function' }`
 * intent (a typed function intent, NQL's form), in the words of
 * {@link leafKind}; `undefined` for the forms such an argument takes: a
 * string, a number or another plain value, an array, a plain object, an
 * intent record.
 */
function typedFunctionObjectKind(arg: unknown): string | undefined {
	if (typeof arg !== 'object' || arg === null) return undefined;
	if (!isIssuedValue(arg)) return undefined;
	const kind = expressionKind(arg);
	if (kind !== undefined) return kind;
	if (isNonSubqueryBuilder(arg)) return 'a query builder';
	if (isSqlRaw(arg)) return 'a sql() marker';
	if (isCaseBuilder(arg)) return 'an unfinished caseWhen()';
	return undefined;
}

/**
 * Refuse a DX object among the arguments of a typed function intent (ADR
 * 0011, #1116). The intent takes NQL's argument forms and binds or refuses
 * anything else as data; `fn(name, ...args)` is the helper that applies the
 * leaf rule to function arguments. `args` that is not an array is left to the
 * compiler.
 *
 * @throws InvalidOperationError naming the object's kind
 */
export function refuseTypedFunctionArguments(args: unknown): void {
	if (!Array.isArray(args)) return;
	for (const arg of args) {
		assertCompatibleValue(arg, TYPED_FUNCTION);
		const kind = typedFunctionObjectKind(arg);
		if (kind !== undefined)
			throw new InvalidOperationError(
				TYPED_FUNCTION,
				`${kind} is not a typed function argument; ${TYPED_FUNCTION_GUIDANCE}`,
			);
	}
}

/**
 * Apply {@link refuseTypedFunctionArguments} to every typed function intent
 * reachable from a query (`isQuery`) or from a condition or expression root,
 * every body below it included.
 */
export function refuseTypedFunctionObjects(
	root: unknown,
	isQuery: boolean,
): void {
	forEachTypedFunctionArgs(root, isQuery, refuseTypedFunctionArguments);
}

/**
 * The refusal of a ref resolved from its origin (a `pathRef` or callback
 * node) inside a typed function argument: the intent's arguments are not
 * resolved from an origin.
 */
export function refuseTypedFunctionOriginRef(): never {
	throw new InvalidOperationError(
		TYPED_FUNCTION,
		`a ref resolved from its origin is not a typed function argument; ${TYPED_FUNCTION_GUIDANCE}`,
	);
}

/**
 * Whether a value is an expression object in value position, as
 * {@link coerceValue} leaves it: an `ExpressionRef` or branded spec, a schema
 * `ref()` or an `outerRef()`. Plain values, `null`, arrays, `Date`s and plain
 * objects are not. Matching writes use explicit markers only and also refuse
 * expression builders and SQL markers that may be nested inside data.
 * When checking a parameter wrapper, its own data expression brand is allowed.
 */
export function isValueExpression(
	leaf: unknown,
	form?: 'explicit' | 'explicit-except-own-brand',
): boolean {
	if (leaf === null || typeof leaf !== 'object' || !isIssuedValue(leaf))
		return false;
	if (form === 'explicit-except-own-brand' && isBrandedExpression(leaf))
		return false;
	return form === 'explicit'
		? isReferenceObject(leaf)
		: isBrandedExpression(leaf) ||
				issuedValueMark(leaf, REF_BRAND) === 'ref' ||
				isOuterRef(leaf);
}

/**
 * Whether a value-position expression is a `param(v)` wrapper, and its `v`.
 */
export function paramWrapperValue(
	leaf: unknown,
): { readonly value: unknown } | undefined {
	if (typeof leaf !== 'object' || leaf === null) return undefined;
	if (issuedValueMark(leaf, PARAM_INTENT_IDENTITY) === true)
		return { value: (leaf as { value: unknown }).value };
	if (!isParamExpression(leaf)) return undefined;
	const { intent } = leaf as { intent: ParamExpressionIntent };
	assertNoOperandReadType(intent);
	return { value: intent.value };
}

function coerceUncarriedValue(
	leaf: unknown,
	helper: string,
	position: string,
	issue: number,
): void {
	if (typeof leaf !== 'object' || leaf === null) return;
	if (!isIssuedValue(leaf)) {
		assertCompatibleValue(leaf, helper);
		return;
	}
	if (isSqlRaw(leaf)) coerceReference(leaf, helper);
	if (isCaseBuilder(leaf))
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
	if (isNonSubqueryBuilder(leaf))
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	const kind = expressionKind(leaf);
	if (kind !== undefined) throw new NotYetSupportedError(kind, position, issue);
}

/**
 * Check one element of an `inArray`, `any` or `$in` list (ADR 0011, value
 * position). Its elements are bound as data, so it cannot carry an expression
 * yet (#1064). `param(v)` elements are kept; plain values, `null` and
 * `undefined` are kept.
 *
 * @throws InvalidOperationError for a `sql()` marker, an unfinished
 *   `caseWhen()` or a builder that is not a subquery
 * @throws NotYetSupportedError for any other expression object, a query builder
 *   included
 */
export function coerceListElement(leaf: unknown, helper: string): unknown {
	if (
		typeof leaf === 'object' &&
		leaf !== null &&
		(issuedValueMark(leaf, PARAM_INTENT_IDENTITY) === true ||
			isParamExpression(leaf))
	)
		return leaf;
	coerceUncarriedValue(leaf, helper, 'list element', 1064);
	return leaf;
}

/**
 * Check a `like` pattern (ADR 0011, value position). No `like` route can
 * carry an expression pattern yet (#1066). Plain values and `param()` are
 * kept.
 *
 * @throws InvalidOperationError for a `sql()` marker, an unfinished
 *   `caseWhen()` or a builder that is not a subquery
 * @throws NotYetSupportedError for any other expression object, a query builder
 *   included
 */
export function coerceLikePattern<T>(leaf: T, helper: string): T {
	if (typeof leaf === 'object' && leaf !== null && isParamExpression(leaf))
		return leaf;
	coerceUncarriedValue(leaf, helper, 'like pattern', 1066);
	return leaf;
}

/**
 * Whether a value is one of the objects the leaf rule recognises (an
 * expression, a `ColumnRef`, a subquery, a schema `ref()`, an `outerRef()`, a
 * builder, a `sql()` marker or an unfinished `caseWhen()`), as opposed to a
 * record or options object a helper reads by its keys.
 */
export function isReferenceObject(leaf: unknown): boolean {
	if (typeof leaf !== 'object' || leaf === null || !isIssuedValue(leaf))
		return false;
	return (
		isBrandedExpression(leaf) ||
		isColumnRef(leaf) ||
		isSubqueryExpression(leaf) ||
		issuedValueMark(leaf, REF_BRAND) === 'ref' ||
		isOuterRef(leaf) ||
		isSubqueryLeafBuilder(leaf) ||
		isNonSubqueryBuilder(leaf) ||
		isSqlRaw(leaf) ||
		isCaseBuilder(leaf)
	);
}

function notAColumn(helper: string, kind: string): never {
	throw new InvalidOperationError(
		helper,
		`${kind} is not a column; use a column name or a ColumnRef`,
	);
}

/**
 * Coerce a leaf of a position that stores a column name only (GROUP BY,
 * DISTINCT ON, aggregate and window fields; ADR 0011 reference position).
 * A string is kept; a `ColumnRef` becomes its qualified name, or its bare
 * name when it is a column of `ownTable` reached without a relation path.
 * An expression cannot be carried yet (#1072).
 *
 * @param leaf - The argument as the caller passed it
 * @param helper - The public helper name, used in refusal messages
 * @param position - The position named in a not-yet refusal
 * @param ownTable - The query's table, when the compiled SQL qualifies a bare
 *   field there
 */
export function coerceColumnName(
	leaf: unknown,
	helper: string,
	position: string,
	ownTable?: string,
): string {
	if (typeof leaf === 'string') return leaf;
	if (leaf === null) return notAColumn(helper, 'null');
	if (leaf === undefined) return notAColumn(helper, 'undefined');
	if (typeof leaf === 'function') return notAColumn(helper, 'a function');
	if (typeof leaf === 'symbol') return notAColumn(helper, 'a symbol');
	if (typeof leaf === 'object' && isColumnRef(leaf)) {
		if (
			(leaf as { readonly [CALLBACK_SCOPE]?: object })[CALLBACK_SCOPE] !==
			undefined
		)
			throw new NotYetSupportedError(
				'a callback-scoped ColumnRef',
				position,
				1052,
			);
		const name = getColumnName(leaf);
		if (ownTable !== undefined && !isRelationPathColumn(leaf)) {
			const prefix = `${ownTable}.`;
			if (name.startsWith(prefix)) return name.slice(prefix.length);
		}
		return name;
	}
	if (typeof leaf === 'object' && isSqlRaw(leaf))
		throw new InvalidOperationError(
			helper,
			'sql() is only accepted in set(), values(), doUpdate() and batchSet().set(); use literal(), param() or an expression here',
		);
	if (isCaseBuilder(leaf))
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
	if (typeof leaf === 'object' && isNonSubqueryBuilder(leaf))
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	if (typeof leaf === 'object') {
		const kind = expressionKind(leaf);
		if (kind !== undefined)
			throw new NotYetSupportedError(kind, position, 1072);
		if (Array.isArray(leaf))
			throw new NotYetSupportedError('an array', position, 1072);
		if (leaf instanceof Date)
			throw new NotYetSupportedError('a Date', position, 1072);
		return notAColumn(helper, 'a plain object');
	}
	throw new NotYetSupportedError(`a ${typeof leaf}`, position, 1072);
}
