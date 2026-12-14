import { fileURLToPath } from 'node:url';

export const verifyCompileCache = process.env.DBSP_COMPILE_CACHE_RECEIPTS
	? [fileURLToPath(new URL('./vitest-setup.ts', import.meta.url))]
	: [];
