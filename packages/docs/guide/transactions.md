---
title: Transactions
description: What orm.transaction() guarantees, what it refuses, and what it cannot promise.
---

# Transactions

By default every `orm.select('users')` read and every executed mutation builder (`orm.into(...)`, `orm.modify(...)`, `orm.removeFrom(...)`, `orm.upsertInto(...)`) runs as its own auto-committed statement on a pooled connection. `orm.transaction()` puts a group of them behind one boundary: they commit together, or none of them does.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { eq } from '@dbsp/core';

const adaId = crypto.randomUUID();
const graceId = crypto.randomUUID();
await orm
  .into(orm.tables.users)
  .values([
    {
      id: adaId,
      name: 'Ada',
      email: 'ada@example.com',
      createdAt: new Date(),
      active: true,
    },
    {
      id: graceId,
      name: 'Grace',
      email: 'grace@example.com',
      createdAt: new Date(),
      active: false,
    },
  ])
  .execute();

const result = await orm.transaction(async (tx) => {
  // Use `tx`, never the outer `orm`, for anything that must be inside.
  const { users } = tx.tables;
  await tx
    .modify(users)
    .set({ active: false })
    .where(eq(users.id, adaId))
    .execute();
  await tx
    .modify(users)
    .set({ active: true })
    .where(eq(users.id, graceId))
    .execute();
  return { updated: 2 };
});

if (result.updated !== 2) {
  throw new Error('both updates should commit together');
}
```

The callback receives `tx`, an ORM instance bound to the connection the transaction is running on. Its return value becomes the resolved value of `orm.transaction()`.

## PostgreSQL transaction time limits

Pass the limits in the second argument to `orm.transaction()`. The adapter applies them using `SET LOCAL` before it invokes the callback. Values are in milliseconds and are clamped to 1 through 600,000.

| Option | Bounds |
| --- | --- |
| `lockTimeoutMs` | Waiting to acquire a lock |
| `statementTimeoutMs` | Execution of a single statement |
| `idleInTransactionTimeoutMs` | Time spent idle with a transaction open |
| `transactionTimeoutMs` | Physical transaction duration after PostgreSQL 17 or later arms the timer |

`transactionTimeoutMs` requires PostgreSQL 17 or later and a physical transaction with no active transaction deadline. A savepoint inherits the physical transaction deadline and refuses its own `transactionTimeoutMs`. If dbsp cannot preserve that deadline during savepoint recovery, it rolls back the physical transaction and rejects with `PgTransactionAbortedError`, even when the parent callback catches the savepoint error. The error's cause chain retains the PostgreSQL error when recovery fails on a SQL statement.

When either session-ending limit expires, `transaction()` rejects with `PgTransactionSessionTimeoutError` from `@dbsp/adapter-pgsql`. Its `timeout` identifies the PostgreSQL setting, and `cause` retains the PostgreSQL error. PostgreSQL ends the connection and rolls back the physical transaction.

`stream()` takes `lockTimeoutMs` and `statementTimeoutMs` too. Inside `transaction()`, they apply to the statements that read the stream and to nothing else: a query that you run between two rows keeps the limits of the transaction. For each chunk, dbsp then sends the limits and restores them, so a larger `chunkSize` costs fewer round trips. When such a limit expires, the transaction is aborted, as after any failed statement; run the stream in a [nested transaction](#nested-transactions-are-savepoints) to catch the error and continue. In a transaction with `transactionTimeoutMs`, that recovery is not possible: see above. `isolationLevel` and `readOnly` belong to the whole transaction, so a stream inside `transaction()` refuses them.

## Losing the connection

PostgreSQL can end a connection at any time: an administrator ends the session, the server restarts, or a limit configured on the server expires. The connection then leaves the pool, and what your call returns depends on the scope below. The `cause` of dbsp's error is the one PostgreSQL sent, for example with the code `57P01`, or the driver's error when PostgreSQL sent none. A statement that was running rejects with that error itself.

- **`transaction()` and streams** reject, and PostgreSQL rolls the transaction back. If the connection is lost while the commit itself is running, the call rejects too, but the commit may have succeeded: check your data before you retry.
- **`withPinnedConnection()`** rejects only if a statement runs or is sent after the loss. Otherwise it returns the callback's result, because each completed statement is already committed.
- **`withAdvisoryLock()`** rejects even if every statement succeeded. PostgreSQL released the lock when the connection ended, so another session may have entered while your callback was still running. Work that was already committed stays committed.

If the callback is doing other work at that moment, dbsp reports the loss at the callback's next statement. In a transaction where an earlier statement already failed, that statement still reports the earlier error. If no statement follows, the scopes that reject do so when the callback ends. dbsp cannot stop your code, and rejecting earlier would let you retry while the first attempt is still running. The two session-ending limits of the previous section, set as options, reject without waiting for the callback.

After a loss during the commit, look for the result of the first attempt before you retry. Finding it proves that the commit succeeded. Not finding it proves nothing: PostgreSQL may still be finishing the first commit. So make the second attempt harmless too. Here the user's id is chosen before the transaction, and the insert does nothing if that id exists. The example ends its own session on the first attempt, before the commit:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { eq } from '@dbsp/core';

// PostgreSQL's code is on the error, or on its cause.
const pgCode = (error: unknown): unknown => {
  const { code, cause } = error as {
    code?: unknown;
    cause?: { code?: unknown };
  };
  return cause?.code ?? code;
};

const id = crypto.randomUUID();
let attempts = 0;

const saveUser = () =>
  orm.transaction(async (tx) => {
    attempts++;
    await tx
      .upsert('users')
      .values({
        id,
        name: 'Ada',
        email: `${id}@example.com`,
        createdAt: new Date(),
        active: true,
      })
      .onConflict(['id'])
      .doNothing()
      .execute();
    if (attempts === 1) {
      // Only to show the loss: the session ends itself.
      await tx
        .sql('SELECT pg_catalog.pg_terminate_backend(pg_catalog.pg_backend_pid())')
        .all();
    }
  });

const isSaved = async () =>
  (await orm.select('users').where(eq('id', id)).all()).length === 1;

try {
  await saveUser();
} catch (error) {
  if (pgCode(error) !== '57P01') throw error;
  // The first commit may have succeeded, or may still be running.
  if (!(await isSaved())) await saveUser();
}

if (attempts !== 2 || !(await isSaved())) {
  throw new Error('the second attempt should save the user');
}
```

