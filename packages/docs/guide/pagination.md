---
title: Pagination
description: Four patterns for paginating queries with @dbsp/core — offset, cursor, streaming, and manual builder loops.
---

# Pagination

`@dbsp/core` query builders are **immutable**: every method call (`.where()`, `.limit()`, `.offset()`, etc.) returns a new builder instance. Awaiting `.all()` returns a plain `TResult[]` array — not a builder — so you cannot chain further methods on the result.

This single design constraint leads to four idiomatic pagination patterns. Understanding which to pick matters, because the wrong choice can cause correctness issues (skipped or duplicated rows) or severe performance degradation on large tables.

## Why immutability changes how you paginate

```typescript
// doctest: skip — illustrates the wrong mental model; result is an array, not a builder
import { eq } from '@dbsp/core';

const result = await orm.select('users').where(eq('active', true)).limit(10).all();
// TypeError: result.offset is not a function
result.offset(10).all();
```

The correct mental model: keep a **base builder** and derive page-specific builders from it.

---

## Pattern matrix

| Use case | Pattern | Method |
|---|---|---|
| UI with `?page=N` URL and total/totalPages for a page navigator | B | `.paginate({ page, perPage })` |
| Infinite scroll, public API, large dataset | C | `.cursorPaginate({ cursor, limit })` |
| ETL / background export over an entire table | D | `.stream({ chunkSize })` |
| Ad-hoc loop with custom batch logic | A | Base builder + `.offset()` derivative |

---

## Pattern A: Derivable builder loop (manual offset)

Every builder is a value. Calling `.offset(n)` on a builder returns a new builder with that offset applied — the original is unchanged. This lets you define a reusable base query once and derive each page from it:

```typescript
// doctest: skip — requires a real PostgreSQL connection
import { eq } from '@dbsp/core';

const baseQuery = orm
  .select('users')
  .where(eq('active', true))
  .orderBy('createdAt', 'desc')
  .limit(100);

for (let page = 0; ; page++) {
  const batch = await baseQuery.offset(page * 100).all();
  if (batch.length === 0) break;
  for (const user of batch) {
    // process user
  }
}
```

