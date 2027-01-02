import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { InvalidOperationError } from '@dbsp/core';
import type { TransactionBeginOptions, TransactionOptions } from '@dbsp/types';
import { registerSqliteReadFunctions } from './dialect.js';
import { directSqlitePort, type SqlitePort } from './driver.js';
import {
	readDriverError,
	SqliteConnectionCleanupError,
	sourceReason,
	withPlace,
} from './driver-errors.js';
import { endedTransactionMessage, SqliteNative } from './native.js';
import type { SqliteStreamRequest } from './native-stream.js';
import {
	decodeSqliteRows,
	type SqliteReadProjection,
	sqliteResultColumnNames,
} from './read.js';
import { SqliteMigrateRefusalError } from './schema/migration-types.js';
import {
	forgetSqliteWriteSavepoints,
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

/** An operation that holds the connection outside a transaction. */
interface RootOperation {
	/** Whether its `COMMIT`, or one inside it, was sent and has no answer yet. */
	committing: boolean;
	/** The pinned callback that it runs in. */
	readonly outer: RootOperation | undefined;
}

/** A `transaction()` or a `withPinnedConnection()` that a callback started. */
interface SqliteChild {
	awaited: boolean;
	ended: boolean;
	/** Whether it can have committed work by itself. */
	committed: boolean;
	/** Why it failed. */
	failure?: { readonly error: unknown };
	/** Resolves once it has ended, with its failure recorded. */
	settled?: Promise<unknown>;
}

/** The errors that say that a callback has ended. They are not the failure of its work. */
const endedScopes = new WeakSet<object>();

/** Tells when somebody waits for it: `await` and `Promise.all()` call `then()`. */
class ChildPromise<T> extends Promise<T> {
	static override get [Symbol.species](): PromiseConstructor {
		return Promise;
	}

	private readonly onAwait: () => void;

	constructor(work: Promise<T>, onAwait: () => void) {
		super((resolve) => resolve(work));
		this.onAwait = onAwait;
	}

	// biome-ignore lint/suspicious/noThenProperty: a promise that reports its use.
	override then<Value = T, Reason = never>(
		onfulfilled?: ((value: T) => Value | PromiseLike<Value>) | null,
		onrejected?: ((reason: unknown) => Reason | PromiseLike<Reason>) | null,
	): Promise<Value | Reason> {
		this.onAwait();
		return super.then(onfulfilled, onrejected);
	}
}

interface TransactionRoot {
	readonly readOnly: boolean;
	failure?: Error;
	nextSavepoint: number;
}

export interface SqliteStreamLifetime {
	readonly stopped: boolean;
	readonly finished: Promise<void>;
	admit(): void;
	ready(): void;
	stop(reason: Error): void;
}

/** An `importCsv()`, which the connection runs in a transaction or a savepoint. */
export interface SqliteImport<Prepared> {
	readonly table: string;
	/** Throw when the import was stopped. */
	check(): void;
	stop(reason: Error): void;
	/** Read the source up to its rows, before the writer is taken. */
	prepare(): Promise<Prepared>;
	/** Insert the rows, and return their number. */
	insert(prepared: Prepared): Promise<number>;
}

/** A callback that has the connection for itself, in a transaction when it has a root. */
export class SqliteScope {
	readonly queue = new Queue();
	open = true;
	/** What it started and did not await to its end. */
	readonly children = new Set<SqliteChild>();
	/** The operation of a pinned callback, for the commits inside it. */
	operation?: RootOperation;

	constructor(
		readonly root: TransactionRoot | undefined,
		readonly parent?: SqliteScope,
		readonly kind: 'transaction' | 'pinned connection' = 'transaction',
	) {}

	get ended(): Error {
		const error = new Error(`This SQLite ${this.kind} has ended.`);
		endedScopes.add(error);
		return error;
	}

	/** Whether this scope runs inside `outer`, or inside the connection itself. */
	isInside(outer: SqliteScope | undefined): boolean {
		let scope = this.parent;
		while (scope && scope !== outer) scope = scope.parent;
		return scope === outer;
	}

	hasOpenScope(): boolean {
		for (
			let scope: SqliteScope | undefined = this;
			scope;
			scope = scope.parent
		) {
			if (scope.open) return true;
		}
		return false;
	}
}

export class SqliteMigrationCommitted extends AggregateError {}

const connections = new WeakMap<
	DatabaseSync,
	{ readonly connection: SqliteConnection; readonly encoding: StatementSync }
>();
const rawTransactionEnded =
	'Transaction control through raw SQL inside a scope dbsp is managing is unsupported. ' +
	'The raw statement ended this SQLite transaction, and the data is already whatever your statement made it. ' +
	'Use transaction() to manage the ORM transaction and its savepoints.';
const rawRootTransaction =
	'SQLite rolled back the transaction opened by raw SQL. Use transaction() to manage SQLite transactions.';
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

const closingMessage = 'This SQLite adapter is closing or closed.';
const openStreamMessage =
	'Finish or close the active SQLite stream before using this connection.';
const openTransferMessage =
	'An exportCsv() or importCsv() is open on this SQLite connection. Wait for its end, or leave the export, before another operation.';

export function borrowSqliteConnection(
	database: DatabaseSync,
): SqliteConnection {
	const cached = connections.get(database);
	if (cached) {
		try {
			// The native handle finalizes its statements when the caller closes it.
			void cached.encoding.sourceSQL;
			cached.connection.assertLendable();
			return cached.connection;
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!('code' in error) ||
				error.code !== 'ERR_INVALID_STATE' ||
				error.message !== 'statement has been finalized'
			)
				throw error;
			cached.connection.retireBorrow();
			connections.delete(database);
			forgetSqliteWriteSavepoints(database);
		}
	}
	const encoding = database.prepare('PRAGMA encoding');
	if (Array.isArray(encoding.get())) {
		throw new Error(
			'Use returnArrays: false before lending this SQLite connection.',
		);
	}
	const native = new SqliteNative(database, false);
	const connection = new SqliteConnection(directSqlitePort(native), native);
	connection.assertLendable();
	registerSqliteReadFunctions(database);
	connections.set(database, { connection, encoding });
	return connection;
}

