/**
 * Shared database utilities for CLI commands.
 *
 * E09: Extracted from verify.ts and introspect.ts to DRY up code.
 * E09b: Shared display of a connection.
 */

export function sqliteDatabasePath(connectionUrl?: string): string | undefined {
	if (connectionUrl !== undefined && /^sqlite:/i.test(connectionUrl))
		return connectionUrl.slice('sqlite:'.length);
}

export function requirePostgresLedgerUrl(
	connectionUrl: string,
	operation: 'migrateSqlite' | 'introspect',
): void {
	if (sqliteDatabasePath(connectionUrl) !== undefined)
		throw new SqliteLedgerSelectionError(operation);
}

export class SqliteLedgerSelectionError extends Error {
	constructor(operation: 'migrateSqlite' | 'introspect') {
		const next =
			operation === 'introspect'
				? 'use dbsp introspect --db sqlite:<path> --out <new-schema-file> with a new output path.'
				: 'use dbsp migrate <schema-file> --db sqlite:<path> and add --apply when ready.';
		super(`This command requires a PostgreSQL ledger. For SQLite, ${next}`);
	}
}

/**
 * Create a database connection pool.
 * pg is an optional peer dependency.
 *
 * @param connectionUrl - PostgreSQL connection URL
 * @returns Pool instance
 * @throws Error if pg is not installed, or if the text is an address without
 * a slash after its scheme
 */
export async function createDbConnection(connectionUrl: string) {
	// The driver reads "host:5432/db" as the database "432/db". Only its own
	// "socket:" scheme does without the slash.
	if (/^\s*(?!socket:)[a-z][a-z\d+.-]*:(?!\/)/i.test(connectionUrl)) {
		throw new Error(
			'Invalid connection URL: must start with postgres:// or postgresql://',
		);
	}
	let pg: typeof import('pg').default;
	try {
		const mod = await import('pg');
		pg = mod.default;
	} catch {
		throw new Error(
			'pg is required for this command. Install it with: pnpm add pg',
		);
	}

	const pool = new pg.Pool({
		connectionString: connectionUrl,
	});
	return { pool };
}

/**
 * The text that stands for a database connection on the screen and in
 * generated files: its user, host, port and database, and nothing else.
 *
 * @param url - Database connection string, as the user gave it
 * @returns The connection, or a fixed phrase when the text is not a
 * PostgreSQL URL
 *
 * @example
 * redactDbUrl('postgres://user:secret@localhost:5432/mydb?sslmode=require')
 * // => 'postgres://user@localhost:5432/mydb'
 */
export function redactDbUrl(url: string): string {
	const notShown = '(connection string not shown)';
	// An "@" after the host part can mean that an unencoded "/", "?" or "#"
	// ended it early, and then no part is what its name says.
	if (!/^postgres(ql)?:\/\/[^/?#]*([/?#][^@]*)?$/i.test(url)) return notShown;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return notShown;
	}
	// The driver prefers these parameters to the same parts of the URL.
	const parameter = (name: string) =>
		encodeURIComponent(parsed.searchParams.getAll(name).at(-1) ?? '');
	const user = parameter('user') || parsed.username;
	const host = parameter('host') || parsed.hostname;
	const port = parameter('port') || parsed.port;
	return `${parsed.protocol}//${user && `${user}@`}${host}${port && `:${port}`}${parsed.pathname}`;
}
