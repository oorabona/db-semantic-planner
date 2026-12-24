import { describe, expect, it } from 'vitest';
import { compile, cstToAst, parse, parseCst } from '../index.js';

/**
 * Coverage tests for visit-literal.ts branches.
 * Exercises all literal types: string, number, boolean, null, range literal,
 * identifier segments (regular, quoted, pseudo-column keywords),
 * ident list, value list via parse() / compile().
 */

function parseNql(input: string) {
	const result = parse(input);
	if (!result.success)
		throw new Error(`Parse error: ${result.errors[0]?.message}`);
	return result.ast!;
}

// ============================================================
// STRING LITERAL
// ============================================================

describe('visit-literal: string literal', () => {
	it('parses string literal in WHERE', () => {
		const ast = parseNql("users | where name = 'test'");
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('string');
		if (right.type === 'string') expect(right.value).toBe('test');
	});

	it('parses string literal with escaped single quotes', () => {
		const ast = parseNql("users | where name = 'O''Brien'");
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('string');
		if (right.type === 'string') expect(right.value).toBe("O'Brien");
	});

	it('parses empty string literal', () => {
		const ast = parseNql("users | where name = ''");
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('string');
		if (right.type === 'string') expect(right.value).toBe('');
	});
});

// ============================================================
// NUMBER LITERAL
// ============================================================

describe('visit-literal: number literal', () => {
	it('parses integer literal', () => {
		const ast = parseNql('users | where id = 42');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('number');
		if (right.type === 'number') expect(right.value).toBe('42');
	});

	it('parses float literal', () => {
		const ast = parseNql('users | where score = 3.14');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('number');
		if (right.type === 'number') expect(right.value).toBeCloseTo(3.14);
	});

	it('parses zero literal', () => {
		const ast = parseNql('users | where count = 0');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('number');
		if (right.type === 'number') expect(right.value).toBe('0');
	});
});

// ============================================================
// BOOLEAN LITERALS
// ============================================================

describe('visit-literal: boolean literal', () => {
	it('parses true literal', () => {
		const ast = parseNql('users | where active = true');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('boolean');
		if (right.type === 'boolean') expect(right.value).toBe(true);
	});

	it('parses false literal', () => {
		const ast = parseNql('users | where active = false');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'comparison') return;
		const right = where.condition.right;
		expect(right.type).toBe('boolean');
		if (right.type === 'boolean') expect(right.value).toBe(false);
	});
});

// ============================================================
// NULL LITERAL
// ============================================================

describe('visit-literal: null literal', () => {
	it('parses null in assignment', () => {
		const ast = parseNql('insert into users set bio = null');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'mutationPipeline') return;
		if (stmt.mutation.type !== 'insert') return;
		const val = stmt.mutation.rows[0]![0]!.value;
		expect(val.type).toBe('null');
	});
});

// ============================================================
// RANGE LITERAL
// ============================================================

describe('visit-literal: range literal', () => {
	it('parses inclusive-exclusive range [1,100)', () => {
		const ast = parseNql('events | where score overlaps [1,100)');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'rangeOp') return;
		const range = where.condition.range;
		expect(range).toBeDefined();
		if (!range) return;
		expect(range.type).toBe('rangeLiteral');
		expect(range.lowerInclusive).toBe(true);
		expect(range.upperInclusive).toBe(false);
		expect(range.lower).toBe('1');
		expect(range.upper).toBe('100');
	});

	it('parses inclusive-inclusive range [1,100]', () => {
		const ast = parseNql('events | where score overlaps [1,100]');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'rangeOp') return;
		const range = where.condition.range;
		expect(range).toBeDefined();
		if (!range) return;
		expect(range.lowerInclusive).toBe(true);
		expect(range.upperInclusive).toBe(true);
	});

	it('parses exclusive-exclusive range (0,100)', () => {
		const ast = parseNql('events | where score overlaps (0,100)');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'rangeOp') return;
		const range = where.condition.range;
		expect(range).toBeDefined();
		if (!range) return;
		expect(range.lowerInclusive).toBe(false);
		expect(range.upperInclusive).toBe(false);
	});

	it('parses exclusive-inclusive range (0,100]', () => {
		const ast = parseNql('events | where score overlaps (0,100]');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'rangeOp') return;
		const range = where.condition.range;
		expect(range).toBeDefined();
		if (!range) return;
		expect(range.lowerInclusive).toBe(false);
		expect(range.upperInclusive).toBe(true);
	});

	it('parses range with date values', () => {
		const ast = parseNql(
			'events | where daterange overlaps [2024-01-01,2024-12-31)',
		);
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'rangeOp') return;
		const range = where.condition.range;
		expect(range).toBeDefined();
		if (!range) return;
		expect(range.lower).toBe('2024-01-01');
		expect(range.upper).toBe('2024-12-31');
	});

	it('parses range with negative number', () => {
		const ast = parseNql('events | where score overlaps [-10,10]');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'rangeOp') return;
		const range = where.condition.range;
		expect(range).toBeDefined();
		if (!range) return;
		expect(range.lower).toBe('-10');
		expect(range.upper).toBe('10');
	});

	it('parses range as value in primary expression context', () => {
		const ast = parseNql('events | select [1,10]');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const sel = stmt.clauses.find((c) => c.type === 'select')!;
		if (sel.type !== 'select') return;
		const item = sel.items[0]!;
		if (item.type !== 'expression') return;
		expect(item.expression.type).toBe('rangeLiteral');
	});
});

