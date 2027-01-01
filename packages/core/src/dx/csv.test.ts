import type { CsvFormat } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import {
	csvField,
	csvHeaderRecord,
	csvRecordReader,
	readCsvHeader,
	resolveCsvFormat,
} from './csv.js';
import { InvalidOperationError } from './errors.js';

const DEFAULTS: CsvFormat = {
	delimiter: ',',
	quote: '"',
	nullText: '',
	header: true,
};
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (chunk: Uint8Array) =>
	new TextDecoder('utf-8', { ignoreBOM: true }).decode(chunk);

/** A source of these chunks that counts how many were asked for. */
function source(...chunks: Uint8Array[]) {
	let asked = 0;
	return {
		next: async () => chunks[asked++],
		asked: () => asked,
	};
}

/** Cut the bytes in chunks of `size`. */
function cut(file: Uint8Array, size: number): Uint8Array[] {
	const chunks: Uint8Array[] = [];
	for (let start = 0; start < file.length; start += size)
		chunks.push(file.subarray(start, start + size));
	return chunks;
}

async function refusal(
	file: string | Uint8Array,
	declared: readonly string[],
	format: CsvFormat = DEFAULTS,
): Promise<string> {
	const chunk = typeof file === 'string' ? bytes(file) : file;
	const error = await readCsvHeader(source(chunk).next, format, declared).then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(InvalidOperationError);
	return (error as InvalidOperationError).message;
}

describe('resolveCsvFormat()', () => {
	it('completes the options with their defaults', () => {
		expect(resolveCsvFormat('exportCsv', undefined)).toEqual(DEFAULTS);
		expect(resolveCsvFormat('exportCsv', {})).toEqual(DEFAULTS);
		expect(
			resolveCsvFormat('exportCsv', {
				delimiter: '\t',
				quote: "'",
				nullText: '\\N',
				header: false,
			}),
		).toEqual({ delimiter: '\t', quote: "'", nullText: '\\N', header: false });
	});

	it('reads each option once', () => {
		const reads: string[] = [];
		const options = new Proxy(
			{ delimiter: ';', quote: "'", nullText: 'NULL', header: false },
			{
				get(target, key, receiver) {
					reads.push(String(key));
					return Reflect.get(target, key, receiver);
				},
			},
		);
		resolveCsvFormat('exportCsv', options);
		expect(reads.sort()).toEqual(['delimiter', 'header', 'nullText', 'quote']);
	});
});

describe('csvHeaderRecord()', () => {
	it.each<[string, readonly string[], Partial<CsvFormat>, string]>([
		['plain names', ['id', 'displayName'], {}, 'id,displayName\n'],
		['another delimiter', ['a,b', 'c;d'], { delimiter: ';' }, 'a,b;"c;d"\n'],
		['the quote', ['say "hi"'], {}, '"say ""hi"""\n'],
		['a quote that is a pattern', ['a$b'], { quote: '$' }, '$a$$b$\n'],
		['line ends', ['a\nb', 'c\rd'], {}, '"a\nb","c\rd"\n'],
		['the null text', ['id', 'n'], { nullText: 'id' }, '"id",n\n'],
		['the end of data of PostgreSQL', ['\\.'], {}, '"\\."\n'],
		['a first U+FEFF', ['\uFEFFid'], {}, '"\uFEFFid"\n'],
		['other letters', ['é', '名'], {}, 'é,名\n'],
	])('writes %s', async (_case, columns, options, expected) => {
		const format = { ...DEFAULTS, ...options };
		const record = csvHeaderRecord(columns, format);
		expect(text(record)).toBe(expected);
		// And the reader takes it back.
		expect(
			(await readCsvHeader(source(record).next, format, columns)).columns,
		).toEqual(columns);
	});
});

