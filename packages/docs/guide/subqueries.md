---
title: Subqueries
description: IN subqueries, scalar subqueries in SELECT, and correlated EXISTS patterns with @dbsp/core subquery builders.
---

# Subqueries

A subquery is a query nested inside another query. `@dbsp/core` provides three ways to embed subqueries: as an `IN` list via `inSubquery()`, as a scalar expression in SELECT via `.asExpr()`, and as an existence check via `exists()` / `existsSubquery()`. Knowing which to pick avoids both correctness bugs and unnecessary performance costs.

## Why this matters

The common misconception is "a JOIN always replaces a subquery." JOINs and subqueries are semantically different: a correlated subquery re-evaluates per outer row; a JOIN produces the cross-product before filtering. PostgreSQL's planner often rewrites IN subqueries to semi-joins automatically, but understanding the intent helps you write the right construct from the start.

---

## The mental model

`subquery('table')` builds a sub-builder that accumulates `.select()`, `.where()`, and aggregate methods, but **never executes on its own**. It produces a `SubqueryBuilder` or `SubqueryExpression` that you pass to a parent query.

Source: `packages/core/src/dx/subquery-builder.ts:33` — `SubqueryBuilder` and `SubqueryExpression`.

---

## Pattern: IN subquery

Filter rows where a column's value exists in the result of another query:

```typescript
import { schema, createOrm, inSubquery, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  users: { id: 'integer', name: 'string', active: 'boolean' },
  blacklist: { userId: 'integer' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

orm.select('users')
  .where(inSubquery('id', subquery('blacklist').select('userId')))
  .dump();
// SQL: SELECT ... FROM "users"
// WHERE "id" = ANY (SELECT "user_id" FROM "blacklist")
// params: []
```

`inSubquery()` is exported from `packages/core/src/dx/filters.ts:290`. It compiles to PostgreSQL's `= ANY (SELECT ...)` syntax, which the planner can convert to a semi-join.

---

## Pattern: scalar subquery in SELECT

Embed an aggregate from another table as a column in the outer SELECT:

```typescript
import { schema, createOrm, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  symbols: { id: 'integer', name: 'string' },
  calls: { id: 'integer', symbolId: 'integer' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

orm.select('symbols')
  .columns([
    'id',
    'name',
    subquery('calls')
      .count()
      .asExpr('callCount'),
  ])
  .dump();
// SQL: SELECT symbols.id, symbols.name,
//   (SELECT count(*) FROM calls) AS "callCount"
// FROM symbols
```

`.asExpr('alias')` wraps the `SubqueryExpression` as an `ExpressionSpec` for use in `.columns([...])`. Source: `packages/core/src/dx/subquery-builder.ts:175`. An ORM query builder has the same method: `orm.select('calls').where(eq('symbolId', outerRef('id'))).count({ as: 'n' }).asExpr('callCount')` is a named subquery column that keeps that builder's filter policy. A builder in `.columns([...])` without `.asExpr()` is refused, as a bare `SubqueryExpression` is.

