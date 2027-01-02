import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { type SqliteCsvTarget, sqliteCsvImport } from './csv-native.js';
import {
	SqliteConnectionCleanupError,
	writeDriverError,
} from './driver-errors.js';
import { prepareSqliteMetadata } from './metadata-statement.js';
import {
	prepareNativeStream,
	type SqliteStreamRequest,
} from './native-stream.js';
import type { SqliteIntrospectionOptions } from './schema/introspect.js';
import {
	assertSafeMigrationWrite,
	verifyMigrationForeignKeys,
} from './schema/migration-native.js';
import {
	executeNativeStep,
	type NativeMigrationOptions,
	type NativePlan,
	planNativeMigration,
} from './schema/migration-plan.js';
import {
	introspectWithReceiptOption,
	migrationReceipts,
	type ReceiptDeclaration,
} from './schema/migration-steps.js';
import { SqliteMigrateRefusalError } from './schema/migration-types.js';
import {
	captureCatalogueData,
	restoreModelData,
	type SqliteModelData,
} from './schema/model-transfer.js';
import {
	type ApplicationWriteGuard,
	installApplicationWriteGuard,
	removeApplicationWriteGuard,
} from './schema/rebuild-foreign-keys.js';
import { quoteIdentifier } from './schema/sql.js';
import {
	executeTableWrite,
	listTableIndexes,
	type SqliteTableWrite,
	tableIndexExists,
	tableStorageBytes,
} from './schema/table-operations.js';
import {
	executeSqliteStatement,
	type SqliteMixedInsert,
	type SqliteStatement,
} from './statement.js';

export const endedTransactionMessage =
	'SQLite ended this transaction before it could finish.';
export const readOnlyLockMessage =
	'This SQLite connection is read-only. Use a writable SQLite connection for forUpdate().';

export type SqliteFlag =
	| 'foreign_keys'
	| 'legacy_alter_table'
	| 'query_only'
	| 'recursive_triggers';

export function hasSqliteCode(error: unknown, code: number): boolean {
	return (
		error instanceof Error &&
		'errcode' in error &&
		typeof error.errcode === 'number' &&
		(error.errcode & 255) === code
	);
}

export class SqliteNative {
	private readStream: ReturnType<typeof prepareNativeStream> | undefined;
	private csvImport: ReturnType<typeof sqliteCsvImport> | undefined;
	private readonly checkedLockTables = new Set<string>();
	private checkedLockSchemaVersion: number | undefined;
	private lockReadOnly = false;
	private receipts: ReturnType<typeof migrationReceipts> | undefined;
	private plannedNames: ReadonlySet<string> | undefined;

	constructor(
		private readonly database: DatabaseSync,
		private readonly nativeBusyWait: boolean,
	) {}

	getFlag(pragma: SqliteFlag): 0 | 1 {
		const value = prepareSqliteMetadata(
			this.database,
			`PRAGMA ${pragma}`,
		).get()?.[pragma];
		if (value === 0 || value === 1) return value;
		throw new Error(`SQLite did not return PRAGMA ${pragma}.`);
	}

	setFlag(pragma: SqliteFlag, value: 0 | 1): void {
		if (this.getFlag(pragma) === value) return;
		this.exec(`PRAGMA ${pragma} = ${value}`);
		if (this.getFlag(pragma) !== value)
			throw new Error(`SQLite did not set PRAGMA ${pragma} to ${value}.`);
	}

	/** Whether SQLite keeps nothing to undo the writes of a statement or a savepoint. */
	lacksJournal(): boolean {
		return (
			prepareSqliteMetadata(this.database, 'PRAGMA main.journal_mode').get()
				?.journal_mode === 'off'
		);
	}

	isTransaction(): boolean {
		return this.database.isTransaction;
	}

	catalogue(options: SqliteIntrospectionOptions) {
		return captureCatalogueData(
			introspectWithReceiptOption(this.database, options),
		);
	}

	tableIndexes(table: string, pattern?: string) {
		return listTableIndexes(this.database, table, pattern);
	}

	indexExists(table: string, name: string) {
		return tableIndexExists(this.database, table, name);
	}

	storageSize(table: string) {
		return tableStorageBytes(this.database, table);
	}

