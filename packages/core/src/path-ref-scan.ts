import { EXPRESSION_BRAND } from '@dbsp/types';
import { issuedValueMark, NQL_EXPRESSION_IDENTITY } from '@dbsp/types/internal';
import { CALLBACK_SCOPE } from './dx/symbols.js';
import { isRangeSideExpression, isRangeValueShape } from './intent-payload.js';

/** Predicates whose `where` (and includes) are evaluated from the related row. */
const RELATION_BODIES = new Set(['exists', 'notExists', 'relationFilter']);

type Node = Readonly<Record<string | symbol, unknown>>;

/** Called with the first matching node found below a body boundary. */
type OnHit = (node: Node) => void;

function isObject(value: unknown): value is Node {
	return value !== null && typeof value === 'object';
}

/** An own data property; an accessor is not read (the resolver reads it once). */
function own(node: Node, key: string | symbol): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(node, key);
	return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/** An array's own enumerable data elements; an accessor element is not read. */
function items(array: readonly unknown[]): unknown[] {
	return Object.values(Object.getOwnPropertyDescriptors(array))
		.filter((descriptor) => descriptor.enumerable && 'value' in descriptor)
		.map((descriptor) => descriptor.value);
}

/**
 * Whether `child`, under `key` of a node of `kind`, is a bound or literal
 * payload (as `isBoundPayload` decides), read without touching accessors.
 */
function isPayload(kind: unknown, key: string, child: unknown): boolean {
	if (key === 'lower' || key === 'upper')
		return kind === undefined && !isRangeSideExpression(child);
	if (key !== 'value' && key !== 'values') return false;
	if (kind === 'namedArg') return false;
	if (!isObject(child) || !isRangeSideExpression(child))
		return !(kind === 'range' && key === 'value' && isRangeValueShape(child));
	return false;
}

/**
 * Whether a node's value side is resolved from another row: a dotted field
 * may become a relation traversal that resolves the whole comparison, value
 * included, from the target row, so that value counts as nested.
 */
function hasDottedField(node: Node): boolean {
	const field = own(node, 'field');
	return typeof field === 'string' && field.includes('.');
}

/**
 * Walk one condition-bearing root. A bound or literal payload, a `param` node
 * (a `ParamIntent`), a `literal` node and a window's `defaultValue` are data
 * and are not entered. Objects are visited per occurrence: `path` only guards
 * the current descent against cycles.
 */
function walk(
	value: unknown,
	inBody: boolean,
	path: Set<object>,
	matches: (node: Node) => boolean,
	onHit: OnHit,
	opaqueDataArgs = false,
): void {
	if (!isObject(value) || path.has(value)) return;
	path.add(value);
	if (Array.isArray(value)) {
		for (const child of items(value))
			walk(child, inBody, path, matches, onHit, opaqueDataArgs);
		path.delete(value);
		return;
	}
	const kind = own(value, 'kind');
	if (kind === 'literal' || kind === 'param' || kind === 'parameter') {
		path.delete(value);
		return;
	}
	const nestedExecution = own(value, 'execution');
	if (isObject(nestedExecution) && Array.isArray(own(value, 'enclosing'))) {
		// A resolved subselect also retains its authored intent.
		walk(nestedExecution, inBody, path, matches, onHit, opaqueDataArgs);
		path.delete(value);
		return;
	}
	if (inBody && matches(value)) onHit(value);
	const relationBody = RELATION_BODIES.has(String(kind));
	const dotted = hasDottedField(value);
	// Data properties only: an authored getter stays read once, by the resolver.
	for (const [key, descriptor] of Object.entries(
		Object.getOwnPropertyDescriptors(value),
	)) {
		if (!('value' in descriptor) || !descriptor.enumerable) continue;
		const child: unknown = descriptor.value;
		if (key === 'defaultValue' || isPayload(kind, key, child)) continue;
		// A typed function's array or plain-object argument is data its compiler
		// binds or refuses whole: only its intent-record arguments are entered.
		if (opaqueDataArgs && kind === 'function' && key === 'args') {
			if (Array.isArray(child))
				for (const arg of items(child))
					if (issuedValueMark(arg, NQL_EXPRESSION_IDENTITY) === true)
						walk(arg, inBody, path, matches, onHit, opaqueDataArgs);
			continue;
		}
		if ((key === 'subquery' || key === 'query') && isObject(child))
			walkQuery(child, true, path, matches, onHit, opaqueDataArgs);
		else
			walk(
				child,
				inBody ||
					relationBody ||
					(dotted && (key === 'value' || key === 'values')),
				path,
				matches,
				onHit,
				opaqueDataArgs,
			);
	}
	path.delete(value);
}

/**
 * The condition-bearing roots of a query: `where`, `having`, joins' `on`,
 * includes' `where`, select expression columns, aggregate FILTERs and `orderBy`
 * expressions. Its source (`from`, a `batchValues` payload) is never walked.
 */
