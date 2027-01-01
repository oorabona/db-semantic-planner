import nodeConsole from 'node:console';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OutputLayout } from '../engine/engine-types.js';
import type { ExecutionResult, QueryResult } from '../types.js';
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
		['a program', { rowCount: 3, affectedRows: 5 }, '5 rows affected'],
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

describe('the SQL of a program that writes', () => {
	const query: QueryResult = {
		sql: 'SELECT w.id FROM w WHERE w.id = $1',
		params: [7],
		hasWrites: true,
		sequence: [
			{
				kind: 'mutation',
				bindName: 'w',
				sql: 'DELETE FROM employees RETURNING employees.id AS id',
				params: [3],
			},
			{
				kind: 'query',
				sql: 'SELECT w.id FROM w WHERE w.id = $1',
				params: [7],
			},
		],
	};
	const ran = {
		type: 'execution-result',
		result: {
			rows: [],
			columns: [],
			rowCount: 3,
			affectedRows: 5,
			executionTimeMs: 5,
		},
		query,
	};
	const conversation = (outputLayout: OutputLayout, after: unknown[]) =>
		renderToString(
			createElement(ConversationView, {
				entries: [
					{
						id: 1,
						input: '',
						events: [{ type: 'query-result', result: query }, ...after],
					},
				],
				outputLayout,
				planVerbosity: 'normal',
			} as never),
		);

	it.each([
		['full', '5 rows affected (5ms)'],
		['compact', '✓ 5 rows affected · 5ms'],
	] as const)(
		'counts the rows of all its writes in the %s layout',
		(outputLayout, count) => {
			const lines = conversation(outputLayout, [ran])
				.split('\n')
				.map((line) => line.trim());
			expect(lines).toContain(count);
		},
	);

	it.each([
		['full', 'before', []],
		['full', 'after', [ran]],
		['sql', 'before', []],
		['sql', 'after', [ran]],
	] as const)(
		'shows every statement in the %s layout, %s the run',
		(outputLayout, _when, after) => {
			const text = conversation(outputLayout, [...after])
				.replaceAll(/[│┌┐└┘─]/g, ' ')
				.replaceAll(/\s+/g, ' ');
			expect(text).toContain(
				'Statement 1 of 2, bind w: DELETE FROM employees RETURNING employees.id AS id Parameters: [3] Statement 2 of 2: SELECT w.id FROM w WHERE w.id = $1 Parameters: [7] The rows of a write, and of a bind kept from before a write, are not known before the run: the SQL shown reads them from an empty list.',
			);
		},
	);
});