	tableWrite(action: SqliteTableWrite): void {
		executeTableWrite(this.database, action);
	}

	migrationPlan(
		data: SqliteModelData,
		ddl: Parameters<typeof planNativeMigration>[2],
		options: NativeMigrationOptions,
		rebuilding: boolean,
		hasSteps: boolean,
	): Omit<NativePlan, 'plannedNames'> {
		if (!rebuilding && this.getFlag('foreign_keys') !== 1)
			throw new SqliteMigrateRefusalError(
				'unsafe-connection',
				'Run SQLite migrations with foreign keys enabled.',
			);
		const { plannedNames, ...plan } = planNativeMigration(
			this.database,
			restoreModelData(data),
			ddl,
			options,
			hasSteps,
		);
		this.plannedNames = plannedNames;
		return plan;
	}

	startMigrationReceipts(steps: readonly ReceiptDeclaration[]): string[] {
		this.receipts = migrationReceipts(this.database, steps);
		return this.receipts.ids();
	}

	writeMigrationReceipt(step: ReceiptDeclaration): void {
		if (!this.receipts)
			throw new Error('SQLite migration receipts were not opened.');
		this.receipts.write(step);
	}

	clearMigration(): void {
		this.receipts = undefined;
		this.plannedNames = undefined;
	}

	checkMigrationWrite(rebuilding: boolean): void {
		assertSafeMigrationWrite(this.database, rebuilding);
	}

	verifyMigration(rebuilding: boolean): void {
		if (!this.receipts)
			throw new Error('SQLite migration receipts were not opened.');
		this.receipts.verify();
		verifyMigrationForeignKeys(this.database, rebuilding);
	}

	applyMigrationStep(step: NativePlan['ordinary'][number]): void {
		if (!this.plannedNames)
			throw new Error('SQLite migration has no active native plan.');
		executeNativeStep(this.database, step, this.plannedNames);
	}

	installMigrationGuard(
		writable: ReadonlySet<string>,
	): ApplicationWriteGuard | undefined {
		return installApplicationWriteGuard(this.database, writable);
	}

	removeMigrationGuard(guard: ApplicationWriteGuard): void {
		removeApplicationWriteGuard(this.database, guard);
	}

	checkRoot(): void {
		if (this.isTransaction())
			throw new Error(
				'End the caller’s SQLite transaction before using this adapter.',
			);
		if (this.database.prepare('PRAGMA encoding').get()?.encoding !== 'UTF-8')
			throw new Error('Use a UTF-8 SQLite database with this adapter.');
	}

	exec(sql: string): void {
		this.database.exec(sql);
	}

	execInTransaction(sql: string): boolean {
		if (!this.isTransaction()) return false;
		this.exec(sql);
		return true;
	}

	commit(): boolean {
		return this.execInTransaction('COMMIT');
	}

	openReadStream(inTransaction: boolean, request: SqliteStreamRequest): void {
		if (this.readStream)
			throw new Error('A SQLite read stream is already open.');
		if (inTransaction) {
			if (!this.isTransaction()) throw new Error(endedTransactionMessage);
		} else {
			this.checkRoot();
		}
		if (Atomics.load(request.cancellation, 0) !== 0) return;
		if (!request.raw) {
			this.readStream = prepareNativeStream(this.database, request);
			return;
		}
		// The caller's SELECT can hold a write, such as WITH ... INSERT ... RETURNING.
		const queryOnly = this.getFlag('query_only');
		/** End what had the connection read-only, and keep both failures. */
		const giveBack = (failure?: { readonly error: unknown }): void => {
			try {
				this.setFlag('query_only', queryOnly);
			} catch (cleanup) {
				throw new SqliteConnectionCleanupError(
					failure ? [failure.error, cleanup] : [cleanup],
				);
			}
		};
		let stream: ReturnType<typeof prepareNativeStream>;
		try {
			this.setFlag('query_only', 1);
			stream = prepareNativeStream(this.database, request);
		} catch (error) {
			giveBack({ error });
			throw error;
		}
		this.readStream = {
			pull: stream.pull,
			close() {
				try {
					stream.close();
				} catch (error) {
					giveBack({ error });
					throw error;
				}
				giveBack();
			},
		};
	}

