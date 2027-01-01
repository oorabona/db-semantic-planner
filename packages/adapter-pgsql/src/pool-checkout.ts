/**
 * The clients dbsp takes from a pool.
 *
 * node-postgres removes its own `error` listener from a client while it is
 * checked out, and Node ends the process on an `error` event nobody listens to.
 * So dbsp listens from the checkout to the release, and keeps the first failure
 * for the calls that follow it. A client the application lent to dbsp is never
 * watched here: its events belong to the application.
 */

import pg, { type Pool, type PoolClient } from 'pg';

type ErrorListener = (error: Error) => void;

interface PgCheckout {
	/** The error of a statement that ended the session, or may have ended it. */
	fatal?: Error;
	/** Set once the connection is known to be lost. */
	lost?: Error;
	/** Set when one dbsp operation alone sends statements on the client. */
	exclusive?: true;
	stopListening(): void;
}

const checkouts = new WeakMap<object, PgCheckout>();

const SESSION_ENDING_SQLSTATES = new Set([
	'25P03', // idle_in_transaction_session_timeout
	'25P04', // transaction_timeout
	'57P01', // admin_shutdown
	'57P02', // crash_shutdown
	'57P05', // idle_session_timeout
]);

function lostConnectionError(cause: Error): Error {
	return new Error(
		`PostgreSQL connection lost while dbsp held it: ${cause.message}`,
		{ cause },
	);
}

/** Watches a client just taken from a pool. */
function watchPgCheckout<Client extends object>(client: Client): Client {
	// The caller reports a pool that gives no client.
	if (client == null) return client;
	const emitter = client as {
		on?: (event: 'error', listener: ErrorListener) => unknown;
		removeListener?: (event: 'error', listener: ErrorListener) => unknown;
	};
	// The structural pools of the transition APIs need not be event emitters.
	const listens =
		emitter.on !== undefined && emitter.removeListener !== undefined;
	checkouts.get(client)?.stopListening();
	const checkout: PgCheckout = {
		stopListening: () => emitter.removeListener?.('error', onError),
	};
	const onError: ErrorListener = (error) => {
		checkout.lost ??= lostConnectionError(checkout.fatal ?? error);
	};
	checkouts.set(client, checkout);
	if (listens) emitter.on?.('error', onError);
	return client;
}

/**
 * Takes a client from a pool and watches it. Release it with
 * `releasePgCheckout()`. A server can send its greeting and the end of the
 * session together: node-postgres handles both before a promise continues, so a
 * pool of node-postgres gives its client through the callback.
 */
export function connectPgCheckout(pool: Pool): Promise<PoolClient>;
export function connectPgCheckout<Client extends object>(pool: {
	connect(): Promise<Client>;
}): Promise<Client>;
export function connectPgCheckout(
	pool: Pool | { connect(): Promise<object> },
): Promise<object> {
	if (!(pool instanceof pg.Pool)) return pool.connect().then(watchPgCheckout);
	return new Promise((deliver, reject) => {
		const returned: unknown = pool.connect((error, client) => {
			if (client === undefined) reject(error);
			else deliver(watchPgCheckout(client));
		});
		// A pool class of the application may give its client through a promise only.
		if (returned instanceof Promise)
			returned.then((client?: object) => {
				if (client) deliver(watchPgCheckout(client));
			}, reject);
	});
}

/**
 * Says that the operation that took this client keeps it to itself until its
 * release: no caller gets the client. It says nothing of the order in which
 * that operation sends its statements.
 */
export function keepPgCheckoutExclusive(client: object): void {
	const checkout = checkouts.get(client);
	if (checkout !== undefined) checkout.exclusive = true;
}

export function isExclusivePgCheckout(client: object): boolean {
	return checkouts.get(client)?.exclusive === true;
}

/** The loss of a client dbsp took from a pool, or `undefined` while it works. */
export function lostPgCheckout(client: object): Error | undefined {
	return checkouts.get(client)?.lost;
}

/**
 * Notes a statement error that ends the session. The driver gives it to the
 * statement and reports the closed socket later, without PostgreSQL's reason.
 */
export function notePgCheckoutError(client: object, error: unknown): void {
	const checkout = checkouts.get(client);
	if (checkout === undefined || !(error instanceof Error)) return;
	const { code, severity } = error as { code?: unknown; severity?: unknown };
	if (severity === 'FATAL' || severity === 'PANIC') {
		// A certain reason replaces a presumed one, or a socket error.
		checkout.fatal = error;
		checkout.lost = lostConnectionError(error);
	} else if (
		// PostgreSQL localizes severity, so only the driver's event confirms this.
		severity !== 'ERROR' &&
		typeof code === 'string' &&
		SESSION_ENDING_SQLSTATES.has(code)
	)
		checkout.fatal ??= error;
}

/**
 * Ends the connection of a client dbsp took from a pool, whatever runs on it.
 * Returns false for a client that dbsp does not own.
 */
export function closePgCheckout(client: PoolClient, reason: Error): boolean {
	const checkout = checkouts.get(client);
	if (checkout === undefined) return false;
	checkout.lost ??= reason;
	// The pool removes a client that has ended when it is released.
	void (client as unknown as { end(): Promise<void> })
		.end()
		.catch(() => undefined);
	return true;
}

/** Why the pool must drop a client: its session ended, or probably did. */
export function pgCheckoutEnding(client: object): Error | undefined {
	const checkout = checkouts.get(client);
	return checkout?.fatal ?? checkout?.lost;
}

/** Sends a statement on a client, unless its connection is known to be lost. */
export async function queryPgCheckout<Result>(
	client: object,
	send: () => Promise<Result>,
): Promise<Result> {
	const lost = lostPgCheckout(client);
	if (lost) throw lost;
	try {
		return await send();
	} catch (error) {
		notePgCheckoutError(client, error);
		throw error;
	}
}

/** Stops watching a client, before its release. Returns why the pool must drop it. */
export function endPgCheckout(client: object): Error | undefined {
	const ending = pgCheckoutEnding(client);
	checkouts.get(client)?.stopListening();
	checkouts.delete(client);
	return ending;
}

/** Stops watching a client and gives it back. A lost one leaves the pool. */
export function releasePgCheckout<Result>(
	client: { release(error?: never): Result },
	...reason: [error?: unknown]
): Result {
	const lost = endPgCheckout(client);
	return client.release(
		...((lost !== undefined && !reason[0] ? [lost] : reason) as [never?]),
	);
}
