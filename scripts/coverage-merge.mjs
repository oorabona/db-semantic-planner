/**
 * Merge the raw profiles of the unit and E2E runs into one line and branch
 * count per package, written to coverage/measured.json.
 *
 * What is measured: every source that the measured packages build, read from the
 * source maps of their builds. Type-only modules and test helpers emit nothing
 * into a bundle, so there is no exclusion list to maintain.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoverageReport } from 'monocart-coverage-reports';

const root = fileURLToPath(new URL('..', import.meta.url));
const packages = ['types', 'nql', 'core', 'adapter-pgsql', 'adapter-sqlite'];
// The unit runs that scripts/run-unit-tests.mjs collects, and the E2E suite:
// one directory e2e, or one e2e-<shard> per shard.
const profileRoot = resolve(root, 'coverage/profiles');
const e2e = existsSync(profileRoot)
	? readdirSync(profileRoot).filter((name) => name === 'e2e' || name.startsWith('e2e-'))
	: [];
if (e2e.length === 0) throw new Error(`no E2E coverage profile in ${profileRoot}`);
const runs = [...packages, 'cli', 'mcp-server', ...e2e.sort()];

const shipped = new Set();
for (const name of packages) {
	const dist = `packages/${name}/dist`;
	for (const file of readdirSync(resolve(root, dist)).filter((file) => file.endsWith('.js.map'))) {
		const { sources } = JSON.parse(readFileSync(resolve(root, dist, file), 'utf8'));
		for (const source of sources) if (source.endsWith('.ts')) shipped.add(posix.join(dist, source));
	}
}

const profiles = runs.map((run) => resolve(profileRoot, run, 'raw'));
const missing = profiles.filter(
	(profile) => !existsSync(profile) || !readdirSync(profile).some((file) => file.startsWith('coverage-')),
);
if (missing.length > 0) throw new Error(`no coverage profile in ${missing.join(', ')}`);

const inRepository = (path) => path.slice(Math.max(0, path.search(/packages\/[^/]+\/(src|dist)\//)));
const results = await new CoverageReport({
	baseDir: root,
	inputDir: profiles,
	dataDir: resolve(profileRoot, 'adapter-sqlite/native'),
	// The native profile also includes dependencies measured by the existing raw profiles.
	entryFilter: ({ url }) => url.endsWith('/packages/adapter-sqlite/dist/worker-entry.js'),
	outputDir: resolve(root, 'coverage/report'),
	reports: ['v8-json'],
	sourceFilter: (path) => shipped.has(inRepository(path)),
	sourcePath: inRepository,
	logging: 'error',
}).generate();

const files = new Map(results.files.map((file) => [file.sourcePath, file.summary]));
const absent = [...shipped].filter((source) => !files.has(source));
if (absent.length > 0) throw new Error(`shipped sources missing from the report: ${absent.join(', ')}`);

const measured = {};
for (const name of packages) {
	measured[name] = { lines: { covered: 0, total: 0 }, branches: { covered: 0, total: 0 } };
	for (const source of shipped) {
		if (!source.startsWith(`packages/${name}/src/`)) continue;
		for (const metric of ['lines', 'branches']) {
			measured[name][metric].covered += files.get(source)[metric].covered;
			measured[name][metric].total += files.get(source)[metric].total;
		}
	}
}
writeFileSync(resolve(root, 'coverage/measured.json'), `${JSON.stringify(measured, null, '\t')}\n`);
