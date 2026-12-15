/**
 * Branch coverage tests for compiler-utils.ts.
 *
 * Focus: declared array casts, stripArraySuffix, transposeToColumnArrays,
 * validateBatchCardinality, and parseRawExpression.
 *
 * All assertions use .toBe() / .toEqual() — never .toContain().
 */

import { describe, expect, it } from 'vitest';
import {
	inferPgArrayType,
	parseRawExpression,
	stripArraySuffix,
	transposeToColumnArrays,
	validateBatchCardinality,
} from '../compiler-utils.js';

describe('declared array types', () => {
	it('keeps the validated type spelling and a single array suffix', () => {
		expect(inferPgArrayType('amount', { amount: 'numeric(12,2)' })).toBe(
			'numeric(12,2)[]',
		);
		expect(inferPgArrayType('status', { status: '  "App"."Status" [] ' })).toBe(
			'"App"."Status"[]',
		);
	});

	it('refuses a required type when there is no own declaration', () => {
		expect(() => inferPgArrayType('constructor', {}, 'batchSet')).toThrow(
			expect.objectContaining({
				name: 'MissingParameterTypeError',
				operation: 'batchSet',
				column: 'constructor',
			}),
		);
	});
});

// ---------------------------------------------------------------------------
// stripArraySuffix
// ---------------------------------------------------------------------------

describe('stripArraySuffix', () => {
	it('strips [] suffix from array type', () => {
		expect(stripArraySuffix('int4[]')).toBe('int4');
	});

	it('strips [] from text[]', () => {
		expect(stripArraySuffix('text[]')).toBe('text');
	});

	it('no-op when no [] suffix', () => {
		expect(stripArraySuffix('text')).toBe('text');
	});

	it('no-op for empty string', () => {
		expect(stripArraySuffix('')).toBe('');
	});

	it('no-op when string ends with [ only', () => {
		expect(stripArraySuffix('text[')).toBe('text[');
	});
});

// ---------------------------------------------------------------------------
// transposeToColumnArrays
// ---------------------------------------------------------------------------

describe('transposeToColumnArrays', () => {
	it('transposes 2x2 row-major to column-major', () => {
		const columns = ['id', 'name'];
		const values = [
			[1, 'alice'],
			[2, 'bob'],
		];
		const result = transposeToColumnArrays(columns, values);
		expect(result).toEqual([
			[1, 2],
			['alice', 'bob'],
		]);
	});

	it('transposes 3 rows × 2 cols', () => {
		const columns = ['a', 'b'];
		const values = [
			[10, 'x'],
			[20, 'y'],
			[30, 'z'],
		];
		const result = transposeToColumnArrays(columns, values);
		expect(result).toEqual([
			[10, 20, 30],
			['x', 'y', 'z'],
		]);
	});

	it('single column', () => {
		const result = transposeToColumnArrays(['id'], [[1], [2], [3]]);
		expect(result).toEqual([[1, 2, 3]]);
	});

	it('single row', () => {
		const result = transposeToColumnArrays(['a', 'b', 'c'], [[1, 2, 3]]);
		expect(result).toEqual([[1], [2], [3]]);
	});

	it('empty rows → empty column arrays', () => {
		const result = transposeToColumnArrays(['a', 'b'], []);
		expect(result).toEqual([[], []]);
	});

	it('empty columns → empty result', () => {
		const result = transposeToColumnArrays([], [[1, 2]]);
		expect(result).toEqual([]);
	});

	it('preserves undefined values in rows', () => {
		const result = transposeToColumnArrays(
			['a', 'b'],
			[
				[undefined, null],
				[1, 2],
			],
		);
		expect(result).toEqual([
			[undefined, 1],
			[null, 2],
		]);
	});
});

// ---------------------------------------------------------------------------
// validateBatchCardinality
// ---------------------------------------------------------------------------

describe('validateBatchCardinality', () => {
	it('passes when all rows match column count', () => {
		expect(() =>
			validateBatchCardinality(
				['a', 'b'],
				[
					[1, 2],
					[3, 4],
				],
			),
		).not.toThrow();
	});

	it('passes for empty values array', () => {
		expect(() => validateBatchCardinality(['a', 'b'], [])).not.toThrow();
	});

	it('throws when first row has wrong length', () => {
		expect(() => validateBatchCardinality(['a', 'b', 'c'], [[1, 2]])).toThrow(
			'Array length mismatch at row 0: expected 3 columns, got 2',
		);
	});

	it('throws when second row has wrong length', () => {
		expect(() => validateBatchCardinality(['a', 'b'], [[1, 2], [3]])).toThrow(
			'Array length mismatch at row 1: expected 2 columns, got 1',
		);
	});

	it('throws when row has more values than columns', () => {
		expect(() => validateBatchCardinality(['a'], [[1, 2, 3]])).toThrow(
			'Array length mismatch at row 0: expected 1 columns, got 3',
		);
	});

	it('throws with row index 0 in error message', () => {
		expect(() => validateBatchCardinality(['x'], [[]])).toThrow(
			'Array length mismatch at row 0: expected 1 columns, got 0',
		);
	});

	it('reports length=0 when row is empty array', () => {
		expect(() => validateBatchCardinality(['a', 'b'], [[]])).toThrow('got 0');
	});

	it('single column single row passes', () => {
		expect(() => validateBatchCardinality(['id'], [[42]])).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// parseRawExpression
// ---------------------------------------------------------------------------

describe('parseRawExpression', () => {
	it('parses a simple column reference', () => {
		const result = parseRawExpression('count + 1');
		expect(result).toBeTruthy();
		expect(typeof result).toBe('object');
	});

	it('parses a function call expression', () => {
		const result = parseRawExpression('now()');
		expect(result).toBeTruthy();
	});

	it('parses arithmetic expression', () => {
		const result = parseRawExpression('price * 1.1');
		expect(result).toBeTruthy();
	});

	it('throws on completely invalid SQL', () => {
		expect(() => parseRawExpression('!!! invalid SQL !!!!')).toThrow(
			'sql(): cannot parse raw SQL fragment as expression',
		);
	});

	it('error message includes the fragment', () => {
		const fragment = 'SELECT SELECT SELECT';
		expect(() => parseRawExpression(fragment)).toThrow(fragment);
	});
});
