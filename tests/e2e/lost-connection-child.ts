/**
 * Loses the PostgreSQL connection of a pool client while dbsp holds it, then
 * prints what the caller received. Runs in its own process: an `error` event
 * without a listener ends Node.
 */
import { setTimeout } from 'node:timers/promises';
import {
	acquirePgTransitionClient,
	createPgAdapter,
	createPgPhysicalModel,
	migratePg,
	type PgAdapter,
	type PgApplicationStepTx,
	withGeneratedPostconditionSession,
	withPgTransitionRunLock,
} from '@dbsp/adapter-pgsql';
import { schema as defineSchema } from '@dbsp/core';
import {
	acquireExclusiveTransitionLease,
	planOperationSession,
} from '@dbsp/core/internal';
import pg from 'pg';
import { executeDdl } from '../../packages/cli/src/ddl-executor.js';
import { createDbConnection } from '../../packages/cli/src/repl/db-connection.js';

const connectionString = process.env.DATABASE_URL;
const [scenario, target = 'public'] = process.argv.slice(2);
const admin = new pg.Client({ connectionString });
await admin.connect();

const clients: pg.PoolClient[] = [];
let clientsLeft: number | undefined;
let usable: unknown;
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
	await admin.query('SELECT pg_catalog.pg_terminate_backend($1::integer)', [
		(client as unknown as { processID: number }).processID,
	]);
	await ended;
}

async function expire(): Promise<void> {
	await connectionEnd(clients.at(-1) as pg.PoolClient);
}

const adapter = createPgAdapter(pool) as PgAdapter;
const sleep = 'SELECT pg_catalog.pg_sleep(30)';
const endsItsSession =
	'SELECT pg_catalog.pg_terminate_backend(pg_catalog.pg_backend_pid())';
const threeRows = [
	'SELECT pg_catalog.generate_series(1, 3) AS n',
	[],
	{ chunkSize: 1 },
] satisfies Parameters<PgAdapter['streamRaw']>;
const limitedRows = [
	threeRows[0],
	[],
	{ chunkSize: 1, statementTimeoutMs: 60_000 },
] satisfies Parameters<PgAdapter['streamRaw']>;
const applicationFailure = new Error('application failure');

/** Waits until PostgreSQL runs `pg_sleep()` for the client dbsp holds. */
async function sleeping(): Promise<void> {
	const { processID } = clients.at(-1) as unknown as { processID: number };
	for (let attempt = 0; attempt < 200; attempt++) {
		const { rowCount } = await admin.query(
			"SELECT FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND wait_event = 'PgSleep'",
			[processID],
		);
		if (rowCount) return;
		await setTimeout(50);
	}
	throw new Error('PostgreSQL never ran the statement');
}

/** Fails when the caller is told before a callback that still works has ended. */
async function untilTheEnd(
	call: (work: () => Promise<void>) => Promise<unknown>,
	end: () => Promise<void> = lose,
): Promise<unknown> {
	let ended = false;
	try {
		return await call(async () => {
			await end();
			await setTimeout(200);
			ended = true;
		});
	} catch (error) {
		if (!ended) throw new Error('Rejected while the callback was working');
		throw error;
	}
}
/** Ends the backend while the statement of the callback is running. */
async function loseDuring(statement: Promise<unknown>): Promise<unknown> {
	const [losing, result] = await Promise.allSettled([
		sleeping().then(() => lose()),
		statement,
	]);
	if (losing.status === 'rejected') throw losing.reason;
	if (result.status === 'rejected') throw result.reason;
	return result.value;
}

