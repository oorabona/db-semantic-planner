import { lstatSync, realpathSync, statSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Adapter, ModelIR } from '@dbsp/types';
import { isExitCommand } from './batch-internals.js';
import type { EngineEvent } from './engine/engine-types.js';
import { readNqlConfirmation } from './mode-escape.js';
import { describeNqlStatement } from './nql-executor.js';
import type { QueryResult } from './types.js';

const PACKAGE = '@dbsp/adapter-sqlite';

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
	const cwd = process.cwd();
	const fromProject = createRequire(join(cwd, 'package.json'));
	let entry: string;
	try {
		entry = fromProject.resolve(PACKAGE);
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
			!fromProject.resolve
				.paths(PACKAGE)
				?.some((directory) =>
					lstatSync(join(directory, PACKAGE), { throwIfNoEntry: false }),
				)
		)
			throw new Error(
				`SQLite batches require ${PACKAGE} in the invoking project.`,
				{ cause: error },
			);
		throw error;
	}
	const adapterUrl = pathToFileURL(entry);
	const driver = (await import(adapterUrl.href)) as SqliteBatchAdapter;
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
			`The @dbsp/core dependency of ${PACKAGE} has no ESM entry.`,
		);
	const core = (await import(
		new URL(coreEntry, pathToFileURL(coreManifest)).href
	)) as SqliteBatchCore;
	return { driver, core };
}

function existingDatabaseUri(path: string): string {
	if (path === '' || path === ':memory:')
		throw new Error('Use --db sqlite:<path> with an existing SQLite file.');
	// Let the filesystem resolve symlinks and parent segments before SQLite opens it.
	let absolute: string;
	try {
		absolute = realpathSync.native(path);
	} catch (cause) {
		throw new Error('unable to open database file', { cause });
	}
	if (!statSync(absolute, { throwIfNoEntry: false })?.isFile())
		throw new Error('unable to open database file');
	return `${pathToFileURL(absolute).href}?mode=rw`;
}

function presentValue(value: unknown): unknown {
	if (typeof value === 'bigint') return value.toString();
	if (Array.isArray(value)) return value.map(presentValue);
	if (value !== null && typeof value === 'object') {
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype === Object.prototype || prototype === null)
			return presentRow(value as Record<string, unknown>);
	}
	return value;
}

function presentRow(row: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(row).map(([key, value]) => [key, presentValue(value)]),
	);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function openSqliteBatch(
	path: string | undefined,
	model: ModelIR,
) {
	const uri = path === undefined ? undefined : existingDatabaseUri(path);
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
				if (isExitCommand(input)) return [{ type: 'exit' }];
				if (input.startsWith('.') || input.startsWith('!'))
					return [
						{
							type: 'error',
							message:
								'SQLite batch mode accepts NQL and .exit or .quit. Confirm writes with a trailing !.',
						},
					];
				const { source, confirmed } = readNqlConfirmation(input);
				const read = orm.nql<Record<string, unknown>>`${nqlRaw(source)}`;
				let result: QueryResult;
				let writes: boolean;
				try {
					const description = describeNqlStatement(source, model);
					writes = description.writes;
					const { sql, params, sequence } = read.dump();
					result = {
						sql,
						params: params.map(presentValue),
						intent: description.intent,
						...(writes && { hasWrites: true }),
						...(writes && !confirmed && { requiresConfirmation: true }),
						...(sequence && {
							sequence: sequence.map((step) => ({
								...step,
								params: step.params.map(presentValue),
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
					const rows = (await read.all()).map(presentRow);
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