`57P01` is the code when an administrator ends the session or the server shuts down. A connection cut by the network gives another code, or none.

A client you lent to dbsp stays yours: listen to its `error` event, because Node ends the process when nobody does. For the idle connections of your pool, use `pool.on('error', handler)`.

## PostgreSQL settings

PostgreSQL has settings, which it calls parameters, such as `work_mem`, `role`, or a name of your own such as `app.tenant`. `@dbsp/adapter-pgsql` sets them for two scopes, from the same names and values:

| The value | Use | It holds |
|---|---|---|
| is the same for the whole program | `connectionParameters()`, in the `options` of your pool | on every connection of the pool |
| depends on the user or the request | `setTransactionParameters()`, in `orm.transaction()` | until the outermost transaction ends |

`setTransactionParameters()` can replace a value of the connection, which comes back when the outermost transaction ends.

::: warning Settings that change what you read or write
- `DateStyle`: keep an ISO style, such as `ISO, DMY`. With another style, the driver's default parsers can return `null` for dates and timestamps.
- `IntervalStyle`: with `iso_8601`, the driver's default parser returns an interval as an empty object.
- `array_nulls`: with `off`, PostgreSQL reads a `NULL` in an array sent as text as the word `NULL`. See [Mutations](./mutations).
- `search_path`: it also decides which tables, types, functions and operators PostgreSQL finds when dbsp writes them without a schema, such as pgvector's `<=>`. To choose the schema of your tables, use `orm.withSchema()`.
- `standard_conforming_strings`: PostgreSQL reads the text you write in `tx.sql()` and `raw()` with the value you chose.
:::

### For every connection of a pool