export class SqliteConnection {
	private readonly queue = new Queue();
	private readonly streams = new Map<
		Pick<SqliteStreamLifetime, 'stop'>,
		SqliteScope | undefined
	>();
	/** The scopes of the transfers that are open, those that wait included. */
	private readonly transfers = new Set<SqliteScope | undefined>();
	private active: 'stream' | 'transfer' | undefined;
	private operation: RootOperation | undefined;
	private unusable?: Error;
	private rebuilding = false;
	private closing?: Promise<void>;

	constructor(
		readonly port: SqlitePort,
		private readonly borrowed?: SqliteNative,
	) {}

	assertUsable(): void {
		if (this.port.failure) throw this.port.failure;
		if (this.unusable) throw this.unusable;
	}

	assertLendable(): void {
		this.assertUsable();
		if (
			this.borrowed &&
			!this.rebuilding &&
			this.borrowed.getFlag('foreign_keys') !== 1
		)
			throw new Error(
				'Run PRAGMA foreign_keys = ON before lending this SQLite connection.',
			);
	}

	retireBorrow(): void {
		this.unusable ??= new Error(
			'This borrowed SQLite connection was closed. Use the adapter for the reopened database.',
		);
	}

	assertReadStreamScope(scope: SqliteScope | undefined): void {
		this.assertUsable();
		if (scope) {
			if (!scope.open) throw scope.root?.failure ?? scope.ended;
			const current = activeScopes.getStore()?.get(this);
			if (current !== scope)
				throw new Error(
					current?.kind === 'pinned connection'
						? 'Use the ORM that the current SQLite withPinnedConnection() gives its callback.'
						: 'Use the current SQLite transaction callback’s tx.',
				);
		}
	}

