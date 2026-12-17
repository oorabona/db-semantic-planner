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
 * Keep connection-control calls outside the ordered catalog result fixtures.
 */
export function catalogFixturePool(
	query: CatalogQuery,
	currentSchema: string | null = 'public',
): CatalogFixturePool {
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