describe('readCsvHeader()', () => {
	const declared = [
		'id',
		'displayName',
		'a,b',
		'say "hi"',
		'two\r\nlines',
		'é',
	];
	const names = ['é', 'say "hi"', 'a,b', 'id', 'two\r\nlines'];
	const header = 'é,"say ""hi""","a,b","id","two\r\nlines"';
	const rows = '1,2\r\n\uFEFF3,"4"\n';

	it.each([
		['LF', [], '\n'],
		['CRLF', [], '\r\n'],
		['a byte order mark and LF', BYTE_ORDER_MARK, '\n'],
		['a byte order mark and CRLF', BYTE_ORDER_MARK, '\r\n'],
	])(
		'reads the names wherever the file is cut: %s',
		async (_case, mark, end) => {
			const file = new Uint8Array([...mark, ...bytes(header + end + rows)]);
			const recordLength = file.length - bytes(rows).length;
			for (let size = 1; size <= file.length; size++) {
				const { next, asked } = source(...cut(file, size));
				const { columns, rest } = await readCsvHeader(next, DEFAULTS, declared);
				expect(columns).toEqual(names);
				// No chunk after the one that ends the header is asked for.
				expect(asked()).toBe(Math.ceil(recordLength / size));
				const end = Math.min(asked() * size, file.length);
				expect(rest).toEqual(file.slice(recordLength, end));
			}
		},
	);

	it('reads a byte order mark before a quote', async () => {
		const file = new Uint8Array([...BYTE_ORDER_MARK, ...bytes('"id"\n')]);
		for (const size of [1, file.length]) {
			const { columns } = await readCsvHeader(
				source(...cut(file, size)).next,
				DEFAULTS,
				['id'],
			);
			expect(columns).toEqual(['id']);
		}
	});

	it('ignores one byte order mark, at the start only', async () => {
		const mark = '\uFEFF';
		const read = async (file: string, names: string[]) =>
			(await readCsvHeader(source(bytes(file)).next, DEFAULTS, names)).columns;
		expect(await read(`${mark}${mark}id\n`, [`${mark}id`])).toEqual([
			`${mark}id`,
		]);
		expect(await read(`id,${mark}n\n`, ['id', `${mark}n`])).toEqual([
			'id',
			`${mark}n`,
		]);
	});

	it('takes the delimiter and the quote of the format', async () => {
		const format = { ...DEFAULTS, delimiter: ';', quote: "'" };
		const { columns } = await readCsvHeader(
			source(bytes("'it''s';a,b;\"q\"\n")).next,
			format,
			['a,b', "it's", '"q"'],
		);
		expect(columns).toEqual(["it's", 'a,b', '"q"']);
	});

	it('does not apply nullText to a name', async () => {
		const { columns } = await readCsvHeader(
			source(bytes('id\n')).next,
			{ ...DEFAULTS, nullText: 'id' },
			['id'],
		);
		expect(columns).toEqual(['id']);
	});

	it('reads a header that the end of the source ends', async () => {
		expect(
			await readCsvHeader(source(bytes('id,"é"')).next, DEFAULTS, ['é', 'id']),
		).toEqual({ columns: ['id', 'é'], rest: new Uint8Array(0) });
	});

	it('gives its own copy of the bytes after the header', async () => {
		// A view with an offset on a larger buffer, which the source writes again.
		const memory = Buffer.from('....id\n1\n2\n....');
		const { rest } = await readCsvHeader(
			source(memory.subarray(4, 11)).next,
			DEFAULTS,
			['id'],
		);
		memory.fill('x');
		expect(text(rest)).toBe('1\n2\n');
	});

	it.each([
		['an undeclared name', 'id,nope\n', '"nope"'],
		['an undeclared name before another error', 'nope,id,id\n', '"nope"'],
		['a name in another case', 'ID\n', '"ID"'],
		['a name with a space', 'id, n\n', '" n"'],
		['a name of Object.prototype', 'toString\n', '"toString"'],
		['an empty name', 'id,\n', '""'],
		['an empty first line', '\nid\n', '""'],
		['a repeated name', 'id,"id"\n', '"id" twice'],
		['a quote inside a bare name', 'i"d"\n', '"i\\"d\\""'],
		['text after the closing quote', '"id"x\n', '"\\"id\\"x"'],
		['a quote in a name between quotes', '"i"d"\n"', '"\\"i\\"d\\"'],
		['a carriage return alone', 'id\rn\n', 'carriage return'],
		['a carriage return at the end', 'id\r', 'carriage return'],
		['a quote that is not closed', '"id\n1\n', 'not closed'],
		['an empty source', '', 'empty'],
		['a byte order mark alone', '\uFEFF', 'empty'],
	])('refuses %s', async (_case, file, mention) => {
		const message = await refusal(file, ['id', 'n']);
		expect(message).toContain('Invalid importCsv: the header of the file');
		expect(message).toContain(mention);
	});

	it('refuses a bare name with quotes that is declared', async () => {
		expect(await refusal('i"d"\n', ['i"d"', 'id'])).toContain(
			'"i\\"d\\"", which the table does not declare',
		);
	});

	it('refuses malformed UTF-8 even when its replacement is declared', async () => {
		expect(
			await refusal(new Uint8Array([0x69, 0xff, 0x0a]), ['i\uFFFD']),
		).toContain('not valid UTF-8');
	});

	it.each([
		['whose quote never closes', '"id', ',\n'],
		['that never ends', 'id', 'x'],
	])('stops reading a name %s', async (_case, start, more) => {
		const next = vi.fn(async () => bytes(more));
		next.mockResolvedValueOnce(bytes(start));
		const error = await readCsvHeader(next, DEFAULTS, ['id']).catch(
			(reason: unknown) => reason,
		);
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect((error as Error).message).toContain('does not declare');
		expect(next.mock.calls.length).toBeLessThan(300);
	});

	it('reads a declared name of any length, with all its quotes doubled', async () => {
		const long = '"é'.repeat(5000);
		const record = csvHeaderRecord([long], DEFAULTS);
		const { columns } = await readCsvHeader(
			source(...cut(record, 999)).next,
			DEFAULTS,
			[long],
		);
		expect(columns).toEqual([long]);
	});

	it('gives the error of the source unchanged', async () => {
		const failure = new Error('disk');
		await expect(
			readCsvHeader(() => Promise.reject(failure), DEFAULTS, ['id']),
		).rejects.toBe(failure);
	});
});