function walkQuery(
	query: Node,
	inBody: boolean,
	path: Set<object>,
	matches: (node: Node) => boolean,
	onHit: OnHit,
	opaqueDataArgs = false,
): void {
	if (path.has(query)) return;
	path.add(query);
	const visit = (child: unknown) =>
		walk(child, inBody, path, matches, onHit, opaqueDataArgs);
	if (own(query, 'kind') === 'setOperation') {
		for (const side of [own(query, 'left'), own(query, 'right')])
			if (isObject(side))
				walkQuery(side, inBody, path, matches, onHit, opaqueDataArgs);
		path.delete(query);
		return;
	}
	if (own(query, 'kind') === 'cteQuery') {
		const outer = own(query, 'query');
		if (isObject(outer))
			walkQuery(outer, inBody, path, matches, onHit, opaqueDataArgs);
		const ctes = own(query, 'ctes');
		if (Array.isArray(ctes))
			for (const cte of items(ctes)) {
				if (!isObject(cte)) continue;
				if (inBody && matches(cte)) onHit(cte);
				for (const key of ['query', 'base', 'step']) {
					const body = own(cte, key);
					if (isObject(body))
						walkQuery(body, inBody, path, matches, onHit, opaqueDataArgs);
				}
			}
		path.delete(query);
		return;
	}
	visit(own(query, 'where'));
	visit(own(query, 'having'));
	const joins = own(query, 'joins');
	if (Array.isArray(joins))
		for (const join of items(joins)) if (isObject(join)) visit(own(join, 'on'));
	walkIncludes(own(query, 'include'), visit, path);
	const select = own(query, 'select');
	if (isObject(select)) {
		const columns = own(select, 'columns');
		if (Array.isArray(columns)) visit(columns);
		const aggregates = own(select, 'aggregates');
		if (Array.isArray(aggregates))
			for (const aggregate of items(aggregates))
				if (isObject(aggregate)) visit(own(aggregate, 'filter'));
	}
	const orderBy = own(query, 'orderBy');
	if (Array.isArray(orderBy))
		for (const order of items(orderBy))
			if (isObject(order)) visit(own(order, 'expression'));
	path.delete(query);
}

function walkIncludes(
	includes: unknown,
	visit: (child: unknown) => void,
	path: Set<object>,
): void {
	if (!Array.isArray(includes) || path.has(includes)) return;
	path.add(includes);
	for (const include of items(includes)) {
		if (!isObject(include) || path.has(include)) continue;
		path.add(include);
		visit(own(include, 'where'));
		walkIncludes(own(include, 'include'), visit, path);
		path.delete(include);
	}
	path.delete(includes);
}

/**
 * Call `visit` with the `args` of every `{ kind: 'function' }` node (a typed
 * function intent) reachable from `value`: a query (`isQuery`) through its
 * condition-bearing roots, or a condition or expression root, every body below
 * it included. A typed function's array or plain-object argument is not
 * entered (its compiler binds or refuses it as data).
 *
 * @internal
 */
export function forEachTypedFunctionArgs(
	value: unknown,
	isQuery: boolean,
	visit: (args: unknown) => void,
): void {
	const matches = (node: Node): boolean =>
		own(node, 'kind') === 'function' &&
		issuedValueMark(node, EXPRESSION_BRAND) !== true;
	const onHit = (node: Node): void => visit(own(node, 'args'));
	if (isQuery && isObject(value))
		walkQuery(value, true, new Set(), matches, onHit, true);
	else walk(value, true, new Set(), matches, onHit, true);
}

/** Visit authored and resolved capability expressions, excluding bound data. */
export function forEachCapabilityExpression(
	value: unknown,
	isQuery: boolean,
	visit: (kind: 'array' | 'window') => void,
): void {
	const feature = (node: Node): 'array' | 'window' | undefined => {
		const kind = own(node, 'kind');
		if (kind === 'window') return 'window';
		const name = own(node, 'name');
		const typeName = own(node, 'typeName');
		if (
			kind === 'array' ||
			kind === 'unnestCte' ||
			(kind === 'cast' &&
				typeof typeName === 'string' &&
				typeName.endsWith('[]')) ||
			((kind === 'customFn' || kind === 'call') &&
				typeof name === 'string' &&
				['array_agg', 'pg_catalog.array_agg'].includes(name.toLowerCase()))
		)
			return 'array';
	};
	const matches = (node: Node) => feature(node) !== undefined;
	const onHit = (node: Node) => {
		const kind = feature(node);
		if (kind !== undefined) visit(kind);
	};
	if (isQuery && isObject(value))
		walkQuery(value, true, new Set(), matches, onHit, true);
	else walk(value, true, new Set(), matches, onHit, true);
}

/** A node core resolves from its origin: a `pathRef` leaf or quantifier, or a callback node. */
const hasOrigin = (node: Node): boolean =>
	own(node, 'pathRef') === true || own(node, CALLBACK_SCOPE) !== undefined;

/**
 * Whether `value` holds a node core would resolve from its origin (#1014): a
 * callback node anywhere, and a `pathRef` node anywhere (`inBody`) or only
 * below a body boundary (a statement-level position).
 *
 * @internal
 */
export function containsOriginRefs(value: unknown, inBody: boolean): boolean {
	if (!Array.isArray(value)) return false;
	const expressions = items(value).filter(
		(arg) => issuedValueMark(arg, NQL_EXPRESSION_IDENTITY) === true,
	);
	let found = false;
	const hit = () => {
		found = true;
	};
	walk(expressions, inBody, new Set(), hasOrigin, hit, true);
	if (!found && !inBody)
		walk(
			expressions,
			true,
			new Set(),
			(node) => own(node, CALLBACK_SCOPE) !== undefined,
			hit,
			true,
		);
	return found;
}
