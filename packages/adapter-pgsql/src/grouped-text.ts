/**
 * The way through the adapter for a text of several statements.
 *
 * A managed scope refuses a raw call that returns several results. Only a
 * rollback-only scope registers a sender here, and only dbsp's own scratch
 * work asks for it: `executeRaw` never passes this way, so a caller's text is
 * refused whatever it holds. The command tags are inspected as usual.
 * It returns the number of commands that PostgreSQL ran.
 */
export type PgGroupedTextSender = (sql: string) => Promise<number>;

const senders = new WeakMap<object, PgGroupedTextSender>();

export function registerPgGroupedTextSender(
	scope: object,
	send: PgGroupedTextSender,
): void {
	senders.set(scope, send);
}

export function pgGroupedTextSender(
	scope: object,
): PgGroupedTextSender | undefined {
	return senders.get(scope);
}
