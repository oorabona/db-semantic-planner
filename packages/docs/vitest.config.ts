import { defineConfig } from 'vitest/config';
import { verifyCompileCache } from '../../tests/compile-cache/vitest-config.js';

export default defineConfig({
	test: {
		environment: 'happy-dom',
		setupFiles: verifyCompileCache,
		include: ['.vitepress/theme/**/*.test.ts'],
		// Fast-skip docs site E2E (none here, but explicit).
		exclude: ['node_modules', 'dist'],
	},
});
