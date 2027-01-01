/** What a caller sees when PostgreSQL ends a connection dbsp took from a pool. */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	acquirePgTransitionClient,
	createPgAdapter,
	createPgPhysicalModel,
	migratePg,
	type PgAdapter,
	runPgReinitializePreflight,
	withGeneratedPostconditionSession,
	withPgTransitionRunLock,
} from '@dbsp/adapter-pgsql';
import {
	readPgLedgerReservationsForPair,
	recoverPgOutcomeClaim,
} from '@dbsp/adapter-pgsql/internal';
import { createOrm, schema } from '@dbsp/core';
import { acquireExclusiveTransitionLease } from '@dbsp/core/internal';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeDdl } from '../../packages/cli/src/ddl-executor.js';
import { createSchema, dropSchema, getTestPool } from './testkit/index.js';

const SCHEMA = 'lost_connection_e2e';
const MIGRATED = 'lost_connection_migrated_e2e';
const CHILD = fileURLToPath(
	new URL('./lost-connection-child.ts', import.meta.url),
);

type Report = {
	readonly outcome: unknown;
	readonly clientsLeft: number;
	readonly usable: number;
};

/** A process of its own shows whether Node survives. */
async function run(
	scenario: string,
): Promise<{ code: unknown; report?: Report; stderr?: string }> {
	const { code, output } = await new Promise<{
		code: unknown;
		output: string;
	}>((resolve) => {
		execFile(
			process.execPath,
			['--import', 'tsx', CHILD, scenario, SCHEMA],
			{ encoding: 'utf8', timeout: 40_000 },
			(error, stdout, stderr) => {
				if (error) resolve({ code: error.code ?? 'timed out', output: stderr });
				else resolve({ code: 0, output: stdout });
			},
		);
	});
	return code === 0
		? { code, report: JSON.parse(output) as Report }
		: { code, stderr: output };
}

const killed = {
	message: 'terminating connection due to administrator command',
	code: '57P01',
};
const idle = {
	message: 'terminating connection due to idle-in-transaction timeout',
	code: '25P03',
};
const lostKilled = {
	message:
		'PostgreSQL connection lost while dbsp held it: terminating connection due to administrator command',
};
const lostIdle = {
	message:
		'PostgreSQL connection lost while dbsp held it: terminating connection due to idle-in-transaction timeout',
};
/** The very error the callback threw. */
const own = 'the error of the callback';

beforeAll(async () => {
	await createSchema(SCHEMA);
	await createSchema(MIGRATED);
	const pool = await getTestPool();
	await pool.query(`CREATE TABLE "${SCHEMA}".binary_employees (id integer)`);
});
afterAll(async () => {
	await dropSchema(SCHEMA);
	await dropSchema(MIGRATED);
});

describe('a connection lost while dbsp holds it', () => {
	it.each([
		['transaction, next call', [lostKilled, killed]],
		[
			'transaction, second call',
			[
				{
					message:
						'PostgreSQL transaction is aborted because a statement failed inside a dbsp-managed scope and that failure was caught. Roll back the surrounding transaction; the swallowed statement failure is the cause worth reporting.',
				},
				killed,
			],
		],
		['transaction, end', [lostKilled, killed]],
		['transaction, running statement', [killed]],
		['transaction, running commit', [killed]],
		['transaction, error of the callback', own],
		['nested transaction', [lostKilled, killed]],
		['nested transaction, error of the callback', own],
		['nested transaction, outer callback goes on', [lostKilled, killed]],
		['idle limit, next call', [lostIdle, idle]],
		['idle limit, end', [lostIdle, idle]],
		['pinned, next call', [lostKilled, killed]],
		['pinned, running statement', [killed]],
		['pinned, statement that ends the session', [killed]],
		['pinned, stream', [lostKilled, killed]],
		['pinned, stream, early break', [lostKilled, killed]],
		['pinned, stream, error of the callback', own],
		['transaction, stream', [lostKilled, killed]],
		['transaction, stream, early break', [lostKilled, killed]],
		['transaction, running fetch', [killed]],
		['transaction, stream with a limit', [lostKilled, killed]],
		['transaction, stream with a limit, early break', [lostKilled, killed]],
		['transaction, running fetch with a limit', [killed]],
		['pinned, introspection', [killed]],
		[
			'advisory lock',
			[
				{
					message:
						'The connection was lost before PostgreSQL confirmed the release of the advisory lock. Another session may have taken the lock while the callback was running. Work that was already committed stays committed.',
				},
				killed,
			],
		],
		['advisory lock, error of the callback', own],
		['nested scratch scope', [lostKilled, killed]],
		['nested scratch scope, error of the callback', own],
		['scratch scope', [lostKilled, killed]],
		['stream', [lostKilled, killed]],
		['stream, early break', [lostKilled, killed]],
		['run lock, next call', [lostKilled, killed]],
		['run lock, call after its session ended', [lostKilled, killed]],
		['run lock, operation that ends the session', [killed]],
		['transition client, call after its session ended', [lostKilled, killed]],
		['postcondition check, next call', [lostKilled, killed]],
		// An error the callback received is reported as the callback's.
		[
			'application step, next call',
			[
				{
					message:
						'application step wait: PostgreSQL connection lost while dbsp held it: terminating connection due to administrator command',
				},
				lostKilled,
				lostKilled,
				killed,
			],
		],
		[
			'application step, end',
			[
				{
					message:
						'application step wait: 57P01 terminating connection due to administrator command',
				},
				killed,
			],
		],
		['DDL executor', [killed]],
		['REPL transaction', [lostKilled, killed]],
	])(
		'rejects the caller and drops the client: %s',
		async (scenario, error) => {
			expect(await run(scenario)).toEqual({
				code: 0,
				report: {
					outcome: error === own ? { own: true } : { chain: error },
					clientsLeft: 0,
					usable: 7,
				},
			});
		},
		60_000,
	);

	it.each([
		// Its statements are committed one by one.
		['pinned, end', { rows: [{ id: 1 }], saved: [{ id: 1 }] }],
		// The callback's outcome stands: PostgreSQL released the lock itself.
		['run lock, end', { kind: 'acquired', value: 'done' }],
		['REPL at the prompt', null],
		[
			'REPL transaction, next statement',
			'PostgreSQL connection lost while dbsp held it: terminating connection due to administrator command. The transaction is lost: no statement runs before .rollback.',
		],
	])(
		'goes on: %s',
		async (scenario, value) => {
			expect(await run(scenario)).toEqual({
				code: 0,
				report: { outcome: { value }, clientsLeft: 0, usable: 7 },
			});
		},
		60_000,
	);
});

