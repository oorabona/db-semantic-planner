---
title: JSONB Queries
description: Query, filter, and aggregate JSONB columns in PostgreSQL using @dbsp/core expression primitives.
---

# JSONB Queries

PostgreSQL's `jsonb` type stores semi-structured data as a binary-parsed JSON document, enabling flexible schemas, sparse attribute storage, and efficient operator-based querying. `@dbsp/core` does not ship dedicated JSONB helpers, but most PostgreSQL JSONB operators are reachable through the [Expression Primitives](./expression-primitives) layer (`op()`, `exprRef()`, `param()`, `literal()`, `cast()`).

> **Note:** `op()` validates operator tokens against `OPERATOR_PATTERN = /^[a-zA-Z_<>=!@#%^&|~*+\-/.]+$/`. The `?` character is not in this set, so the `?`, `?|`, and `?&` key-existence operators are **not** available via `op()` — they throw `Error: Invalid operator`. Use the dedicated `jsonb_exists(field, key)` SQL function via `fn('jsonb_exists', ...)`, or rely on built-in `WhereJsonExistsIntent` (`{ kind: 'jsonExists', field, key }`) in your WHERE clause instead.

In a `WhereJsonExistsIntent`, use a key string or a plain object whose only own
properties are `kind: 'param'` and `value` set to a string or `null`. Both
properties hold data directly.
`orm.select(...).where(...)` also accepts `param('email')` in an inline
`jsonExists` condition. Use the plain object with `subquery().where()`.
A bound SQL NULL key produces SQL NULL.

## Why this matters

The common misconception is "I'll just store it as text and parse in application code." Storing JSON as `text` eliminates all server-side operators: you lose containment checks, path extraction, and GIN-indexed lookups. The `jsonb` type gives you SQL-level introspection with predictable performance characteristics that a text column cannot match.

---

## PostgreSQL JSONB operator reference

| Operator | Description | Returns | Example |
|----------|-------------|---------|---------|
| `->` | Get field by key (returns JSON) | `jsonb` | `data -> 'address'` |
| `->>` | Get field by key (returns text) | `text` | `data ->> 'email'` |
| `@>` | Contains: left contains right | `boolean` | `data @> '{"role":"admin"}'` |
| `<@` | Contained by: right contains left | `boolean` | `data <@ '{"a":1,"b":2}'` |
| `?` | Key exists | `boolean` | `data ? 'email'` |
| `?\|` | Any of the given keys exist | `boolean` | `data ?\| ARRAY['email','phone']` |
| `?&` | All of the given keys exist | `boolean` | `data ?& ARRAY['id','name']` |
| `#>` | Path access (returns JSON) | `jsonb` | `data #> '{address,city}'` |
| `#>>` | Path access (returns text) | `text` | `data #>> '{address,city}'` |

Use `->` when the result will be passed to another JSON operator. Use `->>` when you need a text value for comparison, concatenation, or casting.

---

## Schema setup

```typescript
import { schema, createOrm } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  profiles: {
    id: 'integer',
    userId: 'integer',
    data: 'jsonb',    // raw document column
  },
  audit_log: {
    id: 'integer',
    action: 'string',
    details: 'jsonb',
  },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });
```

---

## Pattern: extract a scalar value (`->>`)

Filter rows where a text field inside the JSON document matches a value:

```typescript
import { schema, createOrm, op, exprRef, param, literal } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// WHERE (data ->> 'email') = $1
orm.select('profiles')
  .where(op('=', op('->>', exprRef('data'), literal('email')), param('alice@example.com')))
  .dump();
// SQL: SELECT profiles.* FROM profiles WHERE (data ->> 'email') = $1
// params: ['alice@example.com']
```

`op()`, `exprRef()`, `param()`, and `literal()` are from `@dbsp/core`. See [Expression Primitives](./expression-primitives) for full signatures.

---

## Pattern: compare the whole document

When you compare a column that the schema declares `jsonb` with a value, the value is read as a write reads it. An array or an object is one JSON document, and a string is the text of a document. This holds for `eq`, `neq`, `gt` and the other comparisons, `isDistinctFrom`, `inArray` and `any`, and for `=`, `<>`, `<`, `>` and `= ANY` in NQL:

