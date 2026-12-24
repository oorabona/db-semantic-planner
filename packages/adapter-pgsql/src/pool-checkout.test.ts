import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createPgAdapter, type PgAdapter } from './pgsql-adapter.js';

/** Replies a server of the tests cannot give: another code, another language. */
describe('a statement error on a pinned connection', () => {
	it.each([
		['FATAL with any code', { severity: 'FATAL', code: 'XX000' }, true],
		['PANIC with any code', { severity: 'PANIC', code: 'XX000' }, true],
		[
			'a translated severity with 25P03',
			{ severity: 'FATALE', code: '25P03' },
			true,
		],
		[
			'a translated severity with 25P04',
			{ severity: 'FATALE', code: '25P04' },
			true,
		],
		[
			'a translated severity with 57P01',
			{ severity: 'FATALE', code: '57P01' },
			true,
		],
		[
			'a translated severity with 57P02',
			{ severity: 'FATALE', code: '57P02' },
			true,
		],
		[
			'a translated severity with 57P05',
			{ severity: 'FATALE', code: '57P05' },
			true,
		],
		[
			'a translated severity with another code',
			{ severity: 'ERREUR', code: '42P01' },
			false,
		],
		[
			'ERROR with a code that ends the session',
			{ severity: 'ERROR', code: '57P01' },
			false,
		],
	])(
		'decides whether the client leaves the pool: %s',
		async (_, reply, dropped) => {
			const error = Object.assign(new Error('refused'), reply);
			const release = vi.fn();
			const client = {
				query: vi.fn().mockRejectedValue(error),
				on: vi.fn(),
				removeListener: vi.fn(),
				release,
			} as unknown as PoolClient;
			const pool = {
				query: vi.fn(),
				connect: vi.fn().mockResolvedValue(client),
			} as unknown as Pool;
			const adapter = createPgAdapter(pool) as PgAdapter;

			await expect(
				adapter.withPinnedConnection((pinned) => pinned.executeRaw('SELECT 1')),
			).rejects.toBe(error);

			expect(release).toHaveBeenCalledTimes(1);
			expect(release.mock.calls[0]?.[0]).toBe(dropped ? error : undefined);
		},
	);
});