describe('listeners on a client that keeps working', () => {
	/** Each function that takes a client from a pool, on a connection that works. */
	const uses: Record<string, (pool: pg.Pool) => Promise<unknown>> = {
		transaction: (pool) =>
			adapterOf(pool).transaction((tx) => tx.executeRaw('SELECT 1')),
		'transaction with a signal': (pool) =>
			adapterOf(pool).transaction((tx) => tx.executeRaw('SELECT 1'), {
				signal: new AbortController().signal,
			}),
		'pinned connection': (pool) =>
			adapterOf(pool).withPinnedConnection((pinned) =>
				pinned.executeRaw('SELECT 1'),
			),
		'advisory lock': (pool) =>
			adapterOf(pool).withAdvisoryLock(1789n, async () => {}),
		stream: async (pool) => {
			for await (const _ of adapterOf(pool).streamRaw('SELECT 1 AS n')) {
			}
		},
		'scratch scope': (pool) =>
			adapterOf(pool).withScratchScope((scratch) =>
				scratch.executeRaw('SELECT 1'),
			),
		'statement of a binary pool': (pool) =>
			createOrm({
				schema: schema({ binary_employees: { id: 'integer' } }),
				adapter: createPgAdapter(pool),
			})
				.withSchema(SCHEMA)
				.select('binary_employees')
				.all(),
		'introspection of the current schema': (pool) =>
			adapterOf(pool).introspect(),
		'introspection of a named schema': (pool) =>
			adapterOf(pool).introspect({ schema: SCHEMA }),
		'run lock': (pool) =>
			withPgTransitionRunLock(pool, 'run-1', async (target) => {
				const { session } = await acquireExclusiveTransitionLease(target);
				await session.query('SELECT 1');
			}),
		'transition client': async (pool) => {
			const lease = await acquirePgTransitionClient(pool);
			await lease.query('SELECT 1');
			await lease.release();
		},
		'postcondition check': (pool) =>
			withGeneratedPostconditionSession(pool, (session) =>
				session.query('SELECT 1'),
			),
		'ledger reservations': (pool) =>
			readPgLedgerReservationsForPair(pool, 'pair-1'),
		'outcome recovery': (pool) =>
			recoverPgOutcomeClaim(pool, {
				address: { kind: 'table', schema: SCHEMA, name: 'employees' },
				reservations: [{}],
			} as never),
		'reinitialization preflight': (pool) =>
			runPgReinitializePreflight({
				pool,
				schemas: [SCHEMA],
				declarations: {
					declarations: [],
				} as never,
				writeAdoptionFile: async () => {},
			}),
		migration: (pool) =>
			migratePg(
				pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						model: schema({ employees: { id: 'integer' } }).model,
						schema: MIGRATED,
					}),
				},
				{ initialize: 'pristine' },
			),
		'DDL executor': (pool) => executeDdl(pool, ['SELECT 1']),
	};
	const adapterOf = (pool: pg.Pool) => createPgAdapter(pool) as PgAdapter;

	it.each(Object.keys(uses))(
		'listens to every client it uses: %s',
		async (use) => {
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				...(use === 'statement of a binary pool' ? { binary: true } : {}),
			});
			const clients: pg.PoolClient[] = [];
			const listeners: number[] = [];
			const ofTheApplication = () => {};
			pool.on('connect', (client) => {
				clients.push(client);
				client.on('error', ofTheApplication);
				const query = client.query;
				client.query = function (this: unknown, ...args: unknown[]) {
					listeners.push(client.listenerCount('error'));
					return Reflect.apply(query, client, args);
				} as typeof client.query;
			});
			try {
				await uses[use]?.(pool);
				expect(listeners.length).toBeGreaterThan(0);
				expect(listeners.filter((count) => count !== 2)).toEqual([]);
				// The listeners of the pool and of the application are left.
				expect(clients.map((client) => client.listenerCount('error'))).toEqual(
					clients.map(() => 2),
				);
			} finally {
				await pool.end();
			}
		},
		60_000,
	);

	it('leaves the events of a lent client to the application', async () => {
		const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
		const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
		await admin.connect();
		const client = await pool.connect();
		const events: Error[] = [];
		client.on('error', (error) => events.push(error));
		try {
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
			});
			const ended = new Promise<void>((resolve) =>
				client.once('end', () => resolve()),
			);
			await expect(
				adapter.transaction(async () => {
					expect(client.listenerCount('error')).toBe(1);
					await admin.query(
						'SELECT pg_catalog.pg_terminate_backend($1::integer)',
						[(client as unknown as { processID: number }).processID],
					);
					await ended;
				}),
			).rejects.toThrow();
			expect(events[0]).toMatchObject(killed);
			expect(client.listenerCount('error')).toBe(1);
		} finally {
			client.release(true);
			await pool.end();
			await admin.end();
		}
	});
});
