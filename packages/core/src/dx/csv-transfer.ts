/** What the transfers of every adapter share, beside the format of the file. */

import { isUint8Array } from 'node:util/types';
import type { CsvSource } from '@dbsp/types';
import { InvalidOperationError } from './errors.js';

/**
 * What can end the steps of a transfer from outside. `Promise.race()` with a
 * promise that lasts as long as the transfer would keep each chunk in memory.
 */
export class Interruption {
	#failure: { readonly reason: unknown } | undefined;
	readonly #steps = new Set<(reason: unknown) => void>();

	/** End the step that waits, and the next ones. The first reason stays. */
	fail(reason: unknown): void {
		if (this.#failure !== undefined) return;
		this.#failure = { reason };
		for (const end of this.#steps) end(reason);
		this.#steps.clear();
	}

	/** Throw the reason of the interruption, if there was one. */
	check(): void {
		if (this.#failure !== undefined) throw this.#failure.reason;
	}

	/** Wait for a step, unless the transfer is interrupted before its end. */
	until<T>(step: Promise<T>): Promise<T> {
		return new Promise<T>((settle, reject) => {
			if (this.#failure !== undefined) reject(this.#failure.reason);
			else this.#steps.add(reject);
			step.then(
				(value) => {
					this.#steps.delete(reject);
					settle(value);
				},
				(error) => {
					this.#steps.delete(reject);
					reject(error);
				},
			);
		});
	}
}

/**
 * A failure of the source of an import. It can be an error of another database,
 * which says nothing of the connection that the import runs on.
 */
export class CsvSourceFailure extends Error {
	constructor(readonly reason: unknown) {
		super('The source of the import failed');
	}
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
		const result = await this.#iterator.next();
		if (result.done) {
			this.#finished = true;
			return undefined;
		}
		if (!isUint8Array(result.value))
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
