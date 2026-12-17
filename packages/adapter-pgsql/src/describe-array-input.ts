import type { Connection, Query, QueryResultRow } from 'pg';
import {
	type ArrayInputCheck,
	applyArrayInputCheck,
} from './native-array-input.js';

const nativeArrayTypes = `SELECT pg_catalog.json_agg(t.oid::pg_catalog.int8)
FROM pg_catalog.pg_type AS t
WHERE t.typsubscript OPERATOR(pg_catalog.=) 'pg_catalog.array_subscript_handler'::pg_catalog.regproc`;

// pg's Submittable API exposes the connection. Query's message handlers are
// dispatched on that same active query, including the final result's parsers.
type QueryLifecycle<T extends QueryResultRow> = Query<T> & {
	text: string;
	types: number[];
	handleRowDescription(message: unknown): void;
	handleDataRow(message: { readonly fields: readonly (string | null)[] }): void;
	handleCommandComplete(message: unknown, connection: Connection): void;
	handleError(error: Error, connection: Connection): void;
	handleReadyForQuery(connection: Connection): void;
};

/** Run one Describe exchange before the one execution of the statement. */
export function describeArrayInput<T extends QueryResultRow>(
	statement: Query<T>,
	check: ArrayInputCheck,
): void {
	const query = statement as QueryLifecycle<T>;
	const originalSql = query.text;
	const submit = query.submit.bind(query);
	const describe = query.handleRowDescription.bind(query);
	const data = query.handleDataRow.bind(query);
	const complete = query.handleCommandComplete.bind(query);
	const error = query.handleError.bind(query);
	const ready = query.handleReadyForQuery.bind(query);
	let discovering = true;
	let parameterTypes: number[] | undefined;
	let typeList: string | null | undefined;
	let localFailure: Error | undefined;
	const receive = (message: { readonly dataTypeIDs: number[] }) => {
		parameterTypes = message.dataTypeIDs;
	};

	query.submit = (connection) => {
		connection.on('parameterDescription', receive);
		connection.stream.cork();
		try {
			// Both statements are unnamed, including through transaction pooling.
			connection.parse({ text: originalSql, name: '', types: [] }, false);
			connection.describe({ type: 'S', name: '' }, false);
			connection.parse({ text: nativeArrayTypes, name: '', types: [] }, false);
			connection.bind({ portal: '', statement: '', values: [] }, false);
			connection.describe({ type: 'P', name: '' }, false);
			connection.execute({ portal: '' }, false);
			// Flush leaves the server's transaction open until the final Sync.
			connection.flush();
		} catch (cause) {
			connection.removeListener('parameterDescription', receive);
			discovering = false;
			const failure = cause instanceof Error ? cause : new Error(String(cause));
			if (!connection.stream.writable) return failure;
			localFailure = failure;
			connection.sync();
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
			const arrayTypes = new Set<number>(JSON.parse(typeList) as number[]);
			query.text = applyArrayInputCheck(
				originalSql,
				check,
				parameterTypes,
				arrayTypes,
			);
			// Query reads this for Parse. Its Result keeps the original row parsers.
			query.types = parameterTypes;
			const refusal = submit(connection) as Error | undefined;
			if (refusal) throw refusal;
		} catch (cause) {
			localFailure = cause instanceof Error ? cause : new Error(String(cause));
			connection.sync();
		}
	};
	query.handleError = (failure, connection) => {
		if (discovering) {
			discovering = false;
			connection.removeListener('parameterDescription', receive);
			if (connection.stream.writable) connection.sync();
		}
		error(failure, connection);
	};
	query.handleReadyForQuery = (connection) => {
		if (localFailure !== undefined) error(localFailure, connection);
		else ready(connection);
	};
}
