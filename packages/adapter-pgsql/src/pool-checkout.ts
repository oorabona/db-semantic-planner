/**
 * The clients dbsp takes from a pool.
 *
 * node-postgres removes its own `error` listener from a client while it is
 * checked out, and Node ends the process on an `error` event nobody listens to.
 * So dbsp listens from the checkout to the release, and keeps the first failure
 * for the calls that follow it. A client the application lent to dbsp is never
 * watched here: its events belong to the application.
 */

type ErrorListener = (error: Error) => void;

interface PgCheckout {
	/** The error of a statement that ended the session, or may have ended it. */
	fatal?: Error;
	/** Set once the connection is known to be lost. */
	lost?: Error;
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

/** Watches a client just taken from a pool. Release it with `releasePgCheckout()`. */
export function watchPgCheckout<Client extends object>(client: Client): Client {
	const emitter = client as {
		on?: (event: 'error', listener: ErrorListener) => unknown;
		removeListener?: (event: 'error', listener: ErrorListener) => unknown;
	};
	checkouts.get(client)?.stopListening();
	const checkout: PgCheckout = {
		stopListening: () => emitter.removeListener?.('error', onError),
	};
	const onError: ErrorListener = (error) => {
		checkout.lost ??= lostConnectionError(checkout.fatal ?? error);
	};
	checkouts.set(client, checkout);
	// The structural pools of the transition APIs need not be event emitters.
	emitter.on?.('error', onError);
	return client;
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
		checkout.fatal ??= error;
		checkout.lost ??= lostConnectionError(error);
	} else if (
		// PostgreSQL localizes severity, so only the driver's event confirms this.
		severity !== 'ERROR' &&
		typeof code === 'string' &&
		SESSION_ENDING_SQLSTATES.has(code)
	)
		checkout.fatal ??= error;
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
	const checkout = checkouts.get(client);
	checkouts.delete(client);
	checkout?.stopListening();
	return checkout?.fatal ?? checkout?.lost;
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
