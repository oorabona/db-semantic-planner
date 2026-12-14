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
import { OUTER_REF_BRAND } from '@dbsp/types/internal';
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
import { CaseBuilder } from './case-when-builder.js';
import { getColumnName, isRelationPathColumn } from './column-utils.js';
import { InvalidOperationError } from './errors.js';
import { ExpressionRef } from './expressions.js';
import { isSqlRaw, SQL_RAW_MARKER } from './filters.js';
import type { QueryBuilder } from './query-builder-types.js';
import type { RefDefinition } from './schema.js';
import {
	hasSubqueryExpressionBrand,
	isSubqueryExpression,
	SubqueryBuilder,
	SubqueryExpression,
} from './subquery-builder.js';
import {
	CALLBACK_SCOPE,
	NON_SUBQUERY_BUILDER_BRAND,
	SELECT_BUILDER_BRAND,
} from './symbols.js';
import { type ColumnRef, hasColumnRefBrand, isColumnRef } from './table-ref.js';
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
	read: ReadProperty = Reflect.get,
): leaf is { readonly intent: ExpressionIntent } {
	return (
		EXPRESSION_BRAND in leaf &&
		read(leaf, EXPRESSION_BRAND) === true &&
		'intent' in leaf
	);
}

const DEFER_INITIAL_MUTATION_VALUE = Symbol();

/** Detect a Proxy before reflecting on it or following its prototype. */
function isProxyBackedValue(leaf: object): boolean {
	for (
		let value: object | null = leaf;
		value !== null && value !== Object.prototype;
		value = Object.getPrototypeOf(value)
	) {
		if (isProxy(value)) return true;
	}
	return false;
}

/** Use the ordinary classifier without invoking getters while the mode is undecided. */
function findPropertyDescriptor(
	leaf: object,
	key: PropertyKey,
): PropertyDescriptor | undefined {
	for (
		let source: object | null = leaf;
		source !== null;
		source = Object.getPrototypeOf(source)
	) {
		const descriptor = Object.getOwnPropertyDescriptor(source, key);
		if (descriptor !== undefined) return descriptor;
	}
	return undefined;
}

function readInitialProperty(leaf: object, key: PropertyKey): unknown {
	if (!(key in leaf)) return undefined;
	const descriptor = findPropertyDescriptor(leaf, key);
	if (descriptor?.get !== undefined) throw DEFER_INITIAL_MUTATION_VALUE;
	return descriptor?.value;
}

/** Recognize a write document without reading application getters. */
export function isFluentMutationRecord(value: unknown): value is object {
	if (
		value === null ||
		typeof value !== 'object' ||
		isProxy(value) ||
		Array.isArray(value)
	)
		return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && prototype !== Object.prototype) {
		if (isProxy(prototype) || Object.getPrototypeOf(prototype) !== null)
			return false;
		const prototypeConstructor = Object.getOwnPropertyDescriptor(
			prototype,
			'constructor',
		)?.value;
		if (
			typeof prototypeConstructor !== 'function' ||
			Function.prototype.toString.call(prototypeConstructor) !==
				Function.prototype.toString.call(Object) ||
			Object.getOwnPropertyDescriptor(prototypeConstructor, 'prototype')
				?.value !== prototype
		)
			return false;
	}
	if (
		EXPRESSION_BRAND in value ||
		REF_BRAND in value ||
		OUTER_REF_BRAND in value ||
		SQL_RAW_MARKER in value ||
		SELECT_BUILDER_BRAND in value ||
		NON_SUBQUERY_BUILDER_BRAND in value ||
		hasColumnRefBrand(value, (leaf, key) =>
			key in leaf ? 'ColumnRef' : undefined,
		) ||
		hasSubqueryExpressionBrand(value, (leaf, key) => key in leaf)
	)
		return false;
	return true;
}

