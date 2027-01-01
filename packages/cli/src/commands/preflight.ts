/** Separately privileged ledger cutover; it never routes through apply. */
import { createHash } from 'node:crypto';
import { mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
	createPgPhysicalModel,
	escapeDiagnosticText,
	type PgReinitializePreflightPool,
	runPgReinitializePreflight,
} from '@dbsp/adapter-pgsql';
import { declarationSetFromModel } from '@dbsp/core/internal';
import type { DeclarationSet } from '@dbsp/types';
import type { ReinitializePreflightReport } from '@dbsp/types/internal';
import { Command } from 'commander';
import {
	createDbConnection,
	requirePostgresLedgerUrl,
} from '../utils/db-utils.js';
import { loadSchema } from '../utils/schema-loader.js';

export interface PreflightOptions {
	readonly db: string;
	readonly schemaFile: string;
	readonly scopes: readonly string[];
	readonly reinitialize: boolean;
	readonly out: string;
}

interface CommanderPreflightOptions extends Omit<PreflightOptions, 'scopes'> {
	readonly scope: readonly string[];
}

export interface PreflightDeps {
	readonly createDbConnection: typeof createDbConnection;
	readonly loadSchema: typeof loadSchema;
}

const defaultDeps: PreflightDeps = { createDbConnection, loadSchema };

export interface AdoptionFileSystem {
	readonly mkdtemp: (prefix: string) => Promise<string>;
	readonly open: (
		path: string,
		flags: string,
		mode?: number,
	) => Promise<{
		writeFile(value: string, encoding: BufferEncoding): Promise<void>;
		sync(): Promise<void>;
		close(): Promise<void>;
	}>;
	readonly rename: (from: string, to: string) => Promise<void>;
	readonly rm: (
		path: string,
		options: { recursive: boolean; force: boolean },
	) => Promise<void>;
}

const nodeAdoptionFileSystem: AdoptionFileSystem = {
	mkdtemp,
	open,
	rename,
	rm,
};

/**
 * The only observable destination is `out`; the temporary name is never
 * published. An existing destination is deliberately replaced atomically only
 * after the complete new document is durable.
 */
export async function writeAdoptionFileAtomically(
	out: string,
	report: ReinitializePreflightReport,
	fileSystem: AdoptionFileSystem = nodeAdoptionFileSystem,
): Promise<void> {
	const tempDirectory = await fileSystem.mkdtemp(
		join(dirname(out), '.dbsp-reinitialize-'),
	);
	const tempPath = join(tempDirectory, 'adoption.json');
	try {
		const file = await fileSystem.open(tempPath, 'wx', 0o600);
		try {
			await file.writeFile(
				JSON.stringify(
					{
						version: 1,
						adoptions: report.adoptionCandidates,
					},
					null,
				),
				'utf8',
			);
			await file.sync();
		} finally {
			await file.close();
		}
		await fileSystem.rename(tempPath, out);
		const parent = await fileSystem.open(dirname(out), 'r');
		try {
			await parent.sync();
		} finally {
			await parent.close();
		}
	} finally {
		await fileSystem.rm(tempDirectory, { recursive: true, force: true });
	}
}

async function databaseName(pool: {
	query(sql: string): Promise<{ rows: readonly Record<string, unknown>[] }>;
}): Promise<string> {
	const result = await pool.query(
		'SELECT pg_catalog.current_database() AS database',
	);
	const name = result.rows[0]?.database;
	if (typeof name !== 'string')
		throw new Error('current database could not be read');
	return name;
}

