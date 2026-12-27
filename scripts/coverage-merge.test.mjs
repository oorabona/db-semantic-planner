import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));

const SOURCE = `export function pick(choice: number): string {
	if (choice === 1) {
		return 'one';
	}
	if (choice === 2) {
		return 'two';
	}
	if (choice === 3) {
		return 'three';
	}
	return 'other';
}
`;

test('adds up every run while keeping packages with identical source text separate', () => {
	const dir = mkdtempSync(join(tmpdir(), 'coverage-merge-'));
	const write = (path, text) => {
		mkdirSync(join(dir, path, '..'), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const collect = (root, filter = [], env = {}) =>
		execFileSync(
			process.execPath,
			[
				join(repository, 'node_modules/vitest/vitest.mjs'),
				'run',
				...filter,
				'--coverage',
				'--coverage.provider=custom',
				`--coverage.customProviderModule=${join(dir, 'scripts/coverage-provider.mjs')}`,
			],
			{ cwd: join(dir, root), stdio: 'pipe', env: { ...process.env, ...env } },
		);
	try {
		mkdirSync(join(dir, 'scripts'));
		for (const script of ['coverage-provider.mjs', 'coverage-merge.mjs']) {
			copyFileSync(join(repository, 'scripts', script), join(dir, 'scripts', script));
		}
		symlinkSync(join(repository, 'node_modules'), join(dir, 'node_modules'), 'junction');
		for (const name of ['types', 'nql']) mkdirSync(join(dir, 'packages', name, 'dist'), { recursive: true });
		for (const name of ['core', 'adapter-pgsql', 'adapter-sqlite']) {
			write(`packages/${name}/src/same.ts`, SOURCE);
			write(`packages/${name}/dist/index.js.map`, JSON.stringify({ sources: ['../src/same.ts'] }));
		}
		// Core's copy runs its first case. The adapter's runs its first case in its
		// own tests, its second in core's, its third in one E2E shard and its last
		// return in the other.
		write(
			'packages/core/src/same.test.ts',
			`import { expect, test } from 'vitest';
import { pick } from './same.js';
import { pick as sibling } from '../../adapter-pgsql/src/same.js';
test('runs', () => { expect([pick(1), sibling(2)]).toEqual(['one', 'two']); });
`,
		);
		write(
			'packages/adapter-pgsql/src/same.test.ts',
			`import { expect, test } from 'vitest';
import { pick } from './same.js';
test('runs', () => { expect(pick(1)).toBe('one'); });
`,
		);
		write(
			'packages/adapter-sqlite/src/same.test.ts',
			`import { expect, test } from 'vitest';
import { pick } from './same.js';
test('runs', () => { expect(pick(2)).toBe('two'); });
`,
		);
		write(
			'tests/e2e/three.test.ts',
			`import { expect, test } from 'vitest';
import { pick } from '../../packages/adapter-pgsql/src/same.js';
test('runs', () => { expect(pick(3)).toBe('three'); });
`,
		);
		write(
			'tests/e2e/other.test.ts',
			`import { expect, test } from 'vitest';
import { pick } from '../../packages/adapter-pgsql/src/same.js';
test('runs', () => { expect(pick(4)).toBe('other'); });
`,
		);
		collect('packages/core');
		collect('packages/adapter-pgsql');
		collect('packages/adapter-sqlite');
		collect('.', ['tests/e2e/three'], { DBSP_COVERAGE_RUN: 'e2e-a' });
		collect('.', ['tests/e2e/other'], { DBSP_COVERAGE_RUN: 'e2e-b' });
		// The merge requires these runs; a copy of core's adds nothing.
		for (const run of ['types', 'nql', 'cli', 'mcp-server']) {
			cpSync(join(dir, 'coverage/profiles/core'), join(dir, 'coverage/profiles', run), { recursive: true });
		}
		execFileSync(process.execPath, [join(dir, 'scripts/coverage-merge.mjs')], { cwd: dir, stdio: 'pipe' });

		const measured = JSON.parse(readFileSync(join(dir, 'coverage/measured.json'), 'utf8'));
		assert.deepEqual(measured.core, {
			lines: { covered: 5, total: 12 },
			branches: { covered: 1, total: 6 },
		});
		assert.deepEqual(measured['adapter-sqlite'], {
			lines: { covered: 5, total: 12 },
			branches: { covered: 2, total: 6 },
		});
		// Each shard adds the case only it runs.
		assert.deepEqual(measured['adapter-pgsql'], {
			lines: { covered: 12, total: 12 },
			branches: { covered: 6, total: 6 },
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
