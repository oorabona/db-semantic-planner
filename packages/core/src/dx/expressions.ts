import { EXPRESSION_BRAND, PREDICATE_BRAND } from '@dbsp/types';
import {
	brandIssuedValue,
	issueValue,
	PARAM_EXPRESSION_IDENTITY,
} from '@dbsp/types/internal';
import type {
	Bare,
	BareOf,
	BodyOf,
	LeafUses,
	OuterOf,
	Qualified,
	QualifiedOf,
	SameUses,
	Uses,
	// biome-ignore lint/correctness/noUnusedImports: the key of a declared field, which the rule does not see
	VALUE_ONLY,
} from './column-names.js';
import type { AliasedExprColumn } from './types.js';
/**
 * @module expressions
 * Dialect-agnostic expression primitives for custom operators, functions, and type casts.
 *
 * These primitives allow constructing arbitrary SQL expressions in a safe, parameterized
 * way — without raw SQL concatenation. Designed as the foundation for dialect extensions
 * (e.g., pgvector, ParadeDB) and advanced query needs.
 *
 * @example
 * ```typescript
 * import { op, ref, param, cast, fn, literal } from '@dbsp/core';
 *
 * // pgvector cosine distance: vector <=> $1::vector
 * const dist = op('<=>', ref('embedding'), cast(param([0.1, 0.2, 0.3]), 'vector'));
 *
 * // Use in SELECT with alias
 * orm.select('items').column(dist.as('score'))
 *
 * // Use in WHERE
 * orm.select('items').where(dist.gte(0.5))
 *
 * // Use in ORDER BY
 * orm.select('items').orderBy(dist, 'asc')
 * ```
 */

import type {
	AggOrderByArg,
	ArrayExpressionIntent,
	CastExpressionIntent,
	CustomFnExpressionIntent,
	CustomOpExpressionIntent,
	ExpressionIntent,
	LiteralExpressionIntent,
	NamedArgExpressionIntent,
	OperationExpressionIntent,
	ParamExpressionIntent,
	PredicateOperator,
	RefExpressionIntent,
	StandaloneWhereExpressionIntent,
	StarExpressionIntent,
	UnaryExpressionIntent,
	WhereExpressionIntent,
	WhereIntent,
} from '../intent-ast.js';
import { coerceReference, coerceValue, type ReferenceLeaf } from './coerce.js';
import { InvalidOperationError } from './errors.js';
import {
	type ExpressionReadOptions,
	namedExpression,
} from './expression-read-options.js';
import type { DistinctField } from './filters.js';
import { isDistinctField as isDistinctFieldValue } from './filters.js';

// ============================================================================
// Validation patterns
// ============================================================================

const OPERATOR_PATTERN = /^[a-zA-Z_<>=!@#%^&|~*+\-/.]+$/;
const FUNCTION_NAME_PATTERN =
	/^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
const TYPE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_ ]*(\[\])?$/;

// ============================================================================
// ExprInput type
// ============================================================================

/**
 * Accepted input types for fn() arguments: a {@link ReferenceLeaf}, or an
 * `aggOrderBy()` marker placing an ORDER BY entry inside an aggregate.
 *
 * Every leaf follows the reference rule of `coerceReference`: a string is a
 * column, a finite number or boolean is inlined, an array or `Date` is bound,
 * an expression object is used as is. Use `literal()` for a string value and
 * `param()` to bind a value explicitly.
 */
export type ExprInput = ReferenceLeaf | AggOrderByArg;

export type { PredicateOperator } from '@dbsp/types';

type BinaryPredicateOperator = Exclude<PredicateOperator, 'AND' | 'OR' | 'NOT'>;

type NonPredicateOperator<TOperator extends string> =
	TOperator extends PredicateOperator ? never : TOperator;

// ============================================================================
// ExpressionRef — chainable wrapper around ExpressionIntent
// ============================================================================

