import type { DatabaseSync } from 'node:sqlite';
import { isUint8Array } from 'node:util/types';
import { InvalidOperationError } from '@dbsp/core';
import {
	assertNqlDefaultFilters,
	compileNqlRead,
	hydratedResultColumns,
	refuseDialectCapabilities,
	SQLITE_CAPABILITIES,
} from '@dbsp/core/internal';
import type {
	Adapter,
	AdapterCapabilities,
	AdapterStreamOptions,
	AdapterTypedStreamOptions,
	AlterColumnOptions,
	BatchUpdateIntent,
	CompiledNqlQuery,
	CompiledQuery,
	CompileOptions,
	CreateIndexOptions,
	CsvExport,
	CsvFormat,
	CsvSource,
	CteQueryIntent,
	DeleteIntent,
	DialectCapabilities,
	DropIndexOptions,
	Dump,
	DumpMeta,
	ExplainReadOptions,
	ExpressionIntent,
	IncludeStrategyDecision,
	IncludeStrategyRequest,
	IndexInfo,
	InsertFromIntent,
	InsertIntent,
	InsertSelectIntent,
	IntrospectionResult,
	ModelIR,
	PinnedConnectionOptions,
	PlanReport,
	RecursivePlanReport,
	SetOperationIntent,
	TransactionOptions,
	TruncateOptions,
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
	UpsertSelectIntent,
} from '@dbsp/types';
import {
	enableCountReads,
	enableCursorReads,
	type IntrospectionOptions,
	issuedValueMark,
	issueValue,
	NQL_BINDING_PRODUCER,
	NQL_COMPILED_READ_PLAN,
	NQL_PROGRAM_STEP,
	type NqlBindingProducer,
} from '@dbsp/types/internal';
import {
	borrowSqliteConnection,
	SqliteConnection,
	type SqliteScope,
} from './connection.js';
import { sqliteNqlCtes } from './nql-bindings.js';
import {
	isNqlBindingWrite,
	prepareSqliteNqlBundle,
	validateSqliteNqlProgram,
} from './nql-read.js';
import {
	compileSqliteCteRead,
	compileSqliteExpression,
	compileSqliteRead,
	deferredRead,
	deferredWrite,
	prepareSqliteNqlSetSources,
	requireSqliteModel,
} from './query.js';
import {
	captureSqliteMutationProjection,
	type SqliteReadProjection,
	sqliteWildcardGuard,
} from './read.js';
import { refuseSqliteSchema } from './refusals.js';
import { generateTableIndex } from './schema/ddl.js';
import { unsupportedSqliteSchemaFeatures } from './schema/feature-admission.js';
import {
	sqliteIntrospectionResult,
	sqliteSchemaTranslation,
} from './schema/introspection-result.js';
import { restoreCatalogueData } from './schema/model-transfer.js';
import { requireMain } from './schema/sql.js';
import type { SqliteTableWrite } from './schema/table-operations.js';
import { compileSqliteSetOperation } from './set-operations.js';
import type {
	SqliteMixedInsert,
	SqliteStatement,
	SqliteStatementResult,
} from './statement.js';
import { streamSqliteRows, validateSqliteStreamOptions } from './stream.js';
import {
	exportSqliteCsv,
	importSqliteCsv,
	sqliteCsvTarget,
} from './transfer.js';
import type { SqliteValue } from './values/encode.js';
import { SqliteWorkerPort } from './worker-port.js';
import {
	compileSqliteWrite,
	preflightSqliteNqlWrite,
	type SqliteWriteScope,
	sqliteNqlSelectWrite,
} from './write.js';

type BoundStatement = {
	readonly kind: 'read' | 'write';
	readonly issuer: symbol;
	readonly parameters: Record<string, SqliteValue>;
	readonly projection?: SqliteReadProjection;
	readonly lockTable?: string;
	readonly atomicWrite?: true;
	readonly savepoint?: true;
	readonly mixedInsert?: ReturnType<typeof compileSqliteWrite>['mixedInsert'];
	readonly matchInput?: SqliteMixedInsert['matchInput'];
};

