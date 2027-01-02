import type { DatabaseSync } from 'node:sqlite';
import { escapeDiagnosticText } from '@dbsp/adapter-pgsql';
import { type LoadedSchema, loadSchema } from '../utils/schema-loader.js';
import {
	loadProjectSqliteAdapter,
	sqliteMigrationUri,
} from '../utils/sqlite-database.js';
import {
	requireMainSchema,
	requireSqliteCasing,
} from '../utils/sqlite-schema.js';

interface SqliteMigrateOptions {
	readonly schema?: string;
	readonly externalIndex?: readonly string[];
	readonly format?: string;
	readonly check?: boolean;
	readonly apply?: boolean;
}

type PlanStep = {
	readonly kind: string;
	readonly table: string;
	readonly sql: string;
};

type MigrationObservation = { readonly unmanagedTables: readonly string[] } & (
	| { readonly kind: 'no-drift' }
	| {
			readonly kind: 'would-apply';
			readonly planDigest: string;
			readonly steps: readonly PlanStep[];
	  }
	| { readonly kind: 'applied'; readonly applied: readonly string[] }
);

type MigrationRefusal = Error & {
	readonly code: string;
	readonly address?: { readonly table?: string; readonly object?: string };
};

interface SqliteMigrationDriver {
	openSqliteDatabase(uri: string): DatabaseSync;
	migrateSqlite(
		database: DatabaseSync,
		program: { readonly schema: LoadedSchema },
		options: { readonly mode: 'check' | 'apply' },
	): Promise<MigrationObservation>;
	SqliteMigrateRefusalError: abstract new (
		...args: never[]
	) => MigrationRefusal;
}

type MigrateSuccess = { readonly unmanagedTables: readonly string[] } & (
	| { readonly outcome: 'no-drift'; readonly exitCode: 0 }
	| {
			readonly outcome: 'would-apply';
			readonly exitCode: 2;
			readonly planDigest: string;
			readonly steps: readonly PlanStep[];
	  }
	| {
			readonly outcome: 'applied';
			readonly exitCode: 0;
			readonly applied: readonly string[];
	  }
);

type MigrateFailure = {
	readonly outcome: 'failed';
	readonly exitCode: 1;
	readonly error: string;
	readonly code?: string;
	readonly address?: MigrationRefusal['address'];
	readonly hint?: string;
	readonly cleanupError?: string;
	readonly result?: MigrateSuccess;
};

type SqliteMigrateResult = MigrateSuccess | MigrateFailure;

const migrationProgramHint =
	'For changes that require allowances, an accepted plan digest or transactional application steps, use migrateSqlite from @dbsp/adapter-sqlite.';

const migrationProgramRefusals = new Set([
	'unsupported-change',
	'table-rebuild-required',
	'destructive-plan-not-accepted',
	'migration-failed',
]);

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function reportMigration(observed: MigrationObservation): MigrateSuccess {
	const { unmanagedTables } = observed;
	switch (observed.kind) {
		case 'no-drift':
			return { outcome: 'no-drift', exitCode: 0, unmanagedTables };
		case 'would-apply':
			return {
				outcome: 'would-apply',
				exitCode: 2,
				unmanagedTables,
				planDigest: observed.planDigest,
				steps: observed.steps,
			};
		case 'applied':
			return {
				outcome: 'applied',
				exitCode: 0,
				unmanagedTables,
				applied: observed.applied,
			};
	}
}

export async function runSqliteMigrate(
	path: string,
	schemaFile: string,
	options: SqliteMigrateOptions,
): Promise<SqliteMigrateResult> {
	let driver: SqliteMigrationDriver | undefined;
	let database: DatabaseSync | undefined;
	let result: SqliteMigrateResult;
	try {
		if (options.check && options.apply)
			throw new Error('Choose exactly one of --check and --apply.');
		if (options.externalIndex !== undefined)
			throw new Error('--external-index is only supported for PostgreSQL.');
		if (
			options.format !== undefined &&
			options.format !== 'text' &&
			options.format !== 'json'
		)
			throw new Error('Use --format text or --format json.');
		requireMainSchema(options.schema);
		const schema = await loadSchema(schemaFile);
		requireSqliteCasing(schema.dbCasing);
		const project = await loadProjectSqliteAdapter<SqliteMigrationDriver>(
			'SQLite schema commands',
		);
		if (
			typeof project.driver.openSqliteDatabase !== 'function' ||
			typeof project.driver.migrateSqlite !== 'function' ||
			typeof project.driver.SqliteMigrateRefusalError !== 'function'
		)
			throw new Error(
				'The linked SQLite adapter must export its migration API.',
			);
		driver = project.driver;
		const mode = options.apply ? 'apply' : 'check';
		database = driver.openSqliteDatabase(sqliteMigrationUri(path, mode));
		result = reportMigration(
			await driver.migrateSqlite(database, { schema }, { mode }),
		);
	} catch (error) {
		const refusal =
			driver && error instanceof driver.SqliteMigrateRefusalError
				? error
				: undefined;
		const code =
			error instanceof Error &&
			'code' in error &&
			typeof error.code === 'string'
				? error.code
				: undefined;
		result = {
			outcome: 'failed',
			exitCode: 1,
			error: message(error),
			...(code !== undefined && { code }),
			...(refusal?.address !== undefined && { address: refusal.address }),
			...(refusal &&
				migrationProgramRefusals.has(refusal.code) && {
					hint: migrationProgramHint,
				}),
		};
	}
	try {
		database?.close();
	} catch (error) {
		const cleanupError = message(error);
		return result.outcome === 'failed'
			? { ...result, cleanupError }
			: {
					outcome: 'failed',
					exitCode: 1,
					error: 'SQLite connection cleanup failed after migration returned.',
					cleanupError,
					result,
				};
	}
	return result;
}

/** Reserve stdout for the action's report while loading and running project code. */
export async function runSqliteMigrateForJson(
	...args: Parameters<typeof runSqliteMigrate>
): Promise<SqliteMigrateResult> {
	const write = process.stdout.write;
	const { log, info } = console;
	process.stdout.write = process.stderr.write.bind(process.stderr);
	// Use the console method protected for the destination stream at startup.
	console.log = console.error;
	console.info = console.error;
	try {
		return await runSqliteMigrate(...args);
	} finally {
		console.log = log;
		console.info = info;
		process.stdout.write = write;
	}
}

export function formatSqliteMigrateHuman(result: SqliteMigrateResult): string {
	const lines = [`SQLite migration: ${result.outcome}`];
	if (result.outcome === 'failed') {
		lines.push(result.code ? `${result.code}: ${result.error}` : result.error);
		if (result.hint !== undefined) lines.push(result.hint);
		if (result.cleanupError !== undefined)
			lines.push(`Connection cleanup failed: ${result.cleanupError}`);
		return [
			...lines.map(escapeDiagnosticText),
			...(result.result ? [formatSqliteMigrateHuman(result.result)] : []),
		].join('\n');
	}
	if (result.outcome === 'would-apply') {
		lines.push(`Plan digest: ${result.planDigest}`);
		for (const step of result.steps) {
			lines.push(`${step.kind}: ${step.table}`);
			lines.push(
				step.kind === 'rebuild_table'
					? `  Target definition: ${step.sql}`
					: `  ${step.sql}`,
			);
		}
	}
	if (result.outcome === 'applied') lines.push(...result.applied);
	if (result.unmanagedTables.length > 0)
		lines.push(`Unmanaged tables: ${result.unmanagedTables.join(', ')}`);
	return lines.map(escapeDiagnosticText).join('\n');
}