/** Read the old discriminators without invoking application getters. */
export function mutationDocumentShape(
	value: object,
): 'param' | 'outer-ref' | 'accessor' | undefined {
	const kind = findPropertyDescriptor(value, 'kind');
	if (kind?.get !== undefined) return 'accessor';
	if (kind?.value === 'param' && 'value' in value) return 'param';
	if (kind?.value === 'ref') {
		const outer = findPropertyDescriptor(value, 'outer');
		if (outer?.get !== undefined) return 'accessor';
		if (outer?.value === true) return 'outer-ref';
	}
	return undefined;
}

function isOuterRef(leaf: object, read: ReadProperty = Reflect.get): boolean {
	return read(leaf, 'kind') === 'ref' && read(leaf, 'outer') === true;
}

function isSelectBuilder(
	leaf: object,
	read: ReadProperty = Reflect.get,
): leaf is { buildSubqueryIntent(): QueryIntent } {
	return read(leaf, SELECT_BUILDER_BRAND) === true;
}

/**
 * Whether a value is a builder that becomes a scalar subquery: a select query
 * builder or a `subquery(table)` builder.
 */
export function isSubqueryLeafBuilder(leaf: unknown): boolean {
	return (
		typeof leaf === 'object' &&
		leaf !== null &&
		(leaf instanceof SubqueryBuilder || isSelectBuilder(leaf))
	);
}

/**
 * Any other builder: a branded set-operation, CTE, recursive, NQL or mutation
 * builder, or any other object exposing `buildIntent` or `buildSubqueryIntent`.
 */
function isNonSubqueryBuilder(
	leaf: object,
	read: ReadProperty = Reflect.get,
): boolean {
	if (leaf instanceof SubqueryBuilder || isSelectBuilder(leaf, read))
		return false;
	return isNonSubqueryBuilderShape(leaf, read);
}

function isNonSubqueryBuilderShape(leaf: object, read: ReadProperty): boolean {
	if (read(leaf, NON_SUBQUERY_BUILDER_BRAND) === true) return true;
	const structuralBuilder =
		typeof read(leaf, 'buildIntent') === 'function' ||
		typeof read(leaf, 'buildSubqueryIntent') === 'function';
	if (structuralBuilder && read === readInitialProperty)
		throw DEFER_INITIAL_MUTATION_VALUE;
	return structuralBuilder;
}

/**
 * Convert a subquery-shaped argument to a `SubqueryExpression` (ADR 0011):
 * - a `SubqueryExpression` is returned unchanged;
 * - a `subquery(table)` builder is built without a policy of its own, so its
 *   body inherits the filters in force where it is planned;
 * - a select query builder issues its body with its own policy: its ORM's
 *   default filters, or none for `withoutDefaultFilters()` and for an ORM
 *   without default filters.
 *
 * @returns `undefined` when the value is not a builder or a subquery
 * @throws InvalidOperationError for any other builder (set operation, CTE,
 *   recursive, NQL, insert, update, upsert, delete) and for an object exposing
 *   `buildIntent` or `buildSubqueryIntent`
 */
export function toSubqueryExpression(
	leaf: unknown,
	helper: string,
	read: ReadProperty = Reflect.get,
): SubqueryExpression | undefined {
	if (typeof leaf !== 'object' || leaf === null) return undefined;
	if (hasSubqueryExpressionBrand(leaf, read)) return leaf;
	if (leaf instanceof SubqueryBuilder) {
		const build = read(leaf, 'build') as typeof leaf.build;
		return Reflect.apply(build, leaf, []);
	}
	if (isSelectBuilder(leaf, read)) {
		const build = read(
			leaf,
			'buildSubqueryIntent',
		) as typeof leaf.buildSubqueryIntent;
		return new SubqueryExpression(Reflect.apply(build, leaf, []));
	}
	// Descriptor-based initial reads can reuse the select checks above.
	if (
		read === readInitialProperty
			? isNonSubqueryBuilderShape(leaf, read)
			: isNonSubqueryBuilder(leaf, read)
	)
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	return undefined;
}