type EmptyResultColumnsObserver = (columns: readonly string[]) => void;

interface BorrowedSqliteAdapterOptions {
	/** Observe projected column names after every typed statement that returned no rows. */
	readonly onEmptyResultColumns?: EmptyResultColumnsObserver;
}

export interface OwnedSqliteAdapterOptions
	extends BorrowedSqliteAdapterOptions {
	/** Open an existing file without creating a database. */
	readonly existingOnly?: boolean;
	/** Absolute paths to trusted native libraries loaded during worker startup. */
	readonly extensions?: readonly string[];
}

const capabilities: AdapterCapabilities = {
	supportsStreaming: true,
	supportsTransactions: true,
	supportsTransactionOptions: true,
	supportsPinnedConnections: true,
};

const available = { status: 'available' } as const;
const compileOnly = {
	status: 'unavailable',
	reason: 'this SQLite adapter was created without a connection',
	fix: 'Use createSqliteAdapter with a database path or an open connection.',
} as const;

function snapshotBinding(value: unknown, raw = false): SqliteValue {
	if (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'bigint' ||
		(typeof value === 'number' && Number.isFinite(value))
	)
		return value;
	if (isUint8Array(value)) return new Uint8Array(value);
	throw new TypeError(
		raw
			? 'SQLite raw SQL parameters must be null, strings, finite numbers, bigint or Uint8Array values.'
			: 'Expected an encoded SQLite parameter.',
	);
}

class SqliteAdapter<DB> implements Adapter<DB> {
	readonly dbCasing = 'preserve';
	readonly capabilities = capabilities;
	readonly dialectCapabilities = SQLITE_CAPABILITIES;
	readonly schemaTranslation = sqliteSchemaTranslation;
	private readonly issuer = Symbol();

	schemaFeatureAdmission(model: ModelIR, profile?: DialectCapabilities) {
		return {
			adapter: profile?.name ?? SQLITE_CAPABILITIES.name,
			unsupported: unsupportedSqliteSchemaFeatures(model),
		};
	}

	constructor(
		private readonly connection?: SqliteConnection,
		private readonly scope?: SqliteScope,
		private readonly statements = new WeakMap<CompiledQuery, BoundStatement>(),
		private readonly allowRaw = true,
		private readonly onEmptyResultColumns?: EmptyResultColumnsObserver,
	) {
		enableCountReads(this);
		enableCursorReads(this);
	}

	get connectionAvailability() {
		return this.connection ? available : compileOnly;
	}

	executionAvailable(): boolean {
		return this.connection !== undefined;
	}

	private requireConnection(operation = 'execute'): SqliteConnection {
		if (this.connection) return this.connection;
		throw new Error(
			`Cannot ${operation}: ${compileOnly.reason}. ${compileOnly.fix}`,
		);
	}

	private requireNativeSql(): SqliteConnection {
		const connection = this.requireConnection();
		if (!this.allowRaw)
			throw new Error(
				'Native SQL is unavailable in SQLite migration callbacks. Use typed ORM operations.',
			);
		return connection;
	}

	private requireTransfer(
		operation: 'exportCsv' | 'importCsv',
		schema: string,
	): SqliteConnection {
		requireMain({ schema });
		const connection = this.requireConnection(operation);
		if (!this.allowRaw)
			throw new InvalidOperationError(
				operation,
				'a SQLite migration callback cannot run a transfer. Use typed ORM operations.',
			);
		if (this.scope && !this.scope.root)
			throw new InvalidOperationError(
				operation,
				'a pinned connection runs a transfer inside a transaction(). Open one in the callback.',
			);
		return connection;
	}

	get inTransaction(): boolean {
		const { scope } = this;
		return (
			scope?.root !== undefined &&
			scope.open &&
			scope.root.failure === undefined
		);
	}

