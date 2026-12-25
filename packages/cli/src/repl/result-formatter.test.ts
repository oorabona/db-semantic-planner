import nodeConsole from 'node:console';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExecutionResult } from './db-connection.js';
import { ExecutionResultDisplay } from './result-formatter.js';

// Ink builds its own console, which the console of the test runner does not allow.
beforeAll(() => vi.stubGlobal('console', nodeConsole));
afterAll(() => vi.unstubAllGlobals());

function display(result: Partial<ExecutionResult>): string {
	return renderToString(
		createElement(ExecutionResultDisplay, {
			result: {
				rows: [],
				columns: [],
				rowCount: 0,
				executionTimeMs: 5,
				...result,
			},
		}),
	);
}

const rowsOf = (length: number) =>
	Array.from({ length }, (_, i) => ({ code: `row-${i + 1}.` }));

describe('ExecutionResultDisplay', () => {
	it('shows the first 100 rows of a larger result and says so', () => {
		const output = display({
			rows: rowsOf(101),
			columns: ['code'],
			rowCount: 101,
		});
		expect(output).toContain('row-1.');
		expect(output).toContain('row-100.');
		expect(output).not.toContain('row-101.');
		expect(output).toContain('101 rows (5ms) (truncated, showing first 100)');
	});

	it('says so when only the first 100 rows were kept', () => {
		expect(
			display({ rows: rowsOf(100), columns: ['code'], rowCount: 150 }),
		).toContain('150 rows (5ms) (truncated, showing first 100)');
	});

	it('shows a result of 100 rows whole', () => {
		const output = display({
			rows: rowsOf(100),
			columns: ['code'],
			rowCount: 100,
		});
		expect(output).toContain('row-1.');
		expect(output).toContain('row-100.');
		expect(output).toContain('100 rows (5ms)');
		expect(output).not.toContain('truncated');
	});

	it('shows each of the columns that have the same name (#2055)', () => {
		const output = display({
			rows: [{ id: 2 }],
			texts: [{ id: '2' }],
			repeated: {
				keys: ['id\x000\x00', 'id'],
				rows: [{ 'id\x000\x00': 1 }],
				texts: [{ 'id\x000\x00': '1' }],
			},
			columns: ['id', 'id'],
			rowCount: 1,
		});
		expect(output).toMatch(/id[ │]+id/);
		expect(output).toMatch(/1[ │]+2[ │]*\n/);
	});

	it('shows the text of PostgreSQL where JavaScript cannot print the value', () => {
		const output = display({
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
});
