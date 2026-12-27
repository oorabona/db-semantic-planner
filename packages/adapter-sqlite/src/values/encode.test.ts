import { schema } from '@dbsp/core';
import { expect, it } from 'vitest';
import { classifySqliteColumn } from './column-type.js';
import { encodeSqliteValue } from './encode.js';

const authored = schema({
	values: {
		short: { type: 'integer', dbType: 'Pg_Catalog."int2"' },
		ordinary: 'number',
		large: 'bigint',
		ratio: { type: 'number', dbType: 'double precision' },
		single: { type: 'number', dbType: 'real' },
		flag: 'boolean',
		generated: { type: 'integer', autoIncrement: true },
		price: { type: 'decimal', dbType: 'numeric (4, 2)' },
		thousands: { type: 'decimal', dbType: 'decimal(3,-3)' },
		fraction: { type: 'decimal', dbType: 'numeric(3,5)' },
		unbounded: 'decimal',
		label: { type: 'string', dbType: 'VARCHAR (3)' },
		defaultWidth: 'string',
		bytes: { type: 'string', dbType: 'bytea' },
		uuids: { type: 'uuid', dbType: 'UUID []' },
		names: { type: 'text', dbType: 'text[]' },
		counts: { type: 'integer', dbType: 'integer[]' },
		largeCounts: { type: 'bigint', dbType: 'int8[]' },
		matrix: { type: 'integer', dbType: 'integer[][]' },
		document: { type: 'json', dbType: 'json' },
		binary: 'json',
		day: 'date',
		civil: { type: 'timestamp', dbType: 'timestamp(6) without time zone' },
		instant: 'timestamp',
		clock: { type: 'time', dbType: 'time(6) without time zone' },
		coarse: { type: 'timestamp', dbType: 'timestamp(3)' },
		extension: { type: 'text', dbType: 'extras.text' },
	},
});

function column(name: string) {
	const declaration = authored.model
		.getTable('values')
		?.columns.find((col) => col.name === name);
	if (!declaration) throw new Error(`Missing fixture column ${name}`);
	return declaration;
}

function encode(name: string, value: unknown) {
	return encodeSqliteValue(column(name), value);
}

it('classifies declarations and modifiers before accepting any value', () => {
	expect(
		[
			'short',
			'ordinary',
			'defaultWidth',
			'price',
			'thousands',
			'unbounded',
			'names',
			'civil',
			'instant',
			'clock',
			'document',
			'binary',
		].map((name) => classifySqliteColumn(column(name))),
	).toStrictEqual([
		{ kind: 'integer', bits: 16 },
		{ kind: 'integer', bits: 32 },
		{ kind: 'text', maxLength: 255 },
		{ kind: 'decimal', precision: 4, scale: 2 },
		{ kind: 'decimal', precision: 3, scale: -3 },
		{ kind: 'decimal' },
		{ kind: 'list', element: { kind: 'text' } },
		{ kind: 'timestamp', precision: 6 },
		{ kind: 'timestamptz', precision: 6 },
		{ kind: 'time', precision: 6 },
		{ kind: 'json' },
		{ kind: 'jsonb' },
	]);
	const declaredEnum = schema(
		{ notes: { tag: { type: 'text', dbType: { enum: 'text' } } } },
		undefined,
		undefined,
		{ enums: { text: ['pending'] } },
	).model.getTable('notes')?.columns[0];
	if (!declaredEnum) throw new Error('Missing enum fixture');
	expect(() => encodeSqliteValue(declaredEnum, null)).toThrow(
		'Unsupported SQLite type "text" for column "tag"',
	);
	for (const name of ['extension', 'single', 'matrix', 'coarse']) {
		expect(() => encode(name, null)).toThrow('Unsupported SQLite type');
	}
});

it('preserves integer widths and reserves generated keys for omitted values', () => {
	expect([
		encode('short', '-32768'),
		encode('ordinary', 2147483647),
		encode('large', '-9223372036854775808'),
		encode('large', 9223372036854775807n),
		encode('ratio', Number.MIN_VALUE),
		encode('ratio', Number.MAX_VALUE),
		encode('flag', false),
		encode('flag', true),
		encode('short', null),
	]).toStrictEqual([
		-32768n,
		2147483647n,
		-9223372036854775808n,
		9223372036854775807n,
		5e-324,
		1.7976931348623157e308,
		0n,
		1n,
		null,
	]);
	expect(() => encode('short', 32768)).toThrow('short: expected a valid');
	expect(() => encode('ordinary', 2147483648)).toThrow(
		'ordinary: expected a valid',
	);
	expect(() => encode('large', '9223372036854775808')).toThrow(
		'large: expected a valid',
	);
	expect(() => encode('large', 9007199254740992)).toThrow(
		'large: expected a valid',
	);
	expect(() => encode('ratio', Number.NaN)).toThrow('ratio: expected a valid');
	expect(() => encode('flag', 1)).toThrow('flag: expected a valid');
	expect(() => encode('flag', undefined)).toThrow('flag: expected a valid');
	expect(() => encode('generated', null)).toThrow('omit the generated column');
});

