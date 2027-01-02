---
title: Extensions (pgvector + ParadeDB)
---

# How to Use Extensions (pgvector + ParadeDB)

This guide shows how to use the pgvector and ParadeDB extension helpers that ship with `@dbsp/adapter-pgsql`. Use it when you need vector similarity search (ANN/cosine/L2), BM25 full-text relevance ranking, or when you want to write your own extension wrappers on top of the expression primitive system.

PostgreSQL installs `plpgsql` by default. dbsp leaves it unmanaged and ignores it
when it appears in a schema's extension list.

## Declaring an extension

An extension is declared with the schema it is installed in, the one `CREATE EXTENSION ... WITH SCHEMA` names. Most
extensions put their types, functions and operators there; some also use schemas of their own:

```typescript
// doctest: typecheck
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

const db = schema(
  { documents: { id: 'integer', embedding: { type: 'text', dbType: 'vector(768)' } } },
  undefined,
  undefined,
  { extensions: [{ name: 'vector', schema: 'public' }] },
);
const statements = generateDDL(
  createPgPhysicalModel({ mode: 'logical', model: db.model, schema: 'app' }),
);
if (statements[0] !== 'CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "public";') {
  throw new Error(`unexpected statement: ${statements[0]}`);
}
```

`generateDDL` gives, before the statement of the table:

```sql
CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "public";
```

- **The schema is yours to choose.** dbsp has no default for it, uses the name as written (`dbCasing` does not map
  it) and never replaces it with the target schema. For an extension that is already installed, declare the schema it
  is in: `SELECT extname, nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace`.
- **The schema must exist.** dbsp renders no `CREATE SCHEMA` for an extension: create it first (example below).
- **Column types are resolved through the `search_path`.** `vector(768)` above carries no schema, so the roles that
  run the DDL and the queries need the extension's schema on their `search_path`, with the right to use it. `public`
  usually is; it must come before any schema that holds another type of the same name. When such a homonym exists,
  write the schema in the column type: `dbType: 'public.vector(768)'`.
- **Extensions are created in the declared order.** Put a required extension (`cube`) before the one that needs it
  (`earthdistance`).

Some extensions accept one schema only. ParadeDB's `pg_search` goes into `paradedb`, which has to be created first:

```typescript
// doctest: real-db-only — installs an extension that a stock PostgreSQL does not have
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

const search = schema({}, undefined, undefined, {
  extensions: [{ name: 'pg_search', schema: 'paradedb' }],
});
const physical = createPgPhysicalModel({ mode: 'logical', model: search.model, schema: 'public' });

const [install] = generateDDL(physical);
if (install !== 'CREATE EXTENSION IF NOT EXISTS "pg_search" WITH SCHEMA "paradedb";') {
  throw new Error(`unexpected statement: ${install}`);
}
await pool.query('CREATE SCHEMA IF NOT EXISTS paradedb');
await pool.query(install);
```

### Extensions in a comparison

`comparePgDatabaseSchema` compares the declared schema with the installed one. The changes carry both the name and the
schema of the extension:

| `kind` | `meta` | SQL |
|--------|--------|-----|
| `create_extension` | `{ extension: 'hstore', schema: 'managed' }`: the declared schema | `CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "managed";` |
| `drop_extension` (only with `ignoreUnmanagedExtensions: false`) | `{ extension: 'hstore', schema: 'managed' }`: the schema read before the removal | `DROP EXTENSION "hstore";`. PostgreSQL refuses it while something that the plan does not remove uses the extension. `generateDownSQL` gives the `CREATE EXTENSION` above |
| `extension_schema_mismatch` | `{ extension: 'hstore', schema: 'managed', installedSchema: 'tenant' }` | none |

Writing the `CREATE EXTENSION` of a change that carries no schema is refused: compare the database again.