	getSchemaName(): string {
		return 'main';
	}

	resolveIncludeStrategy(
		request: IncludeStrategyRequest,
	): IncludeStrategyDecision {
		const strategy =
			request.requested?.strategy ??
			request.parent?.strategy ??
			(request.output === 'flat'
				? request.hasPerParentLimit
					? 'lateral'
					: 'join'
				: 'json_agg');
		if (
			strategy === 'lateral' &&
			request.output === 'flat' &&
			!request.hasPerParentLimit &&
			request.parent?.strategy !== 'lateral'
		)
			deferredRead(
				`Flat LATERAL include "${request.relationPath}" without a per-parent limit`,
				'Use a JOIN include for an unbounded flat relation.',
			);
		const equivalentJoin =
			strategy === 'lateral' &&
			request.output === 'nested' &&
			request.relation.cardinality === 'one';
		return {
			strategy: equivalentJoin ? 'join' : strategy,
			...(equivalentJoin && { equivalentTo: 'lateral' as const }),
			reason: request.requested?.reason ?? 'compiler preference',
			alternatives:
				request.relation.cardinality === 'one'
					? ['json_agg', 'join']
					: ['json_agg'],
		};
	}

	private capture<T>(
		query: CompiledQuery<T>,
		statement: Omit<BoundStatement, 'issuer' | 'parameters'>,
	): CompiledQuery<T> {
		const parameters = Object.fromEntries(
			query.parameters.map((value, index) => [
				`$${index + 1}`,
				snapshotBinding(value),
			]),
		);
		this.statements.set(query, {
			...statement,
			issuer: this.issuer,
			parameters,
		});
		return query;
	}

	validateNqlBundle(
		bundle: CompiledNqlQuery,
		options?: CompileOptions,
	): CompiledNqlQuery {
		refuseDialectCapabilities(options);
		return validateSqliteNqlProgram(bundle, options?.model);
	}

	preflightNqlProgramStep(
		original: CompiledNqlQuery,
		options: CompileOptions,
	): void {
		refuseDialectCapabilities(options);
		const model = requireSqliteModel(options);
		const bundle = prepareSqliteNqlBundle(original, model);
		const { mutation } = bundle;
		if (mutation === undefined) {
			this.compileNql(bundle, options);
			return;
		}
		const ctes = sqliteNqlCtes(bundle, model);
		if (isNqlBindingWrite(mutation)) {
			const write = sqliteNqlSelectWrite(
				mutation,
				ctes,
				bundle.bindingOutputSchemas?.get(mutation.source),
				model,
			);
			compileSqliteWrite(write, options, { nqlSource: true });
			return;
		}
		preflightSqliteNqlWrite(mutation, options, ctes);
	}

	compile<T>(
		plan: PlanReport | CompiledNqlQuery,
		options?: CompileOptions,
	): CompiledQuery<T> {
		refuseDialectCapabilities(options);
		if (!('rootTable' in plan)) {
			const model = requireSqliteModel(options);
			const bundle = prepareSqliteNqlBundle(plan, model);
			if (bundle.mutation) {
				const { mutation } = bundle;
				const ctes = sqliteNqlCtes(bundle, model);
				if (isNqlBindingWrite(mutation)) {
					const write = sqliteNqlSelectWrite(
						mutation,
						ctes,
						bundle.bindingOutputSchemas?.get(mutation.source),
						model,
					);
					return this.compileWrite(write, options, {
						nqlSource: true,
					}) as CompiledQuery<T>;
				}
				return this.compileWrite(mutation, options, {
					ctes,
				}) as CompiledQuery<T>;
			}
			return this.compileNql<T>(bundle, options);
		}
		const { query, projection, requiresWriter } = compileSqliteRead<T>(
			plan,
			options,
			true,
		);
		return this.capture(query, {
			kind: 'read',
			projection,
			...(requiresWriter && { lockTable: projection.table.name }),
		});
	}

