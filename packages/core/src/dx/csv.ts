import type { CsvFormat, CsvOptions } from '@dbsp/types';
import { InvalidOperationError } from './errors.js';

const LF = 0x0a;
const CR = 0x0d;
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];

const encoder = new TextEncoder();

const CSV_OPTIONS: ReadonlySet<PropertyKey> = new Set([
	'delimiter',
	'quote',
	'nullText',
	'header',
]);

/** Whether every character is from U+0001 to U+007F, LF and CR apart. */
function isPlainAscii(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === 0 || code > 0x7f || code === LF || code === CR) return false;
	}
	return true;
}

/**
 * Check the options of `exportCsv()` or `importCsv()` and complete them with
 * their defaults. Each option is read once.
 *
 * @throws InvalidOperationError when an option is not accepted.
 */
export function resolveCsvFormat(
	operation: string,
	options: CsvOptions | undefined,
): CsvFormat {
	function refuse(option: string, accepted: string): never {
		throw new InvalidOperationError(
			operation,
			`the option ${option} must be ${accepted}.`,
		);
	}
	if (
		options !== undefined &&
		(typeof options !== 'object' || options === null || Array.isArray(options))
	) {
		throw new InvalidOperationError(
			operation,
			'the options must be an object.',
		);
	}
	for (const option of Reflect.ownKeys(options ?? {})) {
		if (!CSV_OPTIONS.has(option)) {
			throw new InvalidOperationError(
				operation,
				`there is no option ${JSON.stringify(String(option))}. The options are ${[...CSV_OPTIONS].map(String).join(', ')}.`,
			);
		}
	}
	const {
		delimiter = ',',
		quote = '"',
		nullText = '',
		header = true,
	}: CsvOptions = options ?? {};

	if (
		typeof quote !== 'string' ||
		quote.length !== 1 ||
		!isPlainAscii(quote) ||
		quote === '\\'
	) {
		refuse(
			'quote',
			'one ASCII character that is not NUL, a line end or a backslash',
		);
	}
	// PostgreSQL 15 ends the data at a record `\.`, which these two could write.
	if (
		typeof delimiter !== 'string' ||
		delimiter.length !== 1 ||
		!isPlainAscii(delimiter) ||
		delimiter === quote ||
		delimiter === '.' ||
		delimiter === '\\'
	) {
		refuse(
			'delimiter',
			'one ASCII character that is not NUL, a line end, the quote, a dot or a backslash',
		);
	}
	if (
		typeof nullText !== 'string' ||
		!isPlainAscii(nullText) ||
		nullText.includes(delimiter) ||
		nullText.includes(quote) ||
		nullText === '\\.'
	) {
		refuse(
			'nullText',
			'an ASCII text without NUL, a line end, the delimiter or the quote, and not \\.',
		);
	}
	if (typeof header !== 'boolean') refuse('header', 'true or false');
	return { delimiter, quote, nullText, header };
}

function quoted(text: string, quote: string): string {
	let written = quote;
	// In parts: to double the quotes of a large text at once can fill the memory.
	for (let start = 0; start < text.length; start += 65_536)
		written += text
			.slice(start, start + 65_536)
			.split(quote)
			.join(quote + quote);
	return written + quote;
}

/** The header record of a file, with its line end. */
export function csvHeaderRecord(
	columns: readonly string[],
	format: CsvFormat,
): Uint8Array {
	const { delimiter, quote, nullText } = format;
	const cells = columns.map((name) =>
		name === nullText ||
		name === '\\.' ||
		// A reader takes a bare U+FEFF at the start for a byte order mark.
		name.startsWith('\uFEFF') ||
		[delimiter, quote, '\n', '\r'].some((special) => name.includes(special))
			? quoted(name, quote)
			: name,
	);
	return encoder.encode(`${cells.join(delimiter)}\n`);
}

export interface CsvHeader {
	/** The declared columns of the file, in the order of its cells. */
	readonly columns: readonly string[];
	/** The bytes that `next()` gave after the header record. Own copy. */
	readonly rest: Uint8Array;
}

function refuseHeader(reason: string): never {
	throw new InvalidOperationError(
		'importCsv',
		`the header of the file ${reason}`,
	);
}

/** The name that a cell holds, or `undefined` when its quotes are misplaced. */
function cellName(cell: string, quote: string): string | undefined {
	if (!cell.startsWith(quote)) return cell.includes(quote) ? undefined : cell;
	if (cell.length < 2 || !cell.endsWith(quote)) return undefined;
	const parts = cell.slice(1, -1).split(quote + quote);
	return parts.some((part) => part.includes(quote))
		? undefined
		: parts.join(quote);
}

/**
 * Read the header record of a file and no more than the chunk that ends it.
 *
 * `next` gives the next chunk, or `undefined` at the end of the source.
 *
 * @throws InvalidOperationError when the source has no record, or when the
 * header has a name that `declared` does not have, or has one twice.
 */
