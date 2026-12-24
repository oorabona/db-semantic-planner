/**
 * Streaming Tests
 */

import type { Node } from '@pgsql/types';
import { describe, expect, it } from 'vitest';
import {
	buildCloseCursor,
	buildDeclareCursor,
	buildFetch,
	buildFetchAll,
	buildFetchFirst,
	buildFetchForward,
	buildFetchNext,
	buildStreamingStatements,
	generateCursorName,
} from '../streaming/index.js';

// Sample SELECT query for testing
const sampleSelect: Node = {
	SelectStmt: {
		targetList: [
			{
				ResTarget: {
					val: {
						ColumnRef: {
							fields: [{ A_Star: {} }],
						},
					},
				},
			},
		],
		fromClause: [
			{
				RangeVar: {
					relname: 'users',
					inh: true,
					relpersistence: 'p',
				},
			},
		],
	},
};

describe('Streaming (Cursor) Builder', () => {
	describe('buildDeclareCursor', () => {
		it('should build basic DECLARE CURSOR', () => {
			const result = buildDeclareCursor({
				name: 'my_cursor',
				query: sampleSelect,
			});

			expect(result).toHaveProperty('DeclareCursorStmt');
			const stmt = (result as any).DeclareCursorStmt;
			expect(stmt.portalname).toBe('my_cursor');
			expect(stmt.query).toBe(sampleSelect);
		});

		it('should handle scroll option', () => {
			const result = buildDeclareCursor({
				name: 'scroll_cursor',
				query: sampleSelect,
				scroll: 'scroll',
			});

			const stmt = (result as any).DeclareCursorStmt;
			expect(stmt.options & 0x0002).toBeTruthy(); // CURSOR_OPT_SCROLL
		});

		it('should handle no_scroll option', () => {
			const result = buildDeclareCursor({
				name: 'noscroll_cursor',
				query: sampleSelect,
				scroll: 'no_scroll',
			});

			const stmt = (result as any).DeclareCursorStmt;
			expect(stmt.options & 0x0004).toBeTruthy(); // CURSOR_OPT_NO_SCROLL
		});

		it('should handle with_hold option', () => {
			const result = buildDeclareCursor({
				name: 'hold_cursor',
				query: sampleSelect,
				hold: 'with_hold',
			});

			const stmt = (result as any).DeclareCursorStmt;
			expect(stmt.options & 0x0010).toBeTruthy(); // CURSOR_OPT_HOLD
		});
	});

	describe('buildFetch', () => {
		it('should build FETCH NEXT', () => {
			const result = buildFetch({
				cursorName: 'my_cursor',
				direction: 'next',
				count: 1,
			});

			expect(result).toHaveProperty('FetchStmt');
			const stmt = (result as any).FetchStmt;
			expect(stmt.portalname).toBe('my_cursor');
			expect(stmt.howMany).toBe(BigInt(1));
		});

		it('should build FETCH FORWARD with count', () => {
			const result = buildFetch({
				cursorName: 'my_cursor',
				direction: 'forward',
				count: 100,
			});

			const stmt = (result as any).FetchStmt;
			expect(stmt.howMany).toBe(BigInt(100));
		});

		it('should build FETCH FORWARD ALL (deparser LONG_MAX sentinel)', () => {
			const result = buildFetch({
				cursorName: 'my_cursor',
				direction: 'forward_all',
			});

			const stmt = (result as any).FetchStmt;
			// pgsql-deparser emits "FETCH FORWARD ALL" when howMany === 9223372036854776000
			// (Number, float64 ≈ INT64_MAX). BigInt values never trigger the ALL branch.
			expect(stmt.howMany).toBe(9223372036854776000);
		});
	});

	describe('buildCloseCursor', () => {
		it('should build CLOSE cursor', () => {
			const result = buildCloseCursor('my_cursor');

			expect(result).toHaveProperty('ClosePortalStmt');
			const stmt = (result as any).ClosePortalStmt;
			expect(stmt.portalname).toBe('my_cursor');
		});

		it('should handle CLOSE ALL', () => {
			const result = buildCloseCursor('*');

			const stmt = (result as any).ClosePortalStmt;
			expect(stmt.portalname).toBeUndefined();
		});
	});

	describe('Convenience builders', () => {
		it('buildFetchNext should fetch 1 row', () => {
			const result = buildFetchNext('cursor');
			const stmt = (result as any).FetchStmt;
			expect(stmt.howMany).toBe(BigInt(1));
		});

		it('buildFetchForward should fetch N rows', () => {
			const result = buildFetchForward('cursor', 50);
			const stmt = (result as any).FetchStmt;
			expect(stmt.howMany).toBe(BigInt(50));
		});

		it('buildFetchAll should fetch all rows', () => {
			const result = buildFetchAll('cursor');
			const stmt = (result as any).FetchStmt;
			// pgsql-deparser emits "FETCH FORWARD ALL" when howMany === 9223372036854776000
			// (Number, float64 ≈ INT64_MAX). BigInt values never trigger the ALL branch.
			expect(stmt.howMany).toBe(9223372036854776000);
		});

		it('buildFetchFirst should fetch first row', () => {
			const result = buildFetchFirst('cursor');
			const stmt = (result as any).FetchStmt;
			expect(stmt.direction).toBe('FETCH_ABSOLUTE');
		});
	});

	describe('generateCursorName', () => {
		it('should generate unique cursor names', () => {
			const name1 = generateCursorName();
			const name2 = generateCursorName();

			expect(name1).not.toBe(name2);
			expect(name1).toMatch(/^__cursor_/);
		});

		it('should use custom prefix', () => {
			const name = generateCursorName('myprefix');
			expect(name).toMatch(/^myprefix_/);
		});
	});

	describe('buildStreamingStatements', () => {
		it('should build all streaming statements', () => {
			const result = buildStreamingStatements(sampleSelect, {
				batchSize: 100,
			});

			expect(result.cursorName).toMatch(/^__cursor_/);
			expect(result.declare).toHaveProperty('DeclareCursorStmt');
			expect(result.fetchBatch).toHaveProperty('FetchStmt');
			expect(result.fetchAll).toHaveProperty('FetchStmt');
			expect(result.close).toHaveProperty('ClosePortalStmt');
		});

		it('should use configured batch size', () => {
			const result = buildStreamingStatements(sampleSelect, {
				batchSize: 500,
			});

			const stmt = (result.fetchBatch as any).FetchStmt;
			expect(stmt.howMany).toBe(BigInt(500));
		});

		it('should handle withHold option', () => {
			const result = buildStreamingStatements(sampleSelect, {
				withHold: true,
			});

			const stmt = (result.declare as any).DeclareCursorStmt;
			expect(stmt.options & 0x0010).toBeTruthy(); // CURSOR_OPT_HOLD
		});

		it('should use custom cursor prefix', () => {
			const result = buildStreamingStatements(sampleSelect, {
				cursorPrefix: 'stream',
			});

			expect(result.cursorName).toMatch(/^stream_/);
		});
	});
});
