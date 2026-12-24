/**
 * Schema Apply Handler — executes UP SQL from schema diff.
 * Runs statements sequentially within a transaction.
 */
import {
	queryPgCheckout,
	releasePgCheckout,
	watchPgCheckout,
} from '@dbsp/adapter-pgsql/internal';
import type { Pool } from 'pg';
import { getPool } from './connection-manager.js';

export interface SchemaApplyParams {
	connectionId: string;
	statements: readonly string[];
}

export interface SchemaApplyResult {
	readonly applied: number;
	readonly success: boolean;
	readonly error?: string;
}

export async function handleSchemaApply(
	params: SchemaApplyParams,
	getPoolFn: (connectionId: string) => Pool = getPool,
): Promise<SchemaApplyResult> {
	const { connectionId, statements } = params;

	if (statements.length === 0) {
		return { applied: 0, success: true };
	}

	const pool = getPoolFn(connectionId);
	const client = watchPgCheckout(await pool.connect());
	const run = (sql: string) => queryPgCheckout(client, () => client.query(sql));
	try {
		await run('BEGIN');
		let applied = 0;
		for (const sql of statements) {
			await run(sql);
			applied++;
		}
		await run('COMMIT');
		return { applied, success: true };
	} catch (err) {
		await run('ROLLBACK').catch(() => {});
		const message = err instanceof Error ? err.message : String(err);
		return { applied: 0, success: false, error: message };
	} finally {
		releasePgCheckout(client);
	}
}
