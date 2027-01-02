/**
 * Stable SPI for implementing the `Adapter` port. Only stable helpers required to construct/validate a
 * `CompiledQuery` belong here — not general internals.
 *
 * The `CompiledQuery` brand certifies that a query was built through the adapter SDK, so
 * `execute()` and `stream()` reject stray consumer objects that would drop read-side metadata.
 * It is not a SQL-safety or trust boundary: SQL safety comes from parameter binding, and code
 * importing this SDK is trusted adapter-implementation code. Raw SQL uses `executeRaw()` or
 * `streamRaw()`.
 */

import type {
	CompiledAnswer,
	CompiledColumnMetadata,
	CompiledQuery,
} from './adapter.js';
import type { PlanReport } from './planner.js';

const COMPILED_QUERY_ASSERTION_MESSAGE =
	'CompiledQuery must be produced by an adapter constructor — use executeRaw() or streamRaw() for raw SQL. If this query WAS produced by an adapter, check for duplicate or version-mismatched @dbsp/types in your dependency tree: the runtime brand is scoped to one installed copy of @dbsp/types.';

const compiledQueryRegistry = new WeakSet<object>();
const rebuildRefusals = new WeakMap<CompiledQuery, string>();
const parameterSources = new WeakMap<CompiledQuery, readonly unknown[]>();
const objectSourceTokens = new WeakMap<object, object>();

function sourceToken(value: unknown): unknown {
	if (
		value === null ||
		(typeof value !== 'object' && typeof value !== 'function')
	)
		return value;
	let token = objectSourceTokens.get(value);
	if (token === undefined) {
		token = {};
		objectSourceTokens.set(value, token);
	}
	return token;
}

/** Compare bind positions without retaining mutable caller values. */
export function compiledParameterHasSource(
	query: CompiledQuery,
	index: number,
	value: unknown,
): boolean {
	const sources = parameterSources.get(query);
	return sources === undefined
		? Object.is(query.parameters[index], value)
		: Object.is(sources[index], sourceToken(value));
}

/** Compare two compiled binds whose public parameter copies are detached. */
export function compiledParametersHaveSameSources(
	left: CompiledQuery,
	right: CompiledQuery,
	index: number,
): boolean {
	const leftSources = parameterSources.get(left);
	const rightSources = parameterSources.get(right);
	return leftSources !== undefined && rightSources !== undefined
		? Object.is(leftSources[index], rightSources[index])
		: Object.is(left.parameters[index], right.parameters[index]);
}

function recordParameterSources(
	query: CompiledQuery,
	fields: {
		parameters: readonly unknown[];
		parameterSources?: readonly unknown[];
	},
): void {
	if (fields.parameterSources !== undefined) {
		if (fields.parameterSources.length !== fields.parameters.length)
			throw new Error('parameterSources length must match parameters length');
		parameterSources.set(query, fields.parameterSources.map(sourceToken));
	}
}

const unnamedQueries = new WeakSet<CompiledQuery>();

/** Use a fresh Parse when the query's parameter types depend on the session. */
export function requireUnnamedCompiledQuery(query: CompiledQuery): void {
	assertCompiledQuery(query);
	unnamedQueries.add(query);
}

export function requiresUnnamedCompiledQuery(query: CompiledQuery): boolean {
	return unnamedQueries.has(query);
}

/** Record an adapter execution restriction for a query with private state. */
export function preventCompiledQueryRebuild(
	query: CompiledQuery,
	message: string,
): void {
	assertCompiledQuery(query);
	rebuildRefusals.set(query, message);
}