	private compileNql<T>(
		bundle: CompiledNqlQuery,
		options: CompileOptions | undefined,
	): CompiledQuery<T> {
		const model = requireSqliteModel(options);
		assertNqlDefaultFilters(
			bundle,
			model,
			options?.defaultFilters,
			this.dialectCapabilities,
		);
		const bindings = sqliteNqlCtes(bundle, model);
		if (bundle.setOperation) {
			const sources = prepareSqliteNqlSetSources<T>(bindings, this, {
				...options,
				model,
			});
			const { query, projection } = compileSqliteSetOperation<T>(
				bundle.setOperation,
				model,
				this,
				options,
				sources,
			);
			return this.capture(query, { kind: 'read', projection });
		}
		const outer = bundle.cteQuery?.query ?? bundle.query;
		if (outer === undefined) throw new Error('Missing SQLite NQL read.');
		const programStep = issuedValueMark(bundle, NQL_PROGRAM_STEP) !== undefined;
		if (bundle.cteQuery || bindings.length) {
			const { query, projection, plan } = compileSqliteCteRead<T>(
				{
					kind: 'cteQuery',
					ctes: [...bindings, ...(bundle.cteQuery?.ctes ?? [])],
					query: outer,
				},
				this,
				options,
				true,
				bundle.cteQuery ? undefined : bundle.bindingOutputSchemas,
			);
			this.capture(query, { kind: 'read', projection });
			return programStep || plan.execution?.rootRange.source === 'local'
				? issueValue(query, NQL_COMPILED_READ_PLAN, plan)
				: query;
		}
		const { compiled, planReport } = compileNqlRead<T>(
			{ query: outer },
			model,
			this,
			options,
		);
		if (!compiled)
			throw new Error('SQLite NQL did not produce a compiled read.');
		return programStep
			? issueValue(compiled, NQL_COMPILED_READ_PLAN, planReport)
			: compiled;
	}