	private admission(scope: SqliteScope | undefined): Queue {
		this.assertReadStreamScope(scope);
		if (!scope) {
			this.checkRootWaiting();
			if (this.closing) throw new Error(closingMessage);
		}
		if (this.active === 'stream') throw new Error(openStreamMessage);
		// A transaction that a transfer waits for goes on.
		if (
			this.active === 'transfer' ||
			[...this.transfers].some((transfer) => !scope?.isInside(transfer))
		)
			throw new Error(openTransferMessage);
		return scope?.queue ?? this.queue;
	}

	/** Admit a transfer. What comes after it is refused until it ends. */
	private admitTransfer(scope: SqliteScope | undefined): Queue {
		if (this.closing) throw new Error(closingMessage);
		const queue = this.admission(scope);
		// A stream can wait for a statement, and hold the connection after it.
		if ([...this.streams.values()].includes(scope))
			throw new Error(openStreamMessage);
		this.transfers.add(scope);
		return queue;
	}

	private checkRootWaiting(): void {
		const context = activeScopes.getStore();
		const current = context?.get(this);
		if (current?.hasOpenScope())
			throw new Error(
				current.kind === 'pinned connection'
					? 'Use the ORM that the SQLite withPinnedConnection() gives its callback for this connection.'
					: 'Use the SQLite transaction callback’s tx for this connection.',
			);
		if (
			this.queue.pending &&
			context &&
			[...context.values()].some((item) => item.hasOpenScope())
		) {
			throw new Error(
				'Finish the current SQLite transaction before waiting for another connection.',
			);
		}
	}

	close(): Promise<void> {
		try {
			this.checkRootWaiting();
		} catch (error) {
			return Promise.reject(error);
		}
		if (!this.closing) {
			for (const stream of this.streams.keys())
				stream.stop(new Error(closingMessage));
			this.closing = this.port.close(this.queue.drain());
		}
		return this.closing;
	}

	private ended(root: TransactionRoot): never {
		root.failure ??= new Error(endedTransactionMessage);
		throw root.failure;
	}

	private async checkTransaction(root: TransactionRoot): Promise<void> {
		if (root.failure) throw root.failure;
		if (!(await this.port.call('isTransaction'))) this.ended(root);
	}

	private schedule<T>(
		scope: SqliteScope | undefined,
		work: () => T | Promise<T>,
	): Promise<T> {
		return this.runIn(this.admission(scope), scope, work);
	}

	/** Run an admitted operation once its queue reaches it. */
	private async runIn<T>(
		queue: Queue,
		scope: SqliteScope | undefined,
		work: () => T | Promise<T>,
	): Promise<T> {
		const operation: RootOperation = {
			committing: false,
			outer: scope?.operation,
		};
		try {
			return await this.port.hold(
				queue.add(() => {
					this.assertUsable();
					if (!scope?.root) this.operation = operation;
					return work();
				}),
			);
		} catch (error) {
			const { failure } = this.port;
			if (!failure || !operation.committing || error !== failure) throw error;
			throw Object.assign(
				new Error(failure.message, { cause: failure.cause }),
				{ outcomeUnknown: true },
			);
		}
	}

	async execute<T>(
		scope: SqliteScope | undefined,
		statement: () => T | Promise<T>,
	): Promise<T> {
		return this.schedule(scope, async () => {
			await this.checkPlace(scope);
			return statement();
		});
	}

	private async checkPlace(scope: SqliteScope | undefined): Promise<void> {
		if (scope?.root) await this.checkTransaction(scope.root);
		else await this.port.call('checkRoot');
	}

	/** Refuse what would run in a scope that has ended, or in one whose outer one has. */
	private assertOpen(scope: SqliteScope | undefined): void {
		for (let item = scope; item; item = item.parent)
			if (!item.open) throw item.ended;
	}