export async function readCsvHeader(
	next: () => Promise<Uint8Array | undefined>,
	format: CsvFormat,
	declared: readonly string[],
): Promise<CsvHeader> {
	const delimiter = format.delimiter.charCodeAt(0);
	const quote = format.quote.charCodeAt(0);
	// A longer cell holds no declared name. So at most one cell of this size is
	// kept, and each declared name once. The floor leaves a wrong name readable.
	const longestCell = Math.max(
		256,
		...declared.map(
			(name) => encoder.encode(quoted(name, format.quote)).length,
		),
	);
	const known = new Set(declared);
	const columns = new Set<string>();
	let cell: number[] = [];
	let inQuotes = false;
	let afterCr = false;
	let markRead = false;

	const endCell = () => {
		let text: string;
		try {
			text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
				Uint8Array.from(cell),
			);
		} catch {
			return refuseHeader('has a name that is not valid UTF-8.');
		}
		const name = cellName(text, format.quote);
		if (name === undefined || !known.has(name)) {
			return refuseHeader(
				`has the name ${JSON.stringify(name ?? text)}, which the table does not declare.`,
			);
		}
		if (columns.has(name)) {
			return refuseHeader(`has the name ${JSON.stringify(name)} twice.`);
		}
		columns.add(name);
		cell = [];
	};

	for (;;) {
		const chunk = await next();
		if (chunk === undefined) break;
		for (const [index, byte] of chunk.entries()) {
			if (afterCr && byte !== LF) {
				refuseHeader('has a carriage return without a line feed.');
			}
			if (!inQuotes) {
				if (byte === LF) {
					endCell();
					// `slice()` of a Buffer is a view, which the source may write again.
					return {
						columns: [...columns],
						rest: new Uint8Array(chunk.subarray(index + 1)),
					};
				}
				if (byte === CR) {
					afterCr = true;
					continue;
				}
				if (byte === delimiter) {
					endCell();
					continue;
				}
			}
			cell.push(byte);
			if (byte === quote && cell[0] === quote) inQuotes = !inQuotes;
			if (cell.length > longestCell) {
				const start = new TextDecoder().decode(Uint8Array.from(cell));
				refuseHeader(
					`has a name that the table does not declare, which starts with ${JSON.stringify(start)}.`,
				);
			}
			if (
				!markRead &&
				columns.size === 0 &&
				cell.length === BYTE_ORDER_MARK.length &&
				BYTE_ORDER_MARK.every((value, position) => cell[position] === value)
			) {
				markRead = true;
				cell = [];
			}
		}
	}
	if (afterCr) refuseHeader('has a carriage return without a line feed.');
	if (inQuotes) refuseHeader('has a name whose quote is not closed.');
	if (columns.size === 0 && cell.length === 0) {
		refuseHeader('is missing: the source is empty.');
	}
	endCell();
	return { columns: [...columns], rest: new Uint8Array(0) };
}

/** The longest cell of a file, in bytes and with its quotes: Node has no longer text. */
export const MAX_CSV_CELL_BYTES = 536_870_888;

/**
 * A cell as the file writes it. `null` is a NULL. `alone` says that the record
 * has no other cell.
 *
 * @throws RangeError when the cell is longer than `MAX_CSV_CELL_BYTES`.
 */
export function csvField(
	cell: string | null,
	{ delimiter, quote, nullText }: CsvFormat,
	alone: boolean,
): string {
	if (cell === null) return nullText;
	const needsQuotes =
		cell === nullText ||
		(alone && cell === '\\.') ||
		cell.includes(delimiter) ||
		cell.includes(quote) ||
		cell.includes('\n') ||
		cell.includes('\r');
	// A character has at most three bytes. Count before the text is built.
	if (cell.length * 3 + 2 > MAX_CSV_CELL_BYTES) {
		let size = Buffer.byteLength(cell);
		if (needsQuotes) {
			size += 2;
			for (
				let index = cell.indexOf(quote);
				index !== -1;
				index = cell.indexOf(quote, index + 1)
			)
				size += 1;
		}
		if (size > MAX_CSV_CELL_BYTES)
			throw new RangeError(
				`A cell of ${size} bytes is longer than the ${MAX_CSV_CELL_BYTES} bytes that a file can hold.`,
			);
	}
	return needsQuotes ? quoted(cell, quote) : cell;
}

export interface CsvRecordReader {
	/** The number of the record that is being read, from 1. */
	readonly record: number;
	/** Read the next bytes, which can be cut anywhere. */
	write(bytes: Uint8Array): void;
	/** Read the end of the file. */
	end(): void;
}

