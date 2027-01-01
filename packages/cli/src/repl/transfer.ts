/**
 * The files of `.dump` and `.load`, and the failures of these commands. This
 * module knows nothing of the database.
 */

import { randomUUID } from 'node:crypto';
import { constants, type FileHandle, lstat, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getSystemErrorMap } from 'node:util';

const CHUNK_SIZE = 64 * 1024;

/** A file stopped the transfer. The message names it as the user does. */
export class FileFailure extends Error {}

/** Why a transfer ended on its connection. The message is the first reason. */
export class TransferFailure extends Error {
	/** PostgreSQL refused the transfer, or its connection failed. */
	readonly byDatabase: boolean;
	/** Outside a transaction, the connection was lost before an answer. */
	readonly unanswered: boolean;
	/** The client can go back to the pool with the settings of the session. */
	readonly clientUsable: boolean;

	constructor(
		message: string,
		cause: unknown,
		{ byDatabase = false, unanswered = false, clientUsable = false },
	) {
		super(message, { cause });
		this.byDatabase = byDatabase;
		this.unanswered = unanswered;
		this.clientUsable = clientUsable;
	}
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
function failureOf(file: string, error: unknown): FileFailure {
	return new FileFailure(`${fileError(error)}, '${file}'`, { cause: error });
}

async function named<T>(file: string, operation: Promise<T>): Promise<T> {
	try {
		return await operation;
	} catch (error) {
		throw failureOf(file, error);
	}
}

export async function openSource(
	path: string,
	file: string,
): Promise<FileHandle> {
	const source = await named(file, open(path));
	if (!(await source.stat()).isDirectory()) return source;
	await source.close();
	throw new FileFailure(`'${file}' is a folder`);
}

/** Read a file to its end. Each chunk is valid until the next one. */
export async function* readBytes(
	source: FileHandle,
	file: string,
): AsyncGenerator<Uint8Array, void, undefined> {
	const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
	for (;;) {
		const { bytesRead } = await named(
			file,
			source.read(buffer, 0, CHUNK_SIZE, null),
		);
		if (bytesRead === 0) return;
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
	if ((await target.stat()).isFile()) return target;
	await target.close();
	throw new FileFailure(`'${file}' is not a file`);
}

/** Write the whole dump into its target, which then holds nothing else. */
async function copyDump(
	from: string,
	path: string,
	file: string,
	existing: FileHandle | undefined,
): Promise<void> {
	const dump = await open(from);
	try {
		const target = existing ?? (await named(file, open(path, 'wx')));
		try {
			for await (const chunk of readBytes(dump, from))
				await named(file, target.writeFile(chunk));
			await named(file, target.truncate((await dump.stat()).size));
			await named(file, target.close());
		} finally {
			await target.close().catch(() => undefined);
		}
	} finally {
		await dump.close();
	}
}

/** How a dump ended, once its files were open. */
export interface DumpEnd {
	/** The number of rows, once PostgreSQL has confirmed the export. */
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
		const temporaryPath = join(dirname(path), `.dbsp-${randomUUID()}.tmp`);
		const temporary = await open(temporaryPath, 'wx', 0o600).catch((error) => {
			throw new FileFailure(
				`the folder of '${file}' takes no new file (${fileError(error)})`,
				{ cause: error },
			);
		});
		let rowCount: number | undefined;
		let complete = false;
		let failure: unknown;
		try {
			rowCount = await exportRows((bytes) =>
				named(file, temporary.writeFile(bytes)),
			);
			await named(file, temporary.close());
			assertOpen();
			complete = true;
			await copyDump(temporaryPath, path, file, target);
		} catch (error) {
			failure = error;
			await temporary.close().catch(() => undefined);
			if (complete)
				return {
					rowCount,
					failure,
					left: {
						path: temporaryPath,
						note: `The whole dump is in ${temporaryPath}`,
					},
				};
		}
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
		await target?.close().catch(() => undefined);
	}
}
