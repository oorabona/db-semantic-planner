# How to use raw SQL safely

## When

Use `orm.sql(text, params)` for caller-authored SQL. Pass values as bindings and qualify physical table names when targeting a specific schema. PostgreSQL resolves unqualified names using the session's `search_path`, including on a handle returned by `withSchema()`.

## Inspection and execution

`orm.sql()` prepares a statement. Its `dump()` returns the SQL text and ordered `params` without submitting it. Each dump copies the parameter array and retains the original parameter values, including object references. Review both fields before logging them, since either can contain sensitive data. The imported `sql(fragment)` helper is for SQL expressions in ORM builders.

The legacy `orm.raw()` method has been removed. Replace it with `orm.sql()` and add `all()` wherever you use returned rows or rely on explicit output conversion, including on a `RETURNING` statement whose conversion errors matter. Use `execute()` when only completion matters. It returns `Promise<void>` and discards the rows. `selectExpression().execute()` continues to return rows.

Awaiting the builder by itself leaves it unexecuted. In callbacks that returned the old call, return the terminal's promise. For an intentionally unawaited call, invoke the terminal where you previously submitted the statement. Each terminal invocation submits the statement to the adapter again.

The direct adapter method remains `adapter.executeRaw()`.

## The short version

| | |
|---|---|
| Raw SQL **outside** a dbsp transaction | It is your statement on a pooled connection. Data changes are just PostgreSQL, but committed session changes can affect the next borrower: a plain `SET`, a committed `LISTEN`, prepared statements, temp tables, and session-level advisory locks. Sequence advances are not reclaimed by rollback. |
| Raw SQL **inside** `orm.transaction()` | Read the rest of this page. |
| Raw SQL inside **your own** transaction, on a borrowed client | dbsp savepoints statements **it** issues so dbsp failures do not poison your transaction. Your raw transaction-control SQL is no safer here: `COMMIT` still commits, `ROLLBACK` still rolls back, and savepoint control still changes your savepoint stack. |

## What dbsp guarantees inside a transaction it manages

- The callback's work commits together, or not at all.
- A statement issued inside the transaction **never executes after the boundary** — not even one you forgot to `await`.
- A nested `transaction()` is a real savepoint, and if you await it you can catch its failure without losing the parent's work.
- A nested `transaction()` **must be awaited** before the parent callback returns.
- The connection never returns to the pool with a transaction still open on it.
- dbsp never reports success when nothing committed: PostgreSQL answers `COMMIT` on a broken transaction with the tag `ROLLBACK`, and dbsp checks.

## What it cannot guarantee

**Raw SQL that ends the transaction ends it.**

```ts
// doctest: skip — this demonstrates the hazard. Running it would commit.
await orm.transaction(async (tx) => {
  await tx.into(tx.tables.users).values({ id: idA, name: 'Ada' }).execute();
  await tx.sql('COMMIT').execute();             // ← this commits. Right now.
  await tx.into(tx.tables.users).values({ id: idB, name: 'Grace' }).execute();
});                                             // throws — but Ada is committed
```

PostgreSQL reports what a statement *was* only **after it has run**. So dbsp learns about your `COMMIT` when it is already done. What it does then is everything it still can: it kills the scope, so nothing after it escapes into a transaction that no longer exists, and it throws loudly.

What it cannot do is un-run your statement. **`transaction()` rejecting does not mean nothing was committed.**

When PostgreSQL accepts a request with several commands, dbsp learns their outcomes from the replies. `PREPARE TRANSACTION` and raw savepoint control can also affect the transaction or savepoint stack before dbsp receives the command tag.

**And raw SQL can leave effects outside the rollback boundary.** These survive a rollback: a sequence advanced by `nextval`, a session-level advisory lock such as `pg_advisory_lock`, a prepared statement created with `PREPARE`, and a temp table created outside the transaction being rolled back. A transaction-level advisory lock such as `pg_advisory_xact_lock` is released when the transaction ends.

Do not put `SET` or `LISTEN` in that bucket. A plain `SET` inside a transaction is undone by `ROLLBACK`; both `SET` and `SET LOCAL` are canceled by `ROLLBACK TO SAVEPOINT` when the savepoint predates the command, and `SET LOCAL` never persists past transaction end. A committed plain `SET` still persists on the pooled connection, and `LISTEN` changes the session's registrations only when its transaction commits. dbsp cleans up only what dbsp created.

This is not an oversight. It is what an escape hatch *is*, and the alternative — parsing your SQL to decide what it will do — is exactly the guessing this adapter was rewritten to remove. See [#327](https://github.com/oorabona/db-semantic-planner/issues/327).

## Do this instead

If you need transaction control, **own the transaction**:

```ts
// doctest: real-db-only — checks out a real client and owns a real transaction
const client = await pool.connect();
let committed = false;
try {
  await client.query('BEGIN');

  // dbsp works inside YOUR transaction, and savepoints statements it
  // issues so a failure of its own does not poison it.
  const scopedOrm = createOrm({
    schema: db,
    adapter: createPgAdapter(client, { borrowedClient: true }),
  });
  await scopedOrm
    .into(scopedOrm.tables.users)
    .values({
      id: crypto.randomUUID(),
      name: 'Ada',
      email: 'ada@example.com',
      createdAt: new Date(),
      active: true,
    })
    .execute();
  await client.query('SAVEPOINT my_own');       // yours to manage

  await client.query('COMMIT');
  committed = true;
} finally {
  // The transaction is yours, so ending it is yours too. Release a client while
  // a transaction is still open on it and the next borrower inherits it — which
  // is the whole hazard this page is about. `finally` alone does not save you.
  if (!committed) {
    await client.query('ROLLBACK').catch(() => undefined);
  }
  client.release();
}
```

Note the missing `managedTransactions: true`. Without it, `orm.transaction()` **throws** rather than running a transaction on a connection that is not dbsp's — which is the point. The connection is yours, so the transaction is yours, and dbsp says so instead of guessing.

Send transaction-control commands through the client you own. PostgreSQL applies a transaction-control command sent through a raw SQL terminal before dbsp can report the outcome.

Keep the borrowed client and its transaction open through the terminal's settlement when the command must run in your transaction. Constructing the builder retains the ORM's adapter and leaves the caller's transaction lifetime with the caller.

## Gotchas

- **Raw SQL outside a dbsp transaction still runs on a pooled session.** Avoid session-level changes unless you also reset them, or use a client whose lifetime you control.
- **`transaction()` rejecting is not proof nothing committed** — if the callback used raw transaction control, read the error. `PgRawSqlTransactionControlError` means exactly this happened.
- **An error from PostgreSQL can abort a dbsp-managed transaction.** Catching that statement error leaves the scope aborted, and dbsp refuses later statements in that scope. To recover within a parent transaction, run the risky statement in a nested transaction and catch its rejection after the savepoint rolls back.
- **A conversion error from `all()` occurs after a successful SQL statement.** Let it propagate out of the callback when that write must be rolled back. Catching the conversion error and returning normally can commit the write.
- **On a borrowed client that is inside *your* transaction, dbsp does savepoint its own statements** — because breaking a transaction that belongs to you is not dbsp's right.

## Key files

- `packages/adapter-pgsql/src/pgsql-adapter.ts` — the scope registry, the transaction contract, `PgRawSqlTransactionControlError`
- `tests/e2e/raw-sql-transaction-savepoint.test.ts` — the guarantees above, against a real PostgreSQL
- `tests/e2e/borrowed-client-ownership.test.ts` — who owns the connection, and what follows from that
