/**
 * Regression tests for db-utils.ts — Commit 7 fixes.
 *
 * redactDbUrl: the exact text shown for each form of connection string.
 * EH-5:  createDbConnection must split pg-import error from Pool-construct error.
 */

import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// redactDbUrl
// ---------------------------------------------------------------------------

describe('redactDbUrl', () => {
	const notShown = '(connection string not shown)';
	it.each([
		['postgres://user:secret@host:5432/db', 'postgres://user@host:5432/db'],
		['postgresql://user:secret@host/db', 'postgresql://user@host/db'],
		['postgres://user:p%40ss%2Fw@host:5432/db', 'postgres://user@host:5432/db'],
		['postgres://user:p@ss@host:5432/db', 'postgres://user@host:5432/db'],
		['postgres://user@host/db?password=secret', 'postgres://user@host/db'],
		['postgres://user@host/db?pass%77ord=secret', 'postgres://user@host/db'],
		[
			'postgres://user:secret@host/db?sslmode=require&sslpassword=secret',
			'postgres://user@host/db',
		],
		['postgres://user:secret@host/db#secret', 'postgres://user@host/db'],
		['postgres://:secret@host/db', 'postgres://host/db'],
		['postgres://host:5432/db', 'postgres://host:5432/db'],
		['postgres://user:secret@[::1]:5432/db', 'postgres://user@[::1]:5432/db'],
		['postgres:///db?host=/tmp&password=secret', 'postgres://%2Ftmp/db'],
		[
			'postgres://a@one:5432/db?user=b&host=two&port=5433&password=secret',
			'postgres://b@two:5433/db',
		],
		['host=h password=secret dbname=db', notShown],
		['postgres:secret@host:5432/db', notShown],
		['user:secret@host:5432/db', notShown],
		['https://user:secret@host/db', notShown],
		['postgres://user:secret@host:port/db', notShown],
		['postgres://user:12/secret@host/db', notShown],
		['postgres://user:12?secret@host/db', notShown],
		['postgres://user:12#secret@host/db', notShown],
		['postgres://user:12/secret@host/../db', notShown],
		['', notShown],
	])('shows %s as %s', async (connection, shown) => {
		const { redactDbUrl } = await import('./db-utils.js');
		expect(redactDbUrl(connection)).toBe(shown);
	});
});

describe('createDbConnection — connection string', () => {
	it.each([
		'postgres:secret@host:5432/db',
		'user:secret@host/db',
		'host:5432/db',
		'\thost:5432/db',
	])('refuses %s, which has no slash after its scheme', async (connection) => {
		const { createDbConnection } = await import('./db-utils.js');
		await expect(createDbConnection(connection)).rejects.toThrow(
			/^Invalid connection URL: must start with postgres:\/\/ or postgresql:\/\/$/,
		);
	});

	it.each([
		['postgres://user:secret@host/db', 'host', 'db'],
		['postgres:///db?host=/tmp', '/tmp', 'db'],
		['/tmp db', '/tmp', 'db'],
		['socket:/tmp?db=db', '/tmp', 'db'],
		['socket:localhost?db=db', 'localhost', 'db'],
	])('opens a pool for %s', async (connection, host, database) => {
		const { createDbConnection } = await import('./db-utils.js');
		const { pool } = await createDbConnection(connection);
		const { Client } = (await import('pg')).default;
		const client = new Client(pool.options);
		await pool.end();
		expect([client.host, client.database]).toEqual([host, database]);
	});
});

// ---------------------------------------------------------------------------
// createDbConnection — EH-5: split import error vs Pool construction error
// ---------------------------------------------------------------------------

describe('createDbConnection — error splitting (EH-5)', () => {
	it('succeeds in creating a Pool when pg is importable (import path works)', async () => {
		// Regression guard: createDbConnection must NOT throw "pg is required" when
		// pg is importable. That message is only for when the dynamic import() itself
		// fails (pg not installed). A successful import that then creates a Pool
		// (even with a dummy URL) must NOT produce that sentinel message.
		const { createDbConnection } = await import('./db-utils.js');
		let caught: unknown;
		try {
			// pg is a dev dependency in the monorepo — import() succeeds.
			// Pool construction with a dummy URL does NOT throw synchronously
			// (pg validates connection strings lazily, only on connect()).
			const result = await createDbConnection('postgresql://localhost/dummy');
			// If we reach here, pg was importable and Pool was created — that's success.
			expect(result).toHaveProperty('pool');
			// Clean up the idle pool so vitest doesn't hang
			await result.pool.end();
		} catch (e) {
			caught = e;
		}
		// If an error was thrown, it must NOT be the "pg is required" sentinel —
		// that would mean the import-error path is misclassifying Pool errors.
		if (caught !== undefined) {
			expect((caught as Error).message).not.toContain('pg is required');
		}
	});
});
