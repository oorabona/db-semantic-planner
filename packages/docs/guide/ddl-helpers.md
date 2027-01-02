---
title: DDL Helpers
---

# How to Use DDL Helpers

The DDL helpers give you a type-safe API for table maintenance and index management operations directly from your ORM instance, without writing complete DDL statements; `where`, index `expression`, `using`, and an `alterColumn` `setDefault` given as `{ sql }` or as a string ending in `()` are the raw SQL fragments they accept (see Gotchas). Use this guide when you need to truncate tables, create or drop indexes, alter columns, check table storage size, or export or import a table as CSV — especially in multi-tenant setups where schema scoping matters.

## When

When you need to run DDL operations (TRUNCATE, VACUUM, CREATE/DROP INDEX, ALTER COLUMN) or check
table storage size without writing complete DDL statements. All helpers are available via `orm.tables.<name>` and
use the adapter's configured schema, unless `orm.withSchema()` supplies an explicit multi-tenant
override.

Helper arguments use the names declared by your schema. With PostgreSQL
`dbCasing: 'snake_case'`, for example, `orm.tables.userProfiles` and
`alterColumn('displayName', ...)` address `user_profiles.display_name`.
`indexes.create()` gives a declared index its database name and uses any other
name as given.
The names come from the schema given to `createOrm()`, as in a query, unless the
adapter was created with a `model` of its own, which then gives them. The
PostgreSQL schema is chosen separately: see [Schema Scoping](#schema-scoping).

On PostgreSQL, `indexes.drop()`, `indexes.exists()` and `orm.ddl.dropIndex()` read the live
indexes first. The table helpers look at the indexes of their table, and
`orm.ddl.dropIndex()` at those of the schema. A name designates the index of
that exact name, or the index that your schema declares under it:

- when only one of the two exists, `drop()` removes it;
- when both exist and differ, `drop()` refuses, names both and removes nothing.
  Pass the entry that `indexes.list()` returns: it designates that exact index.
  When that index is on another table or in another schema, `drop()` refuses. When
  it is gone, wherever it was, the entry designates nothing, even if a new index
  has its name;
- when neither exists, `drop()` throws, or does nothing with `ifExists: true`.
  `indexes.drop()` never picks an index of another table: the error names the
  table that holds it.

PostgreSQL removes the indexes attached to an index of a partitioned table with
it, on every partition. Its `orm.ddl.dropIndex()` accepts plain identifiers.
Use `indexes.drop()` for an index whose database name has spaces or quotes.

## API

### Table Maintenance

```typescript
// doctest: skip — mixed API reference + exec-only example; storageSize() requires a real PostgreSQL connection
// TRUNCATE TABLE — remove all rows
orm.tables.users.truncate(options?)
// options: { cascade?: boolean; restartIdentity?: boolean }

// VACUUM — reclaim storage, update statistics
orm.tables.users.vacuum(options?)
// options: { full?: boolean; analyze?: boolean }

// Storage size — total bytes (table + indexes + TOAST)
const bytes = await orm.tables.users.storageSize()
```

### Column Alteration

```typescript
// doctest: skip — API signature reference; not executable code
orm.tables.users.alterColumn(column, options)
// column: string
// options: AlterColumnOptions {
//   type?: string         — new column type expression (e.g. 'text', 'integer')
//   using?: string        — USING clause for type conversion (raw SQL expression)
//   setNotNull?: boolean  — add or drop NOT NULL constraint
//   setDefault?: unknown  — set DEFAULT value
//   dropDefault?: boolean — drop DEFAULT
// }
// returns: Promise<void>
```

### Index Management

```typescript
// doctest: skip — API signature reference; not executable code
// Create an index
orm.tables.users.indexes.create(options)   // options: CreateIndexOptions → Promise<void>

// Drop an index
orm.tables.users.indexes.drop(index, options)  // index: string | IndexInfo, options?: DropIndexOptions → Promise<void>

// List indexes on the table
orm.tables.users.indexes.list(options)
// options?: { namePattern?: string } → Promise<IndexInfo[]>
// IndexInfo: { id: string; name: string; definition: string; unique: boolean; method: string }
// namePattern supports SQL LIKE wildcards: % and _

// Check if an index exists
orm.tables.users.indexes.exists(name)  // name: string → Promise<boolean>
```

**`CreateIndexOptions`** fields:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | `string` | yes | Index name |
| `columns` | `IndexColumnDef[]` | yes | Columns to index |
| `unique` | `boolean` | no | Unique index |
| `ifNotExists` | `boolean` | no | Skip if already exists |
| `dialectOptions` | Adapter-specific object | no | Options interpreted by the selected adapter |

For PostgreSQL, use `PgCreateIndexOptions` from `@dbsp/adapter-pgsql` for type checking when authoring the options.

| PostgreSQL `dialectOptions` field | Type | Description |
|-------|------|-------------|
| `method` | `PgIndexMethod` | Access method such as `btree` (default), `gin`, `gist` or `hnsw` |
| `opclass` | `Record<string, string>` | Per-column operator classes |
| `include` | `string[]` | Covering index columns |
| `with` | `Record<string, unknown>` | Storage parameters |
| `where` | `string` | Partial index predicate in physical SQL |
| `nullsNotDistinct` | `boolean` | `NULLS NOT DISTINCT` on a unique index |
| `concurrently` | `boolean` | Non-blocking CREATE INDEX CONCURRENTLY |

Each expression key accepts its own `dialectOptions.opclass`. The PostgreSQL adapter refuses invalid or unknown fields inside these option objects before running DDL.

When upgrading TypeScript callers, move the PostgreSQL fields on the index and its expression keys into their respective `dialectOptions` objects. Move `IndexMethod` imports to `PgIndexMethod` from `@dbsp/adapter-pgsql`. Existing JavaScript callers can still use the flat options. Mixing flat and nested PostgreSQL options at the same level is rejected.

**`DropIndexOptions`** fields: `{ ifExists?, cascade?, concurrently? }`

### Global Shortcuts

```typescript
// doctest: skip — API signature reference; not executable code
// Drop an index when you don't have a table reference
orm.ddl.dropIndex(name, options)  // name: string, options?: DropIndexOptions → Promise<void>
```

### Schema Scoping

PostgreSQL DDL methods use the adapter's configured schema.
`orm.withSchema('public')` or a tenant schema overrides it. The default is `public`,
whatever the `search_path`. A query without a configured schema follows the
`search_path` instead: configure the schema when the two differ, so that queries
and helpers use the same one.

```typescript
// doctest: skip — exec-only DDL operation; requires a real PostgreSQL connection and table bootstrap
const tenantOrm = orm.withSchema('tenant_42')
tenantOrm.tables.users.truncate()
// SQL: TRUNCATE "tenant_42"."users"
```

### SQLite

SQLite's table helpers operate on `main`. Use `indexes.create()` for column or
expression indexes and `indexes.list()` or `indexes.exists()` to read the live
catalogue. A listed entry can be dropped when its live table and SQL definition
still match, including after recreation with the same definition. A by-name
drop uses SQLite's identifier comparison. Drop the owning constraint to remove
an implicit constraint index.

`truncate()` clears an ordinary table in a write transaction. It refuses
cascading, incoming foreign keys, and DELETE triggers on the table. A
self-referencing `SET NULL` or `SET DEFAULT` requires explicit DELETE if the
table has an UPDATE trigger. SQLite enforces the remaining column and foreign
key constraints on the delete. `restartIdentity: true` resets its
AUTOINCREMENT counter. `alterColumn()` supports `setNotNull: true` and
`setNotNull: false`. Use `migrateSqlite()` for other column alterations.

`storageSize()` returns table and index B-tree bytes when DBSTAT is accessible.
Run file maintenance and statistics directly with `adapter.executeRaw()`.
`adapter.executeDDL()` accepts one native `CREATE`, `ALTER` or `DROP`, including
a complete trigger body.

## Table Transfer (CSV)

`exportCsv()` writes the rows of a table as a stream of CSV bytes. `importCsv()` inserts the rows of such a stream and returns their number. Both are on `orm.tables.<name>`, and the PostgreSQL and SQLite adapters provide them, with the same options and the same file. The sections below describe PostgreSQL. [Transfers with SQLite](#transfers-with-sqlite) says what differs there. An adapter without them refuses: `exportCsv()` throws an `InvalidOperationError` that names the helper, and `importCsv()` rejects with it.

What you export with some options, you import with the same options, into an empty copy of the table: you get the same rows back. That holds when the role may run `COPY FROM` on the copy, when no trigger of the copy changes the rows, and when the table:

- has at least one column;
- has only declared columns, none of them generated;
- has no `INHERITS` child.

It holds whatever `client_encoding` and `TimeZone` each side has, as long as the time zone offset is under 16 hours. It holds whatever `DateStyle`, `IntervalStyle`, `bytea_output` and `extra_float_digits` the import side has. An import that is refused inserts no row.

Both methods use the schema that the helpers use: the one of `orm.withSchema()`, else the one of the adapter, else `public`. They call no hook.

### Write a file

```typescript
// doctest: skip — writes a file on disk
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const file = orm.tables.users.exportCsv();
await pipeline(file, createWriteStream('users.csv'));
console.log(file.rowCount); // the number of rows written
```

### Read a file

```typescript
// doctest: skip — reads a file on disk
import { createReadStream } from 'node:fs';

const inserted = await orm.tables.users.importCsv(createReadStream('users.csv'));
console.log(inserted); // the number of rows inserted
```

Give the stream no `encoding`: the source must give `Uint8Array` chunks, and a `Buffer` is one. A chunk that is a string is refused, and no row stays.

### The two methods

| Call | Returns |
|---|---|
| `exportCsv(options?)` | an object that you iterate once with `for await`. It gives `Uint8Array` chunks. A second iteration throws. |
| `importCsv(source, options?)` | a promise of the number of rows that the import inserted. `source` is an iterable or an async iterable of `Uint8Array`. |

`rowCount` of an export is a number once the iteration has ended normally and PostgreSQL has confirmed the export. It is `undefined` in every other state: before the end, after you left the loop early, and after a failure.

The number that `importCsv()` returns is the one that PostgreSQL gives for the import. A `BEFORE INSERT` trigger that skips a row lowers it. Inside a transaction, the rows stay only if the transaction commits.

`exportCsv()` throws at the call when:

- an option is refused;
- the table has a default filter;
- the table has no declared column;
- the adapter has no `exportCsv`;
- the ORM comes from `withPinnedConnection()` and no transaction is open on its connection.

Everything else rejects the read that is in progress: an adapter without a connection, a setting that the export refuses, and a failure of PostgreSQL or a lost connection after the first chunk. `exportCsv()` sends nothing and takes no connection before the first read.

`importCsv()` does not throw: every refusal is a rejection of its promise, those of the options included.

### The options

Pass the same object to both methods. The call reads it once: a later change of the object changes nothing.

| Option | Default | What is accepted |
|---|---|---|
| `delimiter` | `,` | one character from U+0001 to U+007F, except LF, CR, the `quote`, `.` and `\` |
| `quote` | `"` | one character from U+0001 to U+007F, except LF, CR and `\` |
| `nullText` | empty text | characters from U+0001 to U+007F, without the `delimiter`, the `quote`, LF or CR, and not `\.` |
| `header` | `true` | `true` or `false` |

Anything else is refused before the adapter is called, a value of another type and the name of an unknown option included. PostgreSQL receives exactly the characters that you give.

### What the file holds

- The file is UTF-8, whatever the encoding of the connection.
- Cells are separated by the `delimiter`. A record ends with LF.
- A cell is written between `quote` when it holds the `delimiter`, the `quote`, LF or CR, or when it equals `nullText`. A `quote` inside it is doubled. The text `\.` is written between `quote` when it is the whole record. An export may put other cells between `quote` too, so a reader must accept that.
- A `NULL` is `nullText`, without `quote`. With the defaults, an empty cell is `NULL` and `""` is an empty text.
- With `header: true`, the first record holds the names of the columns as your schema declares them, not the names in the database.
- The columns are all the declared columns, in the order of the schema.
- The rows are the ones that an ordinary read of the table gives to the role, in no promised order. The rows of `INHERITS` children and of partitions are in.

How each kind of column is written:

| Kind of column | Text |
|---|---|
| integers | decimal digits, with `-` |
| `decimal` | decimal digits with the scale of the column, no exponent; `NaN`, `Infinity`, `-Infinity` |
| floats | the shortest text that gives back the same value, an exponent is possible; `NaN`, `Infinity`, `-Infinity` |
| boolean | `t`, `f` |
| text, varchar, uuid, enum | the value |
| date | `2026-02-01` |
| time | `10:00:00`, up to 6 decimals |
| timestamp | `2026-02-01 10:00:00`, up to 6 decimals |
| timestamptz | the same, then an offset such as `+02`, `-03:30` or `+00:09:21`. The offset is the one of the session. |
| json | the JSON text as it is stored |
| jsonb | its JSON text |
| bytes | `\x`, then lowercase hexadecimal |

Any other value is written in the text of its own database: an infinite date, a date before year 1, an array, an interval, a range, a type of an extension. Only a database of the same kind is promised to read it back.

An import reads this format, and two forms that other tools write: CRLF when every record has it, and, with `header: true`, one UTF-8 byte order mark at the start of the file. For any other form of a row, the result is the one of your database and its version, and nothing more is promised. Examples are a `quote` in the middle of a cell, a date without its offset, and a bare record `\.`, which ends the data on PostgreSQL 15 and is a value on PostgreSQL 18.

### What an import does with the header

With `header: true`, the names of the first record say which columns the file has and in which order.

- A name is compared exactly with the declared names. `nullText` does not apply to it. A name may be between `quote` or not.
- A declared column that the file does not have gets its default.
- These are refused before any row is sent: a name that the table does not declare, a name given twice, a `quote` in the middle of a name that is not between `quote` (it reads as a name that the table does not declare), and a source that has no first record.

With `header: false`, the cells are the declared columns, in the order of the schema. An empty table exports no byte with `header: false`, and importing that empty source gives `0`.

An import inserts all the rows or none. The promise rejects with the first error that the transfer receives, from PostgreSQL or from your source, unchanged. When the transfer ends before its source, for whatever reason, dbsp asks the source for nothing more and calls its `return()` if it has one. The promise and the connection do not wait for it, and a failure of `return()` is ignored.

### Where a transfer runs

| The ORM runs on | The transfer runs |
|---|---|
| a pool | on a connection of its own, until the export has been iterated to its end or the import has settled. An export has a transaction of its own. An import that you feed directly from an export needs two connections. |
| `orm.transaction()`, nested ones included | in that transaction |
| a client that you gave with `borrowedClient: true` | in the transaction that is open on it. With none open, one command inserts all the rows of an import (dbsp first sends a `SAVEPOINT`, to learn whether a transaction is open), and an export needs `managedTransactions: true` to open its own: without it, the first read rejects. |
| a client or a pool in the `pipeline` mode of the driver | refused, because the driver would send other statements inside the `COPY` |
| `orm.withPinnedConnection()` or an advisory lock | refused with a message that names `transaction()`, when no transaction is open on its connection. With one open (a `transaction()` or your own `BEGIN`), it runs in it. |

A `transaction()` opened from a pinned connection runs a transfer.

### While a transfer is open

On a connection that you hold (a `transaction()` or a given client), a transfer is open from the first read of an export, or the call of an import, until it ends.

- Every other operation of dbsp on that connection is refused at once: a statement, a second transfer, a nested `transaction()`. A `withSchema()` ORM on the same connection is refused too. The refusal does not wait for the transfer. A `beforeQuery` hook of the refused read has run.
- A transfer that you ask for while a statement is running waits for that statement.
- A `stream()` or `streamRaw()` on the same connection that has been read and not ended refuses the transfer before anything is sent. Read the stream to its end, or leave it, and ask again. The transaction keeps its earlier writes.
- On a given client, dbsp does not see what you send on the client itself. Send nothing on it from the start of a transfer, the call of an import included, until its end.
- An export that is first read after the end of its `transaction()` rejects.

Await every transfer, and read every export to its end or leave the loop. When a scope of dbsp ends while a transfer is open on its connection, the transfer rejects, and so do the `transaction()` and the scopes of dbsp around it, even when a callback catches the error. No write of them stays. A scope is a `transaction()`, or a `withPinnedConnection()` or an advisory lock used in one. It ends when its callback returns or throws, or when its `AbortSignal` fires. An import is open until PostgreSQL has confirmed it. So an `importCsv()` that you forget to await, in a callback that then returns, loses the whole transaction. Nothing waits for the source of an import or for the reader of an export.

When such a scope ends, dbsp stops the transfer on the connection. On a connection that the outermost scope took from a pool, it closes the connection. On a client that you gave, the client stays open and what dbsp opened is rolled back. This waits for the answer of PostgreSQL, and the client is not given back before it. What you did before, such as a `BEGIN` and a write, stays. In a `withPinnedConnection()` or an advisory lock inside your own `BEGIN`, dbsp opened no transaction: the other writes of the callback stay in yours, and you commit it or roll it back. When this recovery fails, the error says so: this is the case of an advisory lock taken in a `transaction()` on a client that you gave. The session still holds the lock after the rollback, and you release it.

An export that you have begun to read keeps its connection until you have read it to its end or left it, also when PostgreSQL has sent all its bytes. On a pool, outside a transaction, that is a connection taken from the pool.

Leaving an export early (`break`, `return()`) is not an error. The transaction stays usable with its earlier writes, and leaving can mean reading the rest of the rows first. When reading the rest fails, `return()` rejects with that error, and the transaction is as after a failed statement. On a pool, outside a `transaction()`, the connection can be closed instead.

### When a transfer fails

| The transfer is refused before it is sent | The transfer fails after it was sent |
|---|---|
| a bad option, a refused setting, a refused header, a place where it does not run | a bad value, a constraint, a failing source, a lost connection |
| the transaction stays usable, with its earlier writes | it acts as an `insert` that fails |

After a failed transfer:

- a `transaction()` is aborted;
- a nested `transaction()` goes back to its savepoint;
- the open transaction of a given client stays usable.

The `statement_timeout` of PostgreSQL applies to a transfer as to any statement. The `query_timeout` of the `pg` driver does not apply to the `COPY` itself: it would drop the command while PostgreSQL still runs it. dbsp replaces it there by the longest delay that Node.js takes, about 24 days. The short commands around the `COPY`, such as `BEGIN` and `COMMIT`, keep it.

Under `transactionTimeoutMs`, a nested transaction keeps the rule of [Transactions](./transactions.md): when the limit cannot be kept, the whole transaction is rolled back.

When the connection is lost, the transfer rejects as any other statement does. An import outside a transaction whose confirmation is lost has an unknown result, as any write.

### Reload a table in one transaction

`truncate()` then `importCsv()` in one `orm.transaction()` empties the table and loads it, or leaves the table as it was.

```typescript
// doctest: skip — reads a file on disk and empties the table
import { createReadStream } from 'node:fs';

await orm.transaction(async (tx) => {
  await tx.tables.users.truncate();
  await tx.tables.users.importCsv(createReadStream('users.csv'));
});
```

When the import rejects (a wrong value, a wrong header) and the rejection leaves the callback, the transaction is rolled back and the old rows are back. A callback that catches a refused header and returns commits the empty table. While the transaction is open, other sessions wait for its end to read the table, from the `truncate()` on.

### Several tables that agree

Export the tables in one `transaction()` with the isolation level `repeatable read`. They all come from one snapshot. The exports run one after the other, because another operation is refused while a transfer is open.

```typescript
// doctest: skip — writes files on disk
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

await orm.transaction(
  async (tx) => {
    await pipeline(tx.tables.users.exportCsv(), createWriteStream('users.csv'));
    await pipeline(tx.tables.posts.exportCsv(), createWriteStream('posts.csv'));
  },
  { isolationLevel: 'repeatable read' },
);
```

### Settings that an export refuses

Neither method changes a setting of your session. The policies, triggers and defaults of the table see what they see for an ordinary statement. So an export needs settings that write the texts of the file:

| Setting | What the export needs |
|---|---|
| `DateStyle` | an ISO style, in any order of day and month |
| `IntervalStyle` | `postgres` |
| `bytea_output` | `hex` |
| `extra_float_digits` | 1 or more |

These are the defaults of PostgreSQL. With another value, whatever the columns of the table, the first read rejects before any byte. The message has the name of the setting, its value and the `SET` to run. The settings are read in the transaction of the rows, right before them.

Set them in one place:

- in the role (`ALTER ROLE ... SET`);
- in the database (`ALTER DATABASE ... SET`);
- in the connection string;
- in the transaction, for example with `setTransactionParameters()` (see [Transactions](./transactions.md)).

`client_encoding` and `TimeZone` can have any value: the file is in UTF-8, and the offset of a `timestamptz` is in the file. An import needs none of these settings.

### Default filters

A table that has a default filter is refused by `exportCsv()`, with a message that names `orm.withoutDefaultFilters()`. That ORM exports all the rows that the role may see. Without this rule, the file would silently hold rows that the reads of the ORM hide, or silently miss rows.

`importCsv()` writes the rows of its source. A default filter of the table does not apply to them.

### Locks

PostgreSQL holds an `ACCESS SHARE` lock on the table for an export and a `ROW EXCLUSIVE` lock for an import, until the end of the transaction. Other sessions can read and write the table. An `ALTER TABLE ... ADD COLUMN` waits.

### Known limits

- **Undeclared columns.** A column of the database that your schema does not declare is not in the file.
- **Targets that PostgreSQL refuses.** PostgreSQL refuses an import into a generated column, a plain view, or a table whose row-level security applies to the role.
- **Tables with `INHERITS` children.** The file of a table that has `INHERITS` children holds their rows too. Loading it back is not promised: all the rows go to the parent, which can refuse them. Partitions are covered.
- **Triggers and defaults.** An import only adds rows. The triggers and the defaults of the table act as for any insert, with their own effects: they can change other rows, and some effects stay after a refused import, such as a sequence that has moved. The `ON INSERT` rules of the table are not used. An import does not move a sequence up to the values that the file gives.
- **`xml`.** A value that is not a whole document is refused on import under `xmloption=document`.
- **Settings that change what an import reads.** `array_nulls=off` turns a `NULL` in an array into the text `NULL`. `lc_monetary` changes how `money` is read, and `search_path` how `regclass` and its kin are read. Keep the same values on both sides, and keep `array_nulls` on.
- **Locks, reload, several tables.** See the sections above: the locks, `truncate()` then `importCsv()` in one transaction, and `repeatable read` for tables that must agree.
- **A given client.** dbsp does not see what you send on the client itself: see "While a transfer is open".
- **Settings that an export refuses.** Where to set them: see "Settings that an export refuses".
- **Order of the rows.** An export promises none.
- **Other databases.** The file goes between PostgreSQL and SQLite for the kinds of column that [Transfers with SQLite](#transfers-with-sqlite) lists. Loading it into another database is not promised.

### Transfers with SQLite

The SQLite adapter writes and reads the same file, with the same options. An import inserts all the rows or none. On a connection that you give, this needs an authorizer that lets the transactions and the PRAGMAs of the adapter pass: under one that ignores them (`SQLITE_IGNORE`), a refused import can leave rows.

Between SQLite and PostgreSQL, the file carries the same values for integers, `decimal`, floats, booleans, `text`, `varchar`, `uuid`, enums, `date`, `time`, `timestamp`, `timestamptz`, `json`, `jsonb` and bytes. A `json` keeps its text. A `jsonb` keeps its JSON value, and its text may be the one that PostgreSQL writes. A list is written as its JSON text and a vector as the JSON list of its numbers: only another SQLite table is promised to read them.

| | PostgreSQL | SQLite |
|---|---|---|
| `NaN`, an infinite number or date, a date out of years 1 to 9999, an array `{a,b}` | written and read | refused by the import |
| a float `-0` | keeps its sign | `0`, in the file and after an import. A vector keeps it. |
| a transfer outside a transaction | on a connection of its own | on the only connection of the adapter, where other operations are refused |
| an import fed by an export | two connections of the pool | two connections on the file, promised in `wal` mode. Otherwise, go through a file. |
| other connections during an import | read and write | read only. In a journal mode other than `wal`, they cannot even read once the import is large. |
| a refusal after the first row was sent, in a `transaction()` | the transaction is aborted | it stays usable with its earlier writes, unless SQLite ended it, as `RAISE(ROLLBACK)` in a trigger does |
| a row that comes before the row that it refers to, in a `transaction()` | accepted | refused, unless you run `PRAGMA defer_foreign_keys = ON` in the transaction first |
| several tables that agree | `repeatable read` | `transaction(..., { readOnly: true })` |
| generated keys after an import | the sequence does not move | the rules of the table for a given key. The import does not reset a counter. |

**The connection.** A transfer holds the connection of its adapter from the first read of an export, or the call of an import, until its end. Operations that came before it go first, and a `transaction()` that is already open goes on to its end. An operation that comes after it is refused at once, from every adapter on the same borrowed connection. To keep answering requests during a transfer, as a server does, open a second adapter on the same file for it.

**An import on its own** runs in one transaction. It takes the writer once the header is accepted, and does not wait for it: when another connection holds it, the import is refused. It accepts its rows in any order, and its commit checks the foreign keys. In a `transaction()`, it runs in a savepoint.

**Where a transfer is refused.** Both methods refuse an adapter without a connection, a callback of `migrateSqlite()` and a connection on which you ran `BEGIN` yourself. An import also refuses a read-only transaction, a connection with `query_only`, and `journal_mode = off`, where SQLite could not undo it. In `withPinnedConnection()`, open a `transaction()` and run the transfer with its ORM. `withSchema()` is refused, as for any operation of this adapter.

**The table.** Both methods look at the real table first. They refuse a view, a virtual table and the tables that belong to it, a table of SQLite itself, a declared column that the table lacks or generates, and two declared names of one column.

**The values.** An export refuses a stored value that a typed read refuses, with the table and the column, and a `NULL` in a column that the schema generates, which an import could not give back. An import applies the rules of an `insert`, and refuses a value that the column would change: a decimal in a `NUMERIC` column that SQLite would store as a float, or a `NULL` that the table replaces by a key or a default. Leave the column out of the file to get a new key or the default. A `timestamptz` without an offset is read in UTC. Neither side takes a cell of a record, the header apart, of more than 536,870,888 bytes, the longest text of Node.js, counted as the file writes it.

**The errors.** When an import refuses a record, its error has a property `where`, such as `importCsv notes, record 151, column id`. Records are counted after the header. An error that a function of yours throws frozen comes back without it. When the commit of an import on its own is refused, `where` is `importCsv notes, at the commit`. dbsp adds no `where` to the refused commit of a `transaction()` around it. An error of SQLite keeps its `errcode`, and an error of your source comes back unchanged. When the connection is lost before it confirms the commit, the error of the import, or of the `transaction()` around it, has `outcomeUnknown: true`: the rows can be there or not.

**The rules of the table** apply as for any insert. Under `ON CONFLICT REPLACE`, a row of the file takes the place of the row that has its key. An authorizer that ignores the inserts of an import makes its count wrong. A stored text that is not valid UTF-8 is written as reads give it, with U+FFFD, and the import cannot give its bytes back.
- **Files from other tools.** Only the forms listed under "What the file holds" are read as written there.

## Examples

### 1. Truncate with cascade and identity reset

```typescript
// doctest: skip — exec-only DDL operation; requires a real PostgreSQL connection and table bootstrap
import { schema, createOrm } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
const __db = schema({ orders: { id: 'integer', total: 'integer' } });
const __orm = createOrm({ schema: __db, adapter: createPgAdapter(pool) });

// Clear orders and all dependent rows, reset auto-increment sequences
await __orm.tables.orders.truncate({ cascade: true, restartIdentity: true })
```

Generated SQL:
```sql
TRUNCATE "public"."orders" CASCADE RESTART IDENTITY
```

### 2. VACUUM FULL with ANALYZE

```typescript
// doctest: skip — exec-only DDL operation; requires a real PostgreSQL connection and table bootstrap
import { schema, createOrm } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
const __db = schema({ events: { id: 'integer', type: 'string', occurredAt: 'timestamp' } });
const __orm = createOrm({ schema: __db, adapter: createPgAdapter(pool) });

// Reclaim storage and update planner statistics (locks table)
await __orm.tables.events.vacuum({ full: true, analyze: true })
```

Generated SQL:
```sql
VACUUM FULL ANALYZE "public"."events"
```

### 3. HNSW vector index

```typescript
// doctest: skip — exec-only DDL operation; requires a real PostgreSQL connection and table bootstrap
import { schema, createOrm } from '@dbsp/core';
import { createPgAdapter, type PgCreateIndexOptions } from '@dbsp/adapter-pgsql';
const __db = schema({ embeddings: { id: 'integer', vector: { type: 'text', dbType: 'vector(384)', nullable: true } } });
const __orm = createOrm({ schema: __db, adapter: createPgAdapter(pool) });

await __orm.tables.embeddings.indexes.create({
  name: 'idx_embeddings_vector_hnsw',
  columns: ['vector'],
  ifNotExists: true,
  dialectOptions: {
    method: 'hnsw',
    opclass: { vector: 'vector_cosine_ops' },
    with: { m: 16, ef_construction: 64 },
  },
} satisfies PgCreateIndexOptions)
```

Generated SQL:
```sql
CREATE INDEX IF NOT EXISTS "idx_embeddings_vector_hnsw"
  ON "public"."embeddings" USING hnsw ("vector" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
```

### 4. Expression index (partial)

Index expressions and `dialectOptions.where` predicates are physical SQL: column names must be
the database names after `dbCasing`, and identifiers in the SQL text are not
rewritten. PostgreSQL requires a key that is not a function call to have its
own parentheses.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import type { PgCreateIndexOptions } from '@dbsp/adapter-pgsql';

await orm.tables.users.indexes.create({
  name: 'idx_users_email_lower',
  columns: [{ expression: 'lower(email)' }],
  dialectOptions: { where: '"active" = true' },
} satisfies PgCreateIndexOptions)
```

Generated SQL:
```sql
CREATE INDEX "idx_users_email_lower"
  ON "public"."users" (lower(email))
  WHERE "active" = true
```

### 5. ALTER COLUMN type with USING

```typescript
// doctest: skip — exec-only DDL operation; requires a real PostgreSQL connection and table bootstrap
import { schema, createOrm } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
const __db = schema({ products: { id: 'integer', name: 'string', price_cents: 'string' } });
const __orm = createOrm({ schema: __db, adapter: createPgAdapter(pool) });

// Convert a text column to integer, with explicit cast
await __orm.tables.products.alterColumn('price_cents', {
  type: 'integer',
  using: '"price_cents"::integer',
})
```

Generated SQL:
```sql
ALTER TABLE "public"."products"
  ALTER COLUMN "price_cents" TYPE integer USING "price_cents"::integer
```

### 6. Index existence check before operation

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
const exists = await orm.tables.users.indexes.exists('idx_users_email')
if (!exists) {
  await orm.tables.users.indexes.create({
    name: 'idx_users_email',
    columns: ['email'],
    unique: true,
  })
}
```

### 7. List indexes and check storage

```typescript
// doctest: skip — exec-only DDL operation; requires a real PostgreSQL connection and table bootstrap
import { schema, createOrm } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
const __db = schema({ embeddings: { id: 'integer', vector: { type: 'text', dbType: 'vector(384)', nullable: true } } });
const __orm = createOrm({ schema: __db, adapter: createPgAdapter(pool) });

// List indexes matching a pattern
const vecIndexes = await __orm.tables.embeddings.indexes.list({
  namePattern: 'idx_embeddings_%',
})

// Check table storage (bytes)
const size = await __orm.tables.embeddings.storageSize()
console.log(`embeddings table: ${(size / 1024 / 1024).toFixed(1)} MB`)
```

## Key Files

- **Option types:** `packages/types/src/adapter.ts` for shared types and `packages/adapter-pgsql/src/ddl/index-operations.ts` for PostgreSQL index options
- **TableDDL / TableIndexes types:** `packages/core/src/dx/table-ddl-types.ts` — public interface
- **Core delegation:** `packages/core/src/dx/orm-instance.ts` — `buildTableDDL()`, delegates all SQL generation to adapter
- **Adapter SQL (tables):** `packages/adapter-pgsql/src/pgsql-adapter.ts` — `generateTruncate()`, `generateVacuum()`, `generateAlterColumn()`
- **Adapter SQL (indexes):** `packages/adapter-pgsql/src/ddl/index-operations.ts` — `generateCreateIndexSQL()`, `generateDropIndexSQL()`

## Gotchas

- **VACUUM cannot run inside a transaction** — calling `vacuum()` will throw if called within a transaction block. The adapter executes it outside any transaction automatically, but if you wrap it manually you'll get a PostgreSQL error.
- **CREATE INDEX CONCURRENTLY cannot run inside a transaction** — use `dialectOptions.concurrently: true` outside explicit transaction blocks.
- **`dialectOptions.where` is raw SQL** — use hard-coded SQL expressions (e.g. `'"active" = true'`).
- **`expression` in `CreateIndexOptions` is raw SQL** — it is not parameterized, and identifiers inside it are not rewritten. Use database column names after `dbCasing`; wrap non-function expression keys in their own parentheses as PostgreSQL requires.
- **`using` and SQL-form `setDefault` in `AlterColumnOptions` are raw SQL** — `using`, `setDefault: { sql }` and a `setDefault` string ending in `()` are emitted as SQL, not parameterized. Write them in code; never build them from request data.
- **`storageSize()` uses `pg_total_relation_size`** — this includes the table heap, indexes, and TOAST storage. For heap-only size use `pg_relation_size`.
- **The adapter generates SQL for these DDL helpers.** Truncate, vacuum and alter-column require the corresponding adapter generator. Both index-drop helpers require the adapter's `dropIndex()`, which reads the live indexes before it removes one. PostgreSQL wrappers forward the `'execute'` argument when delegating `generateCreateIndex()` from an executing helper. The ORM passes its model as the last argument of every helper method: a wrapper that forwards arguments one by one forwards it too, otherwise a PostgreSQL adapter without a `model` of its own takes the names as database names.
- **Adapter-backed identifier checks use the adapter's diagnostic.** PostgreSQL reports `InvalidIdentifierError` with the authored name and its role.
- **`alterColumn` with `setNotNull: true`** triggers a full table scan in PostgreSQL to validate the constraint. On large tables, prefer adding a CHECK constraint first and then promoting it.
