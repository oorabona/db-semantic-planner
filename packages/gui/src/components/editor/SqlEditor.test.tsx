// @vitest-environment jsdom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConnectionStore } from '@/stores/connection-store';
import { useEditorStore } from '@/stores/editor-store';
import { useHistoryStore } from '@/stores/history-store';
import { SqlEditor } from './SqlEditor';

const { executeSQL } = vi.hoisted(() => ({ executeSQL: vi.fn() }));

vi.mock('@/lib/ipc', () => ({ sidecarApi: { executeSQL } }));
vi.mock('./MonacoWrapper', () => ({ MonacoWrapper: () => null }));

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('SqlEditor', () => {
	it.each([
		['a write of two rows', { rows: [], columns: [], totalRows: 2 }, 2],
		['a write of no row', { rows: [], columns: [], totalRows: 0 }, 0],
		['a statement without a count', { rows: [], columns: [] }, null],
		[
			'a truncated read',
			{ rows: [{ id: 1 }, { id: 2 }], columns: ['id'], truncated: true },
			2,
		],
		['a read without columns', { rows: [{}, {}], columns: [] }, 2],
	])(
		'stores in the history the rows of %s',
		async (_name, answer, rowCount) => {
			executeSQL.mockResolvedValue({ durationMs: 5, ...answer });
			const addEntry = vi.fn();
			vi.spyOn(useHistoryStore, 'getState').mockReturnValue({
				addEntry,
			} as never);
			useConnectionStore.setState({
				active: {
					connectionId: 'c1',
					profileId: 'p1',
					database: 'shop',
					schema: 'public',
				},
			});
			useEditorStore.setState({
				tabs: [
					{ id: 't1', title: 'Query', language: 'sql', content: 'SELECT 1' },
				] as never,
				activeTabId: 't1',
			});

			render(<SqlEditor />);
			fireEvent.click(screen.getByTitle(/^Run query/));

			await waitFor(() => expect(addEntry).toHaveBeenCalledTimes(1));
			expect(addEntry.mock.calls[0]?.[0]).toMatchObject({
				query: 'SELECT 1',
				success: true,
				rowCount,
			});
		},
	);
});