/** The names of both sides of `expr.eq(value)`; a string value is a value, not a column. */
type ComparisonUses<L, V> = Uses<
	NoInfer<BareOf<L> | BareOf<V>>,
	NoInfer<QualifiedOf<L> | QualifiedOf<V>>,
	NoInfer<OuterOf<L> | OuterOf<V>>,
	NoInfer<BodyOf<L> | BodyOf<V>>
>;

/**
 * A chainable wrapper around an ExpressionIntent.
 *
 * Created by factory functions (`op`, `fn`, `ref`, `param`, `cast`, `literal`, `unary`).
 * Can be used in:
 * - `.column(expr.as('alias'))` — SELECT with alias
 * - `.where(expr.gte(0.5))` — WHERE with comparison
 * - `.orderBy(expr, 'asc')` — ORDER BY expression
 *
 * Implements the `ExpressionSpec` duck-type interface (a symbol brand and `intent`).
 */
export class ExpressionRef {
	declare readonly [EXPRESSION_BRAND]: true;
	declare readonly [VALUE_ONLY]?: boolean;
	readonly intent: ExpressionIntent;

	constructor(intent: ExpressionIntent) {
		brandIssuedValue(this, EXPRESSION_BRAND, true);
		this.intent = Object.freeze(intent);
		if (Object.getOwnPropertyDescriptor(intent, 'kind')?.value === 'param')
			issueValue(this, PARAM_EXPRESSION_IDENTITY);
	}

	/**
	 * Set an alias for this expression in SELECT, and optionally the JavaScript
	 * type a `bigint` or `numeric` output is returned as.
	 * Returns a new ExpressionRef — does not mutate.
	 *
	 * @example
	 * fn('count', star()).as('n')                   // 3n
	 * fn('count', star()).as('n', { js: 'number' }) // 3
	 */
	as<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExpressionRef<TAlias> & SameUses<this> {
		return new ExpressionRef(
			namedExpression(this.intent, alias, options),
		) as never;
	}

	/** WHERE: expr = value */
	eq<const V>(value: V): WhereExpressionIntent & ComparisonUses<this, V> {
		return {
			kind: 'expression',
			expr: this.intent,
			operator: 'eq',
			value: coerceValue(value, 'ExpressionRef.eq'),
		};
	}

	/** WHERE: expr != value */
	neq<const V>(value: V): WhereExpressionIntent & ComparisonUses<this, V> {
		return {
			kind: 'expression',
			expr: this.intent,
			operator: 'neq',
			value: coerceValue(value, 'ExpressionRef.neq'),
		};
	}

	/** WHERE: expr > value */
	gt<const V>(value: V): WhereExpressionIntent & ComparisonUses<this, V> {
		return {
			kind: 'expression',
			expr: this.intent,
			operator: 'gt',
			value: coerceValue(value, 'ExpressionRef.gt'),
		};
	}

	/** WHERE: expr >= value */
	gte<const V>(value: V): WhereExpressionIntent & ComparisonUses<this, V> {
		return {
			kind: 'expression',
			expr: this.intent,
			operator: 'gte',
			value: coerceValue(value, 'ExpressionRef.gte'),
		};
	}

	/** WHERE: expr < value */
	lt<const V>(value: V): WhereExpressionIntent & ComparisonUses<this, V> {
		return {
			kind: 'expression',
			expr: this.intent,
			operator: 'lt',
			value: coerceValue(value, 'ExpressionRef.lt'),
		};
	}

	/** WHERE: expr <= value */
	lte<const V>(value: V): WhereExpressionIntent & ComparisonUses<this, V> {
		return {
			kind: 'expression',
			expr: this.intent,
			operator: 'lte',
			value: coerceValue(value, 'ExpressionRef.lte'),
		};
	}

