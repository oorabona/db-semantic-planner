import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error('Run the unit tests through pnpm');

const args = process.argv.slice(2);
const workspace = ['-r', '--filter', './packages/*'];
const verification = process.env.DBSP_COMPILE_CACHE_RECEIPTS;

function run(argv, env = process.env) {
	const result = spawnSync(process.execPath, [pnpm, ...argv], {
		env,
		stdio: 'inherit',
	});
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

if (verification) {
	const externalConfigs = ['cli', 'gui'];
	const excluded = externalConfigs.flatMap((name) => ['--filter', `!./packages/${name}`]);
	run([...workspace, ...excluded, 'test', ...args]);
	const config = fileURLToPath(new URL('../tests/compile-cache/vitest-external-config.ts', import.meta.url));
	for (const name of externalConfigs) {
		run(['-C', `packages/${name}`, 'exec', 'vitest', 'run', '--config', config, ...args], {
			...process.env,
			DBSP_COMPILE_CACHE_INVOCATION: name,
		});
	}
} else if (process.env.DBSP_COVERAGE) {
	// The four measured packages and the two command-line front ends, the list
	// coverage-merge.mjs reads back. The GUI and docs suites run as usual: what
	// they alone execute counts as uncovered. Collecting slows the slowest cases
	// past Vitest's 5 s default.
	const collected = ['types', 'nql', 'core', 'adapter-pgsql', 'cli', 'mcp-server'];
	const provider = fileURLToPath(new URL('./coverage-provider.mjs', import.meta.url));
	run([
		'-r',
		...collected.flatMap((name) => ['--filter', `./packages/${name}`]),
		'test',
		'--coverage',
		'--coverage.provider=custom',
		`--coverage.customProviderModule=${provider}`,
		'--testTimeout=30000',
		...args,
	]);
	run([...workspace, ...collected.flatMap((name) => ['--filter', `!./packages/${name}`]), 'test', ...args]);
} else run([...workspace, 'test', ...args]);