it('rounds decimal digits exactly and tests precision after rounding', () => {
	expect([
		encode('price', '1.235'),
		encode('price', '-1.235'),
		encode('price', 1.2),
		encode('price', '-0.004'),
		encode('thousands', 999499n),
		encode('fraction', '0.00999'),
		encode('unbounded', '1.2300e+2'),
		encode('unbounded', '0e+1000000000'),
	]).toStrictEqual([
		'1.24',
		'-1.24',
		'1.20',
		'0.00',
		'999000',
		'0.00999',
		'123.00',
		'0',
	]);
	expect(() => encode('price', '99.995')).toThrow('price: expected a valid');
	expect(() => encode('thousands', '999994')).toThrow(
		'thousands: expected a valid',
	);
	expect(() => encode('fraction', '0.009995')).toThrow(
		'fraction: expected a valid',
	);
	expect(() => encode('unbounded', '1e-16384')).toThrow(
		'unbounded: expected a valid',
	);
	expect(() => encode('unbounded', '0e+1073741824')).toThrow(
		'unbounded: expected a valid',
	);
	expect(() => encode('price', '1e-16384')).toThrow('price: expected a valid');
});

it('counts text characters and snapshots the byte slice', () => {
	const bytes = Uint8Array.of(87, 0, 255, 42);
	const blob = encode('bytes', new DataView(bytes.buffer, 1, 2));
	bytes.fill(0);
	expect({ label: encode('label', '😀ab '), blob }).toStrictEqual({
		label: '😀ab',
		blob: Uint8Array.of(0, 255),
	});
	expect(() => encode('label', '😀ab!')).toThrow('label: expected a valid');
	expect(() => encode('label', '\uD800')).toThrow('label: expected a valid');
	expect(() => encode('label', 'a\0b')).toThrow('label: expected a valid');
});

it('writes dense lists using the declared element representation', () => {
	expect({
		names: encode('names', ['Ada', null, '']),
		uuids: encode('uuids', ['A0A0A0A0-0000-0000-0000-000000000001', null]),
		counts: encode('counts', [1, null, '-2']),
		largeCounts: encode('largeCounts', [
			-9223372036854775808n,
			null,
			'9223372036854775807',
		]),
	}).toStrictEqual({
		names: '["Ada",null,""]',
		uuids: '["a0a0a0a0-0000-0000-0000-000000000001",null]',
		counts: '[1,null,-2]',
		largeCounts: '["-9223372036854775808",null,"9223372036854775807"]',
	});
	expect(() => encode('names', new Array(1))).toThrow(
		'names: expected a valid',
	);
	expect(() => encode('names', [['Ada']])).toThrow('names: expected a valid');
});

it('validates JSONB without collapsing JSON text or confusing SQL NULL with JSON null', () => {
	const duplicate = '{"name":"early","n":9007199254740993,"name":"last"}';
	expect({
		duplicate: encode('binary', duplicate),
		data: encode('binary', { k: 'Ada', n: null }),
		quoted: encode('binary', '"01"'),
		sqlNull: encode('binary', null),
		jsonNull: encode('binary', 'null'),
		plain: encode('document', '[1e200000,"\\uD800","\\u0000"]'),
	}).toStrictEqual({
		duplicate: '{"name":"early","n":9007199254740993,"name":"last"}',
		data: '{"k":"Ada","n":null}',
		quoted: '"01"',
		sqlNull: null,
		jsonNull: 'null',
		plain: '[1e200000,"\\uD800","\\u0000"]',
	});
	const cycle: { child?: unknown } = {};
	cycle.child = cycle;
	const annotated = Object.defineProperty({}, 'toJSON', {
		value: () => 'changed',
	});
	for (const invalid of [
		'Ada',
		'[1e200000]',
		'"\\uD800"',
		'{"\\u0000":1}',
		{ n: Number.POSITIVE_INFINITY },
		{ n: undefined },
		new Array(1),
		cycle,
		annotated,
	]) {
		expect(() => encode('binary', invalid)).toThrow('binary: expected a valid');
	}
});

it('stores civil dates and times, and shifts instants through UTC without losing microseconds', () => {
	const offset = '2026-03-08T02:30:00.123456-07:00';
	expect({
		day: encode('day', '2024-02-29'),
		civil: encode('civil', offset),
		instant: encode('instant', offset),
		clock: encode('clock', '24:00+01'),
		next: encode('civil', '2026-03-08T24:00'),
	}).toStrictEqual({
		day: '2024-02-29',
		civil: '2026-03-08T02:30:00.123456',
		instant: '2026-03-08T09:30:00.123456Z',
		clock: '24:00:00.000000',
		next: '2026-03-09T00:00:00.000000',
	});
	expect(() => encode('day', '2026-02-31')).toThrow('day: expected a valid');
	expect(() => encode('day', '0000-01-01')).toThrow('day: expected a valid');
	expect(() => encode('clock', '24:01')).toThrow('clock: expected a valid');
	expect(() => encode('instant', '2026-03-08T02:00:00-16:00')).toThrow(
		'instant: expected a valid',
	);
});
