---
title: DDL Helpers
---

# How to Use DDL Helpers

The DDL helpers give you a type-safe API for table maintenance and index management operations directly from your ORM instance, without writing complete DDL statements; `where`, index `expression`, `using`, and an `alterColumn` `setDefault` given as `{ sql }` or as a string ending in `()` are the raw SQL fragments they accept (see Gotchas). Use this guide when you need to truncate tables, create or drop indexes, alter columns, or check table storage size — especially in multi-tenant setups where schema scoping matters.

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
and helpers reach the same table.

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
