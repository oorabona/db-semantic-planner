import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { TransactionOptions } from '@dbsp/types';

class Queue {
	private tail = Promise.resolve();
	pending = 0;

	add<T>(work: () => T | Promise<T>): Promise<T> {
		this.pending += 1;
		const result = this.tail.then(work);
		const finish = () => {
			this.pending -= 1;
		};
		this.tail = result.then(finish, finish);
		return result;
	}

	drain(): Promise<void> {
		return this.tail;
	}
}

interface TransactionRoot {
	failure?: Error;
	nextSavepoint: number;
}

export class SqliteScope {
	readonly queue = new Queue();
	open = true;

	constructor(readonly root: TransactionRoot) {}
}

const connections = new WeakMap<DatabaseSync, SqliteConnection>();
const activeScopes = new AsyncLocalStorage<
	ReadonlyMap<SqliteConnection, SqliteScope>
>();

function transactionSettings(
	options: TransactionOptions | undefined,
	nested: boolean,
) {
	const readOnly = options?.readOnly === true;
	for (const [name, value] of Object.entries(options ?? {})) {
		if (value === undefined || name === 'isolationLevel') continue;
		if (!nested && name === 'readOnly' && typeof value === 'boolean') continue;
		if (!nested && !readOnly && name === 'lockTimeoutMs') continue;
		throw new Error(
			`SQLite cannot use transaction option "${name}" in this transaction.`,
		);
	}
	const lockTimeoutMs =
		options?.lockTimeoutMs === undefined ? 0 : options.lockTimeoutMs;
	if (
		!Number.isInteger(lockTimeoutMs) ||
		lockTimeoutMs < 0 ||
		lockTimeoutMs > 2147483647
	) {
		throw new RangeError(
			'SQLite lockTimeoutMs must be a nonnegative 32-bit integer.',
		);
	}
	return { readOnly, lockTimeoutMs };
}

function sqliteBusy(error: unknown): boolean {
	return (
		error instanceof Error &&
		'errcode' in error &&
		typeof error.errcode === 'number' &&
		(error.errcode & 255) === 5
	);
}

export function borrowSqliteConnection(
	database: DatabaseSync,
): SqliteConnection {
	let connection = connections.get(database);
	connection?.assertUsable();
	if (database.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) {
		throw new Error(
			'Run PRAGMA foreign_keys = ON before lending this SQLite connection.',
		);
	}
	if (!connection) {
		connection = new SqliteConnection(database);
		connections.set(database, connection);
	}
	return connection;
}

export class SqliteConnection {
	private readonly queue = new Queue();
	private unusable?: Error;

	constructor(readonly database: DatabaseSync) {}

	assertUsable(): void {
		if (this.unusable) throw this.unusable;
	}

	private admission(scope: SqliteScope | undefined): Queue {
		this.assertUsable();
		const context = activeScopes.getStore();
		const current = context?.get(this);
		if (scope) {
			if (!scope.open) throw new Error('This SQLite transaction has ended.');
			if (current !== scope)
				throw new Error('Use the current SQLite transaction callback’s tx.');
			return scope.queue;
		}
		if (current?.open)
			throw new Error(
				'Use the SQLite transaction callback’s tx for this connection.',
			);
		if (
			this.queue.pending &&
			context &&
			[...context.values()].some((item) => item.open)
		) {
			throw new Error(
				'Finish the current SQLite transaction before waiting for another connection.',
			);
		}
		return this.queue;
	}

	private checkRootConnection(): void {
		this.assertUsable();
		if (this.database.isTransaction) {
			throw new Error(
				'End the caller’s SQLite transaction before using this adapter.',
			);
		}
		if (this.database.prepare('PRAGMA encoding').get()?.encoding !== 'UTF-8') {
			throw new Error('Use a UTF-8 SQLite database with this adapter.');
		}
	}

	private checkTransaction(root: TransactionRoot): void {
		if (root.failure) throw root.failure;
		if (!this.database.isTransaction) {
			root.failure = new Error(
				'SQLite ended this transaction before it could finish.',
			);
			throw root.failure;
		}
	}

	async execute<T>(
		scope: SqliteScope | undefined,
		statement: () => T,
	): Promise<T> {
		return this.admission(scope).add(() => {
			if (scope) this.checkTransaction(scope.root);
			else this.checkRootConnection();
			return statement();
		});
	}

