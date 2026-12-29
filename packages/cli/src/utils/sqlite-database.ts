import {
	closeSync,
	constants,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readlinkSync,
	realpathSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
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

/** Use the existing input name as a read-only witness of name lookup in its directory. */
function auxiliaryPathSpelling(input: {
	path: string;
	identity: FileIdentity;
}): (path: string) => string {
	const name = basename(input.path);
	const distinguishes = (variant: string) => {
		if (variant === name) return false;
		const found = statSync(join(dirname(input.path), variant), {
			bigint: true,
			throwIfNoEntry: false,
		});
		return (
			found?.dev !== input.identity.dev || found.ino !== input.identity.ino
		);
	};
	const caseSensitive = distinguishes(
		name.replace(/[A-Za-z]/, (letter) =>
			letter === letter.toLowerCase()
				? letter.toUpperCase()
				: letter.toLowerCase(),
		),
	);
	const normalizationSensitive =
		distinguishes(name.normalize('NFC')) ||
		distinguishes(name.normalize('NFD'));
	return (path) => {
		const spelling = normalizationSensitive ? path : path.normalize('NFC');
		return caseSensitive ? spelling : spelling.toLowerCase();
	};
}

/** Resolve the existing path components before admitting each new directory. */
function prepareOutputDirectory(
	path: string,
	admit: (path: string) => void,
): string {
	let directory: string;
	try {
		directory = realpathSync.native(path);
	} catch (error) {
		const parent = dirname(path);
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path)
			throw error;
		const missing = join(prepareOutputDirectory(parent, admit), basename(path));
		admit(missing);
		mkdirSync(missing, { recursive: true });
		directory = realpathSync.native(missing);
	}
	admit(directory);
	return directory;
}

/** Follow output links, including links whose final file does not exist yet. */
function resolveOutputLink(
	path: string,
	admit: (path: string) => void,
): string {
	const visited = new Set<string>();
	let output = path;
	for (;;) {
		admit(output);
		if (!lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink())
			return output;
		if (visited.has(output))
			throw new Error('The output path contains a symbolic link loop.');
		visited.add(output);
		const target = readlinkSync(output);
		const literal = isAbsolute(target)
			? target
			: `${dirname(output)}${sep}${target}`;
		if (literal.endsWith('/') || literal.endsWith(sep))
			throw new Error('Use --out with a file path.');
		output = join(realpathSync.native(dirname(literal)), basename(literal));
	}
}

export function writeSqliteOutput(
	path: string,
	content: string,
	input: {
		readonly path: string;
		readonly identity: FileIdentity;
		readonly message: string;
	},
	auxiliary: readonly string[] = [],
): string {
	if (path === '' || path.endsWith('/') || path.endsWith(sep))
		throw new Error('Use --out with a file path.');
	const auxiliaryMessage =
		'The schema output refers to an auxiliary file of the input SQLite database. Choose a different --out file.';
	const spelling =
		auxiliary.length > 0
			? auxiliaryPathSpelling(input)
			: (path: string) => path;
	const reserved = auxiliary.map(spelling);
	const admit = (path: string) => {
		const candidate = spelling(path);
		if (
			reserved.some(
				(name) => candidate === name || candidate.startsWith(`${name}${sep}`),
			)
		)
			throw new Error(auxiliaryMessage);
	};
	const identities = auxiliary.map((file) =>
		statSync(file, { bigint: true, throwIfNoEntry: false }),
	);
	const out = join(
		prepareOutputDirectory(dirname(path), admit),
		basename(path),
	);
	const destinationPath = resolveOutputLink(out, admit);
	let output: number;
	try {
		output = openSync(destinationPath, constants.O_WRONLY);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		output = openSync(destinationPath, 'wx');
	}
	try {
		const destination = fstatSync(output, { bigint: true });
		const matches = (file: FileIdentity | undefined) =>
			file?.dev === destination.dev && file.ino === destination.ino;
		if (matches(input.identity)) throw new Error(input.message);
		if (identities.some(matches)) throw new Error(auxiliaryMessage);
		ftruncateSync(output, 0);
		writeFileSync(output, content, 'utf-8');
	} finally {
		closeSync(output);
	}
	return out;
}
