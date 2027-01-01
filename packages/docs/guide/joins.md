---
title: Manual Joins
---

# How to Use Manual Joins

The `.join()` method adds a flat SQL JOIN to a query without triggering the nested-object hydration that `include()` performs. Use it when you need to filter the root table by a condition on a related table, perform a self-join, or join a table that has no declared foreign-key relation in your schema.

A relation predicate filters with `EXISTS` or `NOT EXISTS`. Use `.join()` to order, group or select by a related table’s columns.

## When

When you need a flat, non-hydrating SQL JOIN on the root query — cross-table filtering,
self-joins, or joining tables that have no declared FK relation. Unlike `include()`, which
hydrates nested objects, `.join()` merges columns into a flat result row.

Use `.join()` when:
- You need to filter the root table by a condition on a related table (semi-join / anti-join pattern)
- You need a self-join (e.g. comparing rows in the same table)
- The join target has no FK relation declared in the schema
- You want flat rows (not nested objects)

Use `include()` instead when you want nested hydration (e.g. `user.posts[]`).

## API

```typescript
// doctest: skip — API signature reference (TypeScript function signature, not executable code)
// Overload 1 — Relation mode: FK auto-resolved from schema
.join(relationPath: string, opts?: {
  type?: 'inner' | 'left';            // default: 'inner', applied to every hop
  as?: string | readonly string[];    // last hop's alias, or one alias per hop
}): QueryBuilder<TResult>

// Overload 2 — Table mode: explicit table + ON condition
.join(table: string, opts: {
  on: WhereIntent;          // required — ON condition (use eq, lt, and, etc.)
  type?: 'inner' | 'left';  // default: 'inner'
  as?: string;              // alias for the joined table (required for self-joins)
}): QueryBuilder<TResult>
```