`connectionParameters()` writes the `options` text of a `pg` pool or client. The pool stays yours: dbsp sets nothing itself.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { connectionParameters } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const reportPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  options: connectionParameters({ work_mem: '64MB', 'app.region': 'north west' }),
});
try {
  const { rows } = await reportPool.query(
    "SELECT current_setting('work_mem') AS memory, current_setting('app.region') AS region",
  );
  expect(rows).toEqual([{ memory: '64MB', region: 'north west' }]);
} finally {
  await reportPool.end();
}
```

Do not write a value into that text by hand. A space ends the value, a backslash disappears, and text that comes from outside can set another parameter, such as the role. The function escapes the values. It throws `PgTransactionOptionsError` for:

- a value that is not a string, a number or a boolean;
- `client_encoding`, because the driver always writes UTF-8;
- a name with `=` or `-`, which PostgreSQL would read as another name;
- a NUL character, which PostgreSQL text cannot hold.

- **Names and values.** PostgreSQL checks its own parameters when a connection opens, so a wrong name or value makes the first query fail. It cannot check a name with a dot, such as `app.region`, before the extension that owns the prefix is loaded.
- **Text that is not ASCII** needs a database in UTF-8. In a `LATIN1` database, `café` reads back as `cafÃ©`. Use `setTransactionParameters()` there.
- **Limits that end the session.** `idle_in_transaction_session_timeout` and, from PostgreSQL 17, `transaction_timeout` are accepted here. When one of them expires, PostgreSQL ends the session. For a limit that dbsp reports with its own errors, use the options of `orm.transaction()` instead. dbsp refuses `transactionTimeoutMs` on a connection that already has a `transaction_timeout`.
- **`options` in the connection string.** `pg` then uses that text and ignores the one of the pool, without an error. A role given to the pool is ignored too.
- **The settings that `pg` has itself**, such as `statement_timeout`, `lock_timeout` or `application_name`. Set each one in a single place. A value given to `pg` itself wins over the one in `options`, but `pg` does not send a limit of `0`.

::: warning With PgBouncer
PgBouncer reads `options` itself. Depending on its version and on `track_extra_parameters` and `ignore_startup_parameters`, it applies a parameter, refuses the connection, or drops the value without an error. Read the setting back on a connection before you rely on it. Or use `setTransactionParameters()`, which sends a query and works with session and transaction pooling. See the [PgBouncer configuration](https://www.pgbouncer.org/config.html).
:::

### For one transaction

`setTransactionParameters()` from `@dbsp/adapter-pgsql` sets PostgreSQL parameters for the current transaction only. The values last as long as with `SET LOCAL`. Give it the `tx` of the callback:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { setTransactionParameters } from '@dbsp/adapter-pgsql';

const readWorkMem = async (on: Pick<typeof orm, 'sql'>) => {
  const [row] = await on.sql<{ work_mem: string }>('SHOW work_mem').all();
  if (!row) throw new Error('SHOW returns one row');
  return row.work_mem;
};

await orm.withPinnedConnection(async (pinned) => {
  const before = await readWorkMem(pinned);
  const wanted = before === '64MB' ? '32MB' : '64MB';

  const inside = await pinned.transaction(async (tx) => {
    await setTransactionParameters(tx, { work_mem: wanted });
    // The queries of `tx` now run with this setting.
    return readWorkMem(tx);
  });

  const after = await readWorkMem(pinned);
  if (inside !== wanted || after !== before) {
    throw new Error('the setting should hold inside the transaction only');
  }
});
```

Names and values are sent as bound parameters, in one statement. Values are strings, numbers or booleans. The call rejects with `PgTransactionOptionsError`, before it sends anything, outside a transaction or for any other kind of value. It is meant for the `tx` of `orm.transaction()`, not for a client you lent to dbsp, even with `managedTransactions: true`.

