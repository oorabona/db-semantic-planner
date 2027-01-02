---
title: Full-Text Search
---

# How to Use Full-Text Search (ParadeDB BM25)

`fullTextSearch()` and `textScore()` provide a high-level API for BM25 relevance search across one or more text columns, powered by the ParadeDB `pg_search` extension. Use this guide when you need to search user-supplied queries across multiple fields with per-field boost weights and rank results by relevance score.

## When

Use `fullTextSearch()` and `textScore()` when you need BM25 relevance search across
one or more text columns of a table, with optional per-field boost weights.

- Searching with a user-supplied query string across multiple fields (name, body, description)
- Ranking results by BM25 relevance score
- Combining relevance filtering with `ORDER BY` score `DESC`
- Any use case that requires the ParadeDB `pg_search` extension

**Prerequisite:** A BM25 index must exist on the target table (see DDL section below).

**Other databases:** both helpers say what to search, and the adapter writes it. This page shows the PostgreSQL adapter.
`@dbsp/adapter-sqlite` refuses them before it runs any SQL: use its `fts5Match()` and `fts5Score()`. Two engines do not cut
a text into words in the same way, so the rows and the scores of one are not those of the other.

---

## API

### `fullTextSearch(options)` — import from `@dbsp/core`

Produces a `WHERE` filter using the ParadeDB `@@@` operator with per-field boost weights.
`@@@` remains one of the symbolic predicate operators accepted by `op()`; this helper is
the focused API for constructing its ParadeDB operand.

```typescript
// doctest: skip — API signature reference
import {
  fullTextSearch,
  type FullTextSearchField,
  type PredicateExpressionRef,
} from '@dbsp/core';

declare const query: string | unknown;
declare const fields: FullTextSearchField[];

const predicate: PredicateExpressionRef = fullTextSearch({
  query,             // a value (bound once per field) or an expression (compiled per field)
  fields,            // columns to search
  tableAlias: 'docs', // table name or alias as it appears in the FROM clause (a string)
});
```

`FullTextSearchField`:

```typescript
type FullTextSearchField = {
  name: string;   // column name in the BM25 index
  boost: number;  // multiplier (higher = more weight). Use 1.0 as baseline.
};
```

**Generated SQL:**

```sql
tableAlias.* @@@ paradedb.boolean(
  should => ARRAY[
    paradedb.boost(3, paradedb.parse(field => 'name', query_string => $1)),
    paradedb.boost(1, paradedb.parse(field => 'doc', query_string => $2)),
    ...
  ]
)
```

Each field gets its own `$N` parameter slot, all bound to the same query value.

`query` follows the value rule: a plain value (string, number, `null`) is bound, `param(v)` binds `v`, and an
expression is compiled as every field's `query_string` instead of being bound as an object:
`exprRef('search_terms')`, `fn('lower', ...)`, `literal('shoes')`, a `ColumnRef` or a subquery. Parameters inside the
expression (`fn('lower', param(term))`) stay parameters. `tableAlias` must be a string naming the
relation; anything else is refused when `fullTextSearch()` is called.

---

### `textScore(keyField?)` — import from `@dbsp/core`

Produces `paradedb.score("keyField")` for use in `.columns()` and `.orderBy()`.

```typescript
// doctest: skip — API signature reference (TypeScript function signature, not executable code)
import { textScore } from '@dbsp/core';

textScore(keyField?: string | ColumnRef | ExpressionRef): ExpressionRef
// keyField defaults to 'id'
```

**Generated SQL:**

```sql
paradedb.score(id)          -- textScore()
paradedb.score(symbol_id)   -- textScore('symbol_id')
paradedb.score(symbols.id)  -- textScore(orm.tables.symbols.id)
```

A column name or a `ColumnRef` binds no parameters — the key field is a column reference, not a value. An
expression key keeps its own parameters.

---

## Examples

### Basic Full-Text Search