	pullReadStream(size: number) {
		if (!this.readStream) throw new Error('The SQLite read stream is closed.');
		return this.readStream.pull(size);
	}

	closeReadStream(): void {
		const stream = this.readStream;
		this.readStream = undefined;
		stream?.close();
	}

	openCsvImport(
		target: SqliteCsvTarget,
		names: readonly string[] | undefined,
		cancellation: Int32Array,
	): void {
		this.csvImport = sqliteCsvImport(
			this.database,
			target,
			names,
			cancellation,
		);
	}

	writeCsvImport(bytes: Uint8Array): void {
		this.openedCsvImport().write(bytes);
	}

	finishCsvImport(): number {
		return this.openedCsvImport().finish();
	}

	closeCsvImport(): void {
		const opened = this.csvImport;
		this.csvImport = undefined;
		opened?.close();
	}

	private openedCsvImport() {
		if (!this.csvImport) throw new Error('No SQLite import is open.');
		return this.csvImport;
	}

	statement(inTransaction: boolean, request: SqliteStatement) {
		if (inTransaction) {
			if (!this.isTransaction()) return { kind: 'transaction-ended' } as const;
		} else {
			this.checkRoot();
			if (request.kind === 'mixed-insert' && request.projection)
				return this.rootReturningInsert(request);
		}
		return this.statementReply(executeSqliteStatement(this.database, request));
	}

	private async rootReturningInsert(request: SqliteMixedInsert) {
		try {
			await this.beginWriter(0);
			const outcome = executeSqliteStatement(this.database, request);
			if ('error' in outcome) throw outcome.error;
			if (!this.commit()) throw new Error(endedTransactionMessage);
			return { inTransaction: false, result: outcome.result };
		} catch (error) {
			let failure = error;
			try {
				this.execInTransaction('ROLLBACK');
			} catch (cleanup) {
				failure = new SqliteConnectionCleanupError([error, cleanup]);
			}
			return this.statementReply({
				inTransaction: this.isTransaction(),
				error: failure,
			});
		}
	}

	private statementReply(outcome: ReturnType<typeof executeSqliteStatement>) {
		if ('result' in outcome) return outcome;
		return {
			inTransaction: outcome.inTransaction,
			failure: this.nativeBusyWait
				? { wire: writeDriverError(outcome.error) }
				: { local: outcome.error },
		};
	}

	checkLockTable(table: string): void {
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
			if (this.getFlag('query_only') === 1)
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
					this.lockReadOnly = this.getFlag('query_only') === 0;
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

	async beginWriter(timeout: number): Promise<void> {
		const previous = prepareSqliteMetadata(
			this.database,
			'PRAGMA busy_timeout',
		).get()?.timeout;
		let failure: { error: unknown } | undefined;
		try {
			this.exec(`PRAGMA busy_timeout = ${this.nativeBusyWait ? timeout : 0}`);
			if (this.nativeBusyWait) {
				try {
					this.exec('BEGIN IMMEDIATE');
				} catch (error) {
					if (!hasSqliteCode(error, 5)) throw error;
					throw writerTimeout(timeout, error);
				}
			} else {
				await this.waitForWriter(timeout);
			}
		} catch (error) {
			failure = { error };
		}
		try {
			this.exec(`PRAGMA busy_timeout = ${previous}`);
		} catch (error) {
			throw new SqliteConnectionCleanupError(
				failure ? [failure.error, error] : [error],
			);
		}
		if (failure) throw failure.error;
	}

	private async waitForWriter(timeout: number): Promise<void> {
		const deadline = performance.now() + timeout;
		let lastBusy: unknown;
		do {
			try {
				this.exec('BEGIN IMMEDIATE');
				return;
			} catch (error) {
				if (!hasSqliteCode(error, 5)) throw error;
				lastBusy = error;
			}
			const remaining = deadline - performance.now();
			if (remaining > 0) await delay(Math.min(remaining, 10));
		} while (performance.now() < deadline);
		throw writerTimeout(timeout, lastBusy);
	}

	close(): void {
		this.database.close();
	}
}

function writerTimeout(timeout: number, cause: unknown): Error {
	return new Error(
		`Could not acquire the SQLite writer within lockTimeoutMs (${timeout}). Another connection holds it.`,
		{ cause },
	);
}