// ============================================================
// IDENTIFIER SEGMENTS
// ============================================================

describe('visit-literal: identifier segments', () => {
	it('parses regular identifier', () => {
		const ast = parseNql('users');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		expect(stmt.table).toBe('users');
	});

	it('parses quoted identifier', () => {
		const ast = parseNql('"my table"');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		expect(stmt.table).toBe('my table');
	});

	it('parses quoted identifier with escaped double quotes', () => {
		const ast = parseNql('"my ""table"""');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		expect(stmt.table).toBe('my "table"');
	});

	it('parses parent as identifier', () => {
		const ast = parseNql('users | select parent.name');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const sel = stmt.clauses.find((c) => c.type === 'select')!;
		if (sel.type !== 'select') return;
		const item = sel.items[0]!;
		if (item.type !== 'expression') return;
		if (item.expression.type !== 'path') return;
		expect(item.expression.segments[0]).toBe('parent');
	});

	it('parses child as identifier', () => {
		const ast = parseNql('users | select child.name');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const sel = stmt.clauses.find((c) => c.type === 'select')!;
		if (sel.type !== 'select') return;
		const item = sel.items[0]!;
		if (item.type !== 'expression') return;
		if (item.expression.type !== 'path') return;
		expect(item.expression.segments[0]).toBe('child');
	});

	it('parses ascendant as identifier', () => {
		const ast = parseNql('categories | select ascendant.name');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const sel = stmt.clauses.find((c) => c.type === 'select')!;
		if (sel.type !== 'select') return;
		const item = sel.items[0]!;
		if (item.type !== 'expression') return;
		if (item.expression.type !== 'path') return;
		expect(item.expression.segments[0]).toBe('ascendant');
	});

	it('parses descendant as identifier', () => {
		const ast = parseNql('categories | select descendant.name');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const sel = stmt.clauses.find((c) => c.type === 'select')!;
		if (sel.type !== 'select') return;
		const item = sel.items[0]!;
		if (item.type !== 'expression') return;
		if (item.expression.type !== 'path') return;
		expect(item.expression.segments[0]).toBe('descendant');
	});
});

// ============================================================
// IDENT LIST
// ============================================================

describe('visit-literal: ident list', () => {
	it('parses ident list in upsert conflict columns', () => {
		const ast = parseNql(
			'upsert into users on (id, email, name) set active = true',
		);
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'mutationPipeline') return;
		if (stmt.mutation.type !== 'upsert') return;
		expect(stmt.mutation.conflictColumns).toEqual(['id', 'email', 'name']);
	});
});

// ============================================================
// VALUE LIST
// ============================================================

describe('visit-literal: value list', () => {
	it('parses value list in IN expression', () => {
		const ast = parseNql(
			"users | where status in ('active', 'pending', 'review')",
		);
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'in') return;
		if (!Array.isArray(where.condition.values)) return;
		expect(where.condition.values).toHaveLength(3);
		const first = where.condition.values[0]!;
		expect(first.type).toBe('string');
		if (first.type === 'string') expect(first.value).toBe('active');
	});

	it('parses value list with mixed types', () => {
		const ast = parseNql('users | where id in (1, 2, 3)');
		const stmt = ast.statements[0]!;
		if (stmt.type !== 'query') return;
		const where = stmt.clauses.find((c) => c.type === 'where')!;
		if (where.condition.type !== 'in') return;
		if (!Array.isArray(where.condition.values)) return;
		expect(where.condition.values).toHaveLength(3);
		for (const v of where.condition.values) {
			expect(v.type).toBe('number');
		}
	});
});

