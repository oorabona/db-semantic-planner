import { describe, expect, it } from 'vitest';
import { isUniqueOrder } from './json-agg-order-key.js';
import type { ColumnIR, TableIR } from './model-ir.js';

const column = (name: string, more: Partial<ColumnIR> = {}): ColumnIR => ({
	name,
	type: 'integer',
	nullable: false,
	...more,
});
const table = (facts: Partial<TableIR>): TableIR => ({
	primaryKey: [],
	foreignKeys: [],
	name: 'badges',
	columns: ['area', 'code', 'label'].map((name) => column(name)),
	indexes: [],
	...facts,
});
const nullable = ['area', 'code'].map((name) =>
	column(name, { nullable: true }),
);
const pair = { name: 'pair', columns: ['area', 'code'] };
const both = ['area', 'code'];

describe('isUniqueOrder (#2172)', () => {
	it.each<[string, Partial<TableIR>, string[], boolean]>([
		['a constraint', { uniqueConstraints: [pair] }, both, true],
		[
			'a constraint, in a wider order',
			{ uniqueConstraints: [pair] },
			['label', 'code', 'area'],
			true,
		],
		[
			'a constraint with INCLUDE columns out of the order',
			{ uniqueConstraints: [{ ...pair, include: ['label'] }] },
			both,
			true,
		],
		['its first column only', { uniqueConstraints: [pair] }, ['area'], false],
		['its last column only', { uniqueConstraints: [pair] }, ['code'], false],
		['no column', { uniqueConstraints: [pair] }, [], false],
		[
			'nullable columns',
			{ columns: nullable, uniqueConstraints: [pair] },
			both,
			false,
		],
		[
			'nullable columns that are not distinct',
			{
				columns: nullable,
				uniqueConstraints: [{ ...pair, nullsNotDistinct: true }],
			},
			both,
			true,
		],
		[
			'a part of the columns that are not distinct',
			{
				columns: nullable,
				uniqueConstraints: [{ ...pair, nullsNotDistinct: true }],
			},
			['area'],
			false,
		],
		[
			'a deferrable constraint that is not distinct',
			{
				uniqueConstraints: [
					{ ...pair, nullsNotDistinct: true, deferrable: true },
				],
			},
			both,
			false,
		],
		[
			'a unique column',
			{ columns: [column('code', { unique: true })] },
			['code'],
			true,
		],
		[
			'a unique column out of the order',
			{ columns: [column('code', { unique: true }), column('area')] },
			['area'],
			false,
		],
		[
			'a unique nullable column',
			{ columns: [column('code', { unique: true, nullable: true })] },
			['code'],
			false,
		],
		['a unique index', { indexes: [{ ...pair, unique: true }] }, both, true],
		['an index that is not unique', { indexes: [pair] }, both, false],
		[
			'a unique index on nullable columns',
			{ columns: nullable, indexes: [{ ...pair, unique: true }] },
			both,
			false,
		],
		[
			'a unique index whose nulls are not distinct',
			{
				columns: nullable,
				indexes: [{ ...pair, unique: true, nullsNotDistinct: true }],
			},
			both,
			true,
		],
		[
			'a partial unique index',
			{ indexes: [{ ...pair, unique: true, where: 'code > 0' }] },
			both,
			false,
		],
		[
			'a unique index with an expression',
			{ indexes: [{ ...pair, unique: true, expressions: ['lower(a)'] }] },
			both,
			false,
		],
		[
			'a unique index that is not valid',
			{ indexes: [{ ...pair, unique: true, valid: false }] },
			both,
			false,
		],
		[
			'a unique index that is not ready',
			{ indexes: [{ ...pair, unique: true, ready: false }] },
			both,
			false,
		],
	])('reads %s', (_case, facts, ordered, expected) => {
		expect(isUniqueOrder(table(facts), new Set(ordered))).toBe(expected);
	});
});