	private compileWrite(
		intent: Parameters<typeof compileSqliteWrite>[0],
		options?: CompileOptions,
		scope?: SqliteWriteScope,
	): CompiledQuery {
		refuseDialectCapabilities(options);
		const { query, projection, mixedInsert } = compileSqliteWrite(
			intent,
			options,
			scope,
		);
		if (mixedInsert) {
			return this.capture(query, {
				kind: 'write',
				mixedInsert,
				...(query.answers?.includes('matchInput') && {
					matchInput: intent.type === 'insert' ? 'inserted' : 'maybe skipped',
				}),
				...(projection && {
					projection: captureSqliteMutationProjection(projection),
				}),
			});
		}
		const singleInsert = intent.type === 'insert' && intent.values.length === 1;
		return this.capture(query, {
			kind: 'write',
			...(projection && { projection, atomicWrite: true }),
			...(!projection && !singleInsert && { savepoint: true }),
		});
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
	compileInsertSelect(
		intent: InsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileUpsertSelect(
		intent: UpsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileInsertFrom(
		_intent: InsertFromIntent,
		options?: CompileOptions,
	): CompiledQuery {
		refuseDialectCapabilities(options);
		return deferredWrite('INSERT from a query');
	}
	compileBatchUpdate(
		intent: BatchUpdateIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return this.compileWrite(intent, options);
	}
	compileUpsertFrom(
		_intent: UpsertFromIntent,
		options?: CompileOptions,
	): CompiledQuery {
		refuseDialectCapabilities(options);
		return deferredWrite('UPSERT from a query');
	}
	compileRecursive<T>(
		_report: RecursivePlanReport,
		_model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T> {
		refuseDialectCapabilities(options);
		return deferredRead('Recursive query');
	}
	compileCteQuery<T>(
		intent: CteQueryIntent,
		options?: CompileOptions,
	): CompiledQuery<T> {
		refuseDialectCapabilities(options);
		const { query, projection } = compileSqliteCteRead<T>(
			intent,
			this,
			options,
		);
		return this.capture(query, { kind: 'read', projection });
	}
	compileSetOperation<T>(
		intent: SetOperationIntent,
		model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T> {
		refuseDialectCapabilities(options);
		const { query, projection } = compileSqliteSetOperation<T>(
			intent,
			model,
			this,
			options,
		);
		return this.capture(query, { kind: 'read', projection });
	}
	compileSelectExpression<T>(
		expression: ExpressionIntent,
		options?: CompileOptions,
	): CompiledQuery<T> {
		refuseDialectCapabilities(options);
		const { query, projection } = compileSqliteExpression<T>(
			expression,
			options,
		);
		return this.capture(query, { kind: 'read', projection });
	}

	createDump(plan: PlanReport, query: CompiledQuery, meta?: DumpMeta): Dump {
		return {
			plan: query.hydrationPlan ?? plan,
			sql: query.sql,
			params: query.parameters,
			...(meta && { meta }),
		};
	}

	private async run<T>(
		query: CompiledQuery<T>,
	): Promise<{ rows: T[]; rowCount: number }> {
		const connection = this.requireConnection();
		const prepared = this.statements.get(query);
		if (!prepared)
			return connection.execute(this.scope, () =>
				deferredWrite('Execution of SQL compiled outside this adapter'),
			);
		const producer = issuedValueMark(query, NQL_BINDING_PRODUCER) as
			| NqlBindingProducer
			| undefined;
		const observeColumns = this.onEmptyResultColumns;
		const options =
			producer || observeColumns
				? {
						...prepared,
						...(producer && { bindingColumns: producer.schema.columns }),
						...(observeColumns && { captureEmptyResultColumns: true as const }),
					}
				: prepared;
		let statement: SqliteStatement;
		if (prepared.mixedInsert) {
			let parameterIndex = 0;
			const steps = prepared.mixedInsert.map(({ sql, parameterCount }) => {
				const parameters: Record<string, SqliteValue> = {};
				for (let index = 0; index < parameterCount; index++) {
					const key = `$${++parameterIndex}`;
					parameters[key] = prepared.parameters[key]!;
				}
				return { sql, parameters };
			});
			statement = {
				kind: 'mixed-insert',
				sql: query.sql,
				steps,
				...(prepared.matchInput && { matchInput: prepared.matchInput }),
				...(prepared.projection && { projection: prepared.projection }),
			};
		} else {
			const wildcardGuard =
				prepared.projection && sqliteWildcardGuard(prepared.projection);
			statement = {
				kind: 'compiled',
				sql: query.sql,
				parameters: prepared.parameters,
				rows: prepared.projection !== undefined,
				...(prepared.savepoint && { savepoint: true }),
				...(wildcardGuard && { wildcardGuard }),
				...(prepared.projection?.usesVectorDistances && {
					usesVectorDistances: true,
				}),
			};
		}
		const execution = connection.runStatement<T>(
			this.scope,
			statement,
			options,
		);
		if (!observeColumns) return execution;
		const { rows, rowCount, columns } = await execution;
		if (rows.length === 0)
			observeColumns(
				hydratedResultColumns(
					columns ?? [],
					query.hydrationPlan?.includePayloads ?? [],
				),
			);
		return { rows, rowCount };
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

	validateStreamOptions(options: AdapterTypedStreamOptions | undefined): void {
		validateSqliteStreamOptions(options);
	}

	stream<T>(
		query: CompiledQuery<T>,
		options?: AdapterTypedStreamOptions,
	): AsyncIterableIterator<T> {
		this.validateStreamOptions(options);
		const connection = this.requireConnection();
		const prepared = this.statements.get(query);
		if (
			prepared?.kind !== 'read' ||
			prepared.issuer !== this.issuer ||
			!prepared.projection
		)
			throw new Error(
				'SQLite stream() requires a read compiled by this adapter.',
			);
		if (
			prepared.projection.outputs.some(
				(output) => output.kind === 'value' && output.included?.privateFields,
			)
		)
			throw new Error('Use all() or first() with a recursive SQLite include.');
		const wildcardGuard = sqliteWildcardGuard(prepared.projection);
		return streamSqliteRows<T>(
			connection,
			this.scope,
			{
				sql: query.sql,
				parameters: prepared.parameters,
				...(wildcardGuard && { wildcardGuard }),
				...(prepared.projection.usesVectorDistances && {
					usesVectorDistances: true,
				}),
			},
			prepared.projection,
			prepared.lockTable,
			options,
		);
	}

	/** Read the caller's SELECT row by row, with the values that `executeRaw()` gives. */
	streamRaw<T = unknown>(
		sql: string,
		parameters: readonly unknown[] = [],
		options?: AdapterStreamOptions,
	): AsyncIterableIterator<T> {
		validateSqliteStreamOptions(options);
		return streamSqliteRows<T>(
			this.requireNativeSql(),
			this.scope,
			{
				sql,
				parameters: {},
				raw: Array.from(parameters, (value) => snapshotBinding(value, true)),
			},
			undefined,
			undefined,
			options,
		);
	}

	async executeRaw<T>(
		sql: string,
		parameters: readonly unknown[] = [],
	): Promise<T[]> {
		return (await this.runRaw<T>(sql, parameters)).rows;
	}

	executeRawStatement<T>(
		sql: string,
		parameters: readonly unknown[] = [],
	): Promise<SqliteStatementResult<T>> {
		return this.runRaw<T>(sql, parameters, true);
	}

	private runRaw<T>(
		sql: string,
		parameters: readonly unknown[],
		describe?: true,
	): Promise<SqliteStatementResult<T>> {
		const connection = this.requireNativeSql();
		return connection.runStatement<T>(this.scope, {
			kind: 'raw',
			sql,
			...(describe && { describe }),
			parameters: Array.from(parameters, (value) =>
				snapshotBinding(value, true),
			),
		});
	}

	async executeDDL(sql: string): Promise<void> {
		await this.requireNativeSql().runStatement(this.scope, {
			kind: 'ddl',
			sql,
		});
	}

	async explain(
		query: CompiledQuery,
		{ analyze, format = 'text' }: ExplainReadOptions = {},
	): Promise<unknown> {
		const connection = this.requireConnection();
		if (analyze === true)
			throw new Error(
				'SQLite explain() only plans the read. Omit analyze: true.',
			);
		if (format !== 'text' && format !== 'json')
			throw new Error("SQLite explain() requires format 'text' or 'json'.");
		const prepared = this.statements.get(query);
		if (prepared?.kind !== 'read' || prepared.issuer !== this.issuer)
			throw new Error(
				'SQLite explain() requires a read compiled by this adapter.',
			);
		const { rows } = await connection.runStatement<{ detail: string }>(
			this.scope,
			{
				kind: 'plan',
				sql: `EXPLAIN QUERY PLAN ${query.sql}`,
				parameters: prepared.parameters,
				...(prepared.projection?.usesVectorDistances && {
					usesVectorDistances: true,
				}),
			},
		);
		return format === 'json'
			? rows
			: rows.map(({ detail }) => detail).join('\n');
	}

	async introspect(
		options: IntrospectionOptions = {},
	): Promise<IntrospectionResult> {
		requireMain(options);
		const connection = this.requireConnection();
		const catalogue = await connection.execute(this.scope, () =>
			connection.port.call('catalogue', { omitMigrationReceipts: true }),
		);
		return sqliteIntrospectionResult(restoreCatalogueData(catalogue), options);
	}

	generateCreateIndex(
		table: string,
		schema: string,
		options: CreateIndexOptions,
	): string {
		return generateTableIndex(table, schema, options);
	}

	generateVacuum(): never {
		throw new Error(
			'Use executeRaw() with VACUUM for SQLite maintenance or ANALYZE for statistics.',
		);
	}

	async listIndexes(
		table: string,
		schema = 'main',
		options?: { namePattern?: string },
	): Promise<IndexInfo[]> {
		requireMain({ schema });
		const connection = this.requireConnection();
		const pattern = options?.namePattern;
		return connection.execute(this.scope, () =>
			connection.port.call('tableIndexes', table, pattern),
		);
	}

	async indexExists(
		name: string,
		table: string,
		schema = 'main',
	): Promise<boolean> {
		requireMain({ schema });
		const connection = this.requireConnection();
		return connection.execute(this.scope, () =>
			connection.port.call('indexExists', table, name),
		);
	}

	async storageSize(table: string, schema = 'main'): Promise<number> {
		requireMain({ schema });
		const connection = this.requireConnection();
		return connection.execute(this.scope, () =>
			connection.port.call('storageSize', table),
		);
	}

	exportCsv(
		table: string,
		schemaName: string,
		format: CsvFormat,
		model: ModelIR,
	): CsvExport {
		return exportSqliteCsv(this.scope, () => ({
			connection: this.requireTransfer('exportCsv', schemaName),
			target: sqliteCsvTarget(table, model, format),
		}));
	}

	importCsv(
		table: string,
		schemaName: string,
		source: CsvSource,
		format: CsvFormat,
		model: ModelIR,
	): Promise<number> {
		const imported = (async () =>
			importSqliteCsv(
				this.requireTransfer('importCsv', schemaName),
				this.scope,
				sqliteCsvTarget(table, model, format),
				source,
				// The scope that ended reports an import that nobody awaits.
				() => void imported.catch(() => undefined),
			))();
		return imported;
	}

	private async checkedTableWrite(action: SqliteTableWrite): Promise<void> {
		const connection = this.requireNativeSql();
		return connection.atomically(this.scope, undefined, (scope) =>
			connection.execute(scope, () =>
				connection.port.call('tableWrite', action),
			),
		);
	}

	async dropIndex(
		index: string | IndexInfo,
		schema: string,
		options?: DropIndexOptions,
		table?: string,
	): Promise<void> {
		requireMain({ schema });
		if (options?.cascade || options?.concurrently)
			throw new Error(
				'SQLite DROP INDEX does not support CASCADE or CONCURRENTLY.',
			);
		await this.checkedTableWrite({
			kind: 'drop-index',
			index: typeof index === 'string' ? index : { ...index },
			...(table !== undefined && { table }),
			ifExists: options?.ifExists === true,
		});
	}

	async truncateTable(
		table: string,
		schema: string,
		options?: TruncateOptions,
	): Promise<void> {
		requireMain({ schema });
		if (options?.cascade)
			throw new Error('Use an explicit DELETE for cascading SQLite changes.');
		await this.checkedTableWrite({
			kind: 'truncate',
			table,
			restartIdentity: options?.restartIdentity === true,
		});
	}

	async alterTableColumn(
		table: string,
		schema: string,
		column: string,
		options: AlterColumnOptions,
	): Promise<void> {
		requireMain({ schema });
		const { setNotNull } = options;
		if (
			typeof setNotNull !== 'boolean' ||
			options.type !== undefined ||
			options.using !== undefined ||
			'setDefault' in options ||
			options.dropDefault
		)
			throw new Error(
				'SQLite alterColumn() supports setNotNull. Use migrateSqlite() for other changes.',
			);
		await this.checkedTableWrite({
			kind: 'nullability',
			table,
			column,
			notNull: setNotNull,
		});
	}

	// Not async: the promise of the connection tells whether the callback awaits it.
	transaction<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: TransactionOptions,
	): Promise<T> {
		let connection: SqliteConnection;
		try {
			connection = this.requireConnection();
		} catch (error) {
			return Promise.reject(error);
		}
		return connection.transaction(this.scope, options, (scope) =>
			fn(this.inScope(connection, scope)),
		);
	}

	withPinnedConnection<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: PinnedConnectionOptions,
	): Promise<T> {
		let connection: SqliteConnection;
		try {
			connection = this.requireConnection('withPinnedConnection');
			if (options?.signal !== undefined)
				throw new InvalidOperationError(
					'withPinnedConnection',
					'signal needs a connection that can be taken back from the callback. This adapter has one connection: check the signal in the callback.',
				);
		} catch (error) {
			return Promise.reject(error);
		}
		return connection.pinned(this.scope, (scope) =>
			fn(this.inScope(connection, scope)),
		);
	}

	private inScope(
		connection: SqliteConnection,
		scope: SqliteScope,
	): SqliteAdapter<DB> {
		return new SqliteAdapter<DB>(
			connection,
			scope,
			this.statements,
			this.allowRaw,
			this.onEmptyResultColumns,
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

type ConnectedSqliteAdapter<DB> = Adapter<DB> & {
	executeDDL(sql: string): Promise<void>;
	streamRaw: NonNullable<Adapter<DB>['streamRaw']>;
};

export interface OwnedSqliteAdapter<DB = unknown>
	extends ConnectedSqliteAdapter<DB> {
	close(): Promise<void>;
	/** Execute one native statement and report its observed result columns. */
	executeRawStatement<T>(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<SqliteStatementResult<T>>;
}

const ownedConnections = new WeakMap<object, SqliteConnection>();

export function ownedSqliteConnection<DB>(
	adapter: OwnedSqliteAdapter<DB>,
): SqliteConnection {
	const connection = ownedConnections.get(adapter);
	if (!connection) throw new TypeError('Expected an owned SQLite adapter.');
	return connection;
}

/** Create an adapter with a connection owned by a SQLite worker. */
export function createSqliteAdapter<DB = unknown>(
	path: string,
	options?: OwnedSqliteAdapterOptions,
): OwnedSqliteAdapter<DB>;
/** Create an adapter that borrows an open database from its caller. */
export function createSqliteAdapter<DB = unknown>(
	database: DatabaseSync,
	options?: BorrowedSqliteAdapterOptions,
): ConnectedSqliteAdapter<DB>;
export function createSqliteAdapter<DB = unknown>(
	database: DatabaseSync | string,
	options?: OwnedSqliteAdapterOptions,
): ConnectedSqliteAdapter<DB> | OwnedSqliteAdapter<DB> {
	if (typeof database !== 'string') {
		if (options?.extensions !== undefined)
			throw new TypeError(
				'Load SQLite extensions on the borrowed connection before passing it to the adapter.',
			);
		return new SqliteAdapter<DB>(
			borrowSqliteConnection(database),
			undefined,
			undefined,
			true,
			options?.onEmptyResultColumns,
		);
	}
	const connection = new SqliteConnection(
		new SqliteWorkerPort(database, options?.extensions, options?.existingOnly),
	);
	const adapter = Object.assign(
		new SqliteAdapter<DB>(
			connection,
			undefined,
			undefined,
			true,
			options?.onEmptyResultColumns,
		),
		{ close: () => connection.close() },
	);
	ownedConnections.set(adapter, connection);
	return adapter;
}

/** Create a SQLite compiler without borrowing or opening a database. */
export function createSqliteCompileOnlyAdapter<DB = unknown>(): Adapter<DB> {
	return new SqliteAdapter<DB>();
}

/** Use the ordinary ORM adapter within an already admitted SQLite transaction. */
export function createScopedSqliteAdapter<DB = unknown>(
	connection: SqliteConnection,
	scope: SqliteScope,
): Adapter<DB> {
	return new SqliteAdapter<DB>(connection, scope, undefined, false);
}
