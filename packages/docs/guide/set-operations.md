---
title: Set Operations
description: Combine multiple query results with UNION, INTERSECT, and EXCEPT using the @dbsp/core set operation builders.
---

# Set Operations

Set operations combine the results of two or more queries into a single result set. They are the right tool when you need to merge heterogeneous query shapes that a single query with filters or JOINs cannot express cleanly — for example, pulling active users and recent admin accounts from different sources and deduplicating the list.

## Why this matters

The common misconception is "I can use `.include()` or a JOIN for this." Includes and JOINs work on a single root table. Set operations work across queries that may target different tables, different filter combinations, or post-filter aggregations. They also do not add rows to the row set — they combine two already-complete result shapes column-by-column.

---

## The six operators

All six operators are defined in `packages/core/src/dx/set-operation-builder.ts`.

| Method | SQL | Duplicates | Description |
|--------|-----|-----------|-------------|
| `.union(q)` | `UNION` | removed | All rows from both, deduped |
| `.unionAll(q)` | `UNION ALL` | kept | All rows from both, no dedup — faster |
| `.intersect(q)` | `INTERSECT` | removed | Only rows present in both queries |
| `.intersectAll(q)` | `INTERSECT ALL` | kept | Common rows, including duplicates |
| `.except(q)` | `EXCEPT` | removed | Rows in left but not in right |
| `.exceptAll(q)` | `EXCEPT ALL` | kept | Rows in left but not right, with duplicates |

All six return a `SetOperationBuilder<TResult>` which supports `.orderBy()`, `.limit()`, `.offset()`, `.all()`, `.first()`, and `.dump()`. You can chain further set operations on the result (e.g. `q1.union(q2).intersect(q3)`).

---

## Pattern: merging two filtered slices

Combine active users and recently-activated accounts into a single deduped list:

```typescript
import { schema, createOrm, eq, gt } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  users: { id: 'integer', name: 'string', active: 'boolean', activatedAt: 'timestamp' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const active = orm.select('users').where(eq('active', true)).columns(['id', 'name']);
const recentlyActivated = orm.select('users')
  .where(gt('activatedAt', new Date('2024-01-01')))
  .columns(['id', 'name']);

active.union(recentlyActivated).dump();
// SQL: (SELECT "id", "name" FROM "users" WHERE "active" = $1)
// UNION
// (SELECT "id", "name" FROM "users" WHERE "activatedAt" > $2)
// params: [true, 2024-01-01T00:00:00.000Z]
```

Use `.unionAll()` instead of `.union()` when you know there are no duplicates and want to avoid the deduplication sort.

**When to use UNION vs UNION ALL:** `UNION ALL` skips the deduplication step and is significantly faster on large result sets. Use `UNION` only when you need deduplication. `UNION ALL` is almost always the right choice for combining disjoint data sources.

---

## Pattern: combining queries across different tables

Collect all "notable entity" IDs from two unrelated tables — users and organizations — for a shared notification system:

```typescript
import { schema, createOrm, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  users: { id: 'integer', name: 'string', notificationsEnabled: 'boolean' },
  organizations: { id: 'integer', name: 'string', notificationsEnabled: 'boolean' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const notifiableUsers = orm.select('users')
  .where(eq('notificationsEnabled', true))
  .columns(['id', 'name']);

const notifiableOrgs = orm.select('organizations')
  .where(eq('notificationsEnabled', true))
  .columns(['id', 'name']);

notifiableUsers.unionAll(notifiableOrgs).dump();
// SQL: (SELECT "id", "name" FROM "users" WHERE "notificationsEnabled" = $1)
// UNION ALL
// (SELECT "id", "name" FROM "organizations" WHERE "notificationsEnabled" = $2)
```

The column shape must match between both sides — same count, compatible types. The column names in the result come from the left-hand query.

---

## Pattern: audit log diff with EXCEPT

Find rows present in a snapshot table but missing from the current live table — useful for detecting deletions:

```typescript
import { schema, createOrm } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  products: { id: 'integer', sku: 'string', price: 'decimal' },
  products_snapshot: { id: 'integer', sku: 'string', price: 'decimal' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const snapshot = orm.select('products_snapshot').columns(['id', 'sku', 'price']);
const live = orm.select('products').columns(['id', 'sku', 'price']);

snapshot.except(live).dump();
// SQL: (SELECT "id", "sku", "price" FROM "products_snapshot")
// EXCEPT
// (SELECT "id", "sku", "price" FROM "products")
// Rows = products that existed in the snapshot but have been deleted from live
```

---

## Chaining set operations

Set operations return a `SetOperationBuilder` which itself exposes all six methods, so you can chain:

```typescript
// doctest: skip — illustrative chaining example
const combined = q1.union(q2).union(q3);
// SQL: (q1 UNION q2) UNION q3
```

