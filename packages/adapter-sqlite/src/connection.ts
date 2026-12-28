import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { TransactionOptions } from '@dbsp/types';
import { registerSqliteReadFunctions } from './dialect.js';
import { prepareSqliteMetadata } from './metadata-statement.js';
import { quoteIdentifier } from './schema/sql.js';
import {
	executeSqliteStatement,
	type SqliteStatement,
	type SqliteStatementResult,
} from './statement.js';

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
	readonly readOnly: boolean;
	failure?: Error;
	nextSavepoint: number;
}

export class SqliteScope {
	readonly queue = new Queue();
	open = true;

	constructor(readonly root: TransactionRoot) {}
}

const connections = new WeakMap<DatabaseSync, SqliteConnection>();
const readOnlyLockMessage =
	'This SQLite connection is read-only. Use a writable SQLite connection for forUpdate().';
const transactionEnded =
	'SQLite ended this transaction before it could finish.';
const rawTransactionEnded =
	'Transaction control through raw SQL inside a scope dbsp is managing is unsupported. ' +
	'The raw statement ended this SQLite transaction, and the data is already whatever your statement made it. ' +
	'Use transaction() to manage the ORM transaction and its savepoints.';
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

function hasSqliteCode(error: unknown, code: number): boolean {
	return (
		error instanceof Error &&
		'errcode' in error &&
		typeof error.errcode === 'number' &&
		(error.errcode & 255) === code
	);
}

type RebuildPragma =
	| 'foreign_keys'
	| 'legacy_alter_table'
	| 'recursive_triggers';

function readFlag(
	database: DatabaseSync,
	pragma: RebuildPragma | 'query_only',
): 0 | 1 {
	const value = prepareSqliteMetadata(database, `PRAGMA ${pragma}`).get()?.[
		pragma
	];
	if (value === 0 || value === 1) return value;
	throw new Error(`SQLite did not return PRAGMA ${pragma}.`);
}

function setFlag(database: DatabaseSync, pragma: RebuildPragma, value: 0 | 1) {
	if (readFlag(database, pragma) === value) return;
	database.exec(`PRAGMA ${pragma} = ${value}`);
	if (readFlag(database, pragma) !== value)
		throw new Error(`SQLite did not set PRAGMA ${pragma} to ${value}.`);
}

export function borrowSqliteConnection(
	database: DatabaseSync,
): SqliteConnection {
	const cached = connections.get(database);
	if (cached) {
		cached.assertLendable();
		return cached;
	}
	if (Array.isArray(database.prepare('PRAGMA encoding').get())) {
		throw new Error(
			'Use returnArrays: false before lending this SQLite connection.',
		);
	}
	const connection = new SqliteConnection(database);
	connection.assertLendable();
	registerSqliteReadFunctions(database);
	connections.set(database, connection);
	return connection;
}

export class SqliteConnection {
	private readonly queue = new Queue();
	private readonly checkedLockTables = new Set<string>();
	private checkedLockSchemaVersion: number | undefined;
	private lockReadOnly = false;
	private unusable?: Error;
	private rebuilding = false;

	constructor(readonly database: DatabaseSync) {}

	assertUsable(): void {
		if (this.unusable) throw this.unusable;
	}

	assertLendable(): void {
		this.assertUsable();
		if (!this.rebuilding && readFlag(this.database, 'foreign_keys') !== 1)
			throw new Error(
				'Run PRAGMA foreign_keys = ON before lending this SQLite connection.',
			);
	}

