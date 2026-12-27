import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./coverage-ratchet.mjs', import.meta.url));
const BASELINE = '.github/coverage/monocart-baseline.json';

const counts = (changes = {}) => ({
	types: { lines: { covered: 90, total: 100 }, branches: { covered: 40, total: 50 } },
	nql: { lines: { covered: 90, total: 100 }, branches: { covered: 40, total: 50 } },
	core: { lines: { covered: 90, total: 100 }, branches: { covered: 40, total: 50 } },
	'adapter-pgsql': { lines: { covered: 90001, total: 100000 }, branches: { covered: 40, total: 50 } },
	'adapter-sqlite': { lines: { covered: 7, total: 7 }, branches: { covered: 1, total: 1 } },
	...changes,
});

/** Commit `main` as the baseline, put `own` in the checkout, and run the check. */
function check({ main = counts(), own = main, measured, revision = 'HEAD' }) {
	const dir = mkdtempSync(join(tmpdir(), 'coverage-ratchet-'));
	const git = (...args) =>
		execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
			cwd: dir,
			stdio: 'ignore',
		});
	try {
		mkdirSync(join(dir, '.github/coverage'), { recursive: true });
		mkdirSync(join(dir, 'coverage'));
		git('init');
		if (main) {
			writeFileSync(join(dir, BASELINE), JSON.stringify(main));
			git('add', '.');
		}
		git('commit', '--allow-empty', '-m', 'main');
		writeFileSync(join(dir, BASELINE), JSON.stringify(own));
		writeFileSync(join(dir, 'coverage/measured.json'), JSON.stringify(measured));
		const summary = join(dir, 'summary.md');
		writeFileSync(summary, '');
		const { status, stderr } = spawnSync(process.execPath, [SCRIPT, revision], {
			cwd: dir,
			encoding: 'utf8',
			env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
		});
		return { status, stderr, summary: readFileSync(summary, 'utf8') };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('passes on equal fractions, whatever the totals', () => {
	const result = check({
		measured: counts({ core: { lines: { covered: 180, total: 200 }, branches: { covered: 4, total: 5 } } }),
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		result.summary,
		`### Coverage, unit and PostgreSQL 18 E2E

| Package | Lines | Baseline | Branches | Baseline |
| --- | ---: | ---: | ---: | ---: |
| \`types\` | 90.00% (90/100) | 90.00% (90/100) | 80.00% (40/50) | 80.00% (40/50) |
| \`nql\` | 90.00% (90/100) | 90.00% (90/100) | 80.00% (40/50) | 80.00% (40/50) |
| \`core\` | 90.00% (180/200) | 90.00% (90/100) | 80.00% (4/5) | 80.00% (40/50) |
| \`adapter-pgsql\` | 90.00% (90001/100000) | 90.00% (90001/100000) | 80.00% (40/50) | 80.00% (40/50) |
| \`adapter-sqlite\` | 100.00% (7/7) | 100.00% (7/7) | 100.00% (1/1) | 100.00% (1/1) |

`,
	);
});

test('fails on one lost line that rounding hides, though another package improved', () => {
	const result = check({
		measured: counts({
			core: { lines: { covered: 100, total: 100 }, branches: { covered: 50, total: 50 } },
			'adapter-pgsql': { lines: { covered: 90000, total: 100000 }, branches: { covered: 40, total: 50 } },
		}),
	});
	assert.equal(result.status, 1);
	assert.match(result.summary, /^- adapter-pgsql: lines fell from 90\.00% \(90001\/100000\) to 90\.00% \(90000\/100000\)$/m);
});

test('fails on one lost branch', () => {
	const result = check({
		measured: counts({ nql: { lines: { covered: 90, total: 100 }, branches: { covered: 39, total: 50 } } }),
	});
	assert.equal(result.status, 1);
	assert.match(result.summary, /^- nql: branches fell from 80\.00% \(40\/50\) to 78\.00% \(39\/50\)$/m);
});

test('measures against main when the checkout lowers the baseline', () => {
	const lower = counts({ core: { lines: { covered: 80, total: 100 }, branches: { covered: 40, total: 50 } } });
	const result = check({ own: lower, measured: lower });
	assert.equal(result.status, 1);
	assert.match(result.summary, /^- core: lines fell from 90\.00% \(90\/100\) to 80\.00% \(80\/100\)$/m);
	const unused = check({ own: lower, measured: counts() });
	assert.equal(unused.status, 1);
	assert.match(unused.summary, /lowers lines from 90\.00% \(90\/100\) to 80\.00% \(80\/100\)$/m);
});

test('accepts a raised baseline only when the run reaches it', () => {
	const higher = counts({ core: { lines: { covered: 95, total: 100 }, branches: { covered: 40, total: 50 } } });
	assert.equal(check({ own: higher, measured: higher }).status, 0);
	assert.equal(check({ own: higher, measured: counts() }).status, 1);
});

test('uses the checkout baseline only when main has none', () => {
	assert.equal(check({ main: null, own: counts(), measured: counts() }).status, 0);
	const unknown = check({ measured: counts(), revision: 'no-such-revision' });
	assert.notEqual(unknown.status, 0);
	assert.equal(unknown.summary, '');
});

test('refuses a measurement without one of the packages', () => {
	const { core: _, ...partial } = counts();
	const result = check({ measured: partial });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /coverage\/measured\.json has no valid lines count for core/);
});

test('reports new SQLite coverage before it has a baseline', () => {
	const { 'adapter-sqlite': _, ...main } = counts();
	const result = check({ main, measured: counts() });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.summary, /^\| `adapter-sqlite` \| 100\.00% \(7\/7\) \| — \| 100\.00% \(1\/1\) \| — \|$/m);
	const empty = check({ main, measured: counts({
		'adapter-sqlite': { lines: { covered: 0, total: 0 }, branches: { covered: 0, total: 0 } },
	}) });
	assert.equal(empty.status, 1);
	assert.match(empty.stderr, /coverage\/measured\.json has no valid lines count for adapter-sqlite/);
});

test('refuses to remove an existing SQLite baseline', () => {
	const { 'adapter-sqlite': _, ...own } = counts();
	const result = check({ own, measured: counts() });
	assert.equal(result.status, 1);
	assert.match(result.summary, /adapter-sqlite: .+ removes the lines baseline/);
});
