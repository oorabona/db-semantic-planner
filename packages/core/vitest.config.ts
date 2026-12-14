import { defineConfig } from 'vitest/config';
import { verifyCompileCache } from '../../tests/compile-cache/vitest-config.js';

export default defineConfig({
	test: {
		include: ['src/**/*.test.ts'],
		setupFiles: verifyCompileCache,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'html'],
		},
	},
});
