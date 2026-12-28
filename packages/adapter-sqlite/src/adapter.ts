import type { DatabaseSync } from 'node:sqlite';
import { SQLITE_CAPABILITIES } from '@dbsp/core/internal';
import type {
	Adapter,
	AdapterCapabilities,
	CompiledNqlQuery,
	CompiledQuery,
	CompileOptions,
	CteQueryIntent,
	DeleteIntent,
	DialectCapabilities,
	Dump,
	DumpMeta,
	InsertIntent,
	ModelIR,
	PlanReport,
	SetOperationIntent,
	TransactionOptions,
	UpdateIntent,
	UpsertIntent,
} from '@dbsp/types';
import {
	borrowSqliteConnection,
	type SqliteConnection,
	type SqliteScope,
} from './connection.js';
import {
	compileSqliteCteRead,
	compileSqliteRead,
	deferredRead,
	deferredWrite,
} from './query.js';
import { readSqliteRows, type SqliteReadProjection } from './read.js';
import { refuseSqliteSchema } from './refusals.js';
import { unsupportedSqliteSchemaFeatures } from './schema/feature-admission.js';
import { compileSqliteUnionAll } from './union-all.js';
import type { SqliteValue } from './values/encode.js';
import { compileSqliteWrite } from './write.js';

type BoundStatement = {
	readonly parameters: Record<string, SqliteValue>;
	readonly projection?: SqliteReadProjection;
	readonly lockTable?: string;
	readonly atomicWrite?: true;
};

const capabilities: AdapterCapabilities = {
	supportsReturning: true,
	supportsSchemas: false,
	supportsStreaming: false,
	supportsTransactions: true,
	supportsTransactionOptions: true,
	supportsRecursiveCTE: false,
	supportsWindowFunctions: false,
	supportsArrayType: false,
	nqlRefusal: { position: 'SQLite query or write', issue: 2223 },
};

function snapshotBinding(value: unknown): SqliteValue {
	if (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'bigint' ||
		(typeof value === 'number' && Number.isFinite(value))
	)
		return value;
	if (value instanceof Uint8Array) return Uint8Array.from(value);
	throw new TypeError('Expected an encoded SQLite parameter.');
}

class SqliteAdapter<DB> implements Adapter<DB> {
	readonly dbCasing = 'preserve';
	readonly capabilities = capabilities;
	readonly dialectCapabilities = SQLITE_CAPABILITIES;

	schemaFeatureAdmission(model: ModelIR, profile?: DialectCapabilities) {
		return {
			adapter: profile?.name ?? SQLITE_CAPABILITIES.name,
			unsupported: unsupportedSqliteSchemaFeatures(model),
		};
	}

	constructor(
		private readonly connection: SqliteConnection,
		private readonly scope?: SqliteScope,
		private readonly statements = new WeakMap<CompiledQuery, BoundStatement>(),
	) {}

	get inTransaction(): boolean {
		return this.scope?.open === true;
	}

	getSchemaName(): string {
		return 'main';
	}

	private capture<T>(
		query: CompiledQuery<T>,
		statement: Omit<BoundStatement, 'parameters'> = {},
	): CompiledQuery<T> {
		const parameters = Object.fromEntries(
			query.parameters.map((value, index) => [
				`$${index + 1}`,
				snapshotBinding(value),
			]),
		);
		this.statements.set(query, { ...statement, parameters });
		return query;
	}

	compile<T>(
		plan: PlanReport | CompiledNqlQuery,
		options?: CompileOptions,
	): CompiledQuery<T> {
		if (!('rootTable' in plan)) return deferredWrite('NQL');
		const { query, projection, requiresWriter } = compileSqliteRead<T>(
			plan,
			options,
		);
		return this.capture(query, {
			projection,
			...(requiresWriter && { lockTable: projection.table.name }),
		});
	}

	private compileWrite(
		intent: Parameters<typeof compileSqliteWrite>[0],
		options?: CompileOptions,
	): CompiledQuery {
		const { query, projection } = compileSqliteWrite(intent, options);
		return this.capture(query, projection && { projection, atomicWrite: true });
	}