- **How long it holds.** Until the transaction ends. A nested transaction that rolls back restores the previous value. One that succeeds passes its value on to the parent, except for a time limit the nested transaction received in its own options.
- **What can remain.** The value goes away, but something PostgreSQL did with it can stay on the connection. For example, a temporary table sizes the session's buffers from `temp_buffers`, `seed` changes the next `random()` values, and a dotted name the session did not know before can read as an empty string instead of being unknown.
- **Order.** PostgreSQL applies the parameters of one call in no specified order. When one depends on another, use two calls.
- **Snapshot.** The call sends a query, unless it is refused or has no parameter. As the first query of a `repeatable read` or `serializable` transaction, it fixes the snapshot, so later queries do not see what others commit after it. `SET LOCAL` does not do that.
- **Extensions.** Parameters such as pgvector's `hnsw.ef_search` can be set before the extension's library is loaded in the session. PostgreSQL then accepts a misspelled name or an invalid value. When the library loads, PostgreSQL ignores an invalid value with a warning, and the previous valid value or the default applies. It also removes an unknown name with a warning, if the extension reserves its prefix. An unknown name without a dot is rejected at once.
- **Isolation level and access mode.** Choose them with the `isolationLevel` and `readOnly` options when dbsp opens the transaction. PostgreSQL refuses to change `transaction_isolation` or `transaction_deferrable` here, or to turn `transaction_read_only` off.
- **Time limits.** Setting `lock_timeout` or `statement_timeout` this way changes PostgreSQL's value only. The options of `orm.transaction()` decide which expired limits dbsp reports with its own errors.

Three parameters are refused:

- `client_encoding`, because the driver always writes UTF-8.
- `transaction_timeout` and `idle_in_transaction_session_timeout`, because their expiry ends the session. Use the options of `orm.transaction()`, so that dbsp handles it: `transactionTimeoutMs` on the outermost call, and `idleInTransactionTimeoutMs`.

### Bulk writes on a pool that forces custom plans

A pool can set `plan_cache_mode` to `force_custom_plan`, for example so that every query is planned with its own values. PostgreSQL then also plans each foreign-key check again, once per written row. Give the bulk write the default mode back:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { createOrm } from '@dbsp/core';
import { connectionParameters, createPgAdapter, setTransactionParameters } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const bulkPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  options: connectionParameters({ plan_cache_mode: 'force_custom_plan' }),
});
const bulkOrm = createOrm({ schema: db, adapter: createPgAdapter(bulkPool) });

const authorId = crypto.randomUUID();
await bulkOrm
  .into(bulkOrm.tables.users)
  .values({ id: authorId, name: 'Ada', email: 'ada@example.com', createdAt: new Date(), active: true })
  .execute();

const newPosts = Array.from({ length: 1000 }, (_, n) => ({
  id: crypto.randomUUID(),
  title: `Post ${n}`,
  authorId,
  published: false,
  createdAt: new Date(),
}));

await bulkOrm.transaction(async (tx) => {
  await setTransactionParameters(tx, { plan_cache_mode: 'auto' });
  await tx.into(tx.tables.posts).values(newPosts).execute();
});

await bulkPool.end();
```

In one test on PostgreSQL 18.7, inserting 300,000 rows into a table with one foreign key took 49 s with forced custom plans and 13 s with `auto`.

### Filtered vector search

With an HNSW index, pgvector applies the `WHERE` conditions after it has read its candidates from the index, 40 by default. A selective filter can then leave fewer rows than `LIMIT` asks for. Raise `hnsw.ef_search` for that query:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection with pgvector
import { createOrm, eq, schema } from '@dbsp/core';
import { createPgAdapter, rawDistance, setTransactionParameters } from '@dbsp/adapter-pgsql';

await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
await pool.query('CREATE TABLE articles (id int PRIMARY KEY, language text NOT NULL, embedding vector(3) NOT NULL)');
await pool.query('CREATE INDEX ON articles USING hnsw (embedding vector_cosine_ops)');
await pool.query("INSERT INTO articles VALUES (1, 'en', '[1,0,0]'), (2, 'fr', '[1,1,0]'), (3, 'fr', '[0,0,1]')");

const articlesDb = schema({
  articles: {
    id: { type: 'integer', primaryKey: true },
    language: 'text',
    embedding: { type: 'text', dbType: 'vector(3)' },
  },
} as const);
const articlesOrm = createOrm({ schema: articlesDb, adapter: createPgAdapter(pool) });

try {
  const nearest = await articlesOrm.transaction(async (tx) => {
    await setTransactionParameters(tx, { 'hnsw.ef_search': 200 });
    return tx
      .select('articles')
      .columns(['id'])
      .where(eq('language', 'fr'))
      .orderBy(rawDistance('embedding', [1, 0, 0]), 'asc')
      .limit(10)
      .all();
  });
  expect(nearest).toEqual([{ id: 2 }, { id: 3 }]);
} finally {
  await pool.query('DROP TABLE articles');
}
```

