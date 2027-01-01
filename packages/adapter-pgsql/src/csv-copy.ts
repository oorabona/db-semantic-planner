/**
 * `COPY` in CSV, as `exportCsv()` and `importCsv()` need it. This module knows
 * the protocol of `COPY` on one client, and nothing of transactions or scopes.
 */

import { InvalidOperationError } from '@dbsp/core';
import type { Interruption } from '@dbsp/core/internal';
import type { CsvFormat } from '@dbsp/types';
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

/**
 * Keep the `query_timeout` of the driver from a `COPY`. When it ends, the driver
 * forgets the command while PostgreSQL still runs it, and the connection is lost.
 * The `statement_timeout` of PostgreSQL applies. Returns what ends the timer.
 */
function withoutReadTimeout(client: PoolClient, stream: object): () => void {
	const { connectionParameters } = client as {
		readonly connectionParameters?: { readonly query_timeout?: unknown };
	};
	if (!connectionParameters?.query_timeout) return () => undefined;
	Object.assign(stream, { query_timeout: 2 ** 31 - 1 });
	return () => (stream as { callback?: () => void }).callback?.();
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

export function copyOut(
	client: PoolClient,
	sql: string,
	interruption: Interruption,
): CopyOut {
	const stream = to(sql);
	const endTimer = withoutReadTimeout(client, stream);
	let discarding = false;
	let wake: (() => void) | undefined;
	let ended = false;
	// After an error, the stream would take bytes of the next query.
	let over = false;
	const notify = () => {
		if (discarding && !over) while (stream.read() !== null);
		wake?.();
	};
	stream.on('error', (error) => {
		over = true;
		endTimer();
		interruption.fail(error);
	});
	stream.on('readable', notify);
	stream.on('end', () => {
		ended = true;
		wake?.();
	});
	// The bytes end before PostgreSQL confirms the command, or refuses it.
	const confirmed = interruption.until(
		new Promise<number>((confirm) => {
			Object.assign(stream, {
				handleReadyForQuery: () => {
					endTimer();
					confirm(stream.rowCount);
				},
			});
		}),
	);
	client.query(stream);
	return {
		confirmed,
		async read() {
			for (;;) {
				interruption.check();
				const chunk: Uint8Array | null = stream.read();
				if (chunk !== null) return chunk;
				if (ended) return undefined;
				await interruption.until(
					new Promise<void>((woken) => {
						wake = woken;
					}),
				);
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
	abandon(): void;
}

/** A refusal of PostgreSQL interrupts the transfer. */
export function copyIn(
	client: PoolClient,
	sql: string,
	interruption: Interruption,
): CopyIn {
	const stream = from(sql);
	withoutReadTimeout(client, stream);
	let over = false;
	stream.on('error', (error) => {
		over = true;
		interruption.fail(error);
	});
	client.query(stream);
	return {
		write: (bytes) =>
			interruption.until(
				new Promise<void>((written, reject) => {
					stream.write(bytes, (error) => (error ? reject(error) : written()));
				}),
			),
		finish: () =>
			interruption.until(
				new Promise<number>((confirm, reject) => {
					stream.end((error?: Error | null) =>
						error ? reject(error) : confirm(stream.rowCount),
					);
				}),
			),
		abandon() {
			// PostgreSQL logs this text: it says nothing of the source.
			if (!over) stream.destroy(new Error('The import was stopped'));
		},
	};
}
