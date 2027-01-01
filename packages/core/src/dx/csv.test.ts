import type { CsvFormat } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import { csvHeaderRecord, readCsvHeader, resolveCsvFormat } from './csv.js';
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
