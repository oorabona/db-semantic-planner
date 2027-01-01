import {
	EXPRESSION_BRAND,
	type ExpressionIntent,
	isParamIntent,
	type ModelIR,
	NotYetSupportedError,
	type QueryIntent,
	RangeAllocator,
	REF_BRAND,
	type ResolvedAggregateOperand,
	type ResolvedCast,
	type ResolvedColumnOperand,
	type ResolvedCondition,
	type ResolvedExpression,
	type ResolvedLeftOperand,
	type ResolvedOrder,
	type ResolvedParameter,
	type ResolvedProjection,
	type ResolvedRange,
	type ResolvedRelationPredicate,
	type ResolvedRhs,
	type ResolvedSubqueryBody,
	type SelectExecution,
	type WhereFieldRow,
	type WhereIntent,
} from '@dbsp/types';
import {
	assertNoUnsupportedSubqueryModifiers,
	FIELD_REF_INTENT_IDENTITY,
	findDeclaredRelation,
	getTrustedNqlRelationFilterFields,
	isFieldRef,
	isSubqueryRef,
	issuedValueMark,
	listRelationNames,
	NQL_EXPRESSION_IDENTITY,
	namedRow,
	OUTER_REF_BRAND,
	PARAM_EXPRESSION_IDENTITY,
	PARAM_INTENT_IDENTITY,
	resolveDeclaredRelationPath,
	unknownColumnMessage,
} from '@dbsp/types/internal';
import {
	getDefaultFilter,
	isInjectedDefaultFilter,
} from './default-filter-map.js';
import {
	assertCompatibleValue,
	coerceListElement,
	paramWrapperValue,
	refuseTypedFunctionArguments,
	refuseTypedFunctionObjects,
	refuseTypedFunctionOriginRef,
} from './dx/coerce.js';
import {
	ErrorCode,
	InvalidOperationError,
	RelationNotFoundError,
	unknownRelationError,
} from './dx/errors.js';
import {
	assertNoBodyReadType,
	assertNoOperandReadType,
} from './dx/expression-read-options.js';
import { validateLimit } from './dx/limit-validation.js';
import { isPlainDocument } from './dx/mutation-capture.js';
import {
	CALLBACK_SCOPE,
	QUANTIFIER_SCOPE,
	REWRITTEN_SUBQUERY,
} from './dx/symbols.js';
import { containsOriginRefs } from './path-ref-scan.js';
import { planNestedSelect } from './planner.js';
import {
	ambiguousQualifierMessage,
	invisibleQualifierMessage,
	PATH_IN_CASE_TEST,
	quotedNames,
} from './range-refusals.js';
import { recursionForm, testsNothing } from './recursive-predicates.js';
import {
	followedByJoins,
	joinedPathRange,
	type RelationRange,
	RelationRanges,
} from './relation-ranges.js';
import {
	getRelationalReadPolicy,
	registerDeclaringModel,
	retainRelationalReadPolicy,
} from './relational-read-plans.js';
import { assertScalarBodyConstructs } from './scalar-body.js';

import { escapeDiagnosticText } from './transition/diagnostic-text.js';

/** An aggregate HAVING may name by its SELECT alias. */
export interface HavingAggregate {
	readonly function: string;
	/** Absent or `'*'` for `count(*)`. */
	readonly field?: string;
	readonly distinct?: boolean;
	readonly filter?: WhereIntent;
}

function isExpression(value: unknown): value is { intent: ExpressionIntent } {
	return issuedValueMark(value, EXPRESSION_BRAND) === true;
}
function isRef(value: unknown): value is { target: string } {
	return issuedValueMark(value, REF_BRAND) === 'ref';
}

const MIXED_OPERAND_FIELDS = new Set([
	'value',
	'values',
	'args',
	'extraArgs',
	'left',
	'right',
	'pattern',
	'key',
]);

/** Range constructors have typed lower and upper operand slots. */
function rangeValueOperand(
	value: unknown,
): { lower?: unknown; upper?: unknown; bounds?: string } | undefined {
	if (value === null || typeof value !== 'object') return undefined;
	if (isExpression(value) || paramWrapperValue(value) !== undefined)
		return undefined;
	return 'lower' in value || 'upper' in value
		? (value as { lower?: unknown; upper?: unknown; bounds?: string })
		: undefined;
}

/** Preserve correlation refusals without looking inside bound application data. */
function containsOuterReference(value: unknown, mixed = false): boolean {
	if (!value || typeof value !== 'object') return false;
	if (issuedValueMark(value, OUTER_REF_BRAND) === true) return true;
	if (
		issuedValueMark(value, PARAM_EXPRESSION_IDENTITY) === true ||
		issuedValueMark(value, PARAM_INTENT_IDENTITY) === true
	)
		return false;
	if (isExpression(value)) return containsOuterReference(value.intent);
	if (
		mixed &&
		issuedValueMark(value, NQL_EXPRESSION_IDENTITY) !== true &&
		issuedValueMark(value, FIELD_REF_INTENT_IDENTITY) !== true
	)
		return false;
	if (isParamIntent(value)) return false;
	if (isSubqueryRef(value) && value.outer === true) return true;
	if ('kind' in value && value.kind === 'range' && 'value' in value) {
		const bounds = rangeValueOperand(value.value);
		if (bounds !== undefined)
			return (
				containsOuterReference(bounds.lower, true) ||
				containsOuterReference(bounds.upper, true)
			);
	}
	return Object.entries(value).some(([key, child]) => {
		const operand = MIXED_OPERAND_FIELDS.has(key);
		return Array.isArray(child) &&
			(!operand || key === 'values' || key === 'args' || key === 'extraArgs')
			? child.some((item) => containsOuterReference(item, operand))
			: containsOuterReference(child, operand);
	});
}

/** Check the projection after the existing modifier and placement checks. */
function assertPredicateProjection(
	select: QueryIntent['select'],
	use: 'exists' | 'in' | 'scalar',
): void {
	if (use === 'exists') {
		if (select !== undefined)
			throw new Error(
				'An EXISTS or NOT EXISTS body cannot have an explicit projection. Remove the projection to test source rows with the same filters. To test rows produced by the projection, put it in a separate source and use a projection-free body to read it. Verify the matched rows before writing.',
			);
		return;
	}

	const label = use === 'in' ? 'IN' : 'scalar';
	const oneColumn =
		use === 'in'
			? 'IN subquery must project exactly one named column'
			: 'scalar subquery must project exactly one column — select one field or one aggregate';
	const invalid = (reason: string) =>
		new Error(
			`${label} subquery with ${reason} (${oneColumn}) is not supported.`,
		);
	if (select?.type === 'fields') {
		if (!Array.isArray(select.fields)) throw invalid('non-array fields list');
		const field = select.fields[0];
		if (typeof field !== 'string' || field.length === 0)
			throw invalid('an empty or invalid field name');
		if (field === '*' || field.endsWith('.*')) throw invalid("a '*' field");
		return;
	}
	if (use === 'scalar' && select?.type === 'aggregate') {
		const aggregate = Array.isArray(select.aggregates)
			? select.aggregates[0]
			: undefined;
		if (
			!aggregate ||
			typeof aggregate.function !== 'string' ||
			(select.fields !== undefined && !Array.isArray(select.fields))
		)
			throw invalid('an invalid aggregate projection');
		const field = aggregate.field;
		if (field !== undefined && typeof field !== 'string')
			throw invalid('an invalid aggregate operand');
		if (field?.endsWith('.*'))
			throw invalid('a qualified star aggregate operand');
		if (
			(field === undefined || field === '*') &&
			aggregate.function.toLowerCase() !== 'count'
		)
			throw invalid('a star aggregate operand for a function other than COUNT');
		return;
	}
	throw invalid('an unrecognized projection kind');
}

/** One traversal, with one shared allocator and no reconstruction of ancestor name sets. */
export function resolveSelectWhere(
	where: WhereIntent | undefined,
	root: ResolvedRange,
	visible: readonly ResolvedRange[],
	allocator: RangeAllocator,
	model: ModelIR | undefined,
	initialAliasCount = 0,
	additionalOuterRanges: readonly ResolvedRange[] = [],
	classifySource?: (name: string) => ResolvedRange['source'],
	localWriteRoot?: ResolvedRange['id'],
): ResolvedCondition | undefined {
	return resolveConditionContext(
		where,
		root,
		visible,
		[],
		allocator,
		model,
		initialAliasCount,
		additionalOuterRanges,
		classifySource !== undefined || localWriteRoot !== undefined
			? {
					...(classifySource !== undefined && { classifySource }),
					...(localWriteRoot !== undefined && { localWriteRoot }),
				}
			: undefined,
	);
}

/** Resolve a scalar key against the rows visible to the root WHERE. */
export function resolveReadWhereColumn(
	{ rootRange, joins }: SelectExecution,
	model: ModelIR,
	key: { readonly table: string | null; readonly column: string },
): ResolvedColumnOperand | undefined {
	const visible = [rootRange, ...joins.map(({ range }) => range)];
	if (key.table !== null) {
		const sameTable = visible.filter(
			(range) => range.source === 'declared' && range.table === key.table,
		);
		const range = sameTable.includes(rootRange)
			? rootRange
			: (sameTable.find(({ alias }) => alias === key.table) ??
				(sameTable.length === 1 ? sameTable[0] : undefined));
		return range && { kind: 'column', range, column: key.column };
	}

	// A NULL predicate resolves the key exactly as a field written in WHERE.
	const resolved = resolveSelectWhere(
		{ kind: 'null', field: key.column, operator: 'isNotNull' },
		rootRange,
		visible,
		new RangeAllocator(),
		model,
		joins.length,
	);
	const predicate =
		resolved?.kind === 'relation' ? resolved.predicate : resolved;
	if (predicate?.kind !== 'null' || predicate.left.kind !== 'column') return;
	if (resolved?.kind !== 'relation') return predicate.left;
	const range = joinedPathRange(
		followedByJoins(joins),
		resolved.source,
		resolved.path.logicalSegments,
		'WHERE qualifier',
	);
	return range && { ...predicate.left, range };
}

/** A range whose row cannot be read, and how a read of it is refused. */
export interface UnreadableRange {
	readonly id: ResolvedRange['id'];
	readonly refuse: (
		reference: { readonly column: string } | { readonly relation: string },
	) => never;
}

/**
 * Resolve one mutation value (ADR 0011 delivery 4) against the mutation's
 * target table, bound as `root`: the expression a SET, `doUpdate` or
 * `values()` cell compiles to. It resolves as the right operand of the same
 * mutation's WHERE does: no inherited default filter, a body's own policy
 * kept. `unreadableRoot` refuses every column or relation read from the
 * target row (a VALUES row has none).
 */
export function resolveValueExpression(
	input: ExpressionIntent,
	root: ResolvedRange,
	allocator: RangeAllocator,
	model: ModelIR | undefined,
	options: {
		readonly label: string;
		readonly classifySource?:
			| ((name: string) => ResolvedRange['source'])
			| undefined;
		readonly unreadableRoot?:
			| ((
					reference:
						| { readonly column: string }
						| { readonly relation: string },
			  ) => never)
			| undefined;
	},
): ResolvedExpression {
	const where = { kind: 'expression', expr: input } as WhereIntent;
	const resolved = resolveConditionContext(
		where,
		root,
		[root],
		[],
		allocator,
		model,
		0,
		[],
		{
			label: options.label,
			...(options.classifySource && { classifySource: options.classifySource }),
			...(options.unreadableRoot && {
				unreadableRange: { id: root.id, refuse: options.unreadableRoot },
			}),
		},
	);
	if (resolved?.kind !== 'expression')
		throw new Error(
			'Internal error: a mutation value resolved to no expression.',
		);
	return resolved.expression;
}