```typescript
import { schema, createOrm, fullTextSearch } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __ftsArticlesDb = schema({
  articles: {
    id: 'uuid',
    title: 'string',
    body: 'text',
    status: 'string',
    searchVector: { type: 'text', dbType: 'tsvector', nullable: true },
  },
} as const);
const __ftsArticlesOrm = createOrm({ schema: __ftsArticlesDb, adapter: createPgCompileOnlyAdapter() });
const searchTerm = 'database internals';

const results = await __ftsArticlesOrm
  .select('articles')
  .where(fullTextSearch({
    query: searchTerm,
    tableAlias: 'articles',
    fields: [
      { name: 'title', boost: 1.0 },
      { name: 'body', boost: 1.0 },
    ],
  }))
  .dump();

// SQL: SELECT articles.* FROM articles WHERE articles.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'title', query_string => $1)), paradedb.boost(1, paradedb.parse(field => 'body', query_string => $2))])
// params: [searchTerm, searchTerm]
```

---

### Field Boosting (name: 3.0, description: 1.0)

Boost makes matches in high-priority fields score higher than matches in
lower-priority fields.

```typescript
import { schema, createOrm, fullTextSearch } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __ftsSymbolsDb = schema({
  symbols: {
    id: 'uuid',
    name: 'string',
    signature: 'string',
    doc_comment: { type: 'text', nullable: true },
  },
} as const);
const __ftsSymbolsOrm = createOrm({ schema: __ftsSymbolsDb, adapter: createPgCompileOnlyAdapter() });
const searchTerm = 'database internals';

const results = await __ftsSymbolsOrm
  .select('symbols')
  .where(fullTextSearch({
    query: searchTerm,
    tableAlias: 'symbols',
    fields: [
      { name: 'name', boost: 3.0 },        // exact name match is most important
      { name: 'signature', boost: 1.5 },    // type signature — medium weight
      { name: 'doc_comment', boost: 1.0 },  // doc text — baseline weight
    ],
  }))
  .dump();

// SQL: SELECT symbols.* FROM symbols WHERE symbols.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(3, paradedb.parse(field => 'name', query_string => $1)), paradedb.boost(1.5, paradedb.parse(field => 'signature', query_string => $2)), paradedb.boost(1, paradedb.parse(field => 'doc_comment', query_string => $3))])
// params: [searchTerm, searchTerm, searchTerm]
```

---

### Combined with ORDER BY Score

Use `textScore()` in both `.columns()` (to surface the score) and `.orderBy()` (to rank).

```typescript
import { schema, createOrm, fullTextSearch, textScore } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __ftsSymbolsScoreDb = schema({
  symbols: {
    id: 'uuid',
    name: 'string',
    doc_comment: { type: 'text', nullable: true },
  },
} as const);
const __ftsSymbolsScoreOrm = createOrm({ schema: __ftsSymbolsScoreDb, adapter: createPgCompileOnlyAdapter() });
const searchTerm = 'database internals';

const results = await __ftsSymbolsScoreOrm
  .select('symbols')
  .columns(['*', textScore().as('score')])            // include score in results
  .where(fullTextSearch({
    query: searchTerm,
    tableAlias: 'symbols',
    fields: [
      { name: 'name', boost: 3.0 },
      { name: 'doc_comment', boost: 1.0 },
    ],
  }))
  .orderBy(textScore(), 'desc')                       // rank by relevance
  .limit(20)
  .dump();

// SQL: SELECT symbols.*, paradedb.score(id) AS score FROM symbols WHERE symbols.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(3, paradedb.parse(field => 'name', query_string => $1)), paradedb.boost(1, paradedb.parse(field => 'doc_comment', query_string => $2))]) ORDER BY paradedb.score(id) DESC LIMIT 20
// params: [searchTerm, searchTerm]
```

---

### Combining with Existing WHERE Conditions

Chain `fullTextSearch()` alongside other filter helpers using `.where()`. Multiple
`.where()` calls are combined with `AND`.

```typescript
import { schema, createOrm, fullTextSearch, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __ftsArticlesWhereDb = schema({
  articles: {
    id: 'uuid',
    title: 'string',
    body: 'text',
    status: 'string',
  },
} as const);
const __ftsArticlesWhereOrm = createOrm({ schema: __ftsArticlesWhereDb, adapter: createPgCompileOnlyAdapter() });
const searchTerm = 'database internals';

const results = await __ftsArticlesWhereOrm
  .select('articles')
  .where(eq('status', 'published'))           // standard equality filter
  .where(fullTextSearch({
    query: searchTerm,
    tableAlias: 'articles',
    fields: [
      { name: 'title', boost: 2.0 },
      { name: 'body', boost: 1.0 },
    ],
  }))
  .dump();

// SQL: SELECT articles.* FROM articles WHERE articles.status = $1 AND articles.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(2, paradedb.parse(field => 'title', query_string => $2)), paradedb.boost(1, paradedb.parse(field => 'body', query_string => $3))])
// params: ['published', searchTerm, searchTerm]
```

