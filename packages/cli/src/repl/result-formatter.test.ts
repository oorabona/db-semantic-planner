import nodeConsole from 'node:console';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../config.js';
import type { ExecutionResult } from './db-connection.js';
import { ExecutionResultDisplay } from './result-formatter.js';

// Ink builds its own console, which the console of the test runner does not allow.
beforeAll(() => vi.stubGlobal('console', nodeConsole));
afterAll(() => vi.unstubAllGlobals());

async function display(result: Partial<ExecutionResult>): Promise<string> {
	const stdout = new PassThrough();
	let text = '';
	stdout.setEncoding('utf8');
	stdout.on('data', (chunk: string) => {
		text += chunk;
	});
	const terminal = render(
		createElement(ExecutionResultDisplay, {
			result: {
				rows: [],
				columns: [],
				rowCount: 0,
				executionTimeMs: 5,
				...result,
			},
		}),
		{ stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
	);
	try {
		await terminal.waitUntilRenderFlush();
		await setImmediate();
		await terminal.waitUntilRenderFlush();
	} finally {
		terminal.unmount();
	}
	await terminal.waitUntilExit();
	return text;
}

const rowsOf = (length: number) =>
	Array.from({ length }, (_, i) => ({ code: `row-${i + 1}.` }));

describe('ExecutionResultDisplay', () => {
	it('shows the first 100 rows of a larger result and says so', async () => {
		const output = await display({
			rows: rowsOf(101),
			columns: ['code'],
			rowCount: 101,
		});
		expect(output).toContain('row-1.');
		expect(output).toContain('row-100.');
		expect(output).not.toContain('row-101.');
		expect(output).toContain('101 rows (5ms) (truncated, showing first 100)');
	});

	it('says so when only the first 100 rows were kept', async () => {
		expect(
			await display({ rows: rowsOf(100), columns: ['code'], rowCount: 150 }),
		).toContain('150 rows (5ms) (truncated, showing first 100)');
	});

	it('shows a result of 100 rows whole', async () => {
		const output = await display({
			rows: rowsOf(100),
			columns: ['code'],
			rowCount: 100,
		});
		expect(output).toContain('row-1.');
		expect(output).toContain('row-100.');
		expect(output).toContain('100 rows (5ms)');
		expect(output).not.toContain('truncated');
	});

	it('writes the control characters of a value, a name and an error', async () => {
		const table = await display({
			rows: [{ 'n\u009b8m': 'v\u001b[8m' }],
			columns: ['n\u009b8m'],
			rowCount: 1,
		});
		expect(table).toContain('n\\u009b8m');
		expect(table).toContain('v\\u001b[8m');
		// A table that cuts its lines would leave the carriage return alone.
		const style = vi.spyOn(config, 'getTable').mockReturnValue({
			...config.getTable(),
			overflow: 'truncate',
		});
		const lines = await display({
			rows: [{ 'c\r\nd': 'a\r\nb' }, { 'c\r\nd': 'a wide value' }],
			columns: ['c\r\nd'],
			rowCount: 2,
		}).finally(() => style.mockRestore());
		expect(lines).toContain('c d');
		expect(lines).toContain('a b');
		expect(lines).not.toContain('\r');
		expect(await display({ error: 'e\u001b[8m\u0007' })).toContain(
			'e\\u001b[8m\\u0007',
		);
	});

	it('shows each of the columns that have the same name (#2055)', async () => {
		const output = await display({
			rows: Array(101).fill(Object.fromEntries([['__proto__', 2]])),
			texts: Array(101).fill(Object.fromEntries([['__proto__', '2']])),
			repeated: {
				rows: Array.from({ length: 101 }, (_, i) => [Infinity, i + 1, 2]),
				texts: Array.from({ length: 101 }, (_, i) => [
					'infinity',
					`${i + 1}`,
					'2',
				]),
			},
			columns: ['__proto__', 'note', '__proto__'],
			rowCount: 101,
		});
		const cells = output
			.split('\n')
			.map((line) => line.split(/[ │|]+/).filter(Boolean));
		expect(cells).toContainEqual(['__proto__', 'note', '__proto__']);
		expect(cells).toContainEqual(['infinity', '100', '2']);
		expect(cells).not.toContainEqual(['infinity', '101', '2']);
	});

	it('shows the text of PostgreSQL where JavaScript cannot print the value', async () => {
		const output = await display({
			rows: [
				{ hired: new Date('2026-01-01T23:00:00Z'), badge: Buffer.from([0]) },
				{ hired: Number.POSITIVE_INFINITY, badge: null },
				{ hired: [new Date('2026-01-01T23:00:00Z')], badge: null },
			],
			texts: [
				{ hired: '2026-01-02', badge: '\\x00' },
				{ hired: 'infinity', badge: null },
				{ hired: '{2026-01-02}', badge: 'null' },
			],
			columns: ['hired', 'badge'],
			rowCount: 3,
		});
		const cells = output
			.split('\n')
			.map((line) => line.match(/[\w\\"{}[\]:.-]+/g)?.join(' '));
		expect(cells).toContain('2026-01-02 \\x00');
		expect(cells).toContain('infinity NULL');
		expect(cells).toContain('{2026-01-02} NULL');
	});

	it('shows the numbers inside a JSON value as PostgreSQL wrote them (#2075)', async () => {
		const output = await display({
			rows: [{ note: { n: 9007199254740992 }, amount: -9007199254740992 }],
			texts: [
				{ note: '{"n":9007199254740993}', amount: '-9007199254740993.50' },
			],
			columns: ['note', 'amount'],
			types: [3802, 114],
			rowCount: 1,
		});
		const cells = output
			.split('\n')
			.map((line) => line.split(/[ │|]+/).filter(Boolean));
		expect(cells).toContainEqual([
			'{"n":9007199254740993}',
			'-9007199254740993.50',
		]);
	});
});