	/**
	 * Add a FILTER (WHERE ...) clause to this function expression.
	 * Valid on `fn()` expressions (customFn kind), including DISTINCT calls
	 * produced by `fn(aggName, distinct(field))` (still customFn kind).
	 * Returns a new ExpressionRef — does not mutate.
	 *
	 * The clause is written wherever the expression is used: in `.columns()`,
	 * `.orderBy()`, `.having()` and inside `cast()`.
	 *
	 * @example fn('array_agg', ref('name')).filter(eq('active', true))
	 *          → array_agg("name") FILTER (WHERE "active" = $1)   // in .columns()
	 * @example fn('count', distinct('id')).filter(eq('active', true))
	 *          → count(DISTINCT id) FILTER (WHERE "active" = $1)  // in .columns()
	 * @throws Error if called on any other expression kind
	 */
	filter<const W extends WhereIntent>(
		condition: W,
	): (this extends AliasedExprColumn<infer TAlias, infer TValue>
		? AliasedExpressionRef<TAlias, TValue>
		: ExpressionRef) &
		Uses<
			NoInfer<BareOf<this> | BareOf<W>>,
			NoInfer<QualifiedOf<this> | QualifiedOf<W>>,
			NoInfer<OuterOf<this> | OuterOf<W>>,
			NoInfer<BodyOf<this> | BodyOf<W>>
		> {
		if (this.intent.kind !== 'customFn') {
			throw new Error(
				`filter() can only be used on function expressions created with fn(). Got kind: '${this.intent.kind}'`,
			);
		}
		return new ExpressionRef({
			...this.intent,
			filter: condition,
		} as CustomFnExpressionIntent) as never;
	}
}

/** An `ExpressionRef` with a name, which `columns()` adds to the row type. */
export type AliasedExpressionRef<
	TAlias extends string,
	TValue = unknown,
> = ExpressionRef & AliasedExprColumn<TAlias, TValue>;

/** Marker used to identify an invalid predicate from a different core copy. */
export const PREDICATE_REF_DISCRIMINATOR = 'dbsp.predicate.v1' as const;

/**
 * A predicate that is also a scalar expression.
 *
 * Its one canonical representation is the expression intent inherited from
 * `ExpressionRef`; the WHERE form is derived when a builder consumes it.
 * @internal
 */
class ExpressionPredicate extends ExpressionRef {
	declare readonly [VALUE_ONLY]?: false;
	declare readonly [PREDICATE_BRAND]: typeof PREDICATE_REF_DISCRIMINATOR;
	declare readonly intent: StandaloneWhereExpressionIntent;

	constructor(intent: StandaloneWhereExpressionIntent) {
		super(Object.freeze(intent));
		brandIssuedValue(this, PREDICATE_BRAND, PREDICATE_REF_DISCRIMINATOR);
		Object.freeze(this);
	}

	override as<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): PredicateExpressionRef & AliasedExprColumn<TAlias> & SameUses<this> {
		return new ExpressionPredicate(
			namedExpression(this.intent, alias, options),
		) as never;
	}
}

/** A scalar predicate created by `op()`, `boolFn()`, or `unsafeAsPredicate()`. */
export interface PredicateExpressionRef extends ExpressionPredicate {}

/**
 * A composed predicate has no scalar-expression representation in this API.
 * Its canonical representation is the complete WHERE intent.
 * @internal
 */
class ComposedPredicate {
	declare readonly [PREDICATE_BRAND]: typeof PREDICATE_REF_DISCRIMINATOR;

	constructor(readonly intent: WhereIntent) {
		brandIssuedValue(this, PREDICATE_BRAND, PREDICATE_REF_DISCRIMINATOR);
		if (intent.kind === 'and' || intent.kind === 'or') {
			Object.freeze(intent.conditions);
		}
		Object.freeze(intent);
		Object.freeze(this);
	}
}

/** A composed predicate that is accepted only in `.where()`. */
export interface WhereOnlyPredicate extends ComposedPredicate {}

/**
 * A value accepted by `.where()` as a predicate.
 *
 * The constructors are intentionally module-private. Use `op()`, predicate
 * helpers, or `unsafeAsPredicate()` instead.
 */
export type PredicateRef = PredicateExpressionRef | WhereOnlyPredicate;

/**
 * Recognize only predicate instances constructed by this installed core copy.
 *
 * A predicate from another installed copy is unsupported: reconstruct it with
 * this module's predicate factories before passing it to a builder.
 */
