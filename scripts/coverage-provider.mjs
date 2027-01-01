/**
 * Vitest coverage provider that keeps the raw V8 profile of one test run.
 *
 * It is loaded from the command line, so an ordinary test run never sees it:
 *   DBSP_COVERAGE=1 pnpm test:unit
 *   pnpm test:e2e --coverage --coverage.provider=custom \
 *     --coverage.customProviderModule="$PWD/scripts/coverage-provider.mjs"
 *
 * Each Vitest root writes coverage/profiles/<package>, and the E2E suite
 * coverage/profiles/e2e, or the name DBSP_COVERAGE_RUN gives one of its shards,
 * such as e2e-converge. scripts/coverage-merge.mjs merges them.
 */
import { basename, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MonocartCoverageProvider, MonocartReporter, default as monocart } from '@oorabona/vitest-monocart-coverage';

const repository = fileURLToPath(new URL('..', import.meta.url));
const measured = /^packages\/(types|nql|core|adapter-pgsql|adapter-sqlite)\/(src|dist)\/.+\.[jt]s$/;

// Shards of the E2E suite run on separate machines; each writes its own directory.
function e2eRun() {
	const run = process.env.DBSP_COVERAGE_RUN ?? 'e2e';
	if (!/^e2e(-[a-z0-9]+)*$/.test(run)) throw new Error(`DBSP_COVERAGE_RUN must be e2e or e2e-<shard>, not ${run}`);
	return run;
}

class RawProfileProvider extends MonocartCoverageProvider {
	async initialize(ctx) {
		const run = relative(repository, ctx.config.root) === '' ? e2eRun() : basename(ctx.config.root);
		const profile = resolve(repository, 'coverage/profiles', run);
		const { coverage } = ctx.config;
		coverage.reportsDirectory = resolve(repository, 'coverage/vitest', run);
		coverage.customOptions = {
			outputDir: profile,
			reports: ['raw'],
			lcov: false,
			sourceFilter: () => true,
			logging: 'error',
		};
		await super.initialize(ctx);
		// The merge identifies an executed script by its path and text. Paths relative
		// to a package would make one script of two identical ones, such as the
		// `stable-json.ts` of core and of the adapter.
		const { config, reportOptions } = this.reporter;
		this.reporter = await MonocartReporter.create(config, { ...reportOptions, baseDir: repository });
	}

	// Vitest's globs are relative to each package root, and a package's tests
	// also execute its siblings: one repository-wide rule covers every run.
	isIncluded(filename) {
		return measured.test(relative(repository, filename).split(sep).join('/'));
	}
}

export default { ...monocart, getProvider: () => new RawProfileProvider() };