	async runReadStream(
		scope: SqliteScope | undefined,
		request: SqliteStreamRequest,
		options: TransactionBeginOptions | undefined,
		lockTable: string | undefined,
		lifetime: SqliteStreamLifetime,
	): Promise<void> {
		const settings = transactionSettings(options, scope?.root !== undefined);
		// An isolation level alone asks for one view of the rows, not for the writer.
		if (
			lockTable === undefined &&
			Object.entries(options ?? {}).every(
				([name, value]) => name === 'isolationLevel' || value === undefined,
			)
		)
			settings.readOnly = true;
		this.assertOpen(scope?.parent);
		// A reader that opened now would hold the connection that close() waits for.
		if (this.closing) throw new Error(closingMessage);
		const queue = request.csv
			? this.admitTransfer(scope)
			: this.admission(scope);
		this.streams.set(lifetime, scope);
		const run = async (active: SqliteScope | undefined) => {
			if (lifetime.stopped) return lifetime.finished;
			const root = active?.root;
			try {
				if (root) await this.checkTransaction(root);
				if (lockTable !== undefined && root) {
					if (root.readOnly)
						throw new Error(
							'Use a writable SQLite transaction for forUpdate().',
						);
					await this.port.call('checkLockTable', lockTable);
				}
				if (lifetime.stopped) return lifetime.finished;
				await this.port.call('openReadStream', root !== undefined, request);
			} catch (error) {
				if (error instanceof SqliteConnectionCleanupError) {
					const unusable = this.markUnusable(error.errors);
					if (root) root.failure = unusable;
					throw unusable;
				}
				if (lifetime.stopped && !this.unusable && !this.port.failure)
					return lifetime.finished;
				throw error;
			}
			lifetime.ready();
			// The held promise belongs to this queue entry, so idle worker exit releases it.
			const failure = await this.port.hold(lifetime.finished).then(
				() => undefined,
				(error: unknown) => ({ error }),
			);
			if (this.port.failure) throw this.port.failure;
			try {
				await this.port.call('closeReadStream');
			} catch (cleanup) {
				if (this.port.failure) throw this.port.failure;
				const unusable = this.markUnusable(
					failure ? [failure.error, cleanup] : [cleanup],
				);
				if (root) root.failure = unusable;
				throw unusable;
			}
			if (failure) throw failure.error;
		};
		try {
			await this.port.hold(
				queue.add(async () => {
					if (lifetime.stopped) return;
					this.assertUsable();
					lifetime.admit();
					this.active = request.csv ? 'transfer' : 'stream';
					let transactionStarted = false;
					try {
						if (
							scope?.root ||
							(options === undefined && lockTable === undefined)
						)
							await run(scope);
						else
							await this.rootTransaction(
								settings,
								(active) => {
									transactionStarted = true;
									return run(active);
								},
								{
									parent: scope,
									requiresWritableHandle: lockTable !== undefined,
									beforeBegin() {
										if (lifetime.stopped)
											throw new Error(
												'SQLite stream closed before acquiring a transaction.',
											);
									},
								},
							);
					} catch (error) {
						if (
							transactionStarted ||
							!lifetime.stopped ||
							this.unusable ||
							this.port.failure
						)
							throw error;
					} finally {
						this.active = undefined;
					}
				}),
			);
		} finally {
			if (request.csv) this.transfers.delete(scope);
			this.streams.delete(lifetime);
		}
	}

	/** Run an import, in its own transaction or in a savepoint of the scope. */
	async runImport<Prepared>(
		scope: SqliteScope | undefined,
		transfer: SqliteImport<Prepared>,
	): Promise<number> {
		this.assertOpen(scope?.parent);
		const queue = this.admitTransfer(scope);
		this.streams.set(transfer, scope);
		try {
			return await this.runIn(queue, scope, async () => {
				this.active = 'transfer';
				try {
					await this.checkImportPlace(scope);
					transfer.check();
					const prepared = await transfer.prepare();
					transfer.check();
					if (!scope?.root)
						return await this.importAlone(transfer, prepared, scope);
					return await this.savepoint(
						scope.root,
						scope,
						() => transfer.insert(prepared),
						transfer.check,
					);
				} finally {
					this.active = undefined;
				}
			});
		} finally {
			this.transfers.delete(scope);
			this.streams.delete(transfer);
		}
	}

