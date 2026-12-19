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
	const messages: string[] = [];
	for (const method of ['debug', 'error', 'info', 'log', 'warn'] as const) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			messages.push(args.map(String).join(' '));
		});
	}

	await setup();

	expect(messages.join('\n')).not.toContain(password);
	expect(messages).toStrictEqual(['\n🐘 Using external DATABASE_URL\n']);
	expect(process.env.DATABASE_URL).toBe(databaseUrl);
	expect(process.env[LOCAL_CONTAINER_ENV]).toBe('0');
	expect(process.env[LOCAL_CONTAINER_ID_ENV]).toBeUndefined();
});
