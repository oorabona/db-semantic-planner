---
title: Result Hydration
---

# How to Understand Result Hydration

This guide explains how `include()` transforms flat database rows into nested JavaScript objects. Read it when you need to understand which hydration strategy the planner selects, why `hasMany` relations default to subqueries instead of JOINs, or how to tune include performance for your access patterns.

## When

When you need to understand how `include()` transforms flat database rows into
nested JavaScript objects — which strategy the planner picks, how column aliasing
works, why hasMany JOINs explode rows, and how to avoid N+1 queries.

Read this before:
- Debugging unexpected `null` on a nested relation
- Tuning query performance for deep or wide includes
- Implementing a custom include strategy override

## Overview

Every `include()` call goes through a two-layer pipeline:

```
QueryBuilder.all()
    │
    ├─ 1. SQL compilation (adapter)
    │       Planner picks a strategy → handler emits JOIN / JSON aggregate / CTE nodes
    │
    └─ 2. Result hydration (ResultHydrator in core/dx/)
            Flat DB rows → nested JS objects
```

The planner resolves includes once in `PlanReport.execution.includes`, with query ranges, physical relation hops, strategy, projection, ordering and predicates. The `include-strategy` entries in `PlanReport.decisions[]` are observations: their context holds `intentPath` and `nodeId`, rather than relation keys or targets. The adapter resolves an include payload shape after relation-column injection and carries it in compilation metadata. The compiled report also indexes payload descriptors in `includePayloadsByNodeId`. The hydrator reads that shape to reassemble rows and apply read conversions without renaming keys.

Hydration requires `CompiledQuery.hydrationPlan.includePayloads` (or the compiled plan containing those shapes). Pass the compiled query when calling `ResultHydrator` directly. A planner report alone is insufficient: hydratable include decisions without the compiled shape throw `MissingIncludePayloadShapeError` instead of exposing transport columns.

## Hydration Strategies

### Strategy selection rules

| Relation cardinality | PostgreSQL default strategy | Rationale |
|----------------------|-----------------|-----------|
| `belongsTo` / `hasOne` (to-one) | `json_agg` | Same choice as to-many |
| `hasMany` (to-many) | `json_agg` | Avoids row explosion |
| Non-recursive include without explicit join + relation `includeStrategy` hint | Requested compatible strategy | The hint is honoured; flat output accepts only `join` or `lateral`, otherwise planning fails |

These defaults apply to non-recursive includes with nested output. Recursive includes always compile as `cte`, need an adapter that writes them, ignore `defaultIncludeStrategy`, and accept only `auto` or `cte` as the relation hint. A non-recursive include with nested output refuses `cte` from a relation hint or a default, and a `hasMany` one refuses `lateral` too. For flat output (`| flat` or `strategy: 'flat'`), a relation hint of `join` or `lateral` is honoured, while `json_agg` or `cte` is refused. A `defaultIncludeStrategy` of `join` or `lateral` applies to flat output; `json_agg`, `cte`, and `auto` do not apply to an include node marked flat (`strategy: 'flat'` on that node; NQL `| flat` marks every node). If no compatible hint or default applies, the PostgreSQL adapter selects `lateral` when the include or any nested include has a per-parent limit, and `join` otherwise. When flat output with a limit requires `lateral`, the read is refused if `join` was selected or if the adapter cannot keep a limit per parent. `lateral` names the result, not the SQL: SQLite gives it with a subquery. In all cases, the planner never silently drops the limit or replaces a selected strategy. Selected strategies remain subject to what the adapter can write and to existing operation constraints. Mixed parent/child strategies and includes nested under a `cte` include are refused before SQL is generated.

For every non-recursive include, explicit `include.join` takes precedence, then the relation `includeStrategy` hint, then an applicable `defaultIncludeStrategy`, then the choice of the adapter; explicit join conflicts with concrete hints other than `join` (`json_agg`, `lateral`, `cte`) and is refused, while a plan-level default only fills the gap. On PostgreSQL, the relations that an NQL query reads from a binding are the exception: they always use `json_agg`.

## Compiled shape contract

Include payload keys are explicit aliases or declared model names. Physical database
names affect SQL references only. JSON includes return nested payloads; join and
lateral includes return transport columns that the compiled shape owns. A to-one join include with no selection or `select: { type: 'all' }` returns the whole related row with `"relation.column"` labels and declared public keys. Explicit field selection returns only those fields.

For join and lateral flat hydration, the compiled shape records a private presence marker. It projects a non-null target key, or a constant within the joined target when there is no key. Hydration reads and removes the marker. Only a null marker means a missing row, so an existing row whose selected values are all null remains an object of nulls. A presence marker that shares a public key with another returned field is refused even when the result is empty. NQL `| flat` retains its flat rowset.

Transport labels are at most 63 UTF-8 bytes. The compiled shape records the exact
emitted labels and their public keys, including nested includes. Hydration reads
only those owned labels; unrelated row keys remain untouched.

Pass the compiled query to `hydrateJoinIncludes(rows, report, compiled)` or
`hydrateJsonAggIncludes(rows, report, compiled)`. JSON values may arrive as parsed
values or strings. To-one payloads become an object or `null`; to-many JSON
payloads become arrays.

