import { realpathSync } from 'node:fs';
import { isAbsolute, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
	SqliteCommand,
	SqliteCommandResult,
	SqlitePort,
	SqliteReply,
	SqliteRequest,
} from './driver.js';
import { readDriverError } from './driver-errors.js';
import { isWellFormedText } from './values/json.js';

interface PendingCall {
	readonly command: SqliteCommand;
	readonly outcome: 'commit' | 'statement' | undefined;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
}

const workerUrl = new URL('./worker-entry.js', import.meta.url);

function ownedDatabasePath(path: string): string {
	if (path.startsWith('file:'))
		throw new TypeError(
			'Use a filesystem path or pass an open SQLite connection for a file: URI.',
		);
	if (path === '' || path === ':memory:') return path;
	const implicitDrive =
		process.platform === 'win32' && /^[\\/](?![\\/])/.test(path);
	if (isAbsolute(path) && !implicitDrive) return path;
	if (process.platform === 'win32') return resolve(path);
	const directory = process.cwd();
	// Let SQLite and the filesystem resolve symlinks before parent segments.
	return (directory.endsWith('/') ? directory : `${directory}/`) + path;
}

export function ownedExtensionPaths(
	paths: readonly string[],
	platform = process.platform,
): readonly string[] {
	if (!Array.isArray(paths))
		throw new TypeError('SQLite extensions must be a list of library paths.');
	return Array.from({ length: paths.length }, (_, index) => {
		const path: unknown = paths[index];
		if (
			typeof path !== 'string' ||
			!isWellFormedText(path) ||
			!(platform === 'win32'
				? isWindowsLibraryPath(path)
				: posix.isAbsolute(path) && isLibraryFilename(path.split('/').at(-1)))
		)
			throw new TypeError('Use absolute local paths for SQLite extensions.');
		return path;
	});
}

function isLibraryFilename(component: string | undefined): boolean {
	return Boolean(component) && component !== '.' && component !== '..';
}