/**
 * Read the records that follow the header. Each one is given to `onRecord` with
 * a cell for each of the `width` columns, and `null` for a NULL.
 *
 * @throws InvalidOperationError when the file is not well formed.
 */
export function csvRecordReader(
	{ delimiter, quote, nullText }: CsvFormat,
	width: number,
	onRecord: (cells: readonly (string | null)[]) => void,
): CsvRecordReader {
	const delimiterCode = delimiter.charCodeAt(0);
	const quoteCode = quote.charCodeAt(0);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	let record = 1;
	let lineEnd: 'LF' | 'CRLF' | undefined;
	let cells: (string | null)[] = [];
	// The bytes of the cell, one character for each. The special ones are ASCII,
	// so no part of a longer character of UTF-8 is taken for one.
	let cell = '';
	let size = 0;
	let isQuoted = false;
	let inQuotes = false;
	// A quote or a carriage return, whose sense the next byte gives.
	let afterQuote = false;
	let afterCr = false;
	// Whether the record has a byte: the last one can have no line end.
	let begun = false;

	function refuse(reason: string): never {
		throw new InvalidOperationError('importCsv', `the file ${reason}`);
	}

	function grow(bytes: number): void {
		size += bytes;
		if (size > MAX_CSV_CELL_BYTES)
			refuse(`has a cell of more than ${MAX_CSV_CELL_BYTES} bytes.`);
	}

	function decode(): string {
		if (!/[\x80-\xff]/.test(cell)) return cell;
		try {
			return decoder.decode(Buffer.from(cell, 'latin1'));
		} catch {
			return refuse('has a cell that is not valid UTF-8.');
		}
	}

	function endCell(): void {
		if (cells.length === width)
			refuse(`has a record of more than ${width} cells.`);
		cells.push(!isQuoted && cell === nullText ? null : decode());
		cell = '';
		size = 0;
		isQuoted = false;
	}

	function endRecord(end: 'LF' | 'CRLF'): void {
		lineEnd ??= end;
		if (end !== lineEnd) refuse('has two kinds of line ends.');
		endCell();
		if (cells.length < width)
			refuse(`has a record of ${cells.length} cells in place of ${width}.`);
		onRecord(cells);
		cells = [];
		begun = false;
		record += 1;
	}

	/** Read on between quotes, from `start`. Returns where it stopped. */
	function readQuoted(text: string, start: number): number {
		let end = text.indexOf(quote, start);
		let doubled = false;
		while (end !== -1 && text.charCodeAt(end + 1) === quoteCode) {
			doubled = true;
			end = text.indexOf(quote, end + 2);
		}
		const next = end === -1 ? text.length : end + 1;
		grow(next - start);
		const part = text.slice(start, end === -1 ? undefined : end);
		cell += doubled ? part.split(quote + quote).join(quote) : part;
		if (end !== -1) {
			inQuotes = false;
			afterQuote = true;
		}
		return next;
	}

	/** Read on without quotes, from `start`. Returns where it stopped. */
	function readBare(text: string, start: number): number {
		let end = start + 1;
		for (; end < text.length; end++) {
			const code = text.charCodeAt(end);
			if (
				code === delimiterCode ||
				code === LF ||
				code === CR ||
				code === quoteCode
			)
				break;
		}
		grow(end - start);
		cell += text.slice(start, end);
		return end;
	}

	function read(text: string): void {
		let index = 0;
		while (index < text.length) {
			if (inQuotes) {
				index = readQuoted(text, index);
				continue;
			}
			const code = text.charCodeAt(index);
			if (afterQuote) {
				afterQuote = false;
				// The chunk was cut between two quotes that stand for one.
				if (code === quoteCode) {
					grow(1);
					cell += quote;
					inQuotes = true;
					index += 1;
					continue;
				}
			}
			if (afterCr && code !== LF)
				refuse('has a carriage return without a line feed.');
			if (code === LF) {
				endRecord(afterCr ? 'CRLF' : 'LF');
				afterCr = false;
				index += 1;
				continue;
			}
			begun = true;
			if (code === CR) {
				afterCr = true;
				index += 1;
			} else if (code === delimiterCode) {
				endCell();
				index += 1;
			} else if (isQuoted) {
				refuse('has a cell that goes on after its closing quote.');
			} else if (code !== quoteCode) {
				index = readBare(text, index);
			} else if (cell === '') {
				grow(1);
				isQuoted = true;
				inQuotes = true;
				index += 1;
			} else {
				refuse('has a quote in the middle of a cell.');
			}
		}
	}

	return {
		get record() {
			return record;
		},
		write(bytes) {
			read(
				Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
					'latin1',
				),
			);
		},
		end() {
			if (inQuotes) refuse('has a quote that is not closed.');
			if (afterCr) refuse('has a carriage return without a line feed.');
			if (begun) endRecord(lineEnd ?? 'LF');
		},
	};
}