function refuse(helper: string, kind: string): never {
	throw new InvalidOperationError(
		helper,
		`${kind} is not an expression argument; use literal(null), param(value) or an expression`,
	);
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
	if (isBrandedExpression(leaf, read))
		return read(leaf, 'intent') as ExpressionIntent;
	if (hasSubqueryExpressionBrand(leaf, read))
		return {
			kind: 'subquery',
			query: read(leaf, 'intent') as QueryIntent,
		} satisfies SubqueryExpressionIntent;
	if (hasColumnRefBrand(leaf, read)) {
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
		return {
			kind: 'ref',
			column: getColumnName(leaf, read),
		} satisfies RefExpressionIntent;
	}
	if (REF_BRAND in leaf)
		return {
			kind: 'ref',
			column: read(leaf, 'target') as string,
		} satisfies RefExpressionIntent;
	if (isOuterRef(leaf, read))
		throw new NotYetSupportedError('outerRef()', position, 1029);
	const subquery = toSubqueryExpression(leaf, helper, read);
	if (subquery !== undefined)
		return {
			kind: 'subquery',
			query: read(subquery, 'intent') as QueryIntent,
		} satisfies SubqueryExpressionIntent;
	if (SQL_RAW_MARKER in leaf && read(leaf, SQL_RAW_MARKER) === true)
		throw new InvalidOperationError(
			helper,
			'sql() is only accepted in set(), values(), doUpdate() and batchSet().set(); use literal(), param() or an expression here',
		);
	if (leaf instanceof CaseBuilder)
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
	return (
		isBrandedExpression(leaf) &&
		(leaf.intent as { kind?: unknown }).kind === 'param'
	);
}

/**
 * Coerce one scalar leaf in value position (ADR 0011).
 *
 * Plain values (strings, numbers, booleans, `bigint`, arrays, `Date`, plain
 * objects), `null` and `undefined` are returned unchanged: they are bound.
 * In a filter operand, core still reads the intent shapes
 * `{ kind: 'param', value }`, `{ kind: 'fieldRef', … }` and
 * `{ kind: 'ref', column }` structurally; wrap such an object in `param()` to
 * bind it as data. Fluent mutation assignments recognize ordinary write
 * documents before using this shared classifier for expression values.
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
	if (Array.isArray(leaf) || leaf instanceof Date) return leaf;
	if (
		isBrandedExpression(leaf, read) ||
		REF_BRAND in leaf ||
		isOuterRef(leaf, read)
	)
		return leaf;
	if (hasColumnRefBrand(leaf, read))
		return new ExpressionRef(coerceReference(leaf, helper, position, read));
	const subquery = toSubqueryExpression(leaf, helper, read);
	if (subquery !== undefined)
		return new ExpressionRef({
			kind: 'subquery',
			query: read(subquery, 'intent') as QueryIntent,
		} satisfies SubqueryExpressionIntent);
	if (SQL_RAW_MARKER in leaf && read(leaf, SQL_RAW_MARKER) === true)
		return coerceReference(leaf, helper, EXPRESSION_ARGUMENT, read);
	if (leaf instanceof CaseBuilder)
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
	return leaf;
}

function assertMarkedBuilder(
	leaf: object,
	helper: string,
	read: ReadProperty,
): void {
	if (
		read(leaf, NON_SUBQUERY_BUILDER_BRAND) === true &&
		!isSelectBuilder(leaf, read) &&
		!(leaf instanceof SubqueryBuilder)
	)
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
}

/** Reject an identified invalid builder without classifying application data by shape. */
export function assertValidMarkedMutationBuilder(
	leaf: unknown,
	helper: string,
	read: ReadProperty = (value, key) =>
		key in value ? findPropertyDescriptor(value, key)?.value : undefined,
): void {
	if (typeof leaf === 'object' && leaf !== null && !isProxyBackedValue(leaf))
		assertMarkedBuilder(leaf, helper, read);
}

export function coerceInitialMutationValue(
	leaf: unknown,
	helper: string,
): unknown {
	if (typeof leaf !== 'object' || leaf === null) return leaf;
	if (isProxyBackedValue(leaf) || isFluentMutationRecord(leaf)) return leaf;
	try {
		assertMarkedBuilder(leaf, helper, readInitialProperty);
		if (readInitialProperty(leaf, SQL_RAW_MARKER) === true) return leaf;
		return coerceValue(leaf, helper, 'mutation value', readInitialProperty);
	} catch (error) {
		if (error !== DEFER_INITIAL_MUTATION_VALUE) throw error;
		return leaf;
	}
}

