---
title: Queries
---

# Querying Data

`@dbsp/core` provides a fluent, immutable query builder that compiles your intent into optimized PostgreSQL SQL. Every method returns a new builder instance — you can safely branch and reuse partial queries.

The adapter handles schema selection and decides how to compile features
such as returned mutation columns, window functions, and native array
expressions. Scalar membership filters use the adapter's representation
for lists of values.

---

## Basic Select

DBSP has two first-class SELECT entry points:

- `orm.select('users')` is the shorter table-name form. It is typed by table name when your ORM has a typed schema.
- `orm.from(orm.tables.users)` is the stricter TableRef form. It carries column-level types from `orm.tables.users` into filters and other query clauses.

The same query can be written either way:

```typescript
const activeUsersQuery = await orm
  .select('users')
  .where(eq('active', true))
  .dump();

const { users } = orm.tables;
const activeUsersFromRefQuery = await orm
  .from(users)
  .where(eq(users.active, true))
  .dump();
```

```typescript
// Assumes `db` from `schema({...})` and `orm` from `createOrm({ schema: db, adapter })` are in scope.
import { createOrm, eq } from '@dbsp/core';

const someId = 1;

// Fetch all rows
const users = await orm.select('users').dump();

// First row or undefined
const user1 = await orm.select('users').dump();

// First row or throws NotFoundError
const user2 = await orm.select('users')
  .where(eq('id', someId))
  .dump();
```

With a typed schema, a name that is not a column of the table is a compile error. See [Column names](./column-names.md) for what the compiler checks and what is checked when the SQL is built.

`all()` returns `Promise<T[]>`. `first()` returns `Promise<T | undefined>`. `firstOrThrow()` throws `NotFoundError` when no row matches.

---

## Filtering

Import filter helpers from `@dbsp/core`:

```typescript
import { eq, neq, gt, gte, lt, lte, like, inArray, isNull, isNotNull, and, or, not } from '@dbsp/core';

// Single condition
orm.select('users').where(eq('active', true))
orm.select('posts').where(gt('id', 100))
orm.select('users').where(like('email', '%@example.com'))
orm.select('users').where(inArray('status', ['active', 'pending']))
orm.select('users').where(isNull('deletedAt'))

// Compound
orm.select('users').where(and(eq('active', true), gt('age', 18)))
orm.select('users').where(or(eq('role', 'admin'), eq('role', 'moderator')))
orm.select('users').where(not(eq('deleted', true)))
```

An empty `or()` matches no row, and an empty `and()` matches every row.

`eq(col, null)` and `neq(col, null)` compile to `IS NULL` and `IS NOT NULL` without binding null, while `eq(col, param(null))` keeps `= $n` with a bound null value. Literal null is refused for `gt`, `gte`, `lt`, `lte`, `like`, and `ilike`; `isDistinctFrom(col, null)` compiles to `IS DISTINCT FROM NULL` without a parameter in every comparison position. A bare `undefined` right comparison operand is refused; use `isNull` or an explicit `param(...)`. Parameter wrappers bind their inner value, including in expression and JSON comparisons.

| Helper | SQL | Helper | SQL |
|--------|-----|--------|-----|
| `eq` | `=` | `neq` | `!=` |
| `gt` | `>` | `gte` | `>=` |
| `lt` | `<` | `lte` | `<=` |
| `like` | `LIKE` | `inArray` | `IN` |
| `isNull` | `IS NULL` | `isNotNull` | `IS NOT NULL` |
| `and` | `AND` | `or` | `OR` |
| `not` | `NOT` | | |

### Operands

