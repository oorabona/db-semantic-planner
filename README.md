# db-semantic-planner

[![npm](https://img.shields.io/npm/v/@dbsp/core)](https://www.npmjs.com/package/@dbsp/core)
[![Tests](https://img.shields.io/badge/tests-36%2C800%2B-brightgreen)](https://github.com/oorabona/db-semantic-planner/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)]()

**The intent-first query planner for PostgreSQL.**

Declare *what* you want. The planner decides *how* to get it — then shows you *why*.

---

## The Problem

Most ORMs hide SQL behind abstractions that break the moment you need to debug a slow query or understand why N+1 is happening. Query builders give you SQL control but no relation handling. When something goes wrong, you're reading source code and guessing. What if the query layer could explain every decision it made?

---

## The Solution

```typescript
const result = orm
  .select('users')
  .where(eq('active', true))
  .include('posts')
  .dump();

// result.sql
// → SELECT users.*, COALESCE(...) AS posts_json
//     FROM users WHERE users.active = $1

// result.plan.decisions
// → [{ type: 'include-strategy', choice: 'json_agg',
//      context: { intentPath: 'include[0]', ... },
//      reasoning: 'Relation users.posts (hasMany, cardinality: many) - using json_agg selected by nested output', ... }]

// result.params → [true]
```

Relation predicates compile to correlated EXISTS expressions. The planner selects include strategies using relation hints, query shape and the choice of the adapter. Inspect its decisions with `dump()`.

---

## Comparison

| Feature | dbsp | Prisma | Drizzle | Kysely |
|---------|:----:|:------:|:-------:|:------:|
| Query plan inspection | Yes | No | No | No |
| Decision transparency | Yes | No | No | No |
| Auto N+1 prevention | Yes | Yes | Yes | No |
| Include strategies | join, json_agg, lateral, cte | [join or query (v7 preview)](https://www.prisma.io/docs/orm/v7/reference/prisma-client-reference#relationloadstrategy-preview) | Partial | No |
| Multi-tenant (schema-per-tenant) | Built-in | Manual | Manual | Manual |
| Type-safe queries | Yes | Yes | Yes | Yes |
| Zero codegen | Yes | No | Yes | Yes |
| PostgreSQL extensions (pgvector, BM25) | Built-in helpers | Raw SQL | Raw SQL | Raw SQL |

See the [full comparison](https://oorabona.github.io/db-semantic-planner/comparison).

---

## Getting Started

### Install

dbsp requires Node.js 24 or later; the packages declare `"node": ">=24"` in `engines`. On the 26 line, use 26.15.1 or later: earlier releases have a [critical vulnerability in `JSON.parse`](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability); Node.js 24 is not affected. CI runs every suite on the version of `.nvmrc` (Node.js 26), the unit suites of the packages and the end-to-end suites on Node.js 24 as well, and the unit suites of the published packages on Node.js 24.0.0, the lowest version they accept. On Node.js 22, see [Node.js 24 or later](https://oorabona.github.io/db-semantic-planner/guide/upgrading#node-js-24-or-later).

dbsp supports PostgreSQL 15 through 18. The catalogue test matrix covers each supported major.

```bash
pnpm add @dbsp/core @dbsp/adapter-pgsql pg
```

### Define Your Schema

```typescript
import { schema, ref } from '@dbsp/core';

const db = schema({
  users: {
    id: { type: 'uuid', primaryKey: true, default: 'gen_random_uuid()' },
    name: 'string',
    email: { type: 'string', unique: true },
    active: { type: 'boolean', default: true },
    createdAt: { type: 'timestamp', default: 'now()' },
  },
  posts: {
    id: { type: 'uuid', primaryKey: true },
    title: 'string',
    content: { type: 'text', nullable: true },
    authorId: ref('users', { as: 'author', inverse: { name: 'posts', many: true } }),
    published: 'boolean',
  },
  comments: {
    id: { type: 'uuid', primaryKey: true },
    body: 'text',
    postId: ref('posts', { as: 'post', inverse: { name: 'comments', many: true } }),
  },
});
```

### Connect and Query

```typescript
import { createOrm, eq } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const orm = createOrm({
  schema: db,
  adapter: createPgAdapter(pool),
});

const activeUsersDump = orm
  .select('users')
  .where(eq('active', true))
  .dump();
```

### Load Relations

```typescript
// doctest: real-db-only — all() loads the nested relations from PostgreSQL.
const usersWithPosts = await orm
  .select('users')
  .include('posts.comments')
  .all();
```

Use the relation names declared by `ref()`. The inverse declarations above name `users.posts` and `posts.comments` and give the table map their to-many cardinality with `many: true`.

### Inspect Everything

```typescript
const dump = orm.select('users').where(eq('active', true)).dump();

console.log(dump.sql);     // SELECT users.* FROM users WHERE users.active = $1
console.log(dump.params);  // [true]
console.log(dump.plan);    // { decisions: [...], warnings: [...] }
```

See the [Getting Started guide](https://oorabona.github.io/db-semantic-planner/guide/getting-started) for the full walkthrough.

---

## Features

**Semantic Planning** — Relation predicates use EXISTS. The planner also selects include strategies for queries with related data.

```typescript
// doctest: typecheck
import { schema, ref, createOrm, eq, some } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __db = schema({
  users: { id: 'integer', name: 'string' },
  posts: { id: 'integer', userId: ref('users', { inverse: { name: 'posts', many: true } }), published: 'boolean' },
} as const);
const __orm = createOrm({ schema: __db, adapter: createPgCompileOnlyAdapter() });

// Find users with at least one published post
__orm.select('users')
  .where(some(__db.tables.users.posts, (p) => eq(p.published, true)))
  .dump();
// → WHERE EXISTS (SELECT 1 FROM "posts" WHERE ...)
```

**Observability** — Select and mutation dumps expose SQL and bound values in `params`. Planned reads also expose their plan. Subquery dumps expose their query intent.

```typescript
const { sql, params } = orm.insert('users')
  .values({ name: 'Alice', email: 'alice@example.com' }).dump();
```

**Multi-tenant** — `withSchema()` qualifies ORM-generated table names with the configured schema. Use `orm.sql(text, params)` for caller-authored SQL and qualify its table names explicitly when targeting a schema.

```typescript
const tenantOrm = orm.withSchema('acme_corp');
tenantOrm.select('users').dump();
// → SELECT users.* FROM acme_corp.users
```

**Expression Primitives** — Build expressions with `op()`, `fn()`, `exprRef()` and `cast()`.

```typescript
orm.select('users').columns([fn('lower', exprRef('name')).as('normalized_name')]).dump();
```

**Recursive Queries** — Hierarchies via `include({ recursive: true })` with automatic CTE generation.

```typescript
orm.select('categories').where(eq('id', '550e8400-e29b-41d4-a716-446655440000'))
  .include('parent', { recursive: true, direction: 'ancestors' })
  .dump();
```

**Mutations** — Insert, update, delete, upsert with RETURNING support and full `dump()` observability.

```typescript
orm.upsert('users').values({ email: 'alice@example.com', name: 'Alice' })
  .onConflict(['email']).doUpdate().dump();
```

**NQL** — Pipe-based query language for CLI/REPL exploration.

```
users | where active = true | select id, name | limit 10
```

**DDL Management** — Schema introspection, diff, and migration generation against a live PostgreSQL instance. `@dbsp/adapter-pgsql` exports the PostgreSQL index method type `PgIndexMethod`.

Save the declaration with `export default db` in `dbsp.schema.ts`. With `@dbsp/cli` installed, compare it with the live database.

```bash
pnpm exec dbsp verify --schema ./dbsp.schema.ts --db "$DATABASE_URL"
```

**pgvector + ParadeDB** — PostgreSQL adapter helpers for vector search and BM25 on databases with the corresponding extensions. For a `vector` column, order by L2 distance to find the nearest rows.

```typescript
import { l2Distance } from '@dbsp/adapter-pgsql';
const nearest = orm.select('documents')
  .orderBy(l2Distance('embedding', [0.1, 0.2, 0.3])).limit(10).dump();
```

**Range Operators** — First-class PostgreSQL range type support: `rangeOverlaps()`, `rangeContains()`, `rangeContainedBy()` covering `daterange`, `int4range`, `tsrange`, and friends. No raw SQL needed.

**Observability Metadata** — Pass `{ queryName, correlationId }` to `.dump()` to include request context in the returned metadata.

```typescript
const requestId = 'req-abc-123'; // typically req.headers['x-request-id']
const dump = orm.select('users').where(eq('active', true))
  .dump({ queryName: 'list-active-users', correlationId: requestId });
// dump.meta?.correlationId === requestId
```

**Silencing warnings** — Using a `raw()` expression emits a warning on each non-production compile. Replace the logger to silence or redirect it:

```typescript
import { setLogger, silentLogger } from '@dbsp/core';

setLogger(silentLogger);
```

See [Production: Observability & Logging](https://oorabona.github.io/db-semantic-planner/guide/production#observability--logging) for the warning categories and what silences each.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        @dbsp/cli                                │
│  dbsp generate | dbsp verify | dbsp repl                        │
└──────────────────────────────┬──────────────────────────────────┘
                               │
┌──────────────────────────────┼──────────────────────────────────┐
│                              ▼                                  │
│  @dbsp/core                                                     │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐ │
│  │  ModelIR    │  │  IntentAST  │  │  Semantic Planner       │ │
│  │  (Schema)   │→→│  (Query)    │→→│  (Plan + Decisions)     │ │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘ │
│  ┌─────────────────────────────────────────────────────────┐   │
│  │  DX Layer: schema(), createOrm(), eq(), ref(), …        │   │
│  └─────────────────────────────────────────────────────────┘   │
└──────────────────────────────┬──────────────────────────────────┘
                               │ implements Adapter
                               ▼
┌─────────────────────────────────────────────────────────────────┐
│  @dbsp/adapter-pgsql                                            │
│  ┌─────────────────────────────────────────────────────────┐   │
│  │  SQL Compiler (PlanReport → PostgreSQL AST → SQL)       │   │
│  │  PgAdapter    (with a pg Pool or connectionless)        │   │
│  └─────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────┘
```

The core package plans queries against schema models. It asks the adapter how to read an ordinary include; a recursive include, and on PostgreSQL an NQL include from a bound name, have a fixed strategy. The PostgreSQL adapter translates those plans into parameterized SQL through its PostgreSQL AST compiler and also provides PostgreSQL-specific helpers and DDL.

---

## Packages

| Package | npm version | Description |
|---------|-------------|-------------|
| `@dbsp/core` | 11.0.0 | Schema DSL, query intents, semantic planner, ORM API |
| `@dbsp/adapter-pgsql` | 13.0.0 | PostgreSQL compilation and execution with a pg Pool |
| `@dbsp/types` | 10.0.0 | Shared types for adapters, schema models, intents and plans |
| `@dbsp/nql` | 5.0.0 | Natural Query Language parser (Chevrotain) |
| `@dbsp/cli` | 8.0.0 | CLI commands including `generate`, `verify` and `repl` |
| `@dbsp/mcp-server` | — | Private MCP server scaffold |

---

## Quality

The 2026-12-19 Monocart coverage baseline combines unit tests and PostgreSQL E2E tests at [`a722fff3`](https://github.com/oorabona/db-semantic-planner/commit/a722fff39f4c34a492bed409f28fc8a72958010b).

| Package | Lines | Branches | Functions |
|---------|------:|---------:|----------:|
| `@dbsp/core` | 94.80% | 94.86% | 96.15% |
| `@dbsp/adapter-pgsql` | 90.80% | 83.63% | 93.05% |
| `@dbsp/types` | 96.75% | 94.22% | 96.63% |
| `@dbsp/nql` | 94.27% | 72.68% | 97.43% |
| `@dbsp/cli` | 76.50% | 73.20% | 93.64% |

---

## Documentation

Full documentation is published on [GitHub Pages](https://oorabona.github.io/db-semantic-planner/).

| Guide | Description |
|-------|-------------|
| [Getting Started](https://oorabona.github.io/db-semantic-planner/guide/getting-started) | Full walkthrough from schema to first query |
| [ORM API Reference](https://oorabona.github.io/db-semantic-planner/api/orm-api) | Complete TypeScript API reference |
| [NQL Reference](https://oorabona.github.io/db-semantic-planner/nql/) | Pipe-based query language syntax |
| [CLI Usage](https://oorabona.github.io/db-semantic-planner/guide/cli-usage) | `generate`, `verify`, `repl` commands |
| [Joins Guide](https://oorabona.github.io/db-semantic-planner/guide/joins) | Manual joins, LATERAL, DISTINCT ON |
| [Expression Primitives](https://oorabona.github.io/db-semantic-planner/guide/expression-primitives) | `op()`, `fn()`, `ref()`, `cast()` |
| [DDL Helpers](https://oorabona.github.io/db-semantic-planner/guide/ddl-helpers) | Schema diff and DDL generation |
| [Full-text Search](https://oorabona.github.io/db-semantic-planner/guide/full-text-search) | pgvector and ParadeDB BM25 |
| [Recursive CTEs](https://oorabona.github.io/db-semantic-planner/guide/recursive-cte) | Tree traversal with `include()` |
| [Comparison](https://oorabona.github.io/db-semantic-planner/comparison) | dbsp and other query libraries |
| [Examples](./examples) | Runnable schemas with TypeScript declarations, DDL and seed data |

---

## Contributing

Contributions are welcome. Please open an issue before submitting a large pull request so we can align on direction. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup instructions, coding conventions, and the PR process.

---

## License

MIT — see [LICENSE](LICENSE).