// ============================================================
// EXACT NUMBERS
// ============================================================

/** The value a filter binds for a number written in NQL. */
function boundFor(written: string) {
	const result = compile(`items | where amount = ${written}`, undefined);
	if (!result.success)
		throw new Error(`Compile error: ${result.errors[0]?.message}`);
	const where = result.ast?.query?.where;
	return (where as { value?: unknown } | undefined)?.value;
}

describe('number literals keep the digits written', () => {
	it.each(['9007199254740993', '007', '1.50'])(
		'publishes %s as written in the tree',
		(written) => {
			const { ast } = cstToAst(
				parseCst(`items | where amount = ${written}`).cst!,
			);
			expect(ast.statements[0]).toMatchObject({
				clauses: [{ condition: { right: { type: 'number', value: written } } }],
			});
		},
	);

	it.each([
		['9007199254740991', 9007199254740991],
		['9007199254740992', '9007199254740992'],
		['-9007199254740991', -9007199254740991],
		['-9007199254740992', '-9007199254740992'],
		['123456789012345678901.0', '123456789012345678901'],
		['9007199254740993.10', '9007199254740993.10'],
		['9007199254740992.5', '9007199254740992.5'],
		['00.30000000000000004', 0.30000000000000004],
		['00.300000000000000040001', '0.300000000000000040001'],
		['0.0', 0],
		['1000000000000.50', 1000000000000.5],
	])('binds %s as %j', (written, bound) => {
		expect(boundFor(written)).toBe(bound);
	});

	it('keeps the value of very long digits', () => {
		const zeros = '0'.repeat(200_000);
		expect(boundFor(`${zeros}7`)).toBe(7);
		expect(boundFor(`1.5${zeros}`)).toBe(1.5);
		expect(boundFor(`0.${zeros}1`)).toBe(`0.${zeros}1`);
		expect(boundFor(`1${zeros}`)).toBe(`1${zeros}`);
		expect(boundFor(`0.1${zeros}1`)).toBe(`0.1${zeros}1`);
	});

	it.each([
		'users | select meta->>-9007199254740993 as n',
		'users | select meta->-5 as n',
	])('refuses a signed key in %s', (text) => {
		expect(parse(text).errors[0]?.message).toMatch(/but found: '-'$/);
	});

	it.each([
		['items | limit 1.9', '1.9', 14],
		['items | limit 1.00000000000000001', '1.00000000000000001', 14],
		['items | limit 9007199254740993', '9007199254740993', 14],
		['items | limit 9007199254740993 | limit 1', '9007199254740993', 14],
		['items | offset 1.9', '1.9', 15],
		['items | select id[1.00000000000000001]', '1.00000000000000001', 18],
		['items | select id[9007199254740993]', '9007199254740993', 18],
	])('parse refuses the count in %s and says where', (text, got, offset) => {
		const prefix = 'items | select id | bind first\n';
		const result = parse(prefix + text);
		expect(result.success).toBe(false);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.message).toBe(
			`${text.includes('[') ? 'a depth' : 'limit and offset'} must be a whole number from 0 to 9007199254740991, got ${got}`,
		);
		expect(result.errors[0]?.location).toEqual({
			line: 2,
			column: offset + 1,
			offset: prefix.length + offset,
		});
	});

	it.each([
		['lag', '1.00000000000000001'],
		['lead', '1.00000000000000001'],
		['lag', '9007199254740993'],
		['lead', '9007199254740993'],
	])(
		'parses the offset of %s and refuses it in compile: %s',
		(name, offset) => {
			const text = `items | select ${name}(id, ${offset}) over (order by id) as n`;
			expect(parse(text).success).toBe(true);
			const result = compile(text, null);
			expect(result.success).toBe(false);
			expect(result.errors.map((error) => error.message)).toEqual([
				expect.stringContaining(
					'lag/lead offset must resolve to a non-negative safe integer',
				),
			]);
		},
	);

	it('keeps a count a number in the tree', () => {
		expect(
			parseNql('items | limit 1.0 | offset 007').statements[0],
		).toMatchObject({
			clauses: [
				{ type: 'limit', count: 1 },
				{ type: 'offset', count: 7 },
			],
		});
	});
});
