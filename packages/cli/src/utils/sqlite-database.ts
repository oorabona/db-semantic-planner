import {
	closeSync,
	constants,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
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
	return {
		path: absolute,
		uri: `${pathToFileURL(absolute).href}?mode=${mode}`,
		identity,
	};
}

type FileIdentity = { readonly dev: bigint; readonly ino: bigint };

export function writeSqliteOutput(
	path: string,
	content: string,
	input: { readonly identity: FileIdentity; readonly message: string },
	auxiliary: readonly string[] = [],
): string {
	if (path.endsWith('/') || path.endsWith(sep))
		throw new Error('Use --out with a file path.');
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true });
	const out = join(realpathSync.native(parent), basename(path));
	const auxiliaryMessage =
		'The schema output refers to an auxiliary file of the input SQLite database. Choose a different --out file.';
	if (auxiliary.includes(out)) throw new Error(auxiliaryMessage);
	let output: number;
	try {
		output = openSync(out, constants.O_WRONLY);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		output = openSync(out, 'wx');
	}
	try {
		const destination = fstatSync(output, { bigint: true });
		const matches = (file: FileIdentity | undefined) =>
			file?.dev === destination.dev && file.ino === destination.ino;
		if (matches(input.identity)) throw new Error(input.message);
		if (
			auxiliary.some((file) =>
				matches(statSync(file, { bigint: true, throwIfNoEntry: false })),
			)
		)
			throw new Error(auxiliaryMessage);
		ftruncateSync(output, 0);
		writeFileSync(output, content, 'utf-8');
	} finally {
		closeSync(output);
	}
	return out;
}