const mutationBuilderMembers = ['buildIntent', 'buildSubqueryIntent'] as const;
const acceptedBuilderGetters = new WeakMap<() => unknown, { value: unknown }>();
const isolatedWriteDocuments = new WeakSet<object>();

type BuilderMemberRead = {
	readonly getter: () => unknown;
	readonly value: unknown;
};

/** Accepted accessor results for scalar leaves that must retain their identity. */
export class MutationBuilderReads {
	private readonly reads = new WeakMap<
		object,
		Map<PropertyKey, BuilderMemberRead>
	>();

	constructor(private readonly previous?: MutationBuilderReads) {}

	get(
		record: object,
		key: PropertyKey,
		getter: () => unknown,
	): BuilderMemberRead | undefined {
		const read = this.reads.get(record)?.get(key);
		return read?.getter === getter
			? read
			: this.previous?.get(record, key, getter);
	}

	read(record: object, key: PropertyKey, getter: () => unknown): unknown {
		const previous = this.get(record, key, getter);
		if (previous !== undefined) return previous.value;
		const value = Reflect.apply(getter, record, []);
		let members = this.reads.get(record);
		if (members === undefined) {
			members = new Map();
			this.reads.set(record, members);
		}
		members.set(key, { getter, value });
		return value;
	}
}

function copyMutationDocument(
	record: object,
	replacements?: ReadonlyMap<string, PropertyDescriptor>,
): object {
	const descriptors = Object.getOwnPropertyDescriptors(record);
	for (const key of Reflect.ownKeys(descriptors)) {
		const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor;
		if (
			descriptor.get !== undefined &&
			!acceptedBuilderGetters.has(descriptor.get)
		)
			descriptor.get = Function.prototype.bind.call(descriptor.get, record);
		if (descriptor.enumerable) {
			descriptor.configurable = true;
			if ('value' in descriptor) descriptor.writable = true;
		}
	}
	if (replacements !== undefined)
		for (const [key, descriptor] of replacements)
			Reflect.set(descriptors, key, descriptor);
	const copy = Object.create(Object.getPrototypeOf(record), descriptors);
	isolatedWriteDocuments.add(copy);
	return copy;
}

/** Isolate edits to a hook's document without evaluating its other getters. */
export function copyFluentMutationDocument(value: unknown): unknown {
	if (!isFluentMutationRecord(value)) return value;
	const shape = mutationDocumentShape(value);
	return isolatedWriteDocuments.has(value) ||
		shape === 'param' ||
		(shape === 'accessor' && 'value' in value)
		? copyMutationDocument(value)
		: value;
}

function captureAcceptedBuilderMembers(leaf: object, helper: string): object {
	let replacements: Map<string, PropertyDescriptor> | undefined;
	for (const key of mutationBuilderMembers) {
		const descriptor = findPropertyDescriptor(leaf, key);
		const getter = descriptor?.get;
		const captured =
			getter === undefined ? undefined : acceptedBuilderGetters.get(getter);
		const member =
			captured !== undefined
				? captured.value
				: getter === undefined
					? descriptor?.value
					: Reflect.apply(getter, leaf, []);
		if (typeof member === 'function')
			throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
		if (getter !== undefined && captured === undefined) {
			const read = () => member;
			acceptedBuilderGetters.set(read, { value: member });
			replacements ??= new Map();
			replacements.set(key, {
				...descriptor,
				configurable: true,
				enumerable: Object.hasOwn(leaf, key) && descriptor?.enumerable === true,
				get: read,
			});
		}
	}
	return replacements === undefined
		? leaf
		: copyMutationDocument(leaf, replacements);
}

