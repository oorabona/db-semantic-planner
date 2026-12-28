import type { DatabaseSync } from 'node:sqlite';
import { SQLITE_CAPABILITIES } from '@dbsp/core/internal';
import type {
	Adapter,
	AdapterCapabilities,
	CompiledNqlQuery,
	CompiledQuery,
	CompileOptions,
	CteQueryIntent,
	Dump,
	DumpMeta,
	ExpressionIntent,
	InsertIntent,
	ModelIR,
	MutationIntent,
	PlanReport,
	RecursivePlanReport,
	SetOperationIntent,
	TableIR,
	TransactionOptions,
} from '@dbsp/types';
import {
	borrowSqliteConnection,
	type SqliteConnection,
	type SqliteScope,
} from './connection.js';
import {
	compileSqliteInsert,
	compileSqliteRead,
	deferredRead,
	deferredWrite,
} from './query.js';
import { readSqliteRows } from './read.js';
import {
	checkSqliteCompileSchema,
	checkSqliteExpressions,
	checkSqliteMutation,
	refuseSqliteSchema,
} from './refusals.js';
import type { SqliteValue } from './values/encode.js';

type BoundStatement = {
	readonly parameters: Record<string, SqliteValue>;
	readonly table?: TableIR;
	readonly lockTable?: string;
};

const capabilities: AdapterCapabilities = {
	supportsReturning: false,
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

	constructor(
		private readonly connection: SqliteConnection,
		private readonly scope?: SqliteScope,
		private readonly statements = new WeakMap<CompiledQuery, BoundStatement>(),
	) {}

	get inTransaction(): boolean {
		return this.scope?.open === true;
	}

	private capture<T>(
		query: CompiledQuery<T>,
		table?: TableIR,
		lockTable?: string,
	): CompiledQuery<T> {
		const parameters = Object.fromEntries(
			query.parameters.map((value, index) => [
				`$${index + 1}`,
				snapshotBinding(value),
			]),
		);
		this.statements.set(query, {
			parameters,
			...(lockTable !== undefined && { lockTable }),
			...(table && { table }),
		});
		return query;
	}

	compile<T>(
		plan: PlanReport | CompiledNqlQuery,
		options?: CompileOptions,
	): CompiledQuery<T> {
		if (!('rootTable' in plan)) return deferredWrite('NQL');
		const { query, table, requiresWriter } = compileSqliteRead<T>(
			plan,
			options,
		);
		return this.capture(query, table, requiresWriter ? table.name : undefined);
	}

	compileInsert(intent: InsertIntent, options?: CompileOptions): CompiledQuery {
		return this.capture(compileSqliteInsert(intent, options));
	}

	private refuseMutation(
		intent: MutationIntent,
		operation: string,
		options?: CompileOptions,
	): never {
		checkSqliteMutation(intent);
		checkSqliteCompileSchema(options?.schemaName);
		return deferredWrite(operation);
	}

	compileInsertFrom: Adapter<DB>['compileInsertFrom'] = (intent, options) =>
		this.refuseMutation(intent, 'INSERT from a query', options);
	compileUpdate: Adapter<DB>['compileUpdate'] = (intent, options) =>
		this.refuseMutation(intent, 'UPDATE', options);
	compileBatchUpdate: Adapter<DB>['compileBatchUpdate'] = (intent, options) =>
		this.refuseMutation(intent, 'Batch UPDATE', options);
	compileDelete: Adapter<DB>['compileDelete'] = (intent, options) =>
		this.refuseMutation(intent, 'DELETE', options);
	compileUpsert: Adapter<DB>['compileUpsert'] = (intent, options) =>
		this.refuseMutation(intent, 'UPSERT', options);
	compileUpsertFrom: Adapter<DB>['compileUpsertFrom'] = (intent, options) =>
		this.refuseMutation(intent, 'UPSERT from a query', options);

	compileRecursive(
		report: RecursivePlanReport,
		_model: ModelIR,
		options?: CompileOptions,
	): never {
		checkSqliteExpressions(report.intent);
		checkSqliteExpressions(report.recursiveFilters);
		checkSqliteCompileSchema(options?.schemaName);
		return deferredRead('Recursive query');
	}

	compileCteQuery(intent: CteQueryIntent, options?: CompileOptions): never {
		checkSqliteExpressions(intent, true);
		checkSqliteCompileSchema(options?.schemaName);
		return deferredRead('Common table expression');
	}

	compileSetOperation(
		intent: SetOperationIntent,
		_model: ModelIR,
		options?: CompileOptions,
	): never {
		checkSqliteExpressions(intent, true);
		checkSqliteCompileSchema(options?.schemaName);
		return deferredRead('Set operation');
	}

	compileSelectExpression(
		expression: ExpressionIntent,
		options?: CompileOptions,
	): never {
		checkSqliteExpressions(expression);
		checkSqliteCompileSchema(options?.schemaName);
		return deferredRead('Standalone SQL expression');
	}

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
			if (!prepared.table) {
				const result = statement.run(prepared.parameters);
				return { rows: [], rowCount: Number(result.changes) };
			}
			statement.setReadBigInts(true);
			statement.setReturnArrays(true);
			const rows = readSqliteRows(
				statement,
				query,
				prepared.table,
				statement.all(prepared.parameters),
			);
			return { rows, rowCount: rows.length };
		};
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
