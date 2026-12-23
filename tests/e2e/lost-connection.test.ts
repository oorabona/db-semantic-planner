/** What a caller sees when PostgreSQL ends a connection dbsp took from a pool. */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPgAdapter, type PgAdapter } from '@dbsp/adapter-pgsql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSchema, dropSchema } from './testkit/index.js';

const SCHEMA = 'lost_connection_e2e';
const CHILD = fileURLToPath(
	new URL('./lost-connection-child.ts', import.meta.url),
);

type Report = {
	readonly outcome: unknown;
	readonly clientsLeft: number;
	readonly usable: number;
};

/** A process of its own shows whether Node survives. */
function run(scenario: string): Promise<{ code: unknown; report?: Report }> {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			['--import', 'tsx', CHILD, scenario, SCHEMA],
			{ encoding: 'utf8', timeout: 40_000 },
			(error, stdout, stderr) => {
				if (error) resolve({ code: error.code ?? stderr });
				else resolve({ code: 0, report: JSON.parse(stdout) as Report });
			},
		);
	});
}

const killed = {
	message: 'terminating connection due to administrator command',
	code: '57P01',
};
const idle = {
	message: 'terminating connection due to idle-in-transaction timeout',
	code: '25P03',
};
const lost = (cause: { readonly message: string }) => ({
	message: `PostgreSQL connection lost while dbsp held it: ${cause.message}`,
});

beforeAll(() => createSchema(SCHEMA));
afterAll(() => dropSchema(SCHEMA));

describe('a connection lost while dbsp holds it', () => {
	it.each([
		['transaction, next call', [lost(killed), killed]],
		['transaction, end', [lost(killed), killed]],
		['transaction, running statement', [killed]],
		['transaction, running commit', [killed]],
		[
			'transaction, error of the callback',
			[{ message: 'application failure' }],
		],
		['nested transaction', [lost(killed), killed]],
		[
			'nested transaction, error of the callback',
			[{ message: 'application failure' }],
		],
		['idle limit, next call', [lost(idle), idle]],
		['idle limit, end', [lost(idle), idle]],
		['pinned, next call', [lost(killed), killed]],
		['pinned, running statement', [killed]],
		['pinned, statement that ends the session', [killed]],
		['pinned, introspection', [killed]],
		[
			'advisory lock',
			[
				{
					message:
						'PostgreSQL released the advisory lock before the callback ended, because the connection was lost. Another session may have taken it. Work that was already committed stays committed.',
				},
				killed,
			],
		],
		[
			'advisory lock, error of the callback',
			[{ message: 'application failure' }],
		],
		['scratch scope', [lost(killed), killed]],
		['stream', [lost(killed), killed]],
		['stream, early break', [lost(killed), killed]],
		['run lock, next call', [lost(killed), killed]],
		[
			'application step, next call',
			[
				{ message: `application step wait: ${lost(killed).message}` },
				lost(killed),
				lost(killed),
				killed,
			],
		],
		[
			'application step, end',
			[
				{ message: `application step wait: ${lost(killed).message}` },
				lost(killed),
				lost(killed),
				killed,
			],
		],
		['DDL executor', [killed]],
		['REPL transaction', [lost(killed), killed]],
	])(
		'rejects the caller and drops the client: %s',
		async (scenario, chain) => {
			expect(await run(scenario)).toEqual({
				code: 0,
				report: { outcome: { chain }, clientsLeft: 0, usable: 7 },
			});
		},
		60_000,
	);

	it.each([
		// Its statements are committed one by one.
		['pinned, end', [{ n: 1 }]],
		// The callback's outcome stands: PostgreSQL released the lock itself.
		['run lock, end', { kind: 'acquired' }],
		['REPL at the prompt', 'usable'],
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
	it('leaves only the listener of the pool on a client that goes back', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const clients: pg.PoolClient[] = [];
		pool.on('connect', (client) => clients.push(client));
		try {
			const adapter = createPgAdapter(pool) as PgAdapter;
			const held: number[] = [];
			const hold = async () => {
				held.push(clients[0]?.listenerCount('error') ?? -1);
			};
			for (let turn = 0; turn < 2; turn++) {
				await adapter.transaction(hold);
				await adapter.withPinnedConnection(hold);
				await adapter.withAdvisoryLock(1789n, hold);
				for await (const _ of adapter.streamRaw('SELECT 1 AS n')) await hold();
				await adapter.introspect({ schema: SCHEMA });
				expect(clients[0]?.listenerCount('error')).toBe(1);
			}
			expect(held).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
			expect(clients).toHaveLength(1);
		} finally {
			await pool.end();
		}
	});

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
					await admin.query('SELECT pg_catalog.pg_terminate_backend($1)', [
						(client as unknown as { processID: number }).processID,
					]);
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
