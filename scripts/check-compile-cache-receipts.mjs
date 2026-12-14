import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = process.argv[2];
assert(directory, 'Supply the receipt directory for this test run');

const invocations = ['adapter-pgsql', 'cli', 'core', 'docs', 'e2e', 'gui', 'mcp-server', 'nql', 'types'];
const families = ['comparison', 'join', 'any'];
const shapes = [...families, 'other'];
const counts = () => ({ comparison: 0, join: 0, any: 0, other: 0 });
const total = counts();
const reports = new Map(invocations.map((name) => [name, { active: false, suites: 0, verified: counts() }]));

for (const name of readdirSync(directory).filter((file) => file.endsWith('.json'))) {
	const receipt = JSON.parse(readFileSync(join(directory, name), 'utf8'));
	const report = reports.get(receipt.invocation);
	assert(report, `Unexpected compile cache test invocation: ${name}`);
	assert(receipt.active && receipt.modules.length, `Missing verification activation: ${name}`);
	report.active = true;
	report.suites++;
	for (const module of receipt.modules) {
		const hits = shapes.reduce((sum, family) => sum + module.verified[family], 0);
		assert(['source', 'distribution'].includes(module.source), `Missing module provenance: ${name}`);
		assert.equal(module.hits, hits, `Missing verified binds: ${name}`);
		assert.equal(module.verifiedPlans, hits, `Missing control plans: ${name}`);
		assert.equal(module.verifiedCompiles, hits, `Missing control compiles: ${name}`);
		for (const family of shapes) {
			report.verified[family] += module.verified[family];
			total[family] += module.verified[family];
		}
	}
}

const reportDirectory = join(directory, 'reports');
mkdirSync(reportDirectory);
for (const [invocation, report] of reports) {
	assert(report.active, `Missing verification receipt: ${invocation}`);
	writeFileSync(join(reportDirectory, `${invocation}.json`), JSON.stringify({ invocation, ...report }), { flag: 'wx' });
	console.log(invocation, report.verified);
}
assert(Object.values(reports.get('e2e').verified).some((value) => value > 0), 'No verified e2e hit');
for (const family of families) assert(total[family] > 0, `No verified ${family} hit`);