/** Refuse an invalid builder while a hook return can still be rolled back. */
export function acceptFluentMutationValue(
	leaf: unknown,
	helper: string,
	builderReads: MutationBuilderReads,
): unknown {
	if (isFluentMutationRecord(leaf))
		return captureAcceptedBuilderMembers(leaf, helper);
	if (typeof leaf !== 'object' || leaf === null || isProxyBackedValue(leaf))
		return leaf;
	try {
		// Preserve already decidable refusals without touching another accessor.
		const read: ReadProperty = (record, key) => {
			if (key === 'buildIntent' || key === 'buildSubqueryIntent') {
				const getter = findPropertyDescriptor(record, key)?.get;
				if (getter !== undefined) return builderReads.read(record, key, getter);
			}
			return readInitialProperty(record, key);
		};
		assertMarkedBuilder(leaf, helper, read);
		if (read(leaf, SQL_RAW_MARKER) === true) return leaf;
		return coerceValue(leaf, helper, 'mutation value', read);
	} catch (error) {
		if (error !== DEFER_INITIAL_MUTATION_VALUE) throw error;
		return leaf;
	}
}

const fluentDocumentTransport = new WeakMap<object, boolean>();
const mutationSerializers = ['toPostgres', 'toJSON'] as const;
const mutationBindingSources = new WeakMap<object, object>();

/** Source instance of a temporary binding view. */
export function sourceOfMutationBinding(value: unknown): object | undefined {
	return typeof value === 'object' && value !== null
		? mutationBindingSources.get(value)
		: undefined;
}

/** Transport choice of a captured data document, or undefined for another leaf. */
export function capturedFluentDocumentUsesValues(
	value: unknown,
): boolean | undefined {
	return typeof value === 'object' && value !== null
		? fluentDocumentTransport.get(value)
		: undefined;
}

/**
 * Capture the accepted scalar document with its original descriptor information
 * still available for transport. Batch assignments validate their descriptors
 * separately without evaluating getters.
 */