/**
 * Resolve the expression of a FROM-less SELECT (`orm.selectExpression()`).
 * It has no row: the root is a range that names no table, and every column
 * or relation read from it, at any depth outside a subquery body, is refused,
 * as is a `*` that is not directly a call argument. Subquery bodies read the
 * default filters in force, as in any read; a body's own policy wins.
 */
export function resolveFromlessExpression(
	input: ExpressionIntent,
	model: ModelIR,
	options: {
		readonly defaultFilters?: Readonly<Record<string, WhereIntent>> | undefined;
	} = {},
): ResolvedExpression {
	const allocator = new RangeAllocator();
	const root = allocator.bind('', '');
	// The expression is the statement's only output: the adapter applies its `js`.
	const { js: _outputReadType, ...expr } = input as ExpressionIntent & {
		readonly js?: unknown;
	};
	const where = { kind: 'expression', expr } as WhereIntent;
	const resolved = resolveConditionContext(
		where,
		root,
		[root],
		[],
		allocator,
		model,
		0,
		[],
		{
			label: 'selectExpression',
			...(options.defaultFilters && { defaultFilters: options.defaultFilters }),
			unreadableRange: { id: root.id, refuse: refuseFromlessRead },
		},
	);
	if (resolved?.kind !== 'expression')
		throw new Error(
			'Internal error: a FROM-less expression resolved to no expression.',
		);
	assertNoFromlessStar(resolved.expression, false);
	return resolved.expression;
}

function refuseFromlessRead(
	reference: { readonly column: string } | { readonly relation: string },
): never {
	const read =
		'column' in reference
			? `column '${escapeDiagnosticText(reference.column)}'`
			: `relation '${escapeDiagnosticText(reference.relation)}'`;
	throw new Error(
		`selectExpression() cannot read ${read}; a FROM-less SELECT has no row. Use a value, param(), literal() or an uncorrelated subquery.`,
	);
}

/**
 * A `*` outside the subquery bodies expands the row a FROM-less SELECT does
 * not have, unless it is directly a call argument (`count(*)`); which
 * functions take `*` is left to the database.
 */
function assertNoFromlessStar(
	expr: ResolvedExpression,
	callArgument: boolean,
): void {
	switch (expr.kind) {
		case 'star':
			if (!callArgument) refuseFromlessRead({ column: '*' });
			return;
		case 'call':
			for (const arg of expr.args) assertNoFromlessStar(arg, true);
			if (expr.filter) assertNoFromlessStarInCondition(expr.filter);
			for (const order of expr.orderBy ?? [])
				assertNoFromlessStar(order.expression, false);
			return;
		case 'operator':
			for (const operand of expr.operands) assertNoFromlessStar(operand, false);
			return;
		case 'cast':
			assertNoFromlessStar(expr.expression, false);
			return;
		case 'case':
			for (const branch of expr.branches) {
				assertNoFromlessStarInCondition(branch.condition);
				assertNoFromlessStar(branch.result, false);
			}
			if (expr.fallback) assertNoFromlessStar(expr.fallback, false);
			return;
		case 'array':
			for (const element of expr.elements) assertNoFromlessStar(element, false);
			return;
		case 'namedArg':
			assertNoFromlessStar(expr.value, false);
			return;
		default:
			// subquery bodies, literals, parameters and references read no row here
			return;
	}
}

function assertNoFromlessStarInRhs(rhs: ResolvedRhs): void {
	if (
		rhs.kind === 'parameter' ||
		rhs.kind === 'column' ||
		rhs.kind === 'outerRef'
	)
		return;
	// The remaining members of ResolvedRhs are expressions.
	assertNoFromlessStar(rhs as ResolvedExpression, false);
}

function assertNoFromlessStarInCondition(condition: ResolvedCondition): void {
	switch (condition.kind) {
		case 'and':
		case 'or':
			for (const nested of condition.conditions)
				assertNoFromlessStarInCondition(nested);
			return;
		case 'not':
			assertNoFromlessStarInCondition(condition.condition);
			return;
		case 'expression':
			assertNoFromlessStar(condition.expression, false);
			if (condition.comparison)
				assertNoFromlessStarInRhs(condition.comparison.right);
			return;
		case 'comparison':
			assertNoFromlessStarInRhs(condition.right);
			return;
		case 'range':
			if (condition.value.kind === 'rangeConstructor') {
				assertNoFromlessStarInRhs(condition.value.lower);
				assertNoFromlessStarInRhs(condition.value.upper);
			}
			return;
		default:
			// subquery bodies and parameter-only leaves hold no FROM-less operand
			return;
	}
}

/** A non-enumerable symbol-keyed mark of an intent node (scope tokens, the IN rewrite). */
/** A relation predicate as the caller wrote it: `some('posts')`. */
function writtenPredicate(
	node: WhereIntent,
	segments: readonly string[],
): string {
	const form = node.kind === 'relationFilter' ? node.mode : node.kind;
	return `${form}('${segments.join('.')}')`;
}

/**
 * The range a key of a predicate's `include` starts from: the predicate's own
 * table, or an include written before it. One of them declares the name;
 * several are refused, and so is none.
 */
function predicateIncludeSource(
	model: ModelIR | undefined,
	name: string,
	target: ResolvedRange,
	earlier: readonly (readonly [key: string, range: ResolvedRange])[],
): ResolvedRange {
	if (!model || earlier.length === 0) return target;
	// An include can bear the name of the predicate's own table.
	const homonym = earlier.some(([key]) => key === target.table);
	const quote = (value: string) => `'${escapeDiagnosticText(value)}'`;
	const label = (key: string, range: ResolvedRange) =>
		homonym && key === target.table
			? `${range === target ? 'table' : 'include'} ${quote(key)}`
			: quote(key);
	const ranges = [[target.table, target] as const, ...earlier];
	const sources = ranges.filter(([, range]) =>
		findDeclaredRelation(model, range.table, name),
	);
	const [source] = sources;
	if (source && sources.length === 1) return source[1];
	if (source)
		throw new InvalidOperationError(
			'predicate include',
			`${quote(name)} is a relation of ${sources.map((source) => label(...source)).join(' and of ')}.`,
		);
	const relationsOf = (range: ResolvedRange) =>
		model
			.getRelationsFrom(range.table)
			.filter((relation) => relation.source === range.table)
			.map((relation) => relation.name);
	throw Object.assign(
		new RelationNotFoundError(
			{
				table: target.table,
				requested: name,
				available: relationsOf(target),
			},
			`include(${quote(name)}): ${quote(name)} is not a relation of ${ranges.map((range) => label(...range)).join(' or ')}. ${ranges
				.map(([key, range]) =>
					listRelationNames(
						range.table,
						relationsOf(range),
						` of ${label(key, range)}`,
					),
				)
				.join(' ')}`,
		),
		{ code: ErrorCode.RELATION_NOT_FOUND },
	);
}

function mark(node: object, key: symbol): unknown {
	return (node as { readonly [k: symbol]: unknown })[key];
}

export function isRewrittenSubqueryPredicate(
	predicate: ResolvedRelationPredicate,
): boolean {
	return mark(predicate, REWRITTEN_SUBQUERY) !== undefined;
}

/**
 * One frame of the position a condition is resolved at (#1014): a query (the
 * statement or a subquery body, with its root and its ranges), a relation
 * predicate or quantifier (with its source, declared path, hop ranges and, for
 * a quantifier, its callback's token), or a function call's arguments or
 * FILTER. The frames chain outward through nested bodies.
 *
 * @internal
 */
export interface OriginFrame {
	readonly parent: OriginFrame | undefined;
	readonly kind: 'query' | 'relation' | 'call';
	readonly root?: ResolvedRange;
	readonly ranges: readonly ResolvedRange[];
	readonly model?: ModelIR | undefined;
	readonly source?: ResolvedRange;
	readonly names?: readonly string[];
	readonly target?: ResolvedRange;
	/** A relation frame's range per declared segment (the last one is `target`). */
	readonly hops?: readonly ResolvedRange[];
	readonly token?: object;
	readonly localWriteRoot?: ResolvedRange;
}

/**
 * The left side of a condition read from another row than the one the condition
 * is written on, which its relation path reached. The right side stays there.
 */
interface MovedField {
	readonly field: string;
	/** The column each condition of a `oneRow` condition reads, where they differ. */
	readonly columns?: ReadonlyMap<WhereIntent, string>;
	readonly writtenOn: {
		readonly current: ResolvedRange;
		readonly ranges: readonly ResolvedRange[];
		readonly enclosing: readonly (readonly ResolvedRange[])[];
		readonly frame: OriginFrame;
	};
}

/** The alias of the row a quantifier tests, by the scope it opens. */
const predicateAliases = new WeakMap<readonly ResolvedRange[], string>();

