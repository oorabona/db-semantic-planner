/**
 * Loses the PostgreSQL connection of a pool client while dbsp holds it, then
 * prints what the caller received. Runs in its own process: an `error` event
 * without a listener ends Node.
 */
import {
	createPgAdapter,
	createPgPhysicalModel,
	migratePg,
	type PgAdapter,
	type PgApplicationStepTx,
	withPgTransitionRunLock,
} from '@dbsp/adapter-pgsql';
import { schema as defineSchema } from '@dbsp/core';
import { acquireExclusiveTransitionLease } from '@dbsp/core/internal';
import pg from 'pg';
import { executeDdl } from '../../packages/cli/src/ddl-executor.js';
import { createDbConnection } from '../../packages/cli/src/repl/db-connection.js';

const connectionString = process.env.DATABASE_URL;
const [scenario, target = 'public'] = process.argv.slice(2);
const admin = new pg.Client({ connectionString });
await admin.connect();

const clients: pg.PoolClient[] = [];
const pool = new pg.Pool({
	connectionString,
	max: 1,
	...(scenario?.startsWith('idle limit')
		? { options: '-c idle_in_transaction_session_timeout=200' }
		: {}),
});
pool.on('connect', (client) => clients.push(client));

/** `events.once()` would add the `error` listener this file looks for. */
function connectionEnd(client: pg.PoolClient): Promise<void> {
	return new Promise((resolve) => client.once('end', () => resolve()));
}

/** Ends the backend, then waits until the driver has seen the connection end. */
async function lose(client = clients.at(-1)): Promise<void> {
	if (!client) throw new Error('No client was checked out');
	const ended = connectionEnd(client);
	await admin.query('SELECT pg_catalog.pg_terminate_backend($1)', [
		(client as unknown as { processID: number }).processID,
	]);
	await ended;
}

async function expire(): Promise<void> {
	await connectionEnd(clients.at(-1) as pg.PoolClient);
}

const adapter = createPgAdapter(pool) as PgAdapter;
const sleep = 'SELECT pg_catalog.pg_sleep(30)';
/** Ends the backend while the statement of the callback is running. */
async function loseDuring(statement: Promise<unknown>): Promise<unknown> {
	const [, result] = await Promise.allSettled([lose(), statement]);
	if (result.status === 'rejected') throw result.reason;
	return result.value;
}

/** Ends the backend once its COMMIT is running. */
async function loseDuringCommit(): Promise<void> {
	const { processID } = clients.at(-1) as unknown as { processID: number };
	for (;;) {
		const { rowCount } = await admin.query(
			"SELECT FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND state = 'active' AND query = 'COMMIT'",
			[processID],
		);
		if (rowCount) return lose();
	}
}

function applicationStep(apply: (tx: PgApplicationStepTx) => Promise<void>) {
	return migratePg(
		pool,
		{
			physical: createPgPhysicalModel({
				mode: 'logical',
				model: defineSchema({ employees: { id: 'integer' } }).model,
				schema: target,
			}),
			steps: [
				{
					kind: 'once',
					phase: 'before-generated-ddl',
					id: 'wait',
					digest: 'v1',
					apply,
				},
			],
		},
		{ initialize: 'pristine' },
	);
}