**When to use:** ad-hoc scripts where you need full control over retry logic, error handling, or conditional branching between batches. Not recommended for tables larger than ~10k rows — see [Pattern C](#pattern-c-cursorpaginate-recommended-for-large-datasets) for the performant alternative.

---

## Pattern B: `paginate()` — offset with metadata

`.paginate()` executes two queries internally: one for the page of data, one `COUNT(*)` for the total. The result carries all metadata needed to render a page navigator.

```typescript
// doctest: skip — requires a real PostgreSQL connection
import { eq } from '@dbsp/core';

let page = 1;
while (true) {
  const result = await orm
    .select('users')
    .where(eq('active', true))
    .orderBy('createdAt', 'desc')
    .paginate({ page, perPage: 20 });

  // result.data                        — User[]
  // result.pagination.page             — current page number (1-indexed)
  // result.pagination.perPage          — items per page
  // result.pagination.total            — total row count (only when withCount: true)
  // result.pagination.totalPages       — total page count (only when withCount: true)
  // result.pagination.hasNextPage      — boolean
  // result.pagination.hasPrevPage      — boolean

  for (const user of result.data) {
    // process user
  }

  if (!result.pagination.hasNextPage) break;
  page++;
}
```

**Options** (`PaginateOptions` — `pagination-types.ts:35`):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `page` | `number` | `1` | Page number (1-indexed) |
| `perPage` | `number` | `20` | Rows per page |
| `withCount` | `boolean` | `true` | Run the extra `COUNT(*)` query |

**Result** (`PaginatedResult<T>` — `pagination-types.ts:59`):

| Field | Type | Note |
|-------|------|------|
| `data` | `T[]` | Current page rows |
| `pagination.page` | `number` | |
| `pagination.perPage` | `number` | |
| `pagination.total` | `number \| undefined` | Only present when `withCount: true` |
| `pagination.totalPages` | `number \| undefined` | Only present when `withCount: true` |
| `pagination.hasNextPage` | `boolean` | |
| `pagination.hasPrevPage` | `boolean` | |

### What the total counts

`pagination.total` is the number of rows the builder's read returns without its page. The count is a second read of the same builder, without the page's `limit` and `offset`: it runs the `beforeQuery` hooks again, then the default filters, and is wrapped as `SELECT count(*) FROM (<the read>)`, so a `distinct()`, a `groupBy()`, an aggregate column, a join and an inner include count the rows they return.

- The page replaces the query's own `limit()` and `offset()`, and the total ignores them. A `beforeQuery` hook sees the count's intent without them; a filter it adds only to reads that have a `limit` reaches the page and not the total, and a `limit` or `offset` it sets on the count applies to the count.
- The count takes no row lock; the page keeps PostgreSQL's locking, which also locks the rows its `OFFSET` steps over. With `skipLocked()`, the page skips the rows other transactions lock, and the total still counts them.
- The count leaves out the ordering keys that are columns. An ordering key that is an expression stays, since it can make the read one group, and the count then sorts too. Under `distinctOn()` the whole ordering stays, since it decides which row each key keeps.
- The count keeps the selected columns, so a volatile function there, such as `nextval()`, can run for every counted row: a `nextval()` column advances its sequence for the page rows and again for the counted rows. Pass `withCount: false` for such a read.
- The page and the total are two statements. Under `read committed`, a write that commits between them can make the total disagree with the page; run both in one snapshot with `orm.transaction((tx) => read(tx).paginate(...), { isolationLevel: 'repeatable read' })`.
- An `afterQuery` hook receives the count read's rows, `[{ _count }]`. A hook that returns `undefined` keeps them; a hook that replaces them returns one row. The rows the last hook leaves must be one row with a whole, non-negative `_count`, which is the total; other rows are refused.
- A `beforeQuery` hook that turns the count into an exists read is refused.
- A total above `Number.MAX_SAFE_INTEGER` throws a `RangeError`.
- The count runs only on an adapter that declares it counts reads; on another adapter, `paginate()` refuses before the page read and `withCount: false` still works.

::: tip Skip the COUNT for better performance
The `COUNT(*)` can dominate query time on large tables. If your UI only needs hasNextPage/hasPrevPage (e.g. "load more" buttons rather than a numbered page navigator), pass `withCount: false`:

```typescript
// doctest: skip — requires a real PostgreSQL connection
const result = await orm.select('users').paginate({ page: 1, perPage: 20, withCount: false });
// result.pagination.total and result.pagination.totalPages are undefined
```
:::

**When to use:** REST APIs exposing `?page=N&perPage=M` where the client needs total/totalPages to render a page navigator. Switch to cursor pagination if the table grows past ~10–50k rows.

---

## Pattern C: `cursorPaginate()` — recommended for large datasets

Cursor-based pagination avoids `OFFSET` entirely. Instead of asking PostgreSQL to scan and discard N rows, it uses the last row's value as a bookmark to resume from.

```typescript
// doctest: skip — requires a real PostgreSQL connection
import { eq } from '@dbsp/core';

let cursor: string | null = null;
while (true) {
  const result = await orm
    .select('users')
    .where(eq('active', true))
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .cursorPaginate({ cursor, limit: 20 });

  // result.data        — User[]
  // result.nextCursor  — opaque string | null
  // result.prevCursor  — opaque string | null
  // result.hasNextPage — boolean
  // result.hasPrevPage — boolean

  for (const user of result.data) {
    // process user
  }

  if (result.nextCursor === null) break;
  cursor = result.nextCursor;
}
```

**Options** (`CursorPaginateOptions` — `pagination-types.ts:92`):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `cursor` | `string \| null` | `null` | Cursor from another page of the same query; `null` starts from the first row, or from the last one with `direction: 'backward'` |
| `limit` | `number` | `20` | Rows per page |
| `direction` | `'forward' \| 'backward'` | `'forward'` | Pagination direction |

**Result** (`CursorPaginatedResult<T>` — `pagination-types.ts:118`):

| Field | Type | Note |
|-------|------|------|
| `data` | `T[]` | Current page rows |
| `nextCursor` | `string \| null` | Pass as `cursor` with `direction: 'forward'` (the default) to read the following page; `null` when `hasNextPage` is false |
| `prevCursor` | `string \| null` | Pass as `cursor` with `direction: 'backward'` to read the preceding page; `null` when `hasPrevPage` is false |
| `hasNextPage` | `boolean` | More rows after this page |
| `hasPrevPage` | `boolean` | More rows before this page |

Both cursors and both flags follow the query's order, whichever `direction` the page was read in. The query looks one row ahead in the direction it reads. On the other side, the flag is true whenever a `cursor` was given, so that page can turn out empty if its rows changed in the meantime.

A page that read no row has no cursor, even when a flag is true. On PostgreSQL, cursors and flags are computed before `afterQuery` hooks run, so a hook that removes rows does not change them.

**Why prefer over offset pagination:**

- **No OFFSET cost** — `OFFSET 100000` forces PostgreSQL to scan and discard 100,000 rows before returning any results. Cursor pagination sends no `OFFSET`; a window function in the projection can still make it read many rows (see below).
- **Stable on a static result** — an order that uniquely identifies each row visits every row in that result. With concurrent inserts, a resume starts beyond the saved boundary. A row inserted on the side already visited can be missed.
- **Encoded bookmark** — pass it back unchanged. The recipient can decode the ordered values, including values omitted from the result projection. Those values can also appear in query hook parameters.

::: warning Cursor requires a stable, unique-enough orderBy
Duplicate values in the orderBy column can cause rows to be skipped at page boundaries. If `createdAt` has duplicates, add a unique tie-breaker:

```typescript
// doctest: skip — requires a real PostgreSQL connection
// Composite orderBy — tie-break by id to guarantee stable cursor position
orm.select('users').orderBy('createdAt', 'desc').orderBy('id', 'desc').cursorPaginate({ limit: 20 });
```
:::

A matching composite index can bound a direct resumed page when the ordered
columns are non-null, use native comparisons and sort in the same direction.

On PostgreSQL, the cursor never removes rows from the input of a window function in the projection, so `rowNumber()` continues from one page to the next instead of restarting. Three points to know:

- Give the window an order without ties, for example `rowNumber().orderBy('score').orderBy('id')`. PostgreSQL may number tied rows differently from one page to the next.
- PostgreSQL may read every row of the query for each page. From the second page on, it may also evaluate the other projected expressions and included relations for rows outside the page, so a function such as `nextval()` can run for those rows too.
- `.distinct()` with a window function is refused.

`cursorPaginate()` uses the database values that order the page. The PostgreSQL and SQLite adapters return these values beside each row, independently of public column conversions. Resume on the database that issued the cursor. For an adapter without this capability, use `paginate()`. Pass `withCount: false` if the adapter also lacks counted reads. Align the versions of the `@dbsp` packages and check that only one copy of `@dbsp/types` is installed if the PostgreSQL or SQLite adapter reports the cursor capability as unavailable.

Bare and qualified column names and column references work when they identify the same source used by the sort. If a projection alias shadows the key, use `orderBy(exprRef('users.id'))` to name the source explicitly. SQLite applies a resumed window page's boundary after computing the window on the qualifying rows.

The resume honors each key's NULL placement in both directions. Use declared scalar columns with exact comparison values, such as text, integers, decimals, floating-point values, UUIDs and timestamps. Restart pagination if an earlier cursor captured the wrong column or lost precision. Computed sorts, positive offsets and `DISTINCT ON` are refused before PostgreSQL executes the page.

**When to use:** infinite scroll, public APIs, feeds, or any pagination over tables with more than ~10k rows.

---

## Pattern D: `stream()` — ETL and large exports

`.stream()` opens a server-side cursor on PostgreSQL and yields rows one at a time via an async iterator. The full result set is never materialized in memory, making this safe for tables with millions of rows.

```typescript
// doctest: skip — requires a real PostgreSQL connection with pg-cursor configured
import { eq } from '@dbsp/core';

const stream = orm
  .select('users')
  .where(eq('active', true))
  .orderBy('createdAt', 'desc')
  .stream({ chunkSize: 500 });

let count = 0;
for await (const user of stream) {
  await processUser(user);
  count++;
  if (count % 10_000 === 0) {
    console.log(`Processed ${count} rows`);
  }
}
```

**Options** (`StreamOptions` — `pagination-types.ts:17`):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `chunkSize` | `number` | `100` | Rows fetched per cursor batch from PostgreSQL |
| `onStart` | `(dump: Dump) => void` | — | Called once before the first row; receives SQL, params, and plan for observability |

`chunkSize` controls server-side batching — the iterator still yields one row at a time to your loop. Larger values reduce round-trips but increase per-batch memory.

An `onStart` callback is useful for logging or distributed tracing:

```typescript
// doctest: skip — requires a real PostgreSQL connection
const stream = orm.select('users').stream({
  chunkSize: 100,
  onStart(dump) {
    logger.info({ sql: dump.sql, correlationId: dump.meta?.correlationId }, 'stream started');
  },
});
for await (const user of stream) { /* ... */ }
```

**When to use:** background jobs, CSV/Parquet exports, ETL pipelines — anywhere the full dataset cannot fit in Node.js heap. For operational considerations (transactions, connection lifecycle, error handling), see [Production § Streaming Large Results](./production#streaming-large-results).

---

## Common pitfalls

### 1. Chaining on an awaited result

```typescript
// doctest: skip — illustrative error path
const rows = await orm.select('users').all();
rows.offset(10);  // TypeError: rows.offset is not a function
```

`await query.all()` returns `T[]`, not a builder. Hold on to the builder if you need to derive more queries.

### 2. Offset pagination beyond ~10k rows

`OFFSET N` is linear: PostgreSQL scans and discards N rows on every page. For large tables this dominates query time. Switch to `.cursorPaginate()` once the table grows past the point where `EXPLAIN ANALYZE` shows a costly `Rows Removed by Filter` or `Limit` with a high offset.

### 3. `withCount: true` is the default

`.paginate()` runs a `COUNT(*)` query on every call unless you pass `withCount: false`. On a 10M-row table, the count query can be the bottleneck. Disable it when the client does not need total/totalPages.

### 4. Cursor pagination requires a stable orderBy

Duplicate values in the cursor column produce unstable page boundaries — rows can be skipped or re-fetched. Always add a unique tie-breaker (typically `id`) when the primary sort column is not unique.

### 5. Streaming inside a transaction

`stream()` opens a PostgreSQL server-side cursor. This requires an active connection for the duration of the loop. If you wrap a stream in a transaction, the connection is held open until `for await` exits. See [Production § Streaming Large Results](./production#streaming-large-results) for connection-pool implications.

---

## See also

- [Getting Started § Step 9](./getting-started#step-9-pagination) — quick first-encounter intro
- [Queries § Limiting and Offsetting](./queries#limiting-and-offsetting) — basic `LIMIT`/`OFFSET` without pagination wrappers
- [Production § Streaming Large Results](./production#streaming-large-results) — operational concerns for `stream()`
- [API Reference § Pagination](../api/orm-api#pagination) — full method signatures