export function isPredicateRef(value: unknown): value is PredicateRef {
	return (
		value instanceof ExpressionPredicate || value instanceof ComposedPredicate
	);
}

/** @internal Detect a rejected foreign predicate before object-filter conversion. */
export function hasPredicateRefDiscriminator(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as { [PREDICATE_BRAND]?: unknown })[PREDICATE_BRAND] ===
			PREDICATE_REF_DISCRIMINATOR
	);
}

function isExpressionPredicateRef(
	predicate: PredicateRef,
): predicate is PredicateExpressionRef {
	return EXPRESSION_BRAND in predicate && predicate[EXPRESSION_BRAND] === true;
}

/** Derive the WHERE representation from a predicate's single canonical intent. */
export function predicateWhereIntent(predicate: PredicateRef): WhereIntent {
	return isExpressionPredicateRef(predicate)
		? { kind: 'expression', expr: predicate.intent, qualifierScope: 'visible' }
		: predicate.intent;
}

// ============================================================================
// Factory functions
// ============================================================================

/**
 * Column reference — refers to a named column (or table.column).
 *
 * @example ref('embedding') → "embedding"
 * @example ref('t.score') → "t"."score"
 */
export function ref<const C extends string>(
	column: C,
): ExpressionRef & Uses<NoInfer<Bare<C>>, NoInfer<Qualified<C>>> {
	return new ExpressionRef({
		kind: 'ref',
		column,
	} satisfies RefExpressionIntent);
}

/**
 * Parameterized value — automatically bound as $N.
 * Use for user-supplied values, vectors, dynamic data.
 *
 * @example param([0.1, 0.2]) → $1  (with value bound to $1)
 */
export function param(value: unknown): ExpressionRef {
	return new ExpressionRef({
		kind: 'param',
		value,
	} satisfies ParamExpressionIntent);
}

/**
 * Type cast — compiles to expr::typeName or CAST(expr AS typeName).
 * `expr` follows the reference-leaf rule: a string is a column.
 *
 * @example cast(param([0.1, 0.2]), 'vector') → $1::vector
 * @example cast('title', 'text') → CAST(title AS text)
 * @throws Error if typeName fails validation (injection guard)
 */
export function cast<const L extends ReferenceLeaf>(
	expr: L,
	typeName: string,
): ExpressionRef & LeafUses<L> {
	if (!TYPE_NAME_PATTERN.test(typeName)) {
		throw new Error(`Invalid type name: ${typeName}`);
	}
	return new ExpressionRef({
		kind: 'cast',
		expr: coerceReference(expr, 'cast'),
		typeName,
	} satisfies CastExpressionIntent);
}

/**
 * Custom binary operator — left OP right.
 * Leaves follow the reference rule: string → column, finite number/boolean → inlined constant,
 * non-finite number/array/Date → bound parameter, expression object → used as is.
 *
 * @example op('<=>', ref('embedding'), cast(param([0.1]), 'vector'))
 * @example op('<=>', 'embedding', [0.1, 0.2])  // column <=> $1
 * @throws Error if operator fails validation (injection guard)
 */
/** Logical AND / OR — both operands must be predicates. */
export function op<L extends PredicateRef, R extends PredicateRef>(
	operator: 'AND' | 'OR',
	left: L,
	right: R,
): WhereOnlyPredicate & SameUses<L | R>;

/** Logical NOT — its sole operand must be a predicate. */
export function op<L extends PredicateRef>(
	operator: 'NOT',
	operand: L,
): WhereOnlyPredicate & SameUses<L>;

/** Predicate binary operators accept expression operands. */
export function op<
	const L extends ReferenceLeaf,
	const R extends ReferenceLeaf,
>(
	operator: BinaryPredicateOperator,
	left: L,
	right: R,
): PredicateExpressionRef & LeafUses<L | R>;

/** Any non-predicate operator remains an ordinary expression. */
export function op<
	TOperator extends string,
	const L extends ReferenceLeaf,
	const R extends ReferenceLeaf,
>(
	operator: NonPredicateOperator<TOperator>,
	left: L,
	right: R,
): ExpressionRef & LeafUses<L | R>;