	async transaction<T>(
		parent: SqliteScope | undefined,
		options: TransactionOptions | undefined,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		const settings = transactionSettings(options, parent !== undefined);
		return this.admission(parent).add(() =>
			parent
				? this.savepoint(parent.root, callback)
				: this.rootTransaction(settings, callback),
		);
	}

	private async runScope<T>(
		root: TransactionRoot,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		const scope = new SqliteScope(root);
		const context = new Map(activeScopes.getStore());
		context.set(this, scope);
		try {
			const value = await activeScopes.run(context, () => callback(scope));
			if (scope.queue.pending)
				throw new Error(
					'Await SQLite transaction work before returning from its callback.',
				);
			return value;
		} finally {
			scope.open = false;
			await scope.queue.drain();
		}
	}

	private markUnusable(errors: unknown[]): AggregateError {
		const failure = new AggregateError(
			errors,
			'SQLite transaction cleanup failed. Close this connection and create a new DatabaseSync and adapter.',
		);
		this.unusable = failure;
		return failure;
	}

	private async beginWriter(timeout: number): Promise<void> {
		const previous = this.database
			.prepare('PRAGMA busy_timeout')
			.get()?.timeout;
		let failure: { error: unknown } | undefined;
		try {
			this.database.exec('PRAGMA busy_timeout = 0');
			await this.waitForWriter(timeout);
		} catch (error) {
			failure = { error };
		}
		try {
			this.database.exec(`PRAGMA busy_timeout = ${previous}`);
		} catch (error) {
			throw this.markUnusable(failure ? [failure.error, error] : [error]);
		}
		if (failure) throw failure.error;
	}

	private async waitForWriter(timeout: number): Promise<void> {
		const deadline = performance.now() + timeout;
		let lastBusy: unknown;
		do {
			try {
				this.database.exec('BEGIN IMMEDIATE');
				return;
			} catch (error) {
				if (!sqliteBusy(error)) throw error;
				lastBusy = error;
			}
			const remaining = deadline - performance.now();
			if (remaining > 0) await delay(Math.min(remaining, 10));
		} while (performance.now() < deadline);
		throw new Error(
			`Could not acquire the SQLite writer within lockTimeoutMs (${timeout}). Another connection holds it.`,
			{ cause: lastBusy },
		);
	}

	private async rootTransaction<T>(
		settings: { readOnly: boolean; lockTimeoutMs: number },
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		this.checkRootConnection();
		const cleanupFailures: unknown[] = [];
		let outcome: { result: T } | { error: unknown };
		let queryOnly: number | undefined;
		try {
			if (settings.readOnly) {
				queryOnly =
					this.database.prepare('PRAGMA query_only').get()?.query_only === 1
						? 1
						: 0;
				this.database.exec('PRAGMA query_only = ON');
				this.database.exec('BEGIN');
			} else {
				await this.beginWriter(settings.lockTimeoutMs);
			}
			const root: TransactionRoot = { nextSavepoint: 0 };
			const result = await this.runScope(root, callback);
			this.checkTransaction(root);
			this.database.exec('COMMIT');
			outcome = { result };
		} catch (error) {
			outcome = { error };
			try {
				if (this.database.isTransaction) this.database.exec('ROLLBACK');
			} catch (cleanupError) {
				cleanupFailures.push(cleanupError);
			}
		}
		try {
			if (queryOnly !== undefined)
				this.database.exec(`PRAGMA query_only = ${queryOnly}`);
		} catch (error) {
			cleanupFailures.push(error);
		}
		if (cleanupFailures.length > 0) {
			throw this.markUnusable(
				'error' in outcome
					? [outcome.error, ...cleanupFailures]
					: cleanupFailures,
			);
		}
		if ('error' in outcome) throw outcome.error;
		return outcome.result;
	}

	private async savepoint<T>(
		root: TransactionRoot,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		this.checkTransaction(root);
		const name = `dbsp_${++root.nextSavepoint}`;
		this.database.exec(`SAVEPOINT ${name}`);
		try {
			const result = await this.runScope(root, callback);
			this.checkTransaction(root);
			this.database.exec(`RELEASE ${name}`);
			return result;
		} catch (error) {
			if (this.database.isTransaction) {
				try {
					this.database.exec(`ROLLBACK TO ${name}`);
					this.database.exec(`RELEASE ${name}`);
				} catch (cleanupError) {
					root.failure = new AggregateError(
						[error, cleanupError],
						'SQLite savepoint cleanup failed.',
					);
					throw root.failure;
				}
			}
			throw error;
		}
	}
}
