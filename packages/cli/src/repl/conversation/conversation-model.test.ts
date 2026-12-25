import { describe, expect, it } from 'vitest';
import { ConversationManager } from './conversation-model.js';

describe('ConversationManager', () => {
	it('starts with no entries', () => {
		const manager = new ConversationManager();
		expect(manager.getEntries()).toHaveLength(0);
	});

	it('adds entries with auto-incrementing IDs', () => {
		const manager = new ConversationManager();
		const e1 = manager.addEntry('query 1');
		const e2 = manager.addEntry('query 2');

		expect(e1.id).toBe(1);
		expect(e2.id).toBe(2);
		expect(manager.getEntries()).toHaveLength(2);
	});

	it('entries have timestamp and empty events', () => {
		const manager = new ConversationManager();
		const entry = manager.addEntry('test');

		expect(entry.input).toBe('test');
		expect(entry.timestamp).toBeInstanceOf(Date);
		expect(entry.events).toEqual([]);
	});

	it('appends events to existing entries', () => {
		const manager = new ConversationManager();
		const entry = manager.addEntry('test');

		manager.appendEvent(entry.id, { type: 'info', message: 'hello' });
		manager.appendEvent(entry.id, { type: 'error', message: 'oops' });

		expect(entry.events).toHaveLength(2);
		expect(entry.events[0]).toEqual({ type: 'info', message: 'hello' });
		expect(entry.events[1]).toEqual({ type: 'error', message: 'oops' });
	});

	it('keeps the first 100 rows of a result and its count', () => {
		const manager = new ConversationManager();
		const entry = manager.addEntry('test');
		const rows = Array.from({ length: 101 }, (_, i) => ({ id: i + 1 }));
		const texts = rows.map(({ id }) => ({ id: `${id}` }));
		const positions = {
			rows: rows.map(({ id }) => [-id, id]),
			texts: rows.map(({ id }) => [`${-id}`, `${id}`]),
		};

		manager.appendEvent(entry.id, {
			type: 'execution-result',
			result: {
				rows,
				texts,
				repeated: positions,
				columns: ['id', 'id'],
				rowCount: 101,
				executionTimeMs: 5,
			},
			query: { sql: 'SELECT 1', params: [] },
		} as never);

		const [event] = entry.events;
		if (event?.type !== 'execution-result') throw new Error('no result');
		expect(event.result.rowCount).toBe(101);
		expect(event.result.rows).toHaveLength(100);
		expect(event.result.rows[0]).toEqual({ id: 1 });
		expect(event.result.rows[99]).toEqual({ id: 100 });
		expect(event.result.texts).toHaveLength(100);
		expect(event.result.texts?.[99]).toEqual({ id: '100' });
		const { repeated } = event.result;
		expect(repeated?.rows).toHaveLength(100);
		expect(repeated?.rows[0]).toEqual([-1, 1]);
		expect(repeated?.rows[99]).toEqual([-100, 100]);
		expect(repeated?.texts).toHaveLength(100);
		expect(repeated?.texts[0]).toEqual(['-1', '1']);
		expect(repeated?.texts[99]).toEqual(['-100', '100']);
		// The panel and a batch report read the same result: it stays whole.
		expect(rows).toHaveLength(101);
		expect(texts).toHaveLength(101);
		expect(positions.rows).toHaveLength(101);
		expect(positions.texts).toHaveLength(101);
	});

	it('ignores appending to non-existent entry', () => {
		const manager = new ConversationManager();
		manager.appendEvent(999, { type: 'info', message: 'orphan' });
		expect(manager.getEntries()).toHaveLength(0);
	});

	it('clears all entries', () => {
		const manager = new ConversationManager();
		manager.addEntry('a');
		manager.addEntry('b');
		expect(manager.getEntries()).toHaveLength(2);

		manager.clear();
		expect(manager.getEntries()).toHaveLength(0);
	});

	it('caps entries at MAX_ENTRIES (100)', () => {
		const manager = new ConversationManager();

		for (let i = 0; i < 110; i++) {
			manager.addEntry(`query ${i}`);
		}

		expect(manager.getEntries()).toHaveLength(100);
		// Oldest entries removed
		expect(manager.getEntries()[0]!.input).toBe('query 10');
		expect(manager.getEntries()[99]!.input).toBe('query 109');
	});
});