A higher value reads more candidates, so the query takes longer. It still does not guarantee that `LIMIT` is reached.

## Aborting with a signal

PostgreSQL applies these limits once dbsp has set them inside the transaction, so none of them covers the wait for a connection. To give up on a call before its commit starts, including that wait, pass an `AbortSignal` as `signal`, for example `AbortSignal.timeout(5000)`. It is accepted on a top-level transaction whose connection comes from the pool.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { PgTransactionAbortSignalError } from '@dbsp/adapter-pgsql';

let gaveUp = false;
try {
  await orm.transaction(
    async (tx) => {
      await tx
        .into(tx.tables.users)
        .values({ id: crypto.randomUUID(), name: 'Ada', email: 'ada@example.com', createdAt: new Date(), active: true })
        .execute();
      await tx.sql('SELECT pg_sleep(2)').all(); // stands for slow work
    },
    { signal: AbortSignal.timeout(500) },
  );
} catch (error) {
  if (!(error instanceof PgTransactionAbortSignalError)) throw error;
  gaveUp = true; // the user was not inserted
}
if (!gaveUp) throw new Error('the transaction should have been aborted');

// The same option on a pinned connection
await orm.withPinnedConnection((pinned) => pinned.sql('SELECT 1').all(), { signal: AbortSignal.timeout(5000) });
```

- **While it waits for a connection**, `transaction()` rejects at once with `PgTransactionAbortSignalError` and never runs the callback. pg cannot withdraw a waiting request, so it keeps its place in the pool's queue; the connection it eventually receives returns to the pool unused. Retrying while the pool is still busy adds another request. Without a positive `connectionTimeoutMillis` on the pool, each one stays queued until a connection is free.
- **While the callback runs**, it rejects with the same error and closes the connection, so PostgreSQL rolls the transaction back. By default a statement in progress first runs to its end on the server, and the transaction keeps its locks until then. Set `statementTimeoutMs` as well to bound that time; the server setting `client_connection_check_interval` makes PostgreSQL look for a closed connection during a statement.
- **Once the commit starts**, the signal has no effect.

On an adapter that takes its connections from the pool, `withPinnedConnection()` and `withAdvisoryLock()` take the same `signal` and reject with `PgPinnedConnectionAbortSignalError`. After it has acquired the lock, `withAdvisoryLock()` can still reject this way while it waits for the unlock to be confirmed, although the callback has returned. An adapter already bound to one connection refuses the option with `PgTransactionOptionsError`. The SQLite adapter has one connection, and refuses it too.

## What it guarantees

- The callback's work commits together, or not at all.
- **A statement issued inside the transaction never executes after the boundary** — not even one you forgot to `await`. It is drained before the commit, or refused.
- A nested `transaction()` is a real savepoint. If you await it and recovery succeeds, you can catch its failure and keep using the parent transaction.
- **A nested `transaction()` must be awaited** before the parent callback returns.
- The connection never returns to the pool with a transaction still open on it.
- dbsp never reports success when nothing committed. PostgreSQL answers `COMMIT` on a broken transaction with the command tag `ROLLBACK`, and dbsp checks.

## Errors, and the one thing that surprises people

Usually, a `throw` inside the callback rolls the transaction back and re-throws the same error. You never call rollback yourself. Cleanup failures can surface over the callback error when dbsp closes the scope. For example, an unawaited raw SQL execution that ends the transaction, a rollback failure or a release failure can retain the callback error as the surfaced error's `cause`. If savepoint recovery loses a physical transaction deadline, the cause chain identifies why recovery failed.

But **catching a database error *inside* the callback does not give you a usable transaction back.**

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
const existingId = crypto.randomUUID();
await orm
  .into(orm.tables.users)
  .values({
    id: existingId,
    name: 'Ada',
    email: 'ada@example.com',
    createdAt: new Date(),
    active: true,
  })
  .execute();

let refused = false;
try {
  await orm.transaction(async (tx) => {
    const { users } = tx.tables;
    try {
      await tx
        .into(users)
        .values({
          id: existingId,
          name: 'Ada again',
          email: 'ada2@example.com',
          createdAt: new Date(),
          active: true,
        })
        .execute();
    } catch {
      // Swallowing the error does NOT put the transaction back in a usable state.
    }

    // This statement is refused. The transaction was aborted by the failure above.
    await tx
      .into(users)
      .values({
        id: crypto.randomUUID(),
        name: 'Grace',
        email: 'grace@example.com',
        createdAt: new Date(),
        active: true,
      })
      .execute();
  });
} catch (error) {
  if (error instanceof Error && error.name === 'PgTransactionAbortedError') {
    refused = true;
  }
}

if (!refused) {
  throw new Error('the aborted transaction should refuse the second insert');
}
```