	/** Refuse what the place forbids, before the source is asked for anything. */
	private async checkImportPlace(
		scope: SqliteScope | undefined,
	): Promise<void> {
		await this.checkPlace(scope);
		if (
			scope?.root?.readOnly ||
			(await this.port.call('getFlag', 'query_only')) === 1
		)
			throw new InvalidOperationError(
				'importCsv',
				'the SQLite connection or transaction is read-only.',
			);
		if (await this.port.call('lacksJournal'))
			throw new InvalidOperationError(
				'importCsv',
				'SQLite cannot undo a refused import under journal_mode = off. Use another journal mode.',
			);
	}

	private importAlone<Prepared>(
		transfer: SqliteImport<Prepared>,
		prepared: Prepared,
		parent: SqliteScope | undefined,
	): Promise<number> {
		return this.rootTransaction(
			{ readOnly: false, lockTimeoutMs: 0 },
			async () => {
				// A row can come before the one that it refers to. SQLite puts this
				// setting off at the end of the transaction.
				await this.port.call('exec', 'PRAGMA defer_foreign_keys = ON');
				return transfer.insert(prepared);
			},
			{
				parent,
				commit: async () => {
					transfer.check();
					try {
						return await this.sendCommit();
					} catch (error) {
						throw error === this.port.failure
							? error
							: withPlace(error, `importCsv ${transfer.table}, at the commit`);
					}
				},
			},
		);
	}

	async runStatement<T>(
		scope: SqliteScope | undefined,
		request: SqliteStatement,
		options?: {
			readonly atomicWrite?: true;
			readonly bindingColumns?: readonly string[];
			readonly captureEmptyResultColumns?: true;
			readonly lockTable?: string;
			readonly projection?: SqliteReadProjection;
		},
	): Promise<SqliteStatementResult<T>> {
		const lockTable = options?.lockTable;
		const statement = async (root: TransactionRoot | undefined) => {
			if (root?.failure) throw root.failure;
			if (lockTable !== undefined && root) {
				await this.checkTransaction(root);
				if (root.readOnly)
					throw new Error('Use a writable SQLite transaction for forUpdate().');
				await this.port.call('checkLockTable', lockTable);
			}
			const outcome = await this.port.call(
				'statement',
				root !== undefined,
				request,
			);
			if ('kind' in outcome) {
				if (root) this.ended(root);
				throw new Error(endedTransactionMessage);
			}
			const failure = 'failure' in outcome ? outcome.failure : undefined;
			const cause =
				failure &&
				('wire' in failure ? readDriverError(failure.wire) : failure.local);
			if (cause instanceof SqliteConnectionCleanupError) {
				const unusable = this.markUnusable(cause.errors);
				if (root) root.failure = unusable;
				throw unusable;
			}
			if (request.kind === 'raw') {
				if (root && !outcome.inTransaction) {
					root.failure = new Error(rawTransactionEnded, failure && { cause });
					throw root.failure;
				}
				if (!root && outcome.inTransaction) {
					try {
						await this.port.call('execInTransaction', 'ROLLBACK');
					} catch (cleanup) {
						if (this.port.failure) throw this.port.failure;
						throw this.markUnusable(failure ? [cause, cleanup] : [cleanup]);
					}
					throw new Error(rawRootTransaction, failure && { cause });
				}
			}
			if (root && !outcome.inTransaction) {
				root.failure ??= new Error(
					endedTransactionMessage,
					failure && { cause },
				);
				if (!failure) throw root.failure;
			}
			if ('failure' in outcome) throw cause;
			const { result } = outcome;
			if (result.kind === 'count') return { rows: [], rowCount: result.count };
			if (result.kind === 'rows') {
				const rows = this.borrowed
					? result.rows
					: result.rows.map((row) => Object.assign(Object.create(null), row));
				return { rows: rows as T[], rowCount: rows.length };
			}
			if (result.kind === 'described-raw') {
				const { columns, rows: columnValues } = result;
				return {
					rows: columnValues.map((row) =>
						Object.fromEntries(
							columns.map((name, index) => [name, row[index]]),
						),
					) as T[],
					rowCount: columnValues.length,
					columns,
					columnValues,
				};
			}
			if (
				(request.kind !== 'compiled' && request.kind !== 'mixed-insert') ||
				!options?.projection
			)
				throw new Error('SQLite returned rows without a projection.');
			const rows = decodeSqliteRows<T>(
				result.data,
				options.projection,
				options.bindingColumns,
			);
			return {
				rows,
				// Only a matched write has null for an input that wrote no row.
				rowCount:
					request.kind === 'mixed-insert' && request.matchInput
						? rows.reduce((count, row) => count + (row === null ? 0 : 1), 0)
						: rows.length,
				...(options.captureEmptyResultColumns &&
					rows.length === 0 && {
						columns: sqliteResultColumnNames(
							result.data.columns,
							options.projection,
						),
					}),
			};
		};
		if (options?.atomicWrite)
			return this.atomically(scope, undefined, (current) =>
				statement(current.root),
			);
		if (scope?.root || lockTable === undefined)
			return this.schedule(scope, () => statement(scope?.root));
		return this.schedule(scope, () =>
			this.rootTransaction(
				{ readOnly: false, lockTimeoutMs: 0 },
				(current) => statement(current.root),
				{ parent: scope, requiresWritableHandle: true },
			),
		);
	}