```typescript
import { schema, createOrm, eq, inArray } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// Rows whose document is [1, 2]
orm.select('profiles').where(eq('data', [1, 2])).dump();
// SQL: SELECT profiles.* FROM profiles WHERE profiles.data = $1
// params: ['[1,2]']

// Rows whose document is [1, 2] or [3]
orm.select('profiles').where(inArray('data', [[1, 2], [3]])).dump();
// SQL: SELECT profiles.* FROM profiles WHERE profiles.data = ANY ($1)
// params: [['[1,2]', '[3]']]
```

`eq('data', '[1,2]')` also finds the document `[1, 2]`. To find the JSON string `x`, pass its JSON text: `eq('data', JSON.stringify('x'))`.

In the object form of a filter, an object whose keys all start with `$` is a set of operators. Write `{ data: { $eq: { $ref: 'x' } } }` to find the document `{"$ref": "x"}`.

The type can also come from something other than a declared column. The value is read in the same way when it is compared with:

- a column of `batchValues()` whose type is `json` or `jsonb`;
- an output that `json_extract()`, `json_path()` or a cast to `json` or `jsonb` computes, read after a `bind` or a `withCte()`, or in `recursive()` when both the base and the step compute it so, at the same position in their column lists. Write both lists in full: dbsp cannot always tell the position after a `*`. When only one part computes it so, dbsp does not know the type;
- a column that only the model of the query inside `existsSubquery()` declares.

`cast(param([1, 2]), 'jsonb')` is one document too, wherever you write it.

For an output that another function computes, dbsp does not know the type, and an array is sent as a PostgreSQL array. PostgreSQL refuses `[1, 2]` there. **An empty array gives wrong rows and no error**: PostgreSQL reads it as `{}`, the empty object. Cast the output to `jsonb`:

```typescript
import { schema, createOrm, cast, eq, exprRef, fn } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });
const clean = fn('jsonb_strip_nulls', exprRef('data'));

// Wrong: finds the rows whose document is {}, not []
orm.withCte('p').as(orm.select('profiles').columns(['id', clean.as('doc')]))
  .query((from) => from.select('p').where(eq('doc', []))).dump();
// params: [[]]

// Right: finds the rows whose document is []
orm.withCte('p').as(orm.select('profiles').columns(['id', cast(clean, 'jsonb').as('doc')]))
  .query((from) => from.select('p').where(eq('doc', []))).dump();
// params: ['[]']
```

In NQL, pass the JSON text: `where doc = ${JSON.stringify([])}`.

`op()` sends an array as a PostgreSQL array, because an operator such as `#>` needs one: `op('#>', exprRef('data'), param(['a', 'b']))`. To compare a document, write `op('=', exprRef('data'), cast(param([1, 2]), 'jsonb'))`. In `inArray` and `$in`, a list that holds one `param()` alone takes its array as the whole list: write `inArray('data', [[1, 2]])` or `{ data: { $in: [[1, 2]] } }`.

PostgreSQL has no equality on a native `json` column, so declare the column `jsonb` to compare its document.

When the `dbType` of the column is a domain, dbsp cannot tell a domain over `jsonb` from a domain over `jsonb[]`. `eq` then sends an array as a PostgreSQL array: pass `JSON.stringify([1, 2])` to compare a document. `inArray` and `any` send documents.

---

## Pattern: containment check (`@>`)

Find all profiles with a specific role embedded in the document:

```typescript
import { schema, createOrm, op, exprRef, param, cast } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const roleFilter = { role: 'admin' };

// WHERE data @> CAST($1 AS jsonb)
orm.select('profiles')
  .where(op('@>', exprRef('data'), cast(param(JSON.stringify(roleFilter)), 'jsonb')))
  .dump();
// SQL: SELECT profiles.* FROM profiles WHERE data @> CAST($1 AS jsonb)
// params: ['{"role":"admin"}']
```

The `cast(..., 'jsonb')` is necessary because `$N` parameters are untyped — PostgreSQL needs the explicit cast to apply the `@>` operator.

---

## Pattern: check if a key exists (`?`)

Check whether a specific key is present in the document:

```typescript
import { schema, createOrm, boolFn, exprRef, literal } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// WHERE jsonb_exists(data, 'phone')
orm.select('profiles')
  .where(boolFn('jsonb_exists', exprRef('data'), literal('phone')))
  .dump();
// SQL: SELECT profiles.* FROM profiles WHERE jsonb_exists(data, 'phone')
```