/** Resolve a condition with explicit current, visible and enclosing query ranges. */
export function resolveConditionContext(
	where: WhereIntent | undefined,
	root: ResolvedRange,
	visible: readonly ResolvedRange[],
	enclosing: readonly (readonly ResolvedRange[])[],
	allocator: RangeAllocator,
	model: ModelIR | undefined,
	initialAliasCount = 0,
	additionalOuterRanges: readonly ResolvedRange[] = [],
	mode?: {
		readonly defaultFilters?: Readonly<Record<string, WhereIntent>> | undefined;
		readonly rootDefaultFilter?: ResolvedCondition | undefined;
		readonly subqueryRefusal?: string;
		readonly firstJoinByQualifier?: ReadonlyMap<string, number>;
		readonly intentIndex?: number;
		readonly include?: boolean;
		/** The ranges that relations join in this query. */
		readonly relations?: RelationRanges;
		/** In an ON, the ranges that relations have joined so far. */
		readonly joinedSoFar?: () => RelationRanges;
		/** The include that holds the condition: its key, its range, then its sources. */
		readonly includeOf?: {
			readonly publicKey: string;
			readonly line: readonly ResolvedRange[];
		};
		readonly aliasState?: { count: number };
		readonly outerQualifiers?: readonly ReadonlyMap<string, ResolvedRange>[];
		/** The ranges that relations join in each enclosing scope. */
		readonly outerRelations?: readonly (RelationRanges | undefined)[];
		readonly label?: string;
		/** HAVING's aggregate aliases, read at HAVING's own level only. */
		readonly havingAliases?: ReadonlyMap<string, HavingAggregate>;
		/** The condition sits inside HAVING: its nested positions name themselves. */
		readonly fromHaving?: boolean;
		/** The enclosing scope count of the outermost resolution; a nested body keeps its parent's. */
		readonly entryDepth?: number;
		/** Whether a FROM name is a visible query-local source (an NQL binding or a CTE). */
		readonly classifySource?: (name: string) => ResolvedRange['source'];
		/** A write's local source can use only relations established by its projection. */
		readonly localWriteRoot?: ResolvedRange['id'];
		/** The caller already reserved every range of the root scope, names and tables. */
		readonly rootScopeReserved?: boolean;
		/**
		 * A range with no readable row (an INSERT values() cell's target): a
		 * column or relation reached from it, at any depth, is refused.
		 */
		readonly unreadableRange?: UnreadableRange;
		/** The enclosing position of a nested body (#1014). */
		readonly origin?: OriginFrame;
		/** The condition sits in a function argument or FILTER of its query (#1014). */
		readonly inCallArgument?: boolean;
		/** The query root when `root` is another range (an include's target, #1014). */
		readonly originRoot?: ResolvedRange;
	},
): ResolvedCondition | undefined {
	refuseTypedFunctionObjects(where, false);
	const label = mode?.label ?? 'WHERE';
	const labels = [label];
	let joinedRelations: RelationRanges | undefined;
	const currentLabel = (): string => labels[labels.length - 1]!;
	let filterDepth = 0;
	const within = <T>(position: 'CASE WHEN' | 'FILTER', run: () => T): T => {
		// A resolution entered from a HAVING, CASE WHEN or FILTER root names its
		// innermost CASE WHEN or FILTER; WHERE, ON and start.where keep their label.
		const relabel =
			label === 'HAVING' ||
			label === 'CASE WHEN' ||
			label === 'FILTER' ||
			mode?.fromHaving === true;
		if (position === 'FILTER') filterDepth++;
		if (relabel) labels.push(position);
		try {
			return run();
		} finally {
			if (relabel) labels.pop();
			if (position === 'FILTER') filterDepth--;
		}
	};
	const entryDepth = mode?.entryDepth ?? enclosing.length;
	const subqueryRefusal = mode?.subqueryRefusal;
	let activeFilters = mode?.defaultFilters;
	const rootScope = [...new Set([root, ...visible, ...additionalOuterRanges])];
	const enclosingScope = (ranges: readonly ResolvedRange[]) =>
		ranges === visible ? rootScope : ranges;
	const entryFrame: OriginFrame = {
		parent: mode?.origin,
		kind: 'query',
		root: mode?.originRoot ?? root,
		ranges: mode?.originRoot ? [mode.originRoot, ...rootScope] : rootScope,
		model,
		...(mode?.localWriteRoot === root.id && { localWriteRoot: root }),
	};
	let frame: OriginFrame = entryFrame;
	if (mode?.inCallArgument)
		frame = { parent: entryFrame, kind: 'call', ranges: [] };
	const modelFor = (range?: ResolvedRange): ModelIR | undefined => {
		for (
			let origin: OriginFrame | undefined = frame;
			origin;
			origin = origin.parent
		) {
			if (origin.model && (!range || origin.ranges.includes(range)))
				return origin.model;
		}
		return model;
	};
	/** The model that the adapter compiles the current query with. */
	let compiledModel = model;
	const callFrame = (): OriginFrame => ({
		parent: frame,
		kind: 'call',
		ranges: [],
	});
	/**
	 * A function argument or aggregate FILTER of a subquery body that reads a row
	 * outside that body: SQL would evaluate an aggregate there in the enclosing
	 * query, and core cannot tell an aggregate from another function by name.
	 */
	const assertAnchorInCallQuery = (
		anchor: ResolvedRange,
		written: string,
	): void => {
		let seenCall = false;
		let ownerPassed = false;
		for (let f: OriginFrame | undefined = frame; f; f = f.parent) {
			if (
				f.ranges.includes(anchor) ||
				f.root === anchor ||
				f.target === anchor ||
				f.hops?.includes(anchor) === true
			) {
				if (ownerPassed)
					throw new Error(
						`${written} resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.`,
					);
				return;
			}
			if (f.kind === 'call') seenCall = true;
			else if (f.kind === 'query' && seenCall) {
				if (f.parent === undefined) return;
				ownerPassed = true;
				seenCall = false;
			}
		}
	};
	const atTopLevel = () => {
		if (entryFrame.parent !== undefined) return false;
		for (
			let f: OriginFrame | undefined = frame;
			f && f !== entryFrame;
			f = f.parent
		)
			if (f.kind !== 'call') return false;
		return true;
	};
	const inFrame = <T>(next: OriginFrame, run: () => T): T => {
		const previous = frame;
		frame = next;
		try {
			return run();
		} finally {
			frame = previous;
		}
	};
	/**
	 * O1: the range a TableRef names here, walking the enclosing queries from the
	 * innermost: the first one with a visible range of the table gives its root
	 * when the root is of that table, else that single range (several refused).
	 */
	const tableOrigin = (table: string, written: string): ResolvedRange => {
		let candidates: ResolvedRange[] = [];
		for (let f: OriginFrame | undefined = frame; f; f = f.parent) {
			if (f.kind === 'call') continue;
			if (f.kind === 'relation') {
				candidates.push(...f.ranges.filter((r) => r.table === table));
				continue;
			}
			if (f.root?.table === table) return f.root;
			candidates.push(...f.ranges.filter((r) => r.table === table));
			const unique = [...new Set(candidates)];
			if (unique.length === 1) return unique[0]!;
			if (unique.length > 1)
				throw new Error(
					`${written} starts at table '${table}', which several ranges in scope read: ${unique
						.map((r) => `'${r.alias}'`)
						.sort()
						.join(
							', ',
						)}; use the callback parameter of a quantifier, or write the path from this query's root.`,
				);
			candidates = [];
		}
		throw new Error(
			`${written} starts at table '${table}', which no query in scope reads.${
				atTopLevel()
					? ` The query reads ${quotedNames(rootScope.map(({ alias }) => alias))}.`
					: ''
			}`,
		);
	};
	/** O2: the target of the enclosing quantifier occurrence that issued the token. */
	const tokenOrigin = (token: unknown, written: string): ResolvedRange => {
		for (let f: OriginFrame | undefined = frame; f; f = f.parent)
			if (f.token !== undefined && f.token === token) return f.target!;
		throw new Error(
			`${written} comes from a quantifier callback parameter and is used outside that callback.`,
		);
	};
	/**
	 * O3: from the origin, bind the enclosing relation predicates and quantifiers
	 * (outermost first) whose declared path continues the ref's path; a
	 * quantifier's own last segment (`keepLast`) is never bound.
	 */
	const followChain = (
		origin: ResolvedRange,
		names: readonly string[],
		keepLast: boolean,
	): { anchor: ResolvedRange; rest: readonly string[] } => {
		const chain: OriginFrame[] = [];
		for (let f: OriginFrame | undefined = frame; f; f = f.parent)
			if (f.kind === 'relation') chain.unshift(f);
		let anchor = origin;
		let rest = names;
		for (const f of chain) {
			if (f.source !== anchor) continue;
			const n = f.names!;
			const limit = Math.min(n.length, rest.length - (keepLast ? 1 : 0));
			let k = 0;
			while (k < limit && n[k] === rest[k]) k++;
			if (k === 0) continue;
			// The whole path binds the target; a shared prefix binds its last hop.
			const bound = k === n.length ? f.target : f.hops?.[k - 1];
			if (bound === undefined) continue;
			anchor = bound;
			rest = rest.slice(k);
		}
		return { anchor, rest };
	};
	if (!mode?.rootScopeReserved)
		for (const range of rootScope) {
			allocator.reserve(range.alias, range.table);
		}
	let aliasCount = initialAliasCount;
	const rawNext = new Map<string, number>();
	const expressionNext = new Map<string, number>();
	const generated = RangeAllocator.generatedAlias;
	const writtenQualifiers = new Map<
		readonly ResolvedRange[],
		ReadonlyMap<string, ResolvedRange>
	>();
	const relationsOf = new Map<
		readonly ResolvedRange[],
		RelationRanges | undefined
	>([[rootScope, mode?.relations]]);
	for (const [index, scope] of enclosing.entries()) {
		const qualifiers = mode?.outerQualifiers?.[index];
		if (qualifiers) writtenQualifiers.set(scope, qualifiers);
		relationsOf.set(scope, mode?.outerRelations?.[index]);
	}
	/**
	 * The ranges a name written in `scope` may find by relation: in the condition
	 * of an include, in a CASE test, and through outerRef().
	 */
	const relationsIn = (
		scope: readonly ResolvedRange[],
		outer: boolean,
	): RelationRanges | undefined => {
		if (outer) return relationsOf.get(scope);
		return scope === visible && (mode?.include || label === 'CASE WHEN')
			? mode?.relations
			: undefined;
	};
	if (mode?.include)
		writtenQualifiers.set(visible, new Map([[root.table, root]]));
	let includeQualifierScope: 'alias-first' | 'legacy' | 'visible' =
		mode?.include ? 'alias-first' : 'legacy';
	// ON preserves the authored root qualifier even for a self-join.
	if (mode?.subqueryRefusal && !mode.include)
		writtenQualifiers.set(visible, new Map([[root.alias, root]]));
	const activeNames = new Set(visible.map((r) => r.alias));
	let scopeIndex = 0;
	const assertQualifierVisible = (
		qualifier: string,
		ranges: readonly ResolvedRange[],
	): void => {
		if (
			(ranges === visible ||
				ranges === rootScope ||
				enclosing.includes(ranges)) &&
			mode?.firstJoinByQualifier !== undefined &&
			mode.intentIndex !== undefined &&
			(mode.firstJoinByQualifier.get(qualifier) ?? -1) > mode.intentIndex &&
			!visible.some((range) => range.alias === qualifier)
		)
			throw new Error(
				invisibleQualifierMessage(`${currentLabel()} qualifier`, qualifier),
			);
	};
	/**
	 * The range that a name declares when no alias that the caller wrote matches
	 * it. An include that has it as alias may only share the name, and one that
	 * declares it may have another alias, when a joined table has the name. In a
	 * CASE test and in outerRef() the name is the path of an include or of a join.
	 * In the condition of an include it is the key of that include; then, unless
	 * a table has the name, a relation joined from its source, then from each
	 * enclosing source.
	 */
	const joinedRange = (
		name: string,
		relations: RelationRanges,
		outer: boolean,
		isAlias: boolean,
	): ResolvedRange | undefined => {
		const include = outer ? undefined : mode?.includeOf;
		const line = include?.line;
		if (name === include?.publicKey) return line![0];
		if (line && !isAlias) return undefined;
		const subject = `${outer ? 'outerRef' : currentLabel()} qualifier`;
		const declared = line
			? relations.from(line.slice(1), name)
			: relations.onPath(name, subject);
		if (!declared)
			relations.assertOneBranch(
				subject,
				name,
				line || outer ? '' : PATH_IN_CASE_TEST,
			);
		return declared;
	};
	const matchQualifier = (
		qualifier: string,
		scope: readonly ResolvedRange[],
		outer: boolean,
	): ResolvedRange | undefined => {
		assertQualifierVisible(qualifier, scope);
		// A named range takes precedence in include comparisons. Legacy scopes
		// first keep any written binding, and marked predicates use visible ranges.
		const rule = !outer && scope === visible ? includeQualifierScope : 'legacy';
		const written = () => writtenQualifiers.get(scope)?.get(qualifier);
		const bound = rule === 'legacy' ? written() : undefined;
		if (bound) return bound;
		const matched = scope.find((r) => r.alias === qualifier);
		const relations = relationsIn(scope, outer);
		const exact =
			(relations && (!matched || relations.includedAs(matched) !== undefined)
				? joinedRange(qualifier, relations, outer, matched !== undefined)
				: undefined) ??
			matched ??
			(rule === 'alias-first' ? written() : undefined);
		if (exact) return exact;
		const candidates = scope.filter((r) => r.table === qualifier);
		if (candidates.length > 1)
			throw new Error(
				ambiguousQualifierMessage(
					`${outer ? 'outerRef' : currentLabel()} qualifier`,
					qualifier,
					candidates.map((r) => r.alias),
					outer ? ' in an enclosing query' : '',
				),
			);
		return (
			candidates[0] ?? (mode?.include ? relations?.at(qualifier) : undefined)
		);
	};
	const column = (
		name: string,
		current: ResolvedRange,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
		outer = false,
		fromTable?: string,
	): ResolvedColumnOperand => {
		const written = name;
		const dot = name.lastIndexOf('.');
		const parts =
			mode?.include && !outer && dot >= 0
				? [name.slice(0, dot), name.slice(dot + 1)]
				: name.split('.');
		// A relation path names the row it joins. The condition of an include finds it
		// below, after the names of the query.
		const joined =
			!mode?.include && !outer
				? relationsIn(ranges, false)?.split(name, `${currentLabel()} qualifier`)
				: undefined;
		let range = current;
		if (joined) {
			range = joined.range;
			parts.splice(0, parts.length, joined.column);
		} else if (outer) {
			if (!enclosing.length)
				throw new Error('outerRef() requires an enclosing query range.');
			range = enclosing[0]![0]!;
			if (parts.length > 1) {
				const qualifier = parts.shift()!;
				const subject = 'outerRef qualifier';
				let found: ResolvedRange | undefined;
				for (const [index, scope] of enclosing.entries()) {
					let path = relationsIn(scope, true)?.split(name, subject);
					found = path?.range ?? matchQualifier(qualifier, scope, true);
					// A table has no dotted column: the name is a path, joined further out.
					const isPath = (range: ResolvedRange, column: string) =>
						range.source === 'declared' && column.includes('.');
					if (found && isPath(found, path?.column ?? parts.join('.'))) {
						path =
							enclosing
								.slice(index + 1)
								.map((outer) => relationsIn(outer, true)?.split(name, subject))
								.find((next) => next && !isPath(next.range, next.column)) ??
							path;
						found = path?.range ?? found;
					}
					if (path) parts.splice(0, parts.length, path.column);
					if (found) break;
				}
				if (!found)
					throw new Error(
						`outerRef qualifier '${escapeDiagnosticText(qualifier)}' is not visible in an enclosing query.`,
					);
				range = found;
			}
		} else if (parts.length > 1) {
			const qualifier = parts.shift()!;
			const line = ranges === visible ? mode?.includeOf?.line : undefined;
			const found =
				line && fromTable !== undefined
					? mode!.relations!.typed(
							{
								written,
								relation: qualifier,
								table: fromTable,
								label: currentLabel(),
							},
							line,
						)
					: matchQualifier(qualifier, ranges, false);
			if (!found)
				throw new Error(
					invisibleQualifierMessage(`${currentLabel()} qualifier`, qualifier),
				);
			range = found;
		}
		if (mode?.unreadableRange && range.id === mode.unreadableRange.id)
			mode.unreadableRange.refuse({ column: written });
		// What a query-local source returns is known where its SQL is written.
		const rangeModel =
			mode?.include && range.source === 'declared'
				? modelFor(range)
				: undefined;
		const missing = rangeModel ? parts.join('.') : '*';
		if (rangeModel && missing !== '*') {
			const table = rangeModel.getTable(range.table);
			if (!table)
				throw new Error(
					`Declared column '${range.table}.${missing}' is absent from the physical model.`,
				);
			if (!table.columns.some((c) => c.name === missing))
				throw new Error(
					unknownColumnMessage({ kind: 'table', name: range.table }, missing),
				);
		}
		const operand: ResolvedColumnOperand = {
			kind: outer ? 'outerRef' : 'column',
			range,
			column: parts.join('.'),
		};
		// A captured relation keeps its model without changing the compiled one.
		const declaring = modelFor(range);
		if (declaring && declaring !== compiledModel)
			registerDeclaringModel(operand, declaring);
		return operand;
	};
	/** The row an NQL name reads, the scopes from it outwards, and what follows. */
	const rowOf = (
		name: string,
		at: WhereFieldRow,
		current: ResolvedRange,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
	) => {
		const scopes = [ranges, ...enclosing];
		const range = (index: number) =>
			index === 0 ? current : scopes[index]![0]!;
		const { row, names, byTable } = namedRow(
			name,
			at,
			scopes.map((scope, index) => ({
				table: range(index).table,
				alias: predicateAliases.get(scope),
			})),
			(table, relation) => {
				const model = modelFor(current);
				return (
					model !== undefined &&
					findDeclaredRelation(model, table, relation) !== undefined
				);
			},
		);
		return {
			row,
			names,
			byTable,
			range: range(row),
			scopes: scopes.slice(row),
		};
	};
	const pathFor = (
		source: ResolvedRange,
		segments: readonly string[],
		kind: string,
		written = `${kind}('${segments.join('.')}')`,
		model = modelFor(source),
	) => {
		const subqueryHelper =
			kind === 'notExists' ? 'notExistsSubquery' : 'existsSubquery';
		if (segments.length > 10)
			throw new Error(
				`Dotted relation path exceeds the maximum depth of 10 hops: "${segments.join('.')}…".`,
			);
		if (!model)
			throw new Error(
				`${kind}('${segments.join('.')}'): cannot resolve relation '${segments.join('.')}' — no model configured. Use ${subqueryHelper}(orm.select(...)) with a projection-free body for an uncorrelated or undeclared subquery.`,
			);
		let table = source.table;
		const names: string[] = [];
		for (const segment of segments) {
			const rel = findDeclaredRelation(model, table, segment);
			if (!rel)
				throw unknownRelationError(
					model,
					table,
					segment,
					written,
					written.startsWith('exists(')
						? 'Use existsSubquery(orm.select(...)) with a projection-free body for an EXISTS over an undeclared or uncorrelated subquery.'
						: written.startsWith('notExists(')
							? 'Use notExistsSubquery(orm.select(...)) with a projection-free body for a NOT EXISTS over an undeclared or uncorrelated subquery.'
							: undefined,
				);
			if (rel.type === 'belongsToMany')
				throw new NotYetSupportedError(
					`many-to-many traversal ${kind}('${segments.join('.')}')`,
					`${currentLabel()} condition`,
					787,
				);
			names.push(rel.name);
			table = rel.target;
		}
		const path = resolveDeclaredRelationPath(model, source.table, names);
		if (!path.ok)
			throw new Error(`Unresolved condition relation '${segments.join('.')}'`);
		for (
			let origin: OriginFrame | undefined = frame;
			origin;
			origin = origin.parent
		)
			if (origin.localWriteRoot === source)
				throw new Error(
					`${kind}('${segments.join('.')}'): local write source '${source.table}' does not provide this relation.`,
				);
		return path;
	};
	/**
	 * An expression-subquery body. With a model it is planned by the root
	 * planner inside this query, whether its FROM names a model table or a
	 * visible query-local source: one allocator, the enclosing ranges in scope.
	 * Without a model it keeps the reduced body.
	 */
	const expressionSubquery = (
		query: QueryIntent,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
	): ResolvedExpression => {
		if (mode?.include)
			throw new NotYetSupportedError(
				'a scalar subquery expression',
				'include where',
				1094,
			);
		if (subqueryRefusal)
			throw new Error(
				"compileExpressionIntent: 'subquery' expression kind requires ctx.compileSubquery to be set. Use asExpr() in .columns(), .orderBy(), HAVING, CASE values or conditions, and FILTER conditions with a query compilation context.",
			);
		assertNoBodyReadType(query);
		const issued = getRelationalReadPolicy(query);
		const bodyModel = issued?.model ?? modelFor();
		if (!bodyModel) {
			return {
				kind: 'subquery',
				body: body(query, 'scalar', ranges, enclosing, true),
			};
		}
		assertScalarBodyConstructs(query);
		// A body's own policy wins, an explicit disable included; otherwise it
		// reads the filters in force here (none in a mutation WHERE).
		// Every enclosing range was reserved when it entered the query, so the
		// body's alias avoids them all; the nested plan reserves the body's alias.
		const scopes = [enclosingScope(ranges), ...enclosing];
		// The body binds its outerRefs by the rules of this resolver: a name
		// written for a range (an include key) travels with its scope.
		const qualifiers = scopes.map(
			(scope) => writtenQualifiers.get(scope) ?? new Map(),
		);
		const relations = scopes.map((scope) => relationsOf.get(scope));
		for (const range of scopes.flat()) {
			const declaring = modelFor(range);
			if (declaring && declaring !== bodyModel)
				registerDeclaringModel(range, declaring);
		}
		const select = planNestedSelect(
			query,
			bodyModel,
			issued ? issued.filters : activeFilters,
			{
				classifySource: mode?.classifySource,
				nested: {
					allocator,
					enclosing: scopes,
					qualifiers,
					relations,
					entryDepth,
					origin: frame,
					...(mode?.unreadableRange && {
						unreadableRange: mode.unreadableRange,
					}),
				},
			},
		);
		return {
			kind: 'subquery',
			select,
		};
	};
	function body<U extends 'exists' | 'in' | 'scalar'>(
		query: QueryIntent,
		use: U,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
		isExpressionBody = false,
	): Extract<ResolvedSubqueryBody, { use: U }> {
		assertNoBodyReadType(query);
		if (!isExpressionBody)
			assertNoUnsupportedSubqueryModifiers(
				query,
				use === 'exists'
					? 'existsSubquery'
					: use === 'in'
						? 'IN'
						: subqueryRefusal
							? 'scalar-direct'
							: 'scalar',
			);
		else assertNoUnsupportedSubqueryModifiers(query, 'scalar');
		if (
			mode?.include &&
			use !== 'exists' &&
			containsOuterReference(query.where)
		)
			throw new NotYetSupportedError(
				`a correlated ${use === 'in' ? 'IN' : 'scalar'} subquery body`,
				'include where',
				1079,
			);
		if (subqueryRefusal && use !== 'in') throw new Error(subqueryRefusal);
		const previousFilters = activeFilters;
		const issued = getRelationalReadPolicy(query);
		const bodyModel = issued?.model ?? modelFor();
		if (issued) activeFilters = issued.filters;
		let alias: string;
		const expressionPrior = expressionNext.get(query.from) ?? 0;
		if (isExpressionBody) {
			let next = expressionPrior;
			const candidate = () =>
				next === 0
					? query.from
					: generated(query.from, next === 1 ? '_sq' : `_sq_${next - 1}`);
			alias = candidate();
			while (
				activeNames.has(alias) ||
				allocator.hasReserved(alias, next === 0 ? query.from : undefined)
			) {
				next++;
				alias = candidate();
			}
			expressionNext.set(query.from, next + 1);
		} else if (use === 'exists') {
			let next = rawNext.get(query.from) ?? 0;
			const candidate = () =>
				generated(query.from, next === 0 ? '_sq' : `_sq_${next}`);
			alias = candidate();
			while (allocator.hasReserved(alias) || activeNames.has(alias)) {
				next++;
				alias = candidate();
			}
			rawNext.set(query.from, next + 1);
		} else alias = generated(query.from, `_subq_${aliasCount++}`);
		const range = allocator.allocate(
			query.from,
			alias,
			`where-body-${scopeIndex++}`,
		);
		if (!isExpressionBody) allocator.reserve(range.alias);
		activeNames.add(range.alias);
		const innerEnclosing = [enclosingScope(ranges), ...enclosing];
		const previousFrame = frame;
		const previousModel = compiledModel;
		compiledModel = bodyModel;
		frame = {
			parent: frame,
			kind: 'query',
			root: range,
			ranges: [range],
			model: bodyModel,
		};
		const where = query.where
			? visit(query.where, range, [range], innerEnclosing)
			: undefined;
		if (!isExpressionBody) assertPredicateProjection(query.select, use);
		const columnProjection = (name: string): ResolvedColumnOperand =>
			column(name, range, [range], innerEnclosing);
		const select = query.select;
		let projection: ResolvedProjection =
			use === 'exists'
				? { kind: 'expression', expression: { kind: 'literal', value: 1 } }
				: { kind: 'column', operand: columnProjection('*') };
		if (select?.type === 'fields' && select.fields[0])
			projection = {
				kind: 'column',
				operand: columnProjection(select.fields[0]),
			};
		else if (select?.type === 'aggregate' && select.aggregates[0]) {
			const agg = select.aggregates[0];
			// The resolved projection carries no aggregate FILTER; refusing keeps
			// the aggregate from silently counting rows the FILTER excludes.
			if (use === 'scalar' && agg.filter !== undefined)
				throw new Error(
					'scalar subquery with an aggregate FILTER is not supported — it would silently change which rows match; restructure the query or use a CTE.',
				);
			projection = {
				kind: 'aggregate',
				function: agg.function,
				argument:
					!agg.field || agg.field === '*' ? '*' : columnProjection(agg.field),
				distinct: agg.distinct === true,
			};
		} else if (select?.type === 'expressions' && use !== 'exists')
			throw new Error('Resolved scalar subquery requires a single projection');
		if (
			!isExpressionBody &&
			use === 'scalar' &&
			(!select || select.type === 'all')
		)
			projection = {
				kind: 'expression',
				expression: { kind: 'literal', value: 1 },
			};
		const orderBy: ResolvedOrder[] = (query.orderBy ?? []).map((o) => ({
			expression:
				'field' in o
					? { kind: 'ref', operand: columnProjection(o.field) }
					: expression(o.expression, range, [range], innerEnclosing),
			direction: o.direction ?? 'asc',
			...(o.nulls && { nulls: o.nulls }),
		}));
		activeNames.delete(range.alias);
		if (isExpressionBody) expressionNext.set(query.from, expressionPrior);
		frame = previousFrame;
		compiledModel = previousModel;
		const defaultFilter = resolveScanDefaultFilter(
			activeFilters,
			range,
			bodyModel,
		);
		const limit = query.limit;
		let resolvedLimit: number | ResolvedParameter | undefined;
		if (!isExpressionBody && isParamIntent(limit)) {
			const count = typeof limit.value === 'number' ? limit.value : NaN;
			validateLimit(count);
			resolvedLimit = {
				kind: 'parameter',
				value: count,
				cast: 'none',
				bound: true,
			};
		} else {
			resolvedLimit =
				limit === undefined || typeof limit === 'number'
					? limit
					: parameter(limit);
		}
		const result: ResolvedSubqueryBody =
			use === 'exists'
				? {
						use: 'exists',
						range,
						...(defaultFilter && { defaultFilter }),
						...(where && { where }),
					}
				: use === 'in'
					? {
							use: 'in',
							range,
							...(defaultFilter && { defaultFilter }),
							select:
								projection.kind === 'column'
									? projection.operand
									: columnProjection('*'),
							orderBy,
							...(where && { where }),
							...(resolvedLimit !== undefined && { limit: resolvedLimit }),
						}
					: {
							use: 'scalar',
							range,
							...(defaultFilter && { defaultFilter }),
							select: projection,
							orderBy,
							...(where && { where }),
							...(resolvedLimit !== undefined && { limit: resolvedLimit }),
						};
		activeFilters = previousFilters;
		return retainRelationalReadPolicy(result, issued) as Extract<
			ResolvedSubqueryBody,
			{ use: U }
		>;
	}
	/** The direction of the recursive role a hop of a path reads, if it reads one. */
	const recursiveDirection = (
		path: ResolvedRelationPredicate['path'],
		index: number,
	): 'up' | 'down' | undefined => {
		const hop = path.hops[index]!;
		return hop.fromTable === hop.toTable
			? path.relations[hop.segmentIndex]?.recursive?.direction
			: undefined;
	};
	const taken = (alias: string): boolean =>
		allocator.hasReserved(alias) || mode?.classifySource?.(alias) === 'local';
	/** The name of a query or alias a walk opens: never a source in scope. */
	const freeName = (base: string, ending: string): string => {
		let alias = generated(base, ending);
		for (let suffix = 1; taken(alias); suffix++)
			alias = generated(base, `${ending}_${suffix}`);
		return alias;
	};
	const walkRange = (reached: ResolvedRange, scope: string): ResolvedRange => {
		const walk = allocator.allocate(
			reached.table,
			freeName(reached.alias, '_walk'),
			scope,
			'local',
		);
		allocator.reserve(walk.alias);
		return walk;
	};
	const stepRead = (
		reached: ResolvedRange,
		scope: string,
		model: ModelIR | undefined,
	): { range: ResolvedRange; defaultFilter?: ResolvedCondition } => {
		const range = allocator.allocate(
			reached.table,
			freeName(reached.alias, '_step'),
			scope,
		);
		allocator.reserve(range.alias);
		const defaultFilter = resolveScanDefaultFilter(activeFilters, range, model);
		return { range, ...(defaultFilter && { defaultFilter }) };
	};
	const relation = (
		node: WhereIntent,
		source: ResolvedRange,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
		segments: readonly string[],
		nested?: WhereIntent,
		dotted?: { node: WhereIntent; field: string; moved: MovedField },
	): ResolvedCondition => {
		const model = modelFor(source);
		if (mode?.unreadableRange && source.id === mode.unreadableRange.id)
			mode.unreadableRange.refuse({ relation: segments.join('.') });
		const trusted = getTrustedNqlRelationFilterFields(node);
		if (
			('recursive' in node && node.recursive !== undefined) ||
			trusted?.recursive
		)
			throw new Error(
				`${currentLabel()} ${node.kind}('${segments.join('.')}'): recursive relation predicates are not supported inside ${currentLabel()}.`,
			);
		// Taken before the inner condition resolves, so an outer role comes first.
		const recursiveIndex = allocator.recursivePredicates.length;
		const path = trusted
			? {
					ok: true as const,
					logicalSegments: segments,
					relations: [],
					targetTable: trusted.targetTable,
					hops: trusted.hops.length
						? trusted.hops.map((hop, i) => ({
								segmentIndex: i,
								fromTable: i === 0 ? source.table : trusted.hops[i - 1]!.target,
								toTable: hop.target,
								pairs: hop.joinColumn.map((fromColumn, j) => ({
									fromColumn,
									toColumn: hop.fkColumn[j]!,
								})),
							}))
						: [
								{
									segmentIndex: 0,
									fromTable: source.table,
									toTable: trusted.targetTable,
									pairs: trusted.sourceColumn.map((fromColumn, i) => ({
										fromColumn,
										toColumn: trusted.targetColumn[i]!,
									})),
								},
							],
				}
			: pathFor(
					source,
					segments,
					node.kind,
					dotted
						? `condition '${dotted.field}'`
						: writtenPredicate(node, segments),
				);
		const quantifier =
			node.kind === 'notExists'
				? 'none'
				: node.kind === 'relationFilter'
					? node.mode
					: 'some';
		const vacuous =
			quantifier === 'every' &&
			(!nested ||
				(nested.kind === 'and' &&
					!nested.oneRow &&
					nested.conditions.length === 0) ||
				(testsNothing(nested) &&
					path.hops.some((_, i) => recursiveDirection(path, i))));
		const subqueryScope = `where-relation-${scopeIndex++}`;
		let from = source;
		const hopRanges = path.hops.map((hop) => {
			let alias = generated(hop.toTable, `_exists_${aliasCount++}`);
			while (taken(alias))
				alias = generated(hop.toTable, `_exists_${aliasCount++}`);
			const to = allocator.allocate(hop.toTable, alias, subqueryScope);
			allocator.reserve(to.alias);
			const defaultFilter = resolveScanDefaultFilter(activeFilters, to, model);
			const result = { from, to, ...(defaultFilter && { defaultFilter }) };
			from = to;
			return result;
		});
		const target = from;
		const includes: ResolvedRelationPredicate['joins'][number][] = [];
		const includeQualifiers = new Map<string, ResolvedRange>();
		const included: RelationRange[] = [];
		if ('include' in node && node.include) {
			for (const [name, options] of Object.entries(node.include)) {
				const includeSource = predicateIncludeSource(model, name, target, [
					...includeQualifiers,
				]);
				// These ranges join their frame below: until then, name their model.
				const includePath = pathFor(
					includeSource,
					[name],
					'include',
					undefined,
					model,
				);
				const range = allocator.allocate(
					includePath.targetTable,
					name,
					subqueryScope,
				);
				allocator.reserve(range.alias);
				includeQualifiers.set(name, range);
				const before = included.find((prior) => prior.range === includeSource);
				included.push({
					source: includeSource,
					relation: name,
					range,
					path: before ? `${before.path}.${name}` : name,
				});
				const direction = recursiveDirection(includePath, 0);
				includes.push({
					path: includePath,
					source: includeSource,
					range,
					type: options.join ?? 'inner',
					...(() => {
						const defaultFilter = resolveScanDefaultFilter(
							activeFilters,
							range,
							model,
						);
						return defaultFilter ? { defaultFilter } : {};
					})(),
					...(direction && {
						recursion: {
							direction,
							form: 'recursive-per-row' as const,
							reason:
								'the condition joins its rows, so a recursive query runs from each row it is joined to',
							walk: walkRange(range, subqueryScope),
							step: stepRead(range, subqueryScope, model),
						},
					}),
				});
			}
		}
		const innerRanges = [target, ...includes.map((i) => i.range)];
		writtenQualifiers.set(innerRanges, includeQualifiers);
		if (node.kind === 'relationFilter' && node.alias !== undefined)
			predicateAliases.set(innerRanges, node.alias);
		if (included.length > 0)
			relationsOf.set(
				innerRanges,
				new RelationRanges(target, included, [], [], () => undefined),
			);
		// A predicate rewritten from an inSubquery keeps the body's query root.
		const token = mark(node, QUANTIFIER_SCOPE);
		const rewritten = mark(node, REWRITTEN_SUBQUERY);
		const relationFrame: OriginFrame =
			rewritten !== undefined
				? {
						parent: frame,
						kind: 'query',
						root: target,
						ranges: innerRanges,
						model,
					}
				: {
						parent: frame,
						kind: 'relation',
						ranges: innerRanges,
						model,
						source,
						names: path.logicalSegments,
						target,
						hops: hopRanges.map((hop) => hop.to),
						...(typeof token === 'object' && token !== null && { token }),
					};
		const previousModel = compiledModel;
		compiledModel = model ?? previousModel;
		const predicate =
			vacuous || !(nested || dotted)
				? undefined
				: inFrame(relationFrame, () => {
						const outer = [enclosingScope(ranges), ...enclosing];
						return dotted
							? visit(dotted.node, target, innerRanges, outer, dotted.moved)
							: visit(nested!, target, innerRanges, outer);
					});
		compiledModel = previousModel;
		const resolved: ResolvedRelationPredicate = {
			kind: 'relation',
			path,
			quantifier,
			source,
			hops: hopRanges.map((hop, index) => {
				const direction = recursiveDirection(path, index);
				if (!direction || vacuous) return hop;
				const later = hopRanges.slice(index + 1);
				const joined = later.length === 0 && includes.length > 0;
				const { form, reason } = recursionForm(hop, {
					later,
					joins: includes,
					predicate,
				});
				if (form === 'one-level')
					return { ...hop, recursion: { direction, form, reason } };
				const walk = walkRange(hop.to, subqueryScope);
				if (form === 'recursive-set')
					return {
						...hop,
						recursion: {
							direction,
							form,
							reason,
							walk,
							step: stepRead(hop.to, subqueryScope, model),
						},
					};
				const joinBase =
					joined &&
					allocator.allocate(
						hop.to.table,
						freeName(hop.to.alias, '_row'),
						subqueryScope,
						'local',
					);
				if (joinBase) allocator.reserve(joinBase.alias);
				return {
					...hop,
					recursion: {
						direction,
						form,
						reason,
						walk,
						...(joinBase && { joinBase }),
					},
				};
			}),
			target,
			vacuous,
			joins: includes,
			...(predicate && { predicate }),
		};
		if (rewritten !== undefined)
			Object.defineProperty(resolved, REWRITTEN_SUBQUERY, { value: rewritten });
		if (model && model !== compiledModel)
			registerDeclaringModel(resolved, model);
		// A vacuous `every` is the constant true: it reads no role.
		if (
			!vacuous &&
			(resolved.hops.some((hop) => hop.recursion) ||
				resolved.joins.some((join) => join.recursion))
		)
			allocator.recursivePredicates.splice(recursiveIndex, 0, resolved);
		return resolved;
	};
	/** HAVING's own level: not inside an aggregate FILTER or an absorbed body. */
	const aliasActive = (ranges: readonly ResolvedRange[]): boolean =>
		mode?.havingAliases !== undefined &&
		filterDepth === 0 &&
		ranges === visible;
	const aggregateOperand = (
		aggregate: HavingAggregate,
		enclosing: readonly (readonly ResolvedRange[])[],
	): ResolvedAggregateOperand => ({
		kind: 'aggregate',
		function: aggregate.function,
		...(aggregate.field &&
			aggregate.field !== '*' && {
				column: column(aggregate.field, root, visible, enclosing),
			}),
		...(aggregate.distinct === true && { distinct: true }),
		...(aggregate.filter && {
			filter: within('FILTER', () =>
				visit(aggregate.filter!, root, visible, enclosing),
			),
		}),
	});
	const aliasExpression = (
		name: string,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
	): ResolvedExpression | undefined => {
		const aggregate = aliasActive(ranges)
			? mode!.havingAliases!.get(name)
			: undefined;
		if (!aggregate) return undefined;
		const operand = aggregateOperand(aggregate, enclosing);
		return {
			kind: 'call',
			aggregate: true,
			name: operand.function.toLowerCase(),
			args: [
				operand.column
					? { kind: 'ref', operand: operand.column }
					: { kind: 'star' },
			],
			...(operand.distinct && { distinct: true }),
			...(operand.filter && { filter: operand.filter }),
		};
	};
	const expression = (
		input: ExpressionIntent,
		current: ResolvedRange,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
	): ResolvedExpression => {
		assertNoOperandReadType(input);
		const operand = (name: string, outer = false) =>
			column(name, current, ranges, enclosing, outer);
		const ref = (name: string): ResolvedExpression => ({
			kind: 'ref',
			operand: operand(name),
			...(mode?.include &&
				current.id !== root.id &&
				!name.includes('.') && { unqualified: true as const }),
		});
		const expr = (value: ExpressionIntent) =>
			expression(value, current, ranges, enclosing);
		const arg = (
			value: unknown,
			stringsAreColumns = false,
		): ResolvedExpression => {
			const param = paramWrapperValue(value);
			if (param !== undefined) return { kind: 'parameter', value: param.value };
			if (isExpression(value)) return expr(value.intent);
			if (isRef(value)) return ref(value.target);
			if (issuedValueMark(value, NQL_EXPRESSION_IDENTITY) === true)
				return expr(value as ExpressionIntent);
			return stringsAreColumns && typeof value === 'string'
				? ref(value)
				: { kind: 'parameter', value };
		};
		const caseValue = (value: unknown): ResolvedExpression => {
			if (value == null) return { kind: 'literal', value: null };
			if (typeof value === 'string') return ref(value);
			// CASE results are expression-only fields in the typed grammar.
			if (typeof value === 'object' && 'kind' in value)
				return expr(value as ExpressionIntent);
			return arg(value);
		};
		switch (input.kind) {
			case 'ref':
				if (!('outer' in input && input.outer)) {
					const aliased = aliasExpression(input.column, ranges, enclosing);
					if (aliased) return aliased;
				}
				return {
					kind: 'ref',
					...(mode?.include &&
						current.id !== root.id &&
						!input.column.includes('.') &&
						!('outer' in input && input.outer) && {
							unqualified: true as const,
						}),
					operand: operand(
						input.column,
						'outer' in input && input.outer === true,
					),
				};
			case 'column':
			case 'columnAlias':
				return (
					aliasExpression(input.column, ranges, enclosing) ?? ref(input.column)
				);
			case 'relationColumn':
				return ref(`${input.relation}.${input.column}`);
			case 'param':
				return { kind: 'parameter', value: input.value };
			case 'literal':
				return { kind: 'literal', value: input.value };
			case 'raw':
				throw new Error(
					"compileExpressionIntent: unsupported expression kind 'raw'",
				);
			case 'star':
				return { kind: 'star' };
			case 'subquery':
				return expressionSubquery(input.query, ranges, enclosing);
			case 'cast':
				return {
					kind: 'cast',
					expression: expr(input.expr),
					typeName: input.typeName,
				};
			case 'namedArg':
				return { kind: 'namedArg', name: input.name, value: expr(input.value) };
			case 'array':
				return { kind: 'array', elements: input.elements.map(expr) };
			case 'unary':
				return {
					kind: 'operator',
					syntax: 'unary',
					operator: input.operator,
					operands: [expr(input.operand)],
				};
			case 'customOp':
				return {
					kind: 'operator',
					syntax: 'custom',
					operator: input.operator,
					operands: [
						// ParadeDB's `relation @@@ query` reads a whole row on its left: a
						// bare range name or `qualifier.*`. A qualified column stays a column.
						// `qualifier.*` always names the range; a bare name that is a
						// HAVING aggregate alias names its aggregate first, as for every
						// other operator. The alias is resolved once.
						((): ResolvedExpression => {
							assertNoOperandReadType(input.left);
							if (input.operator !== '@@@' || input.left.kind !== 'ref')
								return expr(input.left);
							const name = input.left.column;
							if (!name.endsWith('.*')) {
								if (name.includes('.')) return expr(input.left);
								const aliased = aliasExpression(name, ranges, enclosing);
								if (aliased) return aliased;
							}
							return {
								kind: 'wholeRow',
								range: operand(name.endsWith('.*') ? name : `${name}.*`).range,
							};
						})(),
						expr(input.right),
					],
				};
			case 'arithmetic':
				return {
					kind: 'operator',
					syntax: 'arithmetic',
					operator: input.operator,
					operands: [arg(input.left, true), arg(input.right, true)],
				};
			case 'comparison':
				return {
					kind: 'operator',
					syntax: 'comparison',
					operator: input.operator,
					operands: [ref(input.column), arg(input.value)],
				};
			case 'coalesce':
				return { kind: 'call', name: 'coalesce', args: input.fields.map(ref) };
			case 'function':
				// A typed function takes NQL's argument forms (#1116): a DX object
				// there is refused, and so is a ref resolved from its origin.
				refuseTypedFunctionArguments(input.args);
				if (containsOriginRefs(input.args, !atTopLevel()))
					refuseTypedFunctionOriginRef();
				return {
					kind: 'call',
					name: input.name,
					args: inFrame(callFrame(), () => input.args.map((v) => arg(v, true))),
				};
			case 'customFn':
				return {
					kind: 'call',
					name: input.name,
					args: inFrame(callFrame(), () => input.args.map(expr)),
					...(input.distinct !== undefined && { distinct: input.distinct }),
					...(input.filter && {
						filter: within('FILTER', () =>
							inFrame(callFrame(), () =>
								visit(input.filter!, current, ranges, enclosing),
							),
						),
					}),
					...(input.aggOrderBy && {
						orderBy: input.aggOrderBy.map((o) => ({
							expression: ref(o.field),
							direction: o.direction,
						})),
					}),
				};
			case 'aggregate':
				return {
					kind: 'call',
					aggregate: true,
					name: input.function.toLowerCase(),
					args: [
						input.field === '*' ? { kind: 'star' } : ref(input.field),
						...inFrame(callFrame(), () =>
							(input.extraArgs ?? []).map((v) => arg(v)),
						),
					],
					...(input.distinct !== undefined && { distinct: input.distinct }),
					...(input.filter && {
						filter: within('FILTER', () =>
							inFrame(callFrame(), () =>
								visit(input.filter!, current, ranges, enclosing),
							),
						),
					}),
				};
			case 'case':
				return {
					kind: 'case',
					branches: input.when.map((b) => ({
						condition: within('CASE WHEN', () =>
							visit(b.condition, current, ranges, enclosing),
						),
						result: caseValue(b.result),
					})),
					...(input.else !== undefined && { fallback: caseValue(input.else) }),
				};
			default:
				throw new Error(
					`compileExpressionIntent: unsupported expression kind '${input.kind}'`,
				);
		}
	};
	const parameter = (
		value: unknown,
		cast: ResolvedCast = 'none',
	): ResolvedParameter => {
		assertCompatibleValue(value, 'where');
		const authored = paramWrapperValue(value);
		return {
			kind: 'parameter',
			value: authored === undefined ? value : authored.value,
			cast,
			bound: authored !== undefined,
		};
	};
	const listParameter = (
		raw: unknown,
		cast: 'any-array' | 'column-array',
	): ResolvedParameter => {
		if (!Array.isArray(raw)) {
			// A structural ParamIntent here is part of the whole-list grammar.
			if (isParamIntent(raw))
				return { kind: 'parameter', value: raw.value, cast, bound: true };
			return parameter(raw, cast);
		}
		let items: unknown[] | undefined;
		for (let index = 0; index < raw.length; index++) {
			const wrapper = paramWrapperValue(
				coerceListElement(raw[index], cast === 'any-array' ? 'any' : 'inArray'),
			);
			if (wrapper === undefined) continue;
			if (
				cast === 'column-array' &&
				raw.length === 1 &&
				Array.isArray(wrapper.value)
			)
				return { kind: 'parameter', value: wrapper.value, cast, bound: true };
			items ??= raw.slice();
			items[index] = wrapper.value;
		}
		return { kind: 'parameter', value: items ?? raw, cast, bound: false };
	};
	const visit = (
		node: WhereIntent,
		current: ResolvedRange,
		ranges: readonly ResolvedRange[],
		enclosing: readonly (readonly ResolvedRange[])[],
		moved?: MovedField,
	): ResolvedCondition => {
		const move = (field: string): MovedField => ({
			field,
			writtenOn: { current, ranges, enclosing, frame },
		});
		type FieldNode = Extract<WhereIntent, { readonly field: string }>;
		// `carrier` is read on the row `lead`'s name reads: `lead` itself, or a
		// condition whose comparisons all test that one value.
		const onRow = (lead: FieldNode, carrier: WhereIntent) => {
			const read = rowOf(lead.field, lead, current, ranges, enclosing);
			const relations = read.names.slice(0, -1);
			const field = read.names.at(-1)!;
			return relations.length === 0
				? visit(carrier, read.range, ranges, enclosing, move(field))
				: relation(
						{ kind: 'exists', relation: relations.join('.') },
						read.range,
						ranges,
						enclosing,
						relations,
						undefined,
						{ node: carrier, field: lead.field, moved: move(field) },
					);
		};
		// Where the name of a condition of a `oneRow` condition leads: the row it
		// starts from, the relations it follows and the column it ends on.
		const reach = (child: WhereIntent) => {
			// Comparisons naming their field; a typed reference through a relation is refused.
			if (child.kind !== 'comparison' || child.pathRef) return undefined;
			if (child.row !== undefined || child.rowByName) {
				const read = rowOf(child.field, child, current, ranges, enclosing);
				return {
					range: read.range,
					relations: read.names.slice(0, -1),
					column: read.names.at(-1)!,
				};
			}
			const parts = child.field.split('.');
			const havingAlias =
				aliasActive(ranges) && mode!.havingAliases!.has(child.field);
			// A group's aggregate and an include filter open no relation path.
			if (havingAlias || mode?.include || parts.length === 1)
				return { range: current, relations: [], column: child.field };
			const found = matchQualifier(parts[0]!, ranges, false);
			if (found) parts.shift();
			const column = parts.pop()!;
			return { range: found ?? current, relations: parts, column };
		};
		// A `oneRow` condition opens its relation path once and reads every one
		// of its conditions on the related row it reaches (#2011).
		const oneRowPath = (carrier: Extract<WhereIntent, { kind: 'and' }>) => {
			const reaches = carrier.conditions.map(reach);
			const first = reaches[0];
			const path = first?.relations.join('.');
			if (
				first === undefined ||
				!reaches.every(
					(r) =>
						r !== undefined &&
						r.range === first.range &&
						r.relations.join('.') === path,
				)
			)
				throw new Error(
					'A oneRow condition needs comparisons on columns named through the same relation path; write some(relation, condition) to test several conditions on one related row.',
				);
			if (first.relations.length === 0) return undefined;
			const lead = carrier.conditions[0] as FieldNode;
			return relation(
				{ kind: 'exists', relation: path! },
				first.range,
				ranges,
				enclosing,
				first.relations,
				undefined,
				{
					node: carrier,
					field: lead.field,
					moved: {
						...move(first.column),
						columns: new Map(
							carrier.conditions.map((c, i) => [c, reaches[i]!.column]),
						),
					},
				},
			);
		};
		const alongPath = (lead: FieldNode, carrier: WhereIntent) => {
			const parts = lead.field.split('.');
			const qualifier = parts[0]!;
			const found = matchQualifier(qualifier, ranges, false);
			const source = found ?? current;
			if (found) parts.shift();
			if (parts.length <= 1) return undefined;
			const field = parts.pop()!;
			return relation(
				{ kind: 'exists', relation: parts.join('.') },
				source,
				ranges,
				enclosing,
				parts,
				undefined,
				{ node: carrier, field: lead.field, moved: move(field) },
			);
		};
		/** A query without a readable row gives its own refusal, from `current`. */
		const ownOrigin = (table: string, written: string): ResolvedRange =>
			mode?.unreadableRange ? current : tableOrigin(table, written);
		/** A typed path of the query itself: a range its relation joins, else a test. */
		const alongTypedPath = (
			lead: FieldNode & WhereIntent,
			table: string,
		): ResolvedCondition => {
			const names = lead.field.split('.');
			const columnName = names.pop()!;
			joinedRelations ??= mode?.joinedSoFar?.() ?? mode?.relations;
			const joined = joinedRelations?.readBy(
				{
					written: lead.field,
					relation: names[0]!,
					table,
					label: mode?.joinedSoFar ? 'JOIN ON' : currentLabel(),
				},
				visible,
				label === 'CASE WHEN',
			);
			if (joined) names.shift();
			if (joined && names.length === 0)
				return visit(lead, joined, ranges, enclosing, move(columnName));
			return relation(
				{ kind: 'exists', relation: names.join('.') },
				joined ?? ownOrigin(table, `ColumnRef '${lead.field}'`),
				ranges,
				enclosing,
				names,
				undefined,
				{ node: lead, field: lead.field, moved: move(columnName) },
			);
		};
		if (moved === undefined && node.kind === 'and' && node.oneRow) {
			const reached = oneRowPath(node);
			if (reached) return reached;
		}
		if (
			current === root &&
			mode?.rootDefaultFilter &&
			isInjectedDefaultFilter(node, getDefaultFilter(activeFilters, root.table))
		)
			return mode.rootDefaultFilter;
		if (node.kind === 'and' || node.kind === 'or')
			return {
				kind: node.kind,
				conditions: node.conditions.map((c) =>
					visit(c, current, ranges, enclosing, moved),
				),
			};
		if (node.kind === 'not')
			return {
				kind: 'not',
				condition: visit(node.condition, current, ranges, enclosing),
			};
		if (
			node.kind === 'exists' ||
			node.kind === 'notExists' ||
			node.kind === 'relationFilter'
		) {
			const name =
				getTrustedNqlRelationFilterFields(node)?.relation ?? node.relation;
			if (node.kind === 'relationFilter') {
				const token = mark(node, CALLBACK_SCOPE);
				const table = node.pathRef ? node.pathTable : undefined;
				if (token !== undefined || (table !== undefined && !atTopLevel())) {
					const segments = typeof name === 'string' ? name.split('.') : name;
					const written = `RelationRef '${segments.join('.')}'`;
					const origin =
						token !== undefined
							? tokenOrigin(token, written)
							: tableOrigin(table!, written);
					const names = pathFor(
						origin,
						segments,
						node.kind,
						writtenPredicate(node, segments),
					).logicalSegments;
					const { anchor, rest } = followChain(origin, names, true);
					assertAnchorInCallQuery(anchor, written);
					return relation(node, anchor, ranges, enclosing, rest, node.where);
				}
				if (table !== undefined && !mode?.include) {
					const segments = typeof name === 'string' ? name.split('.') : name;
					return relation(
						node,
						ownOrigin(table, `RelationRef '${segments.join('.')}'`),
						ranges,
						enclosing,
						segments,
						node.where,
					);
				}
			}
			return relation(
				node,
				current,
				ranges,
				enclosing,
				typeof name === 'string' ? name.split('.') : name,
				node.where,
			);
		}
		if (
			moved === undefined &&
			'field' in node &&
			(node.row !== undefined || node.rowByName)
		)
			return onRow(node, node);
		if (moved === undefined && 'field' in node) {
			const token = mark(node, CALLBACK_SCOPE);
			const pathRef = (node as { readonly pathRef?: true }).pathRef === true;
			if (token !== undefined || (pathRef && !atTopLevel())) {
				const table = (node as { readonly pathTable?: string }).pathTable;
				const parts = pathRef ? node.field.split('.') : [node.field];
				const columnName = parts.pop()!;
				const written = `ColumnRef '${node.field}'`;
				let origin: ResolvedRange;
				if (token !== undefined) origin = tokenOrigin(token, written);
				else if (table !== undefined) origin = tableOrigin(table, written);
				else
					throw new Error(
						`${written} follows a relation but carries no origin; build it from orm.tables or a quantifier callback parameter.`,
					);
				const names = parts.length
					? pathFor(origin, parts, 'exists', `condition '${node.field}'`)
							.logicalSegments
					: [];
				const { anchor, rest } = followChain(origin, names, false);
				assertAnchorInCallQuery(anchor, written);
				if (rest.length === 0)
					return visit(node, anchor, ranges, enclosing, move(columnName));
				return relation(
					{ kind: 'exists', relation: rest.join('.') },
					anchor,
					ranges,
					enclosing,
					rest,
					undefined,
					{ node, field: node.field, moved: move(columnName) },
				);
			}
		}
		const alias =
			moved === undefined && 'field' in node && aliasActive(ranges)
				? mode!.havingAliases!.get(node.field)
				: undefined;
		if (!alias && moved === undefined && 'field' in node && !mode?.include) {
			const { pathRef, pathTable } = node as {
				readonly pathRef?: true;
				readonly pathTable?: string;
			};
			if (pathRef && pathTable !== undefined)
				return alongTypedPath(node, pathTable);
		}
		if (
			alias &&
			(node.kind === 'like' ||
				node.kind === 'range' ||
				node.kind === 'jsonContains' ||
				node.kind === 'jsonExists')
		)
			throw new Error(
				`HAVING alias '${node.field}' names an aggregate; a ${node.kind} condition does not apply to it.`,
			);
		const aliasOperand = alias && aggregateOperand(alias, enclosing);
		if (
			!aliasOperand &&
			moved === undefined &&
			!mode?.include &&
			'field' in node &&
			node.field.includes('.')
		) {
			const reached = alongPath(node, node);
			if (reached) return reached;
		}
		const left = () => {
			if (!('field' in node)) throw new Error('Condition requires a column');
			return column(
				moved?.columns?.get(node) ?? moved?.field ?? node.field,
				current,
				ranges,
				enclosing,
				false,
				(node as { readonly pathTable?: string }).pathTable,
			);
		};
		const leftOperand = (): ResolvedLeftOperand => aliasOperand || left();
		// The right side is read where the condition is written, wherever the left
		// side was reached.
		const at = moved?.writtenOn ?? { current, ranges, enclosing, frame };
		const rightColumn = (name: string, outer = false) =>
			column(name, at.current, at.ranges, at.enclosing, outer);
		const rightExpression = (value: ExpressionIntent) =>
			expression(value, at.current, at.ranges, at.enclosing);
		const rightBody = <U extends 'in' | 'scalar'>(query: QueryIntent, use: U) =>
			inFrame(at.frame, () => body(query, use, at.ranges, at.enclosing));
		const rightOperand = (value: unknown, cast: ResolvedCast): ResolvedRhs => {
			if (issuedValueMark(value, PARAM_INTENT_IDENTITY) === true)
				return parameter(value, cast);
			if (issuedValueMark(value, PARAM_EXPRESSION_IDENTITY) === true)
				return aliasOperand
					? parameter(value, cast)
					: rightExpression((value as { intent: ExpressionIntent }).intent);
			if (
				issuedValueMark(value, FIELD_REF_INTENT_IDENTITY) === true &&
				isFieldRef(value)
			) {
				if (value.row !== undefined || value.rowByName) {
					const { row, names, byTable, range, scopes } = rowOf(
						value.column,
						value,
						at.current,
						at.ranges,
						at.enclosing,
					);
					const name = names.join('.');
					if (names.length > 1 && (byTable || !value.rowByName))
						throw new Error(
							`'${escapeDiagnosticText(name)}' is a relation path, and a compared value is a column of one row. Put the path on the left side.`,
						);
					return row === 0
						? column(name, range, scopes[0]!, at.enclosing)
						: column(name, range, scopes[0]!, scopes, true);
				}
				return rightColumn(
					value.alias ? `${value.alias}.${value.column}` : value.column,
					value.scope === 'outer',
				);
			}
			if (isRef(value)) return rightColumn(value.target);
			if (isExpression(value)) return rightExpression(value.intent);
			if (
				issuedValueMark(value, OUTER_REF_BRAND) === true &&
				isSubqueryRef(value)
			)
				return rightColumn(value.column, value.outer === true);
			return parameter(value, cast);
		};
		const rhs = (value: unknown, cast: ResolvedCast): ResolvedRhs =>
			inFrame(at.frame, () => rightOperand(value, cast));
		switch (node.kind) {
			case 'comparison':
				return {
					kind: 'comparison',
					left: leftOperand(),
					operator: node.operator,
					right: rhs(node.value, node.jsonPath ? 'none' : 'column-db-type'),
					...(node.jsonPath && {
						jsonPath: node.jsonPath.map((v) => parameter(v)),
					}),
					...(node.jsonMode && { jsonMode: node.jsonMode }),
				};
			case 'like':
				return {
					kind: 'like',
					left: left(),
					...(node.jsonPath && {
						jsonPath: node.jsonPath.map((v) => parameter(v)),
					}),
					pattern: parameter(node.pattern),
					caseInsensitive: node.caseInsensitive === true,
					...(node.escape !== undefined && { escape: parameter(node.escape) }),
				};
			case 'in':
				return {
					kind: 'in',
					left: leftOperand(),
					negated: node.not === true,
					operand: node.subquery
						? {
								kind: 'subquery',
								body: rightBody(node.subquery, 'in'),
							}
						: {
								kind: 'values',
								parameter: listParameter(node.values, 'column-array'),
							},
				};
			case 'any':
				return {
					kind: 'any',
					left: leftOperand(),
					values: listParameter(node.values, 'any-array'),
				};
			case 'null':
				return { kind: 'null', left: leftOperand(), operator: node.operator };
			case 'range': {
				const rangeValue =
					node.operator === 'between'
						? undefined
						: rangeValueOperand(node.value);
				// Each bound follows a comparison's right-operand rule; an absent
				// side is an unbounded one, bound as null.
				const bound = (side: unknown): ResolvedRhs =>
					side === undefined || side === null
						? parameter(null)
						: rhs(side, 'none');
				const operand = parameter(node.value);
				return {
					kind: 'range',
					left: left(),
					operator: node.operator,
					operandRole:
						node.operandRole ??
						(Array.isArray(operand.value)
							? 'array'
							: node.operator === 'contains'
								? 'element'
								: 'range'),
					value:
						rangeValue !== undefined
							? {
									kind: 'rangeConstructor',
									field: node.field,
									lower: bound(rangeValue.lower),
									upper: bound(rangeValue.upper),
									bounds: (rangeValue.bounds ?? '[)') as
										| '[)'
										| '[]'
										| '()'
										| '(]',
								}
							: operand,
				};
			}
			case 'jsonContains':
				return {
					kind: 'jsonContains',
					left: left(),
					value: parameter(node.value),
					reversed: node.reversed,
				};
			case 'jsonExists': {
				const leftColumn = left();
				const cell = node.key;
				let key = parameter(cell);
				// This text-only position also accepts an authored parameter cell.
				if (
					!key.bound &&
					typeof cell === 'object' &&
					cell !== null &&
					isPlainDocument(cell) &&
					Reflect.ownKeys(cell).length === 2
				) {
					const kind = Object.getOwnPropertyDescriptor(cell, 'kind');
					const data = Object.getOwnPropertyDescriptor(cell, 'value');
					const value: unknown =
						data && Object.hasOwn(data, 'value') ? data.value : undefined;
					if (
						kind &&
						Object.hasOwn(kind, 'value') &&
						kind.value === 'param' &&
						(typeof value === 'string' || value === null)
					) {
						key = { ...key, value, bound: true };
					}
				}
				return {
					kind: 'jsonExists',
					left: leftColumn,
					key,
				};
			}
			case 'existsSubquery':
			case 'notExistsSubquery':
				if (subqueryRefusal || mode?.include) {
					assertNoUnsupportedSubqueryModifiers(node.subquery, 'existsSubquery');
					if (containsOuterReference(node.subquery.where))
						throw new NotYetSupportedError(
							`a correlated ${node.kind}() body`,
							mode?.include ? 'include where' : 'join ON condition',
							1079,
						);
				}
				return {
					kind: 'subquery',
					use: 'exists',
					negated: node.kind === 'notExistsSubquery',
					body: body(node.subquery, 'exists', ranges, enclosing),
				};
			case 'subquery':
				return {
					kind: 'subquery',
					use: 'scalar',
					left: leftOperand(),
					operator: node.operator,
					body: rightBody(node.subquery, 'scalar'),
				};
			case 'expression': {
				const previous = includeQualifierScope;
				if (mode?.include && node.operator === undefined) {
					if (node.qualifierScope === 'visible')
						includeQualifierScope = 'visible';
					// Preserve unmarked standalone WhereIntent semantics, unless a
					// surrounding predicate already established visible-range scope.
					else if (previous !== 'visible') includeQualifierScope = 'legacy';
				}
				try {
					return {
						kind: 'expression',
						expression: expression(node.expr, current, ranges, enclosing),
						...(node.operator !== undefined && {
							comparison: {
								operator: node.operator,
								right: rhs(node.value, 'none'),
							},
						}),
					};
				} finally {
					includeQualifierScope = previous;
				}
			}
			default:
				throw new Error(
					`Unsupported predicate kind '${escapeDiagnosticText(String((node as { kind: unknown }).kind))}'`,
				);
		}
	};
	const resolved = where ? visit(where, root, visible, enclosing) : undefined;
	if (mode?.aliasState) mode.aliasState.count = aliasCount;
	return resolved;
}