export function compiledQueryFromProjection<T>(fields: {
	sql: string;
	parameters: readonly unknown[];
	/** Original bind identities, recorded privately when parameters are published as copies. */
	parameterSources?: readonly unknown[];
	columnMetadata: ReadonlyMap<string, CompiledColumnMetadata>;
	outputKeyMap?: ReadonlyMap<string, string>;
	resultProjection?: string;
	/** Required for hydratable includes: carries adapter-resolved includePayloads.
	 * Hydration without this shape throws MissingIncludePayloadShapeError.
	 */
	hydrationPlan?: PlanReport;
	/** The demands of the intent that this statement meets. */
	answers?: readonly CompiledAnswer[];
}): CompiledQuery<T> {
	const query = Object.freeze({
		sql: fields.sql,
		parameters: Object.freeze([...fields.parameters]),
		columnMetadata: fields.columnMetadata,
		...(fields.resultProjection !== undefined && {
			resultProjection: fields.resultProjection,
		}),
		...(fields.outputKeyMap !== undefined
			? { outputKeyMap: fields.outputKeyMap }
			: {}),
		...(fields.hydrationPlan !== undefined
			? { hydrationPlan: fields.hydrationPlan }
			: {}),
		...(fields.answers !== undefined && {
			answers: Object.freeze([...fields.answers]),
		}),
	});
	compiledQueryRegistry.add(query);
	recordParameterSources(query as CompiledQuery<T>, fields);
	return query as CompiledQuery<T>;
}

/**
 * Builds an explicit projectionless query. These queries intentionally omit
 * columnMetadata because no projection-derived read provenance exists.
 */
export function projectionlessCompiledQuery<T>(
	fields: {
		sql: string;
		parameters: readonly unknown[];
		parameterSources?: readonly unknown[];
		/** The demands of the intent that this statement meets. */
		answers?: readonly CompiledAnswer[];
	},
	reason: string,
): CompiledQuery<T> {
	if (reason.trim().length === 0) {
		throw new Error('projectionlessCompiledQuery requires a non-empty reason.');
	}
	const query = Object.freeze({
		sql: fields.sql,
		parameters: Object.freeze([...fields.parameters]),
		...(fields.answers !== undefined && {
			answers: Object.freeze([...fields.answers]),
		}),
	});
	compiledQueryRegistry.add(query);
	recordParameterSources(query as CompiledQuery<T>, fields);
	return query as CompiledQuery<T>;
}

export function rebuildCompiledQuery<T>(
	prior: CompiledQuery<T>,
	patch: { sql: string; parameters: readonly unknown[] },
): CompiledQuery<T> {
	const refusal = rebuildRefusals.get(prior);
	if (refusal !== undefined) throw new Error(refusal);
	if (prior.resultProjection !== undefined && prior.sql !== patch.sql) {
		throw new Error(
			'Changing the SQL of a query with an adapter result projection requires recompiling the query.',
		);
	}
	const query = Object.freeze({
		sql: patch.sql,
		parameters: Object.freeze([...patch.parameters]),
		...(prior.resultProjection !== undefined && {
			resultProjection: prior.resultProjection,
		}),
		...(prior.columnMetadata !== undefined
			? { columnMetadata: prior.columnMetadata }
			: {}),
		...(prior.outputKeyMap !== undefined
			? { outputKeyMap: prior.outputKeyMap }
			: {}),
		...(prior.hydrationPlan !== undefined
			? { hydrationPlan: prior.hydrationPlan }
			: {}),
		// An answer is about the SQL and its values, such as the value of a limit.
		...(prior.answers !== undefined &&
			prior.sql === patch.sql &&
			prior.parameters.length === patch.parameters.length &&
			prior.parameters.every((value, index) =>
				Object.is(value, patch.parameters[index]),
			) && { answers: prior.answers }),
	});
	compiledQueryRegistry.add(query);
	const rebuilt = query as CompiledQuery<T>;
	if (unnamedQueries.has(prior)) unnamedQueries.add(rebuilt);
	return rebuilt;
}

export function isCompiledQuery(x: unknown): boolean {
	return typeof x === 'object' && x !== null && compiledQueryRegistry.has(x);
}

export function assertCompiledQuery(x: unknown): asserts x is CompiledQuery {
	if (!isCompiledQuery(x)) {
		throw new Error(COMPILED_QUERY_ASSERTION_MESSAGE);
	}
}
