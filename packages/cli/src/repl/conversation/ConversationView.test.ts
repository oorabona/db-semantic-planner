import nodeConsole from 'node:console';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OutputLayout } from '../engine/engine-types.js';
import type { ExecutionResult } from '../types.js';
import { ConversationView } from './ConversationView.js';

// Ink builds its own console, which the console of the test runner does not allow.
beforeAll(() => vi.stubGlobal('console', nodeConsole));
afterAll(() => vi.unstubAllGlobals());

function show(outputLayout: OutputLayout, result: Partial<ExecutionResult>) {
	return renderToString(
		createElement(ConversationView, {
			entries: [
				{
					id: 1,
					input: '',
					events: [
						{
							type: 'execution-result',
							result: {
								rows: [],
								columns: [],
								rowCount: 0,
								executionTimeMs: 5,
								...result,
							},
							query: { sql: 'SELECT 1', params: [] },
						},
					],
				},
			] as never,
			outputLayout,
			planVerbosity: 'normal',
		}),
	);
}

const cases: [name: string, result: Partial<ExecutionResult>, text: string][] =
	[
		['a write', { rowCount: 1, affectedRows: 3 }, '3 rows affected'],
		['a write of one row', { rowCount: 1, affectedRows: 1 }, '1 row affected'],
		['a write of no row', { affectedRows: 0 }, '0 rows affected'],
		['a read without rows', { columns: ['id'] }, '0 rows'],
		['a statement that counts no rows', {}, 'Done'],
		['an error without a message', { error: '' }, 'PostgreSQL gave no message'],
		['an error', { error: 'no such column' }, 'no such column'],
	];

describe('the result of a statement', () => {
	it.each(cases)('full layout: %s', (_name, result, text) => {
		const lines = show('full', result)
			.split('\n')
			.map((line) => line.trim());
		expect(lines).toContain(
			result.error === undefined ? `${text} (5ms)` : text,
		);
	});

	it.each(cases)('compact layout: %s', (_name, result, text) => {
		const line = show('compact', result).trim();
		expect(line).toBe(
			result.error === undefined ? `✓ ${text} · 5ms` : `✗ ${text}`,
		);
	});

	it.each<[name: string, result: Partial<ExecutionResult>]>([
		['of a read without columns', { rows: [{}, {}], rowCount: 2 }],
		[
			'that a write returns',
			{
				rows: [{ id: 1 }, { id: 2 }],
				columns: ['id'],
				rowCount: 2,
				affectedRows: 5,
			},
		],
	])('compact layout: counts the rows %s', (_name, result) => {
		expect(show('compact', result).trim()).toBe('✓ 2 rows · 5ms');
	});
});
