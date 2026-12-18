import type { Connection, PoolClient, Query, QueryResultRow } from 'pg';
import {
	type ArrayInputCheck,
	applyArrayInputCheck,
	type DescribedInputType,
} from './native-array-input.js';

const nativeArrayTypes = `SELECT pg_catalog.json_agg(t.oid::pg_catalog.int8)
FROM pg_catalog.pg_type AS t
WHERE t.typsubscript OPERATOR(pg_catalog.=) 'pg_catalog.array_subscript_handler'::pg_catalog.regproc`;

const candidateInputTypes = `WITH RECURSIVE resolved(input_oid, oid, typbasetype, typsubscript) AS (
	SELECT t.oid, t.oid, t.typbasetype, t.typsubscript
	FROM pg_catalog.unnest($1::pg_catalog.oid[]) AS wanted(oid)
	JOIN pg_catalog.pg_type AS t ON t.oid OPERATOR(pg_catalog.=) wanted.oid
	UNION ALL
	SELECT r.input_oid, t.oid, t.typbasetype, t.typsubscript
	FROM resolved AS r
	JOIN pg_catalog.pg_type AS t ON t.oid OPERATOR(pg_catalog.=) r.typbasetype
)
SELECT pg_catalog.json_agg(pg_catalog.json_build_array(input_oid::pg_catalog.int8,
	CASE
		WHEN oid OPERATOR(pg_catalog.=) 'pg_catalog.json'::pg_catalog.regtype OR
		     oid OPERATOR(pg_catalog.=) 'pg_catalog.jsonb'::pg_catalog.regtype THEN 'json'
		WHEN typsubscript OPERATOR(pg_catalog.=) 'pg_catalog.array_subscript_handler'::pg_catalog.regproc THEN 'array'
		ELSE 'scalar'
	END,
	oid OPERATOR(pg_catalog.=) input_oid))
FROM resolved WHERE typbasetype OPERATOR(pg_catalog.=) 0::pg_catalog.oid`;

function sendTypeLookup(
	connection: Connection,
	candidates?: ReadonlySet<number>,
): void {
	const text =
		candidates === undefined ? nativeArrayTypes : candidateInputTypes;
	const values =
		candidates === undefined ? [] : [`{${[...candidates].join(',')}}`];
	connection.parse({ text, name: '', types: [] }, false);
	connection.bind({ portal: '', statement: '', values }, false);
	connection.describe({ type: 'P', name: '' }, false);
	connection.execute({ portal: '' }, false);
}

function candidateTypes(result: string): Map<number, DescribedInputType> {
	const types = new Map<number, DescribedInputType>();
	const rows: unknown = JSON.parse(result);
	if (Array.isArray(rows)) {
		for (const [oid, base, direct] of rows as [number, unknown, unknown][]) {
			if (
				Number.isInteger(oid) &&
				(base === 'array' || base === 'json' || base === 'scalar') &&
				typeof direct === 'boolean'
			)
				types.set(oid, { base, direct });
		}
	}
	return types;
}

// pg's Submittable API exposes the connection. Query's message handlers are
// dispatched on that same active query, including the final result's parsers.
type QueryLifecycle<T extends QueryResultRow> = Query<T> & {
	text: string;
	types: number[];
	values: unknown[];
	handleRowDescription(message: unknown): void;
	handleDataRow(message: { readonly fields: readonly (string | null)[] }): void;
	handleCommandComplete(message: unknown, connection: Connection): void;
	handleError(error: Error, connection: Connection): void;
	handleReadyForQuery(connection: Connection): void;
};

type PipelineClient = PoolClient & {
	pipeline?: boolean;
	_queryQueue: unknown[];
	_pulsePipelinedQueryQueue(): void;
};

/**
 * Allow pg to track responses already on the wire, but hold later
 * submissions until this query has queued its final Sync.
 */
function holdPipeline(
	client: PoolClient,
	connection: Connection,
): (() => void) | undefined {
	const runtime = client as PipelineClient;
	if (!runtime.pipeline) return undefined;
	const pulse = runtime._pulsePipelinedQueryQueue;
	const pending = runtime._queryQueue;
	runtime._queryQueue = [];
	let suspended = true;
	const restorePending = () => {
		if (!suspended) return;
		suspended = false;
		pending.push(...runtime._queryQueue);
		runtime._queryQueue = pending;
	};
	// submit() runs inside pg's active queue loop. Return an empty queue to
	// that call, then restore waiting entries before any asynchronous work.
	queueMicrotask(restorePending);
	runtime._pulsePipelinedQueryQueue = () => {
		const waiting = runtime._queryQueue;
		runtime._queryQueue = [];
		try {
			pulse.call(runtime);
		} finally {
			waiting.push(...runtime._queryQueue);
			runtime._queryQueue = waiting;
		}
	};
	return () => {
		restorePending();
		runtime._pulsePipelinedQueryQueue = pulse;
		if (connection.stream.writable) pulse.call(runtime);
	};
}

