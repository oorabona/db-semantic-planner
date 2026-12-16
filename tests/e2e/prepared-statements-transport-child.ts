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
if (dropSocket) {
	pool.once('connect', (client) => {
		process.once('message', () => {
			const transport = client as unknown as {
				connection: { stream: { destroy(): void } };
			};
			transport.connection.stream.destroy();
		});
	});
}
const adapter = createPgAdapter(pool, { preparedStatements: true });
const compiled = (value: boolean) =>
	projectionlessCompiledQuery(
		{
			sql: 'SELECT pg_sleep(30) WHERE $1::boolean',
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
