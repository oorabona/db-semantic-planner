import { lstatSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SQLITE_ADAPTER_PACKAGE = '@dbsp/adapter-sqlite';

/** Resolve the private adapter relative to the invoking project for a SQLite command. */
export async function loadProjectSqliteAdapter<Driver>(
	operation: 'SQLite batches' | 'SQLite schema commands',
): Promise<{ driver: Driver; entry: URL }> {
	const fromProject = createRequire(join(process.cwd(), 'package.json'));
	let resolved: string;
	try {
		resolved = fromProject.resolve(SQLITE_ADAPTER_PACKAGE);
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
			!fromProject.resolve.paths(SQLITE_ADAPTER_PACKAGE)?.some((directory) =>
				lstatSync(join(directory, SQLITE_ADAPTER_PACKAGE), {
					throwIfNoEntry: false,
				}),
			)
		)
			throw new Error(
				`${operation} require ${SQLITE_ADAPTER_PACKAGE} in the invoking project.`,
				{ cause: error },
			);
		throw error;
	}
	const entry = pathToFileURL(resolved);
	const driver = (await import(entry.href)) as Driver;
	return { driver, entry };
}

export function existingSqliteFile(path: string, mode: 'ro' | 'rw') {
	if (path === '' || path === ':memory:')
		throw new Error('Use --db sqlite:<path> with an existing SQLite file.');
	// Let the filesystem resolve symlinks and parent segments before SQLite opens it.
	let absolute: string;
	try {
		absolute = realpathSync.native(path);
	} catch (cause) {
		throw new Error('unable to open database file', { cause });
	}
	const identity = statSync(absolute, { bigint: true, throwIfNoEntry: false });
	if (!identity?.isFile()) throw new Error('unable to open database file');
	return { uri: `${pathToFileURL(absolute).href}?mode=${mode}`, identity };
}
