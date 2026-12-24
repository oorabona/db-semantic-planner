/**
 * Report coverage/measured.json per package and fail when a line or branch
 * fraction is below the baseline.
 *
 *   node scripts/coverage-ratchet.mjs <revision of main>
 *
 * The floor is .github/coverage/monocart-baseline.json as committed in that
 * revision, so editing the file in a pull request does not lower the floor. The
 * check guards against an unnoticed loss, not against a pull request that
 * rewrites it. To raise the floor, copy coverage/measured.json, which the CI
 * artifact carries, over the baseline. Only a revision without a baseline falls
 * back to the checkout's own file, which is how the first one lands.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const BASELINE = '.github/coverage/monocart-baseline.json';
const packages = ['types', 'nql', 'core', 'adapter-pgsql'];
const metrics = ['lines', 'branches'];

const revision = process.argv[2];
if (!revision) throw new Error('Name the revision of main that holds the baseline');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

function read(text, origin) {
	const counts = JSON.parse(text);
	for (const name of packages) {
		for (const metric of metrics) {
			const { covered, total } = counts[name]?.[metric] ?? {};
			if (!Number.isInteger(covered) || !Number.isInteger(total) || covered < 0 || total < 1 || covered > total) {
				throw new Error(`${origin} has no valid ${metric} count for ${name}`);
			}
		}
	}
	return counts;
}

// Exact: a rounded percentage would hide a loss of one line in 100,000.
const below = (a, b) => a.covered * b.total < b.covered * a.total;
const percent = ({ covered, total }) => `${((100 * covered) / total).toFixed(2)}% (${covered}/${total})`;

const measured = read(readFileSync('coverage/measured.json', 'utf8'), 'coverage/measured.json');
const own = read(readFileSync(BASELINE, 'utf8'), BASELINE);
const onMain = git('ls-tree', '--name-only', revision, '--', BASELINE) !== '';
const floor = onMain ? read(git('show', `${revision}:${BASELINE}`), `${revision}:${BASELINE}`) : own;

const failures = [];
const rows = packages.map((name) => {
	const cells = metrics.flatMap((metric) => {
		const [now, main, next] = [measured, floor, own].map((counts) => counts[name][metric]);
		const lost = below(now, main);
		if (lost) failures.push(`${name}: ${metric} fell from ${percent(main)} to ${percent(now)}`);
		if (below(next, main)) failures.push(`${name}: ${BASELINE} lowers ${metric} from ${percent(main)} to ${percent(next)}`);
		else if (!lost && below(now, next)) failures.push(`${name}: ${BASELINE} claims ${metric} ${percent(next)}, measured ${percent(now)}`);
		return [`${percent(now)}${lost ? ' ❌' : ''}`, percent(main)];
	});
	return `| \`${name}\` | ${cells.join(' | ')} |`;
});

const report = [
	'### Coverage, unit and PostgreSQL 18 E2E',
	'',
	'| Package | Lines | Baseline | Branches | Baseline |',
	'| --- | ---: | ---: | ---: | ---: |',
	...rows,
	'',
	...failures.map((failure) => `- ${failure}`),
	'',
].join('\n');
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
if (failures.length > 0) process.exitCode = 1;
