import { defineConfig } from 'tsup';

export default defineConfig({
	entry: {
		index: 'src/index.ts',
		internal: 'src/internal.ts',
	},
	format: ['esm'],
	dts: true,
	sourcemap: true,
	clean: true,
	target: 'node24',
	external: [
		'fs',
		'path',
		'os',
		'crypto',
		'stream',
		'url',
		'util',
		'pg',
		'pg-pool',
		'pg-cursor',
		'pg-copy-streams',
	],
});