The left operand of `eq`, `neq`, `gt`, `gte`, `lt`, `lte` and `isDistinctFrom` is a column name, a
`ColumnRef`, or any expression the [argument rule](./expression-primitives#argument-rule) accepts. An expression
is compared as an expression:

```typescript
import { schema, createOrm, eq, gt, fn, exprRef, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ posts: { id: { type: 'integer', primaryKey: true }, title: 'text' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter({ model: db.model }) });

orm.select('posts').where(eq(fn('upper', exprRef('title')), 'X')).dump();
// WHERE upper(posts.title) = $1
orm.select('posts').groupBy(['id']).having(gt(subquery('posts').count(), 1)).dump();
// HAVING (SELECT count(*) FROM posts AS posts_1) > $1
```

The right operand, and an object filter's value, is a value. Strings, numbers, booleans, `bigint`, arrays,
`Date` and plain objects are bound as parameters. An expression is compiled into the SQL instead:

| Right operand | Becomes |
|---|---|
| `exprRef()`, `fn()`, `literal()`, a `caseWhen(...).else(...)`, an `.asExpr()` spec, schema `ref()` | the expression, inlined |
| table `ColumnRef` (`orm.tables.posts.title`) | its qualified column, `posts.title` |
| `SubqueryExpression` (`subquery('t').count()`, `.build()`) | a scalar subquery |
| `outerRef(col)` inside a subquery body | the column of the enclosing query |
| `param(v)` | `v`, bound as given |

A `ColumnRef` value resolves like `exprRef('table.column')`. Inside a subquery over its own table it names the
subquery's row, not the outer one: write `outerRef('column')` to compare with the enclosing row. A table the
query cannot see is refused when the query is planned.

A plain object used as a comparison operand binds as a whole document,
including `{ kind: 'param', value }` and reference-shaped data. Use the
library's `param()` and reference factories for their SQL roles.
List elements follow the same admission rule in `inArray`, `$in`, `any`
and typed `in` and `any` intents. A list carrier refuses an issued
expression it cannot support.

On a column that is an array, each element of the list is one array: `inArray('tags', [['a', 'b'], ['c']])`
finds the rows whose `tags` is `{a,b}` or `{c}`. It compiles to `tags IN ($1, $2)`, with one parameter per
array, so each array counts toward PostgreSQL's limit of 65,535 parameters in one query. On any other column a list
that has elements is one parameter: `status = ANY ($1)`.

An empty list finds no row. It compiles to the constant `false` and has no parameter, except in `any` on a column that
dbsp does not know to be an array: the empty list is then the parameter.

A single `param()` gives the whole list to `inArray` and `$in`: `inArray('id', [param([1, 2])])` is
`inArray('id', [1, 2])`. On an array column, `inArray('tags', [param(['a', 'b'])])` thus lists `'a'` and `'b'`, which
are not arrays, and PostgreSQL refuses them. Write `[['a', 'b']]` to look for the array `{a,b}`.

dbsp must know that the column is an array. Its `dbType` says so, as `text[]` does, and an output that passes such a
column on or casts to such a type keeps it. dbsp does not know it for a domain over an array, nor for every computed
output, such as the result of most functions. A list of arrays is then one parameter, and PostgreSQL refuses it. Cast
the output, for example `cast(ref('computed'), 'text[]')`.

In NQL, `tags in (${['a', 'b']})` gives the whole list, so its elements are `'a'` and `'b'`, and PostgreSQL refuses them. To look for the
array `{a,b}`, write the list around it: `tags in (${[['a', 'b']]})`.

A query builder (`orm.select(...)`, `subquery('t').select('col')`) is a scalar subquery: `eq('id', builder)`,
`{ id: builder }` and `{ id: { $gt: builder } }` compare with `(SELECT …)`, the object-filter operators compiling as
the matching filter helpers do. See [Subqueries](./subqueries#scalar-subqueries-used-as-expressions) for the filter
policy the subquery keeps.

These are refused with an error naming the input: any other builder (a set operation, `withCte()`,
`orm.recursive()`, `orm.nql`, a mutation builder), a `sql()` marker, an unfinished `caseWhen()` without `.else()`,
and a `ColumnRef` reached through a relation or taken from a `some()`/`every()`/`none()` callback.

Two value positions cannot hold an expression yet and refuse one with `NotYetSupportedError`:

- a `like()` pattern, or `$like`/`$ilike` (#1066). Strings and `param()` are bound;
- an element of `inArray()`, `any()` or `$in` (#1064). `param(v)` elements bind `v`.

#### The right side of a condition

A relation path on the left moves only the left side. The right side is read from the row the condition is
written on, as it is beside a plain column:

```typescript
import { schema, createOrm, eq, exists, outerRef, ref } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  departments: { id: { type: 'integer', primaryKey: true }, name: 'text', code: 'text' },
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'text',
    department_id: ref('departments', { as: 'department', inverse: 'staff' }),
  },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter({ model: db.model }) });

// Employees who have the name of their department
orm.select('employees').where(eq('department.name', ref('name'))).dump();
// WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0
//   WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.name = employees.name)

// Two columns of the department: write the condition on the department
orm.select('employees').where(exists('department', { where: eq('name', ref('code')) })).dump();
// ... AND departments_exists_0.name = departments_exists_0.code)
```

| Condition written | `ref('name')` | `outerRef('name')` |
|---|---|---|
| in a statement's own `where`, `having`, `caseWhen()` or `filter()` | the row of the statement | refused: no query is around |
| in the `where` of `exists()`, `some()`, `every()`, `none()` | the related row | the row the predicate is written on |
| in the same places of a subquery | the subquery's row | the row of the enclosing query |
| in the `on` of a join | the row of the first table | the joined row |

A condition inside the right side, in a `caseWhen()` or a subquery, does not see the row that the path on the left
reached either: `orm.tables.employees.department.name` opens a department of its own there. After
`.join('department')`, it reads the joined row in a `caseWhen()`; in a subquery, `outerRef('department.name')` does. To
test one related row on both sides, write the condition in `exists()`.

The `where` of a query does not see an included relation by name: `ref('profile.id')` needs `.join('profile')` there.
Inside a body, `outerRef('profile.id')` reads a relation included with a join.

In `having`, the alias of an aggregate can be compared with a relation path when the aggregate reads a column of the
group: `count('id', 'total')`. The path is an `EXISTS`, and PostgreSQL refuses in it an aggregate that names no such
column, neither in its argument nor in its `filter()`: a plain `count(*)`.

### Object filters and a `kind` column

`where()` reads an object as a condition built by a helper only when its `kind` names a condition kind and it
carries that kind's member (`field`, `conditions`, `condition`, `relation`, `subquery` or `expr`). An object
filter over a column named `kind` therefore filters that column:

```typescript
import { schema, createOrm } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ symbols: { id: { type: 'integer', primaryKey: true }, kind: 'text' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter({ model: db.model }) });

orm.select('symbols').where({ kind: 'function' }).dump();
// WHERE symbols.kind = $1
```

A filter that also names that kind's member column (`{ kind: 'comparison', field: 'x' }`) is read as a condition;
write the operator form instead: `{ kind: { $eq: 'comparison' }, field: 'x' }`.

---

## Column Selection

By default, all columns are selected. Use `.columns()` to select a subset:

```typescript
const names = await orm.select('users').columns(['id', 'name']).dump();
// SQL: SELECT "id", "name" FROM "users"
```

A `.columns()` entry can also be a `ColumnRef` from `orm.tables`, an aliased one, or an expression. An unaliased
`ColumnRef` of the queried table is the same column as its name; a `ColumnRef` of another table needs that table in
the query, through a join:

```typescript
const { posts } = orm.tables;

orm.select('posts').columns(['id', posts.title, posts.createdAt.as('created')]).dump();
// SQL: SELECT posts.id, posts.title, posts."createdAt" AS created FROM posts
```

The row type follows the entries. A column keeps its type, an expression with an alias adds that alias, and a
column that is not selected is not in the row:

```typescript
import { count, min } from '@dbsp/core';

const query = orm
  .select('posts')
  .columns(['title', count().as('n'), min('createdAt').as('first')])
  .groupBy(['title']);

query.dump().sql;
// SQL: SELECT posts.title, count(*) AS n, min(posts."createdAt") AS first FROM posts GROUP BY posts.title
// rows: { title: string; n: bigint; first: unknown }[]
```

`count()` is typed `bigint`, and `sum()`, `avg()`, `min()` and `max()` are typed `unknown`; with `.as(alias, { js })`,
each of these five is typed as `js` names, and the four that are `null` over no rows add `| null`. Any other expression,
`fn()` included, is typed `unknown` with or without `js`: check or convert its value before you use it. An expression without an alias adds
nothing to the row type, because the database chooses its name. `['*']` and `[]` keep every column of the
table; write `'*'`, not `star()`. An entry chosen at run time, such as `flag ? 'title' : 'id'`, makes both keys optional. An alias
held in a `string` variable adds nothing to the row type. A column of another table can be `null`. When the list is a `string[]` built at run time, TypeScript cannot
know which columns it holds, so all of them are optional.

A constant (`1`, `true`, a `Date`, an array) and a bare `subquery(...)` need a name, so `.columns()` refuses them with
an `InvalidOperationError`: write `literal(value).as(alias)`, `param(value).as(alias)` or `subquery(...).asExpr(alias)`.
A `ColumnRef` reached through a relation (`posts.author.name`) or taken from a `some()` / `every()` / `none()`
callback parameter is refused with a `NotYetSupportedError` (#1052), aliased or not.

---

## Ordering

```typescript
// Single column, ascending (default)
orm.select('users').orderBy('name')

// With explicit direction
orm.select('posts').orderBy('createdAt', 'desc')

// Multiple columns
orm.select('users').orderBy({ createdAt: 'desc', name: 'asc' })

// Advanced: nulls positioning
orm.select('users').orderBy([
  { column: 'createdAt', direction: 'desc', nulls: 'last' }
])
```

`.orderBy()` and a `{ column }` entry also take a `ColumnRef`, an expression, a scalar subquery, or a positive
integer naming a selected column by position:

```typescript
// doctest: typecheck
import { createOrm, ref, schema, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  users: { id: 'integer', name: 'text' },
  posts: { id: 'integer', title: 'text', createdAt: 'timestamp', authorId: ref('users', { as: 'author' }) },
});
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });
const { posts } = orm.tables;

orm.select('posts').orderBy(posts.createdAt, 'desc').dump();
// SQL: SELECT posts.* FROM posts ORDER BY posts."createdAt" DESC

// A ColumnRef reached through the declared `as: 'author'` orders by the joined relation
orm.select('posts').join('author').orderBy(posts.author.name).dump();
// SQL: SELECT posts.* FROM posts JOIN users AS author ON posts."authorId" = author.id ORDER BY author.name ASC

orm.select('users').orderBy(subquery('posts').count(), 'desc').dump();
// SQL: SELECT users.* FROM users ORDER BY (SELECT count(*) FROM posts) DESC

orm.select('posts').columns(['title', 'createdAt']).orderBy(2, 'desc').dump();
// SQL: SELECT posts.title, posts."createdAt" FROM posts ORDER BY 2 DESC
```

A `ColumnRef` supplies a qualified name to `ORDER BY`. An explicit output label with the same dotted spelling can
take precedence. Use `orderBy(exprRef('posts.id'))` to select the source column explicitly in that case. An ordering
that names no column — a `Date`, a boolean, a `bigint`, `0`, a fraction — is refused with an `InvalidOperationError`,
and so is a list element that is not a `{ column, direction?, nulls? }` object. PostgreSQL cursor pagination
requires each sort key to resolve to a supported source column. It reads those values from private projections,
so selecting a subset of columns does not require adding the order keys to the public result.

---

## Limiting and Offsetting

```typescript
// First 10 rows starting at position 20
const page = await orm.select('posts')
  .orderBy('createdAt', 'desc')
  .limit(10)
  .offset(20)
  .dump();
```

For pagination use cases, prefer `.paginate()` or `.cursorPaginate()` — see [Pagination](./pagination) for the full pattern guide.

---

## Distinct

```typescript
// DISTINCT — remove duplicate rows
const departments = await orm.select('users')
  .columns(['department'])
  .distinct()
  .dump();
// SQL: SELECT DISTINCT "department" FROM "users"

// DISTINCT ON — select the first row per key
const latest = await orm.select('posts')
  .distinctOn('authorId')
  .orderBy('authorId')
  .orderBy('createdAt', 'desc')
  .dump();
// SQL: SELECT DISTINCT ON ("author_id") * FROM "posts" ORDER BY "author_id", "created_at" DESC

// DISTINCT ON a ColumnRef — the column stays qualified
const { posts } = orm.tables;
orm.select('posts')
  .distinctOn(posts.authorId)
  .orderBy(posts.authorId)
  .orderBy(posts.createdAt, 'desc')
  .dump();
// SQL: SELECT DISTINCT ON (posts."authorId") posts.* FROM posts ORDER BY posts."authorId" ASC, posts."createdAt" DESC

// PostgreSQL DISTINCT ON a joined include — compile-only inspection
const latestPostPerAuthorEmail = orm.select('posts')
  .include('author', { join: 'inner' })
  .distinctOn('author.email')
  .columns(['id', 'title'])
  .dump();

if (
  !latestPostPerAuthorEmail.sql.includes('DISTINCT ON (author.email)') ||
  !latestPostPerAuthorEmail.sql.includes('JOIN users AS author') ||
  latestPostPerAuthorEmail.params.length !== 0
) {
  throw new Error('relation-column distinctOn() did not compile as expected');
}
```

`.distinct()` compares the values that the SQL query returns for a row. The list of related rows that `.include()` reads by default is one of them: two root rows are merged only when their lists are equal as well. Select the primary key to keep the root rows apart.

On SQLite, a `.distinct()` read refuses an include that holds a JSON document, unless the relation key is selected beside it. Joined, windowed or grouped `distinctOn()` reads rank the complete qualifying input to produce a page of representatives.

A SQLite `withCte().query()` read can rank its producer or receiver. A ranked `unionAll()` operand can order and page its own representatives before the compound applies its ordering and bounds. List each ranked SELECT's output columns explicitly. The [SQLite ranked CTE example](https://github.com/oorabona/db-semantic-planner/blob/main/packages/adapter-sqlite/README.md#jsonb-filters-and-one-row-per-group) shows a named producer with a JSONB filter and a window result.

PostgreSQL has no equality for the type `json`. dbsp reads as `jsonb` the lists that a `.distinct()` query builds, so a list of `json` values selected in NQL holds them as `jsonb` keeps them, without the order of the keys of an object. PostgreSQL refuses a selected column of type `json`: declare the column `jsonb`, or leave it out.

---

## Table-Ref `from()`

Use `orm.from()` when you want to start from an `orm.tables` reference and keep column refs available for typed filters:

```typescript
const { users } = orm.tables;

const result = await orm
  .from(users)
  .where(eq(users.email, 'alice@example.com'))
  .columns(['id', 'name'])
  .dump();
```

It returns the same query builder surface as `orm.select('users')`, including `.columns()`, `.include()`, `.withPlanOptions()`, `.dump()`, and execution methods.

---

## Aggregation

```typescript
import { distinct } from '@dbsp/core';

orm.select('users').count().dump();
// SQL: SELECT count(*) FROM users

orm.select('posts').count({ as: 'postCount' }).dump();
// SQL: SELECT count(*) AS "postCount" FROM posts

orm.select('posts').count(distinct('authorId'), 'authors').dump();
// SQL: SELECT count(DISTINCT posts."authorId") AS authors FROM posts

// sum(), avg(), min() and max() take a field and an optional alias
orm.select('users').max('createdAt', 'latestSignup').dump();
// SQL: SELECT max(users."createdAt") AS "latestSignup" FROM users
```

Give the alias as a literal. With an alias that may be absent, the type of the row is wrong: see
[The row of an aggregate](./column-names.md#the-row-of-an-aggregate).

To add a count of related rows to each row of another table, see
[Counting: aggregate or scalar subquery](./subqueries#counting-aggregate-or-scalar-subquery).

### Aggregates as expressions

`count()`, `sum()`, `avg()`, `min()` and `max()` are also exported as expressions, for `.columns()`, `.having()`,
`.orderBy()` and `cast()`. `count()` counts rows, and `count('email')` counts the rows whose email is not null:

```typescript
import { count, distinct, eq } from '@dbsp/core';

const { sql, params } = orm
  .select('posts')
  .columns([
    'authorId',
    count().as('postCount'),
    count(distinct('title')).as('titles'),
    count().filter(eq('published', true)).as('published'),
  ])
  .groupBy(['authorId'])
  .having(count().gt(1))
  .orderBy(count(), 'desc')
  .dump();
expect(sql).toBe(
  'SELECT posts."authorId", count(*) AS "postCount", count(DISTINCT posts.title) AS titles, ' +
    'count(*) FILTER (WHERE posts.published = $1) AS published FROM posts GROUP BY posts."authorId" ' +
    'HAVING count(*) > $2 ORDER BY count(*) DESC',
);
expect(params).toEqual([true, 1]);
```

A helper resolves its column in the range it names, as the builder's methods do. After a join where both tables have
an `id`, `count('id')` is `count(posts.id)`; a bare `exprRef('id')` in `fn('count', …)` stays `count(id)`, which
PostgreSQL refuses as ambiguous:

```typescript
import { count, exprRef, fn } from '@dbsp/core';

expect(orm.select('posts').join('author').columns([count('id').as('n')]).dump().sql).toBe(
  'SELECT count(posts.id) AS n FROM posts JOIN users AS author ON posts."authorId" = author.id',
);
expect(orm.select('posts').join('author').columns([fn('count', exprRef('id')).as('n')]).dump().sql).toBe(
  'SELECT count(id) AS n FROM posts JOIN users AS author ON posts."authorId" = author.id',
);
```

The field is a column name, `alias.column` for a joined range, or a `ColumnRef`. Name a range joined through more
than one relation by its emitted alias, such as `author_team.name` after `.join('author.team')`, and a table joined
more than once by the alias of the join you mean (#1924). A `ColumnRef` reached through a relation, such as
`orm.tables.posts.author.name`, needs that relation joined under its own name: after `.join('author', { as: 'writer' })`
it may be refused or read another join, so write `writer.name` (#1939). `count('*')` is
`count()`. An empty field, `distinct('*')` and `count(star())` are refused when the helper is called, and
`count(star())` does not compile. `js` is set on the selected output only, as for any expression: in `.having()` and
`.orderBy()` it is refused.

### The type of an aggregate in JavaScript

An aggregate, like any other expression, is read by the type PostgreSQL returns for it, with the same default as a
declared column of that type:

| PostgreSQL returns | JavaScript value | For example |
|---|---|---|
| `bigint` | `bigint` | `count()`, `sum()` over an `integer` column |
| `numeric` | string, the exact text | `avg()` over an `integer` column, `sum()` over a `bigint` column |
| `bigint[]`, `numeric[]` | an array of these values | `array_agg()` over a `bigint` column: `[1n, 2n]` |
| another type | what the driver returns | `max()` over an `integer` column: a `number` |

`JSON.stringify()` refuses a `bigint`. To get another type for one output, write the aggregate in `.columns()` and set
`js` beside its alias, to `'bigint'`, `'number'` or `'string'`:

```typescript
import { avg, count } from '@dbsp/core';

const { sql } = orm.select('posts')
  .columns([
    count().as('total'),
    count().as('postCount', { js: 'number' }),
    avg('id').as('meanId', { js: 'string' }),
  ])
  .dump();
expect(sql).toBe('SELECT count(*) AS total, count(*) AS "postCount", avg(posts.id) AS "meanId" FROM posts');
```

The option changes no SQL. In the row type, `total` is a `bigint`, `postCount` a `number` and `meanId` a
`string | null`. An `fn()` entry stays `unknown`, with or without `js`, because dbsp does not know what the function
returns; give it a type where you read the rows, for example `(await query.all()) as { total: bigint }[]`.

This example runs against PostgreSQL:

```typescript
// doctest: real-db-only — reads real rows
import { count, createOrm, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const countPool = new Pool({ connectionString: process.env.DATABASE_URL });
await countPool.query('CREATE SCHEMA counting');
await countPool.query('CREATE TABLE counting.employees (id int PRIMARY KEY)');
await countPool.query('INSERT INTO counting.employees VALUES (1), (2), (3)');

try {
  const counting = createOrm({
    schema: schema({ employees: { id: { type: 'integer', primaryKey: true } } }),
    adapter: createPgAdapter(countPool),
  }).withSchema('counting');

  const byDefault = await counting.select('employees').columns([count().as('n')]).all();
  expect(byDefault).toEqual([{ n: 3n }]);

  const asNumber = await counting
    .select('employees')
    .columns([count().as('n', { js: 'number' })])
    .all();
  expect(asNumber).toEqual([{ n: 3 }]);
  expect(JSON.stringify(asNumber)).toBe('[{"n":3}]');
} finally {
  await countPool.query('DROP SCHEMA counting CASCADE');
  await countPool.end();
}
```

[Expression primitives](./expression-primitives#the-type-of-an-expression-in-javascript) lists what the option accepts
and refuses.

### GROUP BY and HAVING

```typescript
import { gt } from '@dbsp/core';

orm.select('posts')
  .groupBy(['published'])
  .count('id', 'postCount')
  .having(gt('postCount', 10))
  .dump();
// SQL: SELECT posts.published, count(posts.id) AS "postCount" FROM posts
//      GROUP BY posts.published HAVING count(posts.id) > CAST($1 AS bigint)
```

Without `.columns()`, the `groupBy` fields are projected before the aggregates. With string `.columns()`,
those columns are projected instead:

```typescript
orm.select('posts')
  .groupBy(['authorId', 'published'])
  .columns(['authorId'])
  .count({ as: 'postCount' })
  .dump();
// SQL: SELECT posts."authorId", count(*) AS "postCount" FROM posts GROUP BY posts."authorId", posts.published
```

`groupBy()` fields, `distinctOn()` columns and the field of `count()`, `sum()`, `avg()`, `min()`, `max()` and
`distinct()` each name a column: a column name or a `ColumnRef`, and an alias on the ref is ignored. In `groupBy()`
and the aggregate methods, a `ColumnRef` of the queried table is used as its bare column name; `distinctOn()` and
`distinct()` keep it qualified:

```typescript
import { distinct } from '@dbsp/core';

const { posts } = orm.tables;

orm.select('posts').groupBy([posts.published]).count(posts.id, 'postCount').dump();
// SQL: SELECT posts.published, count(posts.id) AS "postCount" FROM posts GROUP BY posts.published

orm.select('posts').count(distinct(posts.authorId), 'authors').dump();
// SQL: SELECT count(DISTINCT posts."authorId") AS authors FROM posts
```

An expression in these positions is refused with a `NotYetSupportedError` (#1072). `null`, `undefined`, a plain
object and `sql()` are refused with an `InvalidOperationError`, except that `count()` reads a plain object as its
`{ field?, as? }` options. `min()` and `max()` take no `distinct()`, and `count({ field, distinct: true })` with a
`ColumnRef` field is refused: write `count(distinct(field))`.

The builder methods `.count()`, `.sum()`, `.avg()`, `.min()` and `.max()` throw an `InvalidOperationError` beside an
expression projection from `.columns()` or `.coalesce()`. Put the aggregate in `.columns()` instead:

```typescript
import { count, exprRef } from '@dbsp/core';

orm.select('posts')
  .columns([exprRef('authorId').as('author'), count().as('postCount')])
  .groupBy(['authorId'])
  .dump();
// SQL: SELECT "authorId" AS author, count(*) AS "postCount" FROM posts GROUP BY posts."authorId"
```