This is PostgreSQL's own semantics, not a dbsp choice: **a failed statement aborts the whole transaction**, and every statement after it is rejected until the transaction ends. dbsp does not savepoint each statement behind your back, so it cannot hide this from you — and it will not pretend otherwise. It refuses the next statement rather than let it run outside the transaction you believe you are still in.

That paragraph is not a claim you have to take on trust. It is a test. CI runs it against a real PostgreSQL on every pull request that touches these docs, and it fails if the transaction ever accepts that second statement:

```typescript
// doctest: real-db-only — this proves the paragraph above
function errorProperty(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

function assertPgCode(error: unknown, code: string, label: string): void {
  if (errorProperty(error, 'code') !== code) {
    throw new Error(`${label} failed for the wrong reason`);
  }
}

function assertTransactionAborted(error: unknown, label: string): void {
  if (
    !(error instanceof Error) ||
    error.name !== 'PgTransactionAbortedError' ||
    errorProperty(error, 'dbspTransactionAborted') !== true
  ) {
    throw new Error(`${label} was not dbsp's aborted-transaction refusal`);
  }
}

const existing = crypto.randomUUID();
await orm
  .into(orm.tables.users)
  .values({
    id: existing,
    name: 'Ada',
    email: 'ada@example.com',
    createdAt: new Date(),
    active: true,
  })
  .execute();

let duplicateKeyError: unknown;
let refusedStatementError: unknown;
let transactionError: unknown;

try {
  await orm.transaction(async (tx) => {
    try {
      // Duplicate primary key. PostgreSQL aborts the transaction right here.
      await tx
        .into(tx.tables.users)
        .values({
          id: existing,
          name: 'Ada again',
          email: 'ada2@example.com',
          createdAt: new Date(),
          active: true,
        })
        .execute();
    } catch (error) {
      // Caught. And the transaction is still aborted — catching did not heal it.
      duplicateKeyError = error;
    }
    assertPgCode(duplicateKeyError, '23505', 'the duplicate insert');

    try {
      await tx
        .into(tx.tables.users)
        .values({
          id: crypto.randomUUID(),
          name: 'Grace',
          email: 'grace@example.com',
          createdAt: new Date(),
          active: true,
        })
        .execute();
    } catch (error) {
      refusedStatementError = error;
    }
    assertTransactionAborted(refusedStatementError, 'the second insert');
    if (errorProperty(refusedStatementError, 'cause') !== duplicateKeyError) {
      throw new Error('the refusal did not point back to the swallowed statement failure');
    }
  });

  throw new Error('the transaction unexpectedly committed');
} catch (error) {
  transactionError = error;
}