**Mode discrimination:** the presence of `opts.on` determines the mode.
- **No `on`** → relation mode: the first argument is a relation name defined in the schema,
  or a dotted relation path (`'callee.file'`); the FK columns and target tables are resolved
  automatically, one JOIN per relation (see [Relation paths](#_9-relation-paths-several-hops)).
- **With `on`** → table mode: the first argument is a raw table name; the ON condition
  must be provided explicitly.

The builder is **immutable** — each `.join()` call returns a new `QueryBuilder` instance.
Chaining multiple `.join()` calls accumulates joins in order.

## Examples

### 1. Basic relation join (FK auto-resolved)

Given a schema with `calls.caller_id → symbols`:

```typescript
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

const results = await orm.select('calls')
  .join('caller')
  .dump();
```

Generated SQL:
```sql
SELECT calls.*
FROM (calls JOIN symbols AS caller ON caller_id = caller.id) caller
```

The FK column (`caller_id`) and target table (`symbols`) are resolved from the schema.
The default join type is `INNER JOIN`.

> **Why the parenthesized FROM with an outer alias?** The compiler wraps the join pair in
> parentheses and re-aliases the result (`... caller`) so that outer clauses (WHERE, ORDER BY,
> additional joins) can reference the join result as a named unit. This mirrors PostgreSQL's
> associativity rules for chained joins and ensures column references remain unambiguous when
> multiple joins are stacked (see Example 4).

### 2. Left join (keep root rows without a match)

```typescript
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

const results = await orm.select('calls')
  .join('callee', { type: 'left' })
  .dump();
```

Generated SQL:
```sql
SELECT calls.*
FROM (calls LEFT JOIN symbols AS callee ON callee_id = callee.id) callee
```

Use `type: 'left'` when root rows without a matching related row should still appear
(with NULL columns for the joined side).

### 3. Join with WHERE on root table

`.join()` and `.where()` compose freely. The WHERE applies after the join:

```typescript
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

const results = await orm.select('calls')
  .join('caller')
  .where(eq('id', 42))
  .dump();
```

Generated SQL:
```sql
SELECT calls.*
FROM (calls JOIN symbols AS caller ON caller_id = caller.id) caller
WHERE "calls"."id" = $1
-- params: [42]
```

### 4. Multiple chained joins

Chain `.join()` calls to add more than one join. They accumulate left-to-right:

```typescript
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

const results = await orm.select('calls')
  .join('caller')
  .join('callee', { type: 'left' })
  .dump();
```

Generated SQL:
```sql
SELECT calls.*
FROM ((calls JOIN symbols AS caller ON caller_id = caller.id) caller
      LEFT JOIN symbols AS callee ON callee_id = callee.id) callee
```

### 5. Self-join with alias (table mode)

When joining a table to itself, provide `as` (required to disambiguate) and an explicit
`on` condition using `ref()` for column references:

```typescript
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

// Find all pairs where embeddings.id < e2.id
const results = await orm.select('embeddings')
  .join('embeddings', {
    on: { kind: 'comparison', field: 'embeddings.id', operator: 'lt',
          value: { kind: 'fieldRef', column: 'id', scope: 'outer' } },
    as: 'e2',
    type: 'inner',
  })
  .dump();
```

Generated SQL:
```sql
SELECT embeddings.*
FROM embeddings JOIN embeddings AS e2 ON embeddings.id < e2.id
```

For simpler equality ON conditions you can use the `eq` filter helper directly. Use
dotted `'table.column'` notation to qualify column references in the ON condition:

```typescript
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

// Explicit equality ON condition
const results = await orm.select('embeddings')
  .join('embeddings', {
    on: eq('embeddings.id', 1),
    as: 'e2',
    type: 'inner',
  })
  .dump();
```

### 6. Relation mode with custom alias

Use `as` to override the alias the joined table receives in the query:

```typescript
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

const results = await orm.select('calls')
  .join('caller', { as: 'c', type: 'inner' })
  .dump();
```

Generated SQL includes `symbols AS c` — the FK is still resolved from `caller`, not `c`:

```sql
SELECT calls.*
FROM (calls JOIN symbols AS c ON caller_id = c.id) c
```

### 7. Join types summary

| `type` value | SQL keyword | Root rows without match |
|---|---|---|
| `'inner'` (default) | `INNER JOIN` | Excluded |
| `'left'` | `LEFT JOIN` | Included (NULLs for joined side) |

Note: `right` and `full` outer joins are not supported by `.join()`. Use a raw SQL
escape hatch or restructure the query (swap root table / use `union`) if needed.

### 8. Using expression helpers in ON conditions

The `on` parameter accepts any `WhereIntent` — the same filter helpers used in `.where()`:

```typescript
import { and, createOrm, eq, gt, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __joinsDb = schema({
  calls: {
    id: 'integer',
    callerId: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
    calleeId: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
  },
  symbols: {
    id: 'integer',
    name: 'string',
    score: 'integer',
  },
  embeddings: {
    id: 'integer',
    vector: 'string',
  },
} as const);
const orm = createOrm({ schema: __joinsDb, adapter: createPgCompileOnlyAdapter() });

// ON condition with AND
const results = await orm.select('calls')
  .join('symbols', {
    on: and(
      eq('calls.callerId', 'symbols.id'),
      gt('symbols.score', 0),
    ),
    as: 'caller',
  })
  .dump();
```

All standard filter helpers (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `and`,
`or`, `not`, `isNull`, `isNotNull`, `inArray`) are valid in the `on` option.

### 9. Relation paths (several hops)

A dotted relation path joins one range per relation of the path. Each hop is correlated to the
previous one (the root for the first) on every key pair the model declares, so composite keys need
nothing more:

```typescript
import { count, createOrm, eq, ref, relationColumn, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __pathDb = schema({
  files: { id: 'integer', path: 'string', project_id: 'integer' },
  symbols: { id: 'integer', name: 'string', file_id: ref('files', { as: 'file' }) },
  calls: { id: 'integer', callee_id: ref('symbols', { as: 'callee' }) },
} as const);
const orm = createOrm({ schema: __pathDb, adapter: createPgCompileOnlyAdapter() });

const byFile = orm.select('calls')
  .join('callee.file', { type: 'left' })
  .columns([relationColumn('callee.file', 'path', 'file'), count('id').as('n')])
  .where(eq('callee_file.project_id', 7))
  .groupBy(['callee.file.path'])
  .dump();

if (
  byFile.sql !==
    'SELECT callee_file.path AS file, count(calls.id) AS n FROM calls LEFT JOIN symbols AS callee ON calls.callee_id = callee.id LEFT JOIN files AS callee_file ON callee.file_id = callee_file.id WHERE callee_file.project_id = $1 GROUP BY callee_file.path' ||
  byFile.params.length !== 1
) {
  throw new Error('relation-path join did not compile as expected');
}
```

- **Aliases.** Without `as`, hop *k* is aliased by its path prefix joined with `_`: `callee`, then
  `callee_file`. `as: 'cf'` names the last hop; `as: ['c', 'cf']` names every hop and must list
  exactly one alias per relation. Aliases are used verbatim: one that is already bound in the query
  is refused, never renamed. Join a path once — `.join('callee').join('callee.file')` is refused,
  because the second call's first hop asks for the alias `callee` again.
- **Join type.** `type` applies to every hop. With `'left'`, a root row is kept when any hop has no
  match, and the columns of the missing hops are `NULL`.
- **Relation paths.** Each hop answers to its relation path, so `relationColumn('callee.file', …)`,
  `groupBy(['callee.file.path'])`, `orderBy('callee.file.path')` and `distinctOn('callee.file.path')`
  reach the joined range. When the same path is joined twice under different aliases, use the
  alias to say which row is meant.
- **Conditions.** There is no `on` in relation mode. Filter a hop through its alias in `.where()`
  (`eq('callee_file.project_id', 7)`), which binds the joined range. A dotted relation path in
  `.where()` (`eq('callee.file.path', …)`) follows the WHERE rule below: it traverses from the
  `callee` range as an `EXISTS` instead of binding the joined `callee_file` range. A condition that
  must sit in the ON of an outer join needs table mode.
- **From a join include.** A join include under `groupBy`, an aggregate or `DISTINCT` is refused,
  because its nested data would be dropped. `.include('callee.file', { join: 'left', where })`
  becomes `.join('callee.file', { type: 'left' })` plus the include's `where` in `.where()`,
  qualified by the hop alias. An include's `where` already compiled into the root WHERE, never into
  the ON.
- **Refused.** An unknown relation at any hop (named with its table), a many-to-many relation at any
  hop (#787), a relation without declared keys, and an alias list in table or values mode. So is an
  `ancestors` or `descendants` role at any hop, because a join reads one level. When the model names
  the direct role, the message gives the call that joins that level through it, with the same join
  type and aliases: `.join('reports', { as: 'allReports' })`. Name the columns of the joined rows by
  these aliases: `allReports.name` stays as it is, and after `.join('head.allReports')` is rewritten,
  `orderBy('head.allReports.name')` becomes `orderBy('head_allReports.name')`. To read the
  hierarchy, use [`orm.recursive()`](./recursive-cte.md), or a [recursive include](./includes.md) of
  a role of the root table where the query accepts one.

## Key Files

- `packages/core/src/dx/query-builder-types.ts` — `join()` method signatures (overloads 1 and 2)
- `packages/core/src/dx/query-builder.ts` — immutable `join()` implementation, builds `JoinIntent`
- `packages/types/src/intent/query-intent.ts` — `JoinIntent` discriminated union (relation / table / batchValues modes)
- `packages/adapter-pgsql/src/adapter-compiler-select.ts` — `compileJoinIntents()` lowers `SelectExecution.joins` to SQL JOIN clauses
- `packages/adapter-pgsql/src/__tests__/join-api.test.ts` — SQL compilation tests (exact SQL assertions)
- `packages/core/src/dx/__tests__/join.test.ts` — unit tests for intent shape, immutability, mode discrimination

## Gotchas

- **Relation mode vs table mode is determined by `opts.on`** — if you pass `on`, it is table mode regardless of whether the first argument matches a relation name. Omit `on` for FK auto-resolution.
- **Relation mode takes its FK from the relation** — `.join('caller', { as: 'c' })` uses the FK declared for `caller`. References such as `c.name` use the alias to name the joined range.
- **Manual join aliases are user-owned** — `.join()` reserves its SQL alias for the query. Choose a distinct alias when another joined range registers the same relation path, or a join-backed include uses the same public key. `plan()` refuses these collisions, duplicate join qualifiers, and aliases equal to the root table name. A joined range can use its own single-segment relation path as its alias. When an include with a distinct public key would generate the same SQL alias, it moves to the next `_N` suffix.
- **Self-joins require a distinct alias** — use `as` when the default qualifier would equal the root table name; that collision is refused at `plan()`.
- **Result columns are flat** — `.join()` does not hydrate nested objects, and it adds no column to the projection: without `.columns()`, the query selects `<root>.*` only. Select joined columns explicitly (`relationColumn()`, `exprRef('alias.column')`); they appear as top-level keys. Use `include()` for nested hydration.
- **Right and full outer joins are not supported** — only `'inner'` and `'left'` are valid values for `type`.
- **Dotted column notation in ON conditions** — use `'table.column'` (e.g. `'embeddings.id'`) to produce qualified column references in the ON clause. An unqualified name binds to the root range, so qualify a column of the joined or an earlier range.
- **Multiple joins nest left-to-right** — the SQL FROM clause wraps joins progressively: `((A JOIN B) JOIN C)`. This matches standard PostgreSQL left-associative join behavior and is transparent to the query result.

Compilation follows [Authored intent and execution authority](./observability.md#authored-intent-and-execution-authority).

## Names under a CTE or binding

A name reads the visible CTE or binding of that name, whether you wrote it (`subquery('users')`,
`orm.select('users')`, `.join('users', …)`) or the planner reached it through a relation (`include('author')`,
`exists('author')`, a path such as `author.name`), with or without a schema. A read of the CTE takes no model-table
default filter, and its columns are the CTE's: a column the CTE does not project is refused.

- A join alias is not a source. `JOIN lookup AS users` does not change what `subquery('users')` reads.
- A recursive include (`recursive: true`) of such a target is refused.
- A table whose physical name equals a visible CTE or binding name (for example `userProfiles` under
  `dbCasing: 'snake_case'` and a CTE `user_profiles`) can be read only with a schema, in a subquery `FROM`, a join, or
  an include: the table is then emitted as `<schema>.<table>`. Without a schema the query is
  refused, because no SQL can name the table there. The same holds, inside the base of a `recursive()` CTE, for a
  table whose physical name is that CTE's name.
  As the root of a query or of a scalar projection it is refused with or without a schema.

## Names in columns, sorts and groups

The expressions of `.columns()` (operators, function arguments, casts, `CASE` results, windows, aggregates and their
`ORDER BY`), `.orderBy()`, `.groupBy()` and `.distinctOn()` read a column written `column` or `qualifier.column`.

**The qualifier** is the longest leading part of the name that is an alias of the query or the path of a joined relation
or include, otherwise the text before the first dot. The rest is one column name, dots included: when a CTE `eligible`
returns `category.title`, `eligible.category.title` reads that column. The qualifier names, in this order:

1. the alias written in `.join()`, or the root;
2. the relation path of a join or an include (`manager.mentor`);
3. the alias chosen for an include;
4. the one range that reads the table or the CTE of that name.

A name written directly in `.orderBy()`, `.groupBy()` or `.distinctOn()` is refused when only step 4 finds it: a table or
a CTE joined under an alias is read there by that alias. In `.orderBy()`, an output that `.as()` gives that name comes
before the four steps. An `exprRef()` in `.orderBy()` keeps step 4. A typed ref through a relation, such as
`orm.tables.posts.author.name`, is the name `author.name` in these three calls and follows the same steps.

It is refused when several ranges match at the same step (`Qualifier 'accounts' is ambiguous between 'a', 'b'.`) and when
none does (`Qualifier 'tags' is not visible in this query. The query reads 'a', 'employees'.`). Write one of the names
that the message lists. When several includes join a relation of the same name, its bare name is refused and the message
lists the paths: write `manager.mentor.points` or `buddy.mentor.points` instead of `mentor.points`.

In a `CASE` condition, write that path in `exprRef()`: `eq(exprRef('manager.mentor.points'), 5)` tests the joined row, and
`eq(exprRef('manager.mentor.points'), null)` tests that it has no value. The string `'manager.mentor.points'` asks whether
such a row exists, as in `WHERE`, so `not()` is true for a manager without a mentor. In the `where` of an include, both
forms read the joined row ([Names in an include `where`](./includes.md#names-in-an-include-where)).

**Without a qualifier**, a name reads the root, or in `.orderBy()` the output that `.as()` gives that name. When the root does not have
the column and a join returns it, the message gives the qualified name:
`Table 'employees' has no column 'score'. The query reads it as 'a.score'.` Write that name
in the call of the position:

| Position | Call |
|----------|------|
| `.columns()` | `exprRef('a.score').as('score')` (a plain string names a column of the root) |
| operator, function argument, `cast()`, `CASE` result | `exprRef('a.score')` |
| `.orderBy()` | `exprRef('a.score')`; the string `'a.score'` sorts by the output that `.as()` gives that name when there is one |
| `.groupBy()`, `.distinctOn()`, `partitionBy()`, window `orderBy()`, `aggOrderBy()`, `.max()` and the other aggregates | `'a.score'` |
| `WHERE`, `HAVING`, `FILTER` and `CASE` conditions, `ON` | `'a.score'` as the field, `exprRef('a.score')` as an operand |
| a subquery body, for a column of the enclosing query | `outerRef('a.score')` in its conditions; in the expressions of a scalar body, `exprRef('a.score')` |

The expressions of a scalar subquery body look a qualified name up in the body, then in the enclosing queries. A string
or a typed column given to its `.orderBy()`, `.groupBy()` or `.distinctOn()` reads the body only. When several enclosing
queries know the name `users`, each form has its own order:

- `exprRef('users.score')` reads the nearest query whose `FROM` emits the name `users`, as an alias or as a table without
  one. When none does, it reads the nearest query that includes a relation `users`, then the nearest one that has it
  under another alias: a relation that `.join('users', { as: 'u' })` follows, or a table, such as the one that a relation
  predicate joins as `reviewer`.
- `outerRef('users.score')` reads the nearest query that knows the name in any of these ways.
- `op('@@@', exprRef('users.*'), …)`, a whole row, reads the nearest query too, with one difference. When a nearer query
  includes a relation `users` that reads a table of another name, an outer query whose `FROM` has the name `users` comes
  first.

dbsp renames a table that a nested query reads again: in `FROM users AS users_1`, that query does not emit the name `users`.
Give the ranges distinct aliases and write the alias, or write the path of an include that one query joins, and the three
forms read the same row.

Inside one query, the name reads the `mentor` that the root joins or includes, whatever the order. When the root has none
and several branches join one, the name is refused and the message lists the paths: write
`outerRef('manager.mentor.points')`. When a single branch joins one and a table called `mentor` is joined too, write the
alias of the join or the path of the include. The bare name of a table that is joined twice under other aliases is refused.

`relationColumn('mentor', 'points', 'points')` names a join by its alias, an include by its relation, or a join by the
relation that it follows (`.join('mentor', { as: 'm' })`). When a join and an include follow the same relation, it reads the
include: write `relationColumn('m', 'points', 'points')` for the join. A table called `mentor` that is joined with `on` under
another alias does not count. The path of an include is `relationColumn('manager.mentor', 'points', 'points')`, whose value
is in the `manager.mentor` object of the row.

```typescript
import { createOrm, eq, exprRef, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __namesDb = schema({
  employees: { id: 'integer', name: 'string' },
  accounts: { id: 'integer', score: 'integer' },
} as const);
const orm = createOrm({ schema: __namesDb, adapter: createPgCompileOnlyAdapter() });

const byScore = orm.select('employees')
  .join('accounts', { as: 'a', on: eq('employees.id', exprRef('a.id')) })
  .columns(['name', exprRef('a.score').as('score')])
  .orderBy(exprRef('accounts.score'), 'desc')
  .dump();

if (
  byScore.sql !==
  'SELECT employees.name, a.score AS score FROM employees JOIN accounts AS a ON employees.id = a.id ORDER BY a.score DESC'
) {
  throw new Error('a table name did not read the range that joins the table');
}
```

In a condition, a column whose own name holds a dot is written as an operand, because a dotted field is a relation path:
`eq(exprRef('eligible.category.title'), 'x')`, not `eq('eligible.category.title', 'x')`. The `where` of an include refuses
both: write that condition in `.where()`.

## WHERE qualifiers and planning

In a SELECT's WHERE, a qualified field starts at a visible range when its first segment names the root table or alias, or a manual join alias. Middle segments traverse declared relations and the last segment names the column. Otherwise the whole dotted path starts at the root as a relation path. For example, `.join('caller').where(eq('caller.name', 'Ada'))` filters the joined `caller` range directly; `caller.posts.title` traverses `posts` from that range. Unqualified fields inside a relation predicate bind to its target.

The same rule applies to CASE WHEN and aggregate FILTER conditions, with or without default filters: `count().filter(eq('posts.title', 'x'))` compiles to the `EXISTS` the WHERE produces.

HAVING follows the same rule. In HAVING, CASE WHEN and aggregate FILTER, a bare column inside an expression operand binds the root range, as in WHERE: `fn('length', exprRef('name'))` compiles to `length(posts.name)`.

In HAVING, a field that names an aggregate alias of the SELECT names that aggregate: `count('id', 'stats.total')` then `having(gt('stats.total', 1))` compiles `HAVING count(users.id) > …`, including inside a CASE WHEN in HAVING and in an expression operand (`gt('n', exprRef('s'))`); an alias keeps its FILTER and its DISTINCT, is not visible inside an aggregate FILTER or a subquery body, and refuses `like`, range and JSON conditions. Otherwise a dotted field in HAVING resolves as in WHERE: a visible range named by its first segment, else a relation path compiled as `EXISTS`, with the root WHERE's refusals labelled `HAVING`. An expression operand qualifier that names no visible range (`exprRef('nope.id')`) is refused in HAVING, CASE WHEN and FILTER.

A qualifier binds the range it names first: a join alias, or the root, whose name is its table name. In a self-join such as `.select('nodes').join('parent')`, `nodes.label` is the root and `parent.label` the joined row, as in SQL, where an alias replaces a table's name. Only when no range carries the qualifier's name does a logical table name stand for the range of that table: one such range binds, two or more are refused with the aliases named (`.join('caller').join('callee')` makes `symbols.name` ambiguous). Window, `exprRef()` and `aggOrderBy()` fields follow the same rule. A manual join alias such as `file` owns that name among ranges in its query. Joining another range by the relation path `file` or adding a join-backed include keyed as `file` requires renaming the manual join. `outerRef()` searches enclosing queries nearest first, with the same rule in each scope. An unqualified `outerRef()` binds to the immediately enclosing query. The relations of one path are not enclosing queries. In the `where` of a `relationFilter` with a relation array, an `outerRef()` binds the query that holds the predicate. Beside a dotted path (`eq('owner.name', outerRef('name'))`), it binds the query around the row the condition is written on, as beside a plain column; see [The right side of a condition](./queries.md#the-right-side-of-a-condition). Naming a relation of the path (`outerRef('posts.id')`) does not reach the path: it is looked up in the enclosing queries only, like any other qualified name, and is refused as not visible where none of them has it. To correlate with a hop, nest the predicates: `exists('posts', { where: exists('children', { where: eq('parentId', outerRef('id')) }) })`.

A typed column ref of a table compiles as its qualified name, `orm.tables.files.id` as `files.id`, and follows the rules above. A ref reached through a relation, `orm.tables.symbols.file.path`, reads that relation of that table, whatever other join has its name or its table. In `where()`, `having()`, an aggregate FILTER, a CASE test and the `on` of a join:

- After `.join('file')` it filters the joined row. A table that you join with your own `on` under the name of the relation, `.join('files', { as: 'file', on: … })`, is read like that join: dbsp does not compare your `on` with the foreign key. It comes first when a longer path, such as `.join('post.file')`, also joins the relation.
- A join of the relation under another alias, `.join('file', { as: 'f' })`, is read by a CASE test of `columns()` or `orderBy()`, with the FILTER of an aggregate inside that test, and by the other conditions, a CASE inside them included, when the relation has the name of its table. With two such joins and no alias equal to the relation, these conditions refuse the ref as ambiguous, and the ones that do not read the join test the relation. Write `'f.path'` to name the joined row yourself.
- Otherwise it tests the relation with `EXISTS`, also when another relation is joined under the name `file`. The test starts at the root when the root is of the table of the ref, else at the one range of that table. A query that reads no such range, or several, refuses the ref.
- In `having()`, an aggregate alias spelled like the ref still comes first.

In an aggregate, a window, `orderBy()`, `groupBy()` and `distinctOn()`, a ref reached through a relation still compiles as the relation path `file.path` and follows the rules above. In the `where` of an include, a path names [the relation joined from its table](./includes.md#names-in-an-include-where). Inside `every()`, `some()` and `none()`, the callback's own columns (`c.label`) bind to the related row.

Inside a body — a relation predicate (`exists()`, `notExists()`), a quantifier callback, or a subquery body (`existsSubquery`, `inSubquery`, a scalar subquery) — a typed ref reached through a relation, a callback column and a quantifier over a relation taken from a table or a callback parameter are read from the range they came from, not from the body's row:

- A TableRef names the root of the innermost query (the statement, or a `subquery('t')` body) that has a range of its table, otherwise that table's only range in scope; when several ranges of the table are in scope the ref is refused. So `exists('parent', { where: eq(orm.tables.nodes.parent.label, 'x') })` reads the parent's label, as the same ref does at the top level, while inside `existsSubquery(orm.select('nodes')…)` the TableRef names that subquery's row, as an unaliased `FROM nodes` would.
- A path binds the relation predicates and quantifiers around it that follow it from that range, including a leading part of a multi-hop predicate's path. With `inverse: { name: 'writings', many: true }` on the author foreign key, `every(users.writings, () => eq(users.writings.published, true))` means every post is published. The rest of the path is a relation predicate from there. With the declared `parent` role, `exists('children', { where: eq(orm.tables.nodes.parent.label, 'x') })` keeps the children whose root's parent is labelled `x`. Joins and includes are not bound from a body; the path is traversed instead, and its hops use the default filters in force in that body.
- A callback column such as `c.label` is read from the callback's row at any depth. Used outside its callback, it is refused. Inside an ORM relation callback, use string relation predicates such as `exists('parent', { where: eq('label', 'x') })` to traverse another relationship from that row.
- Inside a function argument or an aggregate FILTER of a subquery body, a ref read from a row outside that body is refused, because SQL would evaluate an aggregate there in the enclosing query. A typed function expression (`{ kind: 'function' }`, the form NQL emits) takes NQL's argument forms: an expression object given directly as one of its arguments (an `ExpressionRef`, a `ColumnRef`, a subquery or builder, `ref()`, `outerRef()`, `sql()`) is refused, and so is a ref that would be read from its origin; an array or plain-object argument is data, bound or refused whole as before; build the call with `fn(name, ...args)` instead. A top-level relation-path ref there keeps today's handling.

A typed column of the body's own table without a relation path still names the body's row (`exists('parent', { where: eq(orm.tables.nodes.label, 'x') })` filters `nodes_exists_0.label`), so inside `exists('children')` `eq(orm.tables.nodes.label, a)` reads the child while `eq(orm.tables.nodes.parent.label, b)` reads the root's parent (#1114). The string forms keep their own meanings: a bare column names the body's own row, and a dotted string first names a visible range by its first segment, otherwise it starts a relation path from the body's row. At the top level a typed ref keeps the rules above. Window `partitionBy`/`orderBy` refs keep their qualification rule, inside bodies too.

`plan()` resolves the optimized root WHERE into `execution.where`, including relation paths, declared keys and subquery ranges. Compilation uses that tree; expression references render with their range qualifier. Undeclared relations, missing declared foreign keys, many-to-many traversal and the `recursive` option of `exists()` and `notExists()` are refused during planning. A condition on an `ancestors` or `descendants` role reads every level; see [Conditions on a Hierarchy](./includes.md#conditions-on-a-hierarchy).

### ON visibility and planning

An ON condition sees the root range, every earlier join, and the join itself.
Unqualified fields and relation predicates start at the root range; qualified fields
can name any of those visible ranges. The written root qualifier identifies the root
even in a self-join ON. An unqualified `outerRef()` written directly in a table or values
join ON points to the joined range; inside a subquery body it binds the enclosing query, as in
WHERE. A qualifier naming a later join is refused by `plan()`
with the qualifier named in the diagnostic.