	/** Run a statement and its checks in a transaction or a savepoint of their own. */
	atomically<T>(
		parent: SqliteScope | undefined,
		options: TransactionOptions | undefined,
		callback: (scope: SqliteScope) => Promise<T>,
		child?: SqliteChild,
	): Promise<T> {
		const root = parent?.root;
		const settings = transactionSettings(options, root !== undefined);
		const check = () => {
			if (child) this.assertOpen(parent);
		};
		/** The callbacks around it can end while SQLite opens the transaction. */
		const enter = (scope: SqliteScope) => {
			check();
			return callback(scope);
		};
		return this.schedule(parent, async () => {
			check();
			if (parent && root) return this.savepoint(root, parent, enter, check);
			return this.rootTransaction(settings, enter, {
				parent,
				commit: async () => {
					check();
					const committed = await this.sendCommit();
					if (child) child.committed = committed;
					return committed;
				},
			});
		});
	}

	/** Follow what a callback starts, so that it cannot end without it unnoticed. */
	private startChild<T>(
		parent: SqliteScope | undefined,
		start: (child: SqliteChild) => Promise<T>,
	): Promise<T> {
		const child: SqliteChild = {
			awaited: false,
			ended: false,
			committed: false,
		};
		let started: Promise<T>;
		try {
			started = start(child);
		} catch (error) {
			// The connection refused it, so nothing is left behind.
			return Promise.reject(error);
		}
		if (!parent) return started;
		const forget = () => {
			if (child.awaited && child.ended) parent.children.delete(child);
		};
		parent.children.add(child);
		const work = started
			.catch((error: unknown) => {
				child.failure = { error };
				throw error;
			})
			.finally(() => {
				child.ended = true;
				forget();
			});
		child.settled = work.catch(() => undefined);
		const promise = new ChildPromise(work, () => {
			child.awaited = true;
			forget();
		});
		void Promise.prototype.then.call(promise, undefined, () => undefined);
		return promise;
	}

	transaction<T>(
		parent: SqliteScope | undefined,
		options: TransactionOptions | undefined,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		return this.startChild(parent, (child) =>
			this.atomically(parent, options, callback, child),
		);
	}

	/**
	 * Give the connection to a callback. Outside a transaction, each of its
	 * statements commits by itself. Inside one, they belong to it.
	 */
	pinned<T>(
		parent: SqliteScope | undefined,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		return this.startChild(parent, (child) =>
			this.schedule(parent, async () => {
				this.assertOpen(parent);
				await this.checkPlace(parent);
				const root = parent?.root;
				const scope = new SqliteScope(root, parent, 'pinned connection');
				if (!root && this.operation) scope.operation = this.operation;
				return this.runScope(scope, (current) => {
					this.assertOpen(parent);
					child.committed = root === undefined;
					return callback(current);
				});
			}),
		);
	}

