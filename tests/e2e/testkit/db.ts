/**
 * Test Database Utilities
 *
 * Provides pg Pool and PgAdapter for E2E tests.
 */

import {
	createPgAdapter,
	createPgTransitionLessor,
	type PgAdapter,
} from '@dbsp/adapter-pgsql';
import type { Adapter } from '@dbsp/core';
import type { TransitionLessor } from '@dbsp/types';
import pg from 'pg';
import { sql } from './sql.js';

const { Pool } = pg;

// ============================================================================
// Singleton Instances
// ============================================================================

// Shared pg Pool instance
let pgPool: pg.Pool | undefined;

// Singleton adapter
let pgsqlAdapter: PgAdapter<any> | undefined;

// ============================================================================
// Database Connection
// ============================================================================

/**
 * Get or create the shared pg Pool instance.
 */
export async function getTestPool(): Promise<pg.Pool> {
	if (pgPool) {
		return pgPool;
	}

	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) {
		throw new Error('DATABASE_URL not set. Did globalSetup run successfully?');
	}

	pgPool = new Pool({
		connectionString,
		max: 10,
	});

	return pgPool;
}

/**
 * Declare the shared pool as a source of transition leases.
 *
 * The transition engine takes a core-minted lessor, never a raw connection, so
 * tests declare the pool exactly the way a consumer does.
 */
export async function getTestTransitionLessor(): Promise<TransitionLessor> {
	return createPgTransitionLessor(await getTestPool());
}

// ============================================================================
// Adapter Factories
// ============================================================================

/**
 * Get or create the shared PgAdapter instance.
 */
export async function getPgsqlAdapter(): Promise<PgAdapter<any>> {
	if (pgsqlAdapter) {
		return pgsqlAdapter;
	}

	const pool = await getTestPool();
	pgsqlAdapter = createPgAdapter(pool, {
		dbCasing: 'snake_case',
	});
	return pgsqlAdapter;
}

/**
 * Get the default test adapter.
 * Returns PgAdapter (sole adapter).
 */
export async function getTestAdapter(): Promise<Adapter<any>> {
	return getPgsqlAdapter();
}

/**
 * Create a PgAdapter for a specific schema.
 */
export async function createPgsqlAdapterForSchema(
	schemaName: string,
): Promise<PgAdapter<unknown>> {
	const pool = await getTestPool();
	return createPgAdapter(pool, {
		schemaName,
		dbCasing: 'snake_case',
	});
}

// ============================================================================
// Cleanup
// ============================================================================

/**
 * Close the database connection.
 * Called in test teardown.
 */
export async function closeTestDb(): Promise<void> {
	if (pgPool) {
		await pgPool.end();
		pgPool = undefined;
		pgsqlAdapter = undefined;
	}
}

function isDatabaseInUseError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return (
		code === '55006' ||
		(typeof message === 'string' &&
			message.includes('is being accessed by other users'))
	);
}

/** Drop a disposable database after its client pools have drained. */
export async function dropTestDatabase(
	pool: pg.Pool,
	database: string,
): Promise<void> {
	// PostgreSQL can still see closing backends after pool.end(). Give them time
	// to exit before sending a termination signal that can surface as 57P01.
	const quotedName = `"${database.replaceAll('"', '""')}"`;
	const drop = `DROP DATABASE IF EXISTS ${quotedName}`;
	for (let attempt = 1; attempt <= 20; attempt++) {
		try {
			await pool.query(drop);
			return;
		} catch (error) {
			if (!isDatabaseInUseError(error)) throw error;
			if (attempt === 20) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	await pool.query(
		`SELECT pg_terminate_backend(pid)
		   FROM pg_stat_activity
		  WHERE datname = $1
		    AND pid <> pg_backend_pid()`,
		[database],
	);
	await pool.query(drop);
}

// ============================================================================
// Schema Management
// ============================================================================

/**
 * Create a tenant schema if it doesn't exist.
 */
export async function createSchema(schemaName: string): Promise<void> {
	const pool = await getTestPool();
	await sql`CREATE SCHEMA IF NOT EXISTS ${sql.ref(schemaName)}`.execute(pool);
}

/**
 * Drop a tenant schema and all its contents.
 */
export async function dropSchema(schemaName: string): Promise<void> {
	const pool = await getTestPool();
	await sql`DROP SCHEMA IF EXISTS ${sql.ref(schemaName)} CASCADE`.execute(pool);
}

/**
 * Execute raw SQL in a specific schema.
 */
export async function execInSchema(
	schemaName: string,
	sqlStatement: string,
): Promise<void> {
	const pool = await getTestPool();
	await sql`SET search_path TO ${sql.ref(schemaName)}`.execute(pool);
	await pool.query(sqlStatement);
	await sql`SET search_path TO public`.execute(pool);
}

// ============================================================================
// Test Helpers
// ============================================================================