SELECT-expression subqueries, including those nested in `op(...)`, support `outerRef()` in their WHERE and HAVING. Unqualified references bind the immediately enclosing query; qualified references search enclosing queries nearest first: in each query, a written include key wins, then the alias of a join or the [name or path of an include](./joins.md#names-in-columns-sorts-and-groups), otherwise the logical table must have exactly one range. Ambiguous logical tables are refused. A FROM-less `selectExpression()` can correlate nested subqueries to their enclosing subquery, but has no row of its own. An unqualified `outerRef()` in its immediate subquery body reads that missing row and is refused with `selectExpression() cannot read column '<name>'; a FROM-less SELECT has no row. …`; a qualified one names a range no enclosing query has and is refused with `outerRef qualifier '<q>' is not visible in an enclosing query.` Neither binds the subquery's own range.

In a root query, an `outerRef()` in HAVING, a CASE WHEN condition or an aggregate FILTER has no enclosing range and is refused with `outerRef() requires an enclosing query range.`, as in WHERE, a subquery over a CTE or an NQL binding beside it included. This holds for reads planned with a model (the ORM, NQL and `plan()`).

Aggregate methods available on `SubqueryBuilder`:

| Method | SQL |
|--------|-----|
| `.count(field?)` | `COUNT(*)` or `COUNT("field")` |
| `.sum(field)` | `SUM("field")` |
| `.avg(field)` | `AVG("field")` |
| `.min(field)` | `MIN("field")` |
| `.max(field)` | `MAX("field")` |

Each aggregate field is a column name or a `ColumnRef` (`subquery('posts').max(orm.tables.posts.score)`); an
expression there is refused as not yet supported (#1072), and `count(null)` is refused.

An aggregate needs no `.select()`. After a `.select()` of one column, it takes that column under the same name, as in
`.select('price').max('price')`; another name, as in `.select('id').max('price')`, or a computed selection is refused.
`.select('*')` leaves the choice to the aggregate, and `.count()` or `.count('*')` counts the rows, whatever they select.

`.select(x)` takes a column name or a `ColumnRef` of the subquery's table as a field, and any other leaf as an
expression column: `subquery('posts').select(fn('lower', exprRef('title')))` gives `(SELECT lower(title) FROM
posts …)`, `.select(orm.tables.users.name)` reads the enclosing query's column. An expression column serves the
scalar positions (`.asExpr()`, a comparison operand); `inSubquery` takes a field only and refuses it.

### Counting: aggregate or scalar subquery

Both forms count employees per department, and they return different rows:

- `count()` is an aggregate over the query's own rows. With `.groupBy()`, the result has one row per
  group instead of one row per employee.
- `subquery('employees').count()` counts the rows of another source. The result keeps one row per department, and
  the count is one more column.

```typescript
import { schema, count, createOrm, ref, subquery, outerRef, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  departments: { id: 'integer', name: 'string' },
  employees: { id: 'integer', departmentId: ref('departments') },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// Aggregate: one row per departmentId found in employees
orm.select('employees')
  .columns(['departmentId', count().as('headcount')])
  .groupBy(['departmentId'])
  .dump();
// SQL: SELECT employees."departmentId", count(*) AS headcount
//      FROM employees GROUP BY employees."departmentId"

// Scalar subquery: one row per department
orm.select('departments')
  .columns([
    'id',
    'name',
    subquery('employees')
      .where(eq('departmentId', outerRef('id')))
      .count()
      .asExpr('headcount'),
  ])
  .dump();
// SQL: SELECT departments.id, departments.name,
//        (SELECT count(*) FROM employees WHERE employees."departmentId" = departments.id) AS headcount
//      FROM departments
```

A department without employees is absent from the first result, because no row of `employees` names it. It is
present in the second, with a count of `0`. Use the aggregate to summarize the rows you are reading, and the scalar
subquery to add a count to rows you want to keep. Without the `outerRef()` condition, every department gets the count
of all employees.

---

## Pattern: EXISTS with the `exists()` builder

Use `exists()` for an existence check correlated to the outer query via FK:

```typescript
// doctest: skip — exists() is documented in detail in the exists-vs-exists-subquery guide
import { schema, createOrm, exists, eq } from '@dbsp/core';

// Find all users who have at least one published post
orm.select('users')
  .where(exists('posts', { where: eq('published', true) }))
  .dump();
// SQL: SELECT ... FROM "users" WHERE EXISTS (
//   SELECT 1 FROM "posts" WHERE "author_id" = "users"."id" AND "published" = $1
// )
```

The correlation predicate (`author_id = users.id`) is resolved automatically from the FK defined in the schema. See [exists() vs existsSubquery()](./exists-vs-exists-subquery) for the full decision tree.

---

## Pattern: correlated subqueries with `outerRef()`

`outerRef(column)` creates a reference to a column in the outer query for use in a subquery's WHERE condition. Successive `subquery(...).where()` calls combine with AND, so a correlation set by one call is kept by the next:

```typescript
import { schema, createOrm, subquery, outerRef, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  products: { id: 'integer', categoryId: 'integer', price: 'decimal' },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// Find products priced above the average in their category
orm.select('products')
  .where({
    price: {
      $gt: subquery('products')
        .where(eq('categoryId', outerRef('categoryId')))
        .avg('price'),
    },
  })
  .dump();
```

Source: `packages/core/src/dx/subquery-builder.ts:288` — `outerRef(column)` returns a `SubqueryRefIntent`.

Query WHERE scalar comparisons and `inSubquery()` compile the body with its own alias and resolve unqualified `outerRef()` to the immediately enclosing query and qualified references by searching enclosing queries nearest first: in each query, a written include key wins, then the alias of a join or the [name or path of an include](./joins.md#names-in-columns-sorts-and-groups); otherwise a logical table must have exactly one range in that query, with multiple ranges refused as ambiguous and their aliases named. `existsSubquery()` and `notExistsSubquery()` use the same body compiler; correlated bodies compile in query WHERE, recursive `start.where` anchors, CASE WHEN and aggregate FILTER. Root WHERE bodies, including those combined with dotted relation paths, resolve during `plan()`; see [WHERE qualifiers](./joins#where-qualifiers-and-planning). Join include `where` resolves during `plan()` with the include as its current range and its immediate source followed by ancestor scopes for outer references. All levels share one parameter sequence. SELECT-expression subquery bodies use this canonical route too, with their own emitted alias.

---

## Named queries with `withCte`

A common table expression (CTE) names a query so the rest of the statement can read it, as often as it needs.
`orm.withCte(name)` declares one; `.as(query)` gives it a query body, `.withCte(next)` declares the next, and
`.query(outer)` closes the chain with the statement's final query: a read, or an insert or upsert that writes the
rows of one of its CTEs (below). A CTE is the one way to name an intermediate result: `orm.from()` and `.join()`
refuse a query builder and point to `withCte`.

```typescript
import { schema, createOrm, eq, ref, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema(
  {
    users: { id: { type: 'integer', primaryKey: true } },
    posts: {
      id: { type: 'integer', primaryKey: true },
      score: 'integer',
      authorId: ref('users', { as: 'author' }),
    },
  } as const,
  undefined,
  { defaultFilters: { posts: eq('score', 0) } },
);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

orm
  .withCte('raw')
  .as(orm.select('posts').columns(['id', 'authorId']).orderBy('id').limit(5))
  .withCte('deduped')
  .as((db) => db.select('raw').columns(['authorId']).distinctOn('authorId'))
  .query((db) =>
    db.select('deduped').columns(['authorId', subquery('raw').count().asExpr('n')]),
  )
  .dump();
// SQL: WITH raw AS (SELECT posts.id, posts."authorId" FROM posts WHERE posts.score = $1
//        ORDER BY posts.id ASC LIMIT 5),
//      deduped AS (SELECT DISTINCT ON ("authorId") raw."authorId" FROM raw)
//      SELECT deduped."authorId", (SELECT count(*) FROM raw) AS n FROM deduped
```

- **A body** is a query builder from `orm.select()` or `orm.from(<table>)` on a model table, or a callback
  `(db) => builder`. In the callback, `db.select(name)` accepts the model's tables and the CTEs declared before this
  one; a CTE read is typed `unknown`, and `query<T>((db) => …)` gives the final result its type. A plain builder
  must be rooted on a model table (a name that is not one is refused): read a CTE through the callback. A plain
  builder on a table that an earlier unnest CTE of the same name shadows reads that CTE. A CTE may also take an unnest source,
  `.fromUnnest({ col: [...] }, { col: 'int4' })`, and the two kinds mix in one chain.
  Declare a PostgreSQL element type for each column, even when its array is empty.
  `withIndex()` numbers the source rows from zero.
- **Reading a CTE.** A body reads the CTEs declared before it, by name: in `db.select`, in a join with an `on`
  condition (`.join('raw', { as: 'r', on: … })`) and in a scalar subquery (`subquery('raw').count()`). A body does
  not see its own name or a later CTE's name: such a name reads the declared table of that name, and is refused when
  there is none. A relation join or include whose target table shares a visible CTE's name reads that CTE, as
  [Joins](./joins#names-under-a-cte-or-binding) states for every CTE, with the refusals listed there.
- **Default filters.** Each body keeps the filter policy of the builder it comes from: `orm.select(...)` carries its
  ORM's default filters, `orm.withoutDefaultFilters().select(...)` carries none. A read of a CTE takes no table's
  default filter, even when the CTE is named like a table; the tables a body reads keep theirs.
- **Schema.** In PostgreSQL, each issued body must share the chain's effective schema scope and adapter naming
  convention. Use `withSchema()` on both the chain and the builder when you need explicit qualification. A SELECT
  builder passed to `.as()` or `.query()`, directly or through a callback, must use the chain's `schema()` model.
- **Locks.** A lock on a SELECT whose FROM is a CTE locks no row of the CTE's source table, so it is refused, in a
  body, in the final query and in a nested subquery. Put the lock in the body that reads the table:
  `.as(orm.select('jobs').columns(['id']).forUpdate())`. A query rooted on a table that joins a CTE locks that
  table's rows and is accepted.
- **Refused** with an `InvalidOperationError`: a duplicate CTE name; a second source on one CTE (a second
  `.fromUnnest()` replaces the first, as before); a CTE with no source; a body that is a subquery builder, a set
  operation, another chain, `orm.recursive()`, `orm.nql`, a mutation or a `batchValues` source; `withIndex()` on a
  query body; a query body CTE named like a declared table (an unnest CTE of that name is accepted).
- **Closing with an insert or upsert.** In the `query()` callback, `db.insert(table)` and `db.upsert(table)` read a
  CTE of the chain with `.from(name, { columns })`; `.where()`, the conflict methods and `.returning()` work as with
  a batch source ([Mutations](./mutations#insert-or-upsert-from-a-batch)). The statement is
  `INSERT INTO table (columns) WITH … SELECT … FROM name …`: the WITH belongs to the source SELECT, so the conflict
  clause and RETURNING never see a CTE name, and a table name there reads the table even when a CTE has that name.
  The callback must return that builder: a builder from `orm.insert()`, or a scope builder with `.values()` or a
  batch source, is refused.

  ```typescript
  orm
    .withCte('recent')
    .as(orm.select('posts').columns(['id', 'authorId']).where(eq('authorId', 7)))
    .query((db) => db.insert('posts').from('recent', { columns: ['id', 'authorId'] }))
    .dump();
  // SQL: INSERT INTO posts (id, "authorId") WITH recent AS (SELECT posts.id, posts."authorId" FROM posts
  //        WHERE posts.score = $1 AND posts."authorId" = $2) SELECT recent.id, recent."authorId" FROM recent
  ```

### Keep a CTE apart, or let PostgreSQL merge it

By default PostgreSQL can merge a CTE that is read once into the query that reads it, which may let the outer
conditions reach its body, and computes a CTE that is read several times once, apart. A body with a volatile function
or a row lock always stays apart. The `materialized` option of `withCte` changes the default for the CTE it names:

```typescript
import { createOrm, eq, exprRef, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const company = schema({
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'text',
    departmentId: 'integer',
  },
});
const orm = createOrm({ schema: company, adapter: createPgCompileOnlyAdapter() });

// Find the department's employees first, then sort them.
orm
  .withCte('team', { materialized: true })
  .as(orm.select('employees').columns(['id', 'name']).where(eq('departmentId', 7)))
  .query((db) => db.select('team').columns(['id', 'name']).orderBy('id', 'desc').limit(10))
  .dump();
// SQL: WITH team AS MATERIALIZED (SELECT employees.id, employees.name FROM employees
//        WHERE employees."departmentId" = $1)
//      SELECT team.id, team.name FROM team ORDER BY team.id DESC LIMIT 10

// Employees who have the name of employee 5, that employee included: one read can use an index on id,
// the other an index on name.
orm
  .withCte('staff', { materialized: false })
  .as(orm.select('employees').columns(['id', 'name']))
  .query((db) =>
    db
      .select('staff')
      .join('staff', { as: 'namesake', on: eq('staff.name', exprRef('namesake.name')) })
      .columns(['id', 'name'])
      .where(eq('namesake.id', 5)),
  )
  .dump();
// SQL: WITH staff AS NOT MATERIALIZED (SELECT employees.id, employees.name FROM employees)
//      SELECT staff.id, staff.name FROM staff JOIN staff AS namesake ON staff.name = namesake.name
//      WHERE namesake.id = $1
```

- **`materialized: true`** emits `AS MATERIALIZED`: a CTE that is read is planned on its own, without the conditions,
  order and limit of the query that reads it. Use it when merging leads PostgreSQL to a worse plan. In the first
  query above, it may otherwise walk the primary key backwards until it has met ten employees of the department:
  on PostgreSQL 18 with 500,000 employees and an index on `departmentId`, where the 2,000 of department 7 have the
  lowest ids, the merged query read about 4,000 buffers and the materialized one 15.
- **`materialized: false`** emits `AS NOT MATERIALIZED`: PostgreSQL may merge the CTE into each query that reads it. Use
  it when the CTE is read several times and each read is selective, so that each can use an index: on the same
  employees, with an index on `name`, the second query read about 2,700 buffers by default and 17 with the option. A merged
  CTE may be computed once per read, which costs more when its body is expensive and the reads are not selective.
- **Omitted**, PostgreSQL decides. Compare the plans with `EXPLAIN (ANALYZE, BUFFERS)` on your data before choosing.

The option belongs to one CTE: each `withCte` of a chain takes its own. Whatever the choice, PostgreSQL does not run a
SELECT CTE that nothing reads. The choice would have no effect on a recursive CTE,
which PostgreSQL never merges, so `orm.recursive()` does not take it. The option needs the `@dbsp/adapter-pgsql` of
the same release as `@dbsp/core`.

## Common pitfalls

### Nested aliases and correlation

Predicate subqueries allocate distinct aliases at every nesting depth and across siblings, including repeated queries on the same table. Unqualified `outerRef()` binds to the immediately enclosing query; qualified `outerRef('posts.id')` searches enclosing queries nearest first. In each query, a written include key wins, then the alias of a join or the [name or path of an include](./joins.md#names-in-columns-sorts-and-groups); otherwise a logical-table match requires exactly one range of that table in that query. Multiple ranges are refused as ambiguous, naming their aliases; no match in any enclosing query is refused as not visible. Root ranges, manual joins (with explicit or implicit aliases) and join includes are visible under their emitted qualifiers and logical tables. All levels share one parameter sequence. A manual `.join()` qualifier repeating an emitted range (root, implicit or explicit alias) is refused; the root logical name is also reserved. Generated subquery aliases are reallocated.

```typescript
import { schema, createOrm, and, eq, inSubquery, outerRef, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ users: { id: 'integer' }, posts: { id: 'integer', score: 'integer' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter({ model: db.model }) });
const deepest = subquery('posts').select('id').where(and(eq('score', 3), eq('id', outerRef('id'))));
const middle = subquery('posts').select('id').where(and(eq('score', 2), eq('id', outerRef('id')), inSubquery('id', deepest)));
orm.select('users').where(inSubquery('id', subquery('posts').select('id').where(and(eq('score', 1), eq('id', outerRef('id')), inSubquery('id', middle))))).dump();
// params: [1, 2, 3]
```

### Performance: subquery vs JOIN

An uncorrelated `IN` subquery is typically rewritten to a hash semi-join by PostgreSQL and performs similarly to an explicit JOIN. A correlated subquery (one that re-references an outer column) re-evaluates the inner query for each outer row inside the database — it is still a single SQL statement with no extra client/server round-trips, but the database cost can multiply if the planner cannot rewrite the correlated scan (nested-loop semantics). For large datasets with a correlated scalar subquery, consider a lateral join or a CTE materialisation.

### Subquery builders do not execute alone

A `SubqueryBuilder` or `SubqueryExpression` has no `.all()` or `.execute()` method — it is only valid as an argument to a parent query builder. Attempting to call it directly produces a TypeScript compile error.

---

## See also

- [exists() vs existsSubquery()](./exists-vs-exists-subquery) — detailed guide on correlated existence checks
- [Set Operations](./set-operations) — UNION, INTERSECT, EXCEPT
- [Joins](./joins) — explicit JOIN alternatives to subqueries
- [Expression Primitives](./expression-primitives) — raw operator composition for unsupported subquery patterns

## Planning refusals

Bodies reached from the root WHERE carry their own resolved ranges and share the query's allocator. Options a body cannot carry yet throw `NotYetSupportedError` at `plan()`, naming the first such option in its `construct` field and issue #1087 (#1030, #1031 or #1039 for a flat include, a `batchValuesSource` or a join in a scalar-comparison body). These include GROUP BY, HAVING, OFFSET, DISTINCT, DISTINCT ON, joins, `existsWrap`, a lock, a `batchValuesSource`, and expression ORDER BY. Expression projections raise `NotYetSupportedError` in IN and scalar-comparison bodies. IN also refuses an aggregate projection, and a scalar comparison refuses multiple aggregates. A flat include in an IN or scalar body is unsupported, and any other include there refuses because it hydrates objects.

An IN body requires exactly one nonempty named field. A scalar-comparison body accepts one named field or one supported aggregate with a named operand. COUNT accepts `*` or an omitted operand without DISTINCT. Qualified named operands are supported. Both bodies keep supported field ordering, including NULLS FIRST and NULLS LAST, and bind a LIMIT parameter as a number. For computed projections, use the [scalar expression form](#scalar-subqueries-used-as-expressions).

EXISTS and NOT EXISTS accept a projection-free body. An explicit projection raises a plain error with the [migration choices](./exists-vs-exists-subquery#migrate-a-projected-existence-body). Restrictions on ORDER BY, LIMIT and includes in these bodies still apply before projection validation.

### Scalar subqueries used as expressions

With a model, a scalar subquery used as a value — in `.columns()`, `.orderBy()`, a HAVING operand, a WHERE expression, or inside `fn`, `op`, CASE or FILTER — is planned as a nested select by the same resolver as a root query, inside its enclosing query:

- Its GROUP BY, HAVING, DISTINCT, DISTINCT ON, ORDER BY, LIMIT, OFFSET, expression projections and lock compile as they do at the root, and its SQL is the root SQL of the same query apart from its alias and the `outerRef()` correlation.
- Its default filter applies once, first in its WHERE, as at the root. A query builder passed directly, or its `.asExpr(alias)`, keeps its own filter policy: `orm.select(...)` carries its ORM's default filters, `orm.withoutDefaultFilters().select(...)` carries none, whatever the enclosing query uses. A `subquery(table)` builder has no policy of its own and reads the filters in force where it is planned; in a mutation WHERE, a body without its own policy is not filtered. Predicate subqueries keep these filter policies too. For EXISTS and NOT EXISTS, pass a projection-free `orm.select(...)`, a projection-free `subquery(table)` or a projection-free query wrapped in `SubqueryExpression`. IN accepts a body that projects one named field.
- A body issued by an ORM builder uses that builder's declared table, column and relation names, and its column types: a filter that names a range, an array or a composite column reads the type that the builder's schema declares, whatever the enclosing query's schema declares for that table. A column of an enclosing query keeps the type that its own schema declares. For PostgreSQL, the builder and the enclosing statement must have the same effective schema scope and adapter naming convention, including the default `dbCasing`. Use `withSchema()` on both when you need explicit qualification. Two unqualified builders use the executing connection's search path. A body issued by a builder without a PostgreSQL adapter uses the enclosing statement's naming convention.
- Its alias is its table name when no range of the statement uses that name, otherwise `<table>_1`, `<table>_2`…, skipping every name a FROM can read: a model table, an NQL binding or a CTE (cut to 63 bytes).
- Its plan warnings, raw SQL included, follow the enclosing query's own warnings in that query's `PlanReport.warnings`. A body in a mutation WHERE or in a recursive `start.where` has no such report, so its warnings are not surfaced.
- The compiler refuses a scalar body when its projection count exceeds one. A star from an absent or empty projection is counted from the issuing model's declared table columns. PostgreSQL expands the star to the physical columns, including any omitted by a partial declaration (#1428). A star over an NQL binding or CTE is checked by PostgreSQL at execution (#1123). An explicit single-column projection gives a scalar body a fixed arity.
- An `include()` that hydrates nested objects is refused: `include('<relation>') in a scalar subquery body hydrates nested objects; a scalar subquery yields one value.`
- A flat include (#1030), a `batchValuesSource` (#1031) and a join (#1039) are not supported yet: they throw `NotYetSupportedError`, whose `issue` field names the issue. The same three issues apply to a scalar-comparison body in a condition.
- A body whose FROM names an NQL binding or a CTE (an NQL `bind` or `with`, `orm.withCte()`, `orm.recursive()`, the source of an insert-from) is planned the same way, with every body below it. Where the projection is known, a column outside it is refused with `Local relation '<name>' does not project expression column '<column>'.`. PostgreSQL checks columns of sources with unknown projections at execution. A table's default filter never applies to a read of such a source, even one named like that table, while a table read below the body keeps its own filter. A body on the same source as its enclosing query reads its own rows under its alias (`recent AS recent_1`).
- To read a column from a later recursive NQL binding, give its producer an explicit SQL output alias and reference it verbatim. If the emitted output name is unknown, compilation refuses before submitting SQL. You can also move the producer before the consumer. NQL bindings compile before the final CTE list, so move a consumer of a final CTE into the final statement after that CTE or put the producer in an earlier NQL binding.

Compilation follows [Authored intent and execution authority](./observability.md#authored-intent-and-execution-authority).
