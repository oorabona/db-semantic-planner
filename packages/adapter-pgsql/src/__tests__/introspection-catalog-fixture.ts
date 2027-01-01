import { type Mock, vi } from 'vitest';

type CatalogQuery = (sql: string, parameters?: unknown[]) => unknown;

interface FixtureClient {
	query: CatalogQuery;
	on(): void;
	removeListener(): void;
	release: Mock<() => void>;
}

interface CatalogFixturePool {
	query: CatalogQuery;
	client: FixtureClient;
	connect: Mock<() => Promise<FixtureClient>>;
}

/**
 * PostgreSQL gives every row of the column and key queries the privileges of
 * the role on it. A fixture row that leaves them out is one the role may read.
 */
function withReadableRows(sql: string, result: unknown): unknown {
	if (!sql.includes(' AS visible')) return result;
	const rows = (result as { rows?: unknown } | undefined)?.rows;
	if (!Array.isArray(rows)) return result;
	return {
		...(result as object),
		rows: rows.map((row) => ({ selectable: true, visible: true, ...row })),
	};
}

/**
 * Keep connection-control calls outside the ordered catalog result fixtures.
 */
export function catalogFixturePool(
	catalogQuery: CatalogQuery,
	currentSchema: string | null = 'public',
): CatalogFixturePool {
	const query = vi.fn((sql: string, parameters?: unknown[]) => {
		const result = catalogQuery(sql, parameters);
		return result instanceof Promise
			? result.then((answer) => withReadableRows(sql, answer))
			: withReadableRows(sql, result);
	});
	const client: FixtureClient = {
		query(sql, parameters) {
			switch (sql) {
				case 'BEGIN READ ONLY':
				case 'ROLLBACK':
					return Promise.resolve({ rows: [] });
				case 'SELECT pg_catalog.current_schema() AS schema':
					return Promise.resolve({ rows: [{ schema: currentSchema }] });
				default:
					return query(sql, parameters);
			}
		},
		on() {},
		removeListener() {},
		release: vi.fn(),
	};
	return { query, client, connect: vi.fn(async () => client) };
}