As noted in the introduction, `op('?', ...)` throws during expression construction because `?` fails the operator-token regex. `boolFn('jsonb_exists', ...)` is the equivalent — it calls the PostgreSQL built-in that backs the `?` operator. `fn()` builds a scalar expression; use `boolFn()` when you declare that the function is boolean-valued and want to use it as a predicate.

For array key-existence use `boolFn('jsonb_exists_any', ...)` (`?|`) or `boolFn('jsonb_exists_all', ...)` (`?&`).

---

## Pattern: array element extraction (`->`)

Drill into a nested array in the JSONB document — for example, accessing the first tag in a tags array:

```typescript
import { schema, createOrm, op, exprRef, literal } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// Select first element: data->'tags'->0
orm.select('profiles')
  .columns([
    'id',
    op('->', op('->', exprRef('data'), literal('tags')), literal(0)),
  ])
  .dump();
// SQL: SELECT profiles.id, (data -> 'tags') -> 0 FROM profiles
```

Integer indexes into JSON arrays use a bare integer literal (not quoted). The result type is `jsonb`; cast to `text` via `->>` or `cast(..., 'text')` for string comparisons.

---

## Pattern: aggregate across JSONB (jsonb_agg / jsonb_build_object)

Build a JSON aggregation in a GROUP BY query:

```typescript
import { schema, createOrm, fn, exprRef } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ profiles: { id: 'integer', userId: 'integer', data: 'jsonb' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// SELECT userId, jsonb_agg(data) AS allData FROM profiles GROUP BY userId
orm.select('profiles')
  .columns([
    'userId',
    fn('jsonb_agg', exprRef('data')).as('allData'),
  ])
  .groupBy(['userId'])
  .dump();
// SQL: SELECT profiles."userId", jsonb_agg(data) AS "allData" FROM profiles GROUP BY profiles."userId"
```

`fn(name, ...args)` calls a named PostgreSQL function. It is part of the expression primitives — see [Expression Primitives](./expression-primitives) for the full signature.

---

## Indexing strategies

| Index type | When to use | DDL hint |
|------------|-------------|----------|
| `GIN` on the column | `@>`, `?`, `?|`, `?&`, `@?`, `@@` operators (containment / existence) | `CREATE INDEX ON profiles USING GIN (data)` |
| `GIN` with `jsonb_path_ops` | `@>` only — smaller index, faster containment lookups | `USING GIN (data jsonb_path_ops)` |
| Expression index | Equality on a specific path (`data->>'email' = ?`) | `CREATE INDEX ON profiles ((data->>'email'))` |
| `BTREE` on extracted cast | Range queries on a numeric field (`(data->>'score')::int`) | `CREATE INDEX ON profiles (((data->>'score')::integer))` |

Index expression text is physical SQL: column names must be the database names
after `dbCasing`, and identifiers inside the expression are not rewritten. For
expression indexes via dbsp DDL helpers, see [DDL Helpers](./ddl-helpers) for
an example using `{ expression: 'lower(email)' }`.

---

## Common pitfalls

### `->` returns `jsonb`, not text

Comparing `data -> 'email' = 'alice@example.com'` produces a type error because `jsonb` does not equal `text`. Use `->>` to get text:

```typescript
// doctest: skip — illustrates the wrong pattern
op('=', op('->', exprRef('data'), literal('email')), param('alice@example.com'))
// ↑ type error at DB: operator does not exist: jsonb = text

op('=', op('->>', exprRef('data'), literal('email')), param('alice@example.com'))
// ↑ correct: ->> returns text
```

### Null semantics

`data ->> 'missing_key'` returns SQL `NULL`, not a JSON `null`. Filter with `IS NOT NULL` accordingly.

### Performance vs normalized columns

JSONB is not a silver bullet. For columns you filter on frequently with equality or range queries, a normalized scalar column with a `BTREE` index outperforms a JSONB expression index by a large margin. Reserve JSONB for genuinely sparse or variable-shape data.

### Casting parameters

Any `$N` parameter compared against a JSONB operator must be cast. Omitting `::jsonb` causes a PostgreSQL error at runtime:
`operator does not exist: jsonb @> unknown`.

---

## See also

- [Expression Primitives](./expression-primitives) — `op()`, `fn()`, `exprRef()`, `param()`, `cast()`, `literal()` signatures
- [Extensions (pgvector, ParadeDB)](./extensions) — other operator-heavy extension patterns
- [Schema Definition](./schema) — declaring `jsonb` columns in your schema
