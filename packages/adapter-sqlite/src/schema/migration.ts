import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
	createOrm,
	type OrmOf,
	type Schema,
	type SchemaDefinition,
} from '@dbsp/core';
import { copyDefaultFilters } from '@dbsp/core/internal';
import type { ModelIR } from '@dbsp/types';
import {
	createScopedSqliteAdapter,
	type OwnedSqliteAdapter,
	ownedSqliteConnection,
} from '../adapter.js';
import {
	borrowSqliteConnection,
	SqliteMigrationCommitted,
	type SqliteScope,
} from '../connection.js';
import type { SqlitePort } from '../driver.js';
import { schemaStatements } from './ddl.js';
import {
	type NativePlan,
	publicDdlStep,
	RECEIPT_TABLE,
} from './migration-plan.js';
import { migrationReversal } from './migration-reversal.js';
import {
	applyApplicationSteps,
	planApplicationSteps,
} from './migration-steps.js';
import {
	type SqliteMigrateApplicationStep,
	type SqliteMigrateCheckResult,
	type SqliteMigrateOptions,
	type SqliteMigrateProgram,
	SqliteMigrateRefusalError,
	type SqliteMigrateResult,
} from './migration-types.js';
import { captureModelData, restoreModelData } from './model-transfer.js';
import { quoteIdentifier, sqliteName } from './sql.js';

const OPTION_KEYS = new Set([
	'mode',
	'lockTimeoutMs',
	'acceptedPlanDigest',
	'allowDropTables',
	'allowDropColumns',
]);
const PROGRAM_KEYS = new Set(['schema', 'reverses', 'steps']);

function invalid(message: string): never {
	throw new SqliteMigrateRefusalError('invalid-options', message);
}

function removalName(
	name: string,
	option: 'allowDropTables' | 'allowDropColumns',
): string {
	try {
		quoteIdentifier(name);
	} catch (cause) {
		throw new SqliteMigrateRefusalError(
			'invalid-options',
			`Invalid SQLite removal name ${JSON.stringify(name)} in ${option}.`,
			undefined,
			{ cause },
		);
	}
	return name;
}

function admitKeys<T extends object>(
	value: T,
	keys: ReadonlySet<string>,
	argument: string,
): void {
	if (value === null || typeof value !== 'object' || Array.isArray(value))
		invalid(`SQLite migration ${argument} must be an object.`);
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== 'string' || !keys.has(key))
			invalid(
				`Unknown SQLite migration ${argument} field ${JSON.stringify(String(key))}.`,
			);
	}
}

function admitOptions(options: SqliteMigrateOptions): SqliteMigrateOptions {
	admitKeys(options, OPTION_KEYS, 'option');
	const {
		mode,
		lockTimeoutMs,
		acceptedPlanDigest,
		allowDropTables,
		allowDropColumns,
	} = options;
	if (mode !== undefined && mode !== 'check' && mode !== 'apply')
		invalid('SQLite migration mode must be check or apply.');
	if (
		lockTimeoutMs !== undefined &&
		(!Number.isInteger(lockTimeoutMs) ||
			lockTimeoutMs < 0 ||
			lockTimeoutMs > 2147483647)
	)
		invalid('SQLite lockTimeoutMs must be a nonnegative 32-bit integer.');
	if (
		acceptedPlanDigest !== undefined &&
		(typeof acceptedPlanDigest !== 'string' ||
			!/^[a-f0-9]{64}$/.test(acceptedPlanDigest))
	)
		invalid('SQLite acceptedPlanDigest must be the digest returned by check.');
	if (
		allowDropTables !== undefined &&
		(!Array.isArray(allowDropTables) ||
			allowDropTables.some((name) => typeof name !== 'string'))
	)
		invalid('SQLite allowDropTables must be a list of physical table names.');
	if (
		allowDropColumns !== undefined &&
		(!Array.isArray(allowDropColumns) ||
			allowDropColumns.some(
				(item) =>
					!item ||
					typeof item.table !== 'string' ||
					typeof item.column !== 'string',
			))
	)
		invalid(
			'SQLite allowDropColumns must be a list of table and column names.',
		);
	const tables = Array.from(allowDropTables ?? [], (name) =>
		removalName(name, 'allowDropTables'),
	);
	const columns = Array.from(allowDropColumns ?? [], ({ table, column }) => ({
		table: removalName(table, 'allowDropColumns'),
		column: removalName(column, 'allowDropColumns'),
	}));
	if (
		new Set(tables.map(sqliteName)).size !== tables.length ||
		new Set(
			columns.map(({ table, column }) =>
				JSON.stringify([sqliteName(table), sqliteName(column)]),
			),
		).size !== columns.length
	)
		invalid('SQLite removal names must be distinct.');
	return {
		...(mode !== undefined && { mode }),
		...(lockTimeoutMs !== undefined && { lockTimeoutMs }),
		...(acceptedPlanDigest !== undefined && { acceptedPlanDigest }),
		allowDropTables: tables,
		allowDropColumns: columns,
	};
}