/** Shared schema/planning validation of a filter over exactly one physical range. */
export function assertScanDefaultFilter(
	condition: ResolvedCondition,
	range: ResolvedRange,
	model: ModelIR | undefined,
): void {
	const table = range.table;
	const refuse = (part: string): never => {
		throw new Error(part);
	};
	const column = (operand: ResolvedLeftOperand): void => {
		if (operand.kind === 'aggregate') refuse("forbidden operand 'aggregate'");
		if (operand.kind !== 'column' || operand.range !== range)
			refuse('forbidden column range or outer reference');
		if (
			model &&
			!model
				.getTable(table)
				?.columns.some((column) => column.name === operand.column)
		)
			refuse(`invalid column '${operand.column}'`);
	};
	const expression = (
		node: ResolvedExpression,
		functionArgument = false,
	): void => {
		switch (node.kind) {
			case 'ref':
				column(node.operand);
				return;
			case 'wholeRow':
				if (node.range !== range) refuse('forbidden whole-row range');
				return;
			case 'call':
				node.args.forEach((argument) => {
					expression(argument, true);
				});
				if (node.filter) visit(node.filter);
				node.orderBy?.forEach((order) => {
					expression(order.expression);
				});
				if (
					node.aggregate ||
					node.filter ||
					node.orderBy ||
					node.distinct !== undefined
				)
					refuse('forbidden aggregate call');
				return;
			case 'operator':
				node.operands.forEach((operand) => {
					expression(operand);
				});
				return;
			case 'cast':
				expression(node.expression);
				return;
			case 'case':
				node.branches.forEach((branch) => {
					visit(branch.condition);
					expression(branch.result);
				});
				if (node.fallback) expression(node.fallback);
				return;
			case 'array':
				node.elements.forEach((element) => {
					expression(element);
				});
				return;
			case 'namedArg':
				if (!functionArgument)
					refuse("forbidden operand 'namedArg' outside a function argument");
				expression(node.value);
				return;
			case 'literal':
			case 'parameter':
				return;
			case 'star':
				if (!functionArgument)
					refuse("forbidden operand 'star' outside a function argument");
				return;
			case 'subquery':
				refuse("forbidden operand 'subquery'");
				return;
			default: {
				const exhaustive: never = node;
				refuse(`unsupported expression '${String(exhaustive)}'`);
			}
		}
	};
	const rhs = (operand: ResolvedRhs): void => {
		switch (operand.kind) {
			case 'column':
			case 'outerRef':
				column(operand);
				return;
			default:
				expression(operand);
		}
	};
	const visit = (node: ResolvedCondition): void => {
		switch (node.kind) {
			case 'and':
			case 'or':
				node.conditions.forEach(visit);
				return;
			case 'not':
				visit(node.condition);
				return;
			case 'expression':
				expression(node.expression);
				if (node.comparison) rhs(node.comparison.right);
				return;
			case 'comparison':
				column(node.left);
				rhs(node.right);
				return;
			case 'in':
				column(node.left);
				if (node.operand.kind !== 'values')
					refuse("forbidden subquery in 'in'");
				return;
			case 'range':
				column(node.left);
				// A range value's bounds can be expressions: they follow the
				// right-operand rule of a comparison.
				if (node.value.kind === 'rangeConstructor') {
					rhs(node.value.lower);
					rhs(node.value.upper);
				}
				return;
			case 'like':
			case 'any':
			case 'null':
			case 'jsonContains':
			case 'jsonExists':
				column(node.left);
				return;
			default:
				refuse(`forbidden condition kind '${node.kind}'`);
		}
	};
	visit(condition);
}

/**
 * Resolve one physical scan's filter in isolation and reject additional ranges.
 * A range whose table names a visible query-local source reads that source,
 * not the model table of the same name: it takes no filter.
 */
export function resolveScanDefaultFilter(
	filters: Readonly<Record<string, WhereIntent>> | undefined,
	range: ResolvedRange,
	model: ModelIR | undefined,
): ResolvedCondition | undefined {
	if (range.source === 'local') return undefined;
	const filter = getDefaultFilter(filters, range.table);
	if (!filter) return undefined;
	const refusal = `Default filter for table '${range.table}' must reference only its own scan.`;
	let resolved: ResolvedCondition | undefined;
	try {
		resolved = resolveConditionContext(
			filter,
			range,
			[range],
			[],
			new RangeAllocator(),
			model,
		);
		if (resolved) assertScanDefaultFilter(resolved, range, model);
	} catch (error) {
		if (error instanceof NotYetSupportedError) throw error;
		throw new Error(
			`${refusal} ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return resolved;
}
