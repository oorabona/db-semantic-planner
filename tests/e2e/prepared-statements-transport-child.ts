import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { projectionlessCompiledQuery } from '@dbsp/types/adapter-sdk';
import { Pool } from 'pg';

const pool = new Pool({
	connectionString: process.env.DATABASE_URL,
	max: 1,
	application_name: process.env.DBSP_APPLICATION_NAME,
	...(process.env.DBSP_DROP_SOCKET === 'true' && { binary: true }),
});
pool.on('error', () => {});
const dropSocket = process.env.DBSP_DROP_SOCKET === 'true';
const pendingSql = 'SELECT pg_sleep(30) WHERE $1::boolean';
if (dropSocket) {
	pool.once('connect', (client) => {
		const monitored = client as unknown as {
			query: (...args: unknown[]) => unknown;
			connection: { stream: { destroy(): void } };
		};
		const originalQuery = monitored.query;
		monitored.query = function (...args) {
			const input = args[0] as
				| {
						text?: string;
						name?: string;
						_rowMode?: string;
						values?: unknown[];
				  }
				| undefined;
			if (input?.text === pendingSql && input.values?.[0] === true)
				console.log(
					`pending-submission:${JSON.stringify({
						name: input.name ?? null,
						rowMode: input._rowMode ?? null,
					})}`,
				);
			return originalQuery.apply(this, args);
		};
		process.once('message', () => {
			monitored.connection.stream.destroy();
		});
	});
}
const adapter = createPgAdapter(pool, { preparedStatements: true });
const compiled = (value: boolean) =>
	projectionlessCompiledQuery(
		{
			sql: pendingSql,
			parameters: [value],
		},
		'prepared-statements-transport-child',
	);

await adapter.execute(compiled(false));
await adapter.execute(compiled(false));
try {
	console.log('ready-for-termination');
	await adapter.execute(compiled(true));
	console.error('pending named query unexpectedly resolved');
	process.exitCode = 1;
} catch (error) {
	console.log(
		'named-query-rejected:' +
			(error && typeof error === 'object' && 'code' in error
				? error.code
				: 'unknown'),
	);
	if (dropSocket) {
		if (
			!(error instanceof Error) ||
			error.message !== 'Connection terminated unexpectedly'
		)
			throw error;
		const replacement = projectionlessCompiledQuery(
			{ sql: 'SELECT $1::int AS value', parameters: [7] },
			'prepared-statements-transport-child',
		);
		console.log(
			`replacement:${JSON.stringify(await adapter.execute(replacement))}`,
		);
	}
} finally {
	if (dropSocket) process.disconnect?.();
	await pool.end();
}