assertTransactionAborted(transactionError, 'transaction()');
if (errorProperty(transactionError, 'cause') !== duplicateKeyError) {
  throw new Error('transaction() rejected for the wrong reason');
}
```

If you genuinely need to carry on past a statement that may fail, isolate it in a nested `transaction()` — that *is* a savepoint, and the section below shows how.

## Nested transactions are savepoints

A `transaction()` inside a `transaction()` is a real `SAVEPOINT`. The parent can catch a statement failure inside that savepoint and continue on the same connection.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { inArray } from '@dbsp/core';

const orderId = crypto.randomUUID();
const extraId = crypto.randomUUID();
const auditId = crypto.randomUUID();

await orm.transaction(async (tx) => {
  const { users } = tx.tables;
  await tx
    .into(users)
    .values({
      id: orderId,
      name: 'Order owner',
      email: 'order@example.com',
      createdAt: new Date(),
      active: true,
    })
    .execute();

  try {
    await tx.transaction(async (nested) => {
      await nested
        .into(nested.tables.users)
        .values({
          id: extraId,
          name: 'Optional extra',
          email: 'extra@example.com',
          createdAt: new Date(),
          active: true,
        })
        .execute();
      throw new Error('extras unavailable');
    });
  } catch {
    // The savepoint rolled back. The order above is still there,
    // and the transaction is still usable.
  }

  await tx
    .into(users)
    .values({
      id: auditId,
      name: 'Audit row',
      email: 'audit@example.com',
      createdAt: new Date(),
      active: true,
    })
    .execute();
}); // commits the outer rows, without the nested row

const rows = await orm
  .select('users')
  .where(inArray('id', [orderId, extraId, auditId]))
  .all();
if (rows.length !== 2 || rows.some((row) => row.id === extraId)) {
  throw new Error('the nested insert should have rolled back to its savepoint');
}
```

The savepoint's name is unguessable by design — see [Raw SQL](./raw-sql) for why that matters.

**A nested `transaction()` must be awaited.** dbsp refuses an unobserved child before the parent commits, even if the child already succeeded. A forgotten `await` cannot leave dbsp guessing whether a savepoint scope was part of the work you meant to commit.

::: warning Nested transactions changed in 3.0.0
Before 3.0.0 a nested `transaction()` did nothing at all — it simply ran your callback on the parent's connection, with no savepoint. So a failure inside it aborted the **whole** transaction, and the pattern above could not work: there was nothing to roll back *to*. It is a real savepoint now, which means a sub-block can fail and be survived. Code that relied on a nested transaction being flat will find it is no longer flat.
:::

## Who owns the connection

`orm.transaction()` runs a transaction on the connection, which means it has to be dbsp's to run one on.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { createPgAdapter } from '@dbsp/adapter-pgsql';

// dbsp owns the pool: it checks out a connection, and transaction() works.
const owned = createOrm({ schema: db, adapter: createPgAdapter(pool) });
await owned.transaction((tx) => tx.sql('SELECT 1').execute());

// You own the client: dbsp is a guest on it.
const client = await pool.connect();
try {
  const guest = createOrm({
    schema: db,
    adapter: createPgAdapter(client, { borrowedClient: true }),
  });
  let refusedBorrowedTransaction = false;
  try {
    await guest.transaction(async () => {});
  } catch {
    // Expected: the connection is not dbsp's.
    refusedBorrowedTransaction = true;
  }
  if (!refusedBorrowedTransaction) {
    throw new Error('borrowed clients must opt in to managed transactions');
  }

  // Unless you say otherwise:
  const delegated = createOrm({
    schema: db,
    adapter: createPgAdapter(client, {
      borrowedClient: true,
      managedTransactions: true, // "run transactions on my client"
    }),
  });
  await delegated.transaction((tx) => tx.sql('SELECT 1').execute());
} finally {
  client.release();
}
```

The declaration is the point. dbsp does not inspect the object you handed it and guess whether it may open a transaction on it — a checked-out client belongs to whoever checked it out, and dbsp refuses rather than assume. On a borrowed client it also savepoints the statements *it* issues, so statement errors can be recovered while the connection remains usable. If an opted-in timeout ends the session, pass the `PgTransactionSessionTimeoutError` to `client.release(error)` to evict the connection from the pool.

## What it cannot promise

**Raw SQL that ends the transaction ends it.** When a raw SQL terminal sends transaction control, PostgreSQL may have applied the command before dbsp receives its reply. The adapter reports the observed outcome and marks the affected managed scope unusable. A rejected `transaction()` can therefore follow a durable PostgreSQL effect.

**Raw savepoint control is a different hazard.** `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` do *not* end the transaction — they rearrange its savepoint stack, which is the stack dbsp is using to keep your nested transactions isolated. `RELEASE SAVEPOINT a` destroys every savepoint established after it, so a raw release can quietly delete the savepoint a nested `transaction()` is relying on. `ROLLBACK TO SAVEPOINT a` keeps the transaction open, but discards every change made after that savepoint and destroys later savepoints. The containment you thought you had can be gone, and so can work you already issued.

Neither is an oversight — it is what an escape hatch is. [Raw SQL](./raw-sql) covers both in full, along with effects outside the normal rollback boundary: advanced sequences, session-level advisory locks, prepared statements, and temp tables created outside the rolled-back transaction.

## Use `tx`, not `orm`

Inside the callback, the outer `orm` is a different connection. Statements sent through it are not in your transaction and will not see its uncommitted work:

```typescript
// doctest: skip — illustrates the wrong pattern
import { eq } from '@dbsp/core';