export function op(
	operator: string,
	...operands: unknown[]
): ExpressionRef | WhereOnlyPredicate {
	const [left, right] = operands;
	if (!operator || !OPERATOR_PATTERN.test(operator)) {
		throw new Error(`Invalid operator: ${operator}`);
	}

	if (operator === 'AND' || operator === 'OR') {
		if (operands.length !== 2) {
			throw new Error(`${operator} requires exactly two predicate operands`);
		}
		if (!isPredicateRef(left) || !isPredicateRef(right)) {
			throw new Error(`${operator} requires predicate operands`);
		}
		return new ComposedPredicate({
			kind: operator === 'AND' ? 'and' : 'or',
			conditions: [predicateWhereIntent(left), predicateWhereIntent(right)],
		});
	}

	if (operator === 'NOT') {
		if (operands.length !== 1) {
			throw new Error('NOT requires exactly one predicate operand');
		}
		if (!isPredicateRef(left)) {
			throw new Error('NOT requires a predicate operand');
		}
		return new ComposedPredicate({
			kind: 'not',
			condition: predicateWhereIntent(left),
		});
	}

	if (operands.length !== 2) {
		throw new Error(`${operator} requires exactly two expression operands`);
	}

	const intent = {
		kind: 'customOp',
		operator,
		left: coerceReference(left, 'op'),
		right: coerceReference(right, 'op'),
	} satisfies CustomOpExpressionIntent;

	if (isPredicateOperator(operator)) {
		return new ExpressionPredicate(intent);
	}
	return new ExpressionRef(intent);
}

/**
 * Assert that an arbitrary expression is boolean for use in WHERE.
 *
 * Use this only for a user-defined operator whose boolean result cannot be
 * represented by the closed PredicateOperator union.
 */
export function unsafeAsPredicate<L extends ExpressionRef>(
	expr: L,
): PredicateExpressionRef & SameUses<L> {
	if (expr instanceof ExpressionPredicate) return expr;
	if (!isStandaloneWhereExpressionIntent(expr.intent)) {
		throw new InvalidOperationError(
			'unsafeAsPredicate',
			`unsupported standalone WHERE expression kind '${expr.intent.kind}'`,
		);
	}
	return new ExpressionPredicate(expr.intent);
}

/** An operation that answers true or false, for use as a predicate. */
export function operationPredicate(
	intent: OperationExpressionIntent,
): PredicateExpressionRef {
	return new ExpressionPredicate(intent);
}

function isStandaloneWhereExpressionIntent(
	intent: ExpressionIntent,
): intent is StandaloneWhereExpressionIntent {
	switch (intent.kind) {
		case 'customOp':
		case 'customFn':
		case 'operation':
		case 'ref':
		case 'param':
		case 'cast':
		case 'literal':
		case 'unary':
		case 'namedArg':
		case 'star':
		case 'array':
		case 'subquery':
		case 'relationColumn':
		case 'case':
			return true;
		default:
			return false;
	}
}

function isPredicateOperator(operator: string): operator is PredicateOperator {
	return (
		operator === '=' ||
		operator === '!=' ||
		operator === '<>' ||
		operator === '<' ||
		operator === '<=' ||
		operator === '>' ||
		operator === '>=' ||
		operator === '@@' ||
		operator === '@@@' ||
		operator === '&&' ||
		operator === '<@' ||
		operator === '@>'
	);
}

/**
 * Custom function call — name(args...).
 * Supports schema-qualified names (e.g., 'paradedb.score', 'ST_Distance').
 * Leaves follow the reference rule: string → column, finite number/boolean → inlined constant,
 * non-finite number/array/Date → bound parameter, expression object → used as is.
 *
 * @example fn('now') → now()
 * @example fn('paradedb.score', ref('id')) → paradedb.score("id")
 * @throws Error if name fails validation (injection guard)
 */