`extension_schema_mismatch` means that the extension is installed in another schema than the declared one. dbsp does not
move it, because moving it changes names that other schemas use. Either run
`ALTER EXTENSION "hstore" SET SCHEMA "managed"`, or declare the schema it is installed in, since some extensions cannot
be moved. Until then `dbsp verify` reports an error, and `dbsp plan`, `dbsp apply --schema-file` and `migratePg` refuse.

### Refuse a feature that your server does not allow

dbsp does not know which extensions your server has, or what a hosted PostgreSQL lets you create. To be told when a
schema uses a feature that you do not want, replace the report of the adapter:

```typescript
// doctest: typecheck
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, schema, unsupportedSchemaFeatures } from '@dbsp/core';

const db = schema(
  { documents: { id: 'integer', embedding: { type: 'text', dbType: 'vector(768)' } } },
  undefined,
  undefined,
  { extensions: [{ name: 'vector', schema: 'public' }] },
);
const adapter = createPgCompileOnlyAdapter(); // or createPgAdapter(pool)
adapter.schemaFeatureAdmission = (model) => ({
  adapter: 'hosted', unsupported: unsupportedSchemaFeatures(model, ['extension']),
});

let message = '';
try {
  createOrm({ schema: db, adapter, unsupportedFeatures: 'error' });
} catch (error) {
  message = String(error);
}
if (message !== 'UnsupportedFeatureError: Unsupported feature "extension" on adapter "hosted" for "vector"') {
  throw new Error(`unexpected message: ${message}`);
}
```

Without `unsupportedFeatures: 'error'`, `createOrm()` prints a warning. The report is read by `createOrm()` only:
`generateDDL()` does not use it, and the commands of `dbsp` make their own adapter. The names of the features are in the type `DDLFeature` of
`@dbsp/types`.

## When

Use extensions when you need PostgreSQL-native capabilities beyond standard SQL:

- **pgvector** — nearest-neighbour / similarity search on embedding vectors
- **ParadeDB** — BM25 relevance primitives (`score`, `parse`, `boost`, `booleanSearch`); multi-field search is core's `fullTextSearch`

Both extensions are implemented as thin wrappers over expression primitives and are
imported from `@dbsp/adapter-pgsql`.

## Available Extensions

