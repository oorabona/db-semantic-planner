import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
	createOrm,
	ModelIRImpl,
	type OrmOf,
	type Schema,
	type SchemaDefinition,
} from '@dbsp/core';
import {
	copyDefaultFilters,
	readForeignKeyName,
	recordForeignKeyName,
} from '@dbsp/core/internal';
import type { ModelIR } from '@dbsp/types';
import { createScopedSqliteAdapter } from '../adapter.js';
import { borrowSqliteConnection, type SqliteScope } from '../connection.js';
import { schemaStatements } from './ddl.js';
import {
	executeNativeStep,
	type NativePlan,
	planNativeMigration,
	publicDdlStep,
	RECEIPT_TABLE,
} from './migration-plan.js';
import {
	applyApplicationSteps,
	migrationReceipts,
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
import { guardApplicationWrites } from './rebuild-foreign-keys.js';
import { quoteIdentifier, sqliteName } from './sql.js';

const OPTION_KEYS = new Set([
	'mode',
	'lockTimeoutMs',
	'acceptedPlanDigest',
	'allowDropTables',
	'allowDropColumns',
]);
const PROGRAM_KEYS = new Set(['schema', 'steps']);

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

function captureModel(model: ModelIR): ModelIR {
	const tables = new Map(
		Array.from(model.tables, ([name, { foreignKeys, ...table }]) => {
			const copy = foreignKeys.map((key) =>
				recordForeignKeyName(structuredClone(key), readForeignKeyName(key)),
			);
			return [name, { ...structuredClone(table), foreignKeys: copy }];
		}),
	);
	return new ModelIRImpl(
		tables,
		structuredClone(new Map(model.relations)),
		model.enums && structuredClone(new Map(model.enums)),
		structuredClone(model.extensions),
		model.sequences && structuredClone(new Map(model.sequences)),
		model.externalTables,
		structuredClone(model.boundTo),
	);
}

function planDigest<T extends SchemaDefinition>(
	ddl: ReturnType<typeof schemaStatements>,
	plan: NativePlan,
	steps: readonly SqliteMigrateApplicationStep<T>[],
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
		.update(JSON.stringify([1, target, operations, declarations]))
		.digest('hex');
}

function assertSafeWrite(database: DatabaseSync, rebuilding: boolean): void {
	const foreignKeys = database
		.prepare('PRAGMA foreign_keys')
		.get()?.foreign_keys;
	const ignoreChecks = database
		.prepare('PRAGMA ignore_check_constraints')
		.get()?.ignore_check_constraints;
	const journal = database
		.prepare('PRAGMA main.journal_mode')
		.get()?.journal_mode;
	if (
		(foreignKeys !== (rebuilding ? 0 : 1) &&
			foreignKeys !== (rebuilding ? 0n : 1n)) ||
		(ignoreChecks !== 0 && ignoreChecks !== 0n) ||
		typeof journal !== 'string' ||
		journal.toLowerCase() === 'off'
	)
		throw new SqliteMigrateRefusalError(
			'unsafe-connection',
			'Run SQLite migrations with foreign keys, CHECK constraints and journaling enabled.',
		);
}

function verifyForeignKeys(database: DatabaseSync, rebuilding: boolean): void {
	const statement = database.prepare('PRAGMA main.foreign_key_check');
	const names = statement
		.columns()
		.map(({ name }) => name)
		.join(',');
	if (names !== 'table,rowid,parent,fkid')
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			'Could not verify SQLite foreign keys before commit.',
		);
	statement.setReadBigInts(true);
	const violation = statement.get();
	if (typeof violation?.table === 'string') {
		const key =
			rebuilding &&
			typeof violation.parent === 'string' &&
			typeof violation.fkid === 'bigint'
				? `foreign key ${violation.fkid} referencing ${quoteIdentifier(violation.parent)}`
				: undefined;
		const remedy = rebuilding
			? ' Write the child effects explicitly before commit.'
			: ' Correct the referenced rows and retry.';
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			`Foreign-key check failed on SQLite table ${quoteIdentifier(violation.table)}${key ? ` (${key})` : ''}.${remedy}`,
			{ table: violation.table, ...(key && { object: key }) },
		);
	}
}

