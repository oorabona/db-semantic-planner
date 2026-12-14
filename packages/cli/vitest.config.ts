import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { verifyCompileCache } from '../../tests/compile-cache/vitest-config.js';

export default defineConfig({
	resolve: {
		alias: {
			'@dbsp/adapter-pgsql/internal': fileURLToPath(
				new URL('../adapter-pgsql/src/internal.ts', import.meta.url),
			),
			'@dbsp/adapter-pgsql': fileURLToPath(
				new URL('../adapter-pgsql/src/index.ts', import.meta.url),
			),
		},
	},
	test: {
		include: ['src/**/*.test.ts'],
		setupFiles: verifyCompileCache,
		globals: true,
		projects: [
			{
				extends: true,
				test: {
					include: ['src/repl/**/*.test.ts'],
					testTimeout: 30_000,
				},
			},
			{
				extends: true,
				test: {
					exclude: ['src/repl/**/*.test.ts'],
				},
			},
		],
	},
});
