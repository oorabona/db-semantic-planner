import nodeConsole from 'node:console';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { InspectionPanel } from './InspectionPanel.js';

// Ink builds its own console, which the console of the test runner does not allow.
beforeAll(() => vi.stubGlobal('console', nodeConsole));
afterAll(() => vi.unstubAllGlobals());

const ran = {
	rows: [{ id: 7 }],
	columns: ['id'],
	rowCount: 1,
	executionTimeMs: 5,
};

it.each([
	['sql', 'before', null],
	['sql', 'after', ran],
	['dump', 'before', null],
	['dump', 'after', ran],
] as const)(
	'shows every statement of a program that writes in the %s view, %s the run',
	(view, _when, executionResult) => {
		const last = {
			sql: 'SELECT old.id FROM old WHERE old.id = $1',
			params: [7],
		};
		const text = renderToString(
			createElement(InspectionPanel, {
				view,
				queryResult: {
					...last,
					hasWrites: true,
					sequence: [
						{
							kind: 'query',
							bindName: 'old',
							sql: 'SELECT employees.id FROM employees',
							params: [3],
						},
						{ kind: 'mutation', sql: 'DELETE FROM employees', params: [] },
						{ kind: 'query', ...last },
					],
				},
				executionResult,
				execMode: executionResult !== null,
				onViewChange: () => {},
			}),
		)
			.replaceAll(/[│┌┐└┘─]/g, ' ')
			.replaceAll(/\s+/g, ' ');
		expect(text).toContain(
			'Statement 1 of 3, bind old: SELECT employees.id FROM employees Parameters: [3] Statement 2 of 3: DELETE FROM employees Statement 3 of 3: SELECT old.id FROM old WHERE old.id = $1 Parameters: [7] The rows of a write, and of a bind kept from before a write, are not known before the run: the SQL shown reads them from an empty list.',
		);
	},
);