---

### Custom Key Field for textScore()

When the BM25 index uses a key field other than `id`, pass the field name explicitly.

```typescript
import { createOrm, schema, textScore } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __ftsUsersDb = schema({ users: { id: 'uuid' } } as const);
const __ftsUsersOrm = createOrm({ schema: __ftsUsersDb, adapter: createPgCompileOnlyAdapter() });

__ftsUsersOrm.select('users')
  .columns(['*', textScore('id').as('relevance')])
  .orderBy(textScore('id'), 'desc')
  .dump();

// SQL: SELECT users.*, paradedb.score(id) AS relevance FROM users ORDER BY paradedb.score(id) DESC
```

---

## DDL: Creating a BM25 Index

A BM25 index must be created before using `fullTextSearch()`. Declare it via the
schema DDL API:

```typescript
import { schema } from '@dbsp/core';

const db = schema(
  {
    articles: {
      id: { type: 'integer', autoIncrement: true, primaryKey: true },
      title: 'text',
      body: 'text',
      status: 'text',
    },
  },
  {
    articles: {
      indexes: [
        {
          columns: ['id', 'title', 'body'],
          method: 'bm25',
          with: { key_field: 'id' },
        },
      ],
    },
  },
);

// Generates:
//   CREATE INDEX IF NOT EXISTS ... ON "articles" USING bm25 ("id", "title", "body")
//   WITH (key_field = 'id')
```

Only columns listed in the BM25 index can be passed as fields to `fullTextSearch()`.
The `key_field` option must match the `keyField` argument to `textScore()`.

---

## Key Files

- `packages/core/src/dx/full-text-search.ts` — `fullTextSearch()`, `textScore()`, type definitions
- `packages/adapter-pgsql/src/__tests__/full-text-search.test.ts` — test suite with SQL snapshots
- `packages/adapter-pgsql/src/extensions/paradedb.ts` — lower-level `score()`, `parse()`, `boost()`, `booleanSearch()` primitives
- [guide](https://oorabona.github.io/db-semantic-planner/guide/extensions) — pgvector + lower-level ParadeDB primitives

---

## Gotchas

### Requires ParadeDB `pg_search` extension

`fullTextSearch()` and `textScore()` use `paradedb.*` functions. The extension must
be installed: `CREATE EXTENSION IF NOT EXISTS pg_search`.

### `tableAlias` must match the FROM clause exactly

In the standard ORM pipeline, the root table has no alias — pass the actual table
name (e.g., `'articles'`). If you use an explicit SQL alias in a subquery or CTE,
pass that alias instead. There is no default.

```typescript
import { fullTextSearch } from '@dbsp/core';
import type { FullTextSearchField } from '@dbsp/core';

const query = 'hello world';

const fields: FullTextSearchField[] = [
  { name: 'name', boost: 2.0 },
  { name: 'doc_comment', boost: 1.0 },
];

// Correct for a root table named 'symbols':
fullTextSearch({ query, tableAlias: 'symbols', fields });

// Wrong — 't0' is not assigned by the ORM by default:
// fullTextSearch({ query, tableAlias: 't0', fields });
```

### One parameter slot per field, not one shared slot

Each field in `fields` gets its own `$N` slot. A 3-field search produces `$1`, `$2`,
`$3` — all bound to the same query value. This is how the generated SQL is structured
and is expected behavior.

### Only indexed columns can be searched

Passing a column name that is not part of the BM25 index to `fullTextSearch()` will
not produce a compile-time error, but will fail at query execution time with a
ParadeDB runtime error.

### `textScore()` requires a BM25 index with a matching `key_field`

Calling `textScore('id')` on a table without a BM25 index (or with a different
`key_field`) will fail at query execution time.

### `fullTextSearch` and the lower-level primitives

`fullTextSearch` (from `@dbsp/core`) is the multi-field BM25 helper, with named field
structs and explicit boost values. For a search it does not cover, compose the
`@dbsp/adapter-pgsql` primitives `parse()`, `boost()` and `booleanSearch()` under
`op('@@@', exprRef('<table>'), …)`.