/** Read the chunks of a file without its header. */
function records(
	chunks: readonly Uint8Array[],
	width: number,
	format: CsvFormat = DEFAULTS,
) {
	const read: (readonly (string | null)[])[] = [];
	const reader = csvRecordReader(format, width, (cells) => read.push(cells));
	let error: unknown;
	try {
		for (const chunk of chunks) reader.write(chunk);
		reader.end();
	} catch (reason) {
		error = reason;
	}
	return { read, error, record: reader.record };
}

describe('csvField()', () => {
	it.each<[string, string | null, Partial<CsvFormat>, string]>([
		['a NULL', null, {}, ''],
		['an empty text', '', {}, '""'],
		['a plain text', 'a b', {}, 'a b'],
		['the quote', 'say "hi"', {}, '"say ""hi"""'],
		['the delimiter', 'a,b', {}, '"a,b"'],
		['line ends', 'a\nb\rc', {}, '"a\nb\rc"'],
		['a NULL with its text', null, { nullText: 'NULL' }, 'NULL'],
		['the null text', 'NULL', { nullText: 'NULL' }, '"NULL"'],
		['an empty text beside a null text', '', { nullText: 'NULL' }, ''],
		['a quote that is a pattern', 'a$b', { quote: '$' }, '$a$$b$'],
	])('writes %s', (_case, cell, options, expected) => {
		expect(csvField(cell, { ...DEFAULTS, ...options }, false)).toBe(expected);
	});

	it('writes the end of data of PostgreSQL between quotes when it is alone', () => {
		expect(csvField('\\.', DEFAULTS, true)).toBe('"\\."');
		expect(csvField('\\.', DEFAULTS, false)).toBe('\\.');
	});

	it('doubles each quote of a text that is written in parts', () => {
		const field = csvField('"'.repeat(200_000), DEFAULTS, false);
		expect(field === '"'.repeat(400_002)).toBe(true);
	});
});