function admitSteps<T extends SchemaDefinition>(
	steps: readonly SqliteMigrateApplicationStep<T>[] | undefined,
): SqliteMigrateApplicationStep<T>[] {
	if (steps !== undefined && !Array.isArray(steps))
		invalid('SQLite migration steps must be an array.');
	const ids = new Set<string>();
	return Array.from(steps ?? [], (step) => {
		if (
			!step ||
			typeof step.id !== 'string' ||
			!step.id.trim() ||
			typeof step.digest !== 'string' ||
			!step.digest.trim() ||
			(step.phase !== 'before-generated-ddl' &&
				step.phase !== 'after-generated-ddl') ||
			typeof step.apply !== 'function' ||
			(step.kind !== 'once' &&
				(step.kind !== 'assert' || typeof step.inspect !== 'function'))
		)
			invalid(
				'SQLite application steps need an ID, digest, valid phase and callbacks.',
			);
		const { id, digest, phase, apply, kind } = step;
		if (ids.has(id))
			invalid(`Duplicate SQLite application step ${JSON.stringify(id)}.`);
		ids.add(id);
		return kind === 'assert'
			? { id, digest, phase, apply, kind, inspect: step.inspect }
			: { id, digest, phase, apply, kind };
	});
}

function planDigest<T extends SchemaDefinition>(
	ddl: ReturnType<typeof schemaStatements>,
	plan: Pick<NativePlan, 'ordinary' | 'removals'>,
	steps: readonly SqliteMigrateApplicationStep<T>[],
	warnings: readonly string[],
): string {
	const target = [...ddl.tables.values(), ...ddl.indexes.values()].sort();
	const operations = [...plan.ordinary, ...plan.removals].map(publicDdlStep);
	const declarations = steps.map(({ phase, kind, id, digest }) => [
		phase,
		kind,
		id,
		digest,
	]);
	return createHash('sha256')
		.update(
			JSON.stringify([
				1,
				target,
				operations,
				declarations,
				...(warnings.length ? [warnings] : []),
			]),
		)
		.digest('hex');
}

async function guardApplicationWrites(
	port: SqlitePort,
	writable: ReadonlySet<string>,
	apply: () => Promise<void>,
): Promise<void> {
	const guard = await port.call('installMigrationGuard', writable);
	if (!guard) return apply();
	let failure: { error: unknown } | undefined;
	try {
		await apply();
	} catch (error) {
		failure = { error };
	}
	if (port.failure) throw port.failure;
	try {
		await port.call('removeMigrationGuard', guard);
	} catch (cleanup) {
		if (failure)
			throw new AggregateError(
				[failure.error, cleanup],
				'SQLite foreign-key guard cleanup failed.',
			);
		throw cleanup;
	}
	if (failure) throw failure.error;
}

type MigrationDatabase = DatabaseSync | OwnedSqliteAdapter;

