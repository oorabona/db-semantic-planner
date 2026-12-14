export interface CompileCacheCounters {
	captures: number;
	compilerCaptures: number;
	plans: number;
	compiles: number;
	templates: number;
	hits: number;
	verifiedPlans: number;
	verifiedCompiles: number;
	verified: { comparison: number; join: number; any: number; other: number };
}

const observationKey = Symbol.for('@dbsp/core/compile-cache-observation');
const host = globalThis as typeof globalThis & {
	[observationKey]?:
		| {
				verify: boolean;
				modules: Map<number, CompileCacheCounters>;
				nextModule: number;
		  }
		| undefined;
};
host[observationKey] ??= {
	verify: false,
	modules: new Map(),
	nextModule: 0,
};
const observation = host[observationKey];
const moduleId = ++observation.nextModule;
let counters: CompileCacheCounters | undefined;
let registered = false;

function emptyCounters(): CompileCacheCounters {
	return {
		captures: 0,
		compilerCaptures: 0,
		plans: 0,
		compiles: 0,
		templates: 0,
		hits: 0,
		verifiedPlans: 0,
		verifiedCompiles: 0,
		verified: { comparison: 0, join: 0, any: 0, other: 0 },
	};
}

export function cacheCounters(): CompileCacheCounters | undefined {
	if (!observation.verify && !counters) return;
	counters ??= emptyCounters();
	if (observation.verify && !registered) {
		observation.modules.set(moduleId, counters);
		registered = true;
	}
	return counters;
}

export function observeCompileCache(): CompileCacheCounters {
	counters ??= emptyCounters();
	return counters;
}

export function verifyCompileCache(): boolean {
	return observation.verify;
}

export function enableCompileCacheVerification(): void {
	observation.verify = true;
	cacheCounters();
}

export function compileCacheVerificationReceipt() {
	return {
		active: observation.verify,
		modules: [...observation.modules].map(([id, counted]) => ({
			id,
			...counted,
			verified: { ...counted.verified },
		})),
	};
}
