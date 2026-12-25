---
title: Column names
---

# Column names in a query

With a [typed schema](./schema.md), a query accepts the column names the schema declares. A wrong name is a compile error at the place where it is written.

The compiler catches most wrong names, not all of them. The check when the SQL is built stays: a name the compiler lets through is refused there when the source has a known list of columns. The others go to PostgreSQL, which refuses a name that is not a column. Two never reach it as a name: one in a part the SQL leaves out, and a text with a space given to `coalesce()`, which is sent as a value.

```typescript
// doctest: typecheck
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, exprRef, ref, schema } from '@dbsp/core';

const db = schema({
  customers: { id: { type: 'integer', primaryKey: true }, name: 'text' },
  orders: {
    id: { type: 'integer', primaryKey: true },
    total: 'integer',
    customerId: ref('customers', { as: 'customer', inverse: 'orders' }),
  },
});
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const query = orm
  .select('orders')
  .join('customers', { as: 'c', on: eq('orders.customerId', exprRef('c.id')) })
  .where(eq('c.name', 'Ada'))
  .orderBy('total');
query.dump();

// @ts-expect-error orders has no column 'amount'
const wrong = orm.select('orders').where(eq('amount', 1));
```

The last line of the compiler's message names the wrong column and the accepted ones:

```text
Type '"amount"' is not assignable to type '"id" | "orders" | "customerId" | "total"'.
```

Write the declared name, also when `dbCasing` changes it in the database: `departmentId`, not `department_id`.

The types check that a name is declared. They say nothing about what PostgreSQL accepts: a column selected and not grouped, or `sum()` of a text column, compiles here and is refused by the database.

## What is checked, and when

