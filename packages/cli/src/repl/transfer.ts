/**
 * The files of `.dump` and `.load`, and the failures of these commands. This
 * module knows nothing of the database.
 */

import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { constants, type FileHandle, lstat, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getSystemErrorMap } from 'node:util';

const CHUNK_SIZE = 64 * 1024;

/** A file stopped the transfer. The message names it as the user does. */
export class FileFailure extends Error {}

/** Why a transfer ended on its connection. The message is the first reason. */
export class TransferFailure extends Error {
	/** The database refused the transfer, or its connection failed. */
	readonly byDatabase: boolean;
	/** Outside a transaction, the connection was lost before an answer. */
	readonly unanswered: boolean;

	constructor(
		message: string,
		cause: unknown,
		{ byDatabase = false, unanswered = false },
	) {
		super(message, { cause });
		this.byDatabase = byDatabase;
		this.unanswered = unanswered;
	}
}

/**
 * The failure that ended the transfer. The adapter adds the one of the recovery
 * that follows, and keeps an error of the source of an import apart.
 */
export function firstFailure(error: unknown): unknown {
	let first = error;
	while (first instanceof AggregateError) first = first.errors[0];
	const { reason } = (first ?? {}) as { readonly reason?: unknown };
	return reason instanceof FileFailure ? reason : first;
}

/** dbsp refused the operation. The adapter can have its own copy of core. */
export function isInvalidOperation(error: unknown): boolean {
	return error instanceof Error && error.name === 'InvalidOperationError';
}

/** The text of an error of the file system, without the path that it has. */
function fileError(error: unknown): string {
	const { code, errno, message } = error as NodeJS.ErrnoException;
	const text =
		errno === undefined ? undefined : getSystemErrorMap().get(errno)?.[1];
	return text === undefined ? message : `${code}: ${text}`;
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Report an error of the file system under the path of the user. */
export function failureOf(file: string, error: unknown): FileFailure {
	return new FileFailure(`${fileError(error)}, '${file}'`, { cause: error });
}

async function named<T>(file: string, operation: Promise<T>): Promise<T> {
	try {
		return await operation;
	} catch (error) {
		throw failureOf(file, error);
	}
}

/** Close a file whose end changes nothing of the result. */
async function closeQuietly(handle: FileHandle): Promise<void> {
	await handle.close().catch(() => undefined);
}

/** Give back an open file, or close it when it is not of the accepted kind. */
async function accept(
	handle: FileHandle,
	file: string,
	refuse: (stats: Stats) => string | undefined,
): Promise<FileHandle> {
	try {
		const reason = refuse(await named(file, handle.stat()));
		if (reason !== undefined) throw new FileFailure(`'${file}' ${reason}`);
		return handle;
	} catch (error) {
		await closeQuietly(handle);
		throw error;
	}
}

export async function openSource(
	path: string,
	file: string,
): Promise<FileHandle> {
	return accept(await named(file, open(path)), file, (stats) =>
		stats.isDirectory() ? 'is a folder' : undefined,
	);
}

/**
 * Read a file to its end, from a position or from where it is. Each chunk is
 * valid until the next one.
 */
export async function* readBytes(
	source: FileHandle,
	file: string,
	position: number | null = null,
): AsyncGenerator<Uint8Array, void, undefined> {
	const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
	let next = position;
	for (;;) {
		const { bytesRead } = await named(
			file,
			source.read(buffer, 0, CHUNK_SIZE, next),
		);
		if (bytesRead === 0) return;
		if (next !== null) next += bytesRead;
		yield buffer.subarray(0, bytesRead);
	}
}

/**
 * Open the target of a dump without changing it. Gives `undefined` when nothing
 * has this name.
 */
async function openTarget(
	path: string,
	file: string,
): Promise<FileHandle | undefined> {
	let target: FileHandle;
	try {
		// Without O_NONBLOCK, the open of a pipe waits for a reader.
		target = await open(path, constants.O_WRONLY | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		if (!isMissing(error)) throw failureOf(file, error);
		try {
			await lstat(path);
		} catch (missing) {
			if (isMissing(missing)) return undefined;
			throw failureOf(file, missing);
		}
		throw new FileFailure(`'${file}' is a symbolic link to nothing`);
	}
	return accept(target, file, (stats) =>
		stats.isFile() ? undefined : 'is not a file',
	);
}

/** Write the whole dump into its target, which then holds nothing else. */
async function copyDump(
	dump: FileHandle,
	path: string,
	file: string,
	existing: FileHandle | undefined,
): Promise<void> {
	const target = existing ?? (await named(file, open(path, 'wx')));
	try {
		let size = 0;
		for await (const chunk of readBytes(dump, file, 0)) {
			await named(file, target.writeFile(chunk));
			size += chunk.length;
		}
		await named(file, target.truncate(size));
		await named(file, target.close());
	} catch (error) {
		await closeQuietly(target);
		throw error;
	}
}

/** How a dump ended, once its files were open. */
export interface DumpEnd {
	/** The number of rows, once the database has confirmed the export. */
	readonly rowCount: number | undefined;
	/** Why the target does not have the dump. */
	readonly failure?: unknown;
	/** The temporary file, when it is still there, and what to know of it. */
	readonly left?: { readonly path: string; readonly note: string };
}

/**
 * Export rows to a temporary file beside the target, then copy this file into the
 * target. The target stays as it was until this copy, which `assertOpen` allows.
 */
export async function writeDump(
	path: string,
	file: string,
	exportRows: (write: (bytes: Uint8Array) => Promise<void>) => Promise<number>,
	assertOpen: () => void,
): Promise<DumpEnd> {
	const target = await openTarget(path, file);
	try {
		assertOpen();
		const temporaryPath = join(dirname(path), `.dbsp-${randomUUID()}.tmp`);
		// This handle stays open until the end: the name could come to mean
		// another file.
		const temporary = await open(temporaryPath, 'wx+', 0o600).catch((error) => {
			throw new FileFailure(
				`the folder of '${file}' takes no new file (${fileError(error)})`,
				{ cause: error },
			);
		});
		let rowCount: number | undefined;
		let complete = false;
		let failure: unknown;
		try {
			// The umask can take away the right to read it.
			await named(file, temporary.chmod(0o600));
			rowCount = await exportRows((bytes) =>
				named(file, temporary.writeFile(bytes)),
			);
			assertOpen();
			complete = true;
			await copyDump(temporary, path, file, target);
		} catch (error) {
			failure = error;
		}
		await closeQuietly(temporary);
		if (complete && failure !== undefined)
			return {
				rowCount,
				failure,
				left: {
					path: temporaryPath,
					note: `The whole dump is in ${temporaryPath}`,
				},
			};
		try {
			await rm(temporaryPath, { force: true });
			return { rowCount, failure };
		} catch (error) {
			return {
				rowCount,
				failure,
				left: {
					path: temporaryPath,
					note: `The temporary file ${temporaryPath} could not be removed (${fileError(error)})`,
				},
			};
		}
	} finally {
		if (target) await closeQuietly(target);
	}
}
