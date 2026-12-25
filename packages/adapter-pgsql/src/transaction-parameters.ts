import type { OrmInstance } from '@dbsp/core';
import { PgTransactionOptionsError } from './pgsql-adapter.js';

type Parameters = Readonly<Record<string, string | number | boolean>>;

/** The driver can work with one `client_encoding` only. */
const REFUSED_PARAMETERS: ReadonlyMap<string, string> = new Map([
	['client_encoding', 'the driver always writes UTF-8'],
]);

/**
 * The expiry of these limits ends the session, which dbsp handles in a
 * transaction only for a limit it was given as an option.
 */
const REFUSED_IN_TRANSACTION: ReadonlyMap<string, string> = new Map([
	...REFUSED_PARAMETERS,
	[
		'transaction_timeout',
		'use the transactionTimeoutMs option of the outermost orm.transaction(), so that dbsp handles its expiry',
	],
	[
		'idle_in_transaction_session_timeout',
		'use the idleInTransactionTimeoutMs option of orm.transaction(), so that dbsp handles its expiry',
	],
]);

function checkedEntries(
	caller: string,
	parameters: Parameters,
	refused: ReadonlyMap<string, string>,
): readonly (readonly [string, unknown])[] {
	const entries: readonly (readonly [string, unknown])[] =
		Object.entries(parameters);
	for (const [name, value] of entries) {
		const reason = refused.get(name.toLowerCase());
		if (reason !== undefined) {
			throw new PgTransactionOptionsError(
				`${caller} cannot change "${name}": ${reason}.`,
			);
		}
		if (!['string', 'number', 'boolean'].includes(typeof value)) {
			throw new PgTransactionOptionsError(
				`${caller} needs a string, number or boolean for "${name}".`,
			);
		}
	}
	return entries;
}

/**
 * Write PostgreSQL parameters as the `options` text of a `pg` pool or client,
 * so that each of its connections starts with them.
 * {@link setTransactionParameters} can replace a value until the outermost
 * transaction ends.
 *
 * PostgreSQL decides which names and values exist, when a connection opens. It
 * cannot check a dotted name while no loaded library has claimed it. Text that
 * is not ASCII needs a database in UTF-8.
 *
 * `pg` ignores this text when the connection string has `options` of its own.
 * A setting that `pg` sends itself, such as `statement_timeout`, wins over it.
 *
 * @param parameters - Values by parameter name; an empty object gives an empty
 * text
 * @throws PgTransactionOptionsError for a value that is not a string, number or
 * boolean, for `client_encoding`, for a name with `=` or `-`, which PostgreSQL
 * would read as another name, and for a NUL character, which ends the text
 *
 * @example
 * ```typescript
 * const pool = new Pool({
 *   connectionString: process.env.DATABASE_URL,
 *   options: connectionParameters({ work_mem: '64MB', 'app.region': 'west' }),
 * });
 * ```
 */
export function connectionParameters(parameters: Parameters): string {
	return checkedEntries(
		'connectionParameters()',
		parameters,
		REFUSED_PARAMETERS,
	)
		.map(([name, value]) => {
			if (/[=-]/.test(name))
				throw new PgTransactionOptionsError(
					`connectionParameters() cannot set ${JSON.stringify(name)}: PostgreSQL has no parameter name with "=" or "-".`,
				);
			const text = `${name}=${value}`;
			if (text.includes('\0'))
				throw new PgTransactionOptionsError(
					`connectionParameters() cannot set ${JSON.stringify(name)}: PostgreSQL text has no NUL character.`,
				);
			return `-c ${text.replace(/[\s\\]/g, '\\$&')}`;
		})
		.join(' ');
}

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
	parameters: Parameters,
): Promise<void> {
	if (tx.inTransaction !== true) {
		throw new PgTransactionOptionsError(
			'setTransactionParameters() needs the instance given to the callback of orm.transaction(): outside a transaction PostgreSQL drops the setting at once.',
		);
	}
	const entries = checkedEntries(
		'setTransactionParameters()',
		parameters,
		REFUSED_IN_TRANSACTION,
	);
	if (entries.length === 0) return;
	const calls = entries.map(
		(_, index) =>
			`pg_catalog.set_config($${2 * index + 1}, $${2 * index + 2}, true)`,
	);
	await tx.sql(`SELECT ${calls.join(', ')}`, entries.flat()).execute();
}
