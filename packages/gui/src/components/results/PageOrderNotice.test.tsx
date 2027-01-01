// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ResultsPanel } from '@/components/layout/ResultsPanel';
import { type QueryResult, useResultsStore } from '@/stores/results-store';

afterEach(() => {
	cleanup();
	useResultsStore.setState({ result: null });
});

const show = (result: Partial<QueryResult> | null) => {
	useResultsStore.setState({
		activeTab: 'sql',
		result: result && {
			columns: ['id'],
			rows: [{ id: 1 }],
			durationMs: 5,
			truncated: false,
			...result,
		},
	});
	render(<ResultsPanel />);
	return screen.queryByText(/equal sort values/)?.textContent;
};

describe('the notice about the order of the pages', () => {
	it('says how to keep the order when more pages remain', () => {
		expect(show({ truncated: true, cursorId: 'c1' })).toBe(
			'The next pages can repeat or miss rows that have equal sort values. To avoid this, add a unique column to the ORDER BY.',
		);
	});

	it.each([
		['before a query', null],
		['when the result is complete', {}],
		['when no other page can be read', { truncated: true }],
	])('shows nothing %s', (_name, result) => {
		expect(show(result)).toBeUndefined();
	});
});
