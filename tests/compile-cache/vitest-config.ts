import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function verificationSetup(): string[] {
	if (!process.env.DBSP_COMPILE_CACHE_RECEIPTS) return [];
	const repository = fileURLToPath(new URL('../..', import.meta.url));
	const location = relative(repository, process.cwd());
	const [parent, name] = location.split(sep);
	const invocation =
		location === '' ? 'e2e' : parent === 'packages' ? name : undefined;
	if (!invocation)
		throw new Error(`Unknown compile cache invocation: ${location}`);
	// Browser-like test environments may give setup modules HTTP URLs.
	process.env.DBSP_COMPILE_CACHE_INVOCATION = invocation;
	return [fileURLToPath(new URL('./vitest-setup.ts', import.meta.url))];
}

export const verifyCompileCache = verificationSetup();