function captureMutationBinding(
	value: unknown,
	helper: string,
	builderReads: MutationBuilderReads,
): unknown {
	const ordinary = isFluentMutationRecord(value);
	if (
		!ordinary &&
		(typeof value !== 'object' ||
			value === null ||
			ArrayBuffer.isView(value) ||
			isProxy(value))
	)
		return value;
	if (
		!ordinary &&
		!mutationBuilderMembers.some((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			return (
				descriptor?.enumerable === true &&
				descriptor.get !== undefined &&
				builderReads.get(value, key, descriptor.get) !== undefined
			);
		})
	)
		return value;
	const prototype = Object.getPrototypeOf(value);
	const sourceDescriptors = Object.getOwnPropertyDescriptors(value);
	const descriptors = { ...sourceDescriptors };
	const descriptorOf = (key: PropertyKey): PropertyDescriptor | undefined =>
		Object.getOwnPropertyDescriptor(sourceDescriptors, key)?.value ??
		(prototype === null ? undefined : findPropertyDescriptor(prototype, key));
	const captured = new Map<PropertyKey, unknown>();
	const read: ReadProperty = (record, key) => {
		if (!captured.has(key)) {
			const descriptor = descriptorOf(key);
			const getter = descriptor?.get;
			const accepted =
				getter === undefined
					? undefined
					: (acceptedBuilderGetters.get(getter) ??
						builderReads.get(record, key, getter));
			captured.set(
				key,
				accepted !== undefined
					? accepted.value
					: getter === undefined
						? descriptor?.value
						: Reflect.apply(getter, record, []),
			);
		}
		return captured.get(key);
	};
	let needsValues = false;
	if (ordinary) {
		const kind = read(value, 'kind');
		const outer = kind === 'ref' ? descriptorOf('outer') : undefined;
		needsValues =
			(kind === 'param' && descriptorOf('value') !== undefined) ||
			(outer !== undefined &&
				(outer.value === true || outer.get !== undefined));
		if (isNonSubqueryBuilderShape(value, read))
			throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	}

	// A serializer can bypass the document fields entirely. Keep those fields
	// lazy as well as the serializer getter until PostgreSQL binds the value.
	const maySerialize = mutationSerializers.some((key) => {
		const descriptor = descriptorOf(key);
		return (
			descriptor?.get !== undefined || typeof descriptor?.value === 'function'
		);
	});
	for (const key of Reflect.ownKeys(descriptors)) {
		const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor;
		if ('value' in descriptor) continue;
		needsValues = true;
		if (
			typeof key === 'string' &&
			key !== 'toJSON' &&
			key !== 'toPostgres' &&
			(captured.has(key) ||
				(descriptor.enumerable && !maySerialize) ||
				(!ordinary &&
					descriptor.get !== undefined &&
					builderReads.get(value, key, descriptor.get) !== undefined))
		)
			Reflect.set(descriptors, key, {
				configurable: descriptor.configurable,
				enumerable: descriptor.enumerable,
				writable: true,
				value: read(value, key),
			});
		else if (descriptor.get !== undefined)
			Reflect.set(descriptors, key, {
				...descriptor,
				get: () => read(value, key),
			});
	}
	for (const serializer of mutationSerializers) {
		const descriptor = descriptorOf(serializer);
		if (!descriptor) continue;
		const enumerable =
			Object.hasOwn(sourceDescriptors, serializer) &&
			descriptor.enumerable === true;
		const asCapturedDocument = (result: unknown) =>
			result === value ? document : result;
		const captureMethod = (method: unknown) => {
			if (typeof method !== 'function') return method;
			return (arg: unknown) => {
				const input =
					serializer === 'toPostgres' && typeof arg === 'function'
						? (nested: unknown) => arg(asCapturedDocument(nested))
						: arg;
				return asCapturedDocument(Reflect.apply(method, value, [input]));
			};
		};
		if (descriptor.get === undefined) {
			if (typeof descriptor.value === 'function')
				Reflect.set(descriptors, serializer, {
					...descriptor,
					enumerable,
					value: captureMethod(descriptor.value),
				});
		} else {
			let capturedMethod: { readonly value: unknown } | undefined;
			Reflect.set(descriptors, serializer, {
				configurable: descriptor.configurable,
				enumerable,
				get() {
					capturedMethod ??= { value: captureMethod(read(value, serializer)) };
					return capturedMethod.value;
				},
			});
		}
	}
	const document: object = Object.create(prototype, descriptors);
	if (ordinary) fluentDocumentTransport.set(document, needsValues);
	else mutationBindingSources.set(document, value);
	return document;
}

/** Prepare a scalar fluent write once, before the adapter chooses transport. */
export function captureFluentMutationValue(
	value: unknown,
	helper: string,
	builderReads: MutationBuilderReads,
): unknown {
	if (isFluentMutationRecord(value))
		return captureMutationBinding(value, helper, builderReads);
	if (Array.isArray(value) || isSqlRaw(value)) return value;
	const read: ReadProperty = (record, key) => {
		if (
			(key === 'buildIntent' || key === 'buildSubqueryIntent') &&
			!isProxyBackedValue(record)
		) {
			const getter = findPropertyDescriptor(record, key)?.get;
			if (getter !== undefined) return builderReads.read(record, key, getter);
		}
		return Reflect.get(record, key);
	};
	return captureMutationBinding(
		coerceValue(value, helper, 'mutation value', read),
		helper,
		builderReads,
	);
}