export function migrateSqlite<T extends SchemaDefinition>(
	database: MigrationDatabase,
	program: SqliteMigrateProgram<T>,
	options: SqliteMigrateOptions & { readonly mode: 'check' },
): Promise<SqliteMigrateCheckResult>;
export function migrateSqlite<T extends SchemaDefinition>(
	database: MigrationDatabase,
	program: SqliteMigrateProgram<T>,
	options?: SqliteMigrateOptions & { readonly mode?: 'apply' },
): Promise<SqliteMigrateResult>;
export function migrateSqlite<T extends SchemaDefinition>(
	database: MigrationDatabase,
	program: SqliteMigrateProgram<T>,
	options?: SqliteMigrateOptions,
): Promise<SqliteMigrateCheckResult | SqliteMigrateResult>;
export async function migrateSqlite<T extends SchemaDefinition>(
	database: MigrationDatabase,
	program: SqliteMigrateProgram<T>,
	options: SqliteMigrateOptions = {},
): Promise<SqliteMigrateCheckResult | SqliteMigrateResult> {
	admitKeys(program, PROGRAM_KEYS, 'program');
	const admitted = admitOptions(options);
	const steps = admitSteps(program.steps);
	if (!program.schema?.model || 'sqlite' in program.schema.model)
		invalid('SQLite migration program requires a schema() definition.');
	const modelData = captureModelData(program.schema.model);
	const model: ModelIR = restoreModelData(modelData);
	const { reverses } = program;
	if (
		reverses !== undefined &&
		(!(reverses?.model?.tables instanceof Map) || 'sqlite' in reverses.model)
	)
		invalid('SQLite migration reverses requires a schema() definition.');
	const reversal =
		reverses &&
		migrationReversal(
			model,
			restoreModelData(captureModelData(reverses.model)),
			admitted,
		);
	const nativeOptions = reversal
		? { ...admitted, reverseRemovals: reversal.removals }
		: admitted;
	if (
		[...model.tables.values()].some(
			({ name }) => sqliteName(name) === RECEIPT_TABLE,
		) ||
		Array.from(model.externalTables ?? [], sqliteName).includes(RECEIPT_TABLE)
	)
		invalid(
			`SQLite ${quoteIdentifier(RECEIPT_TABLE)} is reserved for migration receipts.`,
		);
	let ddl: ReturnType<typeof schemaStatements>;
	try {
		ddl = schemaStatements(model);
	} catch (cause) {
		throw new SqliteMigrateRefusalError(
			'unsupported-change',
			cause instanceof Error ? cause.message : String(cause),
			undefined,
			{ cause },
		);
	}
	if (ddl.indexes.has(RECEIPT_TABLE))
		invalid(
			`SQLite ${quoteIdentifier(RECEIPT_TABLE)} is reserved for migration receipts.`,
		);
	const before = steps.filter(({ phase }) => phase === 'before-generated-ddl');
	const after = steps.filter(({ phase }) => phase === 'after-generated-ddl');
	const declarations = steps.map(({ id, digest }) => ({ id, digest }));
	const writableTables = new Set(Array.from(model.tables.keys(), sqliteName));
	const check = admitted.mode === 'check';
	const {
		tables: _liveTableReferences,
		defaultFilters,
		...sourceSchema
	} = program.schema;
	// Let createOrm build the table references from the captured model.
	const schema = {
		...sourceSchema,
		model,
		...(defaultFilters && {
			defaultFilters: copyDefaultFilters(defaultFilters),
		}),
	} as Schema<T>;
	let activePort: SqlitePort | undefined;
	try {
		const connection =
			database instanceof DatabaseSync
				? borrowSqliteConnection(database)
				: ownedSqliteConnection(database);
		const { port } = connection;
		activePort = port;
		const switchMode = Symbol();
		const run = async (
			scope: SqliteScope,
			rebuilding: boolean,
		): Promise<
			SqliteMigrateCheckResult | SqliteMigrateResult | typeof switchMode
		> => {
			const tx = createOrm<T>({
				schema,
				adapter: createScopedSqliteAdapter(connection, scope),
				unsupportedFeatures: 'ignore',
			}) as OrmOf<T>;
			const execute = <Result>(statement: () => Promise<Result>) =>
				connection.execute(scope, statement);
			const readPlan = () =>
				execute(() =>
					port.call(
						'migrationPlan',
						modelData,
						ddl,
						nativeOptions,
						rebuilding,
						steps.length > 0,
					),
				);
			try {
				const plan = await readPlan();
				if (!check && plan.needsRebuild !== rebuilding) return switchMode;
				const { unmanagedTables, ordinary, removals } = plan;
				const warnings = reversal?.warnings([...ordinary, ...removals]) ?? [];
				const digest = () =>
					planDigest(ddl, plan, [...before, ...after], warnings);
				const receipts = new Set(
					await execute(() =>
						port.call('startMigrationReceipts', declarations),
					),
				);
				if (check) {
					const early = await planApplicationSteps(
						port,
						tx,
						receipts,
						before,
						false,
					);
					const late = await planApplicationSteps(
						port,
						tx,
						receipts,
						after,
						early.length > 0 || ordinary.length > 0,
					);
					const pending = [
						...early,
						...ordinary.map(publicDdlStep),
						...late,
						...removals.map(publicDdlStep),
					];
					return pending.length === 0
						? { kind: 'no-drift', unmanagedTables }
						: {
								kind: 'would-apply',
								unmanagedTables,
								steps: pending,
								...(warnings.length > 0 && { warnings }),
								planDigest: digest(),
							};
				}
				const rounded = [...ordinary, ...removals].flatMap(({ losses = [] }) =>
					losses
						.filter(({ type }) => type === 'values')
						.map(
							({ table, name }) =>
								`${quoteIdentifier(table)}.${quoteIdentifier(name)}`,
						),
				);
				if (
					(removals.length || rounded.length || warnings.length) &&
					admitted.acceptedPlanDigest !== digest()
				) {
					const effects = [
						...(removals.length ? ['removes data'] : []),
						...(rounded.length
							? [`rounds the decimals of ${rounded.join(', ')}`]
							: []),
						...(warnings.length
							? ['has rollback warnings about unrecoverable data']
							: []),
					];
					throw new SqliteMigrateRefusalError(
						'destructive-plan-not-accepted',
						`This SQLite migration ${effects.join(' and ')}. Run in check mode and pass its current planDigest as acceptedPlanDigest.`,
					);
				}
				let writeAdmitted = false;
				const beforeWrite = async () => {
					if (writeAdmitted) return;
					await execute(() => port.call('checkMigrationWrite', rebuilding));
					writeAdmitted = true;
				};
				const writeReceipt = async ({
					id,
					digest,
				}: SqliteMigrateApplicationStep<T>) => {
					await execute(() =>
						port.call('writeMigrationReceipt', { id, digest }),
					);
					receipts.add(id);
				};
				const writeOptions = {
					beforeWrite,
					writeReceipt,
					...(rebuilding && {
						guardWrites: (apply: () => Promise<void>) =>
							guardApplicationWrites(port, writableTables, apply),
					}),
				};
				const applied = await applyApplicationSteps(
					port,
					tx,
					receipts,
					before,
					writeOptions,
				);
				const apply = async (changes: NativePlan['ordinary']) => {
					for (const step of changes) {
						await beforeWrite();
						await execute(() => port.call('applyMigrationStep', step));
						const names = [
							step.table,
							...[step.column ?? step.object].filter(
								(name) => name !== undefined,
							),
						];
						const address = names
							.map((name) =>
								/^[\w]+$/.test(name) ? name : quoteIdentifier(name),
							)
							.join('.');
						applied.push(`${step.kind}:${address}`);
					}
				};
				await apply(ordinary);
				applied.push(
					...(await applyApplicationSteps(
						port,
						tx,
						receipts,
						after,
						writeOptions,
					)),
				);
				await apply(removals);
				if (applied.length === 0)
					return { kind: 'no-drift', unmanagedTables, applied };
				const remaining = await readPlan();
				const unverified = remaining.ordinary[0] ?? remaining.removals[0];
				if (unverified)
					throw new SqliteMigrateRefusalError(
						'migration-failed',
						`Could not verify SQLite ${unverified.kind} on ${quoteIdentifier(unverified.table)} before commit.`,
						{
							table: unverified.table,
							object: unverified.column ?? unverified.object,
						},
					);
				await execute(() => port.call('verifyMigration', rebuilding));
				return { kind: 'applied', unmanagedTables, applied };
			} finally {
				if (!port.failure) await port.call('clearMigration');
			}
		};
		if (check)
			return await connection.transaction(
				undefined,
				{ readOnly: true },
				async (scope) => {
					const result = await run(scope, false);
					if (result === switchMode)
						throw new Error('SQLite preview selected a write mode.');
					return result;
				},
			);
		return await connection.migrationWriter(
			admitted.lockTimeoutMs ?? 5000,
			async (scope, rebuilding) => {
				const result = await run(scope, rebuilding);
				return result === switchMode ? { switchMode: true } : { result };
			},
		);
	} catch (cause) {
		if (cause instanceof SqliteMigrationCommitted)
			throw new SqliteMigrateRefusalError(
				'migration-committed-cleanup-failed',
				cause.message,
				undefined,
				{ cause },
			);
		if (activePort?.failure) throw activePort.failure;
		if (cause instanceof SqliteMigrateRefusalError) throw cause;
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			`SQLite migration failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			undefined,
			{ cause },
		);
	}
}
