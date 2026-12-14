import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import {
	compileCacheVerificationReceipt,
	enableCompileCacheVerification,
} from '../../packages/core/dist/internal.js';

const directory = process.env.DBSP_COMPILE_CACHE_RECEIPTS;
if (!directory)
	throw new Error('Compile cache verification needs a receipt directory');

const repository = fileURLToPath(new URL('../..', import.meta.url));
const location = relative(repository, process.cwd());
const invocation =
	location === '' ? 'e2e' : /^packages\/([^/]+)$/.exec(location)?.[1];
if (!invocation)
	throw new Error(`Unknown compile cache invocation: ${location}`);

enableCompileCacheVerification();
const before = new Map(
	compileCacheVerificationReceipt().modules.map((module) => [
		module.id,
		module,
	]),
);

afterAll(() => {
	const receipt = compileCacheVerificationReceipt();
	const modules = receipt.modules.map((module) => {
		const previous = before.get(module.id);
		return {
			id: module.id,
			verifiedPlans: module.verifiedPlans - (previous?.verifiedPlans ?? 0),
			verifiedCompiles:
				module.verifiedCompiles - (previous?.verifiedCompiles ?? 0),
			verified: {
				comparison:
					module.verified.comparison - (previous?.verified.comparison ?? 0),
				join: module.verified.join - (previous?.verified.join ?? 0),
				any: module.verified.any - (previous?.verified.any ?? 0),
				other: module.verified.other - (previous?.verified.other ?? 0),
			},
		};
	});
	writeFileSync(
		join(directory, `${invocation}-${randomUUID()}.json`),
		JSON.stringify({ invocation, active: receipt.active, modules }),
		{ flag: 'wx' },
	);
});
