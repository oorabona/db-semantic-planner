---
title: NQL Reference
---

# NQL Reference

NQL (Natural Query Language) is a pipe-based query language that compiles to parameterized SQL. It lets you express queries in a readable, composable syntax without writing SQL directly. Use this reference when you want to explore data interactively in the REPL, write query scripts in `.dbsp` files, or learn the full NQL syntax before embedding queries in your application via the TypeScript API.

> Every example in this document is validated against a live PostgreSQL 17 database
> using the schemas in `examples/`.

## Table of Contents

- [Getting Started](#getting-started)
- [SQLite Compatibility](#sqlite-compatibility)
- [Basic Queries](#basic-queries)
- [Named Parameters and Template Binding](#named-parameters-and-template-binding)
- [Number Literals](#number-literals)
- [Names and Texts](#names-and-texts)
- [Filtering (WHERE)](#filtering-where)
- [Sorting and Pagination](#sorting-and-pagination)
- [Relations and Includes](#relations-and-includes)
- [Aggregates](#aggregates)
- [Window Functions](#window-functions)
- [CASE Expressions](#case-expressions)
- [JSONB Operators](#jsonb-operators)
- [Subqueries](#subqueries)
- [Set Operations](#set-operations)
- [Common Table Expressions (WITH)](#common-table-expressions-with)
- [Hierarchy (Recursive CTE)](#hierarchy-recursive-cte)
- [Range Types](#range-types)
- [Mutations](#mutations)
- [Advanced Features](#advanced-features)
- [REPL Commands](#repl-commands)
- [Quick Reference](#quick-reference)

---

## Getting Started

### Prerequisites

```bash
# Start PostgreSQL container
podman run -d --name pg-demo -p 5432:5432 -e POSTGRES_PASSWORD=demo postgres:17

# Database URL used in all examples
export DB_URL=postgresql://postgres:demo@localhost:5432/demo
```

### Running Examples

NQL queries are executed via the REPL CLI:

```bash
# Interactive REPL
pnpm dbsp repl --schema ./examples/ecommerce.schema.ts --db $DB_URL --exec --casing snake

# Batch mode (execute .dbsp file)
pnpm dbsp repl --schema ./examples/ecommerce.schema.ts --db $DB_URL \
  --input ./examples/ecommerce.dbsp --exec --casing snake

# Validate assertions
pnpm dbsp repl --schema ./examples/ecommerce.schema.ts --db $DB_URL \
  --input ./examples/ecommerce.dbsp --assert ./examples/ecommerce.assert.dbsp \
  --exec --casing snake

# Compile-only (no database needed)
pnpm dbsp repl --schema ./examples/ecommerce.schema.ts \
  --input ./examples/ecommerce.dbsp
```

The result tables below summarize executed results. Their column headers are the labels PostgreSQL returns: model
columns appear under their database names (`parent_id`) and written aliases as written (`userCount`). Queries run
through the ORM return model columns under their logical keys (`parentId`).

A standalone final NQL read preserves full public aliases, even if PostgreSQL truncates both to the same identifier. Use distinct identifiers within PostgreSQL's 63-byte limit for read bindings, final reads that consume an earlier binding, and mutation `RETURNING` results. NQL refuses collisions after truncation before submitting the affected statement.
The direct `compile()` and adapter `compile()` path refuses those colliding identifiers for a simple read because its query bundle also represents a read used as a binding. A standalone composed `WITH` or set read may preserve both full public aliases.

A local CTE or read binding exposes the columns its SQL actually emits. Give a computed expression an alias before referring to that output from a later query or a relation include; a final read can use the label PostgreSQL returns. A root physical `SELECT * | bind b` keeps the server's open column list, so an unknown column name is left to PostgreSQL. A relation wildcard such as `author.* | flat | bind b` still requires a statically enumerable binding schema and is refused. When a local include relays a physical star, its undeclared columns remain available at runtime under the server's names. `orm.nql<T>` uses the result type supplied by the caller; it does not infer a result type from the model.

### ORM default filters

`orm.nql` applies schema `defaultFilters` to physical table reads, including roots, relation includes and predicates, joins, subqueries, read bindings, CTE bodies and set-operation leaves. An insert or upsert applies the filter of its selected physical source within PostgreSQL's bind limit, including when a CTE uses the table's SQL name. Mutation targets and reads introduced by NQL mutation conditions, including relation predicates and subqueries, are unfiltered. A supplied read builder retains its own filter policy. Use `orm.withoutDefaultFilters().nql` to opt out.

Applicable filters on pseudo-column projections, binding relation-column projections and relation reads from projected CTEs are refused with the table name and query path. Many-to-many junction filters remain unsupported until #787.

Default filters belong to the ORM. `adapter.compile()` applies those of its `defaultFilters` option, and none without it. With the option, it also refuses a binding relation-column projection of a filtered table and names the table, even when a binding has the name of that table. `dbsp repl` applies no default filter, with or without `--db`.

### Pipe Syntax

NQL uses pipes (`|`) to chain operators, left to right:

```
table | where condition | select columns | order by col | limit N
```

Each operator transforms the query progressively. The final result compiles to a single SQL statement.

### Available Schemas

| Schema | Tables | Key Features |
|--------|--------|--------------|
| `minimal` | users, posts | Simple 1:N, basics |
| `blog` | authors, posts, tags, comments, postTags | Junction-table schema, aggregates |
| `blog-extended` | authors, posts, categories, tags, postTags | Hierarchy, ORDER BY |
| `ecommerce` | categories, products, variants, customers, addresses, orders, orderItems | Window functions, complex FKs |
| `hierarchy` | employees | Self-ref, recursive CTE |
| `scheduling` | rooms, events, roomBookings, priceTiers | PostgreSQL range types |
| `pimdam` | categories, products, assets, productImages | Soft-delete, multi-locale |
| `iam` | users, roles, permissions, userRoles, rolePermissions, roleEdges, sodRules, resources, auditLog | JSONB, junction tables, edge hierarchy |
| `test-strategies` | departments, employees, projects, assignments, tasks | All include strategies |

---

## SQLite Compatibility

The private SQLite workspace adapter supports NQL reads, writes and ordered programs with the same typed schema as a fluent query.

| NQL form | SQLite behavior |
|----------|-----------------|
| Ordinary `SELECT` | Uses the typed read compiler, including bound tag values, direct `:name` values and bound root `LIMIT` or `OFFSET`. |
| Declared relation reads and includes | Supports the admitted typed relation shapes, including recursive includes on a declared self-reference. A recursive include whose target has an active default filter is refused. |
| Projected scalar literals | Preserve the text, Boolean, NULL, integer or exact decimal result. A projected range literal is normalized by NQL and returned as text. |
| Projected JSON extraction | Supports `->` and `->>` on a declared root JSONB column in an ungrouped read without joins. To sort an ordinary NQL read by a selected text extract, use an alias that also names a declared source column. The fluent builder also accepts an alias defined only in the projection. |
| Calculations | Supports `+`, `-`, `*`, `/` and `%` on integers, exact decimals and double precision numbers in a projection, in a `case` and on the right of a comparison, as in `where price > units / 2`. To sort by a calculation, name it in a read that you `bind`, such as `products \| select id, price / 3 as part \| bind parts`, then sort the next read: `parts \| select id, part \| order by part`. An aggregate can read a calculation and be part of one, as in `sum(price * units) / count(*)`. The result type is that of PostgreSQL. A zero divisor and a result outside the type raise an error. `%` on double precision numbers is refused. |
| Decimal predicates | Supports scalar decimal predicates in `where` and in `case` conditions, and comparisons of a decimal with a calculation or with another number column. |
| JSON extraction on a plain text column, in a joined read or in a grouped projection | Refused. Select the declared JSONB column from a single root table without grouping. |
| `DISTINCT` on a decimal or JSONB output, or with a literal output as the sort key | Refused. A text extraction supports `DISTINCT` and follows the alias rules above when used for ordering. |
| Decimals with `IS DISTINCT FROM` | Refused. Use an ordinary comparison, and `is null` for a NULL. |
| PostgreSQL range columns and operators, and recursive relation predicates | Refused before SQL execution. |
| A flat include with a per-parent limit | Supports direct relations to targets with declared non-null primary keys, including direct hops along a nested path. A parent without a selected child has null child fields. |
| An include in a `WITH`, or in an arm of a set operation | The last read of a `WITH` takes the includes of an ordinary read of a table. A named read and an arm of a set operation take a flat include only: add `\| flat`. |
| `DISTINCT` with an include | Compares the related rows too. A JSON document in them needs the relation key in the `select`. |
| `WITH`, set operations and scalar read bindings | Run as one read statement. Name the columns when reading an open named source. Use `union (picked \| select id)` to read a binding as a set operand. |
| A relation read from a binding in the final plain read | Select the relation key before `bind`. Select a related scalar field, a nested to-one `relation.*`, or a recursive text field such as `allReports.name`. For a target with a default filter, use a nested to-one include and project the field in the application. |
| A relation read through a binding in a `WITH`, a set operation, a read captured for a later statement, or a write source or predicate | Refused. Read the relation in the final statement, or in a separate call. |
| Standalone `INSERT`, `UPDATE`, `DELETE` and `UPSERT` | Use the typed write compiler with the `orm.nql` tag. An INSERT uses live defaults for omitted fields. Use the same fields in every UPSERT row. A final `select` returns the declared columns. |
| Computed UPDATE assignments | Supports the calculations above, `coalesce`, and `lower` and `upper` for text. An integer column takes an integer expression. Use the admitted typed scalar predicates in `CASE` conditions. Each assignment reads the old row. An unused conditional branch can raise an error on one engine only. |
| Ordered programs with scalar bindings | Run the statements in one transaction through the `orm.nql` tag. Use named columns for a consumed write result. A later statement can read captured columns or use them in `WHERE IN`. A read captured before a write keeps its earlier values. |
| `INSERT` or `UPSERT` from a binding | Matches the binding's named output columns to the destination by name. Other destination columns use their defaults. |
| `INSERT` or `UPSERT` from a declared table | Copies the columns by name when both tables have the same column names and compatible types, with the default filter of the source table. Otherwise it is refused: bind a read with the columns to copy. A `select` after the copy names the columns to return, and not the columns to copy. |
| Final `WITH` or set result after a write | Reads earlier scalar bindings in the same transaction. Use the `orm.nql` tag for the ordered program. |
| Dates compared to timestamps | `YYYY-MM-DD` binds as midnight for `timestamp` without time zone. Use a full timestamp with an offset for `timestamptz`. |
| `FOR UPDATE`, `NOWAIT`, and `SKIP LOCKED` | Use SQLite writer admission. The transaction's `lockTimeoutMs` controls the wait. SQLite serializes writers and reads the rows available in that transaction. |
| `FOR SHARE` | Refused. SQLite cannot acquire two writer locks for concurrent shared reads of the same row. |
| `FOR NO KEY UPDATE` | Refused. SQLite's writer lock prevents the concurrent foreign-key insert that PostgreSQL permits. |
| `FOR KEY SHARE` | Refused. SQLite's writer lock prevents the concurrent non-key update that PostgreSQL permits. |

---

## Basic Queries

*Schema: ecommerce*

### Table Scan

The simplest query: just name a table. NQL returns all columns and all rows — the equivalent of `SELECT * FROM table`.

```nql
categories
```

<details><summary>SQL</summary>

```sql
SELECT categories.* FROM ch5_ecommerce.categories
```
</details>

| id | name            | slug            | parent_id | sort_order |
|----|-----------------|-----------------|-----------|------------|
| 1  | Electronics     | electronics     | NULL      | 1          |
| 2  | Clothing        | clothing        | NULL      | 2          |
| 3  | Books           | books           | NULL      | 3          |
| 4  | Computers       | computers       | 1         | 1          |
| 5  | Phones          | phones          | 1         | 2          |
| ...| ...             | ...             | ...       | ...        |

*(20 rows)*

### Select Specific Columns

Without a `| select` pipe, NQL defaults to `SELECT *`. Adding `| select` lets you cherry-pick the columns you need.

```nql
customers
```

<details><summary>SQL</summary>

```sql
SELECT customers.* FROM ch5_ecommerce.customers
```
</details>

| id | email             | first_name | last_name | phone       | created_at               |
|----|-------------------|------------|-----------|-------------|--------------------------|
| 1  | alice@example.com | Alice      | Johnson   | +1-555-0101 | 2024-01-01T09:00:00.000Z |
| 2  | bob@example.com   | Bob        | Smith     | +1-555-0102 | 2024-01-01T09:00:00.000Z |
| 3  | carol@example.com | Carol      | Williams  | NULL        | 2024-01-02T10:00:00.000Z |
| 4  | david@example.com | David      | Brown     | +1-555-0104 | 2024-01-03T11:00:00.000Z |
| 5  | emma@example.com  | Emma       | Davis     | +1-555-0105 | 2024-01-04T12:00:00.000Z |

---

## Named Parameters and Template Binding

NQL supports named value parameters in expression positions. A named parameter is written as `:name` in the query text and resolved from the compiler `params` map. Use it for values only: comparison right-hand sides, `IN` lists, function arguments, `BETWEEN`, `CASE` results, JSON/range value operands, and `limit`/`offset`. Identifiers, table names, column names, directions, lock modes, and traversal hints remain query structure.

```typescript
// doctest: skip — illustrative direct compiler params example
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { compile } from '@dbsp/nql';

const compiled = compile('users | where id = :id and active = :active', db.model, undefined, {
  params: { id: 42, active: true },
});

if (!compiled.success || !compiled.ast?.query) {
  throw new Error(compiled.errors.map((e) => e.message).join(', '));
}

const adapter = createPgCompileOnlyAdapter();
const query = adapter.compile(compiled.ast, { model: db.model });
```

Resolution uses own properties on the params object. `{ p: null }` binds SQL `NULL`; a missing `p` fails compilation; `{ p: undefined }`, `NaN`, and `Infinity` are rejected. `Date` and `BigInt` values are passed through to the adapter. Parameter names `__proto__`, `constructor`, and `prototype` are rejected.

A reusable compiler captures its parameter values afresh on each
`compile()` call. The compiler reads each array index once during
compilation and binds the value it validated. An indexed read that returns
`undefined` or another invalid value, or throws, reports the parameter name
and index during compilation. Indexed access includes inherited and
Proxy-supplied values. An invalid non-array value visible without a
getter is refused at construction. Errors revealed by a parameter
getter are reported during compilation, before SQL is submitted.
Constructing an ORM tag builder defers compilation until an operation
such as `.toIntentIR()`, `.dump()` or execution.

When using the TypeScript `orm.nql` template tag, every non-raw interpolation is converted to an internal generated parameter named `:__p0`, `:__p1`, and so on. Numbering counts bound interpolations only, in template order. `nqlRaw()` fragments do not allocate a generated parameter and do not shift the mapping.

```typescript
// doctest: skip — illustrative ORM tag params example
import { nqlRaw } from '@dbsp/core';

const ids = [1, 2, 3];
const rows = await orm.nql<PostRow>`posts
  | where id = ANY(${ids})
  | ${nqlRaw('order by createdAt desc')}
  | limit ${10}
`.all();
```

The `__p` namespace is reserved for the tag implementation. User-authored `:__p0` source, `params` keys beginning with `__p`, or raw fragments that contain `:__p0` are rejected. Use your own names, such as `:id` or `:status`, for direct compiler parameters.

`nqlRaw(fragment)` is a trusted-fragment escape hatch. It splices the fragment verbatim into NQL source before parsing, so never pass untrusted input to it. Plain strings are always bound as values; they never become query structure.

Migration from earlier tag interpolation is behavior-compatible for strings, numbers, booleans, and `null`, but values now appear in `dump().params` instead of being escaped into NQL source. Arrays are newly supported for patterns such as `ANY(${ids})`; `limit ${n}` and `offset ${n}` continue to work through integer validation.

---

## Number Literals

A number is written as digits, optionally with a decimal part and a leading minus: `42`, `-10.5`. PostgreSQL receives the number you wrote, also when a JavaScript number could round it, such as an integer above 9007199254740991 or a decimal with many digits. The dump assertions below use PostgreSQL. Both adapters return the written integer from the projection. SQLite binds the filter value as a JavaScript `bigint` when `users.id` is declared as bigint.

```typescript
const byId = orm.nql`users | where id = 9007199254740993 | select id`.dump();

if (byId.params.length !== 1 || byId.params[0] !== '9007199254740993') {
  throw new Error('expected the written digits as the parameter');
}

const constant = orm.nql`users | select 9007199254740993 as n`.dump();

if (constant.sql !== 'SELECT 9007199254740993 AS n FROM users' || constant.params.length !== 0) {
  throw new Error('expected the written digits in the SQL, and no parameter');
}
```

- On its own, as in `where id = …`, `in (…)`, `between`, or `set amount = …`, a number is a parameter. A whole number from -9007199254740991 to 9007199254740991 (`Number.MAX_SAFE_INTEGER`), and a decimal that JavaScript prints with the same value, are sent as a JavaScript number: `007` is sent as `7`, `1.50` as `1.5`. Any other number is sent as its digits.
- Inside an expression, as in a `select`, arithmetic, an argument of a function that is not an aggregate, a `case` result, or the default of `lag` and `lead`, a number is a constant written into the SQL text, and PostgreSQL types it `integer`, `bigint` or `numeric` from its digits. `salary * 1.1` is `numeric` even when `salary` is an integer. The point and the zeros after it count: `salary / 7` is an integer division, `salary / 7.0` is not, and `100 * 1.50` is `150.00`.
- A number inside an expression, whether selected, filtered on or assigned, therefore appears in the SQL text. [Parameter redaction](../guide/production.md#logging-redaction) masks a parameter that is itself a string and matches one of its patterns. It leaves the SQL text, the numbers and the contents of a list as they are. Do not log a query that holds a sensitive number, or log its SQL alone and pass the number as a parameter (`:name` or `${value}`).
- A number that changes from one run to the next is better passed as a parameter: the SQL text then stays the same, and a [prepared statement](../guide/production.md#prepared-statements) can be reused. PostgreSQL types a parameter from the expression around it. When the other side of `+`, `-`, `*` or `/` is an integer column, the parameter is an integer: `salary / ${7.0}` is an integer division, and PostgreSQL refuses `salary * ${1.5}`. Write `salary * (0.0 + ${1.5})` to calculate with a `numeric`.
- Where text goes in an expression, quote the digits: `lower('42')`, `coalesce(name, '0')`, `lag(name, 1, '0')`. PostgreSQL refuses `lower(42)`, because it has no `lower(integer)`, and `coalesce(name, 0)`, because `name` is text.
- After `->` or `->>`, a number names the key made of its text: `meta->>007` reads the key `7`.
- `limit`, `offset`, a depth such as `descendant[3].name`, and the offset of `lag` and `lead` take a whole number, at most 9007199254740991; PostgreSQL refuses an offset of `lag` or `lead` above 2147483647. A depth written on a recursive traversal in a `select` is from 1 to 100. `limit 1.9` is refused; `limit 1.0` is `limit 1`.

---

## Names and Texts

A word is a column, a text is between single quotes. Double quotes around a word, as in `"bonus"`, also make a name.

| Written | Meaning |
|---------|---------|
| `where salary > bonus` | compares two columns of the row |
| `where salary > "bonus"` | the same |
| `where salary in (bonus, 7)` | compares with the column `bonus` and with 7 |
| `update employees set salary = bonus where id = 1` | copies the column `bonus` |
| `where name = 'bonus'` | compares with the text `bonus` |
| `where id in (vip)` | reads the query that `bind` or `with` names `vip`, or else the column |

A list reads a named query only when it holds nothing else. The query must name its one column in a `select`. In a quantifier with an alias, such as `some(staff as s, …)`, the word is always a column: write `s.id in (vip | select id)` there.

Some positions take only a text: the pattern of `like`, the key of `?` and `json_exists()`, and the keys of `json_extract()`, `json_extract_text()`, `json_path()` and `json_path_text()`. A name is refused there: write `data ? 'email'`, not `data ? email`.

`insert` and `upsert` refuse a column as a value: the new row has none to read. A bound of `between`, the value of `@>`, `<@`, `json_contains()` and `json_contained_by()`, and the default of `lag()` and `lead()` are sent as data, so a column is refused there too. Write `salary >= bonus and salary <= 9` instead of `salary between bonus and 9`.

## Filtering (WHERE)

### Equality

*Schema: ecommerce*

Filter rows by exact match. A number or a quoted text on its own, compared with a column, is sent as a parameter (`$1`, `$2`, ...).

```nql
products | where active = true | limit 5
```

<details><summary>SQL</summary>

```sql
SELECT products.*
FROM ch5_ecommerce.products
WHERE products.active = $1
LIMIT 5
-- params: [true]
```
</details>

| id | sku           | name            | description                               | price   | stock | category_id | active | created_at               |
|----|---------------|-----------------|-------------------------------------------|---------|-------|-------------|--------|--------------------------|
| 1  | LAPTOP-001    | ProBook 15      | High-performance laptop for professionals | 1299.99 | 50    | 11          | true   | 2024-01-01T08:00:00.000Z |
| 2  | LAPTOP-002    | UltraLight 13   | Lightweight laptop for travel             | 999.99  | 30    | 11          | true   | 2024-01-01T08:00:00.000Z |
| 3  | PHONE-001     | SmartPhone X    | Latest flagship smartphone                | 899.99  | 100   | 13          | true   | 2024-01-01T08:00:00.000Z |
| 4  | PHONE-002     | SmartPhone SE   | Budget-friendly smartphone                | 449.99  | 200   | 13          | true   | 2024-01-01T08:00:00.000Z |
| 5  | HEADPHONE-001 | NoiseCancel Pro | Premium noise-canceling headphones        | 349.99  | 75    | 14          | true   | 2024-01-01T08:00:00.000Z |

### NULL Checks

*Schema: iam*

In a resource tree, root entries have no parent. NQL uses `is null` / `is not null` — compiled to SQL's `IS NULL`, never `= NULL`.

```nql
resources | where parentId is null
```

<details><summary>SQL</summary>

```sql
SELECT resources.*
FROM iam_example.resources
WHERE resources.parent_id IS NULL
```
</details>

| id | name | type   | parent_id |
|----|------|--------|-----------|
| 1  | Root | folder | NULL      |

*(1 row)*

### Comparison Operators

*Schema: blog-extended*

`col = null` and `col != null` compile to `IS NULL` and `IS NOT NULL` without binding null.

All standard comparison operators are supported: `>`, `<`, `>=`, `<=`, `!=`. NQL compiles them directly to their SQL equivalents.

```nql
posts | where viewCount > 1000
```

<details><summary>SQL</summary>

```sql
SELECT posts.*
FROM ch3_blog_extended.posts
WHERE posts.view_count > $1
-- params: [1000]
```
</details>

| id | title                  | featured | view_count | published |
|----|------------------------|----------|------------|-----------|
| 1  | TypeScript Fundamentals| True     | 1500       | True      |
| 3  | PostgreSQL Deep Dive   | True     | 2000       | True      |

*(2 rows)*

### AND / OR

Combine multiple conditions with `and` / `or`. NQL preserves operator precedence and compiles to standard SQL boolean logic.

```nql
posts | where featured = true and viewCount > 1500
```

<details><summary>SQL</summary>

```sql
SELECT posts.*
FROM ch3_blog_extended.posts
WHERE posts.featured = $1 AND posts.view_count > $2
-- params: [true, 1500]
```
</details>

| id | title                | featured | view_count |
|----|----------------------|----------|------------|
| 3  | PostgreSQL Deep Dive | True     | 2000       |

*(1 row)*

### BETWEEN

*Schema: test-strategies*

Range filtering made readable. `BETWEEN` is inclusive on both ends — equivalent to `>= AND <=`.

```nql
employees | where salary between 50000 and 100000
```

<details><summary>SQL</summary>

```sql
SELECT employees.*
FROM test_strategies.employees
WHERE employees.salary BETWEEN $1 AND $2
-- params: [50000, 100000]
```
</details>

| id | name  | salary | department_id | active |
|----|-------|--------|---------------|--------|
| 2  | Bob   | 85000  | 1             | True   |
| 3  | Carol | 95000  | 2             | True   |
| 5  | Eve   | 60000  | 3             | True   |

*(3 rows)*

### LIKE

Pattern matching with `%` (any characters) and `_` (single character). The pattern is parameterized — no SQL injection risk.

```nql
employees | where name like 'A%'
```

<details><summary>SQL</summary>

```sql
SELECT employees.*
FROM test_strategies.employees
WHERE employees.name LIKE $1
-- params: ["A%"]
```
</details>

| id | name  | salary | department_id | active |
|----|-------|--------|---------------|--------|
| 1  | Alice | 120000 | 1             | True   |

*(1 row)*

### IN (Value List)

Check membership against a list of values. The values are bound as one array parameter, an empty list has no parameter, and each column in the list is compared on its own. On a column that dbsp knows to be an array, each element is one parameter: see [queries](../guide/queries.md). Texts that name a period, such as `'2025-Q1'`, are the exception: each stands for its range of dates, and such a list can hold nothing else.

```nql
employees | where departmentId in (1, 2, 3)
```

<details><summary>SQL</summary>

```sql
SELECT employees.*
FROM test_strategies.employees
WHERE employees.department_id = ANY ($1)
-- params: [[1, 2, 3]]
```
</details>

| id | name  | salary | department_id | active |
|----|-------|--------|---------------|--------|
| 1  | Alice | 120000 | 1             | True   |
| 2  | Bob   | 85000  | 1             | True   |
| 3  | Carol | 95000  | 2             | True   |
| 4  | Dave  | 45000  | 2             | True   |
| 5  | Eve   | 60000  | 3             | True   |
| 6  | Frank | 30000  | 3             | False  |

*(6 rows)*

### NOT IN

Exclusion filter — returns rows whose value is not in the given list.

```nql
employees | where departmentId not in (4, 5)
```

<details><summary>SQL</summary>

```sql
SELECT employees.*
FROM test_strategies.employees
WHERE NOT (employees.department_id = ANY ($1))
-- params: [[4, 5]]
```
</details>

| id | name  | salary | department_id | active |
|----|-------|--------|---------------|--------|
| 1  | Alice | 120000 | 1             | True   |
| 2  | Bob   | 85000  | 1             | True   |
| 3  | Carol | 95000  | 2             | True   |
| 4  | Dave  | 45000  | 2             | True   |
| 5  | Eve   | 60000  | 3             | True   |
| 6  | Frank | 30000  | 3             | False  |

*(6 rows)*

---

## Sorting and Pagination

*Schema: blog-extended*

### ORDER BY

Sort results by any column. Defaults to `asc`; specify `desc` for descending order. An expression there is refused,
as in `group by`: the message shows the expression when it can print it, and its kind otherwise. Over a `bind`, the
checks of the bind come first: a column it does not project, a JSON operator or a window function is reported instead.

```nql
posts | order by viewCount desc
```

<details><summary>SQL</summary>

```sql
SELECT posts.*
FROM ch3_blog_extended.posts
ORDER BY posts.view_count DESC
```
</details>

| id | title                   | view_count | published |
|----|-------------------------|------------|-----------|
| 3  | PostgreSQL Deep Dive    | 2000       | True      |
| 1  | TypeScript Fundamentals | 1500       | True      |
| 2  | Advanced TypeScript     | 800        | True      |
| 4  | MongoDB vs PostgreSQL   | 600        | True      |
| 5  | Work-Life Balance       | 300        | True      |
| 8  | Inactive Author Post    | 50         | True      |
| 6  | Draft: React Patterns   | 0          | False     |
| 7  | Draft: Redis Caching    | 0          | False     |

*(8 rows)*

### ORDER BY with LIMIT

Combine sorting and pagination for "top-N" queries. Pipe chaining makes the intent clear: sort first, then take the top 3.

```nql
posts | order by viewCount desc | limit 3
```

<details><summary>SQL</summary>

```sql
SELECT posts.*
FROM ch3_blog_extended.posts
ORDER BY posts.view_count DESC
LIMIT 3
```
</details>

| id | title                   | view_count |
|----|-------------------------|------------|
| 3  | PostgreSQL Deep Dive    | 2000       |
| 1  | TypeScript Fundamentals | 1500       |
| 2  | Advanced TypeScript     | 800        |

*(3 rows)*

### LIMIT and OFFSET

*Schema: minimal*

Standard pagination: `limit N` restricts the result set, `offset N` skips rows. Combine both for cursor-based paging.

```nql
posts | limit 10
posts | limit 10 | offset 20
```

<details><summary>SQL</summary>

```sql
SELECT posts.*
FROM minimal.posts
LIMIT 10

SELECT posts.*
FROM minimal.posts
LIMIT 10 OFFSET 20
```
</details>

---

## Relations and Includes

NQL requests nested or flat output; the planner resolves the physical include strategy (`json_agg`, `join`, `lateral`, or `cte`).

### json_agg (Default — Nested JSON)

*Schema: ecommerce*

Including related data is NQL's strongest feature. Just use dotted syntax: `relation.*`. The planner uses `json_agg` by default, embedding related rows as a JSON array — one parent row = one result row, no duplication.

If you prefer flat, denormalized rows (one row per parent-child combination), append `| flat` to request flat output using `join` or `lateral` instead. See the [flat output](#flat-output) section below.

```nql
customers | select *, orders.*
```

<details><summary>SQL</summary>

```sql
SELECT customers.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'orderNumber', __t__.order_number, 'customerId', __t__.customer_id, 'status', __t__.status, 'total', CAST(__t__.total AS text), 'shippingAddressId', __t__.shipping_address_id, 'billingAddressId', __t__.billing_address_id, 'createdAt', CAST(ROW(CAST(pg_typeof(COALESCE(__t__.created_at, NULL)) AS oid), __t__.created_at) AS text), 'updatedAt', CAST(ROW(CAST(pg_typeof(COALESCE(__t__.updated_at, NULL)) AS oid), __t__.updated_at) AS text)) ORDER BY __t__.id ASC NULLS LAST) FROM ch5_ecommerce.orders AS __t__ WHERE __t__.customer_id = customers.id), '[]'::json) AS orders_json FROM ch5_ecommerce.customers
```
</details>

Each customer row contains an `orders_json` array with all their orders as nested JSON.

| id | email             | first_name | last_name | orders_json |
|----|-------------------|------------|-----------|-------------|
| 1  | alice@example.com | Alice      | Johnson   | [{"id":1,"total":1499.98,"status":"delivered",...},{"id":3,...}] |
| 2  | bob@example.com   | Bob        | Smith     | [{"id":2,"total":349.99,"status":"shipped",...},{"id":7,...}] |
| 3  | carol@example.com | Carol      | Williams  | [{"id":4,"total":999.99,"status":"pending",...}] |
| 4  | david@example.com | David      | Brown     | [{"id":5,"total":179.97,"status":"delivered",...}] |
| 5  | emma@example.com  | Emma       | Davis     | [{"id":6,"total":1099.98,"status":"shipped",...}] |

<a id="flat-left-join"></a>

### flat output

When you need denormalized rows (for CSV export, spreadsheets, or tools that don't handle nested JSON), append `| flat`. Flat output honours relation hints and applicable defaults of `join` or `lateral`, refuses `json_agg` or `cte` hints, and skips defaults of `json_agg`, `cte`, or `auto`. Without an applicable override, it selects `lateral` for direct or nested per-parent limits and `join` otherwise. A selected `join` with limits fails planning. See [Per-Include LIMIT](#per-include-limit-lateral) for how adapters implement `lateral` and [result hydration](../guide/result-hydration.md) for the full strategy contract. For every non-recursive include, explicit `include.join` takes precedence, then the relation `includeStrategy` hint, then an applicable `defaultIncludeStrategy`, then shape selection; explicit join conflicts with concrete hints other than `join` (`json_agg`, `lateral`, `cte`) and is refused, while a plan-level default only fills the gap.

```nql
categories | select *, products.* | flat
```

<details><summary>SQL</summary>

```sql
SELECT categories.*, products.id AS "products.id", products.sku AS "products.sku", products.name AS "products.name", products.description AS "products.description", products.price AS "products.price", products.stock AS "products.stock", products.category_id AS "products.categoryId", products.active AS "products.active", products.created_at AS "products.createdAt" FROM ch5_ecommerce.categories LEFT JOIN ch5_ecommerce.products AS products ON categories.id = products.category_id
```
</details>

| id | name          | slug          | parent_id | sku         | price   | category_id |
|----|---------------|---------------|-----------|-------------|---------|-------------|
| 11 | Laptops       | laptops       | 4         | LAPTOP-001  | 1299.99 | 11          |
| 11 | Laptops       | laptops       | 4         | LAPTOP-002  | 999.99  | 11          |
| 13 | Smartphones   | smartphones   | 5         | PHONE-001   | 899.99  | 13          |
| 13 | Smartphones   | smartphones   | 5         | PHONE-002   | 449.99  | 13          |
| ...| ...           | ...           | ...       | ...         | ...     | ...         |

*(24 rows)*

### Per-Include LIMIT (LATERAL)

*Schema: iam*

To limit related rows *per parent*, use `| limit relation N`. PostgreSQL uses a LATERAL subquery. SQLite selects the ordered target primary keys for each parent and joins the matching rows. The outer `| order by` orders the returned rows.

```nql
users | select *, userRoles.* | limit userRoles 2
```

<details><summary>SQL</summary>

```sql
SELECT users.*, "userRoles_lat_0".id AS "userRoles.id", "userRoles_lat_0".user_id AS "userRoles.userId", "userRoles_lat_0".role_id AS "userRoles.roleId", "userRoles_lat_0".granted_at AS "userRoles.grantedAt" FROM iam_example.users LEFT JOIN LATERAL (SELECT "userRoles_inner_0".id, "userRoles_inner_0".user_id, "userRoles_inner_0".role_id, "userRoles_inner_0".granted_at FROM iam_example.user_roles AS "userRoles_inner_0" WHERE "userRoles_inner_0".user_id = users.id ORDER BY "userRoles_inner_0".id ASC NULLS LAST LIMIT 2) AS "userRoles_lat_0" ON true
```
</details>

| id | username | email              | active | user_id | role_id | granted_at               |
|----|----------|--------------------|--------|---------|---------|--------------------------|
| 1  | alice    | alice@example.com  | True   | 1       | 1       | 2025-01-01T00:00:00.000Z |
| 2  | bob      | bob@example.com    | True   | 2       | 2       | 2025-01-15T00:00:00.000Z |
| 3  | carol    | carol@example.com  | True   | 3       | 3       | 2025-02-01T00:00:00.000Z |
| 3  | carol    | carol@example.com  | True   | 3       | 6       | 2025-02-01T00:00:00.000Z |
| 4  | dave     | dave@example.com   | True   | 4       | 4       | 2025-03-01T00:00:00.000Z |
| 5  | eve      | eve@example.com    | True   | 5       | 5       | 2025-03-15T00:00:00.000Z |
| 6  | frank    | frank@example.com  | False  | 6       | 8       | 2025-04-01T00:00:00.000Z |
| 6  | frank    | frank@example.com  | False  | 6       | 9       | 2025-04-01T00:00:00.000Z |

*(8 rows — each user has at most 2 role assignments)*

### Deep Nesting (Multi-Level Traversal)

*Schema: iam*

Use dotted paths to traverse multiple levels of relations in a single query. The planner resolves the full chain and nests the results as JSON arrays.

```nql
users | where active = true \
  | select *, userRoles.roleId, userRoles.role.rolePermissions.permission.*
```

<details><summary>SQL</summary>

```sql
SELECT users.*, COALESCE((SELECT json_agg(jsonb_build_object('roleId', __t__.role_id) || jsonb_build_object('role', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'name', __t1__.name, 'description', __t1__.description, 'active', __t1__.active) || jsonb_build_object('rolePermissions', COALESCE((SELECT json_agg(jsonb_build_object('id', __t2__.id, 'roleId', __t2__.role_id, 'permissionId', __t2__.permission_id) || jsonb_build_object('permission', COALESCE((SELECT json_agg(jsonb_build_object('id', __t3__.id, 'name', __t3__.name, 'resource', __t3__.resource, 'action', __t3__.action, 'description', __t3__.description) ORDER BY __t3__.id ASC NULLS LAST) FROM iam_example.permissions AS __t3__ WHERE __t3__.id = __t2__.permission_id), '[]'::json)) ORDER BY __t2__.id ASC NULLS LAST) FROM iam_example.role_permissions AS __t2__ WHERE __t2__.role_id = __t1__.id), '[]'::json)) ORDER BY __t1__.id ASC NULLS LAST) FROM iam_example.roles AS __t1__ WHERE __t1__.id = __t__.role_id), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM iam_example.user_roles AS __t__ WHERE __t__.user_id = users.id), '[]'::json) AS "userRoles_json" FROM iam_example.users WHERE users.active = $1
-- params: [true]
```
</details>

| id | username | email              | active | userRoles_json                                         |
|----|----------|--------------------|--------|--------------------------------------------------------|
| 1  | alice    | alice@example.com  | True   | [{"roleId":1,"role":[{"id":1,"name":"super_admin",...}]}]  |
| 2  | bob      | bob@example.com    | True   | [{"roleId":2,"role":[{"id":2,"name":"admin",...}]}]        |
| 3  | carol    | carol@example.com  | True   | [{"roleId":3,"role":[{"id":3,"name":"manager",...}]},...]  |
| 4  | dave     | dave@example.com   | True   | [{"roleId":4,"role":[{"id":4,"name":"editor",...}]}]       |
| 5  | eve      | eve@example.com    | True   | [{"roleId":5,"role":[{"id":5,"name":"viewer",...}]}]       |

*(5 rows — the planner traverses: users → userRoles → roles → rolePermissions → permissions)*

### M:N Relations (Junction Tables)

*Schema: blog*

With `posts.tags` declared using `manyToMany()`, `posts | select *, tags.*`, `posts | select id, tags.name` and `| flat` are refused at planning with a `NotYetSupportedError`: `many-to-many traversal 'posts.tags' in an include is not supported yet (#787).` NQL validates the leaf column against `tags`; the declaration does not yet enable traversal. Without the declaration, the query reports an unknown relation.

The provisional refusal applies to the query's includes (any strategy, NQL relation columns and `| flat`), relation `.join()`, relation predicates and the includes of a relation predicate.

[#787](https://github.com/oorabona/db-semantic-planner/issues/787) tracks it, and carries the measurements for the neighbouring forms.

### Edge Tables (Dual-FK)

*Schema: iam*

When a table has two foreign keys pointing to the same target (like a role hierarchy edge table), the schema disambiguates via named references. NQL resolves each FK independently.

```nql
roleEdges | select *, parentRole.*, childRole.*
```

<details><summary>SQL</summary>

```sql
SELECT role_edges.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'description', __t__.description, 'active', __t__.active) ORDER BY __t__.id ASC NULLS LAST) FROM iam_example.roles AS __t__ WHERE __t__.id = role_edges.parent_role_id), '[]'::json) AS "parentRole_json", COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'description', __t__.description, 'active', __t__.active) ORDER BY __t__.id ASC NULLS LAST) FROM iam_example.roles AS __t__ WHERE __t__.id = role_edges.child_role_id), '[]'::json) AS "childRole_json" FROM iam_example.role_edges
```
</details>

| id | parent_role_id | child_role_id | parentRole_json                  | childRole_json                  |
|----|---------------|---------------|----------------------------------|---------------------------------|
| 1  | 1             | 2             | [{"name":"super_admin",...}]     | [{"name":"admin",...}]          |
| 2  | 2             | 3             | [{"name":"admin",...}]           | [{"name":"manager",...}]        |
| 3  | 3             | 4             | [{"name":"manager",...}]         | [{"name":"editor",...}]         |
| 4  | 4             | 5             | [{"name":"editor",...}]          | [{"name":"viewer",...}]         |
| 5  | 2             | 6             | [{"name":"admin",...}]           | [{"name":"auditor",...}]        |
| 6  | 1             | 7             | [{"name":"super_admin",...}]     | [{"name":"support_admin",...}]  |
| 7  | 8             | 9             | [{"name":"approver",...}]        | [{"name":"requester",...}]      |

*(7 rows)*

---

## Aggregates

### GROUP BY with COUNT

*Schema: ecommerce*

Aggregate functions combine with `group by` for per-group statistics. Here we count orders per customer.
An aggregate also takes an expression of the row, such as `sum(price * quantity)`, except under `distinct`.
`group by` takes columns: an expression there is refused, so compute it as a named output of a query, `| bind` it,
and group the next query by that name. The message shows the expression when it can print it, and its kind
otherwise. Over a `bind`, the checks of the bind come first: a column it does not project, a JSON operator or a window
function is reported instead.

```nql
orders | group by customerId | select count(*)
```

<details><summary>SQL</summary>

```sql
SELECT count(*)
FROM ch5_ecommerce.orders
GROUP BY orders.customer_id
```
</details>

| count |
|-------|
| 1     |
| 2     |
| 1     |
| 2     |
| 1     |

### SUM

Revenue breakdown by order status. All standard aggregate functions (`sum`, `avg`, `min`, `max`, `count`) work identically.

```nql
orders | group by status | select sum(total)
```

<details><summary>SQL</summary>

```sql
SELECT sum(orders.total)
FROM ch5_ecommerce.orders
GROUP BY orders.status
```
</details>

| sum     |
|---------|
| 999.99  |
| 1679.95 |
| 449.99  |
| 94.98   |
| 1449.97 |

### AVG

Without `group by`, the aggregate runs over all rows — here, the average order total across the entire table.

```nql
orders | select avg(total)
```

<details><summary>SQL</summary>

```sql
SELECT avg(orders.total) FROM ch5_ecommerce.orders
```
</details>

| avg                  |
|----------------------|
| 667.8400000000000000 |

### Named Aggregate Columns

*Schema: iam*

Use `as alias` to name aggregate columns. The alias is emitted as written, quoted when it contains uppercase letters.

```nql
userRoles | group by roleId | select roleId, count(*) as userCount
```

<details><summary>SQL</summary>

```sql
SELECT user_roles.role_id, count(*) AS "userCount"
FROM iam_example.user_roles
GROUP BY user_roles.role_id
```
</details>

| role_id | userCount |
|---------|------------|
| 1       | 1          |
| 2       | 1          |
| 3       | 1          |
| 4       | 1          |
| 5       | 1          |
| 6       | 1          |
| 8       | 1          |
| 9       | 1          |

*(8 rows)*

### DISTINCT

*Schema: blog*

Deduplicate rows with `select distinct *`, or count unique values with `count(distinct col)`. Both compile to their SQL equivalents.

```nql
posts | select distinct *
comments | where approved = true | select count(distinct authorName)
```

<details><summary>SQL</summary>

```sql
SELECT DISTINCT posts.* FROM ch2_blog.posts
SELECT count(DISTINCT comments.author_name)
  FROM ch2_blog.comments WHERE comments.approved = $1
```
</details>

`posts | select distinct *` returns all 6 posts (already unique by primary key).

`count(distinct authorName)`:

| count |
|-------|
| 6     |

*(1 row)*

`count(distinct ...)` takes one column. To count the distinct rows of several columns, select them, bind the result and
count its rows:

```nql
comments | select distinct postId, authorName | bind pairs
pairs | select count(*) as total
```

<details><summary>SQL</summary>

```sql
WITH pairs AS (
  SELECT DISTINCT comments.post_id, comments.author_name FROM ch2_blog.comments
)
SELECT count(*) AS total FROM pairs
```
</details>

A row with a null counts here, as one row per combination. `count(distinct col)` leaves the nulls out.

---

## Window Functions

*Schema: ecommerce*

### RANK with PARTITION BY

Rank products by price within each category. `PARTITION BY` creates independent ranking groups — NQL mirrors the SQL window function syntax exactly.
The items of the `partition by` and `order by` of a window, and the value that a window function reads, are columns: an
expression there is refused, as in `group by`. The offset of `lag` and `lead` is a non-negative integer, and their default a value, not a column.

```nql
products | select *, rank() over (partition by categoryId order by price desc) as priceRank
```

<details><summary>SQL</summary>

```sql
SELECT products.*,
  rank() OVER (PARTITION BY products.category_id ORDER BY products.price DESC) AS "priceRank"
FROM ch5_ecommerce.products
```
</details>

| id | sku        | name          | price   | category_id | priceRank |
|----|------------|---------------|---------|-------------|------------|
| 1  | LAPTOP-001 | ProBook 15    | 1299.99 | 11          | 1          |
| 2  | LAPTOP-002 | UltraLight 13 | 999.99  | 11          | 2          |
| 13 | DESKTOP-001| PowerStation  | 2499.99 | 12          | 1          |
| 14 | PHONE-003  | SmartPhone Max| 1099.99 | 13          | 1          |
| 3  | PHONE-001  | SmartPhone X  | 899.99  | 13          | 2          |
| ...| ...        | ...           | ...     | ...         | ...        |

### Running Total (SUM OVER)

A cumulative sum across ordered rows. The `OVER` clause without `PARTITION BY` treats the entire result set as one window, accumulating the total chronologically.

```nql
orders | select orderNumber, total, sum(total) over (order by createdAt) as runningTotal
```

<details><summary>SQL</summary>

```sql
SELECT orders.order_number, orders.total,
  sum(orders.total) OVER (ORDER BY orders.created_at ASC) AS "runningTotal"
FROM ch5_ecommerce.orders
```
</details>

| order_number | total   | runningTotal |
|--------------|---------|---------------|
| ORD-2024-001 | 1499.98 | 1499.98       |
| ORD-2024-005 | 179.97  | 1679.95       |
| ORD-2024-002 | 349.99  | 2029.94       |
| ORD-2024-003 | 94.98   | 2124.92       |
| ORD-2024-004 | 999.99  | 3124.91       |
| ORD-2024-006 | 1099.98 | 4224.89       |
| ORD-2024-007 | 449.99  | 4674.88       |

### Available Window Functions

| Function | Description |
|----------|-------------|
| `rank()` | Rank with gaps for ties |
| `dense_rank()` | Rank without gaps |
| `row_number()` | Sequential numbering |
| `lag(col [, offset [, default]])` | Previous row value |
| `lead(col [, offset [, default]])` | Next row value |
| `sum(col) over (...)` | Running sum |
| `count(col) over (...)` | Running count |
| `avg(col) over (...)` | Running average |

---

## CASE Expressions

*Schema: test-strategies*

### Searched CASE

Classify employees by salary band. CASE WHEN evaluates conditions top-down and returns the first match — WHEN clauses support the full WHERE operator set (AND, OR, IN, BETWEEN, IS NULL...).

```nql
employees | select name, \
  case when salary > 80000 then 'senior' \
       when salary > 50000 then 'mid' \
       else 'junior' end as level
```

<details><summary>SQL</summary>

```sql
SELECT employees.name,
  CASE WHEN employees.salary > $1 THEN 'senior'
       WHEN employees.salary > $2 THEN 'mid'
       ELSE 'junior'
  END AS level
FROM test_strategies.employees
-- params: [80000, 50000]
```

A string, number or boolean written in a THEN or ELSE result is inlined as a constant; a
`${…}` interpolation or `:name` parameter in a result stays a bound parameter.
</details>

| name  | level  |
| ---   | ---    |
| Alice | senior |
| Bob   | senior |
| Carol | senior |
| Dave  | junior |
| Eve   | mid    |
| Frank | junior |

### Simple CASE

Map a column's values to labels. Simple CASE (`case col when val`) is a shorthand — NQL normalizes it to searched CASE during compilation.

```nql
employees | select name, \
  case departmentId when 1 then 'Engineering' \
                    when 2 then 'Marketing' \
                    else 'Other' end as dept
```

Simple CASE is normalized to searched CASE during compilation.

| name  | dept        |
| ---   | ---         |
| Alice | Engineering |
| Bob   | Engineering |
| Carol | Marketing   |
| Dave  | Marketing   |
| Eve   | Other       |
| Frank | Other       |
| Jane  | Engineering |

> **Note:** 7 rows — Jane was inserted by a prior upsert in the test-strategies batch.

---

## JSONB Operators

*Schema: iam* — The `audit_log.details` column is JSONB.

**Portability:** Adapter-specific PostgreSQL JSON operator surface. An adapter
that cannot write an operator throws when it compiles the query. PostgreSQL supports this surface, while MySQL 8+ and SQLite 3.38+
need adapter-specific JSON function/operator translations for equivalent
behavior.

### Text Extraction (`->>`)

Filter on a specific field inside a JSONB column. The `->>` operator extracts the value as text, so it can be compared with `=`.

```nql
auditLog | where details ->> 'ip' = '10.0.0.1'
```

<details><summary>SQL</summary>

```sql
SELECT audit_log.*
FROM iam_example.audit_log
WHERE (audit_log.details ->> $1) = $2
-- params: ["ip", "10.0.0.1"]
```
</details>

| id | user_id | action | resource | timestamp                | details            |
|----|---------|--------|----------|--------------------------|--------------------|
| 1  | 1       | login  | system   | 2025-06-01T08:00:00.000Z | {"ip": "10.0.0.1"} |

*(1 row)*

### JSON Field Access (`->`)

Unlike `->>` which returns text, `->` preserves the JSON type — useful when the extracted value is itself an object or array, or when you need JSON-typed output.

```nql
auditLog | where action = 'login' | select id, action, details -> 'ip' as ipJson
```

<details><summary>SQL</summary>

```sql
SELECT audit_log.id, audit_log.action,
  audit_log.details -> $1 AS "ipJson"
FROM iam_example.audit_log
WHERE audit_log.action = $2
-- params: ["ip", "login"]
```
</details>

| id | action | ipJson     |
|----|--------|------------|
| 1  | login  | "10.0.0.1" |
| 2  | login  | "10.0.0.2" |
| 5  | login  | "10.0.0.3" |
| 8  | login  | "10.0.0.5" |

### Containment (`@>`)

Check if a JSONB column contains a given structure. This is GIN-index friendly and ideal for filtering on nested JSON without extracting individual fields.

```nql
auditLog | where details @> '{"ip": "10.0.0.1"}'
```

<details><summary>SQL</summary>

```sql
SELECT audit_log.*
FROM iam_example.audit_log
WHERE audit_log.details @> $1
-- params: ["{\"ip\": \"10.0.0.1\"}"]
```
</details>

| id | user_id | action | resource | timestamp                | details            |
|----|---------|--------|----------|--------------------------|--------------------|
| 1  | 1       | login  | system   | 2025-06-01T08:00:00.000Z | {"ip": "10.0.0.1"} |

*(1 row)*

### Key Existence (`?`)

Check whether a key exists in the JSONB object — without caring about its value. Useful for schema-flexible columns where not all rows have the same keys.

```nql
auditLog | where details ? 'ip'
```

<details><summary>SQL</summary>

```sql
SELECT audit_log.*
FROM iam_example.audit_log
WHERE audit_log.details ? $1
-- params: ["ip"]
```
</details>

| id | user_id | action | resource | timestamp                | details            |
|----|---------|--------|----------|--------------------------|--------------------|
| 1  | 1       | login  | system   | 2025-06-01T08:00:00.000Z | {"ip": "10.0.0.1"} |
| 2  | 2       | login  | system   | 2025-06-01T08:30:00.000Z | {"ip": "10.0.0.2"} |
| 5  | 3       | login  | system   | 2025-06-01T10:00:00.000Z | {"ip": "10.0.0.3"} |
| 8  | 5       | login  | system   | 2025-06-01T11:30:00.000Z | {"ip": "10.0.0.5"} |

*(4 rows — only login entries have an `ip` key in their details)*

### All JSONB Operators

| Operator | Description | Example |
|----------|-------------|---------|
| `->` | Get JSON field (returns JSON) | `details -> 'key'` |
| `->>` | Get JSON field (returns text) | `details ->> 'key'` |
| `@>` | Contains | `details @> '{"k":"v"}'` |
| `<@` | Contained by | `details <@ '{"k":"v"}'` |
| `?` | Key exists | `details ? 'key'` |
| `#>` | Path access (returns JSON) | `details #> '["a","b"]'` |
| `#>>` | Path access (returns text) | `details #>> '["a","b"]'` |

---

## Subqueries

### IN Subquery

*Schema: iam*

Here, the filter compiles to a correlated `EXISTS` query on `user_roles`, matching each role ID and binding the user ID as `$1`.

```nql
roles | where id in (userRoles | where userId = 1 | select roleId)
```

<details><summary>SQL</summary>

```sql
SELECT roles.*
FROM iam_example.roles
WHERE EXISTS (
  SELECT 1
  FROM iam_example.user_roles AS "userRoles_exists_0"
  WHERE roles.id = "userRoles_exists_0".role_id
    AND "userRoles_exists_0".user_id = $1
)
-- params: [1]
```
</details>

| id | name        | description                        | active |
|----|-------------|------------------------------------|--------|
| 1  | super_admin | Super administrator with all access| True   |

*(1 row)*

### Relation Filter (Implicit EXISTS)

*Schema: test-strategies*

Filter a parent table based on a condition on its children — NQL detects the cross-table reference and generates an `EXISTS` subquery automatically. No explicit subquery syntax needed.

```nql
departments | where employees.active = true
```

<details><summary>SQL</summary>

```sql
SELECT departments.*
FROM test_strategies.departments
WHERE EXISTS (
  SELECT 1 FROM test_strategies.employees AS employees_exists_0
  WHERE departments.id = employees_exists_0.department_id
    AND employees_exists_0.active = $1
)
-- params: [true]
```
</details>

| id | name     | org_id | budget |
|----|----------|--------|--------|
| 1  | Backend  | 2      | 500000 |
| 2  | Frontend | 2      | 300000 |
| 3  | Outbound | 3      | 200000 |

*(3 rows — only departments that have at least one active employee)*

A period such as `'2024-Q1'` is one value, from its first day up to the first day after it. Through a relation, one
related row holds both of its bounds. The first query keeps the departments that hired someone in that quarter, and
`not in` keeps those that hired nobody then:

```nql
departments | where employees.hireDate in '2024-Q1'
```

Two comparisons joined by `and` are two conditions, and each one asks whether some related row meets it, so the first
query below also keeps a department that hired one person before the quarter and another after it. To test both on the
same row, put them in a quantifier: the second query is the test the period makes.

```nql
departments | where employees.hireDate >= '2024-01-01' and employees.hireDate < '2024-04-01'
departments | where some(employees, hireDate >= '2024-01-01' and hireDate < '2024-04-01')
```

`some(relation, condition)`, `none(…)` and `every(…)` write the same test with a condition of several columns or a
nested quantifier. This keeps the departments that pay one of their employees more than their own budget:

```nql
departments | where some(employees as e, e.salary > budget)
```

Each name in the condition reads one row, and its first word says which one:

| First word | Row |
|---|---|
| an alias | the row of the nearest quantifier with that alias, before a table or a relation of the same name |
| the name of a table or a binding with a row around the condition | the nearest row of it without an alias; if its only row has an alias, that row |
| anything else, in a quantifier without an alias | the related row |
| anything else, in a quantifier with an alias | the row the quantifier starts from |

What follows the first word is a column, or relations and a column: `e.department.name`. In the last two rows of the
table the name can also start with a relation, `department.name`.

- In a quantifier without an alias, the first word is the related row's own table, or else one of its relations, or else
  the name of a table around it.
- In a quantifier with an alias, `e.badges.name` follows the relation `badges` and `badges.name` is the table `badges`.
  Where quantifiers are nested, the nearest one decides.
- A quantifier inside another one starts from the row the outer one reached, and it can name every row around it. In a
  subquery, a quantifier can also name the rows around the subquery.
- As in SQL, an alias takes the place of the table's name. Where several rows of a table have an alias and none is
  without one, the name of the table is refused, and the error lists the aliases, or asks for
  different ones where two rows share an alias. Where the only row of the table has an
  alias, SQL refuses the name and NQL reads that row: in
  `departments | where some(employees as e, employees.salary > 10)`, `employees.salary` is `e.salary`.
- In a quantifier with an alias, the right side of a comparison and the members of an `in (…)` list can be columns too.
  In a quantifier without one they can too, and a name without a qualifier is a column of the related row:
  `departments | where some(staff, salary > bonus)`. It is a column of one row: a relation path stays on the left. `like` patterns, `between` bounds and JSON values are data.
- The condition tests one related row at a time, so an aggregate such as `count(*)` is refused there.

---

## Set Operations

*Schema: iam*

Combine the results of two queries with `union`, `intersect`, `except`, or `union all`. Both sides must select the same columns. Nested relation output is refused for all set operations, including ALL variants; use `| flat` in every branch. A relation whose `includeStrategy` hint is `json_agg` or `cte` cannot be flattened; change that hint or select from the joined table. Each operand keeps its own clauses: an operand that is itself a set operation, or that has its own `order by`, `limit` or `offset`, is wrapped in parentheses in the emitted SQL.

### UNION (Deduplicated)

Merge two result sets, removing duplicates:

```nql
users | where active = true | select id, username \
  | union (users | where active = false | select id, username)
```

<details><summary>SQL</summary>

```sql
(SELECT users.id, users.username
 FROM iam_example.users
 WHERE users.active = $1)
UNION
(SELECT users.id, users.username
 FROM iam_example.users
 WHERE users.active = $2)
-- params: [true, false]
```
</details>

| id | username |
|----|----------|
| 1  | alice    |
| 2  | bob      |
| 3  | carol    |
| 4  | dave     |
| 5  | eve      |
| 6  | frank    |

*(6 rows — all users from both sets, duplicates removed)*

### INTERSECT

Keep only rows that appear in *both* result sets:

```nql
users | where active = true | select id, username \
  | intersect (users | select id, username)
```

<details><summary>SQL</summary>

```sql
(SELECT users.id, users.username
 FROM iam_example.users
 WHERE users.active = $1)
INTERSECT
(SELECT users.id, users.username
 FROM iam_example.users)
-- params: [true]
```
</details>

| id | username |
|----|----------|
| 1  | alice    |
| 2  | bob      |
| 3  | carol    |
| 4  | dave     |
| 5  | eve      |

*(5 rows — active users that exist in the full users table)*

### EXCEPT

Rows from the left set that do *not* appear in the right set:

```nql
users | where active = true | select id, username \
  | except (users | where active = false | select id, username)
```

<details><summary>SQL</summary>

```sql
(SELECT users.id, users.username
 FROM iam_example.users
 WHERE users.active = $1)
EXCEPT
(SELECT users.id, users.username
 FROM iam_example.users
 WHERE users.active = $2)
-- params: [true, false]
```
</details>

| id | username |
|----|----------|
| 1  | alice    |
| 2  | bob      |
| 3  | carol    |
| 4  | dave     |
| 5  | eve      |

*(5 rows — active users minus inactive users)*

### UNION ALL (Preserve Duplicates)

Like `UNION` but keeps duplicate rows:

```nql
userRoles | where roleId = 1 | select userId, roleId \
  | union all (userRoles | where roleId = 2 | select userId, roleId)
```

<details><summary>SQL</summary>

```sql
(SELECT user_roles.user_id, user_roles.role_id
 FROM iam_example.user_roles
 WHERE user_roles.role_id = $1)
UNION ALL
(SELECT user_roles.user_id, user_roles.role_id
 FROM iam_example.user_roles
 WHERE user_roles.role_id = $2)
-- params: [1, 2]
```
</details>

| user_id | role_id |
|---------|---------|
| 1       | 1       |
| 2       | 2       |

*(2 rows — all assignments for roles 1 and 2, duplicates preserved)*

**Notes:**
- Both sides must `select` the same number of columns with compatible types
- Set operations can be chained: `a | union (b) | except (c)`
- `UNION` deduplicates; `UNION ALL` keeps all rows (faster for large result sets)

---
---

## Common Table Expressions (WITH)

The `with` keyword defines named subqueries (CTEs) that can be referenced in the main query. Nested relation output belongs to terminal reads; `with` bodies must use `| flat` (relations hinted `json_agg` or `cte` cannot be flattened).

```
with name as (query) mainQuery
```

### Single CTE

```nql
with active_users as (users | where active = true | select id, username)
active_users | select *
```

### Multiple CTEs

```nql
with
  active_users as (users | where active = true),
  granted_roles as (userRoles | where grantedAt > '2026-01-01T00:00:00Z')
granted_roles | where userId in (active_users | select id) | select userId, roleId, grantedAt
```

### CTE with pipe clauses

CTE bodies support all standard pipe clauses: `where`, `select`, `order by`, `limit`, `offset`:

```nql
with recent_users as (users | where active = true | order by createdAt desc | limit 5)
recent_users | select username, createdAt
```

### Notes

- CTE names are reserved: they act as table references in the outer query
- Duplicate CTE names are a semantic error
- A CTE cannot take the name that an earlier statement of the same program is bound to. Rename one of the two, with every use of it, to a name that no table and no other query has. With two tables `products` and `archive` that both have `id` and `price`, this program is refused, because `src` names two queries:

  ```text
  products | where price > 9 | select id, price | bind src
  insert into archive from src | select id | bind added
  with src as (added | select id) src | select id
  ```

  With `with copied as (added | select id) copied | select id` as the last line, `dbsp repl` accepts it when it gets the three lines as one program: in one `--eval`, or in an `--input` file with ` \` at the end of the first two lines. With `--db`, add `!` at the end to run the write. Both `orm.nql` and `dbsp repl` run the program one statement after the other in one transaction, so a last `with` or set operation sees what the program wrote.
- A set operation (`| union`, `| intersect`, `| except`) as a CTE body or as the outer query of a `with` is not supported yet (#1080): `compile()` reports it with the code `ERR-NOTYET-001` and the fields `construct`, `position` and `issue`, and `orm.nql` throws `NotYetSupportedError`
- `with` is now a **reserved keyword** — identifiers named `with` require quoting

## Hierarchy (Recursive CTE)

*Schema: hierarchy*

The `employees` table has a self-referencing `managerId` column. The schema defines
pseudo-columns for traversal: `manager` (parent), `managementChain` (ancestors),
`allReports` (descendants). Recursive pseudo-columns return an omitted-self flat list with `depth` under the requested name (`managementChain` or `allReports`), without changing the number of root rows.

### Single-Level Traversal

A single-level pseudo-column traversal such as `manager.name` is not compiled to SQL: the query is refused at
planning with `Pseudo-column projection 'manager.name' is not compiled; read the related rows with include() or a
recursive traversal instead.`, rather than returning the direct columns alone. Read the parent row with an include:

```typescript
// doctest: skip — illustrative ORM form for a single-level traversal
const employees = await orm.select('employees')
  .columns(['name', 'title'])
  .include('manager', { columns: ['name'] })  // hydrates row.manager.name
  .all();
```

```nql
employees | select name, title, manager.name
```

The same refusal applies to a chained traversal such as `manager.manager.name`.

### Conditions on a Hierarchy

A condition on `allReports` or `managementChain` reads every level. This keeps the employees who have employee 7 below
them, at any level:

```nql
employees | where some(allReports, id = 7)
```

A depth is not supported in a condition: `allReports[3].name = 'Ada'` is refused with a message that names the path to
write, `allReports.name`. For one level, use `directReports` or `manager`. The forms, costs and limits are in
[Conditions on a Hierarchy](../guide/includes.md#conditions-on-a-hierarchy).

### Recursive Ancestors (CTE)

`managementChain` walks from the immediate manager toward the root. The correlated scalar aggregate tracks non-null referenced keys, stops before a node repeats, without an error, and stops at the relation's `maxDepth` (10 here).

```nql
employees | select name, managementChain.*
```

<details><summary>SQL</summary>

```sql
SELECT employees.name, COALESCE((WITH RECURSIVE "managementChain_walk" AS (SELECT __n.id AS id, __n.name AS name, __n.email AS email, __n.title AS title, __n.department_id AS department_id, __n.manager_id AS manager_id, __n.hire_date AS hire_date, __n.salary AS salary, 1 AS __depth, array_remove(ARRAY[employees.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.manager_id AS text) AS __parent_text FROM hierarchy.employees AS __n WHERE __n.id = employees.manager_id AND __n.id IS DISTINCT FROM employees.id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n.name AS name, __n.email AS email, __n.title AS title, __n.department_id AS department_id, __n.manager_id AS manager_id, __n.hire_date AS hire_date, __n.salary AS salary, "managementChain_walk".__depth + 1 AS __depth, "managementChain_walk".__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.manager_id AS text) AS __parent_text FROM "managementChain_walk" JOIN hierarchy.employees AS __n ON __n.id = "managementChain_walk".manager_id WHERE "managementChain_walk".__depth < 10 AND __n.id <> ALL ("managementChain_walk".__visited)) SELECT json_agg(json_build_object('id', "managementChain_walk".id, 'name', "managementChain_walk".name, 'email', "managementChain_walk".email, 'title', "managementChain_walk".title, 'departmentId', "managementChain_walk".department_id, 'managerId', "managementChain_walk".manager_id, 'hireDate', CAST(ROW(CAST(pg_typeof(COALESCE("managementChain_walk".hire_date, NULL)) AS oid), "managementChain_walk".hire_date) AS text), 'salary', CAST("managementChain_walk".salary AS text), '__dbsp_node', "managementChain_walk".__node_text, '__dbsp_parent', "managementChain_walk".__parent_text, '__dbsp_depth', "managementChain_walk".__depth) ORDER BY "managementChain_walk".__depth, "managementChain_walk".id) FROM "managementChain_walk"), '[]'::json) AS "managementChain_json" FROM hierarchy.employees
```
</details>

### Recursive Descendants (CTE)

`allReports` walks down the tree. Each employee keeps one root row; leaves receive `allReports: []`. An index on the self-referencing foreign key is required for efficient recursive steps.

```nql
employees | select name, allReports.*
```

<details><summary>SQL</summary>

```sql
SELECT employees.name, COALESCE((WITH RECURSIVE "allReports_walk" AS (SELECT __n.id AS id, __n.name AS name, __n.email AS email, __n.title AS title, __n.department_id AS department_id, __n.manager_id AS manager_id, __n.hire_date AS hire_date, __n.salary AS salary, 1 AS __depth, array_remove(ARRAY[employees.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.manager_id AS text) AS __parent_text FROM hierarchy.employees AS __n WHERE __n.manager_id = employees.id AND __n.id IS DISTINCT FROM employees.id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n.name AS name, __n.email AS email, __n.title AS title, __n.department_id AS department_id, __n.manager_id AS manager_id, __n.hire_date AS hire_date, __n.salary AS salary, "allReports_walk".__depth + 1 AS __depth, "allReports_walk".__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.manager_id AS text) AS __parent_text FROM "allReports_walk" JOIN hierarchy.employees AS __n ON __n.manager_id = "allReports_walk".id WHERE "allReports_walk".__depth < 10 AND __n.id <> ALL ("allReports_walk".__visited)) SELECT json_agg(json_build_object('id', "allReports_walk".id, 'name', "allReports_walk".name, 'email', "allReports_walk".email, 'title', "allReports_walk".title, 'departmentId', "allReports_walk".department_id, 'managerId', "allReports_walk".manager_id, 'hireDate', CAST(ROW(CAST(pg_typeof(COALESCE("allReports_walk".hire_date, NULL)) AS oid), "allReports_walk".hire_date) AS text), 'salary', CAST("allReports_walk".salary AS text), '__dbsp_node', "allReports_walk".__node_text, '__dbsp_parent', "allReports_walk".__parent_text, '__dbsp_depth', "allReports_walk".__depth) ORDER BY "allReports_walk".__depth, "allReports_walk".id) FROM "allReports_walk"), '[]'::json) AS "allReports_json" FROM hierarchy.employees
```
</details>

In a column of the list, a depth after the name stops the walk there: `allReports[2].name` returns the first two levels.
It is a whole number from 1 to 100, and it replaces the relation's `maxDepth`. The star takes no depth. In a query
that reads a table, the columns of one hierarchy are read from the same rows, so each of them writes the same depth: `allReports[2].name, allReports.title`
is refused.

Selected pseudo-column fields use the same payload resolver and private traversal keys:

```nql
employees | select name, allReports.name
```

<details><summary>SQL</summary>

```sql
SELECT employees.name, COALESCE((WITH RECURSIVE "allReports_walk" AS (SELECT __n.name AS name, __n.id AS id, __n.manager_id AS manager_id, 1 AS __depth, array_remove(ARRAY[employees.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.manager_id AS text) AS __parent_text FROM hierarchy.employees AS __n WHERE __n.manager_id = employees.id AND __n.id IS DISTINCT FROM employees.id AND __n.id IS NOT NULL UNION ALL SELECT __n.name AS name, __n.id AS id, __n.manager_id AS manager_id, "allReports_walk".__depth + 1 AS __depth, "allReports_walk".__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.manager_id AS text) AS __parent_text FROM "allReports_walk" JOIN hierarchy.employees AS __n ON __n.manager_id = "allReports_walk".id WHERE "allReports_walk".__depth < 10 AND __n.id <> ALL ("allReports_walk".__visited)) SELECT json_agg(json_build_object('name', "allReports_walk".name, '__dbsp_node', "allReports_walk".__node_text, '__dbsp_parent', "allReports_walk".__parent_text, '__dbsp_depth', "allReports_walk".__depth) ORDER BY "allReports_walk".__depth, "allReports_walk".id) FROM "allReports_walk"), '[]'::json) AS "allReports_json" FROM hierarchy.employees
```
</details>

### A Hierarchy after `bind`

A role also reads the hierarchy of each row of a binding, in a column of the `select`:

```nql
employees | select id, name, managerId | bind staff
staff | select name, allReports.name
```

- The column holds the values alone, nearest level first and without `depth`: `{ "name": "Ada", "allReports.name": ["Grace", "Linus"] }`. `allReports[1].name` stops at the first level.
- The values are JSON values: a `bigint` or a `decimal` in the list is a number and can lose digits. Read such a column without the `bind` to keep them.
- The binding must select the column that the walk starts from: the foreign key (`managerId`) for `managementChain`, the key it references (`id`) for `allReports`.
- `ascendant` and `descendant` stand for the two directions of the only hierarchy of a table. With `schema()`, all the hierarchies of a table share these two words, so a table with several refuses them and names the roles to use. A hierarchy that is itself called `ascendant` or `descendant` is read under that name.
- In a cycle, a walk that comes back to its starting row returns that row too, once. Without a binding, the starting row is left out.
- A hierarchy is refused elsewhere in a query that reads a binding, such as `where` or `order by`. `orm.nql` also refuses it on a table where a default filter applies.

---

## Range Types

*Schema: scheduling*

PostgreSQL range types (`daterange`, `tstzrange`, `int4range`) are supported natively. NQL uses readable operator names instead of PostgreSQL's symbolic operators.

**Portability:** PostgreSQL-only native range surface. Other adapters throw when
they compile the query. MySQL 8+ and SQLite 3.38+ do not provide equivalent native range
operators.

### Overlaps

Find all room bookings whose period has any overlap with a given date window. NQL's `overlaps` compiles to PostgreSQL's `&&` (range overlap) operator.

```nql
roomBookings | where bookingPeriod overlaps [2024-01-16,2024-01-20)
```

<details><summary>SQL</summary>

```sql
SELECT room_bookings.*
FROM ch4_scheduling.room_bookings
WHERE room_bookings.booking_period && $1
-- params: ["[2024-01-16,2024-01-20)"]
```
</details>

| id | room_id | booked_by     | booking_period          | purpose            |
|----|---------|---------------|-------------------------|--------------------|
| 1  | 1       | Alice Johnson | [2024-01-15,2024-01-17) | Product planning   |
| 5  | 2       | Eve Davis     | [2024-01-18,2024-01-19) | Code review        |
| 10 | 4       | Jack Taylor   | [2024-01-15,2024-01-20) | Technical training |
| 12 | 7       | CEO Office    | [2024-01-01,2024-01-31) | Executive reserved |

*(4 rows)*

### Contained By

Find bookings entirely within a month. `containedBy` compiles to `<@` — the booking's full range must fit inside the given bounds.

```nql
roomBookings | where bookingPeriod containedBy [2024-01-01,2024-02-01)
```

<details><summary>SQL</summary>

```sql
SELECT room_bookings.*
FROM ch4_scheduling.room_bookings
WHERE room_bookings.booking_period <@ $1
-- params: ["[2024-01-01,2024-02-01)"]
```
</details>

| id | room_id | booked_by     | booking_period          | purpose               |
|----|---------|---------------|-------------------------|-----------------------|
| 1  | 1       | Alice Johnson | [2024-01-15,2024-01-17) | Product planning      |
| 2  | 1       | Bob Smith     | [2024-01-20,2024-01-21) | Client meeting        |
| 3  | 1       | Carol White   | [2024-01-25,2024-01-28) | Team workshop         |
| 4  | 2       | David Brown   | [2024-01-10,2024-01-12) | Interview sessions    |
| 5  | 2       | Eve Davis     | [2024-01-18,2024-01-19) | Code review           |
| ...| ...     | ...           | ...                     | ...                   |

*(12 rows)*

### Contains

Find which pricing tier applies to a given quantity. `contains` checks if the range includes a scalar value — compiles to `@>`.

```nql
priceTiers | where quantityRange contains 25
```

<details><summary>SQL</summary>

```sql
SELECT price_tiers.*
FROM ch4_scheduling.price_tiers
WHERE CASE WHEN false THEN pg_catalog.array_position(ARRAY[pg_catalog.lower(price_tiers.quantity_range)], $1) IS NULL
           ELSE price_tiers.quantity_range @> $1 END
-- params: [25]
```
</details>

| id | product_name | quantity_range | unit_price |
|----|-------------|----------------|------------|
| 2  | Widget Pro   | [10,50)        | 89.99      |
| 8  | Gadget Basic | [25,100)       | 19.99      |
| 10 | API Calls    | [1,1000)       | 0.01       |
| 16 | Team License | [20,100)       | 99.00      |

*(4 rows)*

### Range Literal Syntax

| Syntax | Meaning |
|--------|---------|
| `[a,b]` | Inclusive both ends |
| `[a,b)` | Inclusive start, exclusive end |
| `(a,b]` | Exclusive start, inclusive end |
| `(a,b)` | Exclusive both ends |

### Date Literals in Range Values

Range bound values that look like dates or times are recognised by the NQL lexer as `RangeValue` tokens. The supported patterns are:

| Format | Examples | Notes |
|--------|----------|-------|
| Full ISO date | `2024-01-15` | Preferred — always unambiguous |
| ISO datetime | `2024-01-15T14:00` | Separates date and time with `T` |
| ISO time | `14:00`, `14:00:30` | Time only (no date component) |

> **MM-DD format not supported.** Bare month-day notation (`05-20`) is **not** a
> recognised date literal in NQL range bounds. Use a full ISO date (`2024-05-20`)
> instead. This format was removed to avoid ambiguity with numeric ranges that
> happen to match the two-digit pattern. If you need `HH:MM`, that is supported as
> a time-only literal.

---

## Mutations

### INSERT

*Schema: ecommerce*

Insert a row using `set col = val` syntax. A number or a quoted text on its own is sent as a parameter; [Number Literals](#number-literals) says when a number inside an expression is written into the SQL text. In the REPL, a trailing `!` runs the write; without it, the REPL shows the SQL and runs nothing. `orm.nql` does not accept the `!`.

```nql
insert into categories set name = 'Accessories', slug = 'accessories'!
```

<details><summary>SQL</summary>

```sql
INSERT INTO ch5_ecommerce.categories (name, slug)
VALUES ($1, $2)
-- params: ["Accessories", "accessories"]
```
</details>

### UPDATE

Update rows matching a condition. The WHERE clause targets specific rows; `set` specifies the new values.

```nql
update products set price = 29.99 where sku = 'WIDGET-001'!
```

<details><summary>SQL</summary>

```sql
UPDATE ch5_ecommerce.products
SET price = $1
WHERE products.sku = $2
-- params: [29.99, "WIDGET-001"]
```
</details>

An assigned value can be an expression: arithmetic, a unary minus, a function call or a `case`. It is compiled into the statement and reads the row being updated, as in a `select`. The same holds for the value on the right of `=`, `!=`, `<`, `<=`, `>` and `>=` in `where`; `like` takes its pattern as a value, never as an expression. PostgreSQL infers the numeric type of the string in `salary + '5'`, while `salary + bonus` adds the column `bonus`. In SQLite UPDATE assignments, use `+`, `-`, `*`, `/` and `%` with numbers, and `lower`, `upper`, or compatible `coalesce` for text. An integer column takes an integer expression. SQLite applies a declared destination scale after computing the expression.

```nql
update products set price = price * 1.1, name = upper(name) where stock > 0!
```

<details><summary>SQL</summary>

```sql
UPDATE ch5_ecommerce.products
SET price = products.price * 1.1, name = upper(products.name)
WHERE products.stock > $1
-- params: [0]
```
</details>

```nql
products | where price > stock * 2 | select sku
```

<details><summary>SQL</summary>

```sql
SELECT products.sku
FROM ch5_ecommerce.products
WHERE products.price > (products.stock * 2)
-- params: []
```
</details>

PostgreSQL types the expression and checks it against the column, as it would for SQL you write yourself: `set meta = level + 1` on a `jsonb` column is refused by the database with `column "meta" is of type jsonb but expression is of type integer`, and the row stays unchanged. A list after `in` is bound as data, so an expression there is refused before anything is sent; write the comparisons instead, for example `price = cost * 2 or price = 5`. The same refusal applies to a value expression that contains a JSON extraction such as `meta->>'tag'`, and to one compared with a relation column or inside a relation filter; write the JSON extraction on the left of the comparison, and compare relation columns with a literal or a named parameter.

### DELETE

Remove rows matching a condition. As for every write, the REPL runs it only with a trailing `!`.

```nql
delete from orders where status = 'cancelled'!
```

<details><summary>SQL</summary>

```sql
DELETE FROM ch5_ecommerce.orders
WHERE orders.status = $1
-- params: ["cancelled"]
```
</details>

### UPSERT (INSERT ... ON CONFLICT)

Insert or update based on a unique constraint. The `on sku` clause specifies the conflict column — if a row with that SKU already exists, it gets updated instead.

```nql
upsert into products on sku \
  set name = 'New Widget', sku = 'WIDGET-NEW', price = 19.99, \
      categoryId = 1, active = true!
```

<details><summary>SQL</summary>

```sql
INSERT INTO ch5_ecommerce.products (name, sku, price, category_id, active)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (sku) DO UPDATE
SET name = $6, sku = $7, price = $8, category_id = $9, active = $10
-- params: ["New Widget", "WIDGET-NEW", 19.99, 1, true, "New Widget", "WIDGET-NEW", 19.99, 1, true]
```
</details>

Add a `where` clause to make the conflict update conditional. The predicate is emitted after `DO UPDATE SET`, so it checks the existing conflicting row; when it is false, PostgreSQL leaves that row unchanged.

```nql
upsert into products on sku \
  set name = 'New Widget', sku = 'WIDGET-NEW', price = 19.99, \
      categoryId = 1, active = true \
  where active = true!
```

<details><summary>SQL</summary>

```sql
INSERT INTO ch5_ecommerce.products (name, sku, price, category_id, active)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (sku) DO UPDATE
SET name = $6, sku = $7, price = $8, category_id = $9, active = $10
WHERE products.active = $11
-- params: ["New Widget", "WIDGET-NEW", 19.99, 1, true, "New Widget", "WIDGET-NEW", 19.99, 1, true, true]
```
</details>

### Multi-Row INSERT

Insert multiple rows in a single write. Two syntaxes are available:

**Inline values syntax:**

```nql
insert into categories values \
  (name = 'Toys', slug = 'toys'), \
  (name = 'Sports', slug = 'sports')!
```

**Pipe continuation syntax:**

```nql
insert into categories set name = 'Toys', slug = 'toys' \
  | set name = 'Sports', slug = 'sports'!
```

Both forms use the live column defaults for omitted fields. PostgreSQL uses a single statement. SQLite also uses a single statement when every row specifies the same fields. SQLite runs different field lists as ordered statements in one atomic write, and a final `| select` returns that mixed batch's rows in input order. Use `| select id | bind inserted` to feed the returned IDs to a later statement in an ordered program. For an immediate foreign key across the insert statements, put the parent row first or specify the same fields in every row.

### TypeScript Tag Mutations

When NQL is used through the TypeScript `orm.nql` tag, final mutation statements use the same mutation compiler and hook pipeline as the fluent mutation builders.

| Method | Mutation behavior |
|--------|-------------------|
| `.dump()` | Compiles only. Returns mutation SQL, `params`, intent, and metadata without executing or firing hooks. |
| `.run()` | Executes the query or mutation and discards returned rows. Mutation hooks run. |
| `.all()` | Executes the query or mutation. For mutations with `| select ...`, returned rows flow through `afterMutation` hooks. Mutations without `RETURNING` return an empty list. |
| `.first()` | Executes the entire mutation and returns the first available result row or `null`. |

The `| select` that ends a mutation returns columns of the written rows, renamed with `as` if needed. An expression there, `distinct` or a relation's `.*` is refused before the write is sent. As in a read, a later `select` replaces an earlier one. To compute something from the written rows, bind them and read the binding. A read of a binding has limits of its own, and its error names what it refuses:

```typescript
const renamed = orm.nql<unknown>`
  update users set name = ${'Bob'} where email = ${'bob@example.com'} | select id, name | bind renamed_user
  renamed_user | select id, upper(name) as shout
`.dump();

if (renamed.sequence?.length !== 2 || renamed.sequence[0]?.bindName !== 'renamed_user') {
  throw new Error('expected the update, then a read of its rows');
}
console.log(renamed.sql);
```

Use `.dump()` when you want SQL and parameters without touching the database:

```typescript
const created = orm.nql<unknown>`
  insert into users set name = ${'Alice'}, email = ${'alice@example.com'}
`.dump();

console.log(created.sql);
console.log(created.params);
```

Read-only `| bind` pipelines can feed a final mutation. The bound query is compiled as a leading CTE with an adapter-generated name. Structured references keep reading the same binding, even when its NQL name matches a table. All tag interpolations share one generated params map across the whole template:

```typescript
const archivedDrafts = orm.nql<unknown>`posts
  | where published = ${false}
  | select id, title, authorId, published, createdAt
  | bind draft_posts
insert into posts from draft_posts`
  .dump();

console.log(archivedDrafts.sql);
console.log(archivedDrafts.params);
```

`insert into … from <binding>` and `upsert into … on … from <binding>` insert the binding's named, closed output columns by name; a repeated column is inserted once. Select the intended columns before binding a physical `*`: an open star may contain server columns absent from the model, so the adapter cannot infer a complete write column list. Give computed expressions an alias before inferring write columns. The target's other columns take their defaults, and a projected column the target table does not have is refused by name before SQL runs.

In `insert into … from <binding>` and `upsert into … on … from <binding>`, an `ANY` predicate on an output of the explicit source binding uses `pg_catalog.uuid[]` when the output's native PostgreSQL UUID type is known. PostgreSQL compares UUID values and rejects entries that it cannot read as UUIDs. Direct table sources use the table's predicate rules.

Use structured query references when a predicate or projection needs a binding. When the renamed source is visible, the adapter refuses opaque SQL fragments because their relation references are unavailable to the compiler. To read a physical relation, express that read directly against the source table.

The TypeScript tag and PostgreSQL NQL bundle compiler now map a direct `insert into … from <table>` by exact logical column names. Both tables must be in the model and have the same nonempty set of column names. The compiler emits an explicit target list and source projection using each table's physical names. PostgreSQL applies its type, identity and generated-column assignment rules to the projected values.

To migrate an intentional positional copy, project a binding with aliases for the intended target columns. The following binding preserves that mapping for `source_data (id, a uuid, b int)` and `destination_data (id, b uuid, a int)`.

```nql
source_data | select id, a as b, b as a | bind copy_source
insert into destination_data from copy_source
```

Use the same binding form to select a subset of columns and let PostgreSQL supply omitted target values.

For a declared source within the bind limit, NQL bundle compilation conjoins the table's default filter with the supplied condition. The filter's parameters come first, and `LIMIT` applies to the rows selected by the combined predicate. An earlier binding is selected by its logical name. Use a binding with an explicit projection to copy from a named query. Reads introduced by NQL mutation conditions, including relation predicates and subqueries, are unfiltered. A supplied read builder retains its own filter policy.

When calling the adapter directly, pass the complete NQL bundle for a write that depends on a binding. A mutation extracted from its bundle can use a standalone source query, provided the rest of the mutation can also be compiled without the original bindings. A missing required binding, including one used only in the condition, is refused before SQL runs.

When composing a direct bundle with a final `WITH`, give each CTE a name that no binding has. When a recursive write reads a later binding whose full output is still unknown, alias every projected expression or provide an explicit column list.

If the source filter takes an otherwise admissible statement over PostgreSQL's 65,535 bind parameters, compilation refuses it. A statement that already exceeds that limit can retain its original SQL and parameters in `.dump()` for compatibility.

A tag program can also contain ordered mutations. A non-final mutation may end with `| bind <name>` when it includes a `| select ...` returning projection. During execution, each mutation runs in source order inside one adapter transaction; each mutation fires its own `beforeMutation` and `afterMutation` hooks. Rows returned by a bound mutation feed later statements as a standard SQL CTE, for example `WITH created_user(id) AS (SELECT NULL::uuid AS id WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 uuid))`. Each column is read as its type from the model schema, so the CTE stays correctly typed even when zero rows come back. This is not a PostgreSQL writable CTE; NQL executes the mutation first, then materializes its returned rows for subsequent statements.

Use `.dump()` to inspect the compile-only statement sequence. Each step in `sequence` has its own `sql` and `params`, numbered from `$1`. The top-level `sql` and `params` describe the last statement, whose result the program returns. Since `.dump()` does not execute the bound mutation, each empty runtime binding is emitted as a typed empty relation such as `WITH created_user(id) AS (SELECT NULL::uuid AS id WHERE false)`:

```typescript
const mutationBindingDb = schema({
  users: {
    id: { type: 'uuid', primaryKey: true, dbType: 'uuid' },
    name: 'string',
    email: 'string',
    active: 'boolean',
  },
} as const);
const mutationBindingOrm = createOrm({
  schema: mutationBindingDb,
  adapter: createPgCompileOnlyAdapter({ model: mutationBindingDb.model }),
});

const orderedMutationProgram = mutationBindingOrm.nql<unknown>`
insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id | bind created_user
update users set active = ${true} where id in (created_user) | select id | bind activated_user
update users set active = ${false} where id in (activated_user) | select id
`.dump();

if (
  orderedMutationProgram.sequence?.length !== 3 ||
  orderedMutationProgram.sequence[0]?.bindName !== 'created_user' ||
  orderedMutationProgram.sequence[1]?.bindName !== 'activated_user'
) {
  throw new Error('expected ordered mutation sequence');
}

const updateSql = orderedMutationProgram.sequence[1]?.sql ?? '';
const finalSql = orderedMutationProgram.sequence[2]?.sql ?? '';
const emptyUserIdRelation = 'SELECT NULL::uuid AS id WHERE false';
const writableMutationCte = /(?:created_user|activated_user)\(id\)\s+AS\s+\(\s*insert/i;

if (
  !updateSql.includes('WITH created_user(id) AS (') ||
  !updateSql.includes(emptyUserIdRelation) ||
  !finalSql.includes('activated_user(id) AS (') ||
  !finalSql.includes(emptyUserIdRelation) ||
  writableMutationCte.test(updateSql) ||
  writableMutationCte.test(finalSql)
) {
  throw new Error('expected mutation bindings to materialize through table-derived empty CTEs');
}
```

Mutation hooks run for tag mutations during execution:

```typescript
const { createHookManager } = await import('@dbsp/core');

const adapterWithExecute = createPgCompileOnlyAdapter() as unknown as NonNullable<
  Parameters<typeof createOrm>[0]['adapter']
>;
adapterWithExecute.executeWithMeta = async () => ({
  rows: [{ id: 'user-1' }],
  rowCount: 1,
});
Object.defineProperty(adapterWithExecute, 'connectionAvailability', {
  value: { status: 'available' },
  configurable: true,
});

const events: string[] = [];
const hooks = createHookManager()
  .beforeMutation((ctx) => {
    events.push(`before:${ctx.operation}:${ctx.table}`);
    return ctx;
  })
  .afterMutation((ctx, rows) => {
    events.push(`after:${ctx.operation}:${ctx.table}:${rows.length}`);
    return rows;
  });

const hookedOrm = createOrm({ schema: db, adapter: adapterWithExecute, hooks });
const rows = await hookedOrm.nql<{ id: string }>`
  insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id
`.all();

if (rows.length !== 1 || events.join(',') !== 'before:insert:users,after:insert:users:1') {
  throw new Error('NQL mutation hooks did not run as expected');
}
```

The tag path fails loudly instead of dropping statements or silently accepting unusable bindings:

```typescript
const mutationBindingFailureDb = schema({
  users: {
    id: { type: 'uuid', primaryKey: true, dbType: 'uuid' },
    name: 'string',
    email: 'string',
    active: 'boolean',
  },
  posts: {
    id: { type: 'uuid', primaryKey: true, dbType: 'uuid' },
    title: 'string',
    authorId: ref('users'),
  },
} as const);
const mutationBindingFailureOrm = createOrm({
  schema: mutationBindingFailureDb,
  adapter: createPgCompileOnlyAdapter({ model: mutationBindingFailureDb.model }),
});

let missingBind = '';
try {
  mutationBindingFailureOrm.nql`users | where active = ${true}
posts | select id`.dump();
} catch (error) {
  missingBind = error instanceof Error ? error.message : String(error);
}

if (!missingBind.includes('Multiple statements require explicit binding')) {
  throw new Error(missingBind || 'expected missing bind failure');
}

let missingReturning = '';
try {
  mutationBindingFailureOrm.nql`
insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | bind created_user
users | where id in (created_user)`.dump();
} catch (error) {
  missingReturning = error instanceof Error ? error.message : String(error);
}

if (!missingReturning.includes("returns no rows. Add '| select <columns>' before '| bind created_user'")) {
  throw new Error(missingReturning || 'expected missing RETURNING failure');
}

let duplicateBind = '';
try {
  mutationBindingFailureOrm.nql`
insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id | bind created_user
insert into users set name = ${'Bob'}, email = ${'bob@example.com'} | select id | bind created_user
users | where id in (created_user)`.dump();
} catch (error) {
  duplicateBind = error instanceof Error ? error.message : String(error);
}

if (!duplicateBind.includes("NQL binding name 'created_user' is used more than once")) {
  throw new Error(duplicateBind || 'expected duplicate bind failure');
}

let nonProjectedColumn = '';
try {
  mutationBindingFailureOrm.nql`
insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id | bind created_user
created_user | select email`.dump();
} catch (error) {
  nonProjectedColumn = error instanceof Error ? error.message : String(error);
}

if (!nonProjectedColumn.includes("Column 'email' is not projected by NQL binding 'created_user'")) {
  throw new Error(nonProjectedColumn || 'expected non-projected column failure');
}
```

Constraints to rely on:

- Every non-final statement in a multi-statement tag template must end with `| bind <name>`.
- Binding names must be unique within one NQL program, and a later `with` clause cannot reuse one.
- A bound mutation must include `| select ...`, which becomes `RETURNING`, so that later statements have rows to read.
- Later statements may reference only columns projected by the bound query or mutation.
- Bound rows, those of a mutation and those of an earlier read, are materialized for later statements as standard SQL CTEs: runtime rows use a typed `SELECT ... WHERE false UNION ALL SELECT ... FROM pg_catalog.json_to_recordset(...)`, while compile-only empty bindings use only the typed `SELECT ... WHERE false` branch. Column types come from the model schema, so the CTE is correctly typed even with zero rows. They are not PostgreSQL writable CTEs.
- The rows of a binding are one parameter, whatever their number, and a binding without rows has none: a JSON text that holds, for each cell, the text that PostgreSQL returned. A later statement reads this exact text: every digit of a `numeric` inside a `jsonb`, the microseconds of a `timestamptz`. A model type `json` without `dbType` is read as `jsonb`, which keeps one of two repeated keys. What a hook or a client type parser does to the rows does not change it. This text is one JavaScript string, which Node.js limits to about 536 million UTF-16 code units: above it the statement is refused and the program is rolled back. Bind fewer columns or rows, or copy the rows with one `insert into ... from` statement.
- A `date`, a `timestamp` or a `timestamptz` must be returned in ISO form, the default `DateStyle` of PostgreSQL. When the session had another style at that moment, a statement that reads the binding is refused and the program is rolled back. Run `SET datestyle = 'ISO'`, or leave the column out of the binding. `infinity` and NULL are accepted in every style, and an array of dates is checked by its binary form instead.
- PostgreSQL reads the text of a cell with the settings of the session. A program that changes `search_path`, `IntervalStyle` or `lc_monetary` between two statements, or a session with `extra_float_digits` at 0 or less, can change a `regclass`, an `interval`, a `money` or a floating-point value. When the style is not ISO, a range or a composite that contains dates can also change, because several time zones share one abbreviation. With `array_nulls` off, a NULL in a domain over an array becomes the text `NULL`.
- Where-less NQL `update` and `delete` fail unless the compiler is explicitly configured with `allowUnfilteredMutations`.
- A read-only binding referenced **after** an intervening mutation is snapshotted: it executes once at its source position (before the mutation), and later references see the pre-mutation rows.
- On PostgreSQL, a read that is bound before a mutation and read after it cannot combine an array column, an `order by` and a row lock. See [the array restriction](#an-array-in-an-ordered-and-locked-binding).

#### Snapshot semantics across an intervening mutation

When a read-only `| bind` is referenced after a mutation in the same program, NQL materializes it as a pre-mutation snapshot instead of re-evaluating it inline (which would observe the mutation's effects — a read-after-write drift). Snapshotting requires every projected column's type to be statically resolvable, because the captured rows are re-injected as typed SQL values.

Supported shapes: direct physical columns, aliased columns (`select name as n`), transitive chains (a binding built `from` another binding — read or mutation-RETURNING source), and `count(*)` / `count(col)` aggregates. Computed expressions (arithmetic, function calls, CASE) and other aggregates (`sum`, `avg`, `min`, `max`) are rejected at compile time with an `unsupported snapshot shape (#186)` error naming the offending column — move the reference before the mutation, or bind the mutation's RETURNING result instead.

```typescript
const snapshotDb = schema({
  users: {
    id: { type: 'uuid', primaryKey: true, dbType: 'uuid' },
    name: 'string',
    email: 'string',
  },
} as const);
const snapshotOrm = createOrm({
  schema: snapshotDb,
  adapter: createPgCompileOnlyAdapter({ model: snapshotDb.model }),
});

const snapshotProgram = snapshotOrm.nql<unknown>`
users | select count(*) as total | bind pre_count
insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id | bind created
pre_count | select total
`.dump() as {
  sequence?: ReadonlyArray<{ kind: string; bindName?: string; sql: string }>;
};

const snapshotFinalSql = snapshotProgram.sequence?.at(-1)?.sql ?? '';
if (!snapshotFinalSql.includes('NULL::bigint AS total')) {
  throw new Error('expected the count snapshot binding to compile as a typed empty relation');
}

let unsupportedSnapshotShape = '';
try {
  snapshotOrm.nql`
users | select sum(id) as t | bind pre_sum
insert into users set name = ${'Bob'}, email = ${'bob@example.com'} | select id | bind created
pre_sum | select t
`.dump();
} catch (error) {
  unsupportedSnapshotShape = error instanceof Error ? error.message : String(error);
}

if (!unsupportedSnapshotShape.includes('unsupported snapshot shape (#186)')) {
  throw new Error(unsupportedSnapshotShape || 'expected the sum snapshot to fail loud');
}
```

#### An array in an ordered and locked binding

On PostgreSQL, a program is refused and rolled back when a statement after a mutation reads a binding whose read comes before that mutation and combines an array column, an `order by`, and a row lock such as `for update`. This holds in `orm.nql` and in `dbsp repl`, even when the later statement omits the array. Here `skills` is a `text[]`:

```text
employees | where status = 'waiting' | select id, skills | order by id | limit 1 | for update | bind picked
update employees set status = 'assigned' where id in (picked | select id) | select id | bind assigned
picked | select id, skills
```

```text
Invalid NQL binding picked.skills: cannot preserve the result order of a row-locking producer
```

Bind only the key, under the same order and lock, and read the array from the table afterwards:

```text
employees | where status = 'waiting' | select id | order by id | limit 1 | for update | bind picked
update employees set status = 'assigned' where id in (picked | select id) | select id | bind assigned
employees | where id in (picked | select id) | select id, skills
```

The same row is locked and updated, and its `skills` are returned. The last statement reads the table after the mutation, so it returns the new value of a column that the program changes. When several rows are bound, give the last statement its own `order by`. If you do not need the order or the lock, remove it from the binding instead.

---

## Advanced Features

### Bind (Named CTE)

*Schema: iam*

Read-only `bind` bodies must use `| flat` for relation output; relations hinted `json_agg` or `cte` cannot be flattened.

Capture a query result and name it for reuse in subsequent statements. This is NQL's equivalent of a CTE — the bound name can be referenced in later queries within the same `.dbsp` file.

```nql
users | where active = true | select id | bind activeUsers
```

<details><summary>SQL</summary>

```sql
SELECT users.id
FROM iam_example.users
WHERE users.active = $1
-- params: [true]
```
</details>

| id |
|----|
| 1  |
| 2  |
| 3  |
| 4  |
| 5  |

*(5 rows — the bound result `activeUsers` can be used in subsequent queries, e.g. `where userId in activeUsers`)*

A read pipeline ending in `| bind` can be the final query's `FROM` source: NQL compiles the binding as a `WITH` CTE and the final query reads from that CTE.

```typescript
const bindingFinalFromDb = schema({
  users: {
    id: { type: 'integer', primaryKey: true, autoIncrement: true },
    username: 'string',
    email: { type: 'string', unique: true },
    active: { type: 'boolean', default: 'true', index: true },
    createdAt: { type: 'timestamp', default: 'now()' },
  },
} as const);
const bindingFinalFromOrm = createOrm({
  schema: bindingFinalFromDb,
  adapter: createPgCompileOnlyAdapter({
    model: bindingFinalFromDb.model,
    dbCasing: 'snake_case',
    schemaName: 'iam_example',
  }),
});

const bindingFinalFromDump = bindingFinalFromOrm.nql<unknown>`users | where active = true | select id, username | bind active_users
active_users | where username like 'a%' | select id, username | order by id | limit 5`.dump();
const bindingFinalFromSql = 'WITH active_users AS (SELECT users.id, users.username FROM iam_example.users WHERE users.active = $1) SELECT active_users.id, active_users.username FROM active_users WHERE active_users.username LIKE $2 ORDER BY active_users.id ASC LIMIT 5';
const bindingFinalFromParams = bindingFinalFromDump.params;

if (bindingFinalFromDump.sql !== bindingFinalFromSql) {
  throw new Error(bindingFinalFromDump.sql);
}
if (JSON.stringify(bindingFinalFromParams) !== JSON.stringify([true, 'a%'])) {
  throw new Error(JSON.stringify(bindingFinalFromParams));
}
```

<details><summary>SQL</summary>

```sql
WITH active_users AS (SELECT users.id, users.username FROM iam_example.users WHERE users.active = $1) SELECT active_users.id, active_users.username FROM active_users WHERE active_users.username LIKE $2 ORDER BY active_users.id ASC LIMIT 5
-- params: [true, "a%"]
```
</details>

| id | username |
|----|----------|
| 1  | alice    |

*(1 row — the final query reads from the `active_users` binding)*

A named query cannot have the name of a table of the schema: `bind` and `with` refuse it, and the error asks for another name. The name that the table has in the database is refused too: `staffMembers` and, under `dbCasing: 'snake_case'`, `staff_members`. A relation that reaches a table therefore always reads that table. To keep only some rows of a related table, write the condition in the relation:

```text
departments | where some(staff, active = true and salary > 100) | select id
```

On SQLite, a relation read through a binding belongs in the final plain read.

**Related subquery usage** — parenthesized queries can also feed `IN`:

```nql
roles | where id in (userRoles | where userId = 1 | select roleId)
```

<details><summary>SQL</summary>

```sql
SELECT roles.*
FROM advanced_patterns.roles
WHERE roles.id = ANY (
  SELECT "userRoles_subq_0".role_id
  FROM advanced_patterns.user_roles AS "userRoles_subq_0"
  WHERE "userRoles_subq_0".user_id = $1
)
AND EXISTS (
  SELECT 1
  FROM advanced_patterns.user_roles AS "userRoles_exists_1"
  WHERE roles.id = "userRoles_exists_1".role_id
)
-- params: [1]
```
</details>

| id | name        | description                         | active |
|----|-------------|-------------------------------------|--------|
| 1  | super_admin | Super administrator with all access | True   |

*(1 row — roles assigned to user 1 via the junction table)*

### Per-Include LIMIT

Limit the number of related rows *per parent row*. The [per-include limit](#per-include-limit-lateral) returns flat rows on PostgreSQL and on supported SQLite relations.

```nql
users | select *, userRoles.* | limit userRoles 2
```

<details><summary>SQL</summary>

```sql
SELECT users.*, "userRoles_lat_0".id AS "userRoles.id", "userRoles_lat_0".user_id AS "userRoles.userId", "userRoles_lat_0".role_id AS "userRoles.roleId", "userRoles_lat_0".granted_at AS "userRoles.grantedAt" FROM iam_example.users LEFT JOIN LATERAL (SELECT "userRoles_inner_0".id, "userRoles_inner_0".user_id, "userRoles_inner_0".role_id, "userRoles_inner_0".granted_at FROM iam_example.user_roles AS "userRoles_inner_0" WHERE "userRoles_inner_0".user_id = users.id ORDER BY "userRoles_inner_0".id ASC NULLS LAST LIMIT 2) AS "userRoles_lat_0" ON true
```
</details>

Use a dotted path to limit a nested relation for each of its immediate parents. Each hop keeps the enclosing row if no related row is selected.

On SQLite, a direct child under a limited flat include can remain unbounded, including when its relation has a `lateral` hint.

```nql
users | select *, userRoles.*, userRoles.role.* | limit userRoles.role 1
```

*Schema: test-locking*

### Row-Level Locking (FOR UPDATE / FOR SHARE)

Row-level locks are used in transaction contexts to prevent concurrent modifications. The classic use case is the **job queue pattern**: claim a pending row atomically.

An adapter that cannot take a lock, or that does not know `skip locked` or
`nowait`, throws when it compiles the query. PostgreSQL supports the full surface; MySQL 8+ has
partial locking-read support. SQLite uses its [writer transaction](#sqlite-compatibility)
to admit `FOR UPDATE` reads.

**Lock strengths:**

```nql
jobs | for update                 # Exclusive lock
jobs | for share                  # Shared lock
jobs | for no key update          # Exclusive (non-key columns only)
jobs | for key share              # Shared (key columns only)
```

**Wait policies:**

```nql
jobs | for update skip locked     # Skip already-locked rows
jobs | for update nowait          # Error immediately if locked
```

On PostgreSQL, this job queue query skips locked rows to claim the next available job. On SQLite, the same statement reads the pending row once the writer lock is acquired. SQLite does not skip rows locked by another writer.

```nql
jobs | where status = 'pending' | order by priority desc | limit 1 | for update skip locked
```

<details><summary>SQL</summary>

```sql
SELECT jobs.*
FROM test_locking.jobs
WHERE jobs.status = $1
ORDER BY jobs.priority DESC
LIMIT 1
FOR UPDATE SKIP LOCKED
-- params: ["pending"]
```
</details>

**Notes:**
- Lock clauses are only effective within a transaction — a warning is emitted if used outside one
- `FOR UPDATE/SHARE` is incompatible with `GROUP BY` (SQL standard restriction)
- When the query includes JOINs, the lock is automatically scoped to the root table via `FOR UPDATE OF`

### Raw SQL Escape Hatch

For DDL or administrative commands not covered by NQL, prefix with `!` to pass raw SQL directly to the database:

```
!CREATE INDEX idx_users_email ON users (email);
!VACUUM ANALYZE users;
```

### Multiline Queries

*Schema: test-strategies*

Long queries can be split across lines using `\` at the end of each continued line. The REPL joins them before parsing:

```nql
employees | select name, salary, \
  case when salary > 80000 then 'senior' \
       when salary > 50000 then 'mid' \
       else 'junior' end as level
```

The continued line must follow directly. In a batch, a statement whose last line ends with `\` and is followed by a blank line, a comment or the end of the input is an error: the batch executes nothing and exits with code 1. In the interactive REPL, a submitted text that ends with `\` is refused, and pasted lines are joined in the same way.

### Batch Results

With `--input` or `--eval`, every statement has one of four outcomes. The text report names the statements that were compiled only, failed or not run, and its last line gives the counts:

```text
Statements: 2 executed, 1 compiled only, 0 failed, 1 not run
```

| Outcome | `status` in JSON | Meaning |
|---------|------------------|---------|
| executed | `executed` | The database ran the statement, or the REPL ran the dot command |
| compiled only | `compiled` | The statement was not sent to the database: no `--db`, execution turned off, or an NQL mutation without its final `!` |
| failed | `failed` | The statement could not be read, compiled or executed |
| not run | `not-run` | The batch ended before the statement, after `.exit` or because the input holds an unfinished statement |

With `--format json`, every statement has its `status`, and the counts are in `summary`.

The exit code is 1 when a statement failed, when an assertion failed or targets a statement that did not run, or when the input ends in an open transaction that wrote or locked rows. PostgreSQL rolls its writes back, so end the transaction: with `.commit` or `.rollback` after `.begin`, with `!COMMIT` or `!ROLLBACK` after `!BEGIN`. Statements that were compiled only or not run after `.exit` leave the exit code at 0: read the counts to know whether a write was executed.

---

## REPL Commands

Dot commands control the REPL environment (schema switching, file import, output format). They do not compile to SQL.

| Command | Description |
|---------|-------------|
| `.tables` | List all tables in the schema |
| `.schema <table>` | Show columns for a table |
| `.relations <table>` | Show relations for a table |
| `.use <schema>` | Set PostgreSQL schema context |
| `.import <file.sql>` | Execute a SQL file |
| `.dump [options] <table> <file>` | Write the rows of a declared table to a CSV file ([options](../guide/cli-usage.md#dump-and-load-a-table-to-a-file-and-back)) |
| `.load [options] <table> <file>` | Insert the rows of a CSV file into a declared table; a load that PostgreSQL refuses leaves no row (the same options) |
| `.output json\|table\|csv` | Change output format |
| `.help` | Show available commands |

### Schema Setup Pattern

Every `.dbsp` file follows this pattern to create a clean, isolated database context before running queries:

```
# Drop and recreate schema for clean state
!DROP SCHEMA IF EXISTS my_schema CASCADE;
!CREATE SCHEMA IF NOT EXISTS my_schema;

# Set schema context
.use my_schema

# Import DDL and seed data
.import examples/my.ddl.sql
.import examples/my.seed.sql
```

---

## Quick Reference

### Query Operators

```
table                              -- table scan
  | where <condition>              -- filter rows
  | select <columns>               -- project columns
  | select *, relation.*           -- include related data
  | flat                           -- flat join/lateral output (no json_agg)
  | group by <columns>             -- aggregate grouping
  | order by <col> [asc|desc]      -- sort results
  | limit N                        -- top-N rows
  | offset N                       -- skip rows
  | limit <relation> N             -- per-include limit in flat output
  | select distinct                -- deduplicate rows
  | bind <name>                    -- capture result as CTE
  | for update [skip locked|nowait] -- row-level lock (E15)
  | for share [skip locked|nowait]  -- shared row lock
  | for no key update               -- non-key exclusive lock
  | for key share                   -- key-only shared lock
  | union (right_query)             -- deduplicated union
  | union all (right_query)         -- union with duplicates
  | intersect (right_query)         -- rows in both sets
  | except (right_query)            -- rows in left but not right
```

### WHERE Conditions

| Condition | Example |
|-----------|---------|
| Equality | `where id = 1` |
| Comparison | `where price > 100` |
| NULL check | `where email is null` / `is not null` |
| Boolean | `where active = true` |
| AND / OR | `where a = 1 and b = 2` |
| NOT | `where not active = true` |
| BETWEEN | `where salary between 50000 and 100000` |
| LIKE | `where name like 'A%'` |
| IN (list) | `where id in (1, 2, 3)` |
| IN (subquery) | `where id in (table \| select col)` |
| NOT IN | `where id not in (4, 5)` |
| Range overlaps | `where bookingPeriod overlaps [a,b)` |
| Range contains | `where quantityRange contains 25` |
| Range containedBy | `where bookingPeriod containedBy [a,b)` |
| JSONB ->> | `where col ->> 'key' = 'val'` |
| JSONB @> | `where col @> '{"k":"v"}'` |
| JSONB ? | `where col ? 'key'` |
| Relation filter | `where relation.col = val` (implicit EXISTS) |

### Aggregate Functions

| Function | Example |
|----------|---------|
| `count(*)` | `select count(*)` |
| `count(distinct col)` | `select count(distinct name)` |
| `sum(col)` | `select sum(total)` |
| `avg(col)` | `select avg(price)` |
| `min(col)` | `select min(created_at)` |
| `max(col)` | `select max(salary)` |

### What Each Function Takes

NQL refuses an argument that a function does not take, and `distinct` where the function does not take it. It never
leaves it out. The message names the function, what it takes and what is given: `sum() takes 1 argument, and 2 are given.`

| Function | Takes | `distinct` |
|----------|-------|------------|
| `count` | `*`, nothing (the same as `*`) or 1 argument | 1 column, without `over (...)` |
| `sum`, `avg`, `min`, `max` | 1 argument | 1 column, without `over (...)` |
| `row_number`, `rank`, `dense_rank` | no argument | no |
| `lag`, `lead` | 1 to 3 arguments: the column, the offset, the default | no |
| `lower`, `upper` | 1 argument | no |
| `round` | 1 or 2 arguments: the number, the decimal places | no |
| `coalesce` | 1 or more arguments | no |
| `now` | no argument | no |
| `json_extract`, `json_extract_text`, `json_path`, `json_path_text` | 2 or more arguments: the column, then the keys | no |
| `json_contains`, `json_contained_by`, `json_exists` | 2 arguments: the column, and the value or the key | no |

### Mutations

| Operation | Syntax |
|-----------|--------|
| INSERT | `insert into table set col = val!` |
| Multi-row INSERT (missing keys use DEFAULT) | `insert into table values (a=1), (b=2)!` |
| UPDATE | `update table set col = val where condition!` |
| DELETE | `delete from table where condition!` |
| UPSERT | `upsert into table on conflictCol set col = val!` |
| Tag mutation dump | ``orm.nql`insert into table set col = ${value}`.dump()`` |
| Bound pipeline mutation | ``query-or-returning-mutation \| bind source`` then `insert into table from source` |

On PostgreSQL, the example compiles to `INSERT INTO table (a, b) VALUES ($1, DEFAULT), (DEFAULT, $2)` with parameters `[1, 2]`. On SQLite, it compiles to ordered statements that omit the other column from each row. Omit generated keys in SQLite to allocate them. An explicit NULL in an ordinary column is bound as NULL and follows the live constraint policy.

### Include Strategies

| Output mode or operation | Trigger | Resolved SQL pattern |
|----------|---------|-------------|
| json_agg | `select *, rel.*` (default) | Correlated subquery with `json_agg` |
| flat | `\| flat` | `join`, or `lateral` with a per-relation limit |
| LATERAL | `\| limit rel N` | Selects at most N related rows for each parent |
| CTE | Recursive pseudo-columns | Correlated scalar WITH RECURSIVE JSON aggregate; one root row |

### Hierarchy Pseudo-Columns

Requires a self-referencing FK with roles defined in the schema:

| Pseudo-Column | Description |
|---------------|-------------|
| `manager` | Direct parent (single level) |
| `manager.manager` | Skip-level (2 levels up) |
| `managementChain` | Omitted-self flat ancestors with depth, under managementChain |
| `allReports` | Omitted-self flat descendants with depth, under allReports |

## Include payload keys

Each include column uses its explicit alias, or its declared model name when no alias is supplied. Physical database names never become payload keys: `dbCasing` affects SQL references only. This includes aliases that happen to equal a physical name and bigint read conversions, which run under the public key.

A non-recursive include returns its rows under the relation's own name at every depth; a recursive one keeps the name you wrote. For example, `include('posts', { include: [{ relation: 'comments' }] })` returns `posts[].comments`. The name is one that the table declares, or that `schema()` derives: see [Relation names](../guide/includes.md#relation-names).

NQL's unaliased `relation.column` label is a default flat label, not an explicit alias. Flat SQL keeps that label; nested JSON uses the column's declared name. An explicit `as` supplies the public column key.

Compilation resolves these keys before generating SQL. Exact duplicate source/key requests deduplicate; two different owners of one public key fail with the payload path and key. A wildcard include over a target whose columns cannot be enumerated also fails.
