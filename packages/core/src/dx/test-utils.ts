/**
 * Shared test utilities for @dbsp/core tests.
 *
 * Provides a configurable MockAdapter that satisfies the Adapter interface
 * without requiring a real database connection. Used by all core tests
 * that need createOrm() with controllable dialect capabilities.
 */

import type { Adapter, AdapterCapabilities, DbCasing } from '../adapter.js';
import {
	type DialectCapabilities,
	POSTGRESQL_CAPABILITIES,
} from '../dialects/index.js';
import { selectIncludeStrategy } from '../planner.js';

// ============================================================================
// MockAdapter Options
// ============================================================================

/**
 * Options for creating a mock adapter.
 *
 * @example Default (PostgreSQL capabilities)
 * ```typescript
 * const adapter = createMockAdapter();
 * ```
 *
 * @example Custom capabilities
 * ```typescript
 * const adapter = createMockAdapter({
 *   dialectCapabilities: { ...POSTGRESQL_CAPABILITIES, supportsDDLExtensions: false },
 * });
 * ```
 */
export interface MockAdapterOptions {
	/** Dialect capabilities (default: POSTGRESQL_CAPABILITIES) */
	readonly dialectCapabilities?: DialectCapabilities;
	/** DB casing convention (default: 'preserve') */
	readonly dbCasing?: DbCasing;
}

// ============================================================================
// Mock Adapter Factory
// ============================================================================

/**
 * Create a mock adapter for testing.
 *
 * All execution methods throw "Not implemented" — use adapter-pgsql for SQL execution tests.
 * Compile methods also throw — use createPgCompileOnlyAdapter() for SQL generation tests.
 *
 * It chooses the include strategies of the PostgreSQL adapter.
 */
export function createMockAdapter(options?: MockAdapterOptions): Adapter {
	const dialectCaps = options?.dialectCapabilities ?? POSTGRESQL_CAPABILITIES;
	const dbCasing = options?.dbCasing ?? 'preserve';

	const notImplemented = () => {
		throw new Error(
			'Not implemented in mock adapter — use adapter-pgsql for SQL tests',
		);
	};

	return {
		capabilities: {
			supportsStreaming: false,
			supportsTransactions: false,
		} satisfies AdapterCapabilities,
		dialectCapabilities: dialectCaps,
		resolveIncludeStrategy: selectIncludeStrategy,
		dbCasing,
		inTransaction: false,
		compile: notImplemented,
		compileInsert: notImplemented,
		compileInsertFrom: notImplemented,
		compileUpdate: notImplemented,
		compileBatchUpdate: notImplemented,
		compileDelete: notImplemented,
		compileUpsert: notImplemented,
		compileUpsertFrom: notImplemented,
		compileRecursive: notImplemented,
		compileCteQuery: notImplemented,
		compileSetOperation: notImplemented,
		createDump: notImplemented,
		execute: notImplemented,
		executeWithMeta: notImplemented,
		executeOne: notImplemented,
		executeOneOrThrow: notImplemented,
		stream: notImplemented as () => AsyncIterableIterator<never>,
		transaction: notImplemented,
		withSchema: () => createMockAdapter(options),
		introspect: notImplemented,
		executeRaw: notImplemented,
		generateCreateIndex: notImplemented,
		compileSelectExpression: notImplemented,
		validateIdentifier: () => {},
	};
}
