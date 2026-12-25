/**
 * NQL v2.1: Tests for output formatters (json|table|csv)
 */

import { describe, expect, it } from 'vitest';
import { formatOutput } from './output-formatter.js';

describe('formatOutput', () => {
	it('formats more rows than a function call can take as arguments', () => {
		const rows = Array.from({ length: 200_000 }, () => ({ id: 1 }));
		expect(formatOutput(rows, ['id'], 'table').split('\n')).toHaveLength(
			200_002,
		);
	});

	it('aligns a table on the longest header or value of each column', () => {
		const rows = [
			{ identifier: 1, name: 'Al' },
			{ identifier: 2, name: 'Alexandra' },
		];
		expect(
			formatOutput(rows, ['identifier', 'name'], 'table')
				.split('\n')
				.map((line) => line.trimEnd()),
		).toEqual([
			'identifier | name',
			'-----------+----------',
			'1          | Al',
			'2          | Alexandra',
		]);
	});

	it.each([
		['an infinite number', Infinity, 'Infinity', '---+---------'],
		['an array', [1, 2], '[1,2]', '---+------'],
		['an empty JSON object', {}, '{}', '---+------'],
	])('writes %s in one cell', (_name, value, text, separator) => {
		const rows = [{ id: 1, value }];
		expect(
			formatOutput(rows, ['id', 'value'], 'table')
				.split('\n')
				.map((line) => line.trimEnd()),
		).toEqual(['id | value', separator, `1  | ${text}`]);
	});

	it.each([
		[
			'another column',
			{ attributes_tier: 'gold', attributes: { tier: 1 } },
			'attributes_tier,attributes',
			'gold,"{""tier"":1}"',
		],
		[
			'another object',
			{ a: { b_c: 1 }, a_b: { c: 2 } },
			'a,a_b',
			'"{""b_c"":1}","{""c"":2}"',
		],
		[
			'a key of the same object',
			{ a: { b: { c: 1 }, b_c: 2 } },
			'a',
			'"{""b"":{""c"":1},""b_c"":2}"',
		],
	])(
		'keeps an object whole when a flattened name is that of %s',
		(_name, row, header, line) => {
			expect(formatOutput([row], Object.keys(row), 'csv')).toBe(
				`${header}\n${line}`,
			);
		},
	);

	it('keeps an object whole in every row when one row has a name already taken', () => {
		const rows = [
			{ a: { x: 1 }, a_b: 0 },
			{ a: { b: 2 }, a_b: 0 },
		];
		expect(formatOutput(rows, ['a', 'a_b'], 'csv')).toBe(
			'a,a_b\n"{""x"":1}",0\n"{""b"":2}",0',
		);
	});

	it('keeps the same objects whole whatever the order of the rows', () => {
		const rows = [{ a: { b_c: 1 } }, { a_b: { c: 2 } }];
		const expected = ['"{""b_c"":1}",null', 'null,"{""c"":2}"'];
		const report = (sorted: Record<string, unknown>[]) =>
			formatOutput(sorted, ['a', 'a_b'], 'csv').split('\n');
		expect(report(rows)).toEqual(['a,a_b', ...expected]);
		expect(report([...rows].reverse())).toEqual([
			'a,a_b',
			...[...expected].reverse(),
		]);
	});

	it('writes an object kept whole as PostgreSQL does', () => {
		const rows = [
			{ a: JSON.parse('{"n":9007199254740993}'), a_n: 1, list: [1, 2] },
		];
		const texts = [{ a: '{"n": 9007199254740993}', a_n: '1', list: '{1,2}' }];
		expect(formatOutput(rows, ['a', 'a_n', 'list'], 'csv', { texts })).toBe(
			'a,a_n,list\n"{""n"": 9007199254740993}",1,"[1,2]"',
		);
	});

	it('writes an object kept whole on one line', () => {
		const texts = [{ a: '{\n  "n": "x\\ny"\r\n}', a_n: '1' }];
		expect(
			formatOutput([{ a: { n: 'x\ny' }, a_n: 1 }], ['a', 'a_n'], 'table', {
				texts,
			}),
		).toBe(
			[
				'a               | a_n',
				'----------------+----',
				'{ "n": "x\\ny" } | 1  ',
			].join('\n'),
		);
	});

	it('writes the arrays of a column in one form', () => {
		const rows = [
			{ days: [], ids: [] },
			{ days: [null], ids: [null] },
			{ days: [new Date('2026-01-01T23:00:00Z')], ids: [1] },
			{ days: [[new Date('2026-01-01T23:00:00Z')]], ids: [[1]] },
			{ days: null, ids: null },
		];
		const texts = [
			{ days: '{}', ids: '{}' },
			{ days: '{NULL}', ids: '{NULL}' },
			{ days: '{2026-01-02}', ids: '{1}' },
			{ days: '{{2026-01-02}}', ids: '{{1}}' },
			{ days: null, ids: null },
		];
		expect(
			formatOutput(rows, ['days', 'ids'], 'csv', { texts }).split('\n'),
		).toEqual([
			'days,ids',
			'{},[]',
			'{NULL},[null]',
			'{2026-01-02},[1]',
			'{{2026-01-02}},[[1]]',
			'null,null',
		]);
	});

	it.each([
		['object', '{"a":', '}', `v${'_a'.repeat(2500)}`, '1'],
		['array', '[', ']', 'v', `${'['.repeat(2500)}1${']'.repeat(2500)}`],
	])(
		'reports a JSON %s nested 2500 times',
		(_name, open, close, header, cell) => {
			const text = `${open.repeat(2500)}1${close.repeat(2500)}`;
			const report = formatOutput([{ v: JSON.parse(text) }], ['v'], 'csv', {
				texts: [{ v: text }],
			});
			expect(report).toBe(`${header}\n${cell}`);
		},
	);

	it('writes a JSON value nested too deep to keep its numbers', () => {
		const text = `${'['.repeat(3500)}9007199254740993${']'.repeat(3500)}`;
		expect(
			formatOutput([{ v: JSON.parse(text) }], ['v'], 'csv', {
				texts: [{ v: text }],
				types: [114],
			}),
		).toBe(`v\n${'['.repeat(3500)}9007199254740992${']'.repeat(3500)}`);
	});

	it('quotes a carriage return in CSV', () => {
		expect(formatOutput([{ 'a\rb': 'one\rtwo' }], ['a\rb'], 'csv')).toBe(
			'"a\rb"\n"one\rtwo"',
		);
	});

	describe('json mode', () => {
		it('should format rows as nested JSON', () => {
			// Arrange
			const rows = [
				{ id: 1, name: 'Alice', address: { city: 'Paris' } },
				{ id: 2, name: 'Bob', address: { city: 'Lyon' } },
			];
			const columns = ['id', 'name', 'address'];

			// Act
			const result = formatOutput(rows, columns, 'json');

			// Assert
			expect(result).toContain('"id": 1');
			expect(result).toContain('"name": "Alice"');
			expect(result).toContain('"city": "Paris"');
			// JSON preserves nested structure
			const parsed = JSON.parse(result);
			expect(parsed[0].address.city).toBe('Paris');
		});

		it('should handle empty rows', () => {
			// Arrange
			const rows: Record<string, unknown>[] = [];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'json');

			// Assert
			expect(result).toBe('[]');
		});
	});

	describe('table mode', () => {
		it('should format flat rows as ASCII table', () => {
			// Arrange
			const rows = [
				{ id: 1, name: 'Alice' },
				{ id: 2, name: 'Bob' },
			];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'table');

			// Assert
			expect(result).toContain('id');
			expect(result).toContain('name');
			expect(result).toContain('Alice');
			expect(result).toContain('Bob');
			expect(result).toContain('---'); // Separator
		});

		it('should flatten nested objects using underscore convention', () => {
			// Arrange
			const rows = [
				{ id: 1, customer: { name: 'Alice', address: { city: 'Paris' } } },
			];
			const columns = ['id', 'customer'];

			// Act
			const result = formatOutput(rows, columns, 'table');

			// Assert
			// Nested customer.name becomes customer_name
			expect(result).toContain('customer_name');
			expect(result).toContain('Alice');
			// Nested customer.address.city becomes customer_address_city
			expect(result).toContain('customer_address_city');
			expect(result).toContain('Paris');
		});

		it('should handle empty rows', () => {
			// Arrange
			const rows: Record<string, unknown>[] = [];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'table');

			// Assert
			expect(result).toBe('(empty result set)');
		});

		it('should handle arrays by stringifying them', () => {
			// Arrange
			const rows = [{ id: 1, tags: ['a', 'b', 'c'] }];
			const columns = ['id', 'tags'];

			// Act
			const result = formatOutput(rows, columns, 'table');

			// Assert
			expect(result).toContain('["a","b","c"]');
		});

		it('should handle null values', () => {
			// Arrange
			const rows = [{ id: 1, name: null }];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'table');

			// Assert
			expect(result).toContain('null');
		});
	});

	describe('csv mode', () => {
		it('should format flat rows as CSV', () => {
			// Arrange
			const rows = [
				{ id: 1, name: 'Alice' },
				{ id: 2, name: 'Bob' },
			];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'csv');

			// Assert
			const lines = result.split('\n');
			expect(lines[0]).toBe('id,name');
			expect(lines[1]).toBe('1,Alice');
			expect(lines[2]).toBe('2,Bob');
		});

		it('should flatten nested objects', () => {
			// Arrange
			const rows = [{ id: 1, customer: { name: 'Alice' } }];
			const columns = ['id', 'customer'];

			// Act
			const result = formatOutput(rows, columns, 'csv');

			// Assert
			const lines = result.split('\n');
			expect(lines[0]).toContain('customer_name');
			expect(lines[1]).toContain('Alice');
		});

		it('should escape values with commas', () => {
			// Arrange
			const rows = [{ id: 1, desc: 'Hello, World' }];
			const columns = ['id', 'desc'];

			// Act
			const result = formatOutput(rows, columns, 'csv');

			// Assert
			expect(result).toContain('"Hello, World"');
		});

		it('should escape values with quotes', () => {
			// Arrange
			const rows = [{ id: 1, desc: 'Say "Hello"' }];
			const columns = ['id', 'desc'];

			// Act
			const result = formatOutput(rows, columns, 'csv');

			// Assert
			expect(result).toContain('"Say ""Hello"""');
		});

		it('should handle empty rows', () => {
			// Arrange
			const rows: Record<string, unknown>[] = [];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'csv');

			// Assert
			expect(result).toBe('');
		});

		it('should handle null values', () => {
			// Arrange
			const rows = [{ id: 1, name: null }];
			const columns = ['id', 'name'];

			// Act
			const result = formatOutput(rows, columns, 'csv');

			// Assert
			const lines = result.split('\n');
			expect(lines[1]).toBe('1,null');
		});
	});
});