The PostgreSQL adapter reads the values of included rows before it returns them, so hydration only places them. Inside the JSON of an include, the compiler chooses the form of each value from the declaration of its column. The declarations listed in [Values of included columns](./includes.md#values-of-included-columns) stay plain JSON. A declared `bigint` or `decimal` can travel as its exact text alone. The others, and the computed outputs of a named query, travel as text that holds the type and the value:

```sql
jsonb_build_object('id', __t__.id, 'day', CAST(ROW(CAST(pg_typeof(COALESCE(__t__.day, NULL)) AS oid), __t__.day) AS text))
-- {"id": 1, "day": "(1082,2026-01-02)"}
```

A query that you copy from `dump()` and run on your own connection returns this text. `ResultHydrator` does not decode it: run the query through the adapter to read the values. See [Values of included columns](./includes.md#values-of-included-columns).

Hydration is atomic per row: if a read conversion fails, that row retains its
original keys and values.

A `belongsToMany` include of the query is refused in every strategy, including explicit strategies, hints and defaults. For a `tags` include, `plan()` throws:

> `many-to-many traversal 'posts.tags' in an include is not supported yet (#787).` It is a `NotYetSupportedError` whose `issue` is `787`.

## Row Explosion Risk

### Why hasMany JOINs produce N×M rows

When you JOIN a parent table (N rows) to a child table (M children per parent)
without aggregation, the result set has N×M rows. Every column from the parent
is duplicated once per child:

```
users:  { id: 1, name: 'Alice' }  (1 row)
posts:  { id: 10, user_id: 1 }
        { id: 11, user_id: 1 }    (2 rows for user 1)

JOIN result:
  { id: 1, name: 'Alice', post_id: 10 }
  { id: 1, name: 'Alice', post_id: 11 }   ← Alice duplicated!
```

If Alice also has `tags[]` included via JOIN, the result becomes N×M×K rows.
The planner defaults to `json_agg` for `hasMany` specifically to avoid this.

### How `json_agg` prevents explosion

`json_agg` aggregates all child rows into a single JSON value inside a
correlated subquery. The outer query returns exactly N rows (one per parent).
No deduplication is needed in the hydrator.

### Explicit JOIN for hasMany

`hasMany` join includes are refused by `plan()`, whether selected explicitly, by a relation hint, or by a default. Use `.join()` or NQL `| flat` for a flat rowset, or a `json_agg` include for nested rows. A nested `lateral` include of a `hasMany` relation is refused too, from a relation hint or a default: a lateral join gives flat rows, not the list that nested output needs.

## Recursive Include Depth

Recursive includes (self-referential relations) use `WITH RECURSIVE` CTEs.
They are controlled by the `maxDepth` option (default: 100):

```typescript
orm.select('categories')
  .include('children', { recursive: true, direction: 'descendants', maxDepth: 5 })
  .dump()
```

The planner sets `maxIncludeDepth` (default: 5) as a warning threshold for
non-recursive nested includes. Exceeding it triggers a plan warning — it does
not stop execution but signals a potential N+1 or performance problem.

**Depth and performance:**

| Depth | Strategy | SQL cost |
|-------|----------|----------|
| 1 | `join` / `json_agg` | Single query |
| 2–3 | `join` / `json_agg` / `lateral` | Single query; one strategy per branch |
| 4+ | `join` / `json_agg` / `lateral` | Single query; nesting can increase SQL cost |
| Recursive tree | `WITH RECURSIVE` CTE | One query, PostgreSQL handles depth |

For tree structures, always use the `recursive: true` option with an explicit
`maxDepth` rather than manually nesting `include()` calls.

## Anti-Patterns

### N+1 queries — sequential per-row subqueries

**Wrong:** Calling `orm.select('posts').all()` and then fetching the author for
each post in application code:
```typescript
// doctest: skip — anti-pattern illustration; `.dump()` returns a Dump object (not an array)
const posts = await orm.select('posts').dump();
for (const post of posts) {
  // Executes one query per post — N+1
  post.author = await orm.select('users').where(eq('id', post.authorId)).dump();
}
```

**Right:** Use `include()` — the planner fetches the relation in the same SQL statement:
```typescript
const posts = await orm.select('posts').include('author').dump();
// SQL: a correlated json_agg include in the posts SELECT
```

### Deep nesting without `maxDepth`

**Wrong:** Open-ended recursive traversal on an unbounded tree:
```typescript
orm.select('categories').include('children', { recursive: true, direction: 'descendants' }).dump()
// Default maxDepth: 100 — may fetch enormous trees
```

**Right:** Always specify an explicit `maxDepth` for trees you do not control:
```typescript
orm.select('categories')
  .include('children', { recursive: true, direction: 'descendants', maxDepth: 10 })
  .dump()
```

### Mixing `join` strategy on hasMany

**Refused:** Forcing `join` on a `hasMany`, including through relation hints or defaults.

**Right:** Use `json_agg` (the default) to aggregate child rows in SQL. Both `json_agg` and `lateral` support `LIMIT` per parent.

### Stacking multiple json_agg includes on large tables

Each `json_agg` correlated subquery runs once per outer row. With 10,000 parent
rows and 3 includes, that is 30,000 correlated subquery executions. Use indexed
foreign keys and measure the query cost for your workload.

## Key Files

| File | Role |
|------|------|
| `packages/core/src/dx/result-hydrator.ts` | `ResultHydrator` class — JOIN, json_agg, recursive hydration |
| `packages/core/src/dx/hydration-utils.ts` | `hydrateJsonAggIncludes()` — shared JSON column parsing |
| `packages/adapter-pgsql/src/handlers/include/json-agg.ts` | SQL compilation for `json_agg` strategy |
| `packages/adapter-pgsql/src/handlers/include/join.ts` | SQL compilation for `join` strategy + dot-alias emission |
| `packages/adapter-pgsql/src/handlers/include/lateral.ts` | SQL compilation for `lateral` strategy |
| `packages/adapter-pgsql/src/handlers/include/cte.ts` | SQL compilation for recursive includes (`cte` strategy) |
| `packages/types/src/planner.ts` | `maxIncludeDepth` config field |

## Gotchas

Include options are honoured or refused at every depth. Limits must be non-negative
safe integers. `json_agg` honours field-only `orderBy` with or without a limit;
its array follows that order, with primary-key tie-breakers last. Ordered includes
require keys that say which row comes first: a primary key, or an `orderBy` that holds a
`unique` column that is not nullable, or every key column of a UNIQUE constraint or
unique index. The key columns are not nullable, unless the constraint or index is
`NULLS NOT DISTINCT`; the constraint is not deferrable; the index is
on plain columns and without a `where`, and the model does not mark it as not valid or not
ready (a schema rebuilt from its definition has no such mark). A constraint over several columns counts in
a schema that declares it or that `getSchemaFromDb()` read, not in the model that
`adapter.introspect()` returns. The check reads the schema, not the rows. Two rows
can still be equal in the order when a table inherits from the target (`INHERITS`),
when a primary key or a constraint on one column is deferrable, when a `NOT NULL`
is `NOT VALID`, or when an index compares its columns in another way than the
order. JSON aggregation limits ordered rows per parent
before aggregation, independently at each nested depth. Omitted null placement uses PostgreSQL defaults
(ASC: NULLS LAST; DESC: NULLS FIRST); explicit `first`/`last` is preserved.
Lateral limits order rows inside the subquery before limiting each parent;
lateral `orderBy` without a limit is refused because flat row order is not
observable without root ordering. Join refuses `orderBy` and `limit`; remove an
explicit join or use `json_agg` for per-parent limits. Ordinary and
recursive CTE includes refuse `limit` and `orderBy`, including nested includes.
Include ordering accepts fields only; runtime expressions are refused with the
include path and option. `json_agg` builds wide field projections and child
properties independently in chunks of at most 50 key/value pairs joined with
`||`. Lateral include `select` must select all columns (omitted, `all`, or fields
`['*']`); partial projections are refused with the include path. NQL relation
selections are root relation columns, so `users | select id, posts.title | flat`
and `users | select id, posts.title | limit posts 5` retain their behaviour.

## Include payload keys

Each include column uses its explicit alias, or its declared model name when no alias is supplied. Physical database names never become payload keys: `dbCasing` affects SQL references only. This includes aliases that happen to equal a physical name and bigint read conversions, which run under the public key.

A non-recursive include returns its rows under the relation's own name at every depth; a recursive one keeps the name you wrote. For example, `include('posts', { include: [{ relation: 'comments' }] })` returns `posts[].comments`. The name is one that the table declares, or that `schema()` derives: see [Relation names](./includes.md#relation-names).

NQL's unaliased `relation.column` label is a default flat label, not an explicit alias. Flat SQL uses that label subject to the transport byte limit; nested JSON uses the column's declared name. The compiled shape records the emitted flat label. An explicit `as` supplies the public column key.

The PostgreSQL adapter reads compiled results by position. Declared keys and explicit aliases belong to their projected positions. Unnamed root expressions use PostgreSQL's returned labels, and expanded stars use the returned fields. The adapter rejects repeated public keys before returning rows, including when a result has no rows. If the executed statement is a mutation in autocommit, the write can already be committed.

Hydration refuses to replace an existing root value with a distinct include payload before the row reaches result hooks. The consumed transport value can supply its own destination. Use `.as(...)` for an expression or select specific root fields when there is a conflict. Exact duplicate aggregate requests emit one SQL target. Hydration stages all conversions and child reads before changing each row.

Compilation resolves these keys before generating SQL. Exact duplicate source/key requests deduplicate; two different owners of one public key fail with the payload path and key. A wildcard include over a target whose columns cannot be enumerated also fails.

Scalar expression projections retain join include payloads. Expression projections containing a call in `NQL_SELECT_AGGREGATE_FUNCTIONS`, including nested calls, are aggregation. Join includes are refused when aggregation, `groupBy` or `DISTINCT` would drop their data; use `.join()` for relational columns, grouping or ordering.

Compilation follows [Authored intent and execution authority](./observability.md#authored-intent-and-execution-authority).
