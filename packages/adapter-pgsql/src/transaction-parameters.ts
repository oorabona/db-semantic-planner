import type { OrmInstance } from '@dbsp/core';
import { PgTransactionOptionsError } from './pgsql-adapter.js';

/**
 * The driver can work with one `client_encoding` only. The expiry of the two
 * limits ends the session, which dbsp handles only for a limit it was given as
 * an option.
 */
const REFUSED_PARAMETERS: ReadonlyMap<string, string> = new Map([
	['client_encoding', 'the driver always writes UTF-8'],
	[
		'transaction_timeout',
		'use the transactionTimeoutMs option of the outermost orm.transaction(), so that dbsp handles its expiry',
	],
	[
		'idle_in_transaction_session_timeout',
		'use the idleInTransactionTimeoutMs option of orm.transaction(), so that dbsp handles its expiry',
	],
]);

/**
 * Set PostgreSQL parameters for the current transaction only. The values last
 * as long as with `SET LOCAL`. They are sent as a query, which under
 * `repeatable read` or `serializable` can fix the snapshot of the transaction.
 *
 * PostgreSQL decides which names and values exist, and its error is passed on.
 * It cannot check a dotted name while no loaded library has claimed it.
 *
 * @param tx - The instance given to the callback of `orm.transaction()`
 * @param parameters - Values by parameter name; an empty object sends nothing.
 * The order in which PostgreSQL applies them is not specified.
 * @throws PgTransactionOptionsError before anything is sent, outside a
 * transaction, for a value that is not a string, number or boolean, and for
 * `client_encoding`, `transaction_timeout` and
 * `idle_in_transaction_session_timeout`
 *
 * @example
 * ```typescript
 * await orm.transaction(async (tx) => {
 *   await setTransactionParameters(tx, { 'hnsw.ef_search': 100 });
 *   // queries on tx
 * });
 * ```
 */
export async function setTransactionParameters(
	tx: Pick<OrmInstance, 'inTransaction' | 'sql'>,
	parameters: Readonly<Record<string, string | number | boolean>>,
): Promise<void> {
	if (tx.inTransaction !== true) {
		throw new PgTransactionOptionsError(
			'setTransactionParameters() needs the instance given to the callback of orm.transaction(): outside a transaction PostgreSQL drops the setting at once.',
		);
	}
	const entries: readonly (readonly [string, unknown])[] =
		Object.entries(parameters);
	for (const [name, value] of entries) {
		const reason = REFUSED_PARAMETERS.get(name.toLowerCase());
		if (reason !== undefined) {
			throw new PgTransactionOptionsError(
				`setTransactionParameters() cannot change "${name}": ${reason}.`,
			);
		}
		if (!['string', 'number', 'boolean'].includes(typeof value)) {
			throw new PgTransactionOptionsError(
				`setTransactionParameters() needs a string, number or boolean for "${name}".`,
			);
		}
	}
	if (entries.length === 0) return;
	const calls = entries.map(
		(_, index) =>
			`pg_catalog.set_config($${2 * index + 1}, $${2 * index + 2}, true)`,
	);
	await tx.sql(`SELECT ${calls.join(', ')}`, entries.flat()).execute();
}