	async migrationWriter<T>(
		lockTimeoutMs: number,
		callback: (
			scope: SqliteScope,
			rebuild: boolean,
		) => Promise<{ result: T } | { switchMode: true }>,
	): Promise<T> {
		// The callback and each native call already fail with the worker.
		// Let finalization report a commit that SQLite acknowledged before a later failure.
		return this.admission(undefined).add(async () => {
			this.assertUsable();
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
		await this.port.call('checkRoot');
		this.assertLendable();
		const previous = {
			foreign_keys: await this.port.call('getFlag', 'foreign_keys'),
			legacy_alter_table: await this.port.call('getFlag', 'legacy_alter_table'),
			recursive_triggers: await this.port.call('getFlag', 'recursive_triggers'),
		} as const;
		if (previous.foreign_keys !== 1)
			throw new SqliteMigrateRefusalError(
				'unsafe-connection',
				'Run SQLite migrations with foreign keys enabled.',
			);
		this.rebuilding = true;
		let outcome: { result: T } | { error: unknown };
		try {
			await this.port.call('setFlag', 'foreign_keys', 0);
			await this.port.call('setFlag', 'legacy_alter_table', 1);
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
			if (this.port.failure) break;
			try {
				await this.port.call('setFlag', pragma, previous[pragma]);
			} catch (error) {
				failures.push(error);
			}
		}
		this.rebuilding = false;
		if (this.port.failure) {
			if ('error' in outcome) throw this.port.failure;
			if (!failures.includes(this.port.failure))
				failures.push(this.port.failure);
		}
		if (failures.length > 0) {
			if ('error' in outcome)
				throw this.markUnusable([outcome.error, ...failures]);
			this.markUnusable(failures);
			throw new SqliteMigrationCommitted(
				failures,
				`SQLite migration committed and connection settings could not be restored. ${this.recoveryAdvice()}`,
			);
		}
		if ('error' in outcome) throw outcome.error;
		return outcome.result;
	}

	private async runScope<T>(
		scope: SqliteScope,
		callback: (scope: SqliteScope) => Promise<T>,
	): Promise<T> {
		const { root } = scope;
		const context = new Map(activeScopes.getStore());
		context.set(this, scope);
		let outcome: { readonly value: T } | { readonly error: unknown };
		try {
			outcome = {
				value: await this.port.hold(
					activeScopes.run(context, () => callback(scope)),
				),
			};
		} catch (error) {
			outcome = { error };
		}
		const forgotten = [...scope.children];
		// Outside a transaction, a statement that nobody awaits commits by itself.
		const pending =
			forgotten.length > 0 || (root !== undefined && scope.queue.pending > 0);
		scope.open = false;
		for (const [stream, admittedScope] of this.streams)
			if (admittedScope === scope || admittedScope?.isInside(scope))
				stream.stop(scope.ended);
		await scope.queue.drain();
		await Promise.all(forgotten.map(({ settled }) => settled));
		const failed = forgotten.find(
			({ failure }) => failure && !endedScopes.has(Object(failure.error)),
		)?.failure;
		const committed =
			!root && forgotten.some((child) => child.committed)
				? ' What it did not await can have been committed.'
				: '';
		if ('error' in outcome) {
			if (!committed) throw outcome.error;
			throw new Error(
				`The callback of a SQLite pinned connection failed.${committed}`,
				{ cause: outcome.error },
			);
		}
		if (pending) {
			if (root?.failure) throw root.failure;
			throw new Error(
				(root
					? 'Await SQLite transaction work before returning from its callback.'
					: 'Await the transactions of a SQLite pinned connection before returning from its callback.') +
					committed,
				failed && { cause: failed.error },
			);
		}
		return outcome.value;
	}

	private markUnusable(errors: unknown[]): AggregateError {
		const failure = new AggregateError(
			errors.map(sourceReason),
			`SQLite transaction cleanup failed. ${this.recoveryAdvice()}`,
		);
		this.unusable = failure;
		return failure;
	}

	private recoveryAdvice(): string {
		return this.borrowed
			? 'Close this connection and create a new DatabaseSync and adapter.'
			: 'Close this adapter and create a new one.';
	}

	private async sendCommit(): Promise<boolean> {
		const { operation } = this;
		const mark = (committing: boolean) => {
			for (let item = operation; item; item = item.outer)
				item.committing = committing;
		};
		mark(true);
		try {
			const committed = await this.port.call('commit');
			mark(false);
			return committed;
		} catch (error) {
			if (error !== this.port.failure) mark(false);
			throw error;
		}
	}

	private async rootTransaction<T>(
		settings: { readOnly: boolean; lockTimeoutMs: number },
		callback: (scope: SqliteScope) => Promise<T>,
		{
			parent,
			requiresWritableHandle = false,
			beforeBegin,
			commit = () => this.sendCommit(),
		}: {
			/** The pinned connection that the transaction is opened from. */
			readonly parent?: SqliteScope | undefined;
			readonly requiresWritableHandle?: boolean;
			readonly beforeBegin?: () => void;
			readonly commit?: () => Promise<boolean>;
		} = {},
	): Promise<T> {
		this.assertUsable();
		await this.port.call('checkRoot');
		if (
			requiresWritableHandle &&
			(await this.port.call('getFlag', 'query_only')) === 1
		)
			throw new Error('Use a writable SQLite connection for forUpdate().');
		const cleanupFailures: unknown[] = [];
		let outcome: { result: T } | { error: unknown };
		let queryOnly: 0 | 1 | undefined;
		try {
			beforeBegin?.();
			if (settings.readOnly) {
				queryOnly = await this.port.call('getFlag', 'query_only');
				beforeBegin?.();
				await this.port.call('exec', 'PRAGMA query_only = ON');
				await this.port.call('exec', 'BEGIN');
			} else {
				await this.port.call('beginWriter', settings.lockTimeoutMs);
			}
			const root: TransactionRoot = {
				readOnly: settings.readOnly,
				nextSavepoint: 0,
			};
			const result = await this.runScope(
				new SqliteScope(root, parent),
				callback,
			);
			if (root.failure) throw root.failure;
			if (!(await commit())) this.ended(root);
			outcome = { result };
		} catch (error) {
			if (this.port.failure) throw this.port.failure;
			outcome = {
				error:
					error instanceof SqliteConnectionCleanupError
						? this.markUnusable(error.errors)
						: error,
			};
			try {
				await this.port.call('execInTransaction', 'ROLLBACK');
			} catch (cleanupError) {
				cleanupFailures.push(cleanupError);
			}
		}
		try {
			if (queryOnly !== undefined)
				await this.port.call('exec', `PRAGMA query_only = ${queryOnly}`);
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
		parent: SqliteScope,
		callback: (scope: SqliteScope) => Promise<T>,
		beforeRelease?: () => void,
	): Promise<T> {
		if (root.failure) throw root.failure;
		const name = `dbsp_${++root.nextSavepoint}`;
		if (!(await this.port.call('execInTransaction', `SAVEPOINT ${name}`)))
			this.ended(root);
		try {
			const result = await this.runScope(
				new SqliteScope(root, parent),
				callback,
			);
			if (root.failure) throw root.failure;
			beforeRelease?.();
			if (!(await this.port.call('execInTransaction', `RELEASE ${name}`)))
				this.ended(root);
			return result;
		} catch (error) {
			if (this.port.failure) throw this.port.failure;
			try {
				await this.port.call(
					'execInTransaction',
					`ROLLBACK TO ${name}; RELEASE ${name}`,
				);
			} catch (cleanupError) {
				root.failure = new AggregateError(
					[sourceReason(error), cleanupError],
					'SQLite savepoint cleanup failed.',
				);
				throw root.failure;
			}
			throw error;
		}
	}
}