Chaining is left-associative: `(q1 UNION q2) UNION q3`. If you need a different grouping, structure the builders accordingly.

---

## Ordering, limiting and offsetting the combined rows

`.orderBy()`, `.limit()` and `.offset()` on a `SetOperationBuilder` apply to the combined rows, not to one arm:

```typescript
import { schema, createOrm, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  calls: { id: 'integer', path: 'string', line: 'integer', verified: 'boolean' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const arm = (verified: boolean) =>
  orm.select('calls').where(eq('verified', verified)).columns(['id', 'path', 'line']);

arm(true)
  .unionAll(arm(false))
  .orderBy([{ column: 'path' }, { column: 'line', direction: 'desc', nulls: 'last' }])
  .limit(20)
  .dump();
// SQL: SELECT calls.id, calls.path, calls.line FROM calls WHERE calls.verified = $1
// UNION ALL SELECT calls.id, calls.path, calls.line FROM calls WHERE calls.verified = $2
// ORDER BY path ASC, line DESC NULLS LAST LIMIT 20
```

- **Keys.** A key names an output of the **first** query, as PostgreSQL resolves it. A name that query writes is used as PostgreSQL returns it: an alias (`.as('rank')`), cut to 63 bytes as PostgreSQL cuts identifiers, or a column it selects. Otherwise a key may be the result key of exactly one such output: under `dbCasing: 'snake_case'`, a first query that selects `file_path` accepts `orderBy('filePath')` and emits `ORDER BY file_path`. A column reached only through `*`, an expression without an alias, or a name only a later arm uses is refused with `Cannot order a set operation by '<key>': select it there by name or give it an alias.` The later arms line up by position: their own aliases do not matter.
- **Ambiguity.** A name the first query writes twice is refused while the query compiles (`conflicting public key`). Two different written names can still share one result key, such as `file_path` and an alias `"filePath"` under `dbCasing: 'snake_case'`: a key equal to one of these written names orders by that name. A collision that remains in the SQL, such as a written name also returned by an expression without an alias or by a column a `*` returns that the schema does not declare, is refused by PostgreSQL itself with `ORDER BY "<name>" is ambiguous`.
- **Calls.** `orderBy` appends keys on each call; a second `limit` or `offset` replaces the first. Each call returns a new builder.
- **Chaining.** Combining an ordered or capped set operation again keeps its tail inside it: `(a UNION ALL b ORDER BY id LIMIT 2) UNION ALL c`.
- **Adapters.** The three methods need an adapter whose capabilities declare `supportsSetOperationTail`; the PostgreSQL adapter does. With another adapter they throw instead of losing the tail.
- **NQL.** NQL has no clause for a set operation's result: `| order by` after a union is refused. Use the builder.

---

## Common pitfalls

### Column shape must match

Both queries must select the same number of columns with compatible PostgreSQL types. A type mismatch causes a database error at runtime, not a compile-time TypeScript error:

```typescript
// doctest: skip — illustrates the wrong pattern
const q1 = orm.select('users').columns(['id', 'name']);   // id: integer, name: text
const q2 = orm.select('users').columns(['id', 'active']); // id: integer, active: boolean
q1.union(q2); // Runtime error: column 2 types (text vs boolean) don't match
```

### No automatic alias propagation

The result column names come from the left-hand query. Aliases set in the right-hand query are ignored by PostgreSQL:

```typescript
// doctest: skip — alias behavior note
// The result column is named "name", not "fullName":
orm.select('users').columns(['id', 'name'])
  .union(
    orm.select('users').columns(['id', 'name']) // alias on right side is irrelevant
  );
```

### Set operations bypass the semantic planner

Set operation results have no `plan` in their `Dump` (it is `undefined`). Guard with `dump.plan?.decisions` when writing generic observability code that reads plan decisions — see [Observability](./observability):55.

### `js` read types across branches

A column declared with a `js` read type (`{ type: 'bigint', js: 'bigint' }`) is converted in the result only when every branch returns, at that position, a column with the same `js` read type. Two `observedAt` branches of `UNION` come back as `bigint`. When the branches disagree — another `js` read type, or a column with none — the result carries the driver's value unconverted: for a PostgreSQL `bigint`, a string such as `'9007199254740993'`.

A branch whose result columns cannot be matched one to one with its SELECT targets — a `*` target, an unaliased computed column, or a branch over an NQL binding that lists a computed column before a plain one — still refuses a `js` read type with a `NotYetSupportedError` naming #352.

### Locking clauses and set operations

`FOR UPDATE` / `FOR SHARE` lock modifiers cannot be applied to a query that is part of a set operation. Apply locking in a wrapping CTE or in separate queries inside a transaction.

---

## See also

- [Queries](./queries) — base query builder
- [Subqueries](./subqueries) — scalar subqueries and EXISTS patterns
- [Observability](./observability) — dump() and the plan report
- [Transactions](./transactions) — combining multiple operations atomically