/**
 * Custom function call — name(args...).
 * Supports schema-qualified names (e.g., 'paradedb.score', 'ST_Distance').
 * Leaves follow the reference rule: string → column, finite number/boolean → inlined constant,
 * non-finite number/array/Date → bound parameter, expression object → used as is.
 *
 * Pass `aggOrderBy('col', 'asc')` args to add ORDER BY inside aggregates:
 * `fn('array_agg', ref('name'), aggOrderBy('path'))` → array_agg("name" ORDER BY "path" ASC)
 *
 * @example fn('now') → now()
 * @example fn('paradedb.score', ref('id')) → paradedb.score("id")
 * @example fn('array_agg', ref('name'), aggOrderBy('path')) → array_agg("name" ORDER BY "path" ASC)
 * @example fn('count', distinct('id')) → count(DISTINCT id)
 * @example fn('string_agg', distinct('x'), literal(',')) → string_agg(DISTINCT x, ',')
 * @throws Error if name fails validation (injection guard)
 */
export function fn<const A extends readonly (ExprInput | DistinctField)[]>(
	name: string,
	...args: A
): ExpressionRef & LeafUses<A[number]> {
	return new ExpressionRef(customFnIntent('fn', name, args));
}

/** Refuse a name that is not one identifier or a dotted path of them. */
export function assertFunctionName(name: string): void {
	if (!name || !FUNCTION_NAME_PATTERN.test(name)) {
		throw new Error(`Invalid function name: ${name}`);
	}
}

/** Build a customFn intent; `helper` names the public helper in refusals. */
function customFnIntent(
	helper: string,
	name: string,
	args: readonly unknown[],
): CustomFnExpressionIntent {
	assertFunctionName(name);
	// A DistinctField argument (e.g. fn('count', distinct('id'))) marks the call
	// DISTINCT and is otherwise compiled like any other arg — via its underlying
	// ref (coerceReference(field)). This routes through the SAME customFn path
	// every other fn() call uses (compileExpressionIntent → funcCall(..., { distinct })),
	// so DISTINCT works in every context (columns/orderBy/having/cast/nested), not just
	// .columns(). No name whitelist: PostgreSQL validates aggregate-ness at call time.
	//
	// SQL DISTINCT is a call-level modifier rendered BEFORE the whole argument list
	// (func(DISTINCT a, b, ...)) — it is not attached to a specific argument. So
	// distinct() is only accepted as the FIRST argument: accepting it at any later
	// position (e.g. fn('string_agg', literal(','), distinct('name'))) would compile
	// to `string_agg(DISTINCT ',', name)`, misrepresenting which argument the caller
	// meant as distinct.
	const regularArgs: ExpressionIntent[] = [];
	const orderByArgs: AggOrderByArg[] = [];
	let distinct = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (isDistinctField(arg)) {
			if (i !== 0) {
				throw new Error(
					`fn('${name}', ...): distinct() is only supported as the first argument — ` +
						'SQL DISTINCT applies to the whole argument list, not a single position.',
				);
			}
			// DESIGN BOUND: COUNT(DISTINCT *) (and DISTINCT on any other star
			// aggregate) is invalid PostgreSQL — '*' has no columns to
			// deduplicate on. This is the honest typed path (fn(name,
			// distinct(field))) and gets a clear error here, same as
			// buildAggregate's equivalent check for .count/.sum/.avg(distinct(...)).
			// The generic NQL function path (compiler.ts's compileGenericNqlFunction,
			// reached via selectNqlFunction / nested 'aggregate' records) and the
			// direct custom-expression path (custom.ts's 'customFn' case) do NOT
			// have an equivalent guard — they're reached only via hand-built
			// PlanDecision/ExpressionIntent objects (bypassing the typed DX API
			// entirely, e.g. NQL parsing or hand-assembled intent JSON), and a
			// DISTINCT * there compiles to SQL PostgreSQL itself rejects with a
			// syntax error. That's an accepted, loud-failure bound — not a
			// silent-wrong-result — so it is intentionally not pre-guarded at
			// every chokepoint; this comment is the record of that decision.
			const field = arg.field;
			if (field === '*') {
				throw new Error(
					`fn('${name}', distinct('*')): DISTINCT on '*' is not valid SQL — ` +
						"'*' has no columns to deduplicate on. Provide a specific column, " +
						`or omit distinct() (e.g. fn('${name}', star())) for a plain star call.`,
				);
			}
			distinct = true;
			regularArgs.push(coerceReference(field, helper));
		} else if (isAggOrderByArg(arg)) {
			orderByArgs.push(arg);
		} else {
			regularArgs.push(coerceReference(arg, helper));
		}
	}
	const intent: CustomFnExpressionIntent = {
		kind: 'customFn',
		name,
		args: regularArgs,
		...(distinct ? { distinct: true } : {}),
		...(orderByArgs.length > 0 ? { aggOrderBy: orderByArgs } : {}),
	};
	return intent;
}

