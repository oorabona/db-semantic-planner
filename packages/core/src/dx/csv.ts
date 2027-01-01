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
	return quote + text.replaceAll(quote, () => quote + quote) + quote;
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