export function migrateSqlite<T extends SchemaDefinition>(
	database: DatabaseSync,
	program: SqliteMigrateProgram<T>,
	options: SqliteMigrateOptions & { readonly mode: 'check' },
): Promise<SqliteMigrateCheckResult>;
export function migrateSqlite<T extends SchemaDefinition>(
	database: DatabaseSync,
	program: SqliteMigrateProgram<T>,
	options?: SqliteMigrateOptions & { readonly mode?: 'apply' },
): Promise<SqliteMigrateResult>;
export function migrateSqlite<T extends SchemaDefinition>(
	database: DatabaseSync,
	program: SqliteMigrateProgram<T>,
	options?: SqliteMigrateOptions,
): Promise<SqliteMigrateCheckResult | SqliteMigrateResult>;
export async function migrateSqlite<T extends SchemaDefinition>(
	database: DatabaseSync,
	program: SqliteMigrateProgram<T>,
	options: SqliteMigrateOptions = {},
): Promise<SqliteMigrateCheckResult | SqliteMigrateResult> {
	admitKeys(program, PROGRAM_KEYS, 'program');
	const admitted = admitOptions(options);
	const steps = admitSteps(program.steps);
	if (!program.schema?.model || 'sqlite' in program.schema.model)
		invalid('SQLite migration program requires a schema() definition.');
	const model = captureModel(program.schema.model);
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
	try {
		const connection = borrowSqliteConnection(database);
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
			const execute = <Result>(statement: () => Result) =>
				connection.execute(scope, statement);
			const readPlan = () =>
				execute(() => planNativeMigration(database, model, ddl, admitted));
			const plan = await readPlan();
			if (!check && plan.needsRebuild !== rebuilding) return switchMode;
			const { unmanagedTables, ordinary, removals } = plan;
			const receipts = await execute(() => migrationReceipts(database, steps));
			if (check) {
				const early = await planApplicationSteps(
					database,
					tx,
					receipts,
					before,
					false,
				);
				const late = await planApplicationSteps(
					database,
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
							planDigest: planDigest(ddl, plan, [...before, ...after]),
						};
			}
			if (
				removals.length &&
				admitted.acceptedPlanDigest !==
					planDigest(ddl, plan, [...before, ...after])
			)
				throw new SqliteMigrateRefusalError(
					'destructive-plan-not-accepted',
					'This SQLite migration removes data. Run in check mode and pass its current planDigest as acceptedPlanDigest.',
				);
			let writeAdmitted = false;
			const beforeWrite = async () => {
				if (writeAdmitted) return;
				await execute(() => assertSafeWrite(database, rebuilding));
				writeAdmitted = true;
			};
			const writeReceipt = (step: SqliteMigrateApplicationStep<T>) =>
				execute(() => receipts.write(step));
			const writeOptions = {
				beforeWrite,
				writeReceipt,
				...(rebuilding && {
					guardWrites: (apply: () => Promise<void>) =>
						guardApplicationWrites(
							database,
							new Set(
								[...model.tables.values()].map(({ name }) => sqliteName(name)),
							),
							apply,
						),
				}),
			};
			const applied = await applyApplicationSteps(
				database,
				tx,
				receipts,
				before,
				writeOptions,
			);
			const apply = async (changes: NativePlan['ordinary']) => {
				for (const step of changes) {
					await beforeWrite();
					await execute(() =>
						executeNativeStep(database, step, plan.plannedNames),
					);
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
					database,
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
			await execute(() => {
				receipts.verify();
				verifyForeignKeys(database, rebuilding);
			});
			return { kind: 'applied', unmanagedTables, applied };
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
		if (cause instanceof SqliteMigrateRefusalError) throw cause;
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			`SQLite migration failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			undefined,
			{ cause },
		);
	}
}