function isWindowsLibraryPath(path: string): boolean {
	const components = path.slice(3);
	const parts = components.split(/[\\/]/);
	const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
	return (
		/^[a-z]:[\\/]/i.test(path) &&
		isLibraryFilename(parts.at(-1)) &&
		!/[<>:"|?*]/.test(components) &&
		![...components].some((character) => character.charCodeAt(0) < 32) &&
		!parts.some((part) => device.test(part))
	);
}

function pendingOutcome(
	command: SqliteCommand,
	args: SqliteRequest['args'],
): PendingCall['outcome'] {
	if (command === 'commit') return 'commit';
	if (command !== 'statement') return;
	const [inTransaction, statement] = args as SqliteRequest<'statement'>['args'];
	if (statement.kind === 'raw') return 'statement';
	if (
		!inTransaction &&
		((statement.kind === 'compiled' && !statement.rows) ||
			statement.kind === 'mixed-insert' ||
			statement.kind === 'ddl')
	)
		return 'commit';
}

function asError(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error(String(reason));
}

export class SqliteWorkerPort implements SqlitePort {
	private readonly pending = new Map<number, PendingCall>();
	private readonly operations = new Set<(error: Error) => void>();
	private readonly worker: Worker | undefined;
	private readonly ended: Promise<void>;
	private nextId = 0;
	private closeAcknowledged = false;
	private closing = false;
	failure: Error | undefined;

	constructor(
		path: string,
		extensions: readonly string[] = [],
		existingOnly = false,
	) {
		const database = ownedDatabasePath(path);
		const filename = existingOnly
			? `${pathToFileURL(realpathSync.native(database)).href}?mode=rw`
			: database;
		const libraries = ownedExtensionPaths(extensions);
		let worker: Worker;
		try {
			// A file worker cannot inherit flags such as --input-type=module.
			worker = new Worker(workerUrl, {
				execArgv: [],
				workerData: { path: filename, libraries },
			});
		} catch (error) {
			this.ended = Promise.resolve();
			this.fail(asError(error));
			return;
		}
		this.worker = worker;
		worker.on('message', (message: SqliteReply) => this.receive(message));
		worker.on('error', (reason: unknown) => {
			const error = asError(reason);
			const entryMissing =
				'code' in error &&
				error.code === 'MODULE_NOT_FOUND' &&
				error.message.includes(fileURLToPath(workerUrl));
			this.fail(
				entryMissing
					? new Error(
							'SQLite worker file is missing. To bundle your app, keep @dbsp/adapter-sqlite external in your bundler.',
							{ cause: error },
						)
					: error,
				entryMissing,
			);
		});
		worker.on('messageerror', (error) => {
			this.fail(error);
			void worker.terminate().catch(() => undefined);
		});
		this.ended = new Promise((done) => {
			worker.once('exit', (code) => {
				if (!this.closeAcknowledged || code !== 0)
					this.fail(new Error(`Worker exited with code ${code}.`));
				done();
			});
		});
		worker.unref();
	}

	call<K extends SqliteCommand>(
		command: K,
		...args: SqliteRequest<K>['args']
	): Promise<SqliteCommandResult<K>> {
		if (this.failure) return Promise.reject(this.failure);
		const worker = this.worker;
		if (!worker)
			return Promise.reject(new Error('The SQLite worker did not start.'));
		const id = this.nextId++;
		return new Promise((resolveCall, reject) => {
			this.pending.set(id, {
				command,
				outcome: pendingOutcome(command, args),
				resolve: (value) => resolveCall(value as SqliteCommandResult<K>),
				reject,
			});
			this.refreshReference();
			try {
				worker.postMessage({
					id,
					command,
					args,
				} satisfies SqliteRequest<K>);
			} catch (error) {
				this.pending.delete(id);
				this.refreshReference();
				reject(error);
			}
		});
	}

	hold<T>(work: Promise<T>): Promise<T> {
		return new Promise((resolveWork, reject) => {
			if (this.failure) reject(this.failure);
			else {
				this.operations.add(reject);
				this.refreshReference();
			}
			const finish = () => {
				this.operations.delete(reject);
				this.refreshReference();
			};
			void work.then(
				(value) => {
					finish();
					resolveWork(value);
				},
				(error: unknown) => {
					finish();
					reject(error);
				},
			);
		});
	}

	async close(after: Promise<void>): Promise<void> {
		this.closing = true;
		this.refreshReference();
		try {
			await after;
			if (!this.failure) {
				try {
					await this.call('close');
				} catch (error) {
					this.fail(asError(error));
					if (!this.closeAcknowledged) await this.worker?.terminate();
				}
			}
			await this.ended;
			if (this.failure) throw this.failure;
		} finally {
			this.closing = false;
			this.refreshReference();
		}
	}

	private refreshReference(): void {
		if (this.closing || this.pending.size || this.operations.size)
			this.worker?.ref();
		else this.worker?.unref();
	}

	private receive(message: SqliteReply): void {
		if (message.kind === 'startup-error') {
			this.fail(readDriverError(message.error), true);
			return;
		}
		const request = this.pending.get(message.id);
		if (!request) return;
		this.pending.delete(message.id);
		this.refreshReference();
		if (request.command === 'close') this.closeAcknowledged = true;
		if (message.kind === 'result') {
			request.resolve(message.value);
		} else {
			request.reject(readDriverError(message.error));
		}
	}

	private fail(cause: Error, startupRefused = false): void {
		if (this.failure) return;
		let guidance = '';
		let outcomeUnknown = false;
		if (!startupRefused) {
			const issued = [...this.pending.values()];
			if (issued.some(({ outcome }) => outcome === 'commit')) {
				guidance = ' The commit outcome is unknown.';
				outcomeUnknown = true;
			} else if (issued.some(({ outcome }) => outcome === 'statement'))
				guidance =
					' The outcome of the raw statement is unknown. Its effects may have persisted.';
		}
		this.failure = Object.assign(
			new Error(`SQLite worker failed: ${cause.message}${guidance}`, { cause }),
			outcomeUnknown && { outcomeUnknown },
		);
		for (const { reject } of this.pending.values()) reject(this.failure);
		for (const reject of this.operations) reject(this.failure);
		this.pending.clear();
		this.operations.clear();
		this.refreshReference();
	}
}