await orm.transaction(async (tx) => {
  const id = crypto.randomUUID();
  await tx
    .into(tx.tables.users)
    .values({
      id,
      name: 'Uncommitted user',
      email: 'uncommitted@example.com',
      createdAt: new Date(),
      active: true,
    })
    .execute();

  // WRONG — different connection, cannot see the insert
  await orm.select('users').where(eq('id', id)).all();
  await tx.select('users').where(eq('id', id)).all(); // right
});
```

`tx` carries everything the outer `orm` was configured with — schema, hooks, `withSchema()` scoping, default filters. The connection is the only thing that changes.

## Hooks

Hooks fire inside transactions. `QueryHookContext` and `MutationHookContext` both carry `inTransaction?: boolean`; inside `transaction()` it is `true`, and outside a transaction the property is omitted. A hook can still tell the difference — useful when an effect should only happen once the work is actually committed:

```typescript
// doctest: real-db-only — verifies hooks can see transaction scope
const { createHookManager } = await import('@dbsp/core');

const seenScopes: Array<boolean | undefined> = [];
const hooks = createHookManager().observeAfterMutation((ctx, _results) => {
  seenScopes.push(ctx.inTransaction);
});

const hookedOrm = createOrm({ schema: db, adapter, hooks });

await hookedOrm.transaction(async (tx) => {
  await tx
    .into(tx.tables.users)
    .values({
      id: crypto.randomUUID(),
      name: 'Inside transaction',
      email: 'inside@example.com',
      createdAt: new Date(),
      active: true,
    })
    .execute();
});

await hookedOrm
  .into(hookedOrm.tables.users)
  .values({
    id: crypto.randomUUID(),
    name: 'Outside transaction',
    email: 'outside@example.com',
    createdAt: new Date(),
    active: true,
  })
  .execute();

if (seenScopes[0] !== true || seenScopes[1] !== undefined) {
  throw new Error('mutation hooks should distinguish transaction scope');
}
```

For anything that must happen only after a successful commit — publishing an event, sending a mail, or writing an audit trail — do it after `await orm.transaction(...)` returns. A hook cannot know whether the commit will succeed; use a database trigger or transactional outbox when the audit record must be atomic with the write.

## Compile-only mode

`createPgCompileOnlyAdapter()` constructs a connectionless adapter. Calling `orm.transaction()` with it returns a rejected promise before scheduling database work:

```
Cannot execute transaction(): this PgAdapter was constructed without a connection.

To fix: Use createPgAdapter(pool) to execute database operations.
```

To inspect the SQL of the statements a transaction would run, call `.dump()` on the individual builders.

## See also

- [Raw SQL](./raw-sql) — the escape hatch, and exactly what it costs
- [Mutations](./mutations) — insert, update, delete, upsert
- [Locking](./locking) — `FOR UPDATE` / `SKIP LOCKED` inside a transaction
- [Observability](./observability) — `dump()`, hooks, correlation IDs
