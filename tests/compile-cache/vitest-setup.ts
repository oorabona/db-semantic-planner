import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import {
	compileCacheVerificationReceipt,
	enableCompileCacheVerification,
} from '../../packages/core/dist/internal.js';

const directory = process.env.DBSP_COMPILE_CACHE_RECEIPTS;
const invocation = process.env.DBSP_COMPILE_CACHE_INVOCATION;
if (!directory)
	throw new Error('Compile cache verification needs a receipt directory');
if (!invocation)
	throw new Error('Compile cache verification needs an invocation name');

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
			source: module.source,
			hits: module.hits - (previous?.hits ?? 0),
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