/**
 * Declare that a custom function call is boolean-valued for use in WHERE.
 *
 * This has the same trust boundary as the SQL function name and arguments the
 * caller writes: use it only when the declared function returns boolean.
 * Unlike `fn()`, which builds a scalar expression, `boolFn()` builds a
 * predicate that can be passed directly to `.where()`.
 *
 * @example boolFn('jsonb_exists', ref('data'), literal('phone'))
 * @throws Error if name fails validation (injection guard)
 */
export function boolFn<const A extends readonly (ExprInput | DistinctField)[]>(
	name: string,
	...args: A
): PredicateExpressionRef & LeafUses<A[number]> {
	return new ExpressionPredicate(customFnIntent('boolFn', name, args));
}

/**
 * Literal value — inlined directly in SQL (not bound as parameter).
 * Use to distinguish SQL string literals from column references.
 *
 * | Call | SQL |
 * |------|-----|
 * | `literal(42)` | `42` (inline integer) |
 * | `literal('text')` | `'text'` (SQL string literal) |
 * | `literal(null)` | `NULL` |
 *
 * @example literal(1) → 1  (for: 1 - (col <=> vec))
 */
export function literal(
	value: string | number | boolean | null,
): ExpressionRef {
	return new ExpressionRef({
		kind: 'literal',
		value,
	} satisfies LiteralExpressionIntent);
}

/**
 * Unary operator — OP expr (prefix form).
 *
 * @example unary('NOT', ref('active')) → NOT "active"
 * @example unary('-', ref('score')) → -"score"
 * @throws Error if operator fails validation (injection guard)
 */
export function unary<const L extends ReferenceLeaf>(
	operator: string,
	expr: L,
): ExpressionRef & LeafUses<L> {
	if (!operator || !OPERATOR_PATTERN.test(operator)) {
		throw new Error(`Invalid operator: ${operator}`);
	}
	return new ExpressionRef({
		kind: 'unary',
		operator,
		operand: coerceReference(expr, 'unary'),
	} satisfies UnaryExpressionIntent);
}

/**
 * Named argument for function calls: name => value.
 * Use inside fn() args to produce PostgreSQL named-argument syntax.
 *
 * @example namedArg('field', literal('name_searchable'))
 *          → field => 'name_searchable'
 * @example namedArg('query_string', param('hello'))
 *          → query_string => $1
 */
export function namedArg<const L extends ReferenceLeaf>(
	name: string,
	value: L,
): ExpressionRef & LeafUses<L>;
export function namedArg(name: string, value: ReferenceLeaf): ExpressionRef {
	if (!name || !FUNCTION_NAME_PATTERN.test(name)) {
		throw new Error(`namedArg: invalid argument name: ${name}`);
	}
	return new ExpressionRef({
		kind: 'namedArg',
		name,
		value: coerceReference(value, 'namedArg'),
	} satisfies NamedArgExpressionIntent);
}

/** SQL wildcard (*) — use in fn('count', star()) for COUNT(*) */
export function star(): ExpressionRef {
	return new ExpressionRef({ kind: 'star' } satisfies StarExpressionIntent);
}

/**
 * PostgreSQL ARRAY constructor: ARRAY[item1, item2, ...]
 *
 * @example array(literal(1), literal(2), literal(3)) → ARRAY[1, 2, 3]
 * @example array(ref('name'), ref('kind')) → ARRAY["name", "kind"]
 */
