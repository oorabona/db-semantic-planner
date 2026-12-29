import { createRequire, findPackageJSON } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Adapter, ModelIR } from '@dbsp/types';
import {
	existingSqliteFile,
	loadProjectSqliteAdapter,
	SQLITE_ADAPTER_PACKAGE,
} from '../utils/sqlite-database.js';
import { isExitCommand } from './batch-internals.js';
import type { EngineEvent } from './engine/engine-types.js';
import { readNqlConfirmation } from './mode-escape.js';
import { describeNqlStatement } from './nql-executor.js';
import { presentSqliteValue } from './sqlite-presentation.js';
import type { QueryResult } from './types.js';

interface SqliteBatchAdapter {
	openSqliteDatabase(path: string): DatabaseSync;
	createSqliteAdapter(
		database: DatabaseSync,
		options: {
			readonly onEmptyResultColumns: (columns: readonly string[]) => void;
		},
	): Adapter;
	createSqliteCompileOnlyAdapter(): Adapter;
}

type SqliteBatchCore = Pick<
	typeof import('@dbsp/core'),
	'createHookManager' | 'createOrm' | 'nqlRaw'
>;

async function loadSqliteBatchDependencies() {
	const { driver, entry: adapterUrl } =
		await loadProjectSqliteAdapter<SqliteBatchAdapter>('SQLite batches');
	// An adapter accepts plans issued by the same installed copy of core.
	const coreManifest = findPackageJSON('@dbsp/core', adapterUrl);
	const corePackage = coreManifest
		? (createRequire(adapterUrl)(coreManifest) as {
				readonly exports?: { readonly '.'?: { readonly import?: string } };
			})
		: undefined;
	const coreEntry = corePackage?.exports?.['.']?.import;
	if (!coreManifest || !coreEntry)
		throw new Error(
			`The @dbsp/core dependency of ${SQLITE_ADAPTER_PACKAGE} has no ESM entry.`,
		);
	const core = (await import(
		new URL(coreEntry, pathToFileURL(coreManifest)).href
	)) as SqliteBatchCore;
	return { driver, core };
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function openSqliteBatch(
	path: string | undefined,
	model: ModelIR,
) {
	const uri =
		path === undefined ? undefined : existingSqliteFile(path, 'rw').uri;
	const {
		driver,
		core: { createHookManager, createOrm, nqlRaw },
	} = await loadSqliteBatchDependencies();
	const database =
		uri === undefined ? undefined : driver.openSqliteDatabase(uri);
	try {
		let affectedRows: number | undefined;
		let emptyResultColumns: readonly string[] = [];
		const hooks = createHookManager().afterMutation((context, rows) => {
			if (context.affectedRows !== undefined)
				affectedRows = (affectedRows ?? 0) + context.affectedRows;
			return rows;
		});
		const adapter = database
			? driver.createSqliteAdapter(database, {
					onEmptyResultColumns: (columns) => {
						emptyResultColumns = columns;
					},
				})
			: driver.createSqliteCompileOnlyAdapter();
		const orm = createOrm({ model, adapter, hooks });
		return {
			close() {
				database?.close();
			},
			async submit(input: string): Promise<EngineEvent[]> {
				const statement = input.trimStart();
				if (isExitCommand(statement)) return [{ type: 'exit' }];
				if (statement.startsWith('.') || statement.startsWith('!'))
					return [
						{
							type: 'error',
							message:
								'SQLite batch mode accepts NQL and .exit or .quit. Confirm writes with a trailing !.',
						},
					];
				const { source, confirmed } = readNqlConfirmation(statement);
				const read = orm.nql<Record<string, unknown>>`${nqlRaw(source)}`;
				let result: QueryResult;
				let writes: boolean;
				try {
					const description = describeNqlStatement(source, model);
					writes = description.writes;
					const { sql, params, sequence } = read.dump();
					result = {
						sql,
						params: params.map(presentSqliteValue),
						boundParameters: params,
						intent: description.intent,
						...(writes && { hasWrites: true }),
						...(writes && !confirmed && { requiresConfirmation: true }),
						...(sequence && {
							sequence: sequence.map((step) => ({
								...step,
								params: step.params.map(presentSqliteValue),
							})),
						}),
					};
				} catch (error) {
					return [
						{
							type: 'query-result',
							result: { sql: '', params: [], error: message(error) },
						},
					];
				}
				const events: EngineEvent[] = [{ type: 'query-result', result }];
				if (database === undefined || result.requiresConfirmation)
					return events;
				affectedRows = undefined;
				emptyResultColumns = [];
				const start = performance.now();
				try {
					const rows = await read.all();
					const first = rows[0];
					events.push({
						type: 'execution-result',
						query: result,
						result: {
							rows,
							rowCount: rows.length,
							columns:
								first === undefined
									? [...emptyResultColumns]
									: Object.keys(first),
							executionTimeMs: performance.now() - start,
							...(writes && affectedRows !== undefined && { affectedRows }),
						},
					});
				} catch (error) {
					events.push({
						type: 'execution-result',
						query: result,
						result: {
							rows: [],
							rowCount: 0,
							columns: [],
							executionTimeMs: performance.now() - start,
							error: message(error),
						},
					});
				}
				return events;
			},
		};
	} catch (error) {
		try {
			database?.close();
		} catch (closeError) {
			throw new AggregateError(
				[error, closeError],
				`${message(error)}. Closing SQLite also failed: ${message(closeError)}`,
			);
		}
		throw error;
	}
}