function expressionKind(leaf: object): string | undefined {
	if (isBrandedExpression(leaf)) return 'an expression';
	if (hasColumnRefBrand(leaf, Reflect.get)) return 'a ColumnRef';
	if (hasSubqueryExpressionBrand(leaf, Reflect.get))
		return 'a SubqueryExpression';
	if (REF_BRAND in leaf) return 'ref()';
	if (isOuterRef(leaf)) return 'outerRef()';
	if (leaf instanceof SubqueryBuilder || isSelectBuilder(leaf))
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
	if (leaf instanceof Date) return 'a Date';
	if (isSqlRaw(leaf)) return 'a sql() marker';
	if (leaf instanceof CaseBuilder) return 'an unfinished caseWhen()';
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
	if (Array.isArray(arg) || arg instanceof Date) return undefined;
	const kind = expressionKind(arg);
	if (kind !== undefined) return kind;
	if (isNonSubqueryBuilder(arg)) return 'a query builder';
	if (isSqlRaw(arg)) return 'a sql() marker';
	if (arg instanceof CaseBuilder) return 'an unfinished caseWhen()';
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
	if (typeof leaf !== 'object' || leaf === null) return false;
	if (form === undefined)
		return isBrandedExpression(leaf) || REF_BRAND in leaf || isOuterRef(leaf);

	// Matching callers have already ruled out proxies in the prototype chain.
	let markerAccessor = false;
	const readMarker: ReadProperty = (object, key) => {
		const descriptor = Object.getOwnPropertyDescriptor(object, key);
		if (descriptor === undefined) return undefined;
		if (Object.hasOwn(descriptor, 'value')) return descriptor.value;
		markerAccessor = true;
		return undefined;
	};
	for (
		let source: object | null = leaf;
		source !== null;
		source = Object.getPrototypeOf(source)
	) {
		const branded = readMarker(source, EXPRESSION_BRAND) === true;
		if (
			(branded && (form !== 'explicit-except-own-brand' || source !== leaf)) ||
			hasColumnRefBrand(source, readMarker) ||
			hasSubqueryExpressionBrand(source, readMarker) ||
			Object.hasOwn(source, REF_BRAND) ||
			Object.hasOwn(source, OUTER_REF_BRAND) ||
			Object.hasOwn(source, NON_SUBQUERY_BUILDER_BRAND) ||
			isSelectBuilder(source, readMarker) ||
			readMarker(source, SQL_RAW_MARKER) === true ||
			markerAccessor
		)
			return true;
	}
	return leaf instanceof SubqueryBuilder || leaf instanceof CaseBuilder;
}

/**
 * Whether a value-position expression is a `param(v)` wrapper, and its `v`.
 */
export function paramWrapperValue(
	leaf: unknown,
): { readonly value: unknown } | undefined {
	if (typeof leaf !== 'object' || leaf === null) return undefined;
	if (!isParamExpression(leaf)) return undefined;
	return { value: (leaf as { intent: { value: unknown } }).intent.value };
}

function coerceUncarriedValue(
	leaf: unknown,
	helper: string,
	position: string,
	issue: number,
): void {
	if (typeof leaf !== 'object' || leaf === null) return;
	if (Array.isArray(leaf) || leaf instanceof Date) return;
	if (isSqlRaw(leaf)) coerceReference(leaf, helper);
	if (leaf instanceof CaseBuilder)
		throw new InvalidOperationError(helper, UNFINISHED_CASE);
	if (isNonSubqueryBuilder(leaf))
		throw new InvalidOperationError(helper, NOT_A_SUBQUERY);
	const kind = expressionKind(leaf);
	if (kind !== undefined) throw new NotYetSupportedError(kind, position, issue);
}

/**
 * Check one element of an `inArray`, `any` or `$in` list (ADR 0011, value
 * position). The list is bound as one array, so it cannot carry an expression
 * yet (#1064). `param(v)` elements are kept; plain values, `null` and
 * `undefined` are kept.
 *
 * @throws InvalidOperationError for a `sql()` marker, an unfinished
 *   `caseWhen()` or a builder that is not a subquery
 * @throws NotYetSupportedError for any other expression object, a query builder
 *   included
 */
export function coerceListElement(leaf: unknown, helper: string): unknown {
	if (typeof leaf === 'object' && leaf !== null && isParamExpression(leaf))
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
	if (typeof leaf !== 'object' || leaf === null) return false;
	return (
		isBrandedExpression(leaf) ||
		isColumnRef(leaf) ||
		isSubqueryExpression(leaf) ||
		REF_BRAND in leaf ||
		isOuterRef(leaf) ||
		isSubqueryLeafBuilder(leaf) ||
		isNonSubqueryBuilder(leaf) ||
		isSqlRaw(leaf) ||
		leaf instanceof CaseBuilder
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
	if (leaf instanceof CaseBuilder)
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