export function array<const L extends readonly ReferenceLeaf[]>(
	...items: L
): ExpressionRef & LeafUses<L[number]> {
	return new ExpressionRef({
		kind: 'array',
		elements: items.map((item) => coerceReference(item, 'array')),
	} satisfies ArrayExpressionIntent);
}

// ============================================================================
// Aggregate ORDER BY helpers (FR-9)
// ============================================================================

/**
 * Type guard for DistinctField — distinguishes the `distinct('col')` marker
 * from regular ExprInput values inside fn() argument lists. Delegates the
 * core recognition to filters.ts's isDistinctField (the single canonical
 * check, shared with .count()/.sum()/.avg()) and additionally excludes
 * arrays/ExpressionRef, which are other possible ExprInput shapes here.
 */
function isDistinctField(input: unknown): input is DistinctField {
	return (
		!Array.isArray(input) &&
		!(input instanceof ExpressionRef) &&
		isDistinctFieldValue(input)
	);
}

/**
 * Type guard for AggOrderByArg — distinguishes aggregate ORDER BY markers
 * from regular ExprInput values inside fn() argument lists.
 */
function isAggOrderByArg(input: unknown): input is AggOrderByArg {
	return (
		typeof input === 'object' &&
		input !== null &&
		!Array.isArray(input) &&
		!(input instanceof ExpressionRef) &&
		'__aggOrderBy' in input &&
		(input as AggOrderByArg).__aggOrderBy === true
	);
}

/**
 * Creates an ORDER BY marker for use as an argument to `fn()`.
 * When passed to `fn()`, the compiler places it in the aggregate's
 * ORDER BY clause instead of in the regular argument list.
 *
 * @example fn('array_agg', ref('name'), aggOrderBy('path')) → array_agg("name" ORDER BY "path" ASC)
 * @example fn('array_agg', ref('name'), aggOrderBy('path', 'desc')) → array_agg("name" ORDER BY "path" DESC)
 */
export function aggOrderBy<const F extends string>(
	field: F,
	direction: 'asc' | 'desc' = 'asc',
): AggOrderByArg & Uses<NoInfer<Bare<F>>, NoInfer<Qualified<F>>> {
	return { __aggOrderBy: true, field, direction };
}

/**
 * Shorthand for `fn('array_agg', col, ...orderByArgs)`.
 *
 * @example arrayAgg(ref('name')) → array_agg("name")
 * @example arrayAgg(ref('name'), aggOrderBy('path')) → array_agg("name" ORDER BY "path" ASC)
 * @example arrayAgg('name', aggOrderBy('path', 'desc')) → array_agg("name" ORDER BY "path" DESC)
 * @example arrayAgg(distinct('name')) → array_agg(DISTINCT name)
 */
export function arrayAgg<
	const E extends ReferenceLeaf | DistinctField,
	const R extends readonly AggOrderByArg[],
>(col: E, ...rest: R): ExpressionRef & LeafUses<E | R[number]> {
	return new ExpressionRef(
		customFnIntent('arrayAgg', 'array_agg', [col, ...rest]),
	);
}

/**
 * Shorthand for `fn('string_agg', col, separator, ...orderByArgs)`.
 *
 * @example stringAgg(ref('name'), literal(',')) → string_agg("name", ',')
 * @example stringAgg(ref('name'), literal(','), aggOrderBy('name')) → string_agg("name", ',' ORDER BY "name" ASC)
 * @example stringAgg(distinct('name'), literal(',')) → string_agg(DISTINCT name, ',')
 */
export function stringAgg<
	const E extends ExpressionRef | string | DistinctField,
	const R extends readonly AggOrderByArg[],
>(
	col: E,
	separator: ExpressionRef,
	...rest: R
): ExpressionRef & LeafUses<E | R[number]> {
	const colExpr: ExpressionRef | DistinctField =
		typeof col === 'string' ? ref(col) : col;
	return fn('string_agg', colExpr, separator, ...rest) as ExpressionRef;
}
