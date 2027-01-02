import nodeConsole from 'node:console';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../config.js';
import type { ExecutionResult } from './db-connection.js';
import {
	ExecutionResultDisplay,
	ResultTableWidth,
} from './result-formatter.js';

// Ink builds its own console, which the console of the test runner does not allow.
beforeAll(() => vi.stubGlobal('console', nodeConsole));
afterAll(() => vi.unstubAllGlobals());

function resultView(result: ExecutionResult, width?: number) {
	return createElement(
		ResultTableWidth,
		{ value: width },
		createElement(ExecutionResultDisplay, { result }),
	);
}

function renderResult(view: ReturnType<typeof resultView>) {
	const stdout = new PassThrough();
	let text = '';
	stdout.setEncoding('utf8');
	stdout.on('data', (chunk: string) => {
		text += chunk;
	});
	const terminal = render(view, {
		stdout: stdout as unknown as NodeJS.WriteStream,
		patchConsole: false,
		debug: true,
	});
	const exited = terminal.waitUntilExit();
	return {
		async output() {
			await terminal.waitUntilRenderFlush();
			await setImmediate();
			await terminal.waitUntilRenderFlush();
			return text;
		},
		rerender: terminal.rerender,
		async close() {
			terminal.unmount();
			await exited;
		},
	};
}

async function display(result: Partial<ExecutionResult>): Promise<string> {
	const terminal = renderResult(
		resultView({
			rows: [],
			columns: [],
			rowCount: 0,
			executionTimeMs: 5,
			...result,
		}),
	);
	try {
		return await terminal.output();
	} finally {
		await terminal.close();
	}
}

const rowsOf = (length: number) =>
	Array.from({ length }, (_, i) => ({ code: `row-${i + 1}.` }));

describe('ExecutionResultDisplay', () => {
	it('replaces a PostgreSQL table when the result, style or width changes', async () => {
		const first = {
			rows: [{ a: 'before' }],
			columns: ['a'],
			rowCount: 1,
			executionTimeMs: 5,
		};
		const second = {
			rows: [{ a: 'abcdefghijklmno' }],
			columns: ['a'],
			rowCount: 1,
			executionTimeMs: 5,
		};
		const style = vi.spyOn(config, 'getTable');
		const options = { ...config.getTable(), borderStyle: 'all' as const };
		style.mockReturnValue({ ...options, padding: 1, overflow: 'wrap' });
		const terminal = renderResult(resultView(first, 40));
		try {
			const before = await terminal.output();
			expect(before).toContain('│ before │');
			terminal.rerender(resultView(second, 40));
			const updated = await terminal.output();
			expect(updated.slice(before.length)).toContain('│ abcdefghijklmno │');
			expect(updated.slice(before.length)).not.toContain('│ before │');

			style.mockReturnValue({ ...options, padding: 2, overflow: 'wrap' });
			terminal.rerender(resultView(second, 40));
			const padded = await terminal.output();
			expect(padded.slice(updated.length)).toContain('│  abcdefghijklmno  │');

			terminal.rerender(resultView(second, 14));
			const narrowed = (await terminal.output()).slice(padded.length);
			expect(narrowed).toContain('┌────────────┐');
			expect(narrowed).toContain('│  abcdefgh  │');
			expect(narrowed).toContain('│  ijklmno   │');
		} finally {
			style.mockRestore();
			await terminal.close();
		}
	});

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
				rows: Array.from({ length: 101 }, (_, i) => ['infinity', i + 1, 2]),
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