| Where the name is | Compiler | When the SQL is built |
|---|---|---|
| a column of the table read, `eq('total', 1)` | checked | checked |
| a column of a joined table, `eq('c.name', 'Ada')` | checked | checked |
| the alias of an aggregate, in `having` or `orderBy` | checked, once the call that gives it is written | checked |
| the alias of an expression of `columns()`, in `orderBy` | checked, once the call that gives it is written | checked |
| the alias of an expression of `columns()`, in `having` | the alias compiles | read as a column: refused, unless a table the query reads has a column of that name |
| a column of a CTE whose body is a query on a table or on another CTE | checked | checked when the body lists its columns, otherwise PostgreSQL refuses it |
| a column of a CTE whose body has `'*'` beside other entries | any name compiles | PostgreSQL refuses it |
| a column of a CTE with an alias in a `string` variable, or from `fromUnnest()` | any name compiles | checked when the columns are known, otherwise PostgreSQL refuses it |
| the name of a table or of a CTE in `select()` | checked | checked |
| the name of a table or of a CTE in `join()` | any name compiles | checked |
| a name in a variable typed `string`, on a table | refused: [keep the name in the type](#a-function-that-takes-a-column-name), or use [`columnName()`](#a-name-known-only-at-run-time) | `columnName()` checks it |
| a dotted name in `groupBy`, `groupBy(['c.name'])` | any dotted name compiles | checked |
| a dotted name in the object and list forms of `orderBy`, `orderBy({ 'c.name': 'asc' })` | any dotted name compiles | checked |
| a qualifier the query does not declare, `eq('x.name', 1)` | any name compiles | checked |
| `outerRef()` to the query just around | checked | checked |
| `outerRef()` to a query further out, or in `having` | any name compiles | checked |
| `ref()` in a condition or an expression, `fn('max', ref('nope'))`. `exprRef()` is checked there | any name compiles | checked |
| an object kept in a variable, `where(filter)` or `orderBy(order)`, with a known and an unknown key | compiles | checked |
| the subquery used as an output, `columns([body.asExpr('n')])` | any name compiles in the subquery | checked |
| an expression as a value of the object form, `where({ id: exprRef('nope') })` | any name compiles in the expression | checked |
| an expression as a value of `set()` or `values()`, `set({ total: exprRef('nope') })` | any name compiles in the expression | checked |
| a qualifier that `join()` takes from a list of aliases, `join('customer.region', { as: ['c', 'r'] })` | any name compiles after it | checked |
| the conditions and options of a relation: `include()`, `exists()`, `some()` | any name compiles | checked |
| `where()` of `insert().from()` and of `upsert().from()` | any name compiles | checked |
| the clauses of `orm.recursive()` and of a set operation | any name compiles | checked |
| the names in `orm.selectExpression()`, which reads no table | any name compiles | refused |
| the `fields` of `fullTextSearch()` | any name compiles | not checked: they are names of the search index |
| `'*'` where a column is expected, `eq('*', 1)` | compiles | not checked, except in an aggregate: PostgreSQL refuses it |
| a condition declared `WhereIntent`, `const c: WhereIntent = eq('nope', 1)`: it carries no column name. Leave the type out: it is inferred, also with `declaration: true` | any name compiles | checked |
| a name in a part the SQL leaves out: `inArray('nope', [])` | checked | not checked |
| an ORM created from a `model`, or a schema read with `introspect()` | any name compiles | checked |

A name that is refused when the SQL is built is reported with its source:

```text
Table 'orders' has no column 'amount'.
CTE 'paid' does not project column 'amount'.
Batch 'v' has no column 'amount'.
```

## A function that takes a column name

Keep the name in the type of the function, with `<const C extends string>`. The query that receives the condition then checks each call. With a parameter typed `string`, the name is lost and the query refuses the condition.

```typescript
// doctest: typecheck
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, schema } from '@dbsp/core';

const db = schema({
  employees: { id: { type: 'integer', primaryKey: true }, active: 'boolean' },
});
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const activeColumn = <const C extends string>(column: C) => eq(column, true);
orm.select('employees').where(activeColumn('active')).dump();

// @ts-expect-error employees has no column 'enabled'
const wrong = orm.select('employees').where(activeColumn('enabled'));
```

## A name known only at run time

`columnName(table, name)` checks a string and returns it typed as a column of the table. It throws when the table has no such column.

```typescript
// doctest: typecheck
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { columnName, createOrm, schema } from '@dbsp/core';

const db = schema({
  orders: { id: { type: 'integer', primaryKey: true }, total: 'integer' },
});
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const sortKey: string = 'total'; // for example, from a request
orm.select('orders').orderBy(columnName(orm.tables.orders, sortKey)).dump();
```

For a joined table, keep the alias in the name: `` `c.${columnName(orm.tables.customers, key)}` ``. For a list, map it: `names.map((name) => columnName(orm.tables.orders, name))`.

For the name of an output or of a CTE column, type the variable as the union of the possible names: `let key: 'total' | 'count'`.

## Completion in an editor

An editor proposes the column names in the clauses that take the name itself, such as `orderBy('…')`, `columns(['…'])` and `sum('…')`. It does not propose them inside `eq('…')` and the other condition helpers. There, `where({ total: 1 })` and `eq(orm.tables.orders.total, 1)` do. After a join, `sum('c.…')` proposes the columns of the joined table; `orderBy('c.…')` does not, but it checks them.

## Passing a query to a function

A parameter typed `QueryBuilder<T>` takes a query whose rows are `T`. The compiler checks the names in the call that passes the query. The names that the function itself uses are checked when the SQL is built.

One query is refused: its row has an alias with the name of a column of the table, and another type. An example is `coalesce(['nickname', 'name'], 'nickname')`, where the column `nickname` can be null and the alias cannot. In the function, `columns(['nickname'])` would read the column. Choose another alias, or type the parameter `AnyQueryBuilder<T>`.

In such a function, `columns(['name'])` gives `unknown` to a name that `T` does not have, and the keys of `columns([])` and `columns(['*'])` are optional.

`AnyQueryBuilder<T>` takes any query whose rows are `T`. It is also the type of a variable that holds queries with different rows. What `columns()` returns on it is not typed.

```typescript
// doctest: typecheck
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, type QueryBuilder, schema } from '@dbsp/core';

const db = schema({
  orders: { id: { type: 'integer', primaryKey: true }, total: 'integer' },
});
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const firstPage = <T>(query: QueryBuilder<T>) => query.limit(20);
firstPage(orm.select('orders')).dump();
firstPage(orm.select('orders').groupBy(['total']).count()).dump();
```

## The row of an aggregate

The row of a query with an aggregate has the grouped columns and the aggregates. `count()` is a `bigint`. `sum()`, `avg()`, `min()` and `max()` are `unknown`, because PostgreSQL chooses their type from the column.

Write the alias of an aggregate as a literal: `count({ as: 'n' })`. With options whose alias may be absent, `count(options)` where `options` is `{ as?: 'n' }`, the type of the row has the key `n` even when the alias is missing and the key is `count`.

## Calls to rewrite

These calls compiled when a query accepted any string. Most messages name the cause in their last line. Where the message does not, it is quoted.

Run the type check again after the last correction: with `declaration: true` or `composite: true`, `tsc --noEmit` reports the errors of the declarations only when no other error is left.

| Call that stops compiling | Write instead |
|---|---|
| a function that takes a column name: `(column: string) => eq(column, true)` | [`<const C extends string>(column: C) => eq(column, true)`](#a-function-that-takes-a-column-name) |
| `orderBy` or `having` on an alias, before the call that gives it: `orderBy('n').count({ as: 'n' })` | the aggregate or `columns()` first: `count({ as: 'n' }).orderBy('n')` |
| a column of a table in a `string` variable: `eq(name, 1)`, `columns(names)` | `eq(columnName(orm.tables.orders, name), 1)`, `columns(names.map((n) => columnName(orm.tables.orders, n)))` |
| a name in a conditional spread: `columns(['id', ...(cond ? ['name'] : [])])`. TypeScript reads the spread list as `string[]` | `columns(['id', ...(cond ? (['name'] as const) : [])])` |
| a column of a joined table in a `string` variable: `'c.' + name` | `` `c.${columnName(orm.tables.customers, name)}` `` |
| an output or a CTE column in a `string` variable | `let key: 'total' \| 'count'` |
| a column of a joined table without its qualifier in `op('@@@', …)`: `exprRef('name')` | `exprRef('c.name')` |
| a column spelled as in the database: `eq('customer_id', 1)` | the declared name: `eq('customerId', 1)` |
| `having` on an alias spelled with the name of a range of the query: `sum('total', 'c.x')`, when `c` has no column `x` | an alias without the dot |
| `const f = cond ? and : or; f(a, b)`. Message: `This expression is not callable. Each member of the union type … has signatures, but none of those signatures are compatible with each other.` | `cond ? and(a, b) : or(a, b)` |
| `(cond ? q : q.join(…)).count()`, and `.columns()` or `.join()` there. Same message | `let r = q; if (cond) r = q.join(…);` then `r.count()` |
| the same choice between queries on two tables: `(cond ? orm.select('orders') : orm.select('customers')).join(…)`. Message for `.join()`: `Argument of type 'string' is not assignable to parameter of type 'BatchValuesRef'` | `const r: AnyQueryBuilder = cond ? … : …;` then `r.join(…)`: the names used on `r` are checked when the SQL is built |
| a projection stored in the variable of the query: `let q = orm.select('orders'); q = q.columns(['id'])` | a new variable, or `let q: AnyQueryBuilder = orm.select('orders')` |
| a query with an alias that has the name of a column and another type, passed to a function that takes `QueryBuilder<T>`: `page(q.coalesce(['nickname', 'name'], 'nickname'))` | another alias, or a parameter typed `AnyQueryBuilder<T>` |
| a parameter typed `ReturnType<typeof orm.select>` | `AnyQueryBuilder` |
| a parameter typed `ReturnType<typeof subquery>` | `SubqueryBuilder` |
| a parameter typed `ReturnType<typeof outerRef>` | `SubqueryRefIntent` |
| a parameter typed `ReturnType<typeof fn>`, whose expression is passed to a query | `ExpressionRef` |
| an aggregate called through a union of method names: `q[fn]('id')`. Message: `This expression is not callable.` | a function that takes `AnyQueryBuilder` and calls each method by its name |
| a condition kept in a variable, then replaced by another: `let c = eq('id', 1); c = eq('total', 1)` | `let c: WhereIntent = eq('id', 1)` |
| `columns([...names])` or `groupBy([...names])`, where `names` is one of several lists | `columns(names)`, `groupBy(names)` |
| `orm.recursive('orders', …)`, when `orders` is a declared table with other columns | another name for the CTE: under this one it hides the table |
| `subquery(t).select('a.id')`, where `t` is one of two tables | one subquery per table |
| a column of one table on `orm.select(t)`, or in the condition of an update or a delete, where `t` is one of two tables | write the query where `t` is known: `if (t === 'orders') orm.select(t).where(…)` |
| `count('')` and `count({ field: '' })` | `count()` |
| a wrong name in a part the SQL leaves out: `subquery(t).select('nope').count()`, `subquery(t).select('nope').select('id')`, `inArray('nope', [])` | remove it, or write the declared name |
| reading a column that the row of an aggregate does not have, or that is now optional | the type of the row is the row returned |
| the value of `count()` as a `number` or a `string` | `Number(row.count)` |
| `columns<'id'>(['id'])` | `columns(['id'])` |
