import { addAbortListener } from 'node:events';
import { StatementSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import type { AdapterTypedStreamOptions } from '@dbsp/types';
import type { SqliteConnection, SqliteScope } from './connection.js';
import {
	assertNativeStreamClose,
	type SqliteStreamRequest,
	sqliteStreamBlockSize,
} from './native-stream.js';
import { type SqliteReadProjection, sqliteRowDecoder } from './read.js';

function streamLatch() {
	let resolve!: () => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<void>((complete, fail) => {
		resolve = complete;
		reject = fail;
	});
	return { promise, resolve, reject };
}

export function validateSqliteStreamOptions(
	options: AdapterTypedStreamOptions | undefined,
): void {
	assertNativeStreamClose(StatementSync.prototype);
	if (options?.statementTimeoutMs !== undefined)
		throw new Error('SQLite stream() cannot enforce statementTimeoutMs.');
	const size = options?.chunkSize;
	if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0))
		throw new RangeError(
			'SQLite stream chunkSize must be a positive safe integer.',
		);
	const signal = options?.signal;
	if (signal !== undefined) AbortSignal.prototype.throwIfAborted.call(signal);
}

/** Without a projection, a row is what the native stream gives for it. */
export function streamSqliteRows<T>(
	connection: SqliteConnection,
	scope: SqliteScope | undefined,
	statement: Omit<SqliteStreamRequest, 'cancellation'>,
	projection: SqliteReadProjection | undefined,
	lockTable: string | undefined,
	options: AdapterTypedStreamOptions | undefined,
): AsyncIterableIterator<T> {
	const { chunkSize, signal, ...settings } = options ?? {};
	const size = Math.min(
		chunkSize ?? sqliteStreamBlockSize,
		sqliteStreamBlockSize,
	);
	const cancellation = new Int32Array(
		new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
	);
	const ready = streamLatch();
	const finished = streamLatch();
	// An early return can settle this before SQLite has admitted the stream.
	void finished.promise.catch(() => undefined);
	let terminal:
		| { readonly error: unknown }
		| { readonly done: true }
		| undefined;
	let operation: Promise<void> | undefined;
	let close: Promise<IteratorResult<T>> | undefined;
	let admitted = false;

	function finish(outcome: NonNullable<typeof terminal>): void {
		if (terminal) return;
		terminal = outcome;
		Atomics.store(cancellation, 0, 1);
		if (!admitted) ready.resolve();
		if ('error' in outcome) finished.reject(outcome.error);
		else finished.resolve();
	}

	function stop(error: unknown): void {
		if (terminal) return;
		finish({ error });
		void closeIterator().catch(() => undefined);
	}

	function terminalOutcome() {
		return terminal;
	}

	function closeIterator(value?: T): Promise<IteratorResult<T>> {
		close ??= cursor.return(value).then(async (result) => {
			await waitForConnection();
			return result;
		});
		return close;
	}

	async function waitForConnection(): Promise<void> {
		if (!admitted) return;
		try {
			await operation;
		} catch (error) {
			if (!terminal || !('error' in terminal)) throw error;
			if (Object.is(error, terminal.error)) return;
			if (
				error instanceof AggregateError &&
				error.errors.includes(terminal.error)
			)
				throw error;
			throw new AggregateError(
				[terminal.error, error],
				'SQLite stream ended and cleanup failed.',
			);
		}
	}

	async function* readRows(): AsyncGenerator<T, T | undefined> {
		if (terminal) return;
		const listener =
			signal === undefined
				? undefined
				: addAbortListener(signal, () => stop(signal.reason));
		try {
			if (signal?.aborted) throw signal.reason;
			operation = connection.runReadStream(
				scope,
				{ ...statement, cancellation },
				Object.keys(settings).length ? settings : undefined,
				lockTable,
				{
					get stopped() {
						return terminal !== undefined;
					},
					finished: finished.promise,
					admit() {
						admitted = true;
					},
					ready: ready.resolve,
					stop,
				},
			);
			void operation.then(ready.resolve, (error: unknown) => {
				ready.reject(error);
				stop(error);
			});
			await ready.promise;
			let decode: ((row: unknown) => T) | undefined;
			while (!terminal) {
				const block = await connection.port.call('pullReadStream', size);
				if (terminal) return;
				if (!decode) {
					if (projection && !block.columns)
						throw new Error(
							'SQLite stream is missing its positional projection.',
						);
					decode =
						projection && block.columns
							? sqliteRowDecoder<T>(block.columns, projection)
							: (row) =>
									(statement.raw
										? Object.assign(Object.create(null), row)
										: row) as T;
				}
				for (const row of block.rows) {
					if (terminal) return;
					yield decode(row);
				}
				if (block.done) return;
				// With a borrowed handle the native pull itself does not yield to timers.
				await setImmediate();
			}
		} catch (error) {
			const outcome = terminalOutcome();
			if (outcome && 'done' in outcome) return;
			const failure = outcome ? outcome.error : error;
			finish({ error: failure });
			throw failure;
		} finally {
			listener?.[Symbol.dispose]();
			finish({ done: true });
			await waitForConnection();
		}
	}
	const cursor = readRows();
	return {
		[Symbol.asyncIterator]() {
			return this;
		},
		async next() {
			if (!terminal) {
				connection.assertReadStreamScope(scope);
				const item = await cursor.next();
				const outcome = terminalOutcome();
				if (!outcome || ('done' in outcome && item.done)) return item;
			}
			await closeIterator();
			if (terminal && 'error' in terminal) throw terminal.error;
			return { done: true, value: undefined };
		},
		async return(value?: T) {
			finish(signal?.aborted ? { error: signal.reason } : { done: true });
			return closeIterator(value);
		},
		async throw(error?: unknown) {
			finish({ error: signal?.aborted ? signal.reason : error });
			await closeIterator();
			throw error;
		},
	};
}