/** Run one Describe exchange before the one execution of the statement. */
export function describeArrayInput<T extends QueryResultRow>(
	client: PoolClient,
	statement: Query<T>,
	check: ArrayInputCheck,
	recordSql?: (sql: string) => void,
): void {
	const query = statement as QueryLifecycle<T>;
	const originalSql = query.text;
	const submit = query.submit.bind(query);
	const describe = query.handleRowDescription.bind(query);
	const data = query.handleDataRow.bind(query);
	const complete = query.handleCommandComplete.bind(query);
	const error = query.handleError.bind(query);
	const ready = query.handleReadyForQuery.bind(query);
	let discovering = false;
	let resumePipeline: (() => void) | undefined;
	let parameterTypes: number[] | undefined;
	let typeList: string | null | undefined;
	let localFailure: Error | undefined;
	let lookupSubmitted = false;
	let submittingFinal = false;
	let receive: (message: { readonly dataTypeIDs: number[] }) => void;
	const targeted = check.sites.some((site) => 'assignment' in site);

	query.submit = (connection) => {
		discovering = true;
		resumePipeline = holdPipeline(client, connection);
		receive = ({ dataTypeIDs }) => {
			parameterTypes = dataTypeIDs;
			if (!targeted) return;
			try {
				const candidates = new Set<number>();
				for (const { parameter } of check.sites) {
					const oid = dataTypeIDs[parameter - 1];
					if (oid === undefined || !Number.isInteger(oid) || oid <= 0)
						throw new Error(
							'Missing PostgreSQL type for an array input argument.',
						);
					candidates.add(oid);
				}
				connection.stream.cork();
				try {
					sendTypeLookup(connection, candidates);
					lookupSubmitted = true;
					connection.flush();
				} finally {
					connection.stream.uncork();
				}
			} catch (cause) {
				discovering = false;
				localFailure =
					cause instanceof Error ? cause : new Error(String(cause));
				if (connection.stream.writable) connection.sync();
				resumePipeline?.();
			}
		};
		connection.once('parameterDescription', receive);
		connection.stream.cork();
		try {
			// Both statements are unnamed, including through transaction pooling.
			recordSql?.(originalSql);
			connection.parse({ text: originalSql, name: '', types: [] }, false);
			connection.describe({ type: 'S', name: '' }, false);
			if (!targeted) {
				sendTypeLookup(connection);
				lookupSubmitted = true;
			}
			// Flush leaves the server's transaction open until the final Sync.
			connection.flush();
		} catch (cause) {
			connection.removeListener('parameterDescription', receive);
			discovering = false;
			const failure = cause instanceof Error ? cause : new Error(String(cause));
			if (!connection.stream.writable) {
				if (resumePipeline !== undefined) queueMicrotask(resumePipeline);
				return failure;
			}
			localFailure = failure;
			connection.sync();
			if (resumePipeline !== undefined) queueMicrotask(resumePipeline);
		} finally {
			connection.stream.uncork();
		}
	};
	query.handleRowDescription = (message) => {
		if (!discovering) describe(message);
	};
	query.handleDataRow = (message) => {
		if (discovering) typeList = message.fields[0];
		else data(message);
	};
	query.handleCommandComplete = (message, connection) => {
		if (!discovering) {
			complete(message, connection);
			return;
		}
		discovering = false;
		connection.removeListener('parameterDescription', receive);
		try {
			if (parameterTypes === undefined || typeof typeList !== 'string')
				throw new Error(
					'PostgreSQL did not describe the array input parameters.',
				);
			const types = targeted ? candidateTypes(typeList) : undefined;
			const arrays = targeted
				? undefined
				: new Set<number>(JSON.parse(typeList) as number[]);
			const resolved = applyArrayInputCheck(
				originalSql,
				check,
				parameterTypes,
				(oid) =>
					types === undefined
						? { base: arrays?.has(oid) ? 'array' : 'scalar', direct: true }
						: types.get(oid),
				query.values,
			);
			query.text = resolved.sql;
			query.values = resolved.values;
			// Query reads this for Parse. Its Result keeps the original row parsers.
			query.types = parameterTypes;
			recordSql?.(resolved.sql);
			submittingFinal = recordSql !== undefined;
			const refusal = submit(connection) as Error | undefined;
			if (refusal) throw refusal;
		} catch (cause) {
			recordSql?.(originalSql);
			localFailure = cause instanceof Error ? cause : new Error(String(cause));
			connection.sync();
		} finally {
			submittingFinal = false;
			resumePipeline?.();
		}
	};
	query.handleError = (failure, connection) => {
		// A local Bind serialization failure can call this handler inside submit.
		if (submittingFinal) recordSql?.(originalSql);
		if (discovering) {
			if (parameterTypes !== undefined && lookupSubmitted)
				recordSql?.(targeted ? candidateInputTypes : nativeArrayTypes);
			discovering = false;
			connection.removeListener('parameterDescription', receive);
			if (connection.stream.writable) connection.sync();
			resumePipeline?.();
		}
		error(failure, connection);
	};
	query.handleReadyForQuery = (connection) => {
		if (localFailure !== undefined) error(localFailure, connection);
		else ready(connection);
	};
}