describe('csvRecordReader()', () => {
	describe('reads records wherever they are cut', () => {
		const file = bytes('1,"a\r\n""b"""\r\n"",é\r\n,"say ""hi"""');
		const expected = [
			['1', 'a\r\n"b"'],
			['', 'é'],
			[null, 'say "hi"'],
		];
		it.each([
			['one chunk', file.length],
			['chunks of two bytes', 2],
			['chunks of one byte', 1],
		])('%s', (_case, size) => {
			const { read, error } = records(cut(file, size), 2);
			expect(error).toBeUndefined();
			expect(read).toEqual(expected);
		});
	});

	describe('reads an empty line', () => {
		it.each<[string, string, string, (string | null)[][]]>([
			['as a NULL', '', '\n""\n', [[null], ['']]],
			[
				'as an empty text when a NULL has a text',
				'NULL',
				'\nNULL\n""\n',
				[[''], [null], ['']],
			],
		])('%s', (_case, nullText, file, expected) => {
			const format = { ...DEFAULTS, nullText };
			const { read, error } = records([bytes(file)], 1, format);
			expect(error).toBeUndefined();
			expect(read).toEqual(expected);
		});
	});

	it('takes the delimiter and the quote of the format', () => {
		const format = { ...DEFAULTS, delimiter: ';', quote: "'" };
		expect(records([bytes("'it''s';a,b\n")], 2, format).read).toEqual([
			["it's", 'a,b'],
		]);
	});

	const badText = Uint8Array.of(...bytes('1,a\n2,b\n3,'), 0xff, 0x0a);
	it.each<[string, string | Uint8Array, number, string]>([
		[
			'a cell too many',
			'1,a\n2,b,c\n',
			2,
			'has a record of more than 2 cells.',
		],
		['a cell too few', '1,a\n2\n', 2, 'has a record of 1 cells in place of 2.'],
		[
			'a quote in the middle of a cell',
			'1,a\n2,b"\n',
			2,
			'has a quote in the middle of a cell.',
		],
		[
			'a text after a closing quote',
			'1,a\n2,"b"c\n',
			2,
			'has a cell that goes on after its closing quote.',
		],
		[
			'a quote that is not closed',
			'1,a\n2,b\n3,"c\n4,d\n',
			3,
			'has a quote that is not closed.',
		],
		[
			'a carriage return alone',
			'1,a\n2,b\rc\n',
			2,
			'has a carriage return without a line feed.',
		],
		[
			'a carriage return at the end',
			'1,a\r\n2,b\r',
			2,
			'has a carriage return without a line feed.',
		],
		[
			'two kinds of line ends',
			'1,a\r\n2,b\n',
			2,
			'has two kinds of line ends.',
		],
		[
			'two kinds of line ends, LF first',
			'1,a\n2,b\r\n',
			2,
			'has two kinds of line ends.',
		],
		[
			'bytes that are not UTF-8',
			badText,
			3,
			'has a cell that is not valid UTF-8.',
		],
	])('refuses %s', (_case, file, number, reason) => {
		const whole = typeof file === 'string' ? bytes(file) : file;
		for (const chunks of [
			[whole],
			[whole.subarray(0, 8), whole.subarray(8)],
			cut(whole, 1),
		]) {
			const { error, record } = records(chunks, 2);
			expect(error).toBeInstanceOf(InvalidOperationError);
			expect((error as InvalidOperationError).reason).toBe(
				`the file ${reason}`,
			);
			expect(record).toBe(number);
		}
	});
});