	compileInsert(intent: InsertIntent, options?: CompileOptions): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileUpdate(intent: UpdateIntent, options?: CompileOptions): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileDelete(intent: DeleteIntent, options?: CompileOptions): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileUpsert(intent: UpsertIntent, options?: CompileOptions): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileInsertFrom = () => deferredWrite('INSERT from a query');
	compileBatchUpdate = () => deferredWrite('Batch UPDATE');
	compileUpsertFrom = () => deferredWrite('UPSERT from a query');
	compileRecursive = () => deferredRead('Recursive query');
	compileCteQuery<T>(
		intent: CteQueryIntent,
		options?: CompileOptions,
	): CompiledQuery<T> {
		const { query, projection } = compileSqliteCteRead<T>(intent, options);
		return this.capture(query, { projection });
	}
	compileSetOperation<T>(
		intent: SetOperationIntent,
		model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T> {
		const { query, projection } = compileSqliteUnionAll<T>(
			intent,
			model,
			this,
			options,
		);
		return this.capture(query, { projection });
	}
	compileSelectExpression = () => deferredRead('Standalone SQL expression');

	createDump(plan: PlanReport, query: CompiledQuery, meta?: DumpMeta): Dump {
		return {
			plan,
			sql: query.sql,
			params: query.parameters,
			...(meta && { meta }),
		};
	}

	private run<T>(
		query: CompiledQuery<T>,
	): Promise<{ rows: T[]; rowCount: number }> {
		const prepared = this.statements.get(query);
		const statementWork = () => {
			if (!prepared)
				return deferredWrite('Execution of SQL compiled outside this adapter');
			const statement = this.connection.database.prepare(query.sql);
			if (!prepared.projection) {
				const result = statement.run(prepared.parameters);
				return { rows: [], rowCount: Number(result.changes) };
			}
			statement.setReadBigInts(true);
			statement.setReturnArrays(true);
			const rows = readSqliteRows<T>(
				statement,
				prepared.projection,
				prepared.parameters,
			);
			return { rows, rowCount: rows.length };
		};
		if (prepared?.atomicWrite)
			return this.connection.transaction(this.scope, undefined, async () =>
				statementWork(),
			);
		return prepared?.lockTable !== undefined
			? this.connection.executeWithWriter(
					this.scope,
					prepared.lockTable,
					statementWork,
				)
			: this.connection.execute(this.scope, statementWork);
	}

	async execute<T>(query: CompiledQuery<T>): Promise<T[]> {
		return (await this.run(query)).rows;
	}

	executeWithMeta(
		query: CompiledQuery,
	): Promise<{ rows: unknown[]; rowCount: number }> {
		return this.run(query);
	}

	async executeOne<T>(query: CompiledQuery<T>): Promise<T | null> {
		const rows = await this.execute(query);
		return rows[0] ?? null;
	}

	async executeOneOrThrow<T>(query: CompiledQuery<T>): Promise<T> {
		const row = await this.executeOne(query);
		if (row === null) throw new Error('No results found');
		return row;
	}

	stream<T>(): AsyncIterableIterator<T> {
		return deferredWrite('Streaming');
	}

	async executeRaw<T>(): Promise<T[]> {
		return deferredWrite('Native SQL');
	}

	async introspect(): Promise<never> {
		throw new Error('Use the separate SQLite schema introspection interface.');
	}

	generateCreateIndex(): never {
		throw new Error(
			'Use the separate SQLite schema interface to create indexes.',
		);
	}

	transaction<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: TransactionOptions,
	): Promise<T> {
		return this.connection.transaction(this.scope, options, (scope) =>
			fn(new SqliteAdapter<DB>(this.connection, scope, this.statements)),
		);
	}

	withSchema(): never {
		return refuseSqliteSchema();
	}

	validateIdentifier(value: string, type: string): void {
		if (typeof value !== 'string' || !value || value.includes('\0')) {
			throw new TypeError(`Invalid SQLite ${type} identifier.`);
		}
	}
}

/** Create an adapter that borrows an open database from its caller. */
export function createSqliteAdapter<DB = unknown>(
	database: DatabaseSync,
): Adapter<DB> {
	return new SqliteAdapter<DB>(borrowSqliteConnection(database));
}

/** Use the ordinary ORM adapter within an already admitted SQLite transaction. */
export function createScopedSqliteAdapter<DB = unknown>(
	connection: SqliteConnection,
	scope: SqliteScope,
): Adapter<DB> {
	return new SqliteAdapter<DB>(connection, scope);
}