	private admission(scope: SqliteScope | undefined): Queue {
		this.assertUsable();
		const context = activeScopes.getStore();
		const current = context?.get(this);
		if (scope) {
			if (!scope.open)
				throw (
					scope.root.failure ?? new Error('This SQLite transaction has ended.')
				);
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
			root.failure = new Error(transactionEnded);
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

	runStatement<T>(
		scope: SqliteScope | undefined,
		request: SqliteStatement,
		options?: { readonly atomicWrite?: true; readonly lockTable?: string },
	): Promise<SqliteStatementResult<T>> {
		const work = (activeScope: SqliteScope | undefined) => {
			const outcome = executeSqliteStatement<T>(this.database, request);
			if (activeScope && !outcome.inTransaction) {
				activeScope.root.failure = new Error(
					request.kind === 'raw' ? rawTransactionEnded : transactionEnded,
					'error' in outcome ? { cause: outcome.error } : undefined,
				);
				if (request.kind === 'raw' || !('error' in outcome))
					throw activeScope.root.failure;
			}
			if ('error' in outcome) throw outcome.error;
			return outcome.result;
		};
		if (options?.atomicWrite)
			return this.transaction(scope, undefined, async (child) => work(child));
		if (options?.lockTable !== undefined)
			return this.executeWithWriter(scope, options.lockTable, () =>
				work(scope),
			);
		return this.execute(scope, () => work(scope));
	}

	async executeWithWriter<T>(
		scope: SqliteScope | undefined,
		table: string,
		statement: () => T,
	): Promise<T> {
		const lockedStatement = () => {
			this.checkLockTable(table);
			return statement();
		};
		if (scope) {
			return this.execute(scope, () => {
				if (scope.root.readOnly)
					throw new Error('Use a writable SQLite transaction for forUpdate().');
				return lockedStatement();
			});
		}
		return this.admission(undefined).add(() =>
			this.rootTransaction(
				{ readOnly: false, lockTimeoutMs: 0 },
				async () => lockedStatement(),
				true,
			),
		);
	}

	private checkLockTable(table: string): void {
		if (this.lockReadOnly) throw new Error(readOnlyLockMessage);
		const { schema_version: version } =
			prepareSqliteMetadata(
				this.database,
				'PRAGMA main.schema_version',
			).get() ?? {};
		if (typeof version !== 'number')
			throw new Error('SQLite did not return the main schema version.');
		if (version !== this.checkedLockSchemaVersion) {
			this.checkedLockTables.clear();
			this.checkedLockSchemaVersion = version;
		}
		if (this.checkedLockTables.has(table)) {
			if (readFlag(this.database, 'query_only') === 1)
				throw new Error(readOnlyLockMessage);
			return;
		}
		try {
			// A read-only WAL handle can accept BEGIN IMMEDIATE without a writer.
			this.database
				.prepare(`DELETE FROM "main".${quoteIdentifier(table)} WHERE 0`)
				.run();
		} catch (error) {
			if (hasSqliteCode(error, 8)) {
				try {
					this.lockReadOnly = readFlag(this.database, 'query_only') === 0;
				} catch {
					// An unreadable flag cannot establish that the refusal is permanent.
				}
				throw new Error(readOnlyLockMessage, { cause: error });
			}
			throw new Error(
				`SQLite cannot lock table ${JSON.stringify(table)} with forUpdate().`,
				{ cause: error },
			);
		}
		this.checkedLockTables.add(table);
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

	async migrationWriter<T>(
		lockTimeoutMs: number,
		callback: (
			scope: SqliteScope,
			rebuild: boolean,
		) => Promise<{ result: T } | { switchMode: true }>,
	): Promise<T> {
		return this.admission(undefined).add(async () => {
			const deadline = performance.now() + lockTimeoutMs;
			const switchMode = Symbol();
			let rebuild = false;
			for (let attempt = 0; ; attempt++) {
				const wait =
					attempt === 0
						? lockTimeoutMs
						: Math.max(0, Math.floor(deadline - performance.now()));
				const run = async (scope: SqliteScope) => {
					const outcome = await callback(scope, rebuild);
					if ('switchMode' in outcome) throw switchMode;
					return outcome.result;
				};
				try {
					return await (rebuild
						? this.rebuildWriter(wait, run)
						: this.rootTransaction(
								{ readOnly: false, lockTimeoutMs: wait },
								run,
							));
				} catch (error) {
					if (error !== switchMode) throw error;
				}
				if (attempt >= 2 && performance.now() >= deadline)
					throw new Error(
						`SQLite migration could not select a stable writer mode within lockTimeoutMs (${lockTimeoutMs}).`,
					);
				rebuild = !rebuild;
			}
		});
	}

	private async rebuildWriter<T>(
		lockTimeoutMs: number,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		this.checkRootConnection();
		this.assertLendable();
		const previous = {
			foreign_keys: readFlag(this.database, 'foreign_keys'),
			legacy_alter_table: readFlag(this.database, 'legacy_alter_table'),
			recursive_triggers: readFlag(this.database, 'recursive_triggers'),
		} as const;
		this.rebuilding = true;
		let outcome: { result: T } | { error: unknown };
		try {
			setFlag(this.database, 'foreign_keys', 0);
			setFlag(this.database, 'legacy_alter_table', 1);
			outcome = {
				result: await this.rootTransaction(
					{ readOnly: false, lockTimeoutMs },
					callback,
				),
			};
		} catch (error) {
			outcome = { error };
		}
		const failures: unknown[] = [];
		for (const pragma of Object.keys(previous) as (keyof typeof previous)[]) {
			try {
				setFlag(this.database, pragma, previous[pragma]);
			} catch (error) {
				failures.push(error);
			}
		}
		this.rebuilding = false;
		if (failures.length > 0) {
			if ('error' in outcome)
				throw this.markUnusable([outcome.error, ...failures]);
			const failure = new AggregateError(
				failures,
				'SQLite migration committed and connection settings could not be restored. Close this connection and create a new DatabaseSync and adapter.',
			);
			this.unusable = failure;
			throw failure;
		}
		if ('error' in outcome) throw outcome.error;
		return outcome.result;
	}

	private async runScope<T>(
		root: TransactionRoot,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		const scope = new SqliteScope(root);
		const context = new Map(activeScopes.getStore());
		context.set(this, scope);
		let value: T;
		let pending: boolean;
		try {
			value = await activeScopes.run(context, () => callback(scope));
			pending = scope.queue.pending > 0;
		} finally {
			scope.open = false;
			await scope.queue.drain();
		}
		if (pending) {
			if (root.failure) throw root.failure;
			throw new Error(
				'Await SQLite transaction work before returning from its callback.',
			);
		}
		return value;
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
		const previous = prepareSqliteMetadata(
			this.database,
			'PRAGMA busy_timeout',
		).get()?.timeout;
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
				if (!hasSqliteCode(error, 5)) throw error;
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
		requiresWritableHandle = false,
	): Promise<T> {
		this.checkRootConnection();
		if (requiresWritableHandle && readFlag(this.database, 'query_only') === 1)
			throw new Error('Use a writable SQLite connection for forUpdate().');
		const cleanupFailures: unknown[] = [];
		let outcome: { result: T } | { error: unknown };
		let queryOnly: number | undefined;
		try {
			if (settings.readOnly) {
				queryOnly = readFlag(this.database, 'query_only');
				this.database.exec('PRAGMA query_only = ON');
				this.database.exec('BEGIN');
			} else {
				await this.beginWriter(settings.lockTimeoutMs);
			}
			const root: TransactionRoot = {
				readOnly: settings.readOnly,
				nextSavepoint: 0,
			};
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
