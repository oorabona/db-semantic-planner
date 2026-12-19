import { afterEach, expect, it, vi } from 'vitest';
import {
	LOCAL_CONTAINER_ENV,
	LOCAL_CONTAINER_ID_ENV,
	setup,
} from './globalSetup.js';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

it('logs the external database mode without its connection URL', async () => {
	const password = 'fixture-password-for-log-test';
	const databaseUrl = `postgresql://fixture:${password}@localhost:5432/fixture`;
	vi.stubEnv('DATABASE_URL', databaseUrl);
	vi.stubEnv(LOCAL_CONTAINER_ENV, '1');
	vi.stubEnv(LOCAL_CONTAINER_ID_ENV, 'earlier-fixture');
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});

	await setup();

	expect(log).toHaveBeenCalledWith(
		expect.stringContaining('Using external DATABASE_URL'),
	);
	expect(log.mock.calls.flat().join('\n')).not.toContain(password);
	expect(process.env.DATABASE_URL).toBe(databaseUrl);
	expect(process.env[LOCAL_CONTAINER_ENV]).toBe('0');
	expect(process.env[LOCAL_CONTAINER_ID_ENV]).toBeUndefined();
});