function declarationsForScopes(
	model: Awaited<ReturnType<typeof loadSchema>>['model'],
	database: string,
	scopes: readonly string[],
): DeclarationSet {
	const declarations = scopes.flatMap(
		(schema) =>
			declarationSetFromModel(model, { engine: 'postgresql', database, schema })
				.declarations,
	);
	// Database-scoped declarations (extensions) are shared by every tenant
	// model, while their home ledger is singular. Keep one exact declaration.
	const seen = new Set<string>();
	const uniqueDeclarations = declarations.filter((declaration) => {
		const key = JSON.stringify([
			declaration.address.kind,
			declaration.address.schema ?? null,
			declaration.address.parent ?? null,
			declaration.address.name,
		]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const canonical = stableJson({
		version: 1,
		declarations: uniqueDeclarations,
	});
	return {
		version: 1,
		digest: createHash('sha256').update(canonical).digest('hex'),
		declarations: uniqueDeclarations,
	};
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
		.join(',')}}`;
}

export async function runPreflight(
	options: PreflightOptions,
	deps: PreflightDeps = defaultDeps,
): Promise<ReinitializePreflightReport> {
	requirePostgresLedgerUrl(options.db, 'migrateSqlite');
	if (!options.reinitialize)
		throw new Error('dbsp preflight requires --reinitialize');
	if (!options.out)
		throw new Error('dbsp preflight --reinitialize requires --out <file>');
	const physicalSchema = options.scopes[0];
	if (physicalSchema === undefined)
		throw new Error(
			'dbsp preflight requires at least one explicit --scope <schema>',
		);
	const loaded = await deps.loadSchema(options.schemaFile);
	const physical = createPgPhysicalModel({
		mode: 'logical',
		model: loaded.model,
		schema: physicalSchema,
		...(loaded.dbCasing === undefined ? {} : { dbCasing: loaded.dbCasing }),
	});
	const connection = await deps.createDbConnection(options.db);
	try {
		const database = await databaseName(connection.pool);
		const declarations = declarationsForScopes(
			physical.model,
			database,
			options.scopes,
		);
		return await runPgReinitializePreflight({
			pool: connection.pool as unknown as PgReinitializePreflightPool,
			schemas: options.scopes,
			declarations,
			writeAdoptionFile: (report) =>
				writeAdoptionFileAtomically(options.out, report),
		});
	} finally {
		await connection.pool.end();
	}
}

function formatScope(
	scope: ReinitializePreflightReport['scopes'][number],
): string {
	const name =
		scope.ledger.scope === 'database'
			? 'dbsp_meta'
			: (scope.ledger.schema ?? 'unknown');
	if (scope.outcome === 'failed')
		return `${escapeDiagnosticText(name)}: failed (${escapeDiagnosticText(scope.reason.step)}: ${escapeDiagnosticText(scope.reason.message)})`;
	return scope.refusal
		? `${escapeDiagnosticText(name)}: ${escapeDiagnosticText(scope.outcome)} (${escapeDiagnosticText(scope.refusal.code)}: ${escapeDiagnosticText(scope.refusal.detail)})`
		: `${escapeDiagnosticText(name)}: ${escapeDiagnosticText(scope.outcome)}`;
}

/**
 * A cutover spans independently committed scopes. Keep the durable split
 * visible in one line so a failed middle scope cannot be mistaken for an
 * all-or-nothing result; an empty class is explicitly reported.
 */
export function formatReinitializeSplit(
	scopes: ReinitializePreflightReport['scopes'],
): string {
	const names = (predicate: (scope: (typeof scopes)[number]) => boolean) =>
		scopes
			.filter(predicate)
			.map((scope) =>
				escapeDiagnosticText(
					scope.ledger.scope === 'database'
						? 'dbsp_meta'
						: (scope.ledger.schema ?? 'unknown'),
				),
			)
			.join(',') || 'none';
	return `reinitialize-split: changed=${names((scope) => scope.outcome === 'current')}; failed=${names((scope) => scope.outcome === 'failed')}; not-attempted=${names((scope) => scope.outcome === 'not-attempted')}`;
}

export const preflightCommand = new Command('preflight')
	.description(
		'Run the separately privileged managed-ledger reinitialize cutover',
	)
	.requiredOption('-d, --db <url>', 'Database connection URL (required)')
	.requiredOption(
		'--reinitialize',
		'Allow only the explicit reinitialize-preflight flow',
	)
	.requiredOption(
		'--out <file>',
		'Write adoption candidates to this exact file',
	)
	.requiredOption('--schema-file <path>', 'Current Schema DSL file')
	.requiredOption('--scope <schema...>', 'Explicit tenant schema scope list')
	.action(async (options: CommanderPreflightOptions) => {
		try {
			requirePostgresLedgerUrl(options.db, 'migrateSqlite');
			// This instruction deliberately precedes opening the database connection.
			console.log(
				'Before continuing, take a database dump. This reinitialize-preflight changes managed-ledger structures but appends no events.',
			);
			const report = await runPreflight({ ...options, scopes: options.scope });
			for (const scope of report.scopes) console.log(formatScope(scope));
			console.log(formatReinitializeSplit(report.scopes));
			if (report.scopes.some((scope) => scope.outcome === 'failed')) {
				process.exitCode = 1;
				return;
			}
			console.log(
				`Wrote ${report.adoptionCandidates.length} adoption candidate(s) to ${options.out}.`,
			);
		} catch (error) {
			console.error(
				escapeDiagnosticText(
					error instanceof Error ? error.message : String(error),
				),
			);
			process.exitCode = 1;
		}
	});
