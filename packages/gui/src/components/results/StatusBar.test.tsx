// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { type QueryResult, useResultsStore } from '@/stores/results-store';
import { StatusBar } from './StatusBar';

afterEach(() => {
	cleanup();
	useResultsStore.setState({ result: null });
});

const id = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ id: i }));

describe('StatusBar', () => {
	it.each<[name: string, result: Partial<QueryResult>, text: string]>([
		['a write', { totalRows: 1 }, '1 row affected · 5.0ms'],
		['a write of two rows', { totalRows: 2 }, '2 rows affected · 5.0ms'],
		['a read of one row', { columns: ['id'], rows: id(1) }, '1 row · 5.0ms'],
		['a write of no row', { totalRows: 0 }, '0 rows affected · 5.0ms'],
		['a statement without a count', {}, 'Done · 5.0ms'],
		['an empty read', { columns: ['id'] }, '0 rows · 5.0ms'],
		['a read without columns', { rows: [{}, {}] }, '2 rows · 5.0ms'],
		[
			'a write that returns its rows',
			{ columns: ['id'], rows: id(2), totalRows: 2 },
			'2 rows · 5.0ms',
		],
		[
			'a truncated read',
			{ columns: ['id'], rows: id(2), truncated: true },
			'2 rows of ?+ rows (truncated) · 5.0ms',
		],
	])('shows %s', (_name, result, text) => {
		useResultsStore.setState({
			executing: false,
			error: null,
			result: { columns: [], rows: [], durationMs: 5, ...result },
		});
		const { container } = render(<StatusBar />);
		expect(container.querySelector('span')?.textContent).toBe(text);
	});
});
