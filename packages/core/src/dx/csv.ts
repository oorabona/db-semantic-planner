import type { CsvFormat, CsvOptions } from '@dbsp/types';

/**
 * Check the options of `exportCsv()` or `importCsv()` and complete them with
 * their defaults. Each option is read once.
 *
 * @throws InvalidOperationError when an option is not accepted.
 */
export function resolveCsvFormat(
	_operation: string,
	_options: CsvOptions | undefined,
): CsvFormat {
	throw new Error('not written yet');
}

/** The header record of a file, with its line end. */
export function csvHeaderRecord(
	_columns: readonly string[],
	_format: CsvFormat,
): Uint8Array {
	throw new Error('not written yet');
}

export interface CsvHeader {
	/** The declared columns of the file, in the order of its cells. */
	readonly columns: readonly string[];
	/** The bytes that `next()` gave after the header record. Own copy. */
	readonly rest: Uint8Array;
}

/**
 * Read the header record of a file and no more than the chunk that ends it.
 *
 * `next` gives the next chunk, or `undefined` at the end of the source.
 *
 * @throws InvalidOperationError when the source has no record, or when the
 * header has a name that `declared` does not have, or has one twice.
 */
export function readCsvHeader(
	_next: () => Promise<Uint8Array | undefined>,
	_format: CsvFormat,
	_declared: readonly string[],
): Promise<CsvHeader> {
	throw new Error('not written yet');
}