/** Loses the connection of a prompt, then reports on the pool of that prompt. */
async function atThePrompt(
	use: (
		connection: Awaited<ReturnType<typeof createDbConnection>>,
	) => Promise<unknown>,
): Promise<unknown> {
	const connection = await createDbConnection(connectionString as string);
	connection.getPool().on('acquire', (client) => clients.push(client));
	try {
		return await use(connection);
	} finally {
		clientsLeft = connection.getPool().totalCount;
		usable = (await connection.executeRaw('SELECT 7 AS value')).rows[0]?.value;
		await connection.close();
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
	'transaction, end': () => untilTheEnd((work) => adapter.transaction(work)),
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
				losing = sleeping().then(() => lose());
			});
		} finally {
			await losing;
		}
	},
	'transaction, error of the callback': () =>
		adapter.transaction(async () => {
			await lose();
			throw applicationFailure;
		}),
	'nested transaction': () =>
		adapter.transaction((tx) => tx.transaction(() => lose())),
	'nested transaction, error of the callback': () =>
		adapter.transaction((tx) =>
			tx.transaction(async () => {
				await lose();
				throw applicationFailure;
			}),
		),
	'nested transaction, outer callback goes on': () =>
		untilTheEnd(
			(work) =>
				adapter.transaction(
					async (tx) => {
						await tx
							.transaction(async () => {
								await lose();
								throw applicationFailure;
							})
							.catch(() => {});
						await work();
					},
					{ transactionTimeoutMs: 20_000 },
				),
			async () => {},
		),
	'idle limit, end': () =>
		untilTheEnd((work) => adapter.transaction(work), expire),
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
			const employees = `"${target}"."pinned_employees"`;
			await pinned.executeRaw(`CREATE TABLE ${employees} (id integer)`);
			const rows = await pinned.executeRaw(
				`INSERT INTO ${employees} VALUES (1) RETURNING id`,
			);
			await lose();
			const saved = await admin.query(`SELECT id FROM ${employees}`);
			return { rows, saved: saved.rows };
		}),
	'pinned, running statement': () =>
		adapter.withPinnedConnection((pinned) =>
			loseDuring(pinned.executeRaw(sleep)),
		),
	// The client goes back on PostgreSQL's reply, before the socket closes.
	'pinned, statement that ends the session': () =>
		adapter.withPinnedConnection((pinned) => pinned.executeRaw(endsItsSession)),
	'pinned, stream': () =>
		adapter.withPinnedConnection(async (pinned) => {
			for await (const _ of (pinned as PgAdapter).streamRaw(...threeRows))
				await lose();
		}),
	'pinned, stream, early break': () =>
		adapter.withPinnedConnection(async (pinned) => {
			for await (const _ of (pinned as PgAdapter).streamRaw(...threeRows)) {
				await lose();
				break;
			}
		}),
	'pinned, stream, error of the callback': () =>
		adapter.withPinnedConnection(async (pinned) => {
			for await (const _ of (pinned as PgAdapter).streamRaw(...threeRows)) {
				await lose();
				throw applicationFailure;
			}
		}),
	'transaction, stream': () =>
		adapter.transaction(async (tx) => {
			for await (const _ of (tx as PgAdapter).streamRaw(...threeRows))
				await lose();
		}),
	'transaction, stream, early break': () =>
		adapter.transaction(async (tx) => {
			for await (const _ of (tx as PgAdapter).streamRaw(...threeRows)) {
				await lose();
				break;
			}
		}),
	'transaction, stream with a limit': () =>
		adapter.transaction(async (tx) => {
			for await (const _ of (tx as PgAdapter).streamRaw(...limitedRows))
				await lose();
		}),
	'transaction, stream with a limit, early break': () =>
		adapter.transaction(async (tx) => {
			for await (const _ of (tx as PgAdapter).streamRaw(...limitedRows)) {
				await lose();
				break;
			}
		}),
	'transaction, running fetch with a limit': () =>
		adapter.transaction(async (tx) => {
			const rows = (tx as PgAdapter).streamRaw(sleep, [], limitedRows[2]);
			await loseDuring(rows.next());
		}),
	'pinned, introspection': () =>
		adapter.withPinnedConnection(async (pinned) => {
			const client = clients.at(-1) as pg.PoolClient;
			const query = client.query.bind(client) as (
				...args: unknown[]
			) => Promise<unknown>;
			client.query = ((sql: unknown, ...args: unknown[]) => {
				if (
					typeof sql !== 'string' ||
					!sql.includes('AS is_generated_sequence_default')
				)
					return query(sql, ...args);
				client.query = query as typeof client.query;
				return loseDuring(query(sleep));
			}) as typeof client.query;
			return (pinned as PgAdapter).introspect({ schema: target });
		}),
	'transaction, running fetch': () =>
		adapter.transaction(async (tx) => {
			const rows = (tx as PgAdapter).streamRaw(sleep);
			await loseDuring(rows.next());
		}),
	'transaction, second call': () =>
		adapter.transaction(async (tx) => {
			await lose();
			await tx.executeRaw('SELECT 1').catch(() => {});
			return tx.executeRaw('SELECT 1');
		}),
	'advisory lock': () =>
		untilTheEnd((work) => adapter.withAdvisoryLock(1789n, work)),
	'advisory lock, error of the callback': () =>
		adapter.withAdvisoryLock(1789n, async () => {
			await lose();
			throw applicationFailure;
		}),
	'scratch scope': () => adapter.withScratchScope(() => lose()),
	'nested scratch scope': () =>
		adapter.transaction((tx) =>
			(tx as PgAdapter).withScratchScope(() => lose()),
		),
	'nested scratch scope, error of the callback': () =>
		adapter.transaction((tx) =>
			(tx as PgAdapter).withScratchScope(async () => {
				await lose();
				throw applicationFailure;
			}),
		),
	stream: async () => {
		for await (const _ of adapter.streamRaw(...threeRows)) await lose();
	},
	'stream, early break': async () => {
		for await (const _ of adapter.streamRaw(...threeRows)) {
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
	// PostgreSQL's reason must outlive the statement that received it.
	'run lock, call after its session ended': () =>
		withPgTransitionRunLock(pool, 'run-1', async (target) => {
			const { session } = await acquireExclusiveTransitionLease(target);
			await session.query(endsItsSession).catch(() => {});
			return session.query('SELECT 1');
		}),
	'run lock, operation that ends the session': () =>
		withPgTransitionRunLock(pool, 'run-1', async (target) => {
			const { session } = await acquireExclusiveTransitionLease(target);
			return planOperationSession(session).query(endsItsSession);
		}),
	'transition client, call after its session ended': async () => {
		const lease = await acquirePgTransitionClient(pool);
		try {
			await lease.query(endsItsSession).catch(() => {});
			return await lease.query('SELECT 1');
		} finally {
			await lease.release();
		}
	},
	'postcondition check, next call': () =>
		withGeneratedPostconditionSession(pool, async (session) => {
			await lose();
			return session.query('SELECT 1');
		}),
	'run lock, end': () =>
		withPgTransitionRunLock(pool, 'run-1', async () => {
			await lose();
			return 'done';
		}),
	'application step, next call': () =>
		applicationStep(async (tx) => {
			await lose();
			await tx.query('SELECT 1');
		}),
	'application step, end': () => untilTheEnd((work) => applicationStep(work)),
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
	'REPL transaction': () =>
		atThePrompt(async (connection) => {
			await connection.beginTransaction();
			await lose();
			await connection.commitTransaction();
		}),
	'REPL transaction, next statement': () =>
		atThePrompt(async (connection) => {
			await connection.beginTransaction();
			await lose();
			const { error } = await connection.executeRaw('SELECT 1');
			await connection.rollbackTransaction().catch(() => {});
			return error;
		}),
	'REPL at the prompt': () =>
		atThePrompt(async (connection) => {
			await connection.ping();
			await lose();
		}),
};

const run = scenarios[scenario ?? ''];
if (!run) throw new Error(`Unknown scenario ${scenario}`);
const outcome = await run().then(
	(value) => ({ value: value ?? null }),
	(error: unknown) => {
		if (error === applicationFailure) return { own: true };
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
clientsLeft ??= pool.totalCount;
usable ??= (await pool.query('SELECT 7 AS value')).rows[0]?.value;
console.log(JSON.stringify({ outcome, clientsLeft, usable }));
await pool.end();
await admin.end();
