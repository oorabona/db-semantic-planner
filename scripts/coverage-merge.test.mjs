import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));

test('counts two packages that ship the same text separately', () => {
	const dir = mkdtempSync(join(tmpdir(), 'coverage-merge-'));
	try {
		mkdirSync(join(dir, 'scripts'));
		for (const script of ['coverage-provider.mjs', 'coverage-merge.mjs']) {
			copyFileSync(join(repository, 'scripts', script), join(dir, 'scripts', script));
		}
		symlinkSync(join(repository, 'node_modules'), join(dir, 'node_modules'));
		for (const name of ['types', 'nql', 'core', 'adapter-pgsql']) {
			mkdirSync(join(dir, 'packages', name, 'dist'), { recursive: true });
		}
		// The same file twice: core runs both sides of the condition, the adapter one.
		const calls = { core: 'pick(true); pick(false);', 'adapter-pgsql': 'pick(true);' };
		for (const [name, body] of Object.entries(calls)) {
			const root = join(dir, 'packages', name);
			mkdirSync(join(root, 'src'));
			writeFileSync(
				join(root, 'src/same.ts'),
				"export function pick(first: boolean): string {\n\tif (first) {\n\t\treturn 'first';\n\t} else {\n\t\treturn 'second';\n\t}\n}\n",
			);
			writeFileSync(
				join(root, 'src/same.test.ts'),
				`import { test } from 'vitest';\nimport { pick } from './same.js';\ntest('runs', () => { ${body} });\n`,
			);
			writeFileSync(join(root, 'dist/index.js.map'), JSON.stringify({ sources: ['../src/same.ts'] }));
			execFileSync(
				process.execPath,
				[
					join(repository, 'node_modules/vitest/vitest.mjs'),
					'run',
					'--coverage',
					'--coverage.provider=custom',
					`--coverage.customProviderModule=${join(dir, 'scripts/coverage-provider.mjs')}`,
				],
				{ cwd: root, stdio: 'pipe' },
			);
		}
		// The merge reads every collected run; the others add nothing here.
		const profiles = join(dir, 'coverage/profiles');
		for (const run of ['types', 'nql', 'cli', 'mcp-server', 'e2e']) {
			cpSync(join(profiles, 'core'), join(profiles, run), { recursive: true });
		}
		execFileSync(process.execPath, [join(dir, 'scripts/coverage-merge.mjs')], { cwd: dir, stdio: 'pipe' });

		const measured = JSON.parse(readFileSync(join(dir, 'coverage/measured.json'), 'utf8'));
		assert.deepEqual(measured.core.branches, { covered: 2, total: 2 });
		assert.deepEqual(measured['adapter-pgsql'].branches, { covered: 1, total: 2 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
