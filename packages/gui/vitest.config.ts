import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { verifyCompileCache } from '../../tests/compile-cache/vitest-config.js';

export default defineConfig({
	resolve: {
		alias: {
			'@': path.resolve(__dirname, './src'),
		},
	},
	test: {
		environment: 'node',
		setupFiles: verifyCompileCache,
		include: [
			'src/**/*.test.{ts,tsx}',
			'sidecar/**/*.test.ts',
			'scripts/**/*.test.ts',
		],
		passWithNoTests: true,
	},
});
