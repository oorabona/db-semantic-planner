// @ts-nocheck — coverage test: runtime assertions
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock pg before importing the module under test
const mockQuery = vi.fn();
const mockEnd = vi.fn();
const mockConnect = vi.fn();
const mockRelease = vi.fn();
const mockClientQuery = vi.fn();

vi.mock('pg', async (importOriginal) => {
	const { types } = (await importOriginal()).default;
	class MockPool {
		query = mockQuery;
		end = mockEnd;
		on = vi.fn();
		connect = mockConnect;
	}
	return { default: { Pool: MockPool, types } };
});

import { createDbConnection, getDatabaseName } from './db-connection.js';

beforeEach(() => {
	vi.clearAllMocks();
	// Default: initial connection test passes
	mockQuery.mockResolvedValue({ rows: [{ '?column?': 1 }] });
	mockEnd.mockResolvedValue(undefined);
	mockConnect.mockResolvedValue({
		query: mockClientQuery,
		release: mockRelease,
	});
	mockClientQuery.mockResolvedValue({ rows: [] });
	mockRelease.mockReturnValue(undefined);
});

describe('createDbConnection', () => {
	describe('validation', () => {
		it('rejects non-postgres URL', async () => {
			await expect(createDbConnection('mysql://localhost/db')).rejects.toThrow(
				'Invalid connection URL',
			);
		});

		it('rejects arbitrary string', async () => {
			await expect(createDbConnection('not-a-url')).rejects.toThrow(
				'Invalid connection URL',
			);
		});

		it('accepts postgres:// URL', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			expect(conn).toBeDefined();
			expect(conn.inTransaction).toBe(false);
		});

		it('accepts postgresql:// URL', async () => {
			const conn = await createDbConnection('postgresql://localhost/testdb');
			expect(conn).toBeDefined();
		});
	});

	describe('connection failure', () => {
		it('throws and closes pool on initial connection failure', async () => {
			mockConnect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
			await expect(
				createDbConnection('postgres://localhost/db'),
			).rejects.toThrow('Failed to connect to database: ECONNREFUSED');
			expect(mockEnd).toHaveBeenCalled();
		});

		it('handles non-Error throw on initial connection', async () => {
			mockClientQuery.mockRejectedValueOnce('string error');
			await expect(
				createDbConnection('postgres://localhost/db'),
			).rejects.toThrow('Failed to connect to database: string error');
			expect(mockRelease).toHaveBeenCalledOnce();
		});
	});

	describe('executeRaw', () => {
		it('returns rows, columns, rowCount on success', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockResolvedValueOnce({
				rows: [['1', 'Alice']],
				fields: [
					{ name: 'id', dataTypeID: 23 },
					{ name: 'name', dataTypeID: 25 },
				],
				rowCount: 1,
			});

			const result = await conn.executeRaw('SELECT * FROM users');
			expect(result.rows).toEqual([{ id: 1, name: 'Alice' }]);
			expect(result.columns).toEqual(['id', 'name']);
			expect(result.rowCount).toBe(1);
			expect(result.error).toBeUndefined();
			expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);
		});

		it('gives the value of the driver and the text of PostgreSQL', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			const sent = [
				['hired', 1184, '2026-01-02 03:04:05.678901+00'],
				['active', 16, 'f'],
				['level', 23, '0'],
				['note', 25, ''],
				['code', 23, '1'],
				['code', 25, '001'],
			] as const;
			// Like the driver, read each value with the parser that the query gives.
			mockClientQuery.mockImplementationOnce(async ({ types }) => ({
				rows: [
					[
						...sent.map(([, type, text]) => types.getTypeParser(type)(text)),
						null,
					],
				],
				fields: [
					...sent.map(([name, dataTypeID]) => ({ name, dataTypeID })),
					{ name: 'left', dataTypeID: 1184 },
				],
				rowCount: 1,
			}));

			const result = await conn.executeRaw('SELECT * FROM users');
			expect(result.rows).toEqual([
				{
					hired: new Date('2026-01-02T03:04:05.678Z'),
					active: false,
					level: 0,
					note: '',
					code: '001',
					left: null,
				},
			]);
			expect(result.texts).toEqual([
				{
					hired: '2026-01-02 03:04:05.678901+00',
					active: 'f',
					level: '0',
					note: '',
					code: '001',
					left: null,
				},
			]);
		});

		it('announces no new connection that is lost already', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockClear();
			const client = (on?: unknown) => ({
				query: mockClientQuery,
				release: mockRelease,
				on,
				removeListener: vi.fn(),
			});
			const open = client(vi.fn());
			mockConnect
				.mockResolvedValueOnce(
					client((_: string, lose: (error: Error) => void) =>
						lose(new Error('server is shutting down')),
					),
				)
				.mockResolvedValue(open);

			expect((await conn.executeRaw('SELECT 1')).error).toBe(
				'PostgreSQL connection lost while dbsp held it: server is shutting down',
			);
			expect((await conn.executeRaw('SELECT 1')).error).toContain(
				'A new connection is open',
			);
			expect(mockClientQuery).not.toHaveBeenCalled();
			expect((await conn.executeRaw('SELECT 1')).error).toBeUndefined();
			expect(conn.refusals).toBe(2);
		});

		it('returns error on query failure', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockRejectedValueOnce(new Error('syntax error'));

			const result = await conn.executeRaw('INVALID SQL');
			expect(result.error).toBe('syntax error');
			expect(result.rows).toEqual([]);
			expect(result.columns).toEqual([]);
			expect(result.rowCount).toBe(0);
		});

		it('handles non-Error throw in executeRaw', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockRejectedValueOnce('raw string error');

			const result = await conn.executeRaw('SELECT 1');
			expect(result.error).toBe('raw string error');
		});

		it('returns every row of a large result', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			const manyRows = Array.from({ length: 150 }, (_, i) => [String(i)]);
			mockClientQuery.mockResolvedValueOnce({
				rows: manyRows,
				fields: [{ name: 'id', dataTypeID: 23 }],
				rowCount: 150,
			});

			const result = await conn.executeRaw('SELECT * FROM big_table');
			expect(result.rows).toHaveLength(150);
			expect(result.rows[149]).toEqual({ id: 149 });
		});

		it('handles null/undefined fields gracefully', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockResolvedValueOnce({
				rows: [],
				fields: undefined,
				rowCount: 0,
			});

			const result = await conn.executeRaw('SELECT 1');
			expect(result.columns).toEqual([]);
		});

		it('handles null rowCount', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockResolvedValueOnce({
				rows: [['1']],
				fields: [{ name: 'id', dataTypeID: 23 }],
				rowCount: null,
			});

			const result = await conn.executeRaw('SELECT 1');
			// Falls back to rows.length
			expect(result.rowCount).toBe(1);
		});

		it('passes params to query', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockResolvedValueOnce({
				rows: [],
				fields: [],
				rowCount: 0,
			});

			await conn.executeRaw('SELECT $1', [42]);
			expect(mockClientQuery).toHaveBeenCalledWith(
				expect.objectContaining({ text: 'SELECT $1', values: [42] }),
			);
		});

		it('defaults params to empty array', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockResolvedValueOnce({
				rows: [],
				fields: [],
				rowCount: 0,
			});

			await conn.executeRaw('SELECT 1');
			expect(mockClientQuery).toHaveBeenCalledWith(
				expect.objectContaining({ text: 'SELECT 1', values: [] }),
			);
		});

		it('handles null rows in response', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockClientQuery.mockResolvedValueOnce({
				rows: null,
				fields: [],
				rowCount: 0,
			});

			const result = await conn.executeRaw('SELECT 1');
			expect(result.rows).toEqual([]);
		});

		it('uses txClient when in transaction', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();

			mockClientQuery.mockResolvedValueOnce({
				rows: [['1']],
				fields: [{ name: 'id', dataTypeID: 23 }],
				rowCount: 1,
			});

			const result = await conn.executeRaw('SELECT 1');
			// Should use client query, not pool query
			expect(mockClientQuery).toHaveBeenCalledWith(
				expect.objectContaining({ text: 'SELECT 1', values: [] }),
			);
			expect(result.rows).toEqual([{ id: 1 }]);

			await conn.rollbackTransaction();
		});
	});

	describe('ping', () => {
		it('returns true on success', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockQuery.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });

			const result = await conn.ping();
			expect(result).toBe(true);
		});

		it('returns false on failure', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockQuery.mockRejectedValueOnce(new Error('connection lost'));

			const result = await conn.ping();
			expect(result).toBe(false);
		});
	});

	describe('close', () => {
		it('closes pool', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.close();
			expect(mockEnd).toHaveBeenCalled();
		});

		it('rolls back active transaction on close', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();

			await conn.close();
			expect(mockClientQuery).toHaveBeenCalledWith('ROLLBACK');
			expect(mockRelease).toHaveBeenCalled();
			expect(mockEnd).toHaveBeenCalled();
		});

		it('handles rollback error during close gracefully', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();

			// Make ROLLBACK fail during close — should still close cleanly
			mockClientQuery.mockRejectedValueOnce(new Error('rollback failed'));

			await conn.close();
			expect(mockRelease).toHaveBeenCalled();
			expect(mockEnd).toHaveBeenCalled();
		});
	});

	describe('getPool', () => {
		it('returns the pool instance', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			const pool = conn.getPool();
			expect(pool).toBeDefined();
			expect(pool.query).toBeDefined();
		});
	});

	describe('transaction lifecycle', () => {
		it('beginTransaction sends BEGIN', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();
			expect(conn.inTransaction).toBe(true);
			expect(mockClientQuery).toHaveBeenCalledWith('BEGIN');
			await conn.rollbackTransaction();
		});

		it('commitTransaction sends COMMIT and releases', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();
			await conn.commitTransaction();
			expect(mockClientQuery).toHaveBeenCalledWith('COMMIT');
			expect(mockRelease).toHaveBeenCalled();
			expect(conn.inTransaction).toBe(false);
		});

		it('rollbackTransaction sends ROLLBACK and releases', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();
			await conn.rollbackTransaction();
			expect(mockClientQuery).toHaveBeenCalledWith('ROLLBACK');
			expect(mockRelease).toHaveBeenCalled();
			expect(conn.inTransaction).toBe(false);
		});

		it('throws on double beginTransaction', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();
			await expect(conn.beginTransaction()).rejects.toThrow(
				'Transaction already active',
			);
			await conn.rollbackTransaction();
		});

		it('M4: releases client and nulls txClient when BEGIN fails', async () => {
			// Regression: pool.connect() succeeds but txClient.query('BEGIN') throws.
			// With max:1 pool, failure to release the client deadlocks all subsequent
			// pool.connect() calls.
			const conn = await createDbConnection('postgres://localhost/testdb');
			mockRelease.mockClear();
			mockClientQuery.mockRejectedValueOnce(new Error('BEGIN failed'));

			await expect(conn.beginTransaction()).rejects.toThrow('BEGIN failed');

			// Client must be released so the pool slot is available again
			expect(mockRelease).toHaveBeenCalledTimes(1);
			// txClient must be null so inTransaction is false
			expect(conn.inTransaction).toBe(false);

			// A subsequent beginTransaction() must succeed (no pool deadlock)
			mockClientQuery.mockResolvedValueOnce({ rows: [] }); // BEGIN
			await conn.beginTransaction();
			expect(conn.inTransaction).toBe(true);
			await conn.rollbackTransaction();
		});

		it('throws on commit without active transaction', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await expect(conn.commitTransaction()).rejects.toThrow(
				'No active transaction',
			);
		});

		it('throws on rollback without active transaction', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await expect(conn.rollbackTransaction()).rejects.toThrow(
				'No active transaction',
			);
		});

		it('releases client even if COMMIT fails', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();
			mockClientQuery.mockRejectedValueOnce(new Error('commit error'));

			await expect(conn.commitTransaction()).rejects.toThrow('commit error');
			expect(mockRelease).toHaveBeenCalled();
			expect(conn.inTransaction).toBe(false);
		});

		it('releases client even if ROLLBACK fails', async () => {
			const conn = await createDbConnection('postgres://localhost/testdb');
			await conn.beginTransaction();
			mockClientQuery.mockRejectedValueOnce(new Error('rollback error'));

			await expect(conn.rollbackTransaction()).rejects.toThrow(
				'rollback error',
			);
			expect(mockRelease).toHaveBeenCalled();
			expect(conn.inTransaction).toBe(false);
		});
	});
});

describe('getDatabaseName', () => {
	it('extracts database name from postgres URL', () => {
		expect(getDatabaseName('postgres://localhost/mydb')).toBe('mydb');
	});

	it('extracts database name from postgresql URL', () => {
		expect(getDatabaseName('postgresql://localhost/mydb')).toBe('mydb');
	});

	it('extracts database name from full URL with auth', () => {
		expect(getDatabaseName('postgres://user:pass@host:5432/testdb')).toBe(
			'testdb',
		);
	});

	it('falls back to hostname when no path', () => {
		expect(getDatabaseName('postgres://myhost')).toBe('myhost');
	});

	it('falls back to hostname when path is just /', () => {
		expect(getDatabaseName('postgres://myhost/')).toBe('myhost');
	});

	it('returns "database" for invalid URL', () => {
		expect(getDatabaseName('not-a-valid-url')).toBe('database');
	});

	it('returns "database" for empty string', () => {
		expect(getDatabaseName('')).toBe('database');
	});
});
