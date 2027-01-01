/**
 * `COPY` in CSV, as `exportCsv()` and `importCsv()` need it. This module knows
 * the protocol of `COPY` on one client, and nothing of transactions or scopes.
 */

import { types } from 'node:util';
import { InvalidOperationError } from '@dbsp/core';
import type { CsvFormat, CsvSource } from '@dbsp/types';
import type { PoolClient } from 'pg';
import { from, to } from 'pg-copy-streams';
import { sqlStringLiteral } from './sql-string-literal.js';

/** Database names of a transfer, resolved from the declared ones. */
export interface CsvCopyTarget {
	readonly schema: string;
	readonly table: string;
	readonly columns: readonly string[];
}

function quoted(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function copyOptions(format: CsvFormat): string {
	return (
		`(FORMAT csv, DELIMITER ${sqlStringLiteral(format.delimiter)}, ` +
		`QUOTE ${sqlStringLiteral(format.quote)}, ` +
		`NULL ${sqlStringLiteral(format.nullText)}, ENCODING 'UTF8')`
	);
}

/** `COPY` of a query, because `COPY <table> TO` leaves out the rows of children. */
export function copyToSql(target: CsvCopyTarget, format: CsvFormat): string {
	const columns = target.columns.map(quoted).join(', ');
	return `COPY (SELECT ${columns} FROM ${quoted(target.schema)}.${quoted(target.table)}) TO STDOUT WITH ${copyOptions(format)}`;
}

export function copyFromSql(target: CsvCopyTarget, format: CsvFormat): string {
	const columns = target.columns.map(quoted).join(', ');
	return `COPY ${quoted(target.schema)}.${quoted(target.table)} (${columns}) FROM STDIN WITH ${copyOptions(format)}`;
}

/** The settings that decide how PostgreSQL writes a value, and the texts of an export. */
export const EXPORT_SETTINGS_SQL = `SELECT pg_catalog.current_setting('DateStyle'), pg_catalog.current_setting('IntervalStyle'), pg_catalog.current_setting('bytea_output'), pg_catalog.current_setting('extra_float_digits')`;

const EXPORT_SETTINGS: readonly {
	readonly name: string;
	readonly fits: (value: string) => boolean;
	readonly set: string;
}[] = [
	{
		name: 'DateStyle',
		fits: (value) => value.startsWith('ISO'),
		set: "SET DateStyle = 'ISO'",
	},
	{
		name: 'IntervalStyle',
		fits: (value) => value === 'postgres',
		set: "SET IntervalStyle = 'postgres'",
	},
	{
		name: 'bytea_output',
		fits: (value) => value === 'hex',
		set: "SET bytea_output = 'hex'",
	},
	{
		name: 'extra_float_digits',
		fits: (value) => Number(value) >= 1,
		set: 'SET extra_float_digits = 1',
	},
];

/** Refuse a session that writes other texts than those of the file. */
export function assertExportSettings(values: readonly unknown[]): void {
	EXPORT_SETTINGS.forEach(({ name, fits, set }, index) => {
		const value = String(values[index]);
		if (fits(value)) return;
		throw new InvalidOperationError(
			'exportCsv',
			`exportCsv() cannot use this session: its ${name} is '${value}', which writes values in another form. Run ${set} in the transaction, or set it for the role, the database or the connection.`,
		);
	});
}

/** Rows that PostgreSQL sends for a `COPY ... TO STDOUT`. */
export interface CopyOut {
	/** The next bytes, or `undefined` after the last ones. */
	read(): Promise<Uint8Array | undefined>;
	/** Receive the rest without keeping it: the connection is free after it. */
	discard(): void;
	/** The number of rows, once PostgreSQL has confirmed the command. */
	readonly confirmed: Promise<number>;
}

export function copyOut(client: PoolClient, sql: string): CopyOut {
	const stream = to(sql);
	let discarding = false;
	let wake: (() => void) | undefined;
	let ended = false;
	// After an error, the stream would take bytes of the next query.
	let over = false;
	const notify = () => {
		if (discarding && !over) while (stream.read() !== null);
		wake?.();
	};
	const refused = new Promise<never>((_, reject) => {
		stream.on('error', (error) => {
			over = true;
			reject(error);
		});
	});
	// The bytes end before PostgreSQL confirms the command, or refuses it.
	const confirmed = Promise.race([
		refused,
		new Promise<number>((resolve) => {
			Object.assign(stream, {
				handleReadyForQuery: () => resolve(stream.rowCount),
			});
		}),
	]);
	confirmed.catch(() => undefined);
	stream.on('readable', notify);
	stream.on('end', () => {
		ended = true;
		wake?.();
	});
	client.query(stream);
	return {
		confirmed,
		async read() {
			for (;;) {
				if (over) return refused;
				const chunk: Uint8Array | null = stream.read();
				if (chunk !== null) return chunk;
				if (ended) return undefined;
				await Promise.race([
					refused,
					new Promise<void>((resolve) => {
						wake = resolve;
					}),
				]);
			}
		},
		discard() {
			discarding = true;
			notify();
		},
	};
}

/** Rows sent to PostgreSQL for a `COPY ... FROM STDIN`. */
export interface CopyIn {
	/** Send bytes, and wait until the connection can take more. */
	write(bytes: Uint8Array): Promise<void>;
	/** Say that there are no more bytes. Gives the number of inserted rows. */
	finish(): Promise<number>;
	/** Make PostgreSQL refuse the command. Does not wait for its answer. */
	abandon(reason: Error): void;
	/** Rejects when PostgreSQL refuses the command. Never resolves. */
	readonly refused: Promise<never>;
}

export function copyIn(client: PoolClient, sql: string): CopyIn {
	const stream = from(sql);
	let over = false;
	const refused = new Promise<never>((_, reject) => {
		stream.on('error', (error) => {
			over = true;
			reject(error);
		});
	});
	refused.catch(() => undefined);
	client.query(stream);
	return {
		refused,
		write: (bytes) =>
			Promise.race([
				refused,
				new Promise<void>((resolve, reject) => {
					stream.write(bytes, (error) => (error ? reject(error) : resolve()));
				}),
			]),
		finish: () =>
			Promise.race([
				refused,
				new Promise<number>((resolve, reject) => {
					stream.end((error?: Error | null) =>
						error ? reject(error) : resolve(stream.rowCount),
					);
				}),
			]),
		abandon(reason) {
			if (!over) stream.destroy(reason);
		},
	};
}

/** Reads the source of an import, one chunk at a time. */
export class CsvSourceReader {
	readonly #iterator: Iterator<Uint8Array> | AsyncIterator<Uint8Array>;
	#finished = false;

	constructor(source: CsvSource) {
		const iterable = source as Partial<
			AsyncIterable<Uint8Array> & Iterable<Uint8Array>
		> | null;
		const iterator =
			iterable?.[Symbol.asyncIterator]?.() ?? iterable?.[Symbol.iterator]?.();
		if (iterator === undefined)
			throw new InvalidOperationError(
				'importCsv',
				'importCsv() needs an iterable or an async iterable of Uint8Array.',
			);
		this.#iterator = iterator;
	}

	/** The next bytes, or `undefined` at the end. A copy: the source can reuse its own. */
	async next(): Promise<Uint8Array | undefined> {
		let result: IteratorResult<Uint8Array>;
		try {
			result = await this.#iterator.next();
		} catch (error) {
			this.#finished = true;
			throw error;
		}
		if (result.done) {
			this.#finished = true;
			return undefined;
		}
		if (!types.isUint8Array(result.value))
			throw new InvalidOperationError(
				'importCsv',
				`importCsv() needs chunks of bytes (Uint8Array), and its source gave a value of type ${typeof result.value}.`,
			);
		return Buffer.from(result.value);
	}

	/** Ask a source that is not at its end to stop. Does not wait for it. */
	close(): void {
		if (this.#finished) return;
		this.#finished = true;
		void (async () => this.#iterator.return?.())().catch(() => undefined);
	}
}