| Package | Extension | Import |
|---------|-----------|--------|
| `@dbsp/adapter-pgsql` | pgvector | `cosineDistance`, `rawDistance`, `l2Distance`, `innerProduct` |
| `@dbsp/adapter-pgsql` | ParadeDB | `score`, `parse`, `boost`, `booleanSearch` (multi-field search: core's `fullTextSearch`) |

### How arguments are read

Each helper reads its arguments with the same rule as the core helpers (ADR 0011):

| Argument | Kind | A plain value | An expression (`literal()`, `exprRef()`, a `ColumnRef`, a subquery, a query builder) |
|----------|------|---------------|-----------------------------------------------------------------------------------|
| the vector of `cosineDistance`, `rawDistance`, `l2Distance`, `innerProduct` | value | bound as `CAST($N AS vector)`; an array of finite numbers is sent as pgvector's text form `'[a,b,…]'`, an empty array or other elements are refused | compiled inside `CAST(… AS vector)` |
| the query of `parse` | value | bound as `$N` | compiled as the query |
| the column of the distances and of `vectorDims`, the key field of `score`, the expression of `boost`, each element of `booleanSearch` | reference | a string is a column; a finite number or boolean is inlined | compiled (a `ColumnRef` gives its qualified column) |
| the field of `parse` | name | a string only | refused |

`param(v)` always binds `v`. An argument a helper cannot use (`null` or `undefined` in a reference position, a plain
object there, a `sql()` marker, an unfinished `caseWhen()`) is refused with an `InvalidOperationError` naming the
helper.

---

## pgvector

### Full Example

```typescript
import { schema, createOrm, ref } from '@dbsp/core';
import { createPgCompileOnlyAdapter, cosineDistance, rawDistance } from '@dbsp/adapter-pgsql';

const db = schema({
  embeddings: {
    id: { type: 'integer', autoIncrement: true, primaryKey: true },
    vector: { type: 'text', dbType: 'vector(768)' },
    symbolId: ref('symbols'),
  },
  symbols: {
    id: { type: 'integer', primaryKey: true },
    name: 'text',
    signature: 'text',
  },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const qv = [0.1, 0.2, 0.3]; // query vector (same dimension as stored vectors)

const results = orm
  .select('embeddings')
  .include('symbol', { join: 'inner' })         // INNER JOIN — filter root rows
  .columns(['*', cosineDistance('vector', qv).as('score')])  // similarity score in SELECT
  .where(cosineDistance('vector', qv).gte(0.5))      // threshold filter
  .orderBy(rawDistance('vector', qv), 'asc')         // ANN index-friendly ORDER BY
  .limit(20)
  .dump();
// SQL:
//   SELECT embeddings.*, 1 - (vector <=> CAST($1 AS vector)) AS score, ...
//   FROM embeddings
//   JOIN symbols AS symbol ON embeddings."symbolId" = symbol.id
//   WHERE (1 - (embeddings.vector <=> CAST($2 AS vector))) >= $3
//   ORDER BY vector <=> CAST($4 AS vector) ASC
//   LIMIT 20
```

### Distance Functions

| Function | Operator | Direction | Use case |
|----------|----------|-----------|----------|
| `cosineDistance(col, vec)` | `1 - (col <=> vec)` | Higher = more similar | Semantic similarity score in SELECT |
| `rawDistance(col, vec)` | `col <=> vec` | Lower = closer | ORDER BY (index-friendly ANN) |
| `l2Distance(col, vec)` | `col <-> vec` | Lower = closer | Euclidean ORDER BY |
| `innerProduct(col, vec)` | `col <#> vec` | Lower = more similar (negative) | Maximum inner product search |

**Important:** Use `cosineDistance` in SELECT for a human-readable similarity score in [-1, 1] (1 = same direction).
Use `rawDistance` in ORDER BY — it maps directly to the index operator and avoids
a full-table recompute.

### DDL: HNSW Vector Index

```typescript
import { schema } from '@dbsp/core';

const db = schema(
  {
    embeddings: {
      id: { type: 'integer', autoIncrement: true, primaryKey: true },
      vector: { type: 'text', dbType: 'vector(768)' },
      symbolId: 'integer',
    },
  },
  {
    embeddings: {
      indexes: [
        {
          columns: ['vector'],
          method: 'hnsw',
          opclass: { vector: 'vector_cosine_ops' },
          with: { m: '16', ef_construction: '64' },
        },
      ],
    },
  },
);
// Generates:
//   CREATE INDEX IF NOT EXISTS ... ON "embeddings" USING hnsw ("vector" vector_cosine_ops)
//   WITH (m = 16, ef_construction = 64)
```

---

## ParadeDB

### Full Example

```typescript
import { schema, createOrm, fullTextSearch } from '@dbsp/core';
import { createPgCompileOnlyAdapter, score } from '@dbsp/adapter-pgsql';

const db = schema({
  symbols: {
    id: { type: 'integer', autoIncrement: true, primaryKey: true },
    name: 'text',
    signature: 'text',
    doc_comment: 'text',
  },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const searchTerm = 'semantic query planner';

const results = orm
  .select('symbols')
  .columns([score('id').as('score')])                        // BM25 relevance score
  .where(fullTextSearch({
    query: searchTerm,
    tableAlias: 'symbols',
    fields: [
      { name: 'name', boost: 3.0 },          // 3x weight on name column
      { name: 'signature', boost: 1.5 },     // 1.5x weight on signature
      { name: 'doc_comment', boost: 1.0 },   // 1x weight on doc comments
    ],
  }))
  .orderBy(score('id'), 'desc')                              // sort by relevance
  .limit(50)
  .dump();
// SQL:
//   SELECT paradedb.score(id) AS score
//   FROM symbols
//   WHERE symbols.* @@@ paradedb.boolean(should => ARRAY[
//     paradedb.boost(3, paradedb.parse(field => 'name', query_string => $1)),
//     paradedb.boost(1.5, paradedb.parse(field => 'signature', query_string => $2)),
//     paradedb.boost(1, paradedb.parse(field => 'doc_comment', query_string => $3))
//   ])
//   ORDER BY paradedb.score(id) DESC
//   LIMIT 50
```

### ParadeDB Functions

| Function | SQL output | Use case |
|----------|------------|----------|
| `score(keyField)` | `paradedb.score(keyField)` | Relevance score in SELECT / ORDER BY |
| `parse(field, query)` | `paradedb.parse(field => '...', query_string => $N)` | Single-field query sub-expression |
| `boost(factor, expr)` | `paradedb.boost(factor, expr)` | Apply weight multiplier to sub-expression |
| `booleanSearch(exprs[])` | `paradedb.boolean(should => ARRAY[expr1, expr2, ...])` | Combine sub-expressions with OR logic |

For a multi-field search with per-field weights, use core's [`fullTextSearch()`](./full-text-search) as above: it
binds a plain query once per field (`$1`, `$2`, … all equal) and compiles an expression query in every field. For
different query strings per field, compose `parse()` / `boost()` / `booleanSearch()` under
`op('@@@', exprRef('<table>'), …)`.

### DDL: BM25 Index

```typescript
import { schema } from '@dbsp/core';

const db = schema(
  {
    symbols: {
      id: { type: 'integer', autoIncrement: true, primaryKey: true },
      name: 'text',
      signature: 'text',
      doc_comment: 'text',
    },
  },
  {
    symbols: {
      indexes: [
        {
          columns: ['id', 'name', 'signature', 'doc_comment'],
          method: 'bm25',
          with: { key_field: 'id' },
        },
      ],
    },
  },
);
// Generates:
//   CREATE INDEX IF NOT EXISTS ... ON "symbols" USING bm25 ("id", "name", "signature", "doc_comment")
//   WITH (key_field = 'id')
```

---

## INNER JOIN via `include()`

By default `include()` uses LEFT JOIN. Pass `{ join: 'inner' }` to filter out root
rows that have no matching related record:

```typescript
import { schema, createOrm, ref } from '@dbsp/core';
import { createPgCompileOnlyAdapter, cosineDistance, rawDistance } from '@dbsp/adapter-pgsql';

const db = schema({
  embeddings: {
    id: { type: 'integer', autoIncrement: true, primaryKey: true },
    vector: { type: 'text', dbType: 'vector(768)' },
    symbolId: ref('symbols'),
  },
  symbols: {
    id: { type: 'integer', primaryKey: true },
    name: 'text',
  },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const qv = [0.1, 0.2, 0.3];

orm.select('embeddings')
  .include('symbol', { join: 'inner' })   // INNER JOIN — drops embeddings with no symbol
  .columns(['*', cosineDistance('vector', qv).as('score')])
  .orderBy(rawDistance('vector', qv), 'asc')
  .dump();
```

This is the standard pattern for vector search when you want the joined data
(e.g., symbol metadata) and must guarantee the join succeeds.

---

## Writing Your Own Extension

See `packages/adapter-pgsql/src/extensions/README.md` for the authoring guide.

The convention is:
1. Build your helpers from `op()`, `fn()`, `ref()`, `param()`, `cast()`, `literal()`
   imported from `@dbsp/core`.
2. Return `ExpressionRef` from every public function.
3. Export from `packages/adapter-pgsql/src/extensions/index.ts`.

## Key Files

- `packages/adapter-pgsql/src/extensions/pgvector.ts` — pgvector helpers
- `packages/adapter-pgsql/src/extensions/paradedb.ts` — ParadeDB helpers
- `packages/adapter-pgsql/src/extensions/index.ts` — public re-exports
- `packages/core/src/dx/expressions.ts` — underlying expression primitives
- `packages/core/src/dx/schema.ts` — `SchemaIndexOptions` (method, opclass, with)
- [guide](https://oorabona.github.io/db-semantic-planner/guide/expression-primitives) — full primitive reference