const scenarios: Record<string, () => Promise<unknown>> = {
	'transaction, next call': () =>
		adapter.transaction(async (tx) => {
			await lose();
			return tx.executeRaw('SELECT 1');
		}),
	'transaction, end': () => adapter.transaction(() => lose()),
	'transaction, running statement': () =>
		adapter.transaction((tx) => loseDuring(tx.executeRaw(sleep))),
	'transaction, running commit': async () => {
		let losing: Promise<void> | undefined;
		try {
			return await adapter.transaction(async (tx) => {
				for (const sql of [
					'CREATE TEMP TABLE employees (id integer)',
					'CREATE FUNCTION pg_temp.wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.pg_sleep(30); RETURN NULL; END $$',
					'CREATE CONSTRAINT TRIGGER wait AFTER INSERT ON pg_temp.employees DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pg_temp.wait()',
					'INSERT INTO pg_temp.employees VALUES (1)',
				])
					await tx.executeRaw(sql);
				losing = loseDuringCommit();
			});
		} finally {
			await losing;
		}
	},
	'transaction, error of the callback': () =>
		adapter.transaction(async () => {
			await lose();
			throw new Error('application failure');
		}),
	'nested transaction': () =>
		adapter.transaction((tx) => tx.transaction(() => lose())),
	'nested transaction, error of the callback': () =>
		adapter.transaction((tx) =>
			tx.transaction(async () => {
				await lose();
				throw new Error('application failure');
			}),
		),
	'idle limit, end': () => adapter.transaction(() => expire()),
	'idle limit, next call': () =>
		adapter.transaction(async (tx) => {
			await expire();
			return tx.executeRaw('SELECT 1');
		}),
	'pinned, next call': () =>
		adapter.withPinnedConnection(async (pinned) => {
			await lose();
			return pinned.executeRaw('SELECT 1');
		}),
	'pinned, end': () =>
		adapter.withPinnedConnection(async (pinned) => {
			const rows = await pinned.executeRaw('SELECT 1 AS n');
			await lose();
			return rows;
		}),
	'pinned, running statement': () =>
		adapter.withPinnedConnection((pinned) =>
			loseDuring(pinned.executeRaw(sleep)),
		),
	// The client goes back on PostgreSQL's reply, before the socket closes.
	'pinned, statement that ends the session': () =>
		adapter.withPinnedConnection((pinned) =>
			pinned.executeRaw(
				'SELECT pg_catalog.pg_terminate_backend(pg_catalog.pg_backend_pid())',
			),
		),
	'pinned, introspection': () =>
		adapter.withPinnedConnection(async (pinned) => {
			const client = clients.at(-1) as pg.PoolClient;
			const query = client.query.bind(client) as (
				...args: unknown[]
			) => Promise<unknown>;
			client.query = ((sql: unknown, ...args: unknown[]) => {
				if (typeof sql !== 'string' || !sql.includes('information_schema'))
					return query(sql, ...args);
				client.query = query as typeof client.query;
				return loseDuring(query(sleep));
			}) as typeof client.query;
			return (pinned as PgAdapter).introspect({ schema: target });
		}),
	'advisory lock': () => adapter.withAdvisoryLock(1789n, () => lose()),
	'advisory lock, error of the callback': () =>
		adapter.withAdvisoryLock(1789n, async () => {
			await lose();
			throw new Error('application failure');
		}),
	'scratch scope': () => adapter.withScratchScope(() => lose()),
	stream: async () => {
		for await (const _ of adapter.streamRaw(
			'SELECT pg_catalog.generate_series(1, 10) AS n',
			[],
			{ chunkSize: 1 },
		))
			await lose();
	},
	'stream, early break': async () => {
		for await (const _ of adapter.streamRaw(
			'SELECT pg_catalog.generate_series(1, 10) AS n',
			[],
			{ chunkSize: 1 },
		)) {
			await lose();
			break;
		}
	},
	'run lock, next call': () =>
		withPgTransitionRunLock(pool, 'run-1', async (target) => {
			const lease = await acquireExclusiveTransitionLease(target);
			await lose();
			return lease.session.query('SELECT 1');
		}),
	'run lock, end': () => withPgTransitionRunLock(pool, 'run-1', () => lose()),
	'application step, next call': () =>
		applicationStep(async (tx) => {
			await lose();
			await tx.query('SELECT 1');
		}),
	'application step, end': () => applicationStep(() => lose()),
	'DDL executor': () =>
		executeDdl(
			{
				connect: async () => {
					const client = await pool.connect();
					const query = client.query.bind(client) as (
						sql: string,
					) => Promise<unknown>;
					client.query = ((sql: string) =>
						sql === sleep
							? loseDuring(query(sql))
							: query(sql)) as typeof client.query;
					return client;
				},
			} as unknown as pg.Pool,
			[sleep],
		),
	'REPL transaction': async () => {
		const connection = await createDbConnection(connectionString as string);
		connection.getPool().on('acquire', (client) => clients.push(client));
		await connection.beginTransaction();
		await lose();
		const failure = await connection.commitTransaction().catch((e) => e);
		if (!(await connection.ping())) throw new Error('The REPL stayed broken');
		await connection.close();
		throw failure;
	},
	'REPL at the prompt': async () => {
		const connection = await createDbConnection(connectionString as string);
		connection.getPool().on('acquire', (client) => clients.push(client));
		await connection.ping();
		await lose();
		if (!(await connection.ping())) throw new Error('The REPL stayed broken');
		await connection.close();
		return 'usable';
	},
};

const run = scenarios[scenario ?? ''];
if (!run) throw new Error(`Unknown scenario ${scenario}`);
const outcome = await run().then(
	(value) => ({ value: value ?? null }),
	(error: unknown) => {
		const chain: { message: string; code?: string }[] = [];
		for (
			let current = error as Error & { code?: string };
			current instanceof Error;
			current = current.cause as Error & { code?: string }
		)
			chain.push({
				message: current.message,
				...(current.code === undefined ? {} : { code: current.code }),
			});
		return { chain };
	},
);
const clientsLeft = pool.totalCount;
const usable = (await pool.query<{ value: number }>('SELECT 7 AS value'))
	.rows[0]?.value;
console.log(JSON.stringify({ outcome, clientsLeft, usable }));
await pool.end();
await admin.end();
